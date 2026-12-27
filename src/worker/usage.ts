import type { JobUsage } from '../types/index.js';

export interface UsageSample {
  /** vCPUs busy over the sample window. */
  cpu: number;
  memMiB: number;
  memSource: 'guest' | 'rss';
}

/** Collects a VM's resource samples and summarises them when the job ends. */
export class UsageTracker {
  private readonly cpu: number[] = [];
  private readonly mem: number[] = [];
  private rssSamples = 0;
  private readonly startedAt = Date.now();

  constructor(private readonly vcpus: number, private readonly memoryMiB: number) {}

  add(s: UsageSample): void {
    this.cpu.push(Math.max(0, s.cpu));
    this.mem.push(Math.max(0, s.memMiB));
    if (s.memSource === 'rss') this.rssSamples++;
  }

  summary(now = Date.now()): JobUsage | undefined {
    if (this.cpu.length === 0) return undefined;
    const round = (n: number, places = 2) => Math.round(n * 10 ** places) / 10 ** places;
    return {
      vcpus: this.vcpus,
      memoryMiB: this.memoryMiB,
      durationSeconds: Math.round((now - this.startedAt) / 1000),
      samples: this.cpu.length,
      cpuAvg: round(this.cpu.reduce((a, b) => a + b, 0) / this.cpu.length),
      cpuP95: round(percentile(this.cpu, 95)),
      cpuPeak: round(Math.max(...this.cpu)),
      memP95MiB: Math.round(percentile(this.mem, 95)),
      memPeakMiB: Math.round(Math.max(...this.mem)),
      // One RSS reading makes the memory figures an overestimate, so say so.
      memSource: this.rssSamples > 0 ? 'rss' : 'guest',
    };
  }
}

/** Nearest-rank percentile. */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}
