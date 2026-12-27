export enum ExecutionTier {
  Standard = 'standard',
  Critical = 'critical',
  HighDensity = 'high-density',
  Overflow = 'overflow',
  GpuAI = 'gpu-ai',
}

export enum JobStatus {
  Queued = 'queued',
  Claimed = 'claimed',
  Running = 'running',
  Completed = 'completed',
  Failed = 'failed',
}

export interface Job {
  id: string;
  owner: string;
  repo: string;
  runId: number;
  labels: string[];
  tier: ExecutionTier;
  queuedAt: Date;
  runnerToken: string;
  /** Unix ms when runnerToken stops working; the router swaps in a fresh token before dispatch. Unset = never refreshed. */
  tokenExpiresAt?: number;
  /** Unix ms of the latest dispatch to a worker. */
  dispatchedAt?: number;
  /** Its worker reported it running. Without this a missing job never arrived and is safe to send again. */
  started?: boolean;
  /** URL for config.sh --url (org URL in org-scope mode). Defaults to the repo URL. */
  runnerUrl?: string;
  /** GitHub Actions job ID — set so we can unmarkProvisioned on runner failure. */
  githubJobId?: number;
  /** VM size chosen by the scheduler (burstgrid:size=auto). Unset = the size the labels ask for. */
  size?: { vcpus: number; memoryMiB: number };
  /** GitHub user let into the VM over SSH (burstgrid:debug); '' = only the worker's own key. */
  debugUser?: string;
}

export interface WorkerRegistration {
  workerId: string;
  instanceId: string;
  /** Actual EC2 instance ID (i-xxxx); populated by the agent from the EC2 metadata service. */
  ec2InstanceId?: string;
  /** Autoscaler fleet this worker was launched for (BURSTGRID_FLEET); lets maxWorkers bound the whole fleet. */
  fleet?: string;
  region: string;
  availabilityZone: string;
  totalSlots: number;
  /** Total vCPUs on the host (sum of all possible VM allocations). */
  totalVcpus: number;
  /** Total host memory in MiB. */
  totalMemoryMiB: number;
  /** True if VMs on this worker can start from a just-in-time runner config. */
  jitRunners?: boolean;
  /** Labels this worker can serve (e.g. ['linux', 'x86_64', 'docker']) */
  capabilities: string[];
}

export interface WorkerHeartbeat {
  workerId: string;
  freeSlots: number;
  usedSlots: number;
  freeVcpus: number;
  freeMemoryMiB: number;
  /** Jobs running on the worker right now; lets the scheduler spot dispatches that never arrived. */
  jobIds?: string[];
}

export interface JobAssignment {
  jobId: string;
  owner: string;
  repo: string;
  runId: number;
  runnerToken: string;
  /** URL for config.sh --url; defaults to the repo URL when absent. */
  runnerUrl?: string;
  labels: string[];
  tier: ExecutionTier;
  vcpus: number;
  memoryMiB: number;
  /** Set for burstgrid:debug jobs: the GitHub user whose public keys may SSH in ('' = the worker's key only). */
  debugUser?: string;
  /** Ready-made single-use runner config; when set the VM skips registration. runnerToken remains as the fallback. */
  jitConfig?: string;
  /** Extra env vars from the GpuAmiProfile, forwarded to the runner process. */
  env?: Record<string, string>;
  /** Per-job Docker pull-through registry mirror; overrides worker-level registryMirror. */
  registryMirror?: string;
}

export const VM_SIZE_NAMES = ['small', 'medium', 'large', 'xlarge', '2xlarge', '4xlarge', '8xlarge'] as const;
export type VmSizeName = typeof VM_SIZE_NAMES[number];

export const VM_SIZES: Record<string, { vcpus: number; memoryMiB: number }> = {
  small:    { vcpus: 1,  memoryMiB: 1_024   },
  medium:   { vcpus: 2,  memoryMiB: 2_048   },
  large:    { vcpus: 4,  memoryMiB: 4_096   },
  xlarge:   { vcpus: 8,  memoryMiB: 8_192   },
  '2xlarge': { vcpus: 16, memoryMiB: 32_768  },
  '4xlarge': { vcpus: 32, memoryMiB: 65_536  },
  '8xlarge': { vcpus: 64, memoryMiB: 131_072 },
};

/** Memory-tier axis, independent of the vCPU-tier `burstgrid:size=` axis — mirrors the
 *  compute/general/memory-optimized EC2 instance family split (c/m/r) so operators can
 *  request e.g. 4 vCPU + extra memory without a dedicated size entry for every combination. */
export type VmFamily = 'compute' | 'general' | 'memory';

const FAMILY_MEMORY_MULTIPLIER: Record<VmFamily, number> = {
  compute: 0.5,
  general: 1,
  memory:  2,
};

