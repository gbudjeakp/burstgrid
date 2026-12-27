import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { mintCacheToken } from './cache-server.js';
import { FirecrackerVM, VM_BOOT_TARGET_MS, type VMConfig } from './firecracker.js';
import type { SnapshotPool } from './snapshot-pool.js';
import { vmSizeFromLabels, type JobUsage, type RootfsImage } from '../types/index.js';
import { logEvent, recordRunnerSetupFailure } from '../telemetry/index.js';

/** How the slot executes jobs on this host. */
export type SlotMode = 'firecracker' | 'process' | 'simulate';

// Keys that must never be overridden by job-supplied env vars in process mode.
const BLOCKED_ENV_KEYS = new Set([
  'LD_PRELOAD', 'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH',
  'IFS', 'BASH_ENV', 'ENV', 'CDPATH',
  'PYTHONPATH', 'RUBYLIB', 'PERL5LIB',
  'NODE_OPTIONS', 'NODE_PATH',
  'PATH',
  'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN',
]);

function sanitizeEnv(env: Record<string, string>): Record<string, string> {
  const safe: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (BLOCKED_ENV_KEYS.has(k)) {
      logEvent('slot', 'warn', `blocked env key from job assignment: ${k}`);
      continue;
    }
    safe[k] = v;
  }
  return safe;
}

export interface SlotConfig {
  /** VM size the scheduler chose. Defaults to the size the job's labels ask for. */
  vcpus?: number;
  memoryMiB?: number;
  jobId: string;
  mode: SlotMode;
  vmImagePath: string;
  kernelPath: string;
  /** Root directory of pre-baked rootfs images; resolved via burstgrid:image=<name> labels. */
  imageDir?: string;
  /** Explicit image catalog from config; takes priority over imageDir convention. */
  imageCatalog?: RootfsImage[];
  /** Runner executable for 'process' mode (bare-metal / GPU hosts). */
  runnerPath?: string;
  /** Docker registry mirror URL passed to VMs as a boot arg (e.g. http://10.0.0.1:5000). */
  registryMirror?: string;
  /** Guest AWS credentials endpoint (see CredentialsServer). */
  guestAws?: { uri: string; region?: string };
  cacheResultsUrl?: string;
  /** DNS resolvers for the guest. */
  dnsServers?: string[];
  guestEnv?: Record<string, string>;
  /** S3 cache server URL injected as ACTIONS_CACHE_URL into VMs (e.g. http://127.0.0.1:4321/). */
  cacheServerUrl?: string;
  /** Worker token forwarded as ACTIONS_RUNTIME_TOKEN so the VM can authenticate to the cache server. */
  workerToken?: string;
  /** When true, runner is started with --ephemeral so it auto-deregisters after one job. */
  runnerEphemeral?: boolean;
  /** Extra env vars from GpuAmiProfile forwarded to the runner process in 'process' mode. */
  env?: Record<string, string>;
  /** GitHub repo URL passed as RUNNER_REPO_URL to the runner script (e.g. https://github.com/owner/repo). */
  repoUrl?: string;
  /** URL registered with config.sh --url; defaults to repoUrl. Differs in org-scope mode. */
  runnerUrl?: string;
  /** Delivery path for runner/cache secrets. Default: 'mmds' keeps secrets out of /proc/cmdline. */
  secretDelivery?: 'mmds' | 'cmdline';
  /** Index of this slot (0-based); maps to /opt/actions-runner-<N> for credential isolation. */
  slotIndex?: number;
  /** Pre-warmed snapshot pool; when provided, VMs restore from snapshot (~5ms) instead of cold-booting (~150ms). */
  snapshotPool?: SnapshotPool;
  /** Run Firecracker through jailer (chroot + dropped-privilege uid/gid). Default: false, opt in once jailer is set up on the host. */
  useJailer?: boolean;
  /** SSH public key injected for debug access; only takes effect if the rootfs image has sshd installed. */
  /** authorized_keys for the VM (newline-separated); unset = no SSH. */
  sshPublicKey?: string;
  /** `<instance-id>,<region>,<job-id>`, for the guest's connect instructions. */
  debugTarget?: string;
  /** Worker host ID — tags shipped microVM console log lines so they're findable per-worker in Grafana. */
  workerId?: string;
  /** See AgentConfig.runnerIdleTimeoutMs (firecracker mode). */
  runnerIdleTimeoutMs?: number;
}

export class Slot {
  private vm: FirecrackerVM | null = null;
  private proc: ChildProcess | null = null;
  private procExit: Promise<void> | null = null;

  constructor(private readonly cfg: SlotConfig) {}

