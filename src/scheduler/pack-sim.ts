import { vmSizeFromLabels, ExecutionTier } from '../types/index.js';
import type { Job } from '../types/index.js';
import {
  consume, orderForPacking, pickHost, placeOnSimHosts,
  type Demand, type PackingPolicy, type SimHost,
} from './packing.js';

/**
 * Discrete-time simulator comparing placement + scale-up strategies on a synthetic job mix.
 * Lets an operator replay their own job-size histogram offline before trusting a fleet size.
 */

export interface HistogramEntry {
  /** burstgrid:size= value (small..8xlarge). Ignored if vcpus/memoryMiB are given. */
  size?: string;
  /** burstgrid:family= value (compute|general|memory). */
  family?: string;
  vcpus?: number;
  memoryMiB?: number;
  /** Relative frequency of this job shape. */
  weight: number;
  /** Mean runtime in minutes (exponential). Default: 10. */
  meanMinutes?: number;
}

export interface HostSpec {
  vcpus: number;
  memoryMiB: number;
  slots: number;
  /** Used only for the cost column. */
  usdPerHour: number;
}

export interface SimConfig {
  histogram: HistogramEntry[];
  host: HostSpec;
  /** Mean job arrivals per minute (Poisson). */
  arrivalsPerMinute: number;
  durationHours: number;
  seed: number;
  tickSec: number;
  /** Autoscaler evaluation interval. */
  scaleEverySec: number;
  bootSec: number;
  idleSec: number;
  /** Cap on hosts booting at once (mirrors fleet maxWorkers, which only bounds pending launches). */
  maxBootingHosts: number;
  policy: PackingPolicy;
  agingSec: number;
}

export type StrategyName = 'legacy' | 'vector-fifo' | 'vector-ffd';

export interface SimResult {
  strategy: StrategyName;
  jobs: number;
  /** Jobs larger than one host — excluded from the run; they would wait forever in production. */
  unplaceable: number;
  peakHosts: number;
  hostHours: number;
  costUsd: number;
  cpuUtilPct: number;
  memUtilPct: number;
  waitP50Sec: number;
  waitP95Sec: number;
  waitMaxSec: number;
  unfinished: number;
}

interface SJob extends Demand {
  id: number;
  arrivalSec: number;
  runSec: number;
}

interface SHost extends SimHost {
  bornSec: number;
  readyAt: number;
  idleSince: number | null;
  running: Array<{ job: SJob; endSec: number }>;
  endedSec?: number;
}

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function generateJobs(cfg: SimConfig): SJob[] {
  const rand = rng(cfg.seed);
  const total = cfg.histogram.reduce((s, e) => s + e.weight, 0);
  const jobs: SJob[] = [];
  const endSec = cfg.durationHours * 3600;
  let t = 0;
  for (;;) {
    t += -Math.log(1 - rand()) * 60 / cfg.arrivalsPerMinute;
    if (t >= endSec) break;
    let pick = rand() * total;
    const entry = cfg.histogram.find(e => (pick -= e.weight) < 0) ?? cfg.histogram[cfg.histogram.length - 1];
    const d = entry.vcpus && entry.memoryMiB
      ? { vcpus: entry.vcpus, memoryMiB: entry.memoryMiB }
      : vmSizeFromLabels([`burstgrid:size=${entry.size ?? 'medium'}`, ...(entry.family ? [`burstgrid:family=${entry.family}`] : [])]);
    jobs.push({ id: jobs.length, arrivalSec: t, runSec: -Math.log(1 - rand()) * (entry.meanMinutes ?? 10) * 60, ...d });
  }
  return jobs;
}

/** The pre-vector behaviour: vCPU-only best-fit, FIFO, and a summed-vCPU scale-up deficit. */
function legacyPick(hosts: SHost[], d: Demand, policy: PackingPolicy): SHost | null {
  let packed: SHost | null = null;
  let overflow: SHost | null = null;
  for (const h of hosts) {
    if (h.freeSlots <= 0 || h.freeVcpus < d.vcpus || h.freeMemoryMiB < d.memoryMiB) continue;
    if (policy.maxActiveJobsPerWorker && h.activeJobs >= policy.maxActiveJobsPerWorker) continue;
    const util = 1 - (h.freeVcpus - d.vcpus) / h.totalVcpus;
    if (util <= policy.maxPackUtilization) { if (!packed || h.freeVcpus < packed.freeVcpus) packed = h; }
    else if (!overflow || h.freeVcpus < overflow.freeVcpus) overflow = h;
  }
  return packed ?? overflow;
}

