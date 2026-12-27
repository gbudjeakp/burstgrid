import Fastify, { type FastifyRequest } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { JobQueue } from '../src/scheduler/queue.js';
import { WorkerPool } from '../src/scheduler/worker-pool.js';
import { Router } from '../src/scheduler/router.js';
import { registerSchedulerRoutes, workerTokenCheck } from '../src/scheduler/server.js';
import { ClusterCoordinator } from '../src/scheduler/cluster.js';
import { JobSizer, MemoryUsageHistory } from '../src/scheduler/sizing.js';
import { JIT_PER_MINUTE, AppClient, AppClientRegistry } from '../src/github/runner.js';
import { DEFAULT_MAX_QUEUE_DEPTH, registerWebhookRoute } from '../src/github/webhook.js';
import { attachSharedProvisioning, unmarkProvisioned } from '../src/github/probe.js';
import { Autoscaler, DEFAULT_MAX_SCALE_UP_JOBS, type TierFleet } from '../src/fleet/autoscaler.js';
import { loadConfig, type AppCreds } from '../src/config/index.js';
import { insecureDevMode, secretProblems } from '../src/config/security.js';
import { initTelemetry, registerSchedulerObservers, recordSchedulerStart, logEvent } from '../src/telemetry/index.js';
import { createBackends } from '../src/backends/index.js';
import { JobMetaCache } from '../src/scheduler/job-meta-cache.js';
import { JobWatchdog } from '../src/scheduler/watchdog.js';
import { awaitDrain } from '../src/scheduler/drain.js';
import { Reconciler } from '../src/scheduler/reconciler.js';
import { SpotInterruptionMonitor } from '../src/scheduler/spot-interruptions.js';
import { recordJobOutcome, addJobSpanEvent, endJobSpan } from '../src/telemetry/index.js';
import type { IJobHistoryBackend } from '../src/backends/types.js';

await initTelemetry('burstgrid-scheduler');
recordSchedulerStart();

const cfg = loadConfig();

const {
  BURSTGRID_ADDR = '0.0.0.0',
  BURSTGRID_PORT = '8080',
  BURSTGRID_WEBHOOK_SECRET = '',
  BURSTGRID_WORKER_TOKEN = '',
  BURSTGRID_MAX_QUEUE_DEPTH,
  BURSTGRID_LAUNCH_TEMPLATE_ID = '',
  BURSTGRID_SUBNET_IDS = '',
  BURSTGRID_FLEETS,
  BURSTGRID_SPOT_QUEUE_URL,
  BURSTGRID_WATCHED_REPOS = '',
  GITHUB_APP_ID,
  GITHUB_PRIVATE_KEY_PATH,
  GITHUB_PRIVATE_KEY,
  GITHUB_TOKEN,
} = process.env;

// Env vars override YAML config for backend connection strings
if (cfg.backends?.redis?.url)     process.env.BURSTGRID_REDIS_URL          ??= cfg.backends.redis.url;
if (cfg.backends?.sqs?.queueUrl)  process.env.BURSTGRID_SQS_QUEUE_URL      ??= cfg.backends.sqs.queueUrl;
if (cfg.backends?.sqs?.region)    process.env.BURSTGRID_SQS_REGION          ??= cfg.backends.sqs.region;
if (cfg.backends?.dynamodb?.tableName) process.env.BURSTGRID_DYNAMODB_TABLE ??= cfg.backends.dynamodb.tableName;
if (cfg.backends?.dynamodb?.region)    process.env.BURSTGRID_DYNAMODB_REGION??= cfg.backends.dynamodb.region;

const secretIssues = secretProblems();
if (secretIssues.length > 0) {
  if (insecureDevMode()) {
    logEvent('scheduler', 'warn', `INSECURE DEV MODE: ${secretIssues.join(' ')} Webhooks are unsigned and workers unauthenticated.`);
  } else {
    console.error(`[scheduler] refusing to start:\n${secretIssues.map(p => `  - ${p}`).join('\n')}\n` +
      'Run `pnpm burstgrid setup` (generates both secrets), or export them. For local development only: BURSTGRID_INSECURE_DEV=true.');
    process.exit(1);
  }
}

