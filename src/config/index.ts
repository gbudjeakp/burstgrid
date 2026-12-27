import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import type { TierFleet } from '../fleet/autoscaler.js';
import { VM_SIZE_NAMES, type GpuAmiProfile, type RootfsImage, type VmSizeName } from '../types/index.js';
import { loadDotEnv, loadSecretFiles } from './env.js';

// ─── Zod schema (mirrors BurstGridConfig — validates YAML at startup) ─────────

const RootfsImageSchema = z.object({
  name: z.string(),
  path: z.string(),
  description: z.string().optional(),
  os: z.string().optional(),
  tools: z.array(z.string()).optional(),
  dockerVersion: z.string().optional(),
}).strict();

const TierFleetSchema = z.object({
  name: z.string(),
  sizeTag: z.string(),
  launchTemplateId: z.string(),
  subnetIds: z.array(z.string()),
  maxWorkers: z.number().int().positive().optional(),
  slotsPerWorker: z.number().int().positive(),
  scaleUpThreshold: z.number().int().nonnegative(),
  scaleDownAfterIdleSec: z.number().int().positive().optional(),
  minIdleWorkers: z.number().int().nonnegative().optional(),
  warmFreeSlots: z.number().int().nonnegative().optional(),
  instanceVcpus: z.number().int().positive().optional(),
  instanceMemoryMiB: z.number().int().positive().optional(),
  gpuAmiId: z.string().optional(),
  instanceType: z.string().optional(),
  instanceTypes: z.array(z.string()).nonempty().optional(),
  capabilities: z.array(z.string()).optional(),
  arch: z.enum(['arm64', 'x86_64']).optional(),
  maxWorkerAgeSec: z.number().int().positive().optional(),
  maxScaleDownFraction: z.number().positive().max(1).optional(),
  minScaleDownPerCycle: z.number().int().positive().optional(),
  capacityType: z.enum(['spot', 'on-demand']).optional(),
}).strict();

const AppCredsSchema = z.object({
  appId: z.number().int().positive(),
  privateKeyPath: z.string().optional(),
  privateKeyEnv: z.string().optional(),
}).strict();

const OrgAppSchema = AppCredsSchema.extend({
  runnerScope: z.enum(['repo', 'org']).optional(),
  /** More GitHub Apps installed on the same org; API calls spread across all of them (each App has its own quota). */
  extraApps: z.array(AppCredsSchema).optional(),
}).strict();

