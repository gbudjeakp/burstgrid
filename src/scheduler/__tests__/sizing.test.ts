import { describe, expect, it } from 'vitest';
import { JobSizer, MemoryUsageHistory, recommendSize, usageKey } from '../sizing.js';
import { ExecutionTier, jobVmSize, type Job, type JobUsage } from '../../types/index.js';

const run = (over: Partial<JobUsage> = {}): JobUsage => ({
  vcpus: 4, memoryMiB: 4_096, durationSeconds: 300, samples: 60,
  cpuAvg: 1, cpuP95: 1.5, cpuPeak: 2, memP95MiB: 1_200, memPeakMiB: 1_400, memSource: 'guest', ...over,
});

const job = (labels: string[]): Job => ({
  id: 'j1', owner: 'acme', repo: 'app', runId: 1, labels, tier: ExecutionTier.Standard,
  queuedAt: new Date(), runnerToken: 't',
});

describe('usageKey', () => {
  it('ignores size and family labels, order and case', () => {
    expect(usageKey('Acme', 'App', ['self-hosted', 'burstgrid:size=auto', 'Linux']))
      .toBe(usageKey('acme', 'app', ['linux', 'burstgrid:size=large', 'burstgrid:family=memory', 'self-hosted']));
    expect(usageKey('acme', 'app', ['self-hosted', 'lint'])).not.toBe(usageKey('acme', 'app', ['self-hosted', 'test']));
  });
});

describe('recommendSize', () => {
  it('uses the default with no history', () => {
    expect(recommendSize([])).toMatchObject({ size: 'large', vcpus: 4, basis: 'default' });
    expect(recommendSize([], { default: 'medium' })).toMatchObject({ size: 'medium' });
  });

  it('shrinks to the smallest fit once there are enough runs', () => {
    // 1.5 vCPU * 1.2 = 1.8 -> 2 vCPU; 1200 MiB * 1.3 = 1560 MiB -> medium (2 vCPU, 2 GiB)
    expect(recommendSize([run(), run(), run()])).toMatchObject({ size: 'medium', family: 'general', vcpus: 2, memoryMiB: 2_048 });
  });

  it('does not shrink below the default on one or two runs', () => {
    expect(recommendSize([run()])).toMatchObject({ size: 'large' });
  });

  it('picks the memory family when memory, not CPU, is the need', () => {
    const r = recommendSize([run({ cpuP95: 1.5, memP95MiB: 3_000 }), run(), run()]);
    // needs 2 vCPU and 3900 MiB: medium/memory (2 vCPU, 4096 MiB) beats large (4 vCPU)
    expect(r).toMatchObject({ size: 'medium', family: 'memory', vcpus: 2, memoryMiB: 4_096 });
  });

  it('grows at most one step per decision and stops at max', () => {
    const busy = run({ vcpus: 4, cpuP95: 4 });
    expect(recommendSize([busy, busy, busy])).toMatchObject({ size: 'xlarge' });
    const huge = run({ vcpus: 16, memoryMiB: 32_768, cpuP95: 16 });
    expect(recommendSize([huge, huge, huge])).toMatchObject({ size: '2xlarge' });
    expect(recommendSize([huge, huge, huge], { max: '4xlarge' })).toMatchObject({ size: '4xlarge' });
  });

  it('does not let resident memory ratchet the size up', () => {
    const rss = run({ cpuP95: 1, memP95MiB: 4_096, memSource: 'rss' });
    expect(recommendSize([rss, rss, rss])).toMatchObject({ size: 'medium', family: 'memory', memoryMiB: 4_096 });
  });
});

describe('JobSizer', () => {
  it('sizes auto jobs from recorded runs and leaves others alone', async () => {
    const sizer = new JobSizer(new MemoryUsageHistory());
    const labels = ['self-hosted', 'burstgrid:size=auto'];
    for (let i = 0; i < 3; i++) await sizer.record('acme', 'app', labels, run());

    const auto = job(labels);
    await sizer.resolve(auto);
    expect(jobVmSize(auto)).toEqual({ vcpus: 2, memoryMiB: 2_048 });

    const fixed = job(['self-hosted', 'burstgrid:size=xlarge']);
    await sizer.resolve(fixed);
    expect(fixed.size).toBeUndefined();
    expect(jobVmSize(fixed)).toEqual({ vcpus: 8, memoryMiB: 8_192 });
  });

  it('falls back to the default when history cannot be read', async () => {
    const sizer = new JobSizer({ push: async () => {}, recent: async () => { throw new Error('down'); }, keys: async () => [] });
    const auto = job(['burstgrid:size=auto']);
    await sizer.resolve(auto);
    expect(auto.size).toEqual({ vcpus: 4, memoryMiB: 4_096 });
  });
});

describe('JobSizer.report', () => {
  it('lists each job with its last run and next size, busiest first', async () => {
    const sizer = new JobSizer(new MemoryUsageHistory());
    await sizer.record('acme', 'app', ['self-hosted', 'burstgrid:size=auto', 'e2e'], run({ cpuP95: 3 }));
    for (let i = 0; i < 3; i++) await sizer.record('acme', 'web', ['self-hosted', 'burstgrid:size=auto'], run());
    const rows = await sizer.report();
    expect(rows.map(r => [r.repo, r.runs])).toEqual([['acme/web', 3], ['acme/app', 1]]);
    expect(rows[1]).toMatchObject({ labels: ['e2e', 'self-hosted'], last: { cpuP95: 3, vcpus: 4 }, next: { size: 'large' } });
    expect(rows[0].next).toMatchObject({ size: 'medium' });
  });
});