const configuredQueueDepth = Number(BURSTGRID_MAX_QUEUE_DEPTH ?? cfg.scheduler?.maxQueueDepth ?? 0);
const maxQueueDepth = configuredQueueDepth || DEFAULT_MAX_QUEUE_DEPTH;

const queue = new JobQueue();
if (cfg.scheduler?.ignoreLabels) queue.setIgnoreLabels(cfg.scheduler.ignoreLabels);
const pool  = new WorkerPool((lostJobs) => {
  for (const job of lostJobs) {
    logEvent('scheduler', 'warn', `re-queuing job ${job.id} from reaped worker`);
    queue.requeue(job);
  }
}, {
  maxPackUtilization: cfg.scheduler?.maxPackUtilization,
  maxActiveJobsPerWorker: cfg.scheduler?.maxActiveJobsPerWorker,
  labelMatching: cfg.scheduler?.labelMatching ?? 'any',
  largeJobShare: cfg.scheduler?.packing?.largeJobShare,
  maxReservedFraction: cfg.scheduler?.packing?.maxReservedFraction,
  reservationTtlMs: cfg.scheduler?.packing?.reservationTtlSec && cfg.scheduler.packing.reservationTtlSec * 1_000,
});
const router = new Router(queue, pool, {
  agingMs: cfg.scheduler?.packing?.agingSec && cfg.scheduler.packing.agingSec * 1_000,
  reserveAfterMs: cfg.scheduler?.packing?.reserveAfterSec && cfg.scheduler.packing.reserveAfterSec * 1_000,
});
const metaCache = new JobMetaCache();
let draining = false;

const backends = createBackends(queue);

// Redis makes this process one replica of a cluster; without it, it must be the only scheduler.
const cluster = backends.redis ? new ClusterCoordinator(backends.redis, pool, queue, metaCache) : undefined;

// burstgrid:size=auto sizes jobs from their usage history, shared across replicas through Redis.
const sizer = new JobSizer(backends.redis?.usageHistory() ?? new MemoryUsageHistory(), cfg.scheduler?.autoSize);
queue.setSizer(job => sizer.resolve(job));
if (backends.redis) {
  queue.attachRedis(backends.redis);
  router.attachRedis(backends.redis);
  attachSharedProvisioning(backends.redis);
}
if (backends.jobHistory)   router.attachHistory(backends.jobHistory);
router.attachJobMetaCache(metaCache);
if (cfg.scheduler?.concurrencyLimits || cfg.scheduler?.defaultRepoConcurrency) {
  router.setConcurrencyLimits(
    cfg.scheduler.concurrencyLimits ?? {},
    cfg.scheduler.defaultRepoConcurrency,
  );
}

function handleJobTimeout(jobId: string, meta: import('../src/scheduler/job-meta-cache.js').CachedJobMeta, reason: string): void {
  logEvent('watchdog', 'warn', `job ${jobId} timed out — ${reason}`);
  recordJobOutcome('timeout', meta.tier, meta.repo);
  addJobSpanEvent(jobId, 'timeout', { reason });
  endJobSpan(jobId, 'error', reason);
  void (backends.jobHistory as IJobHistoryBackend | undefined)?.record({
    jobId, status: 'failed', owner: meta.owner, repo: meta.repo,
    runId: meta.runId, tier: meta.tier, labels: meta.labels, timestamp: new Date(),
  }).catch(err => logEvent('watchdog', 'error', 'history error:', err));
  metaCache.delete(jobId);
  // Never reported in: let the reconciler provision another runner if GitHub still shows the job queued.
  if (meta.lastStatusAt === undefined && meta.githubJobId !== undefined) unmarkProvisioned(meta.githubJobId);
}

const watchdog = new JobWatchdog(metaCache, handleJobTimeout, {
  dispatchTimeoutMs: cfg.worker?.dispatchTimeoutMs,
  jobTimeoutMs:      cfg.worker?.jobTimeoutMs,
});

registerSchedulerObservers(
  () => queue.depth,
  () => pool.connectedCount,
  () => pool.totalFreeSlots,
  () => {
    let oldest = 0;
    for (const job of queue.jobs()) oldest = Math.max(oldest, Date.now() - job.queuedAt.getTime());
    return oldest / 1_000;
  },
);