const ConfigSchema = z.object({
  scheduler: z.object({
    runnerScope: z.enum(['repo', 'org']).optional(),
    /** More GitHub Apps for the default pool; API calls spread across them to multiply the quota. */
    extraApps: z.array(AppCredsSchema).optional(),
    maxQueueDepth: z.number().int().positive().optional(),
    jitRunners: z.boolean().optional(),
    runnerGroupId: z.number().int().positive().optional(),
    labelMatching: z.enum(['any', 'strict']).optional(),
    ignoreLabels: z.array(z.string()).optional(),
    autoSize: z.object({
      default: z.enum(VM_SIZE_NAMES).optional(),
      max: z.enum(VM_SIZE_NAMES).optional(),
    }).strict().optional(),
    runright: z.object({
      url: z.string().url(),
      apiKey: z.string().optional(),
    }).strict().optional(),
    rateLimitMax: z.number().int().positive().optional(),
    rateLimitWindow: z.string().optional(),
    drainTimeoutMs: z.number().int().positive().optional(),
    maxPackUtilization: z.number().positive().max(1).optional(),
    maxActiveJobsPerWorker: z.number().int().positive().optional(),
    packing: z.object({
      agingSec: z.number().positive().optional(),
      reserveAfterSec: z.number().positive().optional(),
      largeJobShare: z.number().positive().max(1).optional(),
      maxReservedFraction: z.number().positive().max(1).optional(),
      reservationTtlSec: z.number().positive().optional(),
    }).strict().optional(),
    /** Max concurrent jobs per repo. Key is 'owner/repo' or 'owner/*' for org-wide. */
    concurrencyLimits: z.record(z.string(), z.number().int().positive()).optional(),
    /** Default max concurrent jobs for any repo not matched by concurrencyLimits. Unlimited if absent. */
    defaultRepoConcurrency: z.number().int().positive().optional(),
  }).strict().optional(),
  worker: z.object({
    registryMirror: z.string().optional(),
    dnsServers: z.array(z.string().min(1)).optional(),
    guestEnv: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string()).optional(),
    images: z.array(RootfsImageSchema).optional(),
    runnerIdleTimeoutSec: z.number().int().nonnegative().optional(),
    dispatchTimeoutMs: z.number().int().positive().optional(),
    jobTimeoutMs: z.number().int().positive().optional(),
    s3Cache: z.object({
      bucketName: z.string(),
      region: z.string().optional(),
      keyPrefix: z.string().optional(),
      localDir: z.string().optional(),
      localMaxGiB: z.number().nonnegative().optional(),
    }).strict().optional(),
    guestAws: z.object({
      roleArn: z.string().startsWith('arn:'),
      region: z.string().optional(),
      durationSeconds: z.number().int().min(900).max(43200).optional(),
    }).strict().optional(),
    cacheResultsUrl: z.string().url().optional(),
    snapshotPool: z.object({
      size: z.number().int().positive().optional(),
      snapshotDir: z.string().optional(),
    }).strict().optional(),
    secretDelivery: z.enum(['mmds', 'cmdline']).optional(),
  }).strict().optional(),
  autoscaler: z.object({
    enabled: z.boolean().optional(),
    evaluationIntervalSec: z.number().positive().optional(),
    maxScaleUpJobs: z.number().int().positive().optional(),
    fleets: z.array(TierFleetSchema).optional(),
  }).strict().optional(),
  gpuAmis: z.array(z.object({ name: z.string(), amiId: z.string(), region: z.string() }).passthrough()).optional(),
  orgs: z.record(z.string(), OrgAppSchema).optional(),
  // nullable() handles the common YAML case of an all-commented-out section parsing as null
  backends: z.object({
    redis: z.object({ url: z.string() }).strict().optional(),
    sqs: z.object({ queueUrl: z.string(), region: z.string().optional() }).strict().optional(),
    dynamodb: z.object({ tableName: z.string(), region: z.string().optional() }).strict().optional(),
  }).strict().nullable().optional(),
}).strict();

export interface AppCreds {
  appId: number;
  privateKeyPath?: string;
  privateKeyEnv?: string;
}

