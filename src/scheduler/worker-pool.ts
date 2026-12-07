import type { ServerResponse } from 'node:http';
import type { WorkerRegistration, WorkerHeartbeat, JobAssignment, Job } from '../types/index.js';
import type { RedisWorkerRegistryBackend } from '../backends/redis.js';
import { logEvent } from '../telemetry/index.js';
import { hasAll, isSchedulerLabel, pickHost, type Demand, type PackingPolicy, type SimHost } from './packing.js';

const STALE_TIMEOUT_MS = 120_000; // 4× heartbeat jitter budget — event loop saturation under heavy load delays timers

interface WorkerState extends WorkerRegistration {
  freeSlots: number;
  freeVcpus: number;
  freeMemoryMiB: number;
  /** First registration timestamp; survives re-registration. Used to force-expire long-lived hosts. */
  registeredAt: number;
  lastSeen: number;
  stream: ServerResponse | null;
  /** Timestamp when the worker last became fully idle (freeSlots === totalSlots); null while busy. */
  idleSince: number | null;
  /** True once AWS signals this instance may be reclaimed soon (rebalance recommendation) —
   *  stops new job placement here without touching jobs already running. */
  cordoned: boolean;
}

export interface WorkerPlacementPolicy {
  /** Target max vCPU utilization per worker before the scheduler prefers another host. Default: 0.8. */
  maxPackUtilization?: number;
  /** Hard cap on active jobs per worker, even if slots/vCPU remain. Unset = no cap beyond slots/resources. */
  maxActiveJobsPerWorker?: number;
  /** A job needing at least this share of a host's vCPU or memory can hold a reservation. Default: 0.25. */
  largeJobShare?: number;
  /** Max fraction of connected workers that may be reserved at once. Default: 0.25. */
  maxReservedFraction?: number;
  /** Reservation lifetime in ms. Default: 600_000. */
  reservationTtlMs?: number;
}

interface Reservation {
  jobId: string;
  expiresAt: number;
}

export class WorkerPool {
  private readonly workers = new Map<string, WorkerState>();
  private readonly inflightJobs = new Map<string, Map<string, Job>>();
  /** Active job count per 'owner/repo' — used for per-repo concurrency limits. */
  private readonly repoInflight = new Map<string, number>();
  /** Hosts held back from new placements so a starving large job can eventually fit on them. */
  private readonly reservations = new Map<string, Reservation>();
  private readonly reapTimer: NodeJS.Timeout;
  private redisWorkers?: RedisWorkerRegistryBackend;

  /** Attach a Redis backend to persist worker metadata (survives scheduler restarts). */
  attachRedis(backend: RedisWorkerRegistryBackend): void {
    this.redisWorkers = backend;
  }

  constructor(
    private readonly onJobsLost?: (jobs: Job[]) => void,
    private readonly placement: WorkerPlacementPolicy = {},
  ) {
    this.reapTimer = setInterval(() => {
      const lost = this.reapStale();
      if (lost.length > 0) this.onJobsLost?.(lost);
    }, 15_000);
    this.reapTimer.unref();
  }

  register(reg: WorkerRegistration): void {
    const existing = this.workers.get(reg.workerId);
    const state: WorkerState = {
      ...reg,
      freeSlots:     reg.totalSlots,
      freeVcpus:     reg.totalVcpus,
      freeMemoryMiB: reg.totalMemoryMiB,
      lastSeen:      Date.now(),
      stream:        existing?.stream ?? null,
      idleSince:     existing?.idleSince ?? Date.now(),
      registeredAt:  existing?.registeredAt ?? Date.now(),
      cordoned:      existing?.cordoned ?? false,
    };
    this.workers.set(reg.workerId, state);
    void this.redisWorkers?.upsert({
      workerId:       state.workerId,
      instanceId:     state.instanceId,
      region:         state.region,
      availabilityZone: state.availabilityZone,
      totalSlots:     state.totalSlots,
      totalVcpus:     state.totalVcpus,
      totalMemoryMiB: state.totalMemoryMiB,
      capabilities:   state.capabilities,
      freeSlots:      state.freeSlots,
      freeVcpus:      state.freeVcpus,
      freeMemoryMiB:  state.freeMemoryMiB,
      lastSeen:       state.lastSeen,
    }).catch(err => logEvent('pool', 'error', 'Redis worker upsert error:', err));
  }

  unregister(workerId: string): void {
    this.workers.delete(workerId);
    this.inflightJobs.delete(workerId);
    this.reservations.delete(workerId);
    void this.redisWorkers?.remove(workerId).catch(err =>
      logEvent('pool', 'error', 'Redis worker remove error:', err),
    );
  }

