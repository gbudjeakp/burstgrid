import { VM_SIZES } from '../types/index.js';
import type { Job } from '../types/index.js';

/**
 * Two-dimensional (vCPU, memory) vector bin packing helpers shared by the live router and the
 * autoscaler's capacity simulation, so "will this job fit?" has a single definition.
 */

export interface Demand {
  vcpus: number;
  memoryMiB: number;
}

export interface HostCapacity {
  freeSlots: number;
  freeVcpus: number;
  freeMemoryMiB: number;
  totalVcpus: number;
  totalMemoryMiB: number;
  capabilities: string[];
}

/** HostCapacity plus the active-job count, used when simulating placement. */
export interface SimHost extends HostCapacity {
  activeJobs: number;
}

export interface PackingPolicy {
  /** Per-host vCPU utilization above which a host is only used when nothing else fits. */
  maxPackUtilization: number;
  /** Hard cap on active jobs per host. Unset = no cap beyond slots/resources. */
  maxActiveJobsPerWorker?: number;
}

const LARGEST = VM_SIZES['8xlarge'];

/** Share of the largest standard VM a demand occupies; the sort key for decreasing-size ordering. */
export function dominantSize(d: Demand): number {
  return Math.max(d.vcpus / LARGEST.vcpus, d.memoryMiB / LARGEST.memoryMiB);
}

/**
 * Best-fit score: squared L2 norm of the normalized (vCPU, memory) residual after placement.
 * Lower is tighter. Unlike vCPU-only best-fit, this keeps memory-heavy and CPU-heavy jobs from
 * stranding the other dimension on a host. Returns null if the demand does not fit.
 */
export function fitScore(h: HostCapacity, d: Demand): number | null {
  if (h.freeVcpus < d.vcpus || h.freeMemoryMiB < d.memoryMiB) return null;
  const rc = (h.freeVcpus - d.vcpus) / Math.max(h.totalVcpus, 1);
  const rm = (h.freeMemoryMiB - d.memoryMiB) / Math.max(h.totalMemoryMiB, 1);
  return rc * rc + rm * rm;
}

export function hasAll(have: string[], want: string[]): boolean {
  // '*' marks a host that accepts any capability set (autoscaler's untagged fleets);
  // '!label' entries beside it exclude specific labels (e.g. '!x86_64' on an ARM fleet).
  if (have.includes('*')) return want.every(l => !have.includes(`!${l}`));
  const set = new Set(have);
  return want.every(l => set.has(l));
}

// Labels consumed by the scheduler itself — not forwarded to capability matching
export function isSchedulerLabel(l: string): boolean {
  const lo = l.toLowerCase();
  return lo.startsWith('burstgrid:size=') || lo.startsWith('burstgrid:image=') || lo === 'self-hosted';
}

/**
 * Picks the best host for a demand. Hosts that stay at or below maxPackUtilization are preferred;
 * a host over the cap is returned only when nothing under it fits.
 */
export function pickHost<T extends HostCapacity>(
  hosts: Iterable<T>,
  d: Demand,
  capLabels: string[],
  maxPackUtilization: number,
): T | null {
  let packed: T | null = null;
  let packedScore = Infinity;
  let overflow: T | null = null;
  let overflowScore = Infinity;

  for (const h of hosts) {
    if (h.freeSlots <= 0) continue;
    const score = fitScore(h, d);
    if (score === null || !hasAll(h.capabilities, capLabels)) continue;

    const utilizationAfter = 1 - (h.freeVcpus - d.vcpus) / Math.max(h.totalVcpus, 1);
    if (utilizationAfter <= maxPackUtilization) {
      if (score < packedScore) { packedScore = score; packed = h; }
    } else if (score < overflowScore) {
      overflowScore = score; overflow = h;
    }
  }
  return packed ?? overflow;
}

export interface PlaceableDemand extends Demand {
  /** Capability labels the host must advertise (scheduler-internal labels already stripped). */
  capLabels: string[];
}

export function consume(h: SimHost, d: Demand): void {
  h.freeSlots--;
  h.freeVcpus -= d.vcpus;
  h.freeMemoryMiB -= d.memoryMiB;
  h.activeJobs++;
}

/** Places a demand on the best simulated host, mutating it. Returns false if nothing fits. */
export function placeOnSimHosts(hosts: SimHost[], d: PlaceableDemand, policy: PackingPolicy): boolean {
  const max = policy.maxActiveJobsPerWorker;
  const eligible = max ? hosts.filter(h => h.activeJobs < max) : hosts;
  const host = pickHost(eligible, d, d.capLabels, policy.maxPackUtilization);
  if (!host) return false;
  consume(host, d);
  return true;
}

/**
 * Orders a drain batch for packing. Tier priority is preserved; within a tier, jobs waiting
 * longer than agingMs go first (oldest first, so nothing starves), then the rest by decreasing
 * size (First-Fit-Decreasing: large items placed first leave less fragmentation than arrival order).
 */
export function orderForPacking(
  jobs: Job[],
  now: number,
  agingMs: number,
  tierRank: (job: Job) => number,
  demandOf: (job: Job) => Demand,
): Job[] {
  const keyed = jobs.map(job => {
    const age = now - job.queuedAt.getTime();
    return { job, rank: tierRank(job), aged: age >= agingMs, size: dominantSize(demandOf(job)), at: job.queuedAt.getTime() };
  });
  keyed.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (a.aged !== b.aged) return a.aged ? -1 : 1;
    if (a.aged) return a.at - b.at;
    return b.size - a.size || a.at - b.at;
  });
  return keyed.map(k => k.job);
}