export interface BurstGridConfig {
  scheduler?: {
    /** 'org' registers ephemeral runners at org level; requires the App to have org self-hosted-runner admin. Default: 'repo'. */
    runnerScope?: 'repo' | 'org';
    /** More GitHub Apps for the default pool; API calls spread across them. */
    extraApps?: AppCreds[];
    /** Queued jobs above which webhooks are refused; the reconciler picks refused jobs up later. Default: 20_000. */
    maxQueueDepth?: number;
    /**
     * Give each VM a ready-made single-use runner config so it skips registration. Costs one GitHub API call
     * per job; jobs beyond what your Apps can afford register with a token as before. Needs VM images built
     * with the current scripts/vm-init.sh. Default: false.
     */
    jitRunners?: boolean;
    /** Runner group for just-in-time runners. Default: 1, GitHub's default group. */
    runnerGroupId?: number;
    /**
     * How custom `runs-on` labels are matched. 'any' (default): a label only pins a job when a worker or
     * fleet lists it in its capabilities. 'strict': every label must be listed. Arch, OS, GPU and docker
     * labels must always match.
     */
    labelMatching?: 'any' | 'strict';
    /**
     * Jobs with a matching label belong to other runners and are skipped, unless they also name `self-hosted`
     * or a `burstgrid:` label. A trailing * is a wildcard. Default: ubuntu-*, windows-*, macos-*. [] = take every job.
     */
    ignoreLabels?: string[];
    /** burstgrid:size=auto: size for a job with no history (default large) and the largest it may pick (default 2xlarge). */
    autoSize?: { default?: VmSizeName; max?: VmSizeName };
    /** Send each finished job's measured usage to a RunRight Platform server. */
    runright?: { url: string; apiKey?: string };
    rateLimitMax?: number;
    rateLimitWindow?: string;
    /** Max ms to wait for in-flight jobs to finish during graceful shutdown. Default: 300_000 (5 min). */
    drainTimeoutMs?: number;
    /** Max host vCPU utilization targeted by best-fit placement. Lower values spread jobs to reduce spot interruption blast radius. Default: 0.8. */
    maxPackUtilization?: number;
    /** Max active jobs placed on one worker, even if slots/vCPU remain. Useful to cap spot interruption blast radius. */
    maxActiveJobsPerWorker?: number;
    /** Bin-packing tuning for the router (all optional; defaults suit most fleets). */
    packing?: {
      /** Queue wait after which a job skips size ordering and goes oldest-first. Default: 60. */
      agingSec?: number;
      /** Queue wait after which an unplaced large job may reserve a host to drain for it. Default: 30. */
      reserveAfterSec?: number;
      /** Min share of a host's vCPU or memory for a job to count as "large" and reserve a host. Default: 0.25. */
      largeJobShare?: number;
      /** Max fraction of connected workers reserved at once. Default: 0.25. */
      maxReservedFraction?: number;
      /** Reservation lifetime. Default: 600. */
      reservationTtlSec?: number;
    };
    /** Per-repo job concurrency caps. Key: 'owner/repo' or 'owner/*' (org-wide). */
    concurrencyLimits?: Record<string, number>;
    /** Global default max concurrent jobs per repo when no specific limit matches. */
    defaultRepoConcurrency?: number;
  };
  worker?: {
    registryMirror?: string;
    /** Resolvers written to each guest's /etc/resolv.conf. Default: 8.8.8.8, 8.8.4.4. */
    dnsServers?: string[];
    /** Extra environment variables for job code in every VM, e.g. NIX_CONFIG or a cache endpoint. Visible to jobs: no secrets. */
    guestEnv?: Record<string, string>;
    images?: RootfsImage[];
    /** Stop a VM whose runner gets no job for this long, e.g. because the job was cancelled. 0 = never. Default: 600. */
    runnerIdleTimeoutSec?: number;
    /** Ms after dispatch before a job that never reports running is marked failed. Default: 60_000. */
    dispatchTimeoutMs?: number;
    /** Ms after running before a job that never completes is marked failed. Default: 3_600_000 (1h). */
    jobTimeoutMs?: number;
    /** S3-backed GitHub Actions cache — exposes ACTIONS_CACHE_URL to VMs. */
    /**
     * S3-backed Actions cache. Recent entries are also kept on the worker's disk (localDir, default
     * /var/lib/burstgrid/actions-cache, up to localMaxGiB, default 50; 0 turns the local copy off).
     */
    s3Cache?: { bucketName: string; region?: string; keyPrefix?: string; localDir?: string; localMaxGiB?: number };
    /** Pre-warmed Firecracker snapshot pool for ~5ms VM restore instead of ~150ms cold boot. */
    snapshotPool?: { size?: number; snapshotDir?: string };
    /**
     * Opt-in AWS credentials for job code in guest VMs. The worker assumes this role (it must trust the
     * worker's instance role) and serves short-lived, per-repo credentials over the ECS credentials
     * protocol. Guests never see the host's instance profile.
     */
    guestAws?: { roleArn: string; region?: string; durationSeconds?: number };
    cacheResultsUrl?: string;
    /** How runner/cache secrets are delivered to Firecracker guests. Default: 'mmds'. */
    secretDelivery?: 'mmds' | 'cmdline';
  };
  autoscaler?: {
    enabled?: boolean;
    evaluationIntervalSec?: number;
    /** Queued jobs one scale-up pass plans for; bounds how fast a runaway workflow can launch hosts. Default: 500. */
    maxScaleUpJobs?: number;
    fleets?: TierFleet[];
  };
  gpuAmis?: GpuAmiProfile[];
  orgs?: {
    [org: string]: {
      appId: number;
      /** Path to PEM file on disk. */
      privateKeyPath?: string;
      /** Name of env var containing the PEM value. */
      privateKeyEnv?: string;
      /** 'org' registers runners at org level instead of per repo. Default: inherits scheduler.runnerScope. */
      runnerScope?: 'repo' | 'org';
      /** More GitHub Apps on the same org; API calls spread across all of them. */
      extraApps?: AppCreds[];
    };
  };
  backends?: {
    redis?: { url?: string };
    sqs?: { queueUrl?: string; region?: string };
    dynamodb?: { tableName?: string; region?: string };
  };
}

