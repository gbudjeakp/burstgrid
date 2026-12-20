import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ServerResponse } from 'node:http';
import { Router, selectTier } from '../router.js';
import { JobQueue } from '../queue.js';
import { WorkerPool } from '../worker-pool.js';
import { ExecutionTier } from '../../types/index.js';
import type { Job, WorkerRegistration } from '../../types/index.js';

function makeJob(id: string, labels = ['linux'], tier = ExecutionTier.Standard): Job {
  return { id, owner: 'org', repo: 'repo', runId: 1, labels, tier, queuedAt: new Date(), runnerToken: 't' };
}

function worker(workerId: string, capabilities = ['linux']): WorkerRegistration {
  return { workerId, instanceId: workerId, region: 'us-east-1', availabilityZone: 'a', totalSlots: 4, totalVcpus: 16, totalMemoryMiB: 32_768, capabilities };
}

function mockStream() {
  const written: string[] = [];
  return {
    writable: true,
    writableEnded: false,
    written,
    write: (data: string) => { written.push(data); return true; },
  } as unknown as ServerResponse & { written: string[] };
}

describe('selectTier', () => {
  it('returns Standard for generic self-hosted labels', () => {
    expect(selectTier(['self-hosted', 'linux'])).toBe(ExecutionTier.Standard);
  });

  it('returns Critical for the burstgrid:critical label', () => {
    expect(selectTier(['linux', 'burstgrid:critical'])).toBe(ExecutionTier.Critical);
  });

  it('returns HighDensity for the burstgrid:high-density label', () => {
    expect(selectTier(['burstgrid:high-density', 'linux'])).toBe(ExecutionTier.HighDensity);
  });

  it('is case-insensitive', () => {
    expect(selectTier(['BURSTGRID:CRITICAL'])).toBe(ExecutionTier.Critical);
    expect(selectTier(['BURSTGRID:HIGH-DENSITY'])).toBe(ExecutionTier.HighDensity);
  });

  it('returns GpuAI for the burstgrid:gpu label', () => {
    expect(selectTier(['linux', 'burstgrid:gpu'])).toBe(ExecutionTier.GpuAI);
  });

  it('returns GpuAI for the burstgrid:gpu-ai label', () => {
    expect(selectTier(['linux', 'burstgrid:gpu-ai'])).toBe(ExecutionTier.GpuAI);
  });

  it('is case-insensitive for GPU labels', () => {
    expect(selectTier(['BURSTGRID:GPU'])).toBe(ExecutionTier.GpuAI);
    expect(selectTier(['BURSTGRID:GPU-AI'])).toBe(ExecutionTier.GpuAI);
  });

  it('critical takes precedence when multiple tier labels are present', () => {
    expect(selectTier(['burstgrid:critical', 'burstgrid:high-density'])).toBe(ExecutionTier.Critical);
  });
});

describe('Router dispatch', () => {
  let queue: JobQueue;
  let pool: WorkerPool;

  beforeEach(() => {
    vi.useFakeTimers();
    queue = new JobQueue();
    pool = new WorkerPool();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('dispatches synchronously when a worker stream is active at enqueue time', () => {
    new Router(queue, pool);
    pool.register(worker('w1'));
    const stream = mockStream();
    pool.setStream('w1', stream as any);

    queue.enqueue(makeJob('job-1'));

    expect(stream.written).toHaveLength(1);
    expect(JSON.parse(stream.written[0].slice(6))).toMatchObject({ jobId: 'job-1' });
    expect(queue.depth).toBe(0);
  });

  it('requeues when no worker has an active stream', () => {
    new Router(queue, pool);
    pool.register(worker('w1'));
    queue.enqueue(makeJob('job-1'));
    expect(queue.depth).toBe(1);
  });

  it('dispatches on the periodic tick after a stream connects post-enqueue', () => {
    new Router(queue, pool);
    pool.register(worker('w1'));

    queue.enqueue(makeJob('job-1'));
    expect(queue.depth).toBe(1);

    const stream = mockStream();
    pool.setStream('w1', stream as any);
    vi.advanceTimersByTime(600); // past the 500ms drain interval

    expect(stream.written).toHaveLength(1);
    expect(queue.depth).toBe(0);
  });

  it('drains multiple jobs to different workers in one pass', () => {
    new Router(queue, pool);
    pool.register(worker('w1'));
    pool.register(worker('w2'));
    const s1 = mockStream();
    const s2 = mockStream();
    pool.setStream('w1', s1 as any);
    pool.setStream('w2', s2 as any);

    queue.enqueue(makeJob('job-1'));
    queue.enqueue(makeJob('job-2'));

    const dispatched = new Set([
      ...s1.written.map(d => JSON.parse(d.slice(6)).jobId),
      ...s2.written.map(d => JSON.parse(d.slice(6)).jobId),
    ]);
    expect(dispatched).toEqual(new Set(['job-1', 'job-2']));
  });

  it('does not dispatch a critical job to a worker missing the critical capability', () => {
    new Router(queue, pool);
    pool.register({ ...worker('w1'), capabilities: ['linux'] });
    pool.setStream('w1', mockStream() as any);

    queue.enqueue(makeJob('job-critical', ['linux', 'burstgrid:critical'], ExecutionTier.Critical));
    expect(queue.depth).toBe(1);
  });

  it('emits a stale-job warning when a job has been queued >10 min with no capable workers', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    new Router(queue, pool);
    // No workers registered — canAnyWorkerEverHandle returns false

    queue.enqueue(makeJob('job-stale', ['linux']));

    // Advance past the 10-min stale threshold; the 500ms drain interval will fire and warn
    vi.advanceTimersByTime(10 * 60_000 + 501);

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('job-stale'));
    warnSpy.mockRestore();
  });
});

