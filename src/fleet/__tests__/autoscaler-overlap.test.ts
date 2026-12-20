import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Autoscaler, type TierFleet } from '../autoscaler.js';
import { WorkerPool } from '../../scheduler/worker-pool.js';
import { JobQueue } from '../../scheduler/queue.js';
import { ExecutionTier, type Job } from '../../types/index.js';

const ec2 = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('@aws-sdk/client-ec2', () => ({
  EC2Client: class { send = ec2.send; },
  RunInstancesCommand: class { constructor(public input: { MaxCount: number; SubnetId: string }) {} },
  TerminateInstancesCommand: class { constructor(public terminate: unknown) {} },
}));

const FLEET: TierFleet = {
  name: 'f', sizeTag: 'burstgrid:size=medium', launchTemplateId: 'lt', subnetIds: ['a', 'b'],
  slotsPerWorker: 32, instanceVcpus: 64, instanceMemoryMiB: 129_024, scaleUpThreshold: 1,
};
function queueOf(n: number): JobQueue {
  const q = new JobQueue();
  for (let i = 0; i < n; i++) {
    void q.enqueue({ id: `j${i}`, owner: 'o', repo: 'r', runId: i, labels: ['self-hosted'], tier: ExecutionTier.Standard, queuedAt: new Date(), runnerToken: 't' } as Job);
  }
  return q;
}
let seq = 0;
let launched = 0;
let grant = Infinity;

beforeEach(() => {
  vi.useFakeTimers();
  launched = 0;
  grant = Infinity;
  ec2.send.mockReset().mockImplementation(async (cmd: { input?: { MaxCount: number } }) => {
    await new Promise(r => setTimeout(r, 20_000));
    const n = Math.min(cmd.input?.MaxCount ?? 0, grant);
    launched += n;
    return { Instances: Array.from({ length: n }, () => ({ InstanceId: `i-${seq++}` })) };
  });
});
afterEach(() => vi.useRealTimers());

describe('Autoscaler launches', () => {
  it('launches exactly what is needed when launching outlasts the evaluation timer', async () => {
    grant = 10; // EC2 grants part of each request, so this pass takes 200 s against a 30 s timer
    const autoscaler = new Autoscaler(new WorkerPool(), queueOf(100 * 32), [FLEET], 30_000, 100 * 32);
    autoscaler.start();
    await vi.advanceTimersByTimeAsync(170_000);
    autoscaler.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(launched).toBe(100);
  });

  it('asks for many hosts per call and spreads them over subnets', async () => {
    const autoscaler = new Autoscaler(new WorkerPool(), queueOf(40 * 32), [FLEET], 30_000, 40 * 32);
    const done = autoscaler.triggerEvaluation();
    await vi.advanceTimersByTimeAsync(60_000);
    await done;
    expect(launched).toBe(40);
    expect(ec2.send.mock.calls.map(([c]) => [c.input.SubnetId, c.input.MaxCount])).toEqual([['a', 20], ['b', 20]]);
  });

  it('plans for at most maxScaleUpJobs jobs', async () => {
    const autoscaler = new Autoscaler(new WorkerPool(), queueOf(1_000), [FLEET], 30_000, 64);
    const done = autoscaler.triggerEvaluation();
    await vi.advanceTimersByTimeAsync(60_000);
    await done;
    expect(launched).toBe(2);
  });

  it('scales up about a second after a job finds no room, once per burst', async () => {
    const autoscaler = new Autoscaler(new WorkerPool(), queueOf(64), [FLEET], 30_000, 64);
    autoscaler.start();
    for (let i = 0; i < 64; i++) autoscaler.requestCapacity();
    await vi.advanceTimersByTimeAsync(1_100);
    expect(ec2.send).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(70_000); // two launches, then the timer's own passes
    expect(launched).toBe(2);
    autoscaler.stop();
  });

  it('does not terminate idle hosts on those extra passes', async () => {
    const pool = new WorkerPool();
    pool.register({ workerId: 'w', instanceId: 'w', ec2InstanceId: 'i-w', region: 'r', availabilityZone: 'a', totalSlots: 4, totalVcpus: 8, totalMemoryMiB: 16_384, capabilities: [] });
    await vi.advanceTimersByTimeAsync(2_000);
    const autoscaler = new Autoscaler(pool, new JobQueue(), [{ ...FLEET, scaleDownAfterIdleSec: 1 }]);
    autoscaler.requestCapacity();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ec2.send).not.toHaveBeenCalled();
  });

  it('stops dispatching to a host before terminating it', async () => {
    const pool = new WorkerPool();
    pool.register({ workerId: 'w', instanceId: 'w', ec2InstanceId: 'i-w', region: 'r', availabilityZone: 'a', totalSlots: 4, totalVcpus: 8, totalMemoryMiB: 16_384, capabilities: [] });
    pool.setStream('w', { writable: true, write: () => true } as never);
    await vi.advanceTimersByTimeAsync(2_000);
    const autoscaler = new Autoscaler(pool, new JobQueue(), [{ ...FLEET, scaleDownAfterIdleSec: 1 }]);
    const done = autoscaler.triggerEvaluation();
    await vi.advanceTimersByTimeAsync(1);
    expect(pool.bestWorker([], 1, 1)).toBeNull(); // TerminateInstances is still in flight
    await vi.advanceTimersByTimeAsync(60_000);
    await done;
  });
});