export function loadConfig(configPath?: string): BurstGridConfig {
  loadDotEnv();
  loadSecretFiles();
  const filePath = configPath
    ?? process.env.BURSTGRID_CONFIG
    ?? process.env.BURSTGRID_CONFIG_PATH   // alias accepted for compatibility
    ?? path.join(process.cwd(), 'burstgrid.config.yaml');

  if (!fs.existsSync(filePath)) return mergeEnvOverrides({});

  let raw: unknown;
  try {
    raw = parse(fs.readFileSync(filePath, 'utf-8')) ?? {};
  } catch (err) {
    console.error(`[config] failed to parse ${filePath}:`, err);
    process.exit(1);
  }

  const result = ConfigSchema.safeParse(raw);
  if (!result.success) {
    console.error(`[config] ${filePath} has invalid fields:\n${result.error.issues.map(e => `  ${e.path.join('.')}: ${e.message}`).join('\n')}`);
    process.exit(1);
  }

  return mergeEnvOverrides(result.data as BurstGridConfig);
}

/**
 * Apply env-var overrides on top of a parsed config (or an empty config when no YAML exists).
 * This lets operators configure BurstGrid entirely through environment variables.
 *
 * Supported vars:
 *   BURSTGRID_REDIS_URL          → backends.redis.url
 *   BURSTGRID_SQS_QUEUE_URL      → backends.sqs.queueUrl
 *   BURSTGRID_SQS_REGION         → backends.sqs.region
 *   BURSTGRID_DYNAMODB_TABLE     → backends.dynamodb.tableName
 *   BURSTGRID_DYNAMODB_REGION    → backends.dynamodb.region
 *   BURSTGRID_AUTOSCALER         → autoscaler.enabled  (true|false|1|0)
 *   BURSTGRID_RUNNER_SCOPE       → scheduler.runnerScope (repo|org)
 *   BURSTGRID_EXTRA_APPS         → scheduler.extraApps (JSON list)
 *   BURSTGRID_JIT_RUNNERS        → scheduler.jitRunners (true|false)
 *   BURSTGRID_RUNNER_GROUP_ID    → scheduler.runnerGroupId
 *   BURSTGRID_LABEL_MATCHING     → scheduler.labelMatching (any|strict)
 *   BURSTGRID_IGNORE_LABELS      → scheduler.ignoreLabels (comma-separated; empty = take every job)
 *   BURSTGRID_MAX_SCALE_UP_JOBS  → autoscaler.maxScaleUpJobs
 *   BURSTGRID_RUNNER_IDLE_TIMEOUT_SEC → worker.runnerIdleTimeoutSec
 *   BURSTGRID_REGISTRY_MIRROR    → worker.registryMirror
 *   BURSTGRID_DNS_SERVERS        → worker.dnsServers (comma-separated)
 *   BURSTGRID_GUEST_ENV          → worker.guestEnv (JSON object)
 *   BURSTGRID_GUEST_ROLE_ARN     → worker.guestAws.roleArn
 *   BURSTGRID_CACHE_RESULTS_URL  → worker.cacheResultsUrl
 *   BURSTGRID_S3_CACHE_BUCKET    → worker.s3Cache.bucketName
 *   BURSTGRID_S3_CACHE_REGION    → worker.s3Cache.region
 *   BURSTGRID_SNAPSHOT_POOL_SIZE → worker.snapshotPool.size
 *   BURSTGRID_SECRET_DELIVERY    → worker.secretDelivery (mmds|cmdline)
 *   BURSTGRID_MAX_PACK_UTILIZATION → scheduler.maxPackUtilization (0-1)
 *   BURSTGRID_MAX_JOBS_PER_WORKER  → scheduler.maxActiveJobsPerWorker
 */
