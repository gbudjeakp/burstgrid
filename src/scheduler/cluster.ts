import type { ClusterEvent, RedisQueueBackend } from '../backends/redis.js';
import type { WorkerSnapshot } from '../backends/types.js';
import type { Job, WorkerHeartbeat, WorkerRegistration } from '../types/index.js';
import { logEvent } from '../telemetry/index.js';
import { normalizeLabel } from './labels.js';
import type { PackingPolicy, SimHost } from './packing.js';
import type { JobMetaCache } from './job-meta-cache.js';
import type { JobQueue } from './queue.js';
import type { FleetView, WorkerPool } from './worker-pool.js';

const LEASE_MS = 15_000;
const LEASE_RENEW_MS = 5_000;
const RESYNC_MS = 10_000;
/** A worker silent this long is gone. Longer than the pool's own timeout, so the owning replica acts first. */
const WORKER_LOST_MS = 150_000;

/**
 * Lets any number of scheduler replicas act as one scheduler.
 *
 * Each worker holds a stream to one replica (its owner), which is the only one that dispatches to it.
 * Everything else a worker or GitHub sends may land on any replica: shared state goes to Redis and the
 * owner is told over pub/sub. If a replica dies, its workers reconnect elsewhere and bring their running
 * jobs with them. One replica holds a lease to do the jobs that must happen once: scaling up and
 * polling GitHub for missed webhooks.
 *
 * Pub/sub is only a fast path. resync() repairs anything a lost message left behind.
 */
export class ClusterCoordinator {
  private leader = false;
  private leaseUntil = 0;
  private readonly timers: NodeJS.Timeout[] = [];
  private onRepo?: (owner: string, repo: string) => void;

  constructor(
    readonly redis: RedisQueueBackend,
    private readonly pool: WorkerPool,
    private readonly queue: JobQueue,
    private readonly cache?: JobMetaCache,
  ) {}

  get isLeader(): boolean {
    return this.leader && Date.now() < this.leaseUntil;
  }

  async start(): Promise<void> {
    await this.redis.subscribe(event => this.handle(event));
    await this.resync();
    await this.renewLease();
    const every = (ms: number, what: string, fn: () => Promise<void>): void => {
      const timer = setInterval(() => void fn().catch(err => logEvent('cluster', 'error', `${what} failed:`, err)), ms);
      timer.unref();
      this.timers.push(timer);
    };
    every(LEASE_RENEW_MS, 'lease renewal', () => this.renewLease());
    every(RESYNC_MS, 'queue resync', () => this.resync());
    every(30_000, 'lost worker sweep', () => this.sweepLostWorkers());
  }

  async stop(): Promise<void> {
    for (const t of this.timers) clearInterval(t);
    this.leader = false;
    await this.redis.releaseLeadership().catch(() => undefined);
  }

  onRepoSeen(fn: (owner: string, repo: string) => void): void {
    this.onRepo = fn;
  }

  announceRepo(owner: string, repo: string): void {
    void this.redis.publish({ op: 'repo', owner, repo }).catch(() => undefined);
  }

  // ── Workers ─────────────────────────────────────────────────────────────────

  async register(reg: WorkerRegistration): Promise<void> {
    const previous = await this.redis.getWorker(reg.workerId);
    const now = Date.now();
    await this.redis.saveWorker({
      ...reg,
      capabilities:  reg.capabilities.map(normalizeLabel),
      freeSlots:     previous?.freeSlots ?? reg.totalSlots,
      freeVcpus:     previous?.freeVcpus ?? reg.totalVcpus,
      freeMemoryMiB: previous?.freeMemoryMiB ?? reg.totalMemoryMiB,
      registeredAt:  previous?.registeredAt ?? now,
      cordoned:      previous?.cordoned ?? false,
      lastSeen:      now,
    });
  }

  /** Makes this replica the worker's owner; attach its stream next. False if the worker never registered. */
  async takeOwnership(workerId: string): Promise<boolean> {
    const snapshot = await this.redis.getWorker(workerId);
    if (!snapshot) return false;
    // Tell the previous owner to let go before reading the job list, so it can't add to it afterwards.
    await this.redis.publish({ op: 'owned', workerId });
    this.pool.adopt(snapshot, await this.redis.inflightJobs(workerId));
    return true;
  }

  async heartbeat(hb: WorkerHeartbeat): Promise<boolean> {
    const snapshot = await this.redis.getWorker(hb.workerId);
    if (!snapshot) return false;
    await this.redis.saveWorker({
      ...snapshot,
      freeSlots: hb.freeSlots, freeVcpus: hb.freeVcpus, freeMemoryMiB: hb.freeMemoryMiB, lastSeen: Date.now(),
    });
    if (this.pool.hasWorker(hb.workerId)) this.applyHeartbeat(hb);
    else await this.redis.publish({ op: 'heartbeat', heartbeat: hb });
    return true;
  }

  /** Drops a finished job everywhere. Returns the job, or null if it was no longer running on this worker. */
  async finishJob(jobId: string, workerId: string): Promise<Job | null> {
    const job = await this.redis.get(jobId);
    const finished = job !== null && await this.redis.finish(job, workerId);
    this.pool.releaseJob(workerId, jobId);
    await this.redis.publish({ op: 'released', workerId, jobId });
    return finished ? job : null;
  }

  /** Removes a worker and returns its running jobs to the queue. Safe to call from any replica. */
  async evict(workerId: string): Promise<number> {
    this.pool.unregister(workerId);
    await this.redis.publish({ op: 'forget', workerId });
    const jobs = await this.redis.inflightJobs(workerId);
    for (const job of jobs) this.queue.requeue(job);
    await this.redis.removeWorker(workerId);
    return jobs.length;
  }

