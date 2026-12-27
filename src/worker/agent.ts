import type { JobAssignment, JobStatus, JobUsage, WorkerHeartbeat, WorkerRegistration, JobUpdate, RootfsImage } from '../types/index.js';
import { JobStatus as Status } from '../types/index.js';
import { Slot, type SlotMode } from './slot.js';
import { CacheServer } from './cache-server.js';
import { debugKeys, debugTarget } from './debug.js';
import { CredentialsServer, CREDENTIALS_HOST, CREDENTIALS_PATH } from './credentials-server.js';
import { SnapshotPool } from './snapshot-pool.js';
import { recordJobDuration, logEvent } from '../telemetry/index.js';
import { imdsGet } from './detect.js';

const STATUS_ATTEMPTS = 4;
const STATUS_RETRY_MS = 500;

export interface AgentConfig {
  schedulerUrl: string;
  workerId: string;
  /** Autoscaler fleet name (BURSTGRID_FLEET), reported so the scheduler can enforce maxWorkers per fleet. */
  fleet?: string;
  maxSlots: number;
  totalVcpus: number;
  totalMemoryMiB: number;
  /** Worker capability labels advertised to the scheduler (e.g. ['linux','x86_64','docker','gpu']). */
  capabilities: string[];
  vmImagePath: string;
  kernelPath: string;
  /** Execution mode: 'firecracker' (default), 'process' (bare-metal/GPU), or 'simulate' (local dev). */
  mode?: SlotMode;
  /** Directory of pre-baked rootfs images for burstgrid:image=<name> label resolution. */
  imageDir?: string;
  /** Explicit image catalog; entries take priority over imageDir convention. */
  imageCatalog?: RootfsImage[];
  /** Runner script path for 'process' mode. */
  runnerPath?: string;
  /** Docker pull-through registry mirror URL forwarded to each VM. */
  registryMirror?: string;
  /** DNS resolvers for guest VMs. */
  dnsServers?: string[];
  guestEnv?: Record<string, string>;
  /** Delivery path for runner/cache secrets. Default: 'mmds'. */
  secretDelivery?: 'mmds' | 'cmdline';
  /** Shared secret for authenticating to the scheduler. Set BURSTGRID_WORKER_TOKEN on both sides. */
  workerToken?: string;
  /** S3-backed Actions cache. When set, a CacheServer starts and ACTIONS_CACHE_URL is injected into VMs. */
  s3Cache?: { bucketName: string; region?: string; keyPrefix?: string; localDir?: string; localMaxGiB?: number };
  /** Opt-in AWS credentials broker for guests (firecracker mode). See CredentialsServer. */
  guestAws?: { roleArn: string; region?: string; durationSeconds?: number };
  cacheResultsUrl?: string;
  /** Pre-warmed snapshot pool config. When set, the agent initialises a SnapshotPool on startup. */
  snapshotPoolCfg?: { size?: number; snapshotDir?: string };
  /** Run Firecracker through jailer (chroot + dropped-privilege uid/gid). Default: false, opt in once jailer is set up on the host. */
  useJailer?: boolean;
  /** SSH public key injected for debug access into every VM this worker boots; requires sshd in the rootfs image. */
  sshPublicKey?: string;
  /** Let sshPublicKey into every VM, not only burstgrid:debug jobs. */
  sshAllJobs?: boolean;
  /** Shut a VM down if GitHub gives its runner no job for this long, e.g. the job was cancelled. 0 = never. */
  runnerIdleTimeoutMs?: number;
}

export class WorkerAgent {
  private usedSlots = 0;
  private usedVcpus = 0;
  private usedMemoryMiB = 0;
  private registered = false;
  private streamConnected = false;
  private cacheServer: CacheServer | null = null;
  private ec2InstanceId: string | undefined;
  private credentialsServer: CredentialsServer | null = null;
  private snapshotPool: SnapshotPool | null = null;
  // Each index maps to an isolated runner directory; pop on acquire, push on release.
  private freeSlotIndices: number[];
  private readonly runningJobs = new Set<string>();

  isReady(): boolean { return this.registered && this.streamConnected; }

  constructor(private readonly cfg: AgentConfig) {
    this.freeSlotIndices = Array.from({ length: cfg.maxSlots }, (_, i) => i);
  }

