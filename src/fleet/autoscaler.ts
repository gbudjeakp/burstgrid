import {
  EC2Client,
  RunInstancesCommand,
  TerminateInstancesCommand,
  type _InstanceType,
  type InstanceMarketOptionsRequest,
} from '@aws-sdk/client-ec2';
import type { FleetView, WorkerPool } from '../scheduler/worker-pool.js';
import type { ClusterCoordinator } from '../scheduler/cluster.js';
import { normalizeLabel } from '../scheduler/labels.js';
import type { JobQueue } from '../scheduler/queue.js';
import { VM_SIZES, vmSizeFromLabels, type Job } from '../types/index.js';
import { logEvent, recordWorkerLaunchFailure } from '../telemetry/index.js';
import {
  dominantSize, hasAll, placeOnSimHosts,
  type PlaceableDemand, type SimHost,
} from '../scheduler/packing.js';

/** Launch errors meaning "this type/AZ has no capacity right now" — worth skipping for a while, not retrying. */
const CAPACITY_ERROR = /InsufficientInstanceCapacity|SpotMaxPriceTooLow|MaxSpotInstanceCountExceeded|VcpuLimitExceeded|InstanceLimitExceeded|Unsupported/i;
const CAPACITY_COOLDOWN_MS = 5 * 60 * 1_000;
/** Account-level limits (as opposed to a type/AZ being out of stock): the fleet cannot grow until quota rises. */
const QUOTA_ERROR = /VcpuLimitExceeded|MaxSpotInstanceCountExceeded|InstanceLimitExceeded/i;
const QUOTA_RETRY_MS = 30 * 60 * 1_000;
/** Arrival-rate window and the host boot time that headroom must cover. */
const ARRIVAL_WINDOW_MS = 5 * 60 * 1_000;
const BOOT_LEAD_SEC = 90;
/** Queued jobs one scale-up pass plans for. Bounds how fast a runaway workflow can spend money. */
export const DEFAULT_MAX_SCALE_UP_JOBS = 500;
/** Instances per RunInstances call. */
const LAUNCH_BATCH = 50;
/** Wait this long after a job finds no room, so a burst is planned together and slots about to free up can take it. */
const STARVED_DELAY_MS = 1_000;