  async cordon(workerId: string): Promise<void> {
    this.pool.cordon(workerId);
    await this.redis.publish({ op: 'cordon', workerId });
    const snapshot = await this.redis.getWorker(workerId);
    if (snapshot) await this.redis.saveWorker({ ...snapshot, cordoned: true });
  }

  async findWorkerByEc2InstanceId(ec2InstanceId: string): Promise<string | null> {
    return (await this.fleet()).findWorkerByEc2InstanceId(ec2InstanceId);
  }

  async fleet(): Promise<ClusterFleetView> {
    return new ClusterFleetView(await this.redis.allWorkers(), this.pool);
  }

  // ── Internals ───────────────────────────────────────────────────────────────

  private handle(event: ClusterEvent): void {
    switch (event.op) {
      case 'add':       this.queue.addLocal(event.job); break;
      case 'remove':    this.queue.removeLocal(event.ids); break;
      case 'owned':
      case 'forget':    this.pool.unregister(event.workerId); break;
      case 'cordon':    this.pool.cordon(event.workerId); break;
      case 'heartbeat': this.applyHeartbeat(event.heartbeat); break;
      case 'running':   this.cache?.touchStatus(event.jobId); break;
      case 'repo':      this.onRepo?.(event.owner, event.repo); break;
      case 'released':
        this.pool.releaseJob(event.workerId, event.jobId);
        this.cache?.delete(event.jobId);
        break;
    }
  }

  private applyHeartbeat(hb: WorkerHeartbeat): void {
    for (const job of this.pool.heartbeat(hb)) {
      void this.recoverJob(job, hb.workerId)
        .catch(err => logEvent('cluster', 'error', `release of ${job.id} failed:`, err));
      this.cache?.delete(job.id);
    }
  }

  /** Handles a job its worker doesn't know about. */
  private async recoverJob(job: Job, workerId: string): Promise<void> {
    if (await this.redis.requeue(job, { workerId, unstartedOnly: true })) {
      logEvent('cluster', 'warn', `job ${job.id} never reached ${workerId}; queued again`);
      this.pool.releaseJob(workerId, job.id);
      this.queue.addLocal(job);
      return;
    }
    // It ran, but its final report was lost. If GitHub still shows it queued, the reconciler starts over.
    logEvent('cluster', 'warn', `job ${job.id} is no longer running on ${workerId}; releasing it`);
    if (await this.finishJob(job.id, workerId) && job.githubJobId !== undefined) {
      await this.redis.releaseProvision(job.githubJobId);
    }
  }

  /** Makes the local queue match Redis. */
  async resync(): Promise<void> {
    const before = new Set([...this.queue.jobs()].map(j => j.id));
    const shared = await this.redis.queuedIds();
    const inShared = new Set(shared);
    // Only drop jobs we already had before the read; newer ones may simply not be in it.
    this.queue.removeLocal([...before].filter(id => !inShared.has(id)));
    const missing = shared.filter(id => !before.has(id));
    if (missing.length === 0) return;
    for (const job of await this.redis.getMany(missing)) this.queue.addLocal(job);
  }

  private async renewLease(): Promise<void> {
    const asked = Date.now();
    const held = await this.redis.holdLeadership(LEASE_MS);
    if (held !== this.leader) logEvent('cluster', 'info', held ? 'this replica is now the leader' : 'no longer the leader');
    this.leader = held;
    this.leaseUntil = asked + LEASE_MS;
  }

  /** Recovers jobs from workers whose owner died with them. */
  private async sweepLostWorkers(): Promise<void> {
    if (!this.isLeader) return;
    const cutoff = Date.now() - WORKER_LOST_MS;
    for (const w of await this.redis.allWorkers()) {
      if (w.lastSeen >= cutoff) continue;
      const requeued = await this.evict(w.workerId);
      logEvent('cluster', 'warn', `worker ${w.workerId} is gone; requeued ${requeued} job(s)`);
    }
  }
}

/** A point-in-time view of every replica's workers, for sizing the fleet. Up to one heartbeat (10 s) old. */
export class ClusterFleetView implements FleetView {
  private readonly live: WorkerSnapshot[];

  constructor(private readonly workers: WorkerSnapshot[], private readonly pool: WorkerPool) {
    this.live = workers.filter(w => !w.cordoned);
    // A label pinned by another replica's worker must pin jobs here too.
    for (const w of workers) pool.reserveLabels(w.capabilities);
  }

  get packingPolicy(): PackingPolicy { return this.pool.packingPolicy; }
  requiredLabels(labels: string[]): string[] { return this.pool.requiredLabels(labels); }

  placementHosts(): SimHost[] {
    return this.live.map(w => ({
      freeSlots: w.freeSlots,
      freeVcpus: w.freeVcpus,
      freeMemoryMiB: w.freeMemoryMiB,
      totalVcpus: w.totalVcpus,
      totalMemoryMiB: w.totalMemoryMiB,
      capabilities: w.capabilities,
      activeJobs: w.totalSlots - w.freeSlots,
    }));
  }

  fleetWorkerCount(fleet: string): number {
    return this.workers.filter(w => w.fleet === fleet).length;
  }

  fleetFreeSlots(fleet: string): number {
    return this.live.filter(w => w.fleet === fleet).reduce((n, w) => n + w.freeSlots, 0);
  }

  findWorkerByEc2InstanceId(ec2InstanceId: string): string | null {
    return this.workers.find(w => w.ec2InstanceId === ec2InstanceId || w.instanceId === ec2InstanceId)?.workerId ?? null;
  }

  /** Idle workers across the cluster, in an order every replica agrees on. */
  idleWorkerIds(): string[] {
    return this.live.filter(w => w.freeSlots === w.totalSlots).map(w => w.workerId).sort();
  }
}