  async run(signal: AbortSignal): Promise<void> {
    if (this.cfg.s3Cache) {
      const { localDir, localMaxGiB, ...s3 } = this.cfg.s3Cache;
      const localOn = localMaxGiB !== 0 && (localDir !== undefined || (this.cfg.mode ?? 'firecracker') === 'firecracker');
      this.cacheServer = new CacheServer({
        ...s3,
        localDir: localOn ? localDir ?? '/var/lib/burstgrid/actions-cache' : undefined,
        localMaxBytes: (localMaxGiB ?? 50) * 1_073_741_824,
        workerToken: this.cfg.workerToken ?? '',
        host: (this.cfg.mode ?? 'firecracker') === 'firecracker' ? '0.0.0.0' : undefined,
      });
      await this.cacheServer.start();
      signal.addEventListener('abort', () => this.cacheServer?.stop(), { once: true });
    }

    if (this.cfg.guestAws && (this.cfg.mode ?? 'firecracker') === 'firecracker') {
      this.credentialsServer = new CredentialsServer({ ...this.cfg.guestAws, workerToken: this.cfg.workerToken ?? '' });
      await this.credentialsServer.start();
      signal.addEventListener('abort', () => this.credentialsServer?.stop(), { once: true });
    }

    if (this.cfg.snapshotPoolCfg && (this.cfg.mode ?? 'firecracker') === 'firecracker') {
      this.snapshotPool = new SnapshotPool({
        poolSize: this.cfg.snapshotPoolCfg.size,
        snapshotDir: this.cfg.snapshotPoolCfg.snapshotDir,
        vmBase: {
          vmId: 'warmup',
          kernelPath: this.cfg.kernelPath,
          rootfsPath: this.cfg.vmImagePath,
          memoryMiB: 2_048,
          vcpus: 2,
          registryMirror: this.cfg.registryMirror,
          dnsServers: this.cfg.dnsServers,
          guestEnv: this.cfg.guestEnv,
          secretDelivery: this.cfg.secretDelivery,
          cacheServerUrl: this.cacheServer ? `http://127.0.0.1:${this.cacheServer.port}/` : undefined,
          workerToken: this.cfg.workerToken,
        },
      });
      await this.snapshotPool.warmUp();
    }

    await this.register();

    const heartbeat = setInterval(() => void this.sendHeartbeat(), 10_000);
    signal.addEventListener('abort', () => clearInterval(heartbeat), { once: true });

    await this.streamLoop(signal);
  }

  private async register(): Promise<void> {
    const reg: WorkerRegistration = {
      workerId: this.cfg.workerId,
      instanceId: this.cfg.workerId,
      ec2InstanceId: this.ec2InstanceId = await imdsGet('instance-id'),
      fleet: this.cfg.fleet,
      region: process.env.AWS_REGION ?? 'us-east-1',
      availabilityZone: process.env.AWS_AZ ?? '',
      totalSlots: this.cfg.maxSlots,
      totalVcpus: this.cfg.totalVcpus,
      totalMemoryMiB: this.cfg.totalMemoryMiB,
      capabilities: this.cfg.capabilities,
      // Not on the kernel command line (too large), nor with a patched runner, whose auto-update only config.sh can disable.
      jitRunners: this.cfg.mode !== 'process' && this.cfg.secretDelivery !== 'cmdline' && !this.cfg.cacheResultsUrl,
    };
    await this.post('/v1/workers/register', reg);
    this.registered = true;
    logEvent('agent', 'info', `registered ${this.cfg.workerId} (${this.cfg.maxSlots} slots, ${this.cfg.totalVcpus} vCPU, ${this.cfg.totalMemoryMiB} MiB)`);
  }

  private async sendHeartbeat(): Promise<void> {
    const hb: WorkerHeartbeat = {
      workerId: this.cfg.workerId,
      freeSlots: this.cfg.maxSlots - this.usedSlots,
      usedSlots: this.usedSlots,
      freeVcpus: this.cfg.totalVcpus - this.usedVcpus,
      freeMemoryMiB: this.cfg.totalMemoryMiB - this.usedMemoryMiB,
      jobIds: [...this.runningJobs],
    };
    await this.post(`/v1/workers/${this.cfg.workerId}/heartbeat`, hb).catch(err =>
      logEvent('agent', 'warn', 'heartbeat failed', err),
    );
  }

  /** Connects to the scheduler SSE stream with exponential-backoff reconnect on failure. */
  private async streamLoop(signal: AbortSignal): Promise<void> {
    let delay = 1_000;
    while (!signal.aborted) {
      try {
        await this.connectStream(signal);
        delay = 1_000; // reset backoff on clean disconnect
        if (!signal.aborted) await sleep(100); // the scheduler closed it, usually to move us to another replica
      } catch (err) {
        if (signal.aborted) return;
        logEvent('agent', 'warn', `stream error, reconnecting in ${delay}ms`, err);
        await sleep(delay);
        delay = Math.min(delay * 2, 30_000);
        // Re-register in case the scheduler restarted and lost our state
        await this.register().catch(e => logEvent('agent', 'warn', 're-register failed', e));
      }
    }
  }

