import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { ExecutionTier, type Job, type JobUsage } from '../types/index.js';
import { HISTORY_RUNS, redisUsageKey, type UsageHistoryStore } from '../scheduler/sizing.js';

/** Every usage-history key, for the sizing report. */
const USAGE_KEYS = 'burstgrid:usage:keys';
import type { WorkerSnapshot } from './types.js';

/**
 * Shared scheduler state. Every multi-step change to a job is one Lua script, so any number of
 * scheduler replicas can race on the same job and exactly one wins.
 *
 *   queue            ZSET  queued job IDs, lowest score dispatched first
 *   job:<id>         HASH  the job; `worker` is set while it is dispatched
 *   inflight:<wid>   SET   job IDs running on a worker
 *   running:<o>/<r>  ZSET  running job IDs per repo (concurrency limits), scored by claim time
 *   worker:<wid>     HASH  worker registration plus latest heartbeat
 *   workers          SET   known worker IDs
 *   provisioned:<n>  STR   GitHub job IDs that already have a runner
 */
const P = 'burstgrid:';
const QUEUE = `${P}queue`;
const WORKERS = `${P}workers`;
const LEADER = `${P}leader`;
const LAUNCHES = `${P}launches`;
const EVENTS = `${P}events`;
const jobKey = (id: string): string => `${P}job:${id}`;
const inflightKey = (workerId: string): string => `${P}inflight:${workerId}`;
const runningKey = (job: Pick<Job, 'owner' | 'repo'>): string => `${P}running:${job.owner}/${job.repo}`;
const workerKey = (id: string): string => `${P}worker:${id}`;
const provisionKey = (id: number): string => `${P}provisioned:${id}`;

/** GitHub kills jobs after 5 days, so a dispatched job older than this is certainly gone. */
const INFLIGHT_TTL_S = 6 * 24 * 3_600;
const PROVISION_TTL_S = 30 * 60;

// Lower score = dispatched sooner
const TIER_SCORE: Record<ExecutionTier, number> = {
  [ExecutionTier.Critical]:    10_000_000_000_000,
  [ExecutionTier.Standard]:    20_000_000_000_000,
  [ExecutionTier.GpuAI]:       30_000_000_000_000,
  [ExecutionTier.HighDensity]: 40_000_000_000_000,
  [ExecutionTier.Overflow]:    50_000_000_000_000,
};
const score = (job: Job): number => TIER_SCORE[job.tier] + job.queuedAt.getTime();

// KEYS queue job provisioned | ARGV id score replica ttl field value... -> 0 if the GitHub job already has a runner.
// Dedupe and storage are one step: a crash between them would leave a job marked as handled but never queued.
const ENQUEUE = `
if KEYS[3] ~= '' and not redis.call('SET', KEYS[3], ARGV[3], 'NX', 'EX', ARGV[4]) then return 0 end
redis.call('HSET', KEYS[2], unpack(ARGV, 5))
redis.call('ZADD', KEYS[1], ARGV[2], ARGV[1])
return 1`;

// KEYS queue job inflight running | ARGV id worker now limit ttl -> 1 won, 0 gone, -1 repo at its limit
const CLAIM = `
if not redis.call('ZSCORE', KEYS[1], ARGV[1]) then return 0 end
redis.call('ZREMRANGEBYSCORE', KEYS[4], '-inf', tonumber(ARGV[3]) - tonumber(ARGV[5]) * 1000)
local limit = tonumber(ARGV[4])
if limit > 0 and redis.call('ZCARD', KEYS[4]) >= limit then return -1 end
redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('HSET', KEYS[2], 'worker', ARGV[2], 'dispatchedAt', ARGV[3])
redis.call('EXPIRE', KEYS[2], ARGV[5])
redis.call('SADD', KEYS[3], ARGV[1])
redis.call('EXPIRE', KEYS[3], ARGV[5])
redis.call('ZADD', KEYS[4], ARGV[3], ARGV[1])
redis.call('EXPIRE', KEYS[4], ARGV[5])
return 1`;

