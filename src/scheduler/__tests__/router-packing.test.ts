import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ServerResponse } from 'node:http';
import { Router } from '../router.js';
import { JobQueue } from '../queue.js';
import { WorkerPool } from '../worker-pool.js';
import { ExecutionTier } from '../../types/index.js';
import type { Job, WorkerRegistration } from '../../types/index.js';

function makeJob(id: string, size: string): Job {
  return {
    id, owner: 'org', repo: 'repo', runId: 1, tier: ExecutionTier.Standard, runnerToken: 't',
    labels: ['linux', `burstgrid:size=${size}`], queuedAt: new Date(),
  };
}

function worker(workerId: string, totalVcpus: number): WorkerRegistration {
  return {
    workerId, instanceId: workerId, region: 'r', availabilityZone: 'a',
    totalSlots: 8, totalVcpus, totalMemoryMiB: totalVcpus * 2_048, capabilities: ['linux'],
  };
}

function mockStream() {
  const written: string[] = [];
  const s = { writable: true, writableEnded: false, written, write: (d: string) => { written.push(d); return true; } };
  return s as unknown as ServerResponse & { written: string[] };
}

const dispatchedIds = (s: { written: string[] }) => s.written.map(d => JSON.parse(d.slice(6)).jobId);

describe('Router bin packing', () => {
  let queue: JobQueue;
  let pool: WorkerPool;
  let router: Router;

  beforeEach(() => {
    vi.useFakeTimers();
    queue = new JobQueue();
    pool = new WorkerPool();
    router = new Router(queue, pool);
  });
  afterEach(() => {
    router.stop();
    vi.useRealTimers();
  });

  it('places the largest job first so small jobs in the same pass cannot block it', () => {
    pool.register(worker('w1', 8));
    queue.enqueue(makeJob('m1', 'medium'));
    queue.enqueue(makeJob('m2', 'medium'));
    queue.enqueue(makeJob('x', 'xlarge'));

    const s = mockStream();
    pool.setStream('w1', s);
    vi.advanceTimersByTime(600);

    // FIFO would fill 4 of the 8 vCPUs with the mediums and leave the xlarge unplaceable.
    expect(dispatchedIds(s)).toEqual(['x']);
    expect(queue.depth).toBe(2);
  });

  it('drains a starving large job by reserving a host, then dispatches it there', () => {
    pool.register(worker('w1', 16));
    pool.register(worker('w2', 16));
    const s1 = mockStream();
    const s2 = mockStream();
    pool.setStream('w1', s1);
    pool.setStream('w2', s2);
    const filler = { owner: 'o', repo: 'r', runId: 1, runnerToken: 't', labels: [], tier: ExecutionTier.Standard, vcpus: 2, memoryMiB: 2_048 };
    pool.assign('w1', { ...filler, jobId: 'f1' });
    pool.assign('w2', { ...filler, jobId: 'f2' });

    queue.enqueue(makeJob('big', '2xlarge')); // needs a whole 16 vCPU host
    vi.advanceTimersByTime(31_000);
    expect(pool.placementHosts()).toHaveLength(1); // one host is now held for `big`

    pool.heartbeat({ workerId: 'w1', freeSlots: 8, usedSlots: 0, freeVcpus: 16, freeMemoryMiB: 32_768 });
    vi.advanceTimersByTime(600);

    expect(dispatchedIds(s1)).toContain('big');
    expect(pool.placementHosts()).toHaveLength(2); // reservation released
    expect(queue.depth).toBe(0);
  });
});
