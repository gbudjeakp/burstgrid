/**
 * `burstgrid:size=auto`: picks a job's VM size from what the same job used on earlier runs.
 *
 * GitHub hands a queued job to any idle runner whose labels match, so a VM booted for one job may run
 * another with the same labels. Usage is therefore keyed by repo and label set (size and family labels
 * aside), not by job name: whatever lands in a VM with those labels is what the next VM must fit. Give
 * jobs distinct labels to size them separately.
 *
 * Headroom follows RunRight's recommender: p95 + 20% for CPU, p95 + 30% for memory (an out-of-memory
 * kill costs more than a slow build). Sizes grow at most one step per run, so a job that keeps every
 * core busy whatever it gets (make -j$(nproc)) climbs slowly and stops at the configured maximum.
 */

import crypto from 'node:crypto';
import { VM_SIZES, type Job, type JobUsage, type VmFamily } from '../types/index.js';
import { normalizeLabel } from './labels.js';

export const AUTO_SIZE_LABEL = 'burstgrid:size=auto';
const CPU_HEADROOM = 1.2;
const MEM_HEADROOM = 1.3;
/** Runs kept per job. */
export const HISTORY_RUNS = 10;
/** Fewer runs than this and auto never sizes a job below the default. */
const MIN_RUNS_TO_SHRINK = 3;

const SIZE_ORDER = Object.keys(VM_SIZES);
const FAMILIES: Array<{ family: VmFamily; factor: number }> = [
  { family: 'compute', factor: 0.5 },
  { family: 'general', factor: 1 },
  { family: 'memory', factor: 2 },
];

export interface AutoSizeOptions {
  /** Size for a job with no history. Default: large. */
  default?: string;
  /** Largest size auto may pick. Default: 2xlarge. */
  max?: string;
}

export interface SizeChoice {
  size: string;
  family: VmFamily;
  vcpus: number;
  memoryMiB: number;
  /** Why: 'default' (no history), or the runs it is based on. */
  basis: string;
}

export function isAutoSized(labels: string[]): boolean {
  return labels.some(l => l.toLowerCase() === AUTO_SIZE_LABEL);
}

/** History key: repo plus the job's labels, without the size and family labels. */
export function usageKey(owner: string, repo: string, labels: string[]): string {
  const rest = labels
    .map(normalizeLabel)
    .filter(l => !l.startsWith('burstgrid:size=') && !l.startsWith('burstgrid:family='))
    .sort();
  return `${owner}/${repo}`.toLowerCase() + '|' + [...new Set(rest)].join(',');
}

function shape(size: string, family: VmFamily): { vcpus: number; memoryMiB: number } {
  const base = VM_SIZES[size];
  const factor = FAMILIES.find(f => f.family === family)!.factor;
  return { vcpus: base.vcpus, memoryMiB: family === 'general' ? base.memoryMiB : Math.max(256, Math.round(base.memoryMiB * factor / 256) * 256) };
}

function sizeIndexFor(vcpus: number): number {
  const i = SIZE_ORDER.findIndex(s => VM_SIZES[s].vcpus >= vcpus);
  return i === -1 ? SIZE_ORDER.length - 1 : i;
}

/** The smallest VM that fits the job's recent runs with headroom. History is newest first. */
export function recommendSize(history: JobUsage[], opts: AutoSizeOptions = {}): SizeChoice {
  const fallback = VM_SIZES[opts.default ?? ''] ? opts.default! : 'large';
  const maxIndex = SIZE_ORDER.indexOf(VM_SIZES[opts.max ?? ''] ? opts.max! : '2xlarge');
  const runs = history.slice(0, HISTORY_RUNS);
  if (runs.length === 0) return { size: fallback, family: 'general', ...shape(fallback, 'general'), basis: 'default' };

  const needVcpus = Math.max(1, Math.ceil(Math.max(...runs.map(r => r.cpuP95)) * CPU_HEADROOM - 1e-9));
  // Resident memory only grows (the guest keeps every page it has touched), so an 'rss' reading can't
  // show a job needs more than it had; trusting it would ratchet the size up on every run.
  const needMem = Math.max(...runs.map(r => r.memSource === 'rss'
    ? Math.min(r.memP95MiB * MEM_HEADROOM, r.memoryMiB)
    : r.memP95MiB * MEM_HEADROOM));

  // At most one step above the largest VM these runs had.
  const largestRun = Math.max(...runs.map(r => sizeIndexFor(r.vcpus)));
  const ceiling = Math.min(maxIndex, largestRun + 1);
  const floor = runs.length < MIN_RUNS_TO_SHRINK ? Math.min(SIZE_ORDER.indexOf(fallback), ceiling) : 0;

  const candidates = SIZE_ORDER.slice(floor, ceiling + 1).flatMap(size =>
    FAMILIES.map(({ family }) => ({ size, family, ...shape(size, family) })));
  const fits = candidates
    .filter(c => c.vcpus >= needVcpus && c.memoryMiB >= needMem)
    .sort((a, b) => a.vcpus - b.vcpus || a.memoryMiB - b.memoryMiB);
  // Nothing within the ceiling fits: take the biggest allowed, memory-heavy if memory is the problem.
  const pick = fits[0] ?? (() => {
    const size = SIZE_ORDER[ceiling];
    const family: VmFamily = needMem > VM_SIZES[size].memoryMiB ? 'memory' : 'general';
    return { size, family, ...shape(size, family) };
  })();
  return { ...pick, basis: `${runs.length} run${runs.length === 1 ? '' : 's'}: p95 ${Math.max(...runs.map(r => r.cpuP95))} vCPU, ${Math.round(Math.max(...runs.map(r => r.memP95MiB)))} MiB` };
}