export interface TierFleet {
  /** Human-readable name for logging (e.g. 'standard', 'large', 'xlarge'). */
  name: string;
  /**
   * Worker capability tag this fleet serves (e.g. 'burstgrid:size=large').
   * Leave empty for the default fleet, which handles jobs without a size label.
   */
  sizeTag: string;
  launchTemplateId: string;
  subnetIds: string[];
  /**
   * Ceiling on total workers in this fleet (running + still launching). Unset = automatic: scale-up
   * is bounded by demand (queued jobs, itself capped by maxQueueDepth) and by your account's quota,
   * which is learned from VcpuLimitExceeded / MaxSpotInstanceCountExceeded errors and retried every
   * 30 minutes so a quota increase is picked up without a restart.
   */
  maxWorkers?: number;
  /** Expected concurrent jobs per worker — used to calculate how many new workers to launch. */
  slotsPerWorker: number;
  scaleUpThreshold: number;
  /**
   * Minimum idle workers to keep alive globally (warm standby).
   * Defaults to 0 — fully terminates idle workers once jobs complete.
   */
  minIdleWorkers?: number;
  /**
   * Upper bound on demand-driven warm headroom (free slots), off by default. Headroom is not
   * static: each cycle the autoscaler measures this fleet's recent job arrival rate and keeps
   * whole spare hosts to absorb the jobs expected during one host boot (~90 s), up to this cap.
   * A host bills the same idle or busy, so a spare is kept only when expected arrivals would fill it.
   * Idle fleets get no headroom and cost nothing; a burst starts on warm hosts instead of
   * waiting for an EC2 boot. Booting hosts count, queued jobs are subtracted, and idle hosts
   * needed for the current headroom are exempt from scale-down.
   */
  warmFreeSlots?: number;
  /**
   * Pre-baked GPU AMI ID to use instead of the Launch Template's default AMI.
   * Set this for gpu-ai fleets so workers boot with CUDA + ML frameworks pre-cached.
   */
  gpuAmiId?: string;
  /** EC2 instance type override for this fleet (e.g. 'g4dn.xlarge', 'p3.2xlarge'). */
  instanceType?: string;
  /**
   * Ordered instance types to try for this fleet (e.g. ['c6g.metal', 'c7g.metal', 'm6g.metal']).
   * A type that reports no capacity is skipped for a few minutes, spreading spot risk across pools.
   * All types should have the same vCPU/memory shape (see instanceVcpus/instanceMemoryMiB). Overrides instanceType.
   */
  instanceTypes?: string[];
  /**
   * Capability labels this fleet's workers advertise (e.g. ['linux', 'x86_64', 'docker']).
   * Scale-up only launches this fleet for jobs whose labels it can serve, so an x86 job never
   * triggers an ARM host. Unset = fleet may serve any job (legacy behaviour).
   */
  capabilities?: string[];
  /**
   * CPU architecture of this fleet's hosts. Jobs labelled with the other architecture will not
   * trigger a launch here. Ignored for matching when `capabilities` is set (list the arch there).
   */
  arch?: 'arm64' | 'x86_64';
  /** 'spot' uses EC2 spot market; 'on-demand' (default) launches regular instances. */
  capacityType?: 'spot' | 'on-demand';
  /** Seconds a fully-idle worker must stay quiet before being terminated. Default: 300 (5 min). */
  scaleDownAfterIdleSec?: number;
  /**
   * Force-terminate a worker once it is fully idle if it has been running longer than this,
   * even if it hasn't hit the idle timeout yet. Recycles stale rootfs/vmlinux/AMI builds
   * the way Karpenter's NodePool `expireAfter` forces periodic node replacement. Unset = never.
   */
  maxWorkerAgeSec?: number;
  /**
   * Max fraction (0-1) of the current fleet that may be torn down in a single evaluation cycle.
   * Default: 0.5. Mirrors Karpenter's NodePool disruption budgets — caps how much capacity can
   * disappear at once if many workers go idle simultaneously (e.g. after a load-test burst ends).
   */
  maxScaleDownFraction?: number;
  /**
   * Absolute floor on workers terminated per cycle regardless of maxScaleDownFraction, so small
   * fleets can still shrink normally. Default: 5.
   */
  minScaleDownPerCycle?: number;
  /**
   * Total vCPUs on the EC2 instance launched from this fleet (e.g. 8 for m6g.2xlarge).
   * Used by the autoscaler to calculate how many workers to launch to cover vCPU demand.
   * Defaults to slotsPerWorker × vCPUs for the fleet's sizeTag job size.
   */
  instanceVcpus?: number;
  /**
   * Total memory in MiB on the EC2 instance launched from this fleet. Used with instanceVcpus to
   * decide how many hosts pending jobs need. Defaults to instanceVcpus × 2048 (c6g.metal ratio).
   */
  instanceMemoryMiB?: number;
}

export class Autoscaler {
  private readonly ec2: EC2Client;
  private subnetCursors = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;
  // launches that haven't registered yet, keyed by fleet name
  private readonly pendingLaunches = new Map<string, Array<{ at: number; instanceId?: string }>>();
  private readonly LAUNCH_TTL_MS = 3 * 60 * 1_000;
  // Fleet ceiling inferred from quota errors when maxWorkers is unset
  private readonly learnedCeiling = new Map<string, { limit: number; until: number }>();
  private quotaHit = false;
  // 'type|subnet|market' → expiry timestamp for pools that recently reported no capacity
  private readonly capacityCooldown = new Map<string, number>();
  private readonly warnedUnservable = new Set<string>();
  private running: Promise<void> | null = null;
  private runAgain = false;
  private scaleDownDue = false;
  private starvedTimer: NodeJS.Timeout | null = null;
  private cluster?: ClusterCoordinator;
  /** The workers to plan against: this scheduler's own, or every replica's in a cluster. */
  private view: FleetView;