export function runSimulation(cfg: SimConfig, strategy: StrategyName): SimResult {
  const generated = generateJobs(cfg);
  const jobs = generated.filter(j => j.vcpus <= cfg.host.vcpus && j.memoryMiB <= cfg.host.memoryMiB);
  const hosts: SHost[] = []; // live hosts only
  const retired: SHost[] = [];
  const queue: SJob[] = [];
  const waits: number[] = [];
  let next = 0;
  let peakHosts = 0;
  let usedCpuSec = 0;
  let usedMemSec = 0;
  let readyCpuSec = 0;
  let readyMemSec = 0;
  let finished = 0;

  const newHost = (t: number): SHost => ({
    freeSlots: cfg.host.slots, freeVcpus: cfg.host.vcpus, freeMemoryMiB: cfg.host.memoryMiB,
    totalVcpus: cfg.host.vcpus, totalMemoryMiB: cfg.host.memoryMiB, capabilities: ['*'],
    activeJobs: 0, bornSec: t, readyAt: t + cfg.bootSec, idleSince: t + cfg.bootSec, running: [],
  });
  const live = () => hosts;
  const ready = (t: number) => hosts.filter(h => h.readyAt <= t);
  const retire = (t: number, pred: (h: SHost) => boolean) => {
    for (let i = hosts.length - 1; i >= 0; i--) {
      if (!pred(hosts[i])) continue;
      hosts[i].endedSec = t;
      retired.push(...hosts.splice(i, 1));
    }
  };

  const horizon = cfg.durationHours * 3600 * 4; // generous drain window after the last arrival
  for (let t = 0; t <= horizon; t += cfg.tickSec) {
    for (const h of live()) {
      const done = h.running.filter(r => r.endSec <= t);
      if (done.length === 0) continue;
      for (const r of done) {
        h.freeSlots++; h.freeVcpus += r.job.vcpus; h.freeMemoryMiB += r.job.memoryMiB; h.activeJobs--;
        finished++;
      }
      h.running = h.running.filter(r => r.endSec > t);
      if (h.running.length === 0) h.idleSince = t;
    }
    while (next < jobs.length && jobs[next].arrivalSec <= t) queue.push(jobs[next++]);

    retire(t, h => h.readyAt <= t && h.running.length === 0 && h.idleSince !== null && t - h.idleSince >= cfg.idleSec);
    if (next >= jobs.length && queue.length === 0 && live().every(h => h.running.length === 0)) {
      retire(t, () => true);
      break;
    }

    // Dispatch
    const readyHosts = ready(t);
    let order = queue;
    if (strategy === 'vector-ffd') {
      const byId = new Map(queue.map(j => [j.id, j]));
      const asJobs = queue.map(j => ({ id: String(j.id), queuedAt: new Date(j.arrivalSec * 1000), tier: ExecutionTier.Standard, labels: [] as string[] }) as unknown as Job);
      order = orderForPacking(asJobs, t * 1000, cfg.agingSec * 1000, () => 0, j => byId.get(Number(j.id))!)
        .map(j => byId.get(Number(j.id))!);
    }
    const leftover: SJob[] = [];
    for (const job of order) {
      const host = strategy === 'legacy'
        ? legacyPick(readyHosts, job, cfg.policy)
        : pickHost(
          cfg.policy.maxActiveJobsPerWorker ? readyHosts.filter(h => h.activeJobs < cfg.policy.maxActiveJobsPerWorker!) : readyHosts,
          job, [], cfg.policy.maxPackUtilization);
      if (!host) { leftover.push(job); continue; }
      consume(host, job);
      host.idleSince = null;
      host.running.push({ job, endSec: t + job.runSec });
      waits.push(t - job.arrivalSec);
    }
    queue.length = 0;
    queue.push(...leftover.sort((a, b) => a.arrivalSec - b.arrivalSec));

    // Scale up
    if (queue.length > 0 && t % cfg.scaleEverySec < cfg.tickSec) {
      const booting = live().filter(h => h.readyAt > t).length;
      let toLaunch = 0;
      if (strategy === 'legacy') {
        const pending = queue.reduce((s, j) => s + j.vcpus, 0);
        const free = readyHosts
          .filter(h => !cfg.policy.maxActiveJobsPerWorker || h.activeJobs < cfg.policy.maxActiveJobsPerWorker)
          .reduce((s, h) => s + h.freeVcpus, 0);
        if (pending > free) toLaunch = Math.min(Math.ceil((pending - free) / cfg.host.vcpus), cfg.maxBootingHosts - booting);
      } else {
        const sim = live().map(h => ({ ...h }));
        const spill = [...queue].sort((a, b) => b.vcpus - a.vcpus)
          .filter(j => !placeOnSimHosts(sim, { ...j, capLabels: [] }, cfg.policy));
        const fresh: SimHost[] = [];
        for (const j of spill) {
          if (placeOnSimHosts(fresh, { ...j, capLabels: [] }, cfg.policy)) continue;
          if (toLaunch >= cfg.maxBootingHosts - booting) break;
          const h = newHost(t);
          fresh.push(h); toLaunch++;
          placeOnSimHosts([h], { ...j, capLabels: [] }, cfg.policy);
        }
      }
      for (let i = 0; i < toLaunch; i++) hosts.push(newHost(t));
    }

    // Metrics
    const liveNow = live();
    peakHosts = Math.max(peakHosts, liveNow.length);
    for (const h of liveNow) {
      if (h.readyAt > t) continue;
      readyCpuSec += h.totalVcpus * cfg.tickSec;
      readyMemSec += h.totalMemoryMiB * cfg.tickSec;
      usedCpuSec += (h.totalVcpus - h.freeVcpus) * cfg.tickSec;
      usedMemSec += (h.totalMemoryMiB - h.freeMemoryMiB) * cfg.tickSec;
    }
  }

  const all = [...retired, ...hosts];
  const endT = Math.max(0, ...all.map(h => h.endedSec ?? horizon));
  const hostSec = all.reduce((s, h) => s + ((h.endedSec ?? endT) - h.bornSec), 0);
  const sorted = [...waits].sort((a, b) => a - b);
  const pct = (p: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : 0;
  return {
    strategy,
    jobs: jobs.length,
    unplaceable: generated.length - jobs.length,
    peakHosts,
    hostHours: hostSec / 3600,
    costUsd: (hostSec / 3600) * cfg.host.usdPerHour,
    cpuUtilPct: readyCpuSec ? (usedCpuSec / readyCpuSec) * 100 : 0,
    memUtilPct: readyMemSec ? (usedMemSec / readyMemSec) * 100 : 0,
    waitP50Sec: pct(0.5),
    waitP95Sec: pct(0.95),
    waitMaxSec: sorted[sorted.length - 1] ?? 0,
    unfinished: jobs.length - finished,
  };
}
