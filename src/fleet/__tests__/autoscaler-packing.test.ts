import { describe, it, expect, vi, beforeEach } from 'vitest';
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
  maxWorkers: 10, slotsPerWorker: 16, scaleUpThreshold: 1,
  instanceVcpus: 64, instanceMemoryMiB: 131_072, ...over,
});

function queueOf(...labelSets: string[][]): JobQueue {
  const q = new JobQueue();
  labelSets.forEach((labels, i) => q.enqueue({
    id: `j-${i}`, owner: 'o', repo: 'r', runId: i, labels, tier: ExecutionTier.Standard,
    queuedAt: new Date(), runnerToken: 't',
  } as Job));
  return q;
}

const evaluate = (a: Autoscaler) => (a as unknown as { evaluate(): Promise<void> }).evaluate();
const launches = () => send.mock.calls
  .map(([cmd]) => cmd as { constructor: { name: string }; input: Record<string, unknown> })
  .filter(c => c.constructor.name === 'RunInstancesCommand')
  .map(c => c.input);

function connectedWorker(pool: WorkerPool, id: string, vcpus: number, usedVcpus: number): void {
  pool.register({
    workerId: id, instanceId: id, region: 'r', availabilityZone: 'a', totalSlots: 16,
    totalVcpus: vcpus, totalMemoryMiB: vcpus * 2_048, capabilities: ['linux'],
  });
  pool.setStream(id, { writable: true, writableEnded: false, write: vi.fn() } as unknown as ServerResponse);
  pool.heartbeat({
    workerId: id, freeSlots: 8, usedSlots: 8, freeVcpus: vcpus - usedVcpus,
    freeMemoryMiB: (vcpus - usedVcpus) * 2_048,
  });
}

beforeEach(() => {
  send.mockReset();
  send.mockResolvedValue({ Instances: [{ InstanceId: 'i-1' }] });
});

describe('Autoscaler fragmentation-aware scale-up', () => {
  it('launches a host when free vCPUs exist but are scattered too thin for the pending job', async () => {
    const pool = new WorkerPool();
    for (const id of ['w1', 'w2', 'w3', 'w4']) connectedWorker(pool, id, 16, 8); // 4 x 8 free = 32 free
    const q = queueOf(['burstgrid:size=4xlarge']); // needs 32 vCPU on one host

    const a = new Autoscaler(pool, q, [metal()], 30_000);
    await evaluate(a);

    expect(launches()).toHaveLength(1);
  });

  it('does not launch when pending jobs fit on existing hosts', async () => {
    const pool = new WorkerPool();
    connectedWorker(pool, 'w1', 16, 0);
    const q = queueOf(['burstgrid:size=large'], ['burstgrid:size=large']);

    await evaluate(new Autoscaler(pool, q, [metal()], 30_000));

    expect(launches()).toHaveLength(0);
  });

  it('counts booting workers as capacity so repeat evaluations do not over-launch', async () => {
    const pool = new WorkerPool();
    const q = queueOf(...Array.from({ length: 4 }, () => ['burstgrid:size=2xlarge'])); // 64 vCPU total
    const a = new Autoscaler(pool, q, [metal()], 30_000);

    await evaluate(a);
    await evaluate(a);

    expect(launches()).toHaveLength(1);
  });

  it('packs by memory too: memory-bound jobs need more hosts than their vCPU total suggests', async () => {
    const pool = new WorkerPool();
    // 8 x (8 vCPU, 16 GiB) = 64 vCPU fits one host by vCPU, but each 32 GiB host holds only 2 jobs.
    const q = queueOf(...Array.from({ length: 8 }, () => ['burstgrid:size=xlarge', 'burstgrid:family=memory']));

    await evaluate(new Autoscaler(pool, q, [metal({ instanceMemoryMiB: 32_768 })], 30_000));

    expect(launches()).toHaveLength(4);
  });

  it('only opens fleets of the matching architecture', async () => {
    const pool = new WorkerPool();
    const q = queueOf(['x86_64', 'burstgrid:size=large']);
    const arm = metal({ name: 'arm', launchTemplateId: 'lt-arm', arch: 'arm64', instanceVcpus: 128 }); // larger -> would win if arch were ignored
    const x86 = metal({ name: 'x86', launchTemplateId: 'lt-x86', arch: 'x86_64' });

    await evaluate(new Autoscaler(pool, q, [arm, x86], 30_000));

    expect(launches().map(l => (l.LaunchTemplate as { LaunchTemplateId: string }).LaunchTemplateId)).toEqual(['lt-x86']);
  });

  it('launches nothing for a job no fleet can ever host', async () => {
    const pool = new WorkerPool();
    const q = queueOf(['burstgrid:size=8xlarge', 'burstgrid:family=memory']); // 256 GiB > 128 GiB host

    await evaluate(new Autoscaler(pool, q, [metal()], 30_000));

    expect(launches()).toHaveLength(0);
  });
});

describe('Autoscaler instance-type diversification', () => {
  it('falls through to the next type on a capacity error and skips the exhausted pool afterwards', async () => {
    send.mockImplementation(async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      if (cmd.constructor.name === 'RunInstancesCommand' && cmd.input.InstanceType === 'c6g.metal') {
        throw Object.assign(new Error('no capacity'), { name: 'InsufficientInstanceCapacity' });
      }
      return { Instances: [{ InstanceId: 'i-ok' }] };
    });
    const pool = new WorkerPool();
    const q = queueOf(['burstgrid:size=8xlarge'], ['burstgrid:size=8xlarge']); // one per host
    const fleet = metal({ capacityType: 'spot', instanceTypes: ['c6g.metal', 'c7g.metal'] });

    await evaluate(new Autoscaler(pool, q, [fleet], 30_000));

    const calls = launches();
    expect(calls.map(c => c.InstanceType)).toEqual(['c6g.metal', 'c7g.metal', 'c7g.metal']);
    expect(calls.every(c => (c.InstanceMarketOptions as { MarketType: string }).MarketType === 'spot')).toBe(true);
  });
});
