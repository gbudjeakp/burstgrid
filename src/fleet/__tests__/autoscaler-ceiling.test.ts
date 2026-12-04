import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ServerResponse } from 'node:http';
import { Autoscaler, type TierFleet } from '../autoscaler.js';
import { WorkerPool } from '../../scheduler/worker-pool.js';
import { JobQueue } from '../../scheduler/queue.js';
import { ExecutionTier } from '../../types/index.js';
import type { Job } from '../../types/index.js';

const { send } = vi.hoisted(() => ({ send: vi.fn() }));

vi.mock('@aws-sdk/client-ec2', () => {
  class EC2Client { send = send; }
  class RunInstancesCommand { constructor(public input: Record<string, unknown>) {} }
  class TerminateInstancesCommand { constructor(public input: Record<string, unknown>) {} }
  return { EC2Client, RunInstancesCommand, TerminateInstancesCommand };
});

const metal = (over: Partial<TierFleet> = {}): TierFleet => ({
  name: 'metal', sizeTag: '', launchTemplateId: 'lt-metal', subnetIds: ['subnet-a'],
  slotsPerWorker: 16, scaleUpThreshold: 1, instanceVcpus: 64, instanceMemoryMiB: 131_072, ...over,
});

const hostJobs = (n: number): JobQueue => {
  const q = new JobQueue();
  for (let i = 0; i < n; i++) {
    q.enqueue({ id: `j-${i}`, owner: 'o', repo: 'r', runId: i, labels: ['burstgrid:size=8xlarge'], tier: ExecutionTier.Standard, queuedAt: new Date(), runnerToken: 't' } as Job);
  }
  return q;
};

const evaluate = (a: Autoscaler) => (a as unknown as { evaluate(): Promise<void> }).evaluate();
const launchCalls = () => send.mock.calls.filter(([c]) => (c as { constructor: { name: string } }).constructor.name === 'RunInstancesCommand').length;

function busyWorker(pool: WorkerPool, id: string, fleet: string | undefined, ec2InstanceId?: string): void {
  pool.register({
    workerId: id, instanceId: id, ec2InstanceId, fleet, region: 'r', availabilityZone: 'a',
    totalSlots: 16, totalVcpus: 64, totalMemoryMiB: 131_072, capabilities: ['linux'],
  });
  pool.setStream(id, { writable: true, writableEnded: false, write: vi.fn() } as unknown as ServerResponse);
  pool.heartbeat({ workerId: id, freeSlots: 0, usedSlots: 16, freeVcpus: 0, freeMemoryMiB: 0 });
}

beforeEach(() => {
  send.mockReset();
  send.mockResolvedValue({ Instances: [{ InstanceId: 'i-1' }] });
});
afterEach(() => vi.useRealTimers());

describe('maxWorkers is a fleet-wide ceiling', () => {
  it('counts registered workers of the fleet, not just launches in flight', async () => {
    const pool = new WorkerPool();
    busyWorker(pool, 'w1', 'metal');
    busyWorker(pool, 'w2', 'metal');

    await evaluate(new Autoscaler(pool, hostJobs(3), [metal({ maxWorkers: 2 })], 30_000));
    expect(launchCalls()).toBe(0);

    await evaluate(new Autoscaler(pool, hostJobs(3), [metal({ maxWorkers: 3 })], 30_000));
    expect(launchCalls()).toBe(1);
  });

  it('does not count a launched instance twice once it has registered', async () => {
    send.mockResolvedValueOnce({ Instances: [{ InstanceId: 'i-1' }] }).mockResolvedValueOnce({ Instances: [{ InstanceId: 'i-2' }] });
    const pool = new WorkerPool();
    const scaler = new Autoscaler(pool, hostJobs(3), [metal({ maxWorkers: 2 })], 30_000);

    await evaluate(scaler);
    expect(launchCalls()).toBe(2);

    busyWorker(pool, 'i-1', 'metal', 'i-1'); // i-1 registered; i-2 still booting
    await evaluate(scaler);
    expect(launchCalls()).toBe(2); // 1 registered + 1 pending = ceiling
  });
});

describe('automatic ceiling', () => {
  it('learns the account quota from a VcpuLimitExceeded error, then retries after 30 minutes', async () => {
    vi.useFakeTimers();
    send.mockRejectedValue(Object.assign(new Error('quota'), { name: 'VcpuLimitExceeded' }));
    const pool = new WorkerPool();
    const scaler = new Autoscaler(pool, hostJobs(1), [metal()], 30_000);

    await evaluate(scaler);
    expect(launchCalls()).toBe(1);

    await evaluate(scaler); // ceiling learned as 0 workers -> no further attempts
    expect(launchCalls()).toBe(1);

    vi.advanceTimersByTime(31 * 60_000);
    await evaluate(scaler);
    expect(launchCalls()).toBe(2);
  });

  it('does not treat an out-of-stock instance type as an account quota', async () => {
    send.mockRejectedValueOnce(Object.assign(new Error('none'), { name: 'InsufficientInstanceCapacity' }));
    const pool = new WorkerPool();
    const scaler = new Autoscaler(pool, hostJobs(1), [metal({ instanceTypes: ['c6g.metal'] })], 30_000);

    await evaluate(scaler);
    send.mockResolvedValue({ Instances: [{ InstanceId: 'i-9' }] });
    // the type's 5 min cooldown still applies, but the fleet itself is not capped
    expect((scaler as unknown as { learnedCeiling: Map<string, unknown> }).learnedCeiling.size).toBe(0);
  });
});