  private async connectStream(signal: AbortSignal): Promise<void> {
    const res = await fetch(
      `${this.cfg.schedulerUrl}/v1/workers/${this.cfg.workerId}/stream`,
      { signal, headers: { Accept: 'text/event-stream', ...this.authHeader() } },
    );
    if (!res.ok || !res.body) throw new Error(`stream connect failed: ${res.status}`);
    this.streamConnected = true;
    try {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        try {
          const assignment = JSON.parse(line.slice(6)) as JobAssignment;
          if (this.usedSlots < this.cfg.maxSlots) {
            this.usedSlots++;
            void this.runJob(assignment);
          } else {
            logEvent('agent', 'warn', 'received job at capacity — slot accounting drift detected');
          }
        } catch {
          logEvent('agent', 'warn', `unparseable SSE event ${line}`);
        }
      }
    }
    } finally {
      this.streamConnected = false;
    }
  }

  private async runJob(job: JobAssignment): Promise<void> {
    const jobStart = Date.now();
    this.runningJobs.add(job.jobId);
    this.usedVcpus += job.vcpus;
    this.usedMemoryMiB += job.memoryMiB;
    const slotIndex = this.freeSlotIndices.pop() ?? 0;
    const sshKeys = await debugKeys({ debugUser: job.debugUser, workerKey: this.cfg.sshPublicKey, allJobs: this.cfg.sshAllJobs });
    const slot = new Slot({
      jobId: job.jobId,
      vcpus: job.vcpus,
      memoryMiB: job.memoryMiB,
      mode: this.cfg.mode ?? 'firecracker',
      vmImagePath: this.cfg.vmImagePath,
      kernelPath: this.cfg.kernelPath,
      imageDir: this.cfg.imageDir,
      imageCatalog: this.cfg.imageCatalog,
      runnerPath: this.cfg.runnerPath,
      registryMirror: job.registryMirror ?? this.cfg.registryMirror,
      dnsServers: this.cfg.dnsServers,
      guestEnv: this.cfg.guestEnv,
      secretDelivery: this.cfg.secretDelivery,
      cacheServerUrl: this.cacheServer ? `http://127.0.0.1:${this.cacheServer.port}/` : undefined,
      workerToken: this.cfg.workerToken,
      guestAws: this.credentialsServer ? { uri: `http://${CREDENTIALS_HOST}${CREDENTIALS_PATH}`, region: this.cfg.guestAws?.region } : undefined,
      cacheResultsUrl: this.cfg.cacheResultsUrl,
      snapshotPool: this.snapshotPool ?? undefined,
      env: job.env,
      workerId: this.cfg.workerId,
      repoUrl: `https://github.com/${job.owner}/${job.repo}`,
      runnerUrl: job.runnerUrl,
      slotIndex,
      useJailer: this.cfg.useJailer,
      sshPublicKey: sshKeys,
      debugTarget: sshKeys ? debugTarget(this.ec2InstanceId, process.env.AWS_REGION ?? 'us-east-1', job.jobId) : undefined,
      runnerIdleTimeoutMs: this.cfg.runnerIdleTimeoutMs,
    });

    let outcome = Status.Completed;
    let error: string | undefined;
    let reported: Promise<void> | undefined;
    let usage: JobUsage | undefined;
    try {
      await slot.start(job.runnerToken, job.labels, job.jitConfig);
      reported = this.reportStatus(job.jobId, Status.Running);
      await slot.wait();
    } catch (err) {
      outcome = Status.Failed;
      error = String(err);
    } finally {
      try { usage = slot.usage(); } catch { /* measurement must never block cleanup */ }
      await slot.destroy().catch(err => logEvent('agent', 'warn', 'slot cleanup error', err));
      this.freeSlotIndices.push(slotIndex);
      this.runningJobs.delete(job.jobId);
      this.usedSlots--;
      this.usedVcpus -= job.vcpus;
      this.usedMemoryMiB -= job.memoryMiB;
      recordJobDuration(Date.now() - jobStart, job.tier);
    }
    // Last, because the scheduler reuses the capacity as soon as it hears the job is over.
    await reported; // keep reports in order
    await this.reportStatus(job.jobId, outcome, error, usage);
  }

  /** Notify the scheduler to immediately requeue all inflight jobs for this worker. */
  async evict(): Promise<void> {
    await this.post(`/v1/workers/${this.cfg.workerId}/evict`, {}).catch(err =>
      logEvent('agent', 'warn', 'evict request failed — scheduler will requeue via heartbeat timeout', err),
    );
  }

  private async reportStatus(jobId: string, status: JobStatus, error?: string, usage?: JobUsage): Promise<void> {
    const body: JobUpdate = { jobId, workerId: this.cfg.workerId, status, error, usage };
    // A lost report leaves the job looking alive, so ride out a scheduler restart or failover.
    for (let attempt = 1; ; attempt++) {
      try {
        await this.post(`/v1/jobs/${jobId}/status`, body);
        return;
      } catch (err) {
        if (attempt === STATUS_ATTEMPTS) {
          logEvent('agent', 'warn', 'status report failed', err);
          return;
        }
        await sleep(STATUS_RETRY_MS * 2 ** (attempt - 1));
      }
    }
  }

  private async post(path: string, body: unknown): Promise<void> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 10_000);
    try {
      const res = await fetch(`${this.cfg.schedulerUrl}${path}`, {
        method: 'POST',
        signal: ac.signal,
        headers: {
          'Content-Type': 'application/json',
          ...this.authHeader(),
        },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} from ${path}`);
    } finally {
      clearTimeout(timer);
    }
  }

  private authHeader(): Record<string, string> {
    return this.cfg.workerToken ? { Authorization: `Bearer ${this.cfg.workerToken}` } : {};
  }
}

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
