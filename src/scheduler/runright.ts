/**
 * Sends each finished job's measured usage to a RunRight Platform server (POST /api/v1/jobs), in the
 * same shape the RunRight agent sends, so its dashboards, trends and auto-PRs cover BurstGrid jobs
 * without running anything inside the VM. The numbers come from the host, so job code can't alter them.
 */

import type { JobUsage } from '../types/index.js';
import type { SizeChoice } from './sizing.js';
import { logEvent } from '../telemetry/index.js';

export interface RunRightConfig {
  url: string;
  apiKey?: string;
}

export interface RunRightJob {
  jobId: string;
  owner: string;
  repo: string;
  runId: number;
  status: 'completed' | 'failed';
  usage: JobUsage;
  next: SizeChoice;
  endedAt?: Date;
}

const GIB = 1_024;
const round = (n: number, places = 2) => Math.round(n * 10 ** places) / 10 ** places;

function machine(vcpus: number, memoryMiB: number, name: string) {
  return {
    id: `burstgrid-${name}`,
    provider: 'burstgrid',
    family: 'burstgrid',
    series: 'firecracker',
    vcpus,
    memory_gib: round(memoryMiB / GIB),
    network_gbps: 0,
    storage_type: 'local',
    architecture: '',
    on_demand_price_per_hour: 0,
    tags: ['burstgrid'],
  };
}

/** The request body for POST /api/v1/jobs. */
export function runRightPayload(job: RunRightJob): unknown {
  const { usage, next } = job;
  const end = job.endedAt ?? new Date();
  const start = new Date(end.getTime() - usage.durationSeconds * 1_000);
  // RunRight reports CPU as a percentage of the whole machine.
  const pct = (vcpusBusy: number) => round(Math.min(100, (vcpusBusy / usage.vcpus) * 100));
  const current = `${usage.vcpus}cpu-${round(usage.memoryMiB / GIB)}gb`;
  const nextName = next.family === 'general' ? next.size : `${next.size}-${next.family}`;
  const tier = next.vcpus === usage.vcpus && next.memoryMiB === usage.memoryMiB
    ? 'right-sized'
    : next.vcpus <= usage.vcpus && next.memoryMiB <= usage.memoryMiB ? 'cheaper-option' : 'more-headroom';

  return {
    summary: {
      job_id: `${job.owner}/${job.repo}#${job.runId}`,
      run_id: job.jobId,
      status: 'completed',
      ci_platform: 'github',
      repository: `${job.owner}/${job.repo}`,
      start_time: start.toISOString(),
      end_time: end.toISOString(),
      duration_seconds: usage.durationSeconds,
      detected_machine: machine(usage.vcpus, usage.memoryMiB, current),
      detected_machine_confidence: 1,
      detected_machine_confidence_level: 'high',
      detected_machine_match_reason: 'BurstGrid VM size, measured from the host',
      cpu_percent_peak: pct(usage.cpuPeak),
      cpu_percent_avg: pct(usage.cpuAvg),
      cpu_percent_p95: pct(usage.cpuP95),
      mem_used_gib_peak: round(usage.memPeakMiB / GIB),
      mem_used_gib_avg: round(usage.memP95MiB / GIB), // no average kept; p95 is the closer stand-in
      mem_used_gib_p95: round(usage.memP95MiB / GIB),
      mem_total_gib: round(usage.memoryMiB / GIB),
      process_count_peak: 0,
      thread_count_peak: 0,
      disk_read_mbs_peak: 0,
      disk_write_mbs_peak: 0,
      net_rx_mbs_peak: 0,
      net_tx_mbs_peak: 0,
      sample_count: usage.samples,
    },
    recommendations: [{
      machine: machine(next.vcpus, next.memoryMiB, nextName),
      tier,
      estimated_monthly_usd: 0,
      spot_monthly_usd: 0,
      current_monthly_usd: 0,
      cost_delta_percent: 0,
      spot_delta_percent: 0,
      required_vcpus: next.vcpus,
      required_memory_gib: round(next.memoryMiB / GIB),
      reasoning: `burstgrid:size=auto would pick ${nextName} (${next.vcpus} vCPU, ${round(next.memoryMiB / GIB)} GiB) from ${next.basis}.`
        + (usage.memSource === 'rss' ? ' Memory is the VM\'s resident memory, an overestimate (the guest did not report its own use).' : ''),
    }],
  };
}

export async function exportToRunRight(cfg: RunRightConfig, job: RunRightJob): Promise<void> {
  const res = await fetch(`${cfg.url.replace(/\/$/, '')}/api/v1/jobs`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}),
    },
    body: JSON.stringify(runRightPayload(job)),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    logEvent('runright', 'warn', `export of job ${job.jobId} failed: HTTP ${res.status}`);
  }
}
