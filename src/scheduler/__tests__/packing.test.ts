import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ServerResponse } from 'node:http';
import { fitScore, hasAll, orderForPacking, pickHost, type HostCapacity } from '../packing.js';
import { TIER_PRIORITY, JobQueue } from '../queue.js';
import { WorkerPool } from '../worker-pool.js';
import { ExecutionTier, vmSizeFromLabels } from '../../types/index.js';
import type { Job, WorkerRegistration } from '../../types/index.js';

function host(over: Partial<HostCapacity> = {}): HostCapacity {
  return {
    freeSlots: 8, freeVcpus: 64, freeMemoryMiB: 131_072,
    totalVcpus: 64, totalMemoryMiB: 131_072, capabilities: ['linux'], ...over,
  };
}

function job(id: string, size: string, ageMs = 0, tier = ExecutionTier.Standard): Job {
  return {
    id, owner: 'o', repo: 'r', runId: 1, tier, runnerToken: 't',
    labels: ['linux', `burstgrid:size=${size}`], queuedAt: new Date(Date.now() - ageMs),
  };
}

describe('fitScore', () => {
  it('returns null when the demand does not fit on either dimension', () => {
    expect(fitScore(host({ freeVcpus: 2 }), { vcpus: 4, memoryMiB: 1024 })).toBeNull();
    expect(fitScore(host({ freeMemoryMiB: 512 }), { vcpus: 1, memoryMiB: 1024 })).toBeNull();
  });

  it('scores a tighter fit lower', () => {
    const d = { vcpus: 8, memoryMiB: 8_192 };
    expect(fitScore(host({ freeVcpus: 8, freeMemoryMiB: 8_192 }), d)!)
      .toBeLessThan(fitScore(host(), d)!);
  });
});

describe('pickHost', () => {
  it('weighs memory, not just vCPU: a memory-starved host with spare vCPU loses to the better fit', () => {
    // vCPU-only best-fit would pick `a` (10 free < 12 free) and strand its 120 GiB of memory.
    const a = host({ freeVcpus: 10, freeMemoryMiB: 122_880 });
    const b = host({ freeVcpus: 12, freeMemoryMiB: 20_480 });
    expect(pickHost([a, b], { vcpus: 8, memoryMiB: 16_384 }, [], 1)).toBe(b);
  });

  it('prefers hosts under the density cap and falls back to one over it', () => {
    const busy = host({ freeVcpus: 16 });  // 8 vCPU job -> 87.5% utilized
    const empty = host();                  // 8 vCPU job -> 12.5% utilized
    const d = { vcpus: 8, memoryMiB: 8_192 };
    expect(pickHost([busy, empty], d, [], 0.8)).toBe(empty);
    expect(pickHost([busy], d, [], 0.8)).toBe(busy);
  });

  it('skips hosts with no free slots or missing capabilities', () => {
    const d = { vcpus: 1, memoryMiB: 1_024 };
    expect(pickHost([host({ freeSlots: 0 })], d, [], 1)).toBeNull();
    expect(pickHost([host()], d, ['arm64'], 1)).toBeNull();
  });
});

describe('hasAll', () => {
  it('treats * as any capability set, minus !excluded labels', () => {
    expect(hasAll(['*'], ['anything'])).toBe(true);
    expect(hasAll(['*', '!x86_64'], ['x86_64'])).toBe(false);
    expect(hasAll(['*', '!x86_64'], ['arm64'])).toBe(true);
  });
});

describe('orderForPacking', () => {
  const rank = (j: Job) => TIER_PRIORITY.indexOf(j.tier);
  const sizeOf = (j: Job) => vmSizeFromLabels(j.labels);
  const order = (jobs: Job[]) => orderForPacking(jobs, Date.now(), 60_000, rank, sizeOf).map(j => j.id);

  it('places larger jobs first within a tier', () => {
    expect(order([job('s', 'small'), job('x', 'xlarge'), job('m', 'medium')])).toEqual(['x', 'm', 's']);
  });

  it('keeps arrival order for equal sizes', () => {
    expect(order([job('a', 'medium', 3), job('b', 'medium', 2), job('c', 'medium', 1)])).toEqual(['a', 'b', 'c']);
  });

  it('puts jobs past the aging threshold first, oldest first, so small jobs cannot starve', () => {
    const jobs = [job('big', 'xlarge'), job('old-small', 'small', 120_000), job('older-small', 'small', 180_000)];
    expect(order(jobs)).toEqual(['older-small', 'old-small', 'big']);
  });

  it('never reorders across tiers', () => {
    const jobs = [job('std-big', 'xlarge'), job('crit-small', 'small', 0, ExecutionTier.Critical)];
    expect(order(jobs)).toEqual(['crit-small', 'std-big']);
  });
});