// KEYS queue job running | ARGV id score inflightPrefix worker unstartedOnly -> 1 if this call moved it back to the queue.
// With a worker given, a job that has since moved to another worker is left alone.
const REQUEUE = `
local worker = redis.call('HGET', KEYS[2], 'worker')
if not worker or (ARGV[4] ~= '' and worker ~= ARGV[4]) then return 0 end
if ARGV[5] == '1' and redis.call('HEXISTS', KEYS[2], 'started') == 1 then return 0 end
redis.call('HDEL', KEYS[2], 'worker', 'dispatchedAt', 'started')
redis.call('PERSIST', KEYS[2])
redis.call('SREM', ARGV[3] .. worker, ARGV[1])
redis.call('ZREM', KEYS[3], ARGV[1])
redis.call('ZADD', KEYS[1], ARGV[2], ARGV[1])
return 1`;

// KEYS job running | ARGV id inflightPrefix worker -> 1 if the job was dispatched to this worker and is now finished.
// A late report from a worker the job was taken away from must not end its second run elsewhere.
const FINISH = `
local worker = redis.call('HGET', KEYS[1], 'worker')
if worker ~= ARGV[3] then return 0 end
redis.call('SREM', ARGV[2] .. worker, ARGV[1])
redis.call('ZREM', KEYS[2], ARGV[1])
redis.call('DEL', KEYS[1])
return 1`;

// KEYS job | ARGV worker
const MARK_STARTED = `
if redis.call('HGET', KEYS[1], 'worker') == ARGV[1] then redis.call('HSET', KEYS[1], 'started', '1') end
return 1`;

// KEYS calls | ARGV now windowMs limit member -> 1 if this call still fits in the sliding window
const TAKE_BUDGET = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', tonumber(ARGV[1]) - tonumber(ARGV[2]))
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[3]) then return 0 end
redis.call('ZADD', KEYS[1], ARGV[1], ARGV[4])
redis.call('PEXPIRE', KEYS[1], ARGV[2])
return 1`;

const RENEW_LEADER = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) end
return 0`;

