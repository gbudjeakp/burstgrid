import type { JobQueue } from './queue.js';
import { TIER_PRIORITY } from './queue.js';
import type { WorkerPool } from './worker-pool.js';
import { ExecutionTier, jobVmSize } from '../types/index.js';
import type { Job, JobAssignment } from '../types/index.js';
import { recordJobDispatched, addJobSpanEvent, logEvent } from '../telemetry/index.js';
import type { IJobHistoryBackend } from '../backends/types.js';
import type { ClaimRequest, RedisQueueBackend } from '../backends/redis.js';
import type { JobMetaCache } from './job-meta-cache.js';
import { orderForPacking } from './packing.js';
import { debugUser } from './labels.js';

const STALE_JOB_WARN_MS = 10 * 60 * 1_000;
/** Above this backlog, a burst of new jobs shares one dispatch pass instead of triggering one each. */
const COALESCE_DEPTH = 200;
const COALESCE_MS = 50;
/** Runner tokens are replaced once they have less than this left. */
const TOKEN_MARGIN_MS = 5 * 60_000;

export interface RouterPackingOptions {
  /** Jobs queued longer than this skip size ordering and go oldest-first, so nothing starves. Default: 60_000. */
  agingMs?: number;
  /** A job still unplaced after this long may reserve a host to drain for it. Default: 30_000. */
  reserveAfterMs?: number;
}

/** Supplies runner registration tokens at dispatch time, for jobs that outlived the one they were queued with. */
export interface TokenSource {
  createRunnerToken(owner: string, repo: string): Promise<{ token: string; expiresAt: number; runnerUrl: string }>;
}

/** Returns a just-in-time runner config for a job, or undefined to have it register with its token. */
export type JitSource = (job: Job) => Promise<string | undefined>;

/** Past this a job goes out with its registration token. Must stay well below the pool's lost-job check. */
const JIT_WAIT_MS = 5_000;

const TIER_LABEL_MAP: [string, ExecutionTier][] = [
  ['burstgrid:critical', ExecutionTier.Critical],
  ['burstgrid:high-density', ExecutionTier.HighDensity],
  ['burstgrid:gpu-ai', ExecutionTier.GpuAI],
  ['burstgrid:gpu', ExecutionTier.GpuAI],
];

export function selectTier(labels: string[]): ExecutionTier {
  const lower = labels.map(l => l.toLowerCase());
  for (const [label, tier] of TIER_LABEL_MAP) {
    if (lower.includes(label)) return tier;
  }
  return ExecutionTier.Standard;
}

interface Placement { job: Job; workerId: string; assignment: JobAssignment }

export class Router {
  private readonly timer: NodeJS.Timeout;
  private coalesceTimer?: NodeJS.Timeout;
  private jobHistory?: IJobHistoryBackend;
  private metaCache?: JobMetaCache;
  private shared?: RedisQueueBackend;
  private tokens?: TokenSource;
  private jit?: JitSource;
  private onStarved?: () => void;
  /** Jobs already reported as not fitting, so each asks for capacity once. */
  private readonly starved = new WeakSet<Job>();
  private readonly sending = new Set<Promise<void>>();
  private readonly refreshing = new Set<string>();
  private concurrencyLimits: Record<string, number> = {};
  private defaultRepoConcurrency?: number;
  private pass: Promise<void> | null = null;
  private passAgain = false;
  private stopped = false;
  /** Jobs whose claim got no reply: Redis may or may not have handed them to us. */
  private uncertain: Job[] = [];

  attachHistory(backend: IJobHistoryBackend): void {
    this.jobHistory = backend;
  }

  attachJobMetaCache(cache: JobMetaCache): void {
    this.metaCache = cache;
  }

  /** Share the queue with other scheduler replicas: a job is dispatched only after claiming it in Redis. */
  attachRedis(backend: RedisQueueBackend): void {
    this.shared = backend;
  }

  attachTokenSource(source: TokenSource): void {
    this.tokens = source;
  }

  attachJitSource(source: JitSource): void {
    this.jit = source;
  }

  /** Called when a job first finds no host with room for it. */
  onCapacityNeeded(fn: () => void): void {
    this.onStarved = fn;
  }