  constructor(
    private readonly pool: WorkerPool,
    private readonly queue: JobQueue,
    private readonly fleets: TierFleet[],
    private readonly evaluationIntervalMs = 30_000,
    private readonly maxScaleUpJobs = DEFAULT_MAX_SCALE_UP_JOBS,
  ) {
    this.view = pool;
    for (const f of fleets) pool.reserveLabels(f.capabilities ?? []);
    this.ec2 = new EC2Client({});
  }

  start(): void {
    this.timer = setInterval(() => void this.evaluate(), this.evaluationIntervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.starvedTimer) clearTimeout(this.starvedTimer);
    this.starvedTimer = null;
  }

  /**
   * With several scheduler replicas, only the leader scales up, and it plans for all of them. Each replica
   * scales down its own workers, since only it knows for certain that they are idle.
   */
  attachCluster(cluster: ClusterCoordinator): void {
    this.cluster = cluster;
  }

  /** Scales up shortly, without waiting for the timer. Call when a job finds no host with room. */
  requestCapacity(): void {
    this.starvedTimer ??= setTimeout(() => {
      this.starvedTimer = null;
      void this.run();
    }, STARVED_DELAY_MS).unref();
  }

  private evaluate(): Promise<void> {
    this.scaleDownDue = true;
    return this.run();
  }

