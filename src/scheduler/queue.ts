import { EventEmitter } from 'node:events';
import type { Job } from '../types/index.js';
import { ExecutionTier } from '../types/index.js';
import type { RedisQueueBackend } from '../backends/redis.js';
import { logEvent } from '../telemetry/index.js';

export const TIER_PRIORITY: ExecutionTier[] = [
  ExecutionTier.Critical,
  ExecutionTier.Standard,
  ExecutionTier.GpuAI,
  ExecutionTier.HighDensity,
  ExecutionTier.Overflow,
];

export class JobQueue extends EventEmitter {
  private readonly queues = new Map<ExecutionTier, Job[]>(
    TIER_PRIORITY.map(t => [t, []]),
  );
  private redisBackend?: RedisQueueBackend;
  private arrivals: Array<{ at: number; labels: string[] }> = [];

  /** Attach a Redis backend for job durability and cross-instance pub/sub wakeup. */
  attachRedis(backend: RedisQueueBackend): void {
    this.redisBackend = backend;
    void backend.subscribeJobNotifications(() => this.emit('job'));
  }

  /** Restore jobs persisted in Redis into the in-memory queue (call once on startup). */
  async restoreFromRedis(): Promise<void> {
    if (!this.redisBackend) return;
    let count = 0;
    for await (const job of this.redisBackend.jobs()) {
      job.queuedAt = new Date(job.queuedAt); // re-hydrate Date from JSON
      this.queues.get(job.tier)!.push(job);
      count++;
    }
    if (count > 0) logEvent('queue', 'info', `restored ${count} jobs from Redis`);
  }

  enqueue(job: Job): void {
    job.queuedAt = new Date();
    this.arrivals.push({ at: Date.now(), labels: job.labels });
    this.queues.get(job.tier)!.push(job);
    this.emit('job');
    void this.redisBackend?.enqueue(job).catch(err =>
      logEvent('queue', 'error', 'Redis enqueue error:', err),
    );
  }

  dequeue(): Job | undefined {
    for (const tier of TIER_PRIORITY) {
      const q = this.queues.get(tier)!;
      if (q.length > 0) {
        const job = q.shift()!;
        void this.redisBackend?.removeById(job.id).catch(err =>
          logEvent('queue', 'error', 'Redis remove error:', err),
        );
        if (this.depth === 0) this.emit('drain');
        return job;
      }
    }
    return undefined;
  }

  requeue(job: Job): void {
    this.queues.get(job.tier)!.unshift(job);
    void this.redisBackend?.requeue(job).catch(err =>
      logEvent('queue', 'error', 'Redis requeue error:', err),
    );
  }

  /**
   * Takes every queued job (priority order) for a dispatch pass without touching Redis, so jobs
   * that can't be placed stay durable. Each job must come back via putBack() or commit().
   */
  takeAll(): Job[] {
    const all: Job[] = [];
    for (const tier of TIER_PRIORITY) {
      const q = this.queues.get(tier)!;
      all.push(...q);
      q.length = 0;
    }
    return all;
  }

  /** Returns a job that couldn't be dispatched this pass. In-memory only — Redis still holds it. */
  putBack(job: Job): void {
    this.queues.get(job.tier)!.push(job);
  }

  /** Marks taken jobs as dispatched: drops them from Redis and signals drain if nothing is left. */
  commit(jobs: Job[]): void {
    if (jobs.length === 0) return;
    for (const job of jobs) {
      void this.redisBackend?.removeById(job.id).catch(err =>
        logEvent('queue', 'error', 'Redis remove error:', err),
      );
    }
    if (this.depth === 0) this.emit('drain');
  }

  /** Iterates all queued jobs across all tiers in priority order (for autoscaler counting). */
  *jobs(): IterableIterator<Job> {
    for (const tier of TIER_PRIORITY) {
      yield* this.queues.get(tier)!;
    }
  }

  /** Labels of jobs enqueued within the last windowMs; the autoscaler derives the arrival rate from this. */
  recentArrivals(windowMs: number): string[][] {
    const cutoff = Date.now() - windowMs;
    if (this.arrivals.length > 0 && this.arrivals[0].at < Date.now() - 10 * 60_000) {
      this.arrivals = this.arrivals.filter(a => a.at >= Date.now() - 10 * 60_000);
    }
    return this.arrivals.filter(a => a.at >= cutoff).map(a => a.labels);
  }

  get depth(): number {
    return [...this.queues.values()].reduce((sum, q) => sum + q.length, 0);
  }
}