  async start(runnerToken: string, labels: string[], jitConfig?: string): Promise<void> {
    try {
    // simulate: sleep VM_BOOT_TARGET_MS so callers experience realistic boot latency
    if (this.cfg.mode === 'simulate') { await sleep(VM_BOOT_TARGET_MS); return; }

    const fromLabels = vmSizeFromLabels(labels);
    const vcpus = this.cfg.vcpus ?? fromLabels.vcpus;
    const memoryMiB = this.cfg.memoryMiB ?? fromLabels.memoryMiB;

    if (this.cfg.mode === 'firecracker') {
      const rootfsPath = resolveRootfs(labels, this.cfg.imageCatalog, this.cfg.imageDir, this.cfg.vmImagePath);
      const vmCfg: VMConfig = {
        vmId: `bg-${this.cfg.jobId.slice(0, 8)}`,
        jobId: this.cfg.jobId,
        workerId: this.cfg.workerId,
        kernelPath: this.cfg.kernelPath,
        rootfsPath,
        memoryMiB,
        vcpus,
        runnerToken,
        jitConfig,
        runnerLabels: labels.join(','),
        registryMirror: this.cfg.registryMirror,
        dnsServers: this.cfg.dnsServers,
        guestEnv: this.cfg.guestEnv,
        guestAws: this.cfg.guestAws,
        cacheResultsUrl: this.cfg.cacheResultsUrl,
        cacheServerUrl: this.cfg.cacheServerUrl,
        workerToken: this.cfg.workerToken,
        runnerEphemeral: this.cfg.runnerEphemeral ?? true,
        repoUrl: this.cfg.repoUrl,
        runnerUrl: this.cfg.runnerUrl,
        secretDelivery: this.cfg.secretDelivery,
        slotIndex: this.cfg.slotIndex ?? 0,
        useJailer: this.cfg.useJailer,
        sshPublicKey: this.cfg.sshPublicKey,
        debugTarget: this.cfg.debugTarget,
        runnerIdleTimeoutMs: this.cfg.runnerIdleTimeoutMs,
      };

      if (this.cfg.snapshotPool) {
        // Snapshot-based boot: restore from pre-warmed snapshot and inject token via MMDS
        const snapPaths = await this.cfg.snapshotPool.acquire();
        this.vm = await FirecrackerVM.restoreFromSnapshot({ ...vmCfg, mmdsMode: true }, snapPaths);
        await this.vm.injectMmdsToken(runnerToken, labels.join(','));
        await this.vm.resume();
      } else {
        this.vm = new FirecrackerVM(vmCfg);
        await this.vm.boot();
      }
      if (this.cfg.sshPublicKey) {
        const [instance, region] = (this.cfg.debugTarget ?? '').split(',');
        logEvent('slot', 'info', `job ${this.cfg.jobId} debug SSH: ${instance ? `burstgrid ssh ${instance} ${this.vm.guestAddress} --region ${region}, or ` : ''}ssh root@${this.vm.guestAddress} from the worker host`);
      }
      return;
    }

    // process mode: spawn the runner script directly without a VM (bare-metal / GPU hosts)
    const child = spawn(this.cfg.runnerPath ?? './run.sh', [], {
      stdio: 'inherit',
      env: {
        ...process.env,
        ...(this.cfg.guestEnv ?? {}),
        ...sanitizeEnv(this.cfg.env ?? {}),
        RUNNER_REPO_URL: this.cfg.runnerUrl ?? this.cfg.repoUrl ?? '',
        RUNNER_SLOT_DIR: `/opt/actions-runner-${this.cfg.slotIndex ?? 0}`,
        // Per-slot work dir isolates _work/_actions so concurrent slots don't clobber each other
        RUNNER_WORK_DIR: `/opt/actions-runner-work-${this.cfg.slotIndex ?? 0}`,
        RUNNER_TOKEN: runnerToken,
        RUNNER_LABELS: labels.join(','),
        RUNNER_EPHEMERAL: this.cfg.runnerEphemeral ?? true ? '1' : '0',
        RUNNER_ALLOW_RUNASROOT: '1',
        ...(this.cfg.cacheServerUrl ? {
          ACTIONS_CACHE_URL: this.cfg.cacheServerUrl,
          ACTIONS_RUNTIME_URL: this.cfg.cacheServerUrl,
          ACTIONS_RUNTIME_TOKEN: this.cfg.workerToken ? mintCacheToken(this.cfg.workerToken, this.cfg.repoUrl) : '',
        } : {}),
      },
    });
    this.proc = child;
    this.procExit = new Promise((resolve, reject) => {
      child.on('exit', code => (code === 0 ? resolve() : reject(new Error(`runner exited ${code}`))));
      child.on('error', reject);
    });
    } catch (err) {
      recordRunnerSetupFailure(this.cfg.mode);
      throw err;
    }
  }

  async wait(): Promise<void> {
    if (this.cfg.mode === 'simulate') { await sleep(VM_BOOT_TARGET_MS); return; }
    if (this.vm) return this.vm.wait();
    if (this.procExit) return this.procExit;
    throw new Error('slot not started');
  }

  /** What the job's VM used, measured from the host. Call before destroy(). */
  usage(): JobUsage | undefined {
    if (this.cfg.mode === 'simulate' && this.cfg.vcpus && this.cfg.memoryMiB) {
      // Fixed made-up figures (60% CPU, 40% memory) so the demo shows burstgrid:size=auto at work.
      const cpu = Math.round(this.cfg.vcpus * 0.6 * 100) / 100;
      const mem = Math.round(this.cfg.memoryMiB * 0.4);
      return { vcpus: this.cfg.vcpus, memoryMiB: this.cfg.memoryMiB, durationSeconds: 1, samples: 1,
        cpuAvg: cpu, cpuP95: cpu, cpuPeak: cpu, memP95MiB: mem, memPeakMiB: mem, memSource: 'guest' };
    }
    return this.vm?.usage();
  }

  async destroy(): Promise<void> {
    if (this.vm) { await this.vm.shutdown(); this.vm = null; }
    if (this.proc) { this.proc.kill('SIGKILL'); this.proc = null; this.procExit = null; }
  }
}

/**
 * Resolve rootfs path for a job.
 * Priority: explicit catalog entry → imageDir/<name>.img convention → default path.
 */
function resolveRootfs(
  labels: string[],
  catalog: RootfsImage[] | undefined,
  imageDir: string | undefined,
  fallback: string,
): string {
  const tag = labels.find(l => l.toLowerCase().startsWith('burstgrid:image='));
  if (!tag) return fallback;
  const name = tag.slice('burstgrid:image='.length);
  if (catalog) {
    const entry = catalog.find(e => e.name.toLowerCase() === name.toLowerCase());
    if (entry) return entry.path;
  }
  if (imageDir) return path.join(imageDir, `${name}.img`);
  return fallback;
}

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