  /** Record that a job has been dispatched to a worker (for re-queue on worker loss). */
  trackJob(workerId: string, job: Job): void {
    if (!this.inflightJobs.has(workerId)) this.inflightJobs.set(workerId, new Map());
    this.inflightJobs.get(workerId)!.set(job.id, job);
    const key = `${job.owner}/${job.repo}`;
    this.repoInflight.set(key, (this.repoInflight.get(key) ?? 0) + 1);
  }

  /** Remove a job from inflight tracking once it reaches a terminal status. */
  releaseJob(workerId: string, jobId: string): void {
    const job = this.inflightJobs.get(workerId)?.get(jobId);
    this.inflightJobs.get(workerId)?.delete(jobId);
    if (job) {
      const key = `${job.owner}/${job.repo}`;
      const n = (this.repoInflight.get(key) ?? 1) - 1;
      if (n <= 0) this.repoInflight.delete(key);
      else this.repoInflight.set(key, n);
    }
    const w = this.workers.get(workerId);
    // Start idle timer when the last job on this worker finishes
    if (w && this.inflightJobs.get(workerId)?.size === 0 && w.idleSince === null) {
      w.idleSince = Date.now();
    }
  }

  /** Return all inflight jobs for a worker and clear the tracking entry. */
  drainWorkerJobs(workerId: string): Job[] {
    const jobs = [...(this.inflightJobs.get(workerId)?.values() ?? [])];
    for (const job of jobs) {
      const key = `${job.owner}/${job.repo}`;
      const n = (this.repoInflight.get(key) ?? 1) - 1;
      if (n <= 0) this.repoInflight.delete(key);
      else this.repoInflight.set(key, n);
    }
    this.inflightJobs.delete(workerId);
    return jobs;
  }

  /** Drain and unregister the worker running on this EC2 instance ID. */
  evictByEc2InstanceId(ec2InstanceId: string): { workerId: string; jobs: Job[] } | null {
    for (const [workerId, worker] of this.workers) {
      if (worker.ec2InstanceId !== ec2InstanceId && worker.instanceId !== ec2InstanceId) continue;
      const jobs = this.drainWorkerJobs(workerId);
      this.unregister(workerId);
      return { workerId, jobs };
    }
    return null;
  }

  /** Look up a worker by EC2 instance ID without touching it — used to cordon ahead of an eviction. */
  findWorkerByEc2InstanceId(ec2InstanceId: string): string | null {
    for (const [workerId, worker] of this.workers) {
      if (worker.ec2InstanceId === ec2InstanceId || worker.instanceId === ec2InstanceId) return workerId;
    }
    return null;
  }

  /**
   * Stop placing new jobs on this worker without touching jobs already running on it —
   * a soft response to an early "this capacity may be reclaimed soon" signal (e.g. an EC2
   * rebalance recommendation), as opposed to evictByEc2InstanceId's hard, immediate drain
   * for the actual 2-minute interruption warning.
   */
  cordon(workerId: string): boolean {
    const w = this.workers.get(workerId);
    if (!w) return false;
    w.cordoned = true;
    return true;
  }

  isCordoned(workerId: string): boolean {
    return this.workers.get(workerId)?.cordoned ?? false;
  }

  /** Active inflight job count for a specific repo. */
  runningJobsFor(owner: string, repo: string): number {
    return this.repoInflight.get(`${owner}/${repo}`) ?? 0;
  }

  heartbeat(hb: WorkerHeartbeat): void {
    const w = this.workers.get(hb.workerId);
    if (!w) return;
    w.freeSlots     = hb.freeSlots;
    w.freeVcpus     = hb.freeVcpus;
    w.freeMemoryMiB = hb.freeMemoryMiB;
    w.lastSeen      = Date.now();
    void this.redisWorkers?.upsert({
      workerId:       w.workerId,
      instanceId:     w.instanceId,
      region:         w.region,
      availabilityZone: w.availabilityZone,
      totalSlots:     w.totalSlots,
      totalVcpus:     w.totalVcpus,
      totalMemoryMiB: w.totalMemoryMiB,
      capabilities:   w.capabilities,
      freeSlots:      w.freeSlots,
      freeVcpus:      w.freeVcpus,
      freeMemoryMiB:  w.freeMemoryMiB,
      lastSeen:       w.lastSeen,
    }).catch(err => logEvent('pool', 'error', 'Redis heartbeat sync error:', err));
  }

  hasWorker(workerId: string): boolean {
    return this.workers.has(workerId);
  }

  setStream(workerId: string, stream: ServerResponse): void {
    const w = this.workers.get(workerId);
    if (w) w.stream = stream;
  }

  clearStream(workerId: string): void {
    const w = this.workers.get(workerId);
    if (w) w.stream = null;
  }

