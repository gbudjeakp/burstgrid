import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import type { ServerResponse } from 'node:http';
import { createRedisClient, RedisQueueBackend } from '../../backends/redis.js';
import { Autoscaler } from '../../fleet/autoscaler.js';
import { ExecutionTier, type Job, type JobAssignment } from '../../types/index.js';
import { ClusterCoordinator } from '../cluster.js';
import { JobQueue } from '../queue.js';
import { Router } from '../router.js';
import { WorkerPool } from '../worker-pool.js';

// Several in-process scheduler replicas against a real Redis. See also `pnpm test:cluster`, which runs
// separate scheduler processes and kills one.
const ec2 = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('@aws-sdk/client-ec2', () => ({
  EC2Client: class { send = ec2.send; },
  RunInstancesCommand: class { constructor(public input: { MaxCount: number }) {} },
  TerminateInstancesCommand: class {},
}));

let container: string;
let url: string;
let seq = 0;
const open: Replica[] = [];

beforeAll(() => {
  container = execFileSync('docker', ['run', '-d', '--rm', '-p', '127.0.0.1::6379', 'redis:7-alpine'], { encoding: 'utf-8' }).trim();
  url = `redis://${execFileSync('docker', ['port', container, '6379'], { encoding: 'utf-8' }).trim().split('\n')[0]}`;
});
afterAll(() => { execFileSync('docker', ['rm', '-f', container]); });
beforeEach(async () => {
  const redis = createRedisClient(url);
  await redis.flushall();
  redis.disconnect();
  ec2.send.mockReset().mockImplementation(async (cmd: { input?: { MaxCount: number } }) =>
    ({ Instances: Array.from({ length: cmd.input?.MaxCount ?? 0 }, () => ({ InstanceId: `i-${seq++}` })) }));
});
afterEach(async () => {
  for (const r of open.splice(0)) await r.stop();
});

class Replica {
  readonly queue = new JobQueue();
  readonly pool = new WorkerPool(jobs => { for (const j of jobs) this.queue.requeue(j); }, { labelMatching: 'any' });
  readonly router = new Router(this.queue, this.pool);
  readonly redis: RedisQueueBackend;
  readonly cluster: ClusterCoordinator;

  constructor(readonly name: string) {
    this.redis = new RedisQueueBackend(createRedisClient(url), name);
    this.cluster = new ClusterCoordinator(this.redis, this.pool, this.queue);
    this.queue.attachRedis(this.redis);
    this.router.attachRedis(this.redis);
  }
  static async start(name: string): Promise<Replica> {
    const r = new Replica(name);
    await r.cluster.start();
    open.push(r);
    return r;
  }
  /** Connects a worker to this replica and records the jobs it is sent. */
  async worker(workerId: string, slots = 4): Promise<JobAssignment[]> {
    await this.cluster.register({
      workerId, instanceId: workerId, ec2InstanceId: workerId, fleet: 'f', region: 'r', availabilityZone: 'a',
      totalSlots: slots, totalVcpus: 64, totalMemoryMiB: 129_024, capabilities: ['linux'],
    });
    return this.connect(workerId);
  }
  async connect(workerId: string): Promise<JobAssignment[]> {
    const got: JobAssignment[] = [];
    expect(await this.cluster.takeOwnership(workerId)).toBe(true);
    this.pool.setStream(workerId, {
      writable: true, end: () => {},
      write: (s: string) => { got.push(JSON.parse(s.slice(6)) as JobAssignment); return true; },
    } as unknown as ServerResponse);
    return got;
  }
  async stop(): Promise<void> {
    await this.router.stop();
    await this.cluster.stop();
    await this.redis.close();
  }
}

const job = (extra: Partial<Job> = {}): Job => ({
  id: `job-${seq++}`, owner: 'acme', repo: 'app', runId: 1, labels: ['self-hosted'], tier: ExecutionTier.Standard,
  queuedAt: new Date(), runnerToken: 't', ...extra,
});
const settle = (): Promise<void> => new Promise(r => setTimeout(r, 900));