  /**
   * Runs one pass. Passes never overlap: launching many hosts can outlast the timer, and a second pass
   * would not see the first one's launches and order the same hosts again.
   */
  private run(): Promise<void> {
    if (this.running) {
      this.runAgain = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.runAgain = false;
        await this.evaluateOnce();
      } while (this.runAgain);
    })()
      .catch(err => logEvent('autoscaler', 'error', 'evaluation failed', err))
      .finally(() => { this.running = null; });
    return this.running;
  }

  private async evaluateOnce(): Promise<void> {
    // Only on the timer: the per-pass limit on terminations assumes passes are that far apart.
    const scaleDown = this.scaleDownDue;
    this.scaleDownDue = false;
    if (!this.cluster) {
      if (scaleDown) await this.scaleDownGlobal();
      await this.scaleUpGlobal();
      return;
    }
    const fleet = await this.cluster.fleet();
    this.view = fleet;
    if (scaleDown) await this.scaleDownGlobal(fleet.idleWorkerIds());
    if (!this.cluster.isLeader) return;
    await this.loadLaunches(this.cluster);
    await this.scaleUpGlobal();
  }

  /** Booting hosts are shared through Redis, so a new leader doesn't launch them a second time. */
  private async loadLaunches(cluster: ClusterCoordinator): Promise<void> {
    const saved = JSON.parse(await cluster.redis.loadLaunches() ?? '{}') as Record<string, Array<{ at: number; instanceId?: string }>>;
    this.pendingLaunches.clear();
    for (const [fleet, launches] of Object.entries(saved)) this.pendingLaunches.set(fleet, launches);
  }

  /** Run a scale-up/down pass immediately instead of waiting for the next timer tick —
   *  used when an external signal (e.g. a spot rebalance recommendation) indicates capacity
   *  may be lost soon, so a replacement can be requested before the deficit actually hits. */
  async triggerEvaluation(): Promise<void> {
    await this.evaluate();
  }

  /**
   * Terminate workers that have been fully idle longer than the shortest
   * scaleDownAfterIdleSec across all fleets, plus any idle worker past its maxWorkerAgeSec
   * (Karpenter-style expiration). Ordered by most-idle-capacity-first (consolidation), and
   * capped per cycle by a disruption budget so a mass-idle event can't wipe out the fleet at once.
   */
  private async scaleDownGlobal(clusterIdle?: string[]): Promise<void> {
    const idleMs = Math.min(...this.fleets.map(f => (f.scaleDownAfterIdleSec ?? 300))) * 1_000;
    const minIdle = Math.max(0, ...this.fleets.map(f =>
      Math.max(f.minIdleWorkers ?? 0, Math.ceil(this.targetHeadroom(f) / f.slotsPerWorker))));
    const maxAgeSec = Math.min(...this.fleets.map(f => f.maxWorkerAgeSec ?? Infinity));

    const timedOut = this.pool.idleWorkers('', idleMs);
    // Any currently-idle worker (idleMs=0) past its max age — expired but not yet naturally idle-timed-out.
    const everIdle = Number.isFinite(maxAgeSec) ? this.pool.idleWorkers('', 0) : [];
    const expired = everIdle.filter(w => {
      const meta = this.pool.workerMeta(w.workerId);
      return meta !== null && (Date.now() - meta.registeredAt) >= maxAgeSec * 1_000;
    });

    const candidates = new Map(timedOut.map(w => [w.workerId, w]));
    for (const w of expired) candidates.set(w.workerId, w);
    if (candidates.size === 0) return;

    // Consolidation ordering — free the emptiest workers first, matching Karpenter's preference
    // for terminating nodes running fewer pods before ones running more.
    const ranked = [...candidates.values()].sort((a, b) => {
      const ma = this.pool.workerMeta(a.workerId);
      const mb = this.pool.workerMeta(b.workerId);
      const ra = ma ? ma.freeSlots / Math.max(ma.totalSlots, 1) : 0;
      const rb = mb ? mb.freeSlots / Math.max(mb.totalSlots, 1) : 0;
      return rb - ra;
    });

    // In a cluster every replica keeps the same minIdle workers, whichever of them it owns.
    const keep = clusterIdle && new Set(clusterIdle.slice(0, minIdle));
    let toTerminate = keep
      ? ranked.filter(w => !keep.has(w.workerId))
      : ranked.slice(0, Math.max(0, ranked.length - minIdle));
    if (toTerminate.length === 0) return;

    // Disruption budget — cap how much of the fleet can be torn down in one cycle.
    const fleetSize = Math.max(this.pool.connectedCount, 1);
    const fraction = Math.min(...this.fleets.map(f => f.maxScaleDownFraction ?? 0.5));
    const floor = Math.max(...this.fleets.map(f => f.minScaleDownPerCycle ?? 5));
    const budget = Math.max(floor, Math.ceil(fleetSize * fraction));
    if (toTerminate.length > budget) {
      logEvent('autoscaler', 'info', `disruption budget: capping scale-down to ${budget}/${toTerminate.length} candidates`);
      toTerminate = toTerminate.slice(0, budget);
    }

    const ids = toTerminate.map(w => w.ec2InstanceId);
    // Stop dispatching to these hosts first, or a job could land on one while it shuts down.
    const cordoned = toTerminate.filter(w => !this.pool.isCordoned(w.workerId));
    for (const w of cordoned) this.pool.cordon(w.workerId);
    try {
      await this.ec2.send(new TerminateInstancesCommand({ InstanceIds: ids }));
      logEvent('autoscaler', 'info', `terminated ${ids.join(', ')} (idle timeout or max age reached)`);
      // Other replicas must stop counting these hosts as free capacity.
      for (const w of toTerminate) await this.cluster?.evict(w.workerId);
    } catch (err) {
      for (const w of cordoned) this.pool.uncordon(w.workerId);
      logEvent('autoscaler', 'error', 'terminate failed', err);
    }
  }

  /**
   * Launch workers for pending jobs that the current fleet cannot place.
   *
   * Pending jobs are packed (largest first) onto simulated copies of the registered hosts and
   * of workers still booting, using the same placement rules as the router. Whatever is left
   * over is packed onto new hosts, opening the largest capable fleet first to minimise instance
   * count. Comparing summed vCPU instead would miss fragmentation (four hosts with 8 vCPU free
   * look like 32 free vCPU but cannot run a 32 vCPU job) and ignore memory and architecture.
   */
  private async scaleUpGlobal(): Promise<void> {
    const pendingJobs: Job[] = [];
    for (const job of this.queue.jobs()) {
      if (pendingJobs.length >= this.maxScaleUpJobs) break;
      pendingJobs.push(job);
    }
    const policy = this.view.packingPolicy;
    const demands: PlaceableDemand[] = pendingJobs
      .map(j => ({ ...vmSizeFromLabels(j.labels), capLabels: this.view.requiredLabels(j.labels) }))
      .sort((a, b) => dominantSize(b) - dominantSize(a));

    const hosts = this.view.placementHosts();
    for (const fleet of this.fleets) {
      for (let i = this.activePendingCount(fleet.name); i > 0; i--) hosts.push(this.emptyHost(fleet));
    }

    const unplaced = demands.filter(d => !placeOnSimHosts(hosts, d, policy));
    if (unplaced.length === 0 && !this.fleets.some(f => this.targetHeadroom(f) > 0)) return;

    // Largest-instance fleets first → fewest instances needed to cover demand
    const sorted = [...this.fleets].sort(
      (a, b) => this.instanceVcpusForFleet(b) - this.instanceVcpusForFleet(a),
    );
    const budget = new Map(sorted.map(f => [f.name, this.remainingBudget(f)]));
    const opened = new Map<string, number>();
    const newHosts: SimHost[] = [];

    for (const d of unplaced) {
      if (placeOnSimHosts(newHosts, d, policy)) continue;

      const capable = sorted.filter(f => this.fleetCanHost(f, d));
      if (capable.length === 0) {
        this.warnUnservable(d);
        continue;
      }
      const fleet = capable.find(f => (budget.get(f.name) ?? 0) > 0);
      if (!fleet) continue; // every capable fleet is at its ceiling

      const host = this.emptyHost(fleet);
      newHosts.push(host);
      budget.set(fleet.name, (budget.get(fleet.name) ?? 0) - 1);
      opened.set(fleet.name, (opened.get(fleet.name) ?? 0) + 1);
      placeOnSimHosts([host], d, policy);
    }

    for (const fleet of sorted) {
      const warm = this.targetHeadroom(fleet);
      if (warm > 0) {
        const hostable = demands.filter(d => this.fleetCanHost(fleet, d)).length;
        const free = this.view.fleetFreeSlots(fleet.name)
          + (this.activePendingCount(fleet.name) + (opened.get(fleet.name) ?? 0)) * fleet.slotsPerWorker;
        const deficit = warm - Math.max(0, free - hostable);
        const extra = Math.min(Math.ceil(deficit / fleet.slotsPerWorker), Math.max(0, this.remainingBudget(fleet) - (opened.get(fleet.name) ?? 0)));
        if (deficit > 0 && extra > 0) opened.set(fleet.name, (opened.get(fleet.name) ?? 0) + extra);
      }
      const count = opened.get(fleet.name) ?? 0;
      if (count > 0) await this.launchWorkers(count, fleet);
    }
  }

  /** Free slots worth keeping warm: expected arrivals during one boot, from the recent rate, capped by warmFreeSlots. */
  private targetHeadroom(fleet: TierFleet): number {
    const cap = fleet.warmFreeSlots ?? 0;
    if (cap <= 0) return 0;
    const arrived = this.queue.recentArrivals(ARRIVAL_WINDOW_MS)
      .filter(labels => this.fleetCanHost(fleet, { ...vmSizeFromLabels(labels), capLabels: this.view.requiredLabels(labels) }))
      .length;
    const expected = arrived / (ARRIVAL_WINDOW_MS / 1_000) * BOOT_LEAD_SEC;
    // Hosts bill for every running hour whatever their load, so only keep a spare host when
    // expected arrivals would fill it; a trickle is cheaper to serve with a cold boot.
    const wholeHosts = Math.floor(expected / fleet.slotsPerWorker);
    return Math.min(cap, wholeHosts * fleet.slotsPerWorker);
  }

  private emptyHost(fleet: TierFleet): SimHost {
    const vcpus = this.instanceVcpusForFleet(fleet);
    const memoryMiB = fleet.instanceMemoryMiB ?? vcpus * 2_048;
    return {
      freeSlots: fleet.slotsPerWorker,
      freeVcpus: vcpus,
      freeMemoryMiB: memoryMiB,
      totalVcpus: vcpus,
      totalMemoryMiB: memoryMiB,
      capabilities: fleet.capabilities?.map(normalizeLabel)
        ?? ['*', '!windows', '!macos', ...(fleet.arch ? [`!${fleet.arch === 'arm64' ? 'x86_64' : 'arm64'}`] : [])],
      activeJobs: 0,
    };
  }

  /** True if one host of this fleet could ever run the job, regardless of current fleet headroom. */
  private fleetCanHost(fleet: TierFleet, d: PlaceableDemand): boolean {
    const host = this.emptyHost(fleet);
    return d.vcpus <= host.totalVcpus && d.memoryMiB <= host.totalMemoryMiB && hasAll(host.capabilities, d.capLabels);
  }

  private warnUnservable(d: PlaceableDemand): void {
    const key = `${d.vcpus}/${d.memoryMiB}/${[...d.capLabels].sort().join(',')}`;
    if (this.warnedUnservable.has(key)) return;
    this.warnedUnservable.add(key);
    logEvent('autoscaler', 'warn', `no fleet can host a job of ${d.vcpus} vCPU / ${d.memoryMiB} MiB with labels [${d.capLabels.join(', ')}] \u2014 add a fleet with a larger or matching instance type`);
  }

  /** vCPUs provided by one instance of this fleet. */
  private instanceVcpusForFleet(fleet: TierFleet): number {
    if (fleet.instanceVcpus) return fleet.instanceVcpus;
    const sizeKey = fleet.sizeTag.replace(/^burstgrid:size=/i, '');
    return fleet.slotsPerWorker * (VM_SIZES[sizeKey]?.vcpus ?? 2);
  }

  private activePendingCount(fleetName: string): number {
    const now = Date.now();
    const active = (this.pendingLaunches.get(fleetName) ?? []).filter(l =>
      now - l.at < this.LAUNCH_TTL_MS && !(l.instanceId && this.view.findWorkerByEc2InstanceId(l.instanceId)));
    this.pendingLaunches.set(fleetName, active);
    return active.length;
  }

  /** How many more workers this fleet may add: ceiling minus registered and still-launching ones. */
  private remainingBudget(fleet: TierFleet): number {
    const learned = this.learnedCeiling.get(fleet.name);
    if (learned && learned.until <= Date.now()) this.learnedCeiling.delete(fleet.name);
    const ceiling = fleet.maxWorkers ?? this.learnedCeiling.get(fleet.name)?.limit ?? Infinity;
    return Math.max(0, ceiling - this.view.fleetWorkerCount(fleet.name) - this.activePendingCount(fleet.name));
  }

  private async launchWorkers(count: number, fleet: TierFleet): Promise<void> {
    if (!fleet.launchTemplateId || fleet.subnetIds.length === 0) {
      logEvent('autoscaler', 'warn', `fleet "${fleet.name}" missing template/subnets; scale-up skipped`);
      return;
    }

    const cursor = this.subnetCursors.get(fleet.name) ?? 0;
    const perSubnet = new Map<string, number>();
    for (let i = 0; i < count; i++) {
      const subnet = fleet.subnetIds[(cursor + i) % fleet.subnetIds.length];
      perSubnet.set(subnet, (perSubnet.get(subnet) ?? 0) + 1);
    }
    for (const [subnet, n] of perSubnet) await this.launchInSubnet(fleet, subnet, n);
    this.subnetCursors.set(fleet.name, cursor + count);
    await this.cluster?.redis.saveLaunches(JSON.stringify(Object.fromEntries(this.pendingLaunches)));
  }

  /** Launches hosts in one subnet. Tries each instance type on the preferred market, then falls back to on-demand for spot fleets. */
  private async launchInSubnet(fleet: TierFleet, subnetId: string, count: number): Promise<void> {
    let left = count;
    const types: Array<string | undefined> = fleet.instanceTypes?.length ? fleet.instanceTypes : [fleet.instanceType];
    const markets: Array<'spot' | 'on-demand'> = fleet.capacityType === 'spot' ? ['spot', 'on-demand'] : [fleet.capacityType ?? 'on-demand'];
    this.quotaHit = false;

    for (const market of markets) {
      if (market === 'on-demand' && fleet.capacityType === 'spot') {
        logEvent('autoscaler', 'warn', `fleet "${fleet.name}": spot unavailable, retrying on-demand`);
      }
      for (const type of types) {
        if ((this.capacityCooldown.get(`${type}|${subnetId}|${market}`) ?? 0) > Date.now()) continue;
        // EC2 may grant part of a request; ask again for the rest until this type has no more.
        for (;;) {
          const launched = await this.tryLaunch(fleet, subnetId, market, Math.min(left, LAUNCH_BATCH), type);
          left -= launched;
          if (left <= 0) return;
          if (launched === 0) break;
        }
      }
    }
    if (this.quotaHit && fleet.maxWorkers === undefined) {
      const limit = this.view.fleetWorkerCount(fleet.name) + this.activePendingCount(fleet.name);
      this.learnedCeiling.set(fleet.name, { limit, until: Date.now() + QUOTA_RETRY_MS });
      logEvent('autoscaler', 'warn', `fleet "${fleet.name}": account quota reached at ${limit} workers; using that as the ceiling for 30 min. Request a quota increase to scale further.`);
    }
  }

  private async tryLaunch(
    fleet: TierFleet,
    subnetId: string,
    capacityType: 'spot' | 'on-demand',
    count: number,
    instanceType?: string,
  ): Promise<number> {
    try {
      const res = await this.ec2.send(new RunInstancesCommand({
        LaunchTemplate: { LaunchTemplateId: fleet.launchTemplateId, Version: '$Latest' },
        SubnetId: subnetId,
        MinCount: 1,
        MaxCount: count,
        ...(fleet.gpuAmiId ? { ImageId: fleet.gpuAmiId } : {}),
        ...(instanceType ? { InstanceType: instanceType as _InstanceType } : {}),
        ...(capacityType === 'spot'
          ? { InstanceMarketOptions: { MarketType: 'spot' } as InstanceMarketOptionsRequest }
          : {}),
      }));
      const launched = (res.Instances ?? [{}]).map(i => i.InstanceId);
      const launches = this.pendingLaunches.get(fleet.name) ?? [];
      for (const instanceId of launched) launches.push({ at: Date.now(), instanceId });
      this.pendingLaunches.set(fleet.name, launches);
      logEvent('autoscaler', 'info', `fleet "${fleet.name}": launched ${launched.map(id => id ?? 'unknown').join(', ')} (${instanceType ?? 'template type'}, subnet ${subnetId}, ${capacityType})`);
      return launched.length;
    } catch (err) {
      const text = err instanceof Error ? `${err.name} ${err.message}` : String(err);
      if (CAPACITY_ERROR.test(text)) {
        if (QUOTA_ERROR.test(text)) this.quotaHit = true;
        this.capacityCooldown.set(`${instanceType}|${subnetId}|${capacityType}`, Date.now() + CAPACITY_COOLDOWN_MS);
      }
      recordWorkerLaunchFailure(/throttl|requestlimitexceeded/i.test(text) ? 'throttled' : 'error', fleet.name);
      logEvent('autoscaler', 'error', `fleet "${fleet.name}": launch failed (${capacityType})`, err);
      return 0;
    }
  }
}