  /** Pushes a job assignment as an SSE data event to the worker's active stream. */
  assign(workerId: string, assignment: JobAssignment): boolean {
    const w = this.workers.get(workerId);
    if (!w || w.freeSlots <= 0 || !w.stream?.writable) return false;
    if (w.freeVcpus < assignment.vcpus || w.freeMemoryMiB < assignment.memoryMiB) return false;
    w.freeSlots--;
    w.freeVcpus -= assignment.vcpus;
    w.freeMemoryMiB -= assignment.memoryMiB;
    w.idleSince = null; // worker is no longer idle
    w.stream.write(`data: ${JSON.stringify(assignment)}\n\n`);
    return true;
  }

  /**
   * Vector best-fit placement over (vCPU, memory). Workers under the density cap
   * (maxPackUtilization, a per-host vCPU limit that bounds disk/network contention) are
   * preferred; the tightest normalized fit wins so load consolidates and idle hosts can reach
   * zero and be reaped. A worker over the cap is used only if nothing under it fits.
   * Hosts reserved for a different job are skipped; pass jobId so a job can use its own reservation.
   */
  bestWorker(requiredLabels: string[], vcpus: number, memoryMiB: number, jobId?: string): string | null {
    // Strip size and self-hosted labels — size is checked via resource availability
    const capLabels = requiredLabels.filter(l => !isSchedulerLabel(l));
    const eligible: WorkerState[] = [];
    for (const [id, w] of this.workers) {
      if (!w.stream?.writable || w.cordoned || !this.workerCanAcceptMoreJobs(id)) continue;
      const r = this.activeReservation(id);
      if (r && r.jobId !== jobId) continue;
      eligible.push(w);
    }
    return pickHost(eligible, { vcpus, memoryMiB }, capLabels, this.placement.maxPackUtilization ?? 0.8)?.workerId ?? null;
  }

  /**
   * Holds one host back from new placements so a starving large job can eventually fit on it,
   * instead of small jobs refilling every host first. Picks the capable host closest to fitting.
   * Returns the reserved worker ID, or null if the job isn't large enough or the budget is spent.
   */
  reserveFor(jobId: string, requiredLabels: string[], d: Demand): string | null {
    this.pruneReservations();
    for (const [workerId, r] of this.reservations) if (r.jobId === jobId) return workerId;

    const maxFraction = this.placement.maxReservedFraction ?? 0.25;
    if (this.reservations.size >= Math.max(1, Math.floor(this.connectedCount * maxFraction))) return null;

    const share = this.placement.largeJobShare ?? 0.25;
    const capLabels = requiredLabels.filter(l => !isSchedulerLabel(l));
    let bestId: string | null = null;
    let bestProgress = -1;
    for (const [id, w] of this.workers) {
      if (!w.stream?.writable || w.cordoned || this.reservations.has(id)) continue;
      if (w.totalVcpus < d.vcpus || w.totalMemoryMiB < d.memoryMiB || !hasAll(w.capabilities, capLabels)) continue;
      if (d.vcpus / w.totalVcpus < share && d.memoryMiB / w.totalMemoryMiB < share) continue;
      const progress = Math.min(w.freeVcpus / d.vcpus, w.freeMemoryMiB / d.memoryMiB);
      if (progress > bestProgress) { bestProgress = progress; bestId = id; }
    }
    if (!bestId) return null;
    this.reservations.set(bestId, { jobId, expiresAt: Date.now() + (this.placement.reservationTtlMs ?? 600_000) });
    logEvent('pool', 'info', `reserved ${bestId} for starving job ${jobId} (${d.vcpus} vCPU / ${d.memoryMiB} MiB)`);
    return bestId;
  }

  releaseReservation(jobId: string): void {
    for (const [workerId, r] of this.reservations) {
      if (r.jobId === jobId) this.reservations.delete(workerId);
    }
  }

  /** Schedulable hosts as plain data, for capacity simulation. Reserved and cordoned hosts are excluded. */
  placementHosts(): SimHost[] {
    this.pruneReservations();
    const hosts: SimHost[] = [];
    for (const [id, w] of this.workers) {
      if (!w.stream?.writable || w.cordoned || this.reservations.has(id)) continue;
      hosts.push({
        freeSlots: w.freeSlots,
        freeVcpus: w.freeVcpus,
        freeMemoryMiB: w.freeMemoryMiB,
        totalVcpus: w.totalVcpus,
        totalMemoryMiB: w.totalMemoryMiB,
        capabilities: w.capabilities,
        activeJobs: this.inflightJobs.get(id)?.size ?? 0,
      });
    }
    return hosts;
  }

  private activeReservation(workerId: string): Reservation | undefined {
    const r = this.reservations.get(workerId);
    if (r && r.expiresAt <= Date.now()) {
      this.reservations.delete(workerId);
      return undefined;
    }
    return r;
  }