describe('Router — per-repo concurrency limits', () => {
  let queue: JobQueue;
  let pool: WorkerPool;
  let router: Router;

  beforeEach(() => {
    vi.useFakeTimers();
    queue = new JobQueue();
    pool  = new WorkerPool();
    router = new Router(queue, pool);
  });

  afterEach(() => {
    router.stop();
    vi.useRealTimers();
  });

  it('limitFor returns repo-specific limit ahead of org wildcard and default', () => {
    router.setConcurrencyLimits({ 'org/*': 10, 'org/repo': 2 }, 5);
    // Cast to access private method for white-box testing
    const lf = (router as unknown as { limitFor(o: string, r: string): number | undefined }).limitFor;
    expect(lf.call(router, 'org', 'repo')).toBe(2);      // repo-specific wins
    expect(lf.call(router, 'org', 'other')).toBe(10);    // org wildcard
    expect(lf.call(router, 'acme', 'x')).toBe(5);        // global default
  });

  it('holds the 2nd job when defaultRepoConcurrency=1 and 1 job already running', async () => {
    router.setConcurrencyLimits({}, 1);

    pool.register(worker('w1'));
    pool.setStream('w1', mockStream());

    // Seed one running job so runningJobsFor('org','repo') = 1
    pool.trackJob('w1', makeJob('job-existing'));

    // Enqueue a second job — limit is 1, running = 1, should be held
    queue.enqueue(makeJob('job-held'));
    // Advance just past the 500ms drain interval (not past the 30s stale timeout)
    await vi.advanceTimersByTimeAsync(600);

    // job-held must still be in the queue (enqueueSkipped puts it back)
    expect(pool.runningJobsFor('org', 'repo')).toBe(1); // still only 1 running
  });

  it('dispatches held job once running count drops below limit', async () => {
    router.setConcurrencyLimits({}, 1);

    pool.register(worker('w1'));
    const stream = mockStream();
    pool.setStream('w1', stream);

    // Seed one running job
    pool.trackJob('w1', makeJob('job-a'));

    // Enqueue held job — should not dispatch yet
    queue.enqueue(makeJob('job-b'));
    await vi.advanceTimersByTimeAsync(600);
    const countBefore = stream.written.length;

    // Release job-a; the 500 ms drain timer will fire and dispatch job-b
    pool.releaseJob('w1', 'job-a');
    await vi.advanceTimersByTimeAsync(600);

    expect(stream.written.length).toBeGreaterThan(countBefore);
  });

  it('org/* wildcard applies per-repo (each repo gets its own cap)', () => {
    router.setConcurrencyLimits({ 'org/*': 2 });
    const lf = (router as unknown as { limitFor(o: string, r: string): number | undefined }).limitFor;
    // Every repo under org gets cap 2
    expect(lf.call(router, 'org', 'repo-a')).toBe(2);
    expect(lf.call(router, 'org', 'repo-b')).toBe(2);
    // Different org is uncapped
    expect(lf.call(router, 'other', 'repo-a')).toBeUndefined();
  });
});

