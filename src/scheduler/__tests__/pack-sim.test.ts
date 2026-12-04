import { describe, it, expect } from 'vitest';
import { runSimulation, type SimConfig } from '../pack-sim.js';

const cfg: SimConfig = {
  histogram: [
    { size: 'medium', weight: 3, meanMinutes: 5 },
    { size: '4xlarge', weight: 1, meanMinutes: 10 },
  ],
  host: { vcpus: 64, memoryMiB: 129_024, slots: 32, usdPerHour: 2 },
  arrivalsPerMinute: 10,
  durationHours: 1,
  seed: 7,
  tickSec: 5,
  scaleEverySec: 30,
  bootSec: 60,
  idleSec: 120,
  maxBootingHosts: 20,
  policy: { maxPackUtilization: 0.8 },
  agingSec: 60,
};

describe('runSimulation', () => {
  it('is deterministic for a given seed', () => {
    expect(runSimulation(cfg, 'vector-ffd')).toEqual(runSimulation(cfg, 'vector-ffd'));
  });

  it('completes every placeable job under each strategy', () => {
    for (const s of ['legacy', 'vector-fifo', 'vector-ffd'] as const) {
      const r = runSimulation(cfg, s);
      expect(r.jobs).toBeGreaterThan(0);
      expect(r.unfinished).toBe(0);
      expect(r.hostHours).toBeGreaterThan(0);
    }
  });

  it('excludes jobs larger than a host instead of launching hosts for them forever', () => {
    const r = runSimulation({ ...cfg, histogram: [{ size: '8xlarge', weight: 1 }], host: { ...cfg.host, memoryMiB: 65_536 } }, 'vector-ffd');
    expect(r.jobs).toBe(0);
    expect(r.unplaceable).toBeGreaterThan(0);
    expect(r.peakHosts).toBe(0);
  });
});