  setConcurrencyLimits(limits: Record<string, number>, defaultLimit?: number): void {
    this.concurrencyLimits = limits;
    this.defaultRepoConcurrency = defaultLimit;
  }

  /** Returns the concurrency cap for owner/repo, checking specific then org-wildcard then default. */
  private limitFor(owner: string, repo: string): number | undefined {
    return this.concurrencyLimits[`${owner}/${repo}`]
      ?? this.concurrencyLimits[`${owner}/*`]
      ?? this.defaultRepoConcurrency;
  }

  constructor(
    private readonly queue: JobQueue,
    private readonly pool: WorkerPool,
    private readonly packing: RouterPackingOptions = {},
  ) {
    queue.on('job', () => this.onJob());
    // Periodic retry for jobs that had no available worker when enqueued
    this.timer = setInterval(() => this.drain(), 500);
    this.timer.unref();
  }

  private onJob(): void {
    if (this.queue.depth <= COALESCE_DEPTH) { this.drain(); return; }
    this.coalesceTimer ??= setTimeout(() => {
      this.coalesceTimer = undefined;
      this.drain();
    }, COALESCE_MS).unref();
  }

  private drain(): void {
    if (this.stopped) return;
    if (!this.shared) { this.drainLocal(); return; }
    if (this.pass) { this.passAgain = true; return; }
    this.pass = this.drainShared(this.shared)
      .catch(err => logEvent('router', 'error', 'dispatch pass failed:', err))
      .finally(() => {
        this.pass = null;
        if (this.passAgain) { this.passAgain = false; this.drain(); }
      });
  }

  /** Single-scheduler dispatch: this process owns the queue, so placing a job is enough. */
  private drainLocal(): void {
    const batch = this.queue.takeAll();
    if (batch.length === 0) return;
    const dispatched = new Set<Job>();
    try {
      this.place(batch, p => {
        dispatched.add(p.job);
        this.onDispatched(p);
        this.send(p);
      });
    } finally {
      // Anything not dispatched (including after an unexpected throw) must return to the queue.
      const rest = batch.filter(j => !dispatched.has(j)).sort((a, b) => a.queuedAt.getTime() - b.queuedAt.getTime());
      for (const job of rest) this.queue.putBack(job);
      this.queue.commit([...dispatched]);
    }
  }

  /** Multi-replica dispatch: hold capacity, claim the jobs in Redis, then send only the ones we won. */
  private async drainShared(shared: RedisQueueBackend): Promise<void> {
    if (this.uncertain.length > 0) await this.resolveUncertain(shared);

    const batch = [...this.queue.jobs()];
    if (batch.length === 0) return;
    const held: Placement[] = [];
    this.place(batch, p => held.push(p));
    if (held.length === 0) return;

    const requests: ClaimRequest[] = held.map(({ job, workerId }) => ({ job, workerId, limit: this.limitFor(job.owner, job.repo) }));
    let results;
    try {
      results = await shared.claim(requests);
    } catch (err) {
      for (const p of held) this.pool.unhold(p.workerId, p.assignment);
      this.uncertain.push(...held.map(p => p.job));
      throw err;
    }

    // Losing a claim frees the capacity held for it, so look for other jobs right away.
    if (results.includes('gone')) this.passAgain = true;

    const leaving: string[] = [];
    held.forEach((p, i) => {
      if (results[i] !== 'won') {
        this.pool.unhold(p.workerId, p.assignment);
        if (results[i] === 'gone') leaving.push(p.job.id); // another replica took it, or it was cancelled
        return;
      }
      leaving.push(p.job.id);
    });
    this.queue.removeLocal(leaving);

    held.forEach((p, i) => {
      if (results[i] !== 'won') return;
      this.onDispatched(p);
      this.send(p);
    });
  }

