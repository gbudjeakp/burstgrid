import { EventEmitter } from 'node:events';
import type { Job } from '../types/index.js';
import { ExecutionTier } from '../types/index.js';
import type { RedisQueueBackend } from '../backends/redis.js';
import { logEvent } from '../telemetry/index.js';
import { DEFAULT_IGNORE_LABELS, isIgnoredJob } from './labels.js';

export const TIER_PRIORITY: ExecutionTier[] = [
  ExecutionTier.Critical,
  ExecutionTier.Standard,
  ExecutionTier.GpuAI,
  ExecutionTier.HighDensity,
  ExecutionTier.Overflow,
];

const ARRIVAL_HISTORY_MS = 10 * 60_000;

/**
 * Queued jobs, by tier. With Redis attached, Redis is the source of truth shared by every scheduler
 * replica and this class is a local mirror of it: replicas learn about adds and removals over pub/sub
 * (see ClusterCoordinator), and a job is only dispatched after winning an atomic claim.
 */
export class JobQueue extends EventEmitter {
  private readonly queues = new Map<ExecutionTier, Job[]>(
    TIER_PRIORITY.map(t => [t, []]),
  );
  /** GitHub job ID → our job ID for queued jobs; used for dedupe and cancellation. */
  private readonly byGithubId = new Map<number, string>();
  private shared?: RedisQueueBackend;
  private arrivals: Array<{ at: number; labels: string[] }> = [];
  private ignorePatterns: string[] = DEFAULT_IGNORE_LABELS;
  private sizer?: (job: Job) => Promise<unknown>;

  attachRedis(backend: RedisQueueBackend): void {
    this.shared = backend;
  }

  /** Called on each new job before it is stored, e.g. to pick a size for burstgrid:size=auto. */
  setSizer(sizer: (job: Job) => Promise<unknown>): void {
    this.sizer = sizer;
  }

  setIgnoreLabels(patterns: string[]): void {
    this.ignorePatterns = patterns;
  }

  /** False for jobs meant for other runners, such as GitHub-hosted `ubuntu-latest`. */
  accepts(labels: string[]): boolean {
    return !isIgnoredJob(labels, this.ignorePatterns);
  }

  /**
   * Resolves once the job is durable: true if queued, false if another replica already queued the same
   * GitHub job. With Redis, rejects (and queues nothing) if it could not be stored.
   */
  async enqueue(job: Job): Promise<boolean> {
    job.queuedAt = new Date();
    // Sizing must never block a job: without a size it runs at its labels' size.
    if (this.sizer) await this.sizer(job).catch(() => undefined);
    if (this.shared) {
      if (!await this.shared.enqueue(job)) return false;
      this.addLocal(job);
      return true;
    }
    this.addLocal(job);
    return true;
  }

  /** Adds to the in-memory queue only. Idempotent by job ID. */
  addLocal(job: Job): void {
    if (this.shared && this.has(job)) return;
    this.arrivals.push({ at: Date.now(), labels: job.labels });
    this.queues.get(job.tier)!.push(job);
    this.index(job);
    this.emit('job');
  }

  dequeue(): Job | undefined {
    for (const tier of TIER_PRIORITY) {
      const job = this.queues.get(tier)!.shift();
      if (!job) continue;
      this.unindex(job);
      if (this.depth === 0) this.emit('drain');
      return job;
    }
    return undefined;
  }

  /** Puts a dispatched job back after its worker was lost; pass the worker if the job may have moved on since. */
  requeue(job: Job, workerId?: string): void {
    if (this.shared) {
      // Redis decides: another replica may have requeued or finished it already.
      void this.shared.requeue(job, { workerId }).then(
        requeued => { if (requeued) this.addLocal(job); },
        err => logEvent('queue', 'error', `requeue of ${job.id} failed:`, err),
      );
      return;
    }
    this.queues.get(job.tier)!.unshift(job);
    this.index(job);
  }

  /**
   * Takes every queued job (priority order) for a dispatch pass. Each job must come back via
   * putBack() or commit().
   */
  takeAll(): Job[] {
    const all = [...this.jobs()];
    for (const q of this.queues.values()) q.length = 0;
    return all;
  }

  /** Returns a job that couldn't be dispatched this pass. */
  putBack(job: Job): void {
    this.queues.get(job.tier)!.push(job);
  }

  /** Marks taken jobs as dispatched and signals drain if nothing is left. */
  commit(jobs: Job[]): void {
    if (jobs.length === 0) return;
    for (const job of jobs) this.unindex(job);
    if (this.depth === 0) this.emit('drain');
  }

  /** Drops jobs from the in-memory queue only (dispatched, cancelled, or claimed by another replica). */
  removeLocal(ids: Iterable<string>): void {
    const gone = new Set(ids);
    if (gone.size === 0) return;
    const before = this.depth;
    for (const [tier, q] of this.queues) {
      if (!q.some(j => gone.has(j.id))) continue;
      this.queues.set(tier, q.filter(j => {
        if (!gone.has(j.id)) return true;
        this.unindex(j);
        return false;
      }));
    }
    if (before > 0 && this.depth === 0) this.emit('drain');
  }

  hasGithubJob(githubJobId: number): boolean {
    return this.byGithubId.has(githubJobId);
  }

  /** Removes a queued job that GitHub cancelled. Returns false if it was not queued. */
  async cancelGithubJob(githubJobId: number): Promise<boolean> {
    const id = this.byGithubId.get(githubJobId);
    if (!id) return false;
    this.removeLocal([id]);
    await this.shared?.remove(id);
    return true;
  }

  /** Iterates all queued jobs across all tiers in priority order. */
  *jobs(): IterableIterator<Job> {
    for (const tier of TIER_PRIORITY) {
      yield* this.queues.get(tier)!;
    }
  }

  /** Labels of jobs enqueued within the last windowMs; the autoscaler derives the arrival rate from this. */
  recentArrivals(windowMs: number): string[][] {
    const cutoff = Date.now() - windowMs;
    const expired = Date.now() - ARRIVAL_HISTORY_MS;
    if (this.arrivals.length > 0 && this.arrivals[0].at < expired) {
      this.arrivals = this.arrivals.filter(a => a.at >= expired);
    }
    return this.arrivals.filter(a => a.at >= cutoff).map(a => a.labels);
  }

  get depth(): number {
    let n = 0;
    for (const q of this.queues.values()) n += q.length;
    return n;
  }

  private has(job: Job): boolean {
    if (job.githubJobId !== undefined) return this.byGithubId.get(job.githubJobId) === job.id;
    return this.queues.get(job.tier)!.some(j => j.id === job.id);
  }

  private index(job: Job): void {
    if (job.githubJobId !== undefined) this.byGithubId.set(job.githubJobId, job.id);
  }

  private unindex(job: Job): void {
    if (job.githubJobId !== undefined && this.byGithubId.get(job.githubJobId) === job.id) {
      this.byGithubId.delete(job.githubJobId);
    }
  }
}