export function vmFamilyFromLabels(labels: string[]): VmFamily {
  const tag = labels.find(l => l.toLowerCase().startsWith('burstgrid:family='));
  const key = tag?.slice('burstgrid:family='.length).toLowerCase();
  return key === 'compute' || key === 'memory' ? key : 'general';
}

/** The VM size a job runs with: the scheduler's choice, else what its labels ask for. */
export function jobVmSize(job: Pick<Job, 'labels' | 'size'>): { vcpus: number; memoryMiB: number } {
  return job.size ?? vmSizeFromLabels(job.labels);
}

export function vmSizeFromLabels(labels: string[]): { vcpus: number; memoryMiB: number } {
  const tag = labels.find(l => l.toLowerCase().startsWith('burstgrid:size='));
  const key = tag?.slice('burstgrid:size='.length).toLowerCase() ?? 'medium';
  const base = VM_SIZES[key] ?? VM_SIZES.medium;

  const family = vmFamilyFromLabels(labels);
  if (family === 'general') return base; // no family label — unchanged, fully backward compatible

  // Round to the nearest 256 MiB — arbitrary sub-256 MiB precision isn't meaningful for VM sizing.
  const memoryMiB = Math.max(256, Math.round(base.memoryMiB * FAMILY_MEMORY_MULTIPLIER[family] / 256) * 256);
  return { vcpus: base.vcpus, memoryMiB };
}

export interface JobUpdate {
  jobId: string;
  workerId: string;
  status: JobStatus;
  error?: string;
  /** Measured resource use of the job's VM, sent with the final status. */
  usage?: JobUsage;
}

/**
 * What a job's VM actually used, measured from the host, so job code cannot alter it.
 * CPU is in vCPUs (1.5 = one and a half cores busy). Memory is what the guest kernel reports
 * as in use, excluding its file cache, or the VM process's resident memory when the guest
 * cannot report ('rss', an overestimate: the guest never hands touched pages back).
 */
export interface JobUsage {
  /** VM size the job ran with. */
  vcpus: number;
  memoryMiB: number;
  durationSeconds: number;
  samples: number;
  cpuAvg: number;
  cpuP95: number;
  cpuPeak: number;
  memP95MiB: number;
  memPeakMiB: number;
  memSource: 'guest' | 'rss';
}

/** A named rootfs image entry in the worker image catalog (burstgrid.config.yaml). */
export interface RootfsImage {
  /** The name used in the burstgrid:image=<name> job label. */
  name: string;
  /** Absolute path to the rootfs .img file on the worker host. */
  path: string;
  // ── Optional metadata — documents what is baked into this image ──
  /** Human-readable description shown in logs. */
  description?: string;
  /** Base OS, e.g. 'ubuntu-22.04' or 'alpine-3.19'. */
  os?: string;
  /** Pre-installed tools/packages, e.g. ['docker', 'node', 'python3', 'git']. */
  tools?: string[];
  /** Docker version if the Docker daemon is pre-installed, e.g. '24.0'. */
  dockerVersion?: string;
  /** Language runtimes pre-installed, e.g. { node: '20.x', python: '3.11' }. */
  languages?: Record<string, string>;
  /** Image file size in bytes; informational only. */
  sizeBytes?: number;
}

/**
 * Describes a pre-baked GPU AMI used as the execution environment for gpu-ai jobs.
 * The AMI should have CUDA drivers, ML frameworks, and optionally model weights
 * pre-installed so workers can start jobs without downloading large dependencies.
 */
export interface GpuAmiProfile {
  /** AWS AMI ID, e.g. 'ami-0abc1234'. */
  id: string;
  /** Human-readable name; also used for label matching via burstgrid:gpu-ami=<name>. */
  name: string;
  /** CUDA version pre-installed, e.g. '12.4'. */
  cudaVersion: string;
  /** EC2 instance families this image supports (e.g. ['g4dn', 'g5', 'p3']). */
  instanceFamilies: string[];
  /** Pip packages pre-installed in the image for fast job start. */
  cachedPackages?: string[];
  /** HuggingFace model IDs pre-downloaded into the model cache on the image. */
  cachedModels?: string[];
  /**
   * Whether Docker + NVIDIA Container Toolkit are pre-installed on the AMI.
   * GPU jobs run directly on the EC2 host (not inside a Firecracker VM), so
   * Docker is fully available — containers can access GPUs via --gpus all.
   * Defaults to false; set true if your AMI includes the NVIDIA runtime.
   */
  dockerEnabled?: boolean;
  /** Docker images pre-pulled on the AMI to avoid pull latency on first job. */
  prePulledImages?: string[];
  /** Extra environment variables injected into every job on this host. */
  env?: Record<string, string>;
}