/** Where usage history lives: memory, or Redis when schedulers share state. */
export interface UsageHistoryStore {
  push(key: string, usage: JobUsage): Promise<void>;
  recent(key: string): Promise<JobUsage[]>;
  /** Keys with history, for the sizing report. */
  keys(): Promise<string[]>;
}

/** One row of the sizing report: a job (repo + labels), what it used and what auto picks next. */
export interface SizingRow {
  repo: string;
  labels: string[];
  runs: number;
  last: Pick<JobUsage, 'vcpus' | 'memoryMiB' | 'cpuP95' | 'memP95MiB' | 'memSource' | 'durationSeconds'>;
  next: SizeChoice;
}

export class MemoryUsageHistory implements UsageHistoryStore {
  private readonly runs = new Map<string, JobUsage[]>();
  private static readonly MAX_KEYS = 50_000;

  push(key: string, usage: JobUsage): Promise<void> {
    const list = [usage, ...(this.runs.get(key) ?? [])].slice(0, HISTORY_RUNS);
    this.runs.delete(key); // re-insert so the oldest key is first in line for eviction
    this.runs.set(key, list);
    if (this.runs.size > MemoryUsageHistory.MAX_KEYS) this.runs.delete(this.runs.keys().next().value!);
    return Promise.resolve();
  }

  recent(key: string): Promise<JobUsage[]> {
    return Promise.resolve(this.runs.get(key) ?? []);
  }

  keys(): Promise<string[]> {
    return Promise.resolve([...this.runs.keys()]);
  }
}

/** Redis key for a usage key; hashed so labels can't build odd or huge key names. */
export function redisUsageKey(key: string): string {
  return `burstgrid:usage:${crypto.createHash('sha256').update(key).digest('hex').slice(0, 32)}`;
}

export class JobSizer {
  constructor(private readonly store: UsageHistoryStore, private readonly opts: AutoSizeOptions = {}) {}

  /** Records what a finished job used. */
  async record(owner: string, repo: string, labels: string[], usage: JobUsage): Promise<SizeChoice> {
    const key = usageKey(owner, repo, labels);
    await this.store.push(key, usage);
    return recommendSize(await this.store.recent(key), this.opts);
  }

  /** Every job with history, most runs first. */
  async report(limit = 500): Promise<SizingRow[]> {
    const rows: SizingRow[] = [];
    for (const key of (await this.store.keys()).slice(0, 5_000)) {
      const runs = await this.store.recent(key);
      if (runs.length === 0) continue;
      const [repo, labelList] = key.split('|');
      const labels = labelList ? labelList.split(',') : [];
      const { vcpus, memoryMiB, cpuP95, memP95MiB, memSource, durationSeconds } = runs[0];
      rows.push({
        repo, labels, runs: runs.length,
        last: { vcpus, memoryMiB, cpuP95, memP95MiB, memSource, durationSeconds },
        next: recommendSize(runs, this.opts),
      });
    }
    return rows.sort((a, b) => b.runs - a.runs || a.repo.localeCompare(b.repo)).slice(0, limit);
  }

  /** Sets job.size for a `burstgrid:size=auto` job. Leaves other jobs alone. */
  async resolve(job: Job): Promise<SizeChoice | undefined> {
    if (!isAutoSized(job.labels)) return undefined;
    let history: JobUsage[] = [];
    try {
      history = await this.store.recent(usageKey(job.owner, job.repo, job.labels));
    } catch {
      // No history reachable: size as a new job.
    }
    const choice = recommendSize(history, this.opts);
    job.size = { vcpus: choice.vcpus, memoryMiB: choice.memoryMiB };
    return choice;
  }
}