  /** Sends a dispatched job to its worker, first fetching a just-in-time config if the worker can use one. */
  private send(p: Placement): void {
    if (!this.jit || !this.pool.supportsJit(p.workerId)) {
      this.finishSend(p);
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer in ${JIT_WAIT_MS} ms`)), JIT_WAIT_MS);
    });
    const sending = Promise.race([this.jit(p.job), timeout])
      .catch(err => {
        logEvent('router', 'warn', `just-in-time config for job ${p.job.id} failed, using a registration token:`, err);
        return undefined;
      })
      .then(jitConfig => {
        p.assignment.jitConfig = jitConfig;
        this.finishSend(p);
      })
      .finally(() => {
        clearTimeout(timer);
        this.sending.delete(sending);
      });
    this.sending.add(sending);
  }

  private finishSend({ job, workerId, assignment }: Placement): void {
    const ours = this.pool.isRunning(workerId, job.id);
    if (ours && this.pool.deliver(workerId, assignment)) return;
    // The worker went away first. Without Redis, whoever removed it has already requeued the job.
    if (ours) this.pool.releaseJob(workerId, job.id);
    if (ours || this.shared) this.queue.requeue(job, workerId);
    this.metaCache?.delete(job.id);
  }

  /** Returns jobs to the queue if a claim went through but its reply was lost. No-op for the others. */
  private async resolveUncertain(shared: RedisQueueBackend): Promise<void> {
    const jobs = this.uncertain;
    this.uncertain = [];
    for (const [i, job] of jobs.entries()) {
      try {
        // If another replica won it since, `worker` points at one of that replica's workers.
        await shared.requeueIfUndelivered(job, id => this.pool.hasWorker(id));
      } catch (err) {
        this.uncertain.push(...jobs.slice(i));
        throw err;
      }
    }
  }

  /** Runs one placement pass, holding capacity and calling onPlaced for each job that fits. */
  private place(batch: Job[], onPlaced: (p: Placement) => void): void {
    const now = Date.now();
    const tierRank = new Map(TIER_PRIORITY.map((t, i) => [t, i]));
    const ordered = orderForPacking(
      batch, now, this.packing.agingMs ?? 60_000,
      j => tierRank.get(j.tier) ?? TIER_PRIORITY.length,
      j => jobVmSize(j),
    );
    const reserveAfterMs = this.packing.reserveAfterMs ?? 30_000;
    // Capacity only shrinks during a pass, so once a shape fails every later job of that shape fails too.
    const full = new Set<string>();
    const reservationTried = new Set<string>();
    const reserved = this.pool.reservedJobIds();
    const placedPerRepo = new Map<string, number>();

    for (const job of ordered) {
      const { vcpus, memoryMiB } = jobVmSize(job);

      // Per-repo concurrency limit — hold the job in queue until a slot opens. With several replicas
      // this only counts local jobs; the Redis claim enforces the limit across all of them.
      const repoKey = `${job.owner}/${job.repo}`;
      const limit = this.limitFor(job.owner, job.repo);
      if (limit !== undefined) {
        const pending = this.shared ? (placedPerRepo.get(repoKey) ?? 0) : 0;
        if (this.pool.runningJobsFor(job.owner, job.repo) + pending >= limit) continue;
      }

      const shape = `${vcpus}/${memoryMiB}/${[...job.labels].sort().join(',')}`;
      if (full.has(shape) && !reserved.has(job.id)) {
        this.signalStarved(job);
        // One attempt per shape is enough: reserveFor picks hosts by shape and has a fleet-wide budget.
        if (now - job.queuedAt.getTime() >= reserveAfterMs && !reservationTried.has(shape)) {
          reservationTried.add(shape);
          this.onUnplaced(job, now, reserveAfterMs, vcpus, memoryMiB);
        }
        continue;
      }
      if (!this.ensureToken(job, now)) continue;

      const workerId = this.pool.bestWorker(job.labels, vcpus, memoryMiB, job.id);
      if (!workerId) {
        this.signalStarved(job);
        full.add(shape);
        if (now - job.queuedAt.getTime() >= reserveAfterMs) reservationTried.add(shape);
        this.onUnplaced(job, now, reserveAfterMs, vcpus, memoryMiB);
        continue;
      }
      if (!this.pool.hold(workerId, { vcpus, memoryMiB })) continue;

      // Parse per-job Docker mirror override from label: extras=docker-mirror=<url>
      const mirrorLabel = job.labels.find(l => l.toLowerCase().startsWith('extras=docker-mirror='));
      placedPerRepo.set(repoKey, (placedPerRepo.get(repoKey) ?? 0) + 1);
      onPlaced({
        job,
        workerId,
        assignment: {
          jobId: job.id,
          owner: job.owner,
          repo: job.repo,
          runId: job.runId,
          runnerToken: job.runnerToken,
          runnerUrl: job.runnerUrl,
          labels: job.labels,
          tier: job.tier,
          vcpus,
          memoryMiB,
          registryMirror: mirrorLabel?.slice('extras=docker-mirror='.length),
          debugUser: job.debugUser ?? debugUser(job.labels),
        },
      });
    }
  }

  private onUnplaced(job: Job, now: number, reserveAfterMs: number, vcpus: number, memoryMiB: number): void {
    const waitedMs = now - job.queuedAt.getTime();
    // Warn if no worker could ever handle this job (e.g. fleet misconfigured for this size)
    if (waitedMs > STALE_JOB_WARN_MS && !this.pool.canAnyWorkerEverHandle(vcpus, memoryMiB, job.labels)) {
      logEvent('router', 'warn', `job ${job.id} queued ${Math.round(waitedMs / 60_000)}m with no capable workers — check fleet config for size ${vcpus}vCPU/${memoryMiB}MiB`);
    } else if (waitedMs >= reserveAfterMs) {
      this.pool.reserveFor(job.id, job.labels, { vcpus, memoryMiB });
    }
  }

  private signalStarved(job: Job): void {
    if (!this.onStarved || this.starved.has(job)) return;
    this.starved.add(job);
    this.onStarved();
  }

  private onDispatched({ job, workerId }: Placement): void {
    this.pool.releaseReservation(job.id);
    recordJobDispatched(job.tier, job.queuedAt);
    addJobSpanEvent(job.id, 'dispatched', { workerId });
    job.dispatchedAt = undefined; // trackJob stamps this dispatch
    job.started = undefined;
    this.pool.trackJob(workerId, job);
    this.metaCache?.set(job.id, { owner: job.owner, repo: job.repo, runId: job.runId, tier: job.tier, labels: job.labels, githubJobId: job.githubJobId });
    void this.jobHistory?.record({
      jobId:             job.id,
      status:            'dispatched',
      workerId:          workerId,
      owner:             job.owner,
      repo:              job.repo,
      runId:             job.runId,
      tier:              job.tier,
      labels:            job.labels,
      timestamp:         new Date(),
      dispatchLatencyMs: Date.now() - job.queuedAt.getTime(),
    }).catch(err => logEvent('router', 'error', 'history record error:', err));
  }

  /** True if the job can be dispatched now; otherwise fetches a fresh token and the job goes in a later pass. */
  private ensureToken(job: Job, now: number): boolean {
    const tokens = this.tokens;
    if (!tokens) return true;
    const usable = job.runnerToken !== '' && (job.tokenExpiresAt === undefined || job.tokenExpiresAt - now > TOKEN_MARGIN_MS);
    if (usable) return true;

    const key = `${job.owner}/${job.repo}`;
    if (this.refreshing.has(key)) return false;
    this.refreshing.add(key);
    void tokens.createRunnerToken(job.owner, job.repo).then(({ token, expiresAt, runnerUrl }) => {
      for (const j of this.queue.jobs()) {
        if (j.owner !== job.owner || j.repo !== job.repo) continue;
        j.runnerToken = token;
        j.tokenExpiresAt = expiresAt;
        j.runnerUrl ??= runnerUrl;
      }
      this.refreshing.delete(key);
      this.drain();
    }, err => {
      logEvent('router', 'warn', `runner token refresh for ${key} failed, retrying:`, err);
      setTimeout(() => this.refreshing.delete(key), 5_000).unref();
    });
    return false;
  }

  /** Stops dispatching and waits for a pass in progress, so no claimed job is left undelivered. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    clearTimeout(this.coalesceTimer);
    await this.pass;
    await Promise.all(this.sending);
  }
}