const ghClient = GITHUB_TOKEN
  ? AppClient.fromToken(GITHUB_TOKEN)
  : GITHUB_PRIVATE_KEY
  ? AppClient.fromGitHubAppKey(Number(GITHUB_APP_ID), GITHUB_PRIVATE_KEY.replace(/\\n/g, '\n'))
  : AppClient.fromGitHubApp(Number(GITHUB_APP_ID), GITHUB_PRIVATE_KEY_PATH!);

const defaultScope = cfg.scheduler?.runnerScope ?? 'repo';
const runnerGroupId = cfg.scheduler?.runnerGroupId ?? 1;
ghClient.withRunnerScope(defaultScope).withRunnerGroup(runnerGroupId);
const registry = AppClientRegistry.fromDefault(ghClient);
const clientFromCreds = (creds: AppCreds, scope: 'repo' | 'org'): AppClient => {
  const key = creds.privateKeyEnv ? (process.env[creds.privateKeyEnv] ?? '').replace(/\\n/g, '\n') : null;
  const client = key
    ? AppClient.fromGitHubAppKey(creds.appId, key)
    : AppClient.fromGitHubApp(creds.appId, creds.privateKeyPath!);
  return client.withRunnerScope(scope).withRunnerGroup(runnerGroupId);
};
for (const extra of cfg.scheduler?.extraApps ?? []) registry.registerDefault(clientFromCreds(extra, defaultScope));
for (const [org, orgCfg] of Object.entries(cfg.orgs ?? {})) {
  const scope = orgCfg.runnerScope ?? defaultScope;
  registry.register(org, clientFromCreds(orgCfg, scope));
  for (const extra of orgCfg.extraApps ?? []) registry.addApp(org, clientFromCreds(extra, scope));
}

router.attachTokenSource({
  createRunnerToken: (owner, repo) => registry.clientFor(owner).createRunnerToken(owner, repo),
});

if (cfg.scheduler?.jitRunners) {
  const shared = backends.redis;
  const claim = shared && ((appId: string) => shared.takeBudget(`jit:${appId}`, JIT_PER_MINUTE, 60_000));
  router.attachJitSource(job => registry.createJitConfig(job, claim));
}

const app = Fastify({ logger: { level: 'info' } });

// Buffer the body before JSON parsing so the webhook handler can verify HMAC.
// '*' catch-all accepts any content-type; also handles form-encoded (payload=<url-json>).
function parseBodyAsJson(req: FastifyRequest, body: Buffer, done: (err: Error | null, body?: unknown) => void): void {
  req.rawBody = body;
  const str = body.toString();
  try {
    done(null, str.startsWith('payload=')
      ? JSON.parse(decodeURIComponent(str.slice('payload='.length)))
      : JSON.parse(str));
  } catch (err) { done(err as Error); }
}
app.addContentTypeParser('application/json', { parseAs: 'buffer' }, parseBodyAsJson);
app.addContentTypeParser('*', { parseAs: 'buffer' }, parseBodyAsJson);

const rl = cfg.scheduler ?? {};
const isWorker = workerTokenCheck(BURSTGRID_WORKER_TOKEN);
await app.register(rateLimit, {
  // Behind a load balancer every worker shares a few source addresses. Authenticated workers are trusted,
  // and health checks must never be limited, so this only slows down callers without a valid token.
  allowList: req => isWorker(req) || (req.url ?? '').startsWith('/health'),
  max: rl.rateLimitMax ?? 1000,
  timeWindow: rl.rateLimitWindow ?? '1 minute',
});

registerSchedulerRoutes(app, pool, queue, BURSTGRID_WORKER_TOKEN,
  { cache: metaCache, history: backends.jobHistory, isDraining: () => draining, cluster, sizer, runright: cfg.scheduler?.runright });