describe('scheduler cluster', () => {
  it('dispatches each job once when every replica can take it', async () => {
    const replicas = await Promise.all(['a', 'b', 'c'].map(n => Replica.start(n)));
    const got = await Promise.all(replicas.map((r, i) => r.worker(`w${i}`, 100)));
    await Promise.all(Array.from({ length: 90 }, (_, i) => replicas[i % 3].queue.enqueue(job())));
    await settle();
    const ids = got.flat().map(j => j.jobId);
    expect(ids).toHaveLength(90);
    expect(new Set(ids).size).toBe(90);
    expect(replicas.map(r => r.queue.depth)).toEqual([0, 0, 0]);
  });

  it('enforces a repo concurrency limit across replicas', async () => {
    const [a, b] = await Promise.all(['a', 'b'].map(n => Replica.start(n)));
    for (const r of [a, b]) r.router.setConcurrencyLimits({ 'acme/app': 3 });
    const got = [await a.worker('wa', 50), await b.worker('wb', 50)];
    for (let i = 0; i < 10; i++) await a.queue.enqueue(job());
    await settle();
    expect(got.flat()).toHaveLength(3);

    const done = got.flat()[0];
    await b.cluster.finishJob(done.jobId, got[0].includes(done) ? 'wa' : 'wb');
    await settle();
    expect(got.flat()).toHaveLength(4);
  });

  it('keeps all job details through Redis', async () => {
    const a = await Replica.start('a');
    const sent = job({ runnerUrl: 'https://github.com/acme', githubJobId: 77, tokenExpiresAt: Date.now() + 9e6 });
    await a.queue.enqueue(sent);
    const b = await Replica.start('b'); // starts with the queue already in Redis
    expect([...b.queue.jobs()]).toEqual([sent]);
    expect(b.queue.hasGithubJob(77)).toBe(true);
  });

  it('moves a worker and its running jobs to the replica it reconnects to', async () => {
    const [a, b] = await Promise.all(['a', 'b'].map(n => Replica.start(n)));
    const first = await a.worker('w', 1);
    await a.queue.enqueue(job());
    await settle();
    expect(first).toHaveLength(1);

    const second = await b.connect('w');
    await a.queue.enqueue(job());
    await settle();
    expect(a.pool.hasWorker('w')).toBe(false);
    expect(second).toHaveLength(0); // its one slot is still busy

    await a.cluster.finishJob(first[0].jobId, 'w'); // reported to the replica that no longer owns it
    await settle();
    expect(second).toHaveLength(1);
  });

  it('sends a job again if its worker never got it, but not if it ran', async () => {
    const a = await Replica.start('a');
    const got = await a.worker('w');
    const [lost, ran] = [job(), job()];
    await a.queue.enqueue(lost);
    await a.queue.enqueue(ran);
    await settle();
    expect(got).toHaveLength(2);
    await a.redis.markStarted(ran.id, 'w');
    for (const j of [lost, ran]) j.dispatchedAt = 1;
    await a.cluster.heartbeat({ workerId: 'w', freeSlots: 4, usedSlots: 0, freeVcpus: 64, freeMemoryMiB: 129_024, jobIds: [] });
    await settle();
    expect(got.map(j => j.jobId).filter(id => id === lost.id)).toHaveLength(2);
    expect(got.map(j => j.jobId).filter(id => id === ran.id)).toHaveLength(1);
    expect(await a.redis.get(ran.id)).toBeNull();
  });

  it('ignores a requeue or finish from a worker the job has left', async () => {
    const a = await Replica.start('a');
    const j = job();
    await a.redis.enqueue(j);
    expect(await a.redis.claim([{ job: j, workerId: 'new' }])).toEqual(['won']);
    expect(await a.redis.requeue(j, { workerId: 'old' })).toBe(false);
    expect(await a.redis.finish(j, 'old')).toBe(false);
    expect(await a.redis.finish(j, 'new')).toBe(true);
  });

  it('shares one call budget between replicas', async () => {
    const [a, b] = await Promise.all(['a', 'b'].map(n => Replica.start(n)));
    const taken = await Promise.all(Array.from({ length: 20 }, (_, i) => [a, b][i % 2].redis.takeBudget('t', 7, 60_000)));
    expect(taken.filter(Boolean)).toHaveLength(7);
  });

  it('requeues the jobs of an evicted worker once, from any replica', async () => {
    const [a, b] = await Promise.all(['a', 'b'].map(n => Replica.start(n)));
    const got = await a.worker('w', 4);
    for (let i = 0; i < 3; i++) await a.queue.enqueue(job());
    await settle();
    expect(got).toHaveLength(3);
    await Promise.all([b.cluster.evict('w'), a.cluster.evict('w')]);
    await settle();
    expect([a.queue.depth, b.queue.depth]).toEqual([3, 3]);
    expect(await a.redis.queuedIds()).toHaveLength(3);
  });

  it('elects one leader, which alone scales up, and hands over without relaunching', async () => {
    const a = await Replica.start('a');
    const b = await Replica.start('b');
    expect([a.cluster.isLeader, b.cluster.isLeader]).toEqual([true, false]);

    for (let i = 0; i < 64; i++) await b.queue.enqueue(job());
    await settle();
    const fleet = { name: 'f', sizeTag: '', launchTemplateId: 'lt', subnetIds: ['s'], slotsPerWorker: 32, instanceVcpus: 64, instanceMemoryMiB: 129_024, scaleUpThreshold: 1 };
    const scalers = [a, b].map(r => {
      const s = new Autoscaler(r.pool, r.queue, [fleet]);
      s.attachCluster(r.cluster);
      return s;
    });
    const launched = (): number => ec2.send.mock.calls.reduce((n, [c]) => n + (c.input?.MaxCount ?? 0), 0);
    await scalers[1].triggerEvaluation();
    expect(launched()).toBe(0);
    await scalers[0].triggerEvaluation();
    expect(launched()).toBe(2);

    await a.cluster.stop();
    await vi.waitFor(() => expect(b.cluster.isLeader).toBe(true), { timeout: 8_000 });
    await scalers[1].triggerEvaluation();
    expect(launched()).toBe(2); // the two hosts still booting are known to the new leader
  }, 20_000);

  it('lets only one replica provision a GitHub job', async () => {
    const [a, b] = await Promise.all(['a', 'b'].map(n => Replica.start(n)));
    const results = await Promise.all([a, b].map(r => r.queue.enqueue(job({ githubJobId: 5 }))));
    expect(results.filter(Boolean)).toHaveLength(1);
    await settle();
    expect([a.queue.depth, b.queue.depth]).toEqual([1, 1]);
    await a.redis.releaseProvision(5);
    expect(await b.queue.enqueue(job({ githubJobId: 5 }))).toBe(true);
  });
});