function stream() {
  return { writable: true, writableEnded: false, write: vi.fn(() => true) } as unknown as ServerResponse;
}

function reg(workerId: string): WorkerRegistration {
  return {
    workerId, instanceId: workerId, region: 'r', availabilityZone: 'a',
    totalSlots: 8, totalVcpus: 16, totalMemoryMiB: 32_768, capabilities: ['linux'],
  };
}

describe('WorkerPool reservations', () => {
  let pool: WorkerPool;
  const big = { vcpus: 16, memoryMiB: 32_768 };

  beforeEach(() => {
    vi.useFakeTimers();
    pool = new WorkerPool();
    for (const id of ['w1', 'w2']) { pool.register(reg(id)); pool.setStream(id, stream()); }
  });
  afterEach(() => vi.useRealTimers());

  it('holds the host closest to fitting and hides it from other jobs', () => {
    pool.heartbeat({ workerId: 'w1', freeSlots: 7, usedSlots: 1, freeVcpus: 14, freeMemoryMiB: 30_000 });
    pool.heartbeat({ workerId: 'w2', freeSlots: 6, usedSlots: 2, freeVcpus: 8, freeMemoryMiB: 20_000 });

    expect(pool.reserveFor('big', ['linux'], big)).toBe('w1');
    expect(pool.bestWorker(['linux'], 1, 1_024, 'other')).toBe('w2');
    expect(pool.placementHosts()).toHaveLength(1);

    // The reserving job may still use its own host once it fits; other jobs may not.
    pool.heartbeat({ workerId: 'w1', freeSlots: 8, usedSlots: 0, freeVcpus: 16, freeMemoryMiB: 32_768 });
    expect(pool.bestWorker(['linux'], 16, 32_768, 'big')).toBe('w1');
    expect(pool.bestWorker(['linux'], 16, 32_768, 'other')).toBeNull();
  });

  it('is idempotent per job and releasable', () => {
    expect(pool.reserveFor('big', ['linux'], big)).toBe('w1');
    expect(pool.reserveFor('big', ['linux'], big)).toBe('w1');
    pool.releaseReservation('big');
    expect(pool.placementHosts()).toHaveLength(2);
  });

  it('refuses small jobs and respects the reserved-fraction budget', () => {
    expect(pool.reserveFor('small', ['linux'], { vcpus: 1, memoryMiB: 1_024 })).toBeNull();
    expect(pool.reserveFor('big-1', ['linux'], big)).not.toBeNull();
    // 2 workers x 25% floors to 0 -> minimum budget of 1 reservation
    expect(pool.reserveFor('big-2', ['linux'], big)).toBeNull();
  });

  it('expires reservations after the TTL', () => {
    const short = new WorkerPool(undefined, { reservationTtlMs: 1_000 });
    short.register(reg('w1'));
    short.setStream('w1', stream());
    short.reserveFor('big', ['linux'], big);
    expect(short.placementHosts()).toHaveLength(0);
    vi.advanceTimersByTime(1_001);
    expect(short.placementHosts()).toHaveLength(1);
  });
});

describe('JobQueue durable batch dispatch', () => {
  it('keeps skipped jobs in Redis and removes only committed ones', () => {
    const redis = {
      subscribeJobNotifications: vi.fn().mockResolvedValue(undefined),
      enqueue: vi.fn().mockResolvedValue(undefined),
      removeById: vi.fn().mockResolvedValue(undefined),
      requeue: vi.fn().mockResolvedValue(undefined),
    };
    const queue = new JobQueue();
    queue.attachRedis(redis as never);
    const a = job('a', 'small');
    const b = job('b', 'small');
    queue.enqueue(a);
    queue.enqueue(b);

    const taken = queue.takeAll();
    expect(taken.map(j => j.id)).toEqual(['a', 'b']);
    expect(queue.depth).toBe(0);
    expect(redis.removeById).not.toHaveBeenCalled();

    queue.putBack(b);
    queue.commit([a]);

    expect(redis.removeById).toHaveBeenCalledTimes(1);
    expect(redis.removeById).toHaveBeenCalledWith('a');
    expect(queue.depth).toBe(1);
  });

  it('emits drain only when committing leaves the queue empty', () => {
    const queue = new JobQueue();
    const spy = vi.fn();
    queue.on('drain', spy);
    queue.enqueue(job('a', 'small'));
    const [a] = queue.takeAll();
    queue.commit([a]);
    expect(spy).toHaveBeenCalledOnce();
  });
});