describe('Router token refresh and capacity reuse', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('swaps in a fresh runner token for a job that waited too long', async () => {
    const queue = new JobQueue();
    const pool = new WorkerPool();
    const router = new Router(queue, pool);
    const createRunnerToken = vi.fn().mockResolvedValue({ token: 'fresh', expiresAt: Date.now() + 5 * 3_600_000, runnerUrl: 'u' });
    router.attachTokenSource({ createRunnerToken });
    void queue.enqueue({ ...makeJob('old'), tokenExpiresAt: Date.now() + 3_600_000 });
    vi.advanceTimersByTime(58 * 60_000);

    pool.register(worker('w1'));
    const stream = mockStream();
    pool.setStream('w1', stream);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(createRunnerToken).toHaveBeenCalledOnce();
    expect(stream.written).toHaveLength(1);
    expect(JSON.parse(stream.written[0].slice(6)).runnerToken).toBe('fresh');
  });

  it('reuses capacity as soon as a job finishes, without waiting for a heartbeat', () => {
    const queue = new JobQueue();
    const pool = new WorkerPool();
    new Router(queue, pool);
    pool.register({ ...worker('w1'), totalSlots: 1 });
    const stream = mockStream();
    pool.setStream('w1', stream);
    void queue.enqueue(makeJob('a'));
    void queue.enqueue(makeJob('b'));
    expect(stream.written).toHaveLength(1);
    pool.releaseJob('w1', 'a');
    vi.advanceTimersByTime(500);
    expect(stream.written).toHaveLength(2);
  });

  it('keeps running jobs counted when their worker re-registers', () => {
    const queue = new JobQueue();
    const pool = new WorkerPool();
    new Router(queue, pool);
    pool.register({ ...worker('w1'), totalSlots: 1 });
    pool.setStream('w1', mockStream());
    void queue.enqueue(makeJob('a'));
    pool.register({ ...worker('w1'), totalSlots: 1 });
    expect(pool.bestWorker(['linux'], 1, 1)).toBeNull();
  });

  it('reports jobs the worker never received, but not ones just dispatched', () => {
    const pool = new WorkerPool();
    pool.register(worker('w1'));
    pool.trackJob('w1', makeJob('lost'));
    const hb = { workerId: 'w1', freeSlots: 4, usedSlots: 0, freeVcpus: 16, freeMemoryMiB: 32_768, jobIds: [] };
    expect(pool.heartbeat(hb)).toEqual([]);
    vi.advanceTimersByTime(61_000);
    expect(pool.heartbeat(hb).map(j => j.id)).toEqual(['lost']);
    expect(pool.heartbeat({ ...hb, jobIds: ['lost'] })).toEqual([]);
    expect(pool.heartbeat({ ...hb, jobIds: undefined })).toEqual([]); // older agent
  });

  it('asks for capacity once per job that finds no room, and not for jobs that fit', () => {
    const queue = new JobQueue();
    const pool = new WorkerPool();
    const router = new Router(queue, pool);
    const starved = vi.fn();
    router.onCapacityNeeded(starved);
    pool.register({ ...worker('w1'), totalSlots: 1 });
    pool.setStream('w1', mockStream());
    void queue.enqueue(makeJob('fits'));
    expect(starved).not.toHaveBeenCalled();
    void queue.enqueue(makeJob('waits-1'));
    void queue.enqueue(makeJob('waits-2'));
    vi.advanceTimersByTime(30_000);
    expect(starved).toHaveBeenCalledTimes(2);
  });

  describe('just-in-time runner configs', () => {
    function setup(jit: () => Promise<string | undefined>, jitRunners = true) {
      const queue = new JobQueue();
      const pool = new WorkerPool();
      const router = new Router(queue, pool);
      const source = vi.fn(jit);
      router.attachJitSource(source);
      pool.register({ ...worker('w1'), jitRunners });
      const stream = mockStream();
      pool.setStream('w1', stream);
      return { queue, pool, router, source, stream, sent: () => stream.written.map(w => JSON.parse(w.slice(6))) };
    }

    it('sends the config along with the fallback token', async () => {
      const t = setup(async () => 'jit');
      void t.queue.enqueue(makeJob('a'));
      await vi.advanceTimersByTimeAsync(0);
      expect(t.sent()).toEqual([expect.objectContaining({ jobId: 'a', jitConfig: 'jit', runnerToken: 't' })]);
    });

    it('falls back to the token when the config fails or no App can afford one', async () => {
      for (const source of [async () => { throw new Error('403'); }, async () => undefined]) {
        const t = setup(source);
        void t.queue.enqueue(makeJob('a'));
        await vi.advanceTimersByTimeAsync(0);
        expect(t.sent()).toHaveLength(1);
        expect(t.sent()[0].jitConfig).toBeUndefined();
        expect(t.sent()[0].runnerToken).toBe('t');
      }
    });

    it('stops waiting for GitHub after 5 seconds', async () => {
      const t = setup(() => new Promise(() => {}));
      void t.queue.enqueue(makeJob('a'));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(t.sent()).toEqual([expect.objectContaining({ jobId: 'a', runnerToken: 't' })]);
    });

    it('spends no API call on workers that cannot use one', async () => {
      const t = setup(async () => 'jit', false);
      void t.queue.enqueue(makeJob('a'));
      await vi.advanceTimersByTimeAsync(0);
      expect(t.source).not.toHaveBeenCalled();
      expect(t.sent()).toHaveLength(1);
    });

    it('requeues the job when the worker stops listening meanwhile', async () => {
      let finish!: (v: string) => void;
      const t = setup(() => new Promise(r => { finish = r; }));
      void t.queue.enqueue(makeJob('a'));
      await vi.advanceTimersByTimeAsync(0);
      (t.stream as unknown as { writable: boolean }).writable = false;
      finish('jit');
      await vi.advanceTimersByTimeAsync(0);
      expect(t.sent()).toHaveLength(0);
      expect(t.queue.depth).toBe(1);
      expect(t.pool.isRunning('w1', 'a')).toBe(false);
    });

    it('waits for pending configs before stopping', async () => {
      let finish!: (v: string) => void;
      const t = setup(() => new Promise(r => { finish = r; }));
      void t.queue.enqueue(makeJob('a'));
      await vi.advanceTimersByTimeAsync(0);
      const stopped = t.router.stop();
      finish('jit');
      await stopped;
      expect(t.sent()).toHaveLength(1);
    });
  });
});
