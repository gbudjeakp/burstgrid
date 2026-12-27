import { describe, expect, it } from 'vitest';
import { runRightPayload } from '../runright.js';

describe('runRightPayload', () => {
  it('maps usage to the RunRight agent format', () => {
    const p = runRightPayload({
      jobId: 'abc', owner: 'acme', repo: 'app', runId: 7, status: 'completed',
      endedAt: new Date('2026-12-26T10:05:00Z'),
      usage: { vcpus: 4, memoryMiB: 4_096, durationSeconds: 300, samples: 60, cpuAvg: 1, cpuP95: 2, cpuPeak: 4, memP95MiB: 1_024, memPeakMiB: 2_048, memSource: 'guest' },
      next: { size: 'medium', family: 'general', vcpus: 2, memoryMiB: 2_048, basis: '3 runs' },
    }) as { summary: Record<string, unknown>; recommendations: Array<Record<string, unknown>> };
    expect(p.summary).toMatchObject({
      run_id: 'abc', repository: 'acme/app', start_time: '2026-12-26T10:00:00.000Z',
      cpu_percent_p95: 50, cpu_percent_peak: 100, mem_used_gib_p95: 1, mem_total_gib: 4, sample_count: 60,
    });
    expect(p.recommendations[0]).toMatchObject({ tier: 'cheaper-option', required_vcpus: 2, required_memory_gib: 2 });
  });
});