export function mergeEnvOverrides(cfg: BurstGridConfig): BurstGridConfig {
  const e = process.env;

  if (e.BURSTGRID_REDIS_URL) {
    cfg.backends = { ...cfg.backends, redis: { url: e.BURSTGRID_REDIS_URL } };
  }
  if (e.BURSTGRID_SQS_QUEUE_URL) {
    cfg.backends = { ...cfg.backends, sqs: { queueUrl: e.BURSTGRID_SQS_QUEUE_URL, region: e.BURSTGRID_SQS_REGION } };
  }
  if (e.BURSTGRID_DYNAMODB_TABLE) {
    cfg.backends = { ...cfg.backends, dynamodb: { tableName: e.BURSTGRID_DYNAMODB_TABLE, region: e.BURSTGRID_DYNAMODB_REGION } };
  }
  if (e.BURSTGRID_RUNNER_SCOPE === 'repo' || e.BURSTGRID_RUNNER_SCOPE === 'org') {
    cfg.scheduler = { ...cfg.scheduler, runnerScope: e.BURSTGRID_RUNNER_SCOPE };
  }
  if (e.BURSTGRID_EXTRA_APPS) {
    cfg.scheduler = { ...cfg.scheduler, extraApps: z.array(AppCredsSchema).parse(JSON.parse(e.BURSTGRID_EXTRA_APPS)) };
  }
  if (e.BURSTGRID_JIT_RUNNERS !== undefined) {
    cfg.scheduler = { ...cfg.scheduler, jitRunners: e.BURSTGRID_JIT_RUNNERS === 'true' || e.BURSTGRID_JIT_RUNNERS === '1' };
  }
  if (e.BURSTGRID_RUNNER_GROUP_ID) {
    const id = parseInt(e.BURSTGRID_RUNNER_GROUP_ID, 10);
    if (id > 0) cfg.scheduler = { ...cfg.scheduler, runnerGroupId: id };
  }
  if (e.BURSTGRID_LABEL_MATCHING === 'any' || e.BURSTGRID_LABEL_MATCHING === 'strict') {
    cfg.scheduler = { ...cfg.scheduler, labelMatching: e.BURSTGRID_LABEL_MATCHING };
  }
  if (e.BURSTGRID_IGNORE_LABELS !== undefined) {
    cfg.scheduler = { ...cfg.scheduler, ignoreLabels: e.BURSTGRID_IGNORE_LABELS.split(',').map(s => s.trim()).filter(Boolean) };
  }
  for (const [name, field] of [['BURSTGRID_AUTO_SIZE_DEFAULT', 'default'], ['BURSTGRID_AUTO_SIZE_MAX', 'max']] as const) {
    const size = e[name];
    if (size && (VM_SIZE_NAMES as readonly string[]).includes(size)) {
      cfg.scheduler = { ...cfg.scheduler, autoSize: { ...cfg.scheduler?.autoSize, [field]: size as VmSizeName } };
    }
  }
  if (e.BURSTGRID_RUNRIGHT_URL) {
    cfg.scheduler = { ...cfg.scheduler, runright: { url: e.BURSTGRID_RUNRIGHT_URL, apiKey: e.BURSTGRID_RUNRIGHT_API_KEY ?? cfg.scheduler?.runright?.apiKey } };
  }
  if (e.BURSTGRID_MAX_SCALE_UP_JOBS) {
    const jobs = parseInt(e.BURSTGRID_MAX_SCALE_UP_JOBS, 10);
    if (jobs > 0) cfg.autoscaler = { ...cfg.autoscaler, maxScaleUpJobs: jobs };
  }
  if (e.BURSTGRID_RUNNER_IDLE_TIMEOUT_SEC) {
    const sec = parseInt(e.BURSTGRID_RUNNER_IDLE_TIMEOUT_SEC, 10);
    if (sec >= 0) cfg.worker = { ...cfg.worker, runnerIdleTimeoutSec: sec };
  }
  if (e.BURSTGRID_AUTOSCALER !== undefined) {
    cfg.autoscaler = { ...cfg.autoscaler, enabled: e.BURSTGRID_AUTOSCALER === 'true' || e.BURSTGRID_AUTOSCALER === '1' };
  }
  if (e.BURSTGRID_REGISTRY_MIRROR) {
    cfg.worker = { ...cfg.worker, registryMirror: e.BURSTGRID_REGISTRY_MIRROR };
  }
  if (e.BURSTGRID_GUEST_ENV) {
    cfg.worker = { ...cfg.worker, guestEnv: JSON.parse(e.BURSTGRID_GUEST_ENV) };
  }
  if (e.BURSTGRID_DNS_SERVERS) {
    cfg.worker = { ...cfg.worker, dnsServers: e.BURSTGRID_DNS_SERVERS.split(',').map(s => s.trim()).filter(Boolean) };
  }
  if (e.BURSTGRID_CACHE_RESULTS_URL) {
    cfg.worker = { ...cfg.worker, cacheResultsUrl: e.BURSTGRID_CACHE_RESULTS_URL };
  }
  if (e.BURSTGRID_GUEST_ROLE_ARN) {
    cfg.worker = { ...cfg.worker, guestAws: { ...cfg.worker?.guestAws, roleArn: e.BURSTGRID_GUEST_ROLE_ARN } };
  }
  if (e.BURSTGRID_S3_CACHE_BUCKET) {
    cfg.worker = {
      ...cfg.worker,
      s3Cache: {
        ...cfg.worker?.s3Cache,
        bucketName: e.BURSTGRID_S3_CACHE_BUCKET,
        region: e.BURSTGRID_S3_CACHE_REGION ?? cfg.worker?.s3Cache?.region,
        ...(e.BURSTGRID_CACHE_LOCAL_DIR ? { localDir: e.BURSTGRID_CACHE_LOCAL_DIR } : {}),
        ...(e.BURSTGRID_CACHE_LOCAL_MAX_GB !== undefined && Number.isFinite(Number(e.BURSTGRID_CACHE_LOCAL_MAX_GB))
          ? { localMaxGiB: Number(e.BURSTGRID_CACHE_LOCAL_MAX_GB) } : {}),
      },
    };
  }
  if (e.BURSTGRID_SNAPSHOT_POOL_SIZE) {
    const size = parseInt(e.BURSTGRID_SNAPSHOT_POOL_SIZE, 10);
    if (!isNaN(size) && size > 0) {
      cfg.worker = { ...cfg.worker, snapshotPool: { ...cfg.worker?.snapshotPool, size } };
    }
  }
  if (e.BURSTGRID_SECRET_DELIVERY === 'mmds' || e.BURSTGRID_SECRET_DELIVERY === 'cmdline') {
    cfg.worker = { ...cfg.worker, secretDelivery: e.BURSTGRID_SECRET_DELIVERY };
  }
  if (e.BURSTGRID_REPO_CONCURRENCY) {
    const limit = parseInt(e.BURSTGRID_REPO_CONCURRENCY, 10);
    if (!isNaN(limit) && limit > 0) {
      cfg.scheduler = { ...cfg.scheduler, defaultRepoConcurrency: limit };
    }
  }
  if (e.BURSTGRID_MAX_PACK_UTILIZATION) {
    const utilization = Number(e.BURSTGRID_MAX_PACK_UTILIZATION);
    if (Number.isFinite(utilization) && utilization > 0 && utilization <= 1) {
      cfg.scheduler = { ...cfg.scheduler, maxPackUtilization: utilization };
    }
  }
  if (e.BURSTGRID_MAX_JOBS_PER_WORKER) {
    const maxJobs = parseInt(e.BURSTGRID_MAX_JOBS_PER_WORKER, 10);
    if (!isNaN(maxJobs) && maxJobs > 0) {
      cfg.scheduler = { ...cfg.scheduler, maxActiveJobsPerWorker: maxJobs };
    }
  }

  return cfg;
}
