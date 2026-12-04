#!/usr/bin/env node
/**
 * Offline bin-packing benchmark: replays a job-size mix against placement strategies and
 * prints host-hours, cost, utilization and queue wait for each.
 *
 * Usage:
 *   pnpm bench:pack [options]
 *
 * Options:
 *   --histogram   JSON file: [{ "size": "4xlarge", "family": "memory", "weight": 3, "meanMinutes": 25 },
 *                             { "vcpus": 8, "memoryMiB": 65536, "weight": 1 }]  (default: built-in mix)
 *   --arrivals    Mean job arrivals per minute          (default: 20)
 *   --hours       Simulated hours of arrivals           (default: 4)
 *   --host-vcpus  vCPUs per host                        (default: 64)
 *   --host-mem    Memory MiB per host                   (default: 129024, c6g.metal less 2 GiB reserve)
 *   --host-slots  Max concurrent VMs per host           (default: 32)
 *   --host-usd    Host price per hour, for the cost column (default: 2.18)
 *   --max-jobs    maxActiveJobsPerWorker                (default: unset)
 *   --max-pack    maxPackUtilization                    (default: 0.8)
 *   --boot-sec    Host boot time                        (default: 90)
 *   --idle-sec    Idle time before a host is terminated (default: 300)
 *   --max-booting Cap on hosts booting at once          (default: 50)
 *   --seed        PRNG seed                             (default: 1)
 */
import fs from 'node:fs';
import { runSimulation, type HistogramEntry, type SimConfig, type StrategyName } from '../src/scheduler/pack-sim.js';

const args = new Map<string, string>();
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 2) args.set(argv[i].replace(/^--/, ''), argv[i + 1]);
const num = (k: string, d: number) => (args.has(k) ? Number(args.get(k)) : d);

const DEFAULT_MIX: HistogramEntry[] = [
  { size: 'small', weight: 30, meanMinutes: 5 },
  { size: 'medium', weight: 30, meanMinutes: 8 },
  { size: 'large', weight: 20, meanMinutes: 12 },
  { size: 'xlarge', weight: 10, meanMinutes: 15 },
  { size: '2xlarge', weight: 6, meanMinutes: 20 },
  { size: '4xlarge', weight: 3, meanMinutes: 25 },
  { size: '4xlarge', family: 'memory', weight: 1, meanMinutes: 30 },
];

const histogram: HistogramEntry[] = args.has('histogram')
  ? JSON.parse(fs.readFileSync(args.get('histogram')!, 'utf-8'))
  : DEFAULT_MIX;

const cfg: SimConfig = {
  histogram,
  host: { vcpus: num('host-vcpus', 64), memoryMiB: num('host-mem', 129_024), slots: num('host-slots', 32), usdPerHour: num('host-usd', 2.18) },
  arrivalsPerMinute: num('arrivals', 20),
  durationHours: num('hours', 4),
  seed: num('seed', 1),
  tickSec: 5,
  scaleEverySec: 30,
  bootSec: num('boot-sec', 90),
  idleSec: num('idle-sec', 300),
  maxBootingHosts: num('max-booting', 50),
  policy: {
    maxPackUtilization: num('max-pack', 0.8),
    maxActiveJobsPerWorker: args.has('max-jobs') ? num('max-jobs', 0) : undefined,
  },
  agingSec: 60,
};

const strategies: StrategyName[] = ['legacy', 'vector-fifo', 'vector-ffd'];
const rows = strategies.map(s => {
  const r = runSimulation(cfg, s);
  return {
    strategy: r.strategy,
    jobs: r.jobs,
    unplaceable: r.unplaceable,
    peakHosts: r.peakHosts,
    hostHours: +r.hostHours.toFixed(1),
    costUsd: +r.costUsd.toFixed(0),
    cpuUtil: `${r.cpuUtilPct.toFixed(1)}%`,
    memUtil: `${r.memUtilPct.toFixed(1)}%`,
    waitP50: `${r.waitP50Sec.toFixed(0)}s`,
    waitP95: `${r.waitP95Sec.toFixed(0)}s`,
    waitMax: `${r.waitMaxSec.toFixed(0)}s`,
    unfinished: r.unfinished,
  };
});
console.table(rows);