const reconciler = new Reconciler(
  registry, queue, () => draining, maxQueueDepth,
  BURSTGRID_WATCHED_REPOS.split(',').map(r => r.trim()).filter(Boolean),
  process.env.BURSTGRID_RECONCILE_INTERVAL_MS
    ? parseInt(process.env.BURSTGRID_RECONCILE_INTERVAL_MS, 10)
    : 120_000,
  () => cluster?.isLeader ?? true,
  (owner, repo) => cluster?.announceRepo(owner, repo),
);
cluster?.onRepoSeen((owner, repo) => reconciler.trackRepo(owner, repo));
registerWebhookRoute(app, BURSTGRID_WEBHOOK_SECRET, queue, registry, maxQueueDepth, () => draining, reconciler);

// Fleet config: BURSTGRID_FLEETS env (JSON) > burstgrid.config.yaml > legacy single-template env vars
const fleets: TierFleet[] = BURSTGRID_FLEETS
  ? JSON.parse(BURSTGRID_FLEETS) as TierFleet[]
  : cfg.autoscaler?.fleets
  ?? (BURSTGRID_LAUNCH_TEMPLATE_ID
    ? [{ name: 'default', sizeTag: '', launchTemplateId: BURSTGRID_LAUNCH_TEMPLATE_ID, subnetIds: BURSTGRID_SUBNET_IDS.split(',').filter(Boolean), maxWorkers: 50, slotsPerWorker: 8, scaleUpThreshold: 4 }]
    : []);

const maxWorkersOverride = Number(process.env.BURSTGRID_MAX_WORKERS);
if (Number.isInteger(maxWorkersOverride) && maxWorkersOverride > 0) {
  for (const f of fleets) f.maxWorkers = maxWorkersOverride;
}
for (const f of fleets.filter(f => f.maxWorkers === undefined)) {
  logEvent('scheduler', 'info', `fleet "${f.name}": no maxWorkers set — ceiling is automatic (demand + learned account quota)`);
}

const autoscalerEnabled = cfg.autoscaler?.enabled !== false;
const autoscaler = new Autoscaler(
  pool, queue, fleets,
  cfg.autoscaler?.evaluationIntervalSec ? cfg.autoscaler.evaluationIntervalSec * 1_000 : undefined,
  // An explicit queue depth has always doubled as the spend limit, so a larger one keeps its meaning.
  cfg.autoscaler?.maxScaleUpJobs ?? Math.max(DEFAULT_MAX_SCALE_UP_JOBS, configuredQueueDepth),
);
if (cluster) autoscaler.attachCluster(cluster);
// Load the shared queue and join the cluster once labels, limits and fleets are in place.
await cluster?.start();
backends.sqsPoller?.start();
if (autoscalerEnabled) {
  autoscaler.start();
  router.onCapacityNeeded(() => autoscaler.requestCapacity());
}
else logEvent('scheduler', 'info', 'autoscaler disabled via config');

const spotMonitor = BURSTGRID_SPOT_QUEUE_URL
  ? new SpotInterruptionMonitor(BURSTGRID_SPOT_QUEUE_URL, pool, queue, autoscaler, undefined, cluster)
  : null;
spotMonitor?.start();

const drainTimeoutMs = cfg.scheduler?.drainTimeoutMs ?? 5 * 60 * 1_000;

const shutdown = async () => {
  draining = true;
  logEvent('scheduler', 'info', `draining — ${queue.depth} queued, ${metaCache.size} in-flight`);
  if (cluster) {
    // The queue and running jobs live in Redis; other replicas carry on with them.
    backends.sqsPoller?.stop();
    await router.stop();
    await cluster.stop();
    pool.disconnectAll();
  } else {
    const drained = await Promise.race([
      awaitDrain(queue, metaCache).then(() => true),
      new Promise<boolean>(r => setTimeout(() => r(false), drainTimeoutMs)),
    ]);
    if (!drained) {
      logEvent('scheduler', 'warn', `drain timeout — ${queue.depth} queued, ${metaCache.size} in-flight jobs abandoned`);
    }
  }
  watchdog.stop();
  autoscaler.stop();
  spotMonitor?.stop();
  reconciler.stop();
  metaCache.destroy();
  await app.close();
  await backends.close();
  process.exit(0);
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

await app.listen({ host: BURSTGRID_ADDR, port: Number(BURSTGRID_PORT) });
reconciler.start();