const RELEASE_LEADER = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0`;

/** Messages between scheduler replicas. */
export type ClusterEvent =
  | { op: 'add'; job: Job }
  | { op: 'remove'; ids: string[] }
  | { op: 'owned'; workerId: string }
  | { op: 'forget'; workerId: string }
  | { op: 'cordon'; workerId: string }
  | { op: 'heartbeat'; heartbeat: import('../types/index.js').WorkerHeartbeat }
  | { op: 'running'; jobId: string }
  | { op: 'released'; workerId: string; jobId: string }
  | { op: 'repo'; owner: string; repo: string };

export interface ClaimRequest { job: Job; workerId: string; limit?: number }
export type ClaimResult = 'won' | 'gone' | 'limited';

export class RedisQueueBackend {
  private readonly sub: Redis;

  constructor(private readonly redis: Redis, readonly replicaId: string) {
    this.sub = redis.duplicate();
  }

  // ── Jobs ────────────────────────────────────────────────────────────────────

  /** Stores a job. False if another replica already queued one for the same GitHub job. */
  async enqueue(job: Job): Promise<boolean> {
    const provisioned = job.githubJobId === undefined ? '' : provisionKey(job.githubJobId);
    const stored = await this.redis.eval(ENQUEUE, 3, QUEUE, jobKey(job.id), provisioned,
      job.id, score(job), this.replicaId, PROVISION_TTL_S, ...Object.entries(serializeJob(job)).flat()) === 1;
    if (stored) await this.publish({ op: 'add', job }).catch(() => undefined); // resync covers a miss
    return stored;
  }

  /** Atomically takes jobs off the shared queue for specific workers. Results line up with the requests. */
  async claim(requests: ClaimRequest[]): Promise<ClaimResult[]> {
    if (requests.length === 0) return [];
    const now = Date.now();
    const pipe = this.redis.pipeline();
    for (const { job, workerId, limit } of requests) {
      pipe.eval(CLAIM, 4, QUEUE, jobKey(job.id), inflightKey(workerId), runningKey(job),
        job.id, workerId, now, limit ?? 0, INFLIGHT_TTL_S);
    }
    const replies = await this.exec(pipe);
    const results = replies.map((r): ClaimResult => (r === 1 ? 'won' : r === -1 ? 'limited' : 'gone'));
    const won = requests.filter((_, i) => results[i] === 'won').map(r => r.job.id);
    if (won.length > 0) await this.publish({ op: 'remove', ids: won }).catch(() => undefined); // resync covers a miss
    return results;
  }

  /**
   * Puts a dispatched job back on the queue. False if it was already requeued or finished, or if it is
   * no longer on `from.workerId`, or has started there and `from.unstartedOnly` is set.
   */
  async requeue(job: Job, from: { workerId?: string; unstartedOnly?: boolean } = {}): Promise<boolean> {
    const moved = await this.redis.eval(REQUEUE, 3, QUEUE, jobKey(job.id), runningKey(job),
      job.id, score(job), `${P}inflight:`, from.workerId ?? '', from.unstartedOnly ? '1' : '') === 1;
    if (moved) await this.publish({ op: 'add', job });
    return moved;
  }

  /** Requeues a job only if it is dispatched to one of our own workers; used after a claim with no reply. */
  async requeueIfUndelivered(job: Job, isOurs: (workerId: string) => boolean): Promise<void> {
    const worker = await this.redis.hget(jobKey(job.id), 'worker');
    if (worker && isOurs(worker)) await this.requeue(job);
  }

  async markStarted(jobId: string, workerId: string): Promise<void> {
    await this.redis.eval(MARK_STARTED, 1, jobKey(jobId), workerId);
  }

  /** Counts a call against a limit all replicas share. False once `limit` calls were made in the last `windowMs`. */
  async takeBudget(name: string, limit: number, windowMs: number): Promise<boolean> {
    return await this.redis.eval(TAKE_BUDGET, 1, `${P}budget:${name}`, Date.now(), windowMs, limit, randomUUID()) === 1;
  }

  async finish(job: Pick<Job, 'id' | 'owner' | 'repo'>, workerId: string): Promise<boolean> {
    return await this.redis.eval(FINISH, 2, jobKey(job.id), runningKey(job), job.id, `${P}inflight:`, workerId) === 1;
  }

  /** Removes a job that is still queued; a job already dispatched is left alone. */
  async remove(jobId: string): Promise<void> {
    if (await this.redis.zrem(QUEUE, jobId) === 1) await this.redis.del(jobKey(jobId));
    await this.publish({ op: 'remove', ids: [jobId] });
  }

  async get(jobId: string): Promise<Job | null> {
    const raw = await this.redis.hgetall(jobKey(jobId));
    return raw.id ? deserializeJob(raw) : null;
  }

  async queuedIds(): Promise<string[]> {
    return this.redis.zrange(QUEUE, 0, -1);
  }

  async getMany(ids: string[]): Promise<Job[]> {
    const jobs: Job[] = [];
    for (let i = 0; i < ids.length; i += 500) {
      const pipe = this.redis.pipeline();
      for (const id of ids.slice(i, i + 500)) pipe.hgetall(jobKey(id));
      for (const raw of await this.exec(pipe) as Array<Record<string, string>>) if (raw.id) jobs.push(deserializeJob(raw));
    }
    return jobs;
  }

  async inflightJobs(workerId: string): Promise<Job[]> {
    return this.getMany(await this.redis.smembers(inflightKey(workerId)));
  }

  // ── Provisioning dedupe ─────────────────────────────────────────────────────

  /** Lets a GitHub job be queued again, e.g. after its runner was lost. */
  async releaseProvision(githubJobId: number): Promise<void> {
    await this.redis.del(provisionKey(githubJobId));
  }

  // ── Workers ─────────────────────────────────────────────────────────────────

  async saveWorker(snapshot: WorkerSnapshot): Promise<void> {
    await this.exec(this.redis.multi()
      .hset(workerKey(snapshot.workerId), { data: JSON.stringify(snapshot) })
      .sadd(WORKERS, snapshot.workerId));
  }

  async getWorker(workerId: string): Promise<WorkerSnapshot | null> {
    const data = await this.redis.hget(workerKey(workerId), 'data');
    return data ? JSON.parse(data) as WorkerSnapshot : null;
  }

  async allWorkers(): Promise<WorkerSnapshot[]> {
    const ids = await this.redis.smembers(WORKERS);
    const pipe = this.redis.pipeline();
    for (const id of ids) pipe.hget(workerKey(id), 'data');
    const rows = ids.length > 0 ? await this.exec(pipe) as Array<string | null> : [];
    return rows.filter((r): r is string => !!r).map(r => JSON.parse(r) as WorkerSnapshot);
  }

  async removeWorker(workerId: string): Promise<void> {
    await this.exec(this.redis.multi().del(workerKey(workerId)).srem(WORKERS, workerId));
  }

  // ── Leadership and autoscaler state ─────────────────────────────────────────

  /** Takes or renews the leader lease. */
  async holdLeadership(ttlMs: number): Promise<boolean> {
    if (await this.redis.eval(RENEW_LEADER, 1, LEADER, this.replicaId, ttlMs) === 1) return true;
    return await this.redis.set(LEADER, this.replicaId, 'PX', ttlMs, 'NX') === 'OK';
  }

  async releaseLeadership(): Promise<void> {
    await this.redis.eval(RELEASE_LEADER, 1, LEADER, this.replicaId);
  }

  async loadLaunches(): Promise<string | null> {
    return this.redis.get(LAUNCHES);
  }

  async saveLaunches(json: string): Promise<void> {
    await this.redis.set(LAUNCHES, json, 'EX', 3_600);
  }

  // ── Events ──────────────────────────────────────────────────────────────────

  async publish(event: ClusterEvent): Promise<void> {
    await this.redis.publish(EVENTS, JSON.stringify({ from: this.replicaId, event }));
  }

  /** Receives events from other replicas (never this one's own). */
  async subscribe(fn: (event: ClusterEvent) => void): Promise<void> {
    this.sub.on('message', (_channel, text) => {
      const { from, event } = JSON.parse(text) as { from: string; event: ClusterEvent };
      if (from === this.replicaId) return;
      if (event.op === 'add') event.job.queuedAt = new Date(event.job.queuedAt);
      fn(event);
    });
    await this.sub.subscribe(EVENTS);
  }

  // ── Usage history (burstgrid:size=auto) ──────────────────────────────────────

  /** Shared per-job usage history, kept 30 days after a job's last run. */
  usageHistory(): UsageHistoryStore {
    const TTL_MS = 30 * 24 * 3_600_000;
    return {
      push: async (key, usage) => {
        const k = redisUsageKey(key);
        await this.exec(this.redis.pipeline()
          .lpush(k, JSON.stringify(usage)).ltrim(k, 0, HISTORY_RUNS - 1).pexpire(k, TTL_MS)
          .sadd(USAGE_KEYS, key).pexpire(USAGE_KEYS, TTL_MS));
      },
      // Keys whose history has expired drop out of the report (recent() returns nothing for them).
      keys: async () => (await this.redis.srandmember(USAGE_KEYS, 5_000)) as string[],
      recent: async key => (await this.redis.lrange(redisUsageKey(key), 0, HISTORY_RUNS - 1))
        .map(s => JSON.parse(s) as JobUsage),
    };
  }

  async close(): Promise<void> {
    await Promise.allSettled([this.sub.quit(), this.redis.quit()]);
  }

  /** Runs a pipeline and throws on the first failed command instead of hiding it in the reply. */
  private async exec(pipe: ReturnType<Redis['pipeline']>): Promise<unknown[]> {
    const replies = await pipe.exec() ?? [];
    return replies.map(([err, value]) => {
      if (err) throw err;
      return value;
    });
  }
}

export function serializeJob(job: Job): Record<string, string> {
  return {
    id:          job.id,
    owner:       job.owner,
    repo:        job.repo,
    runId:       String(job.runId),
    labels:      JSON.stringify(job.labels),
    tier:        job.tier,
    queuedAt:    job.queuedAt.toISOString(),
    runnerToken: job.runnerToken,
    ...(job.tokenExpiresAt !== undefined && { tokenExpiresAt: String(job.tokenExpiresAt) }),
    ...(job.runnerUrl !== undefined && { runnerUrl: job.runnerUrl }),
    ...(job.githubJobId !== undefined && { githubJobId: String(job.githubJobId) }),
  };
}

export function deserializeJob(raw: Record<string, string>): Job {
  return {
    id:          raw.id,
    owner:       raw.owner,
    repo:        raw.repo,
    runId:       Number(raw.runId),
    labels:      JSON.parse(raw.labels) as string[],
    tier:        raw.tier as ExecutionTier,
    queuedAt:    new Date(raw.queuedAt),
    runnerToken: raw.runnerToken,
    ...(raw.tokenExpiresAt && { tokenExpiresAt: Number(raw.tokenExpiresAt) }),
    ...(raw.dispatchedAt && { dispatchedAt: Number(raw.dispatchedAt) }),
    ...(raw.runnerUrl && { runnerUrl: raw.runnerUrl }),
    ...(raw.githubJobId && { githubJobId: Number(raw.githubJobId) }),
  };
}

export function createRedisClient(url: string): Redis {
  return new Redis(url, { enableReadyCheck: true, maxRetriesPerRequest: 3 });
}
