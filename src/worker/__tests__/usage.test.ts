import { describe, expect, it } from 'vitest';
import { UsageTracker, percentile } from '../usage.js';

describe('percentile', () => {
  it('uses nearest rank', () => {
    expect(percentile([], 95)).toBe(0);
    expect(percentile([5], 95)).toBe(5);
    expect(percentile(Array.from({ length: 100 }, (_, i) => i + 1), 95)).toBe(95);
  });
});

describe('UsageTracker', () => {
  it('summarises samples', () => {
    const t = new UsageTracker(4, 4_096);
    expect(t.summary()).toBeUndefined();
    for (const cpu of [1, 2, 3, 4]) t.add({ cpu, memMiB: cpu * 100, memSource: 'guest' });
    expect(t.summary()).toMatchObject({ vcpus: 4, memoryMiB: 4_096, samples: 4, cpuAvg: 2.5, cpuP95: 4, cpuPeak: 4, memP95MiB: 400, memSource: 'guest' });
  });

  it('flags memory as resident-memory based if any sample was', () => {
    const t = new UsageTracker(2, 2_048);
    t.add({ cpu: 1, memMiB: 100, memSource: 'guest' });
    t.add({ cpu: 1, memMiB: 900, memSource: 'rss' });
    expect(t.summary()?.memSource).toBe('rss');
  });
});