  private pruneReservations(): void {
    for (const id of this.reservations.keys()) this.activeReservation(id);
  }

  /** Placement settings with defaults applied — lets the autoscaler simulate the same decisions the router makes. */
  get packingPolicy(): PackingPolicy {
    return {
      maxPackUtilization: this.placement.maxPackUtilization ?? 0.8,
      maxActiveJobsPerWorker: this.placement.maxActiveJobsPerWorker,
    };
  }

  /** Registered workers that report this fleet name (BURSTGRID_FLEET); the autoscaler's maxWorkers is measured against this. */
  fleetWorkerCount(fleet: string): number {
    let n = 0;
    for (const w of this.workers.values()) if (w.fleet === fleet) n++;
    return n;
  }

  /** Free job slots on connected, schedulable workers of a fleet. */
  fleetFreeSlots(fleet: string): number {
    let n = 0;
    for (const w of this.workers.values()) {
      if (w.fleet === fleet && w.stream?.writable && !w.cordoned) n += w.freeSlots;
    }
    return n;
  }

  get connectedCount(): number {
    return [...this.workers.values()].filter(w => w.stream?.writable).length;
  }

  get totalFreeVcpus(): number {
    return [...this.workers.values()]
      .filter(w => w.stream?.writable && !w.cordoned && this.workerCanAcceptMoreJobs(w.workerId))
      .reduce((s, w) => s + w.freeVcpus, 0);
  }

  get totalFreeSlots(): number {
    return [...this.workers.values()]
      .filter(w => !w.cordoned && this.workerCanAcceptMoreJobs(w.workerId))
      .reduce((s, w) => s + w.freeSlots, 0);
  }

  /** Free slots on workers that advertise the given capability tag (autoscaler fleet sizing). */
  freeSlotsWithCapability(tag: string): number {
    return [...this.workers.values()]
      .filter(w => w.stream?.writable && (!tag || w.capabilities.includes(tag)))
      .reduce((sum, w) => sum + w.freeSlots, 0);
  }

  workersWithCapability(tag: string): number {
    return [...this.workers.values()]
      .filter(w => w.stream?.writable && (!tag || w.capabilities.includes(tag)))
      .length;
  }

  private workerCanAcceptMoreJobs(workerId: string): boolean {
    const max = this.placement.maxActiveJobsPerWorker;
    if (!max) return true;
    return (this.inflightJobs.get(workerId)?.size ?? 0) < max;
  }

  /**
   * Returns workers that have been fully idle for at least idleMs and have an ec2InstanceId,
   * sorted oldest-idle-first. Used by the autoscaler for scale-down decisions.
   */
  idleWorkers(tag: string, idleMs: number): Array<{ workerId: string; ec2InstanceId: string }> {
    const cutoff = Date.now() - idleMs;
    return [...this.workers.values()]
      .filter(w =>
        w.stream?.writable &&
        w.ec2InstanceId &&
        (!tag || w.capabilities.includes(tag)) &&
        w.idleSince !== null &&
        w.idleSince <= cutoff,
      )
      .sort((a, b) => a.idleSince! - b.idleSince!)
      .map(w => ({ workerId: w.workerId, ec2InstanceId: w.ec2InstanceId! }));
  }

  /** Registration age + slot occupancy for a worker; used by the autoscaler for consolidation ordering and expiration checks. */
  workerMeta(workerId: string): { registeredAt: number; freeSlots: number; totalSlots: number } | null {
    const w = this.workers.get(workerId);
    if (!w) return null;
    return { registeredAt: w.registeredAt, freeSlots: w.freeSlots, totalSlots: w.totalSlots };
  }

  /**
   * Returns true if any registered worker has enough TOTAL (not free) resources
   * to run a job of this size. Used to detect misconfigured oversized jobs.
   */
  canAnyWorkerEverHandle(vcpus: number, memoryMiB: number, labels: string[]): boolean {
    const capLabels = labels.filter(l => !isSchedulerLabel(l));
    for (const w of this.workers.values()) {
      if (w.totalVcpus >= vcpus && w.totalMemoryMiB >= memoryMiB && hasAll(w.capabilities, capLabels)) {
        return true;
      }
    }
    return false;
  }

  /** Reap stale workers and return any inflight jobs that were on them for re-queuing. */
  reapStale(): Job[] {
    const cutoff = Date.now() - STALE_TIMEOUT_MS;
    const lostJobs: Job[] = [];
    for (const [id, w] of this.workers) {
      if (w.lastSeen < cutoff) {
        this.workers.delete(id);
        this.reservations.delete(id);
        lostJobs.push(...this.drainWorkerJobs(id));
        logEvent('pool', 'warn', `reaped stale worker ${id}`);
      }
    }
    return lostJobs;
  }
}
