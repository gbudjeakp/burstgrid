import crypto from 'node:crypto';
import { z } from 'zod';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { WorkerPool } from './worker-pool.js';
import type { JobQueue } from './queue.js';
import { selectTier } from './router.js';
import { JobStatus } from '../types/index.js';
import type { Job } from '../types/index.js';
import type { CachedJobMeta, JobMetaCache } from './job-meta-cache.js';
import type { ClusterCoordinator } from './cluster.js';
import type { IJobHistoryBackend } from '../backends/types.js';
import { recordJobOutcome, addJobSpanEvent, endJobSpan } from '../telemetry/index.js';
import { unmarkProvisioned } from '../github/probe.js';
import { insecureDevMode } from '../config/security.js';
import type { JobSizer } from './sizing.js';
import { exportToRunRight, type RunRightConfig } from './runright.js';

const MAX_RESOURCE = 16_777_216;
const workerIdSchema = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
const count = (max: number) => z.number().int().min(0).max(max);
// Free-resource counters are clamped, not rejected: a transient negative must not get a live worker reaped.
const clamped = (max: number) => z.number().int().max(max).transform(n => Math.max(0, n));

const RegistrationSchema = z.object({
  workerId: workerIdSchema,
  instanceId: z.string().max(128),
  ec2InstanceId: z.string().max(64).optional(),
  fleet: z.string().max(128).optional(),
  region: z.string().max(64),
  availabilityZone: z.string().max(64),
  totalSlots: z.number().int().min(1).max(4_096),
  totalVcpus: z.number().int().min(1).max(4_096),
  totalMemoryMiB: z.number().int().min(1).max(MAX_RESOURCE),
  capabilities: z.array(z.string().max(128)).max(64),
  jitRunners: z.boolean().optional(),
});

const HeartbeatSchema = z.object({
  freeSlots: clamped(4_096),
  usedSlots: count(4_096),
  freeVcpus: clamped(4_096),
  freeMemoryMiB: clamped(MAX_RESOURCE),
  jobIds: z.array(z.string().max(128)).max(4_096).optional(),
});

const vcpuAmount = z.number().finite().min(0).max(4_096);
const mibAmount = z.number().finite().min(0).max(MAX_RESOURCE);
const UsageSchema = z.object({
  vcpus: z.number().int().positive().max(4_096),
  memoryMiB: z.number().int().positive().max(MAX_RESOURCE),
  durationSeconds: z.number().finite().min(0).max(30 * 86_400),
  samples: z.number().int().positive().max(10_000_000),
  cpuAvg: vcpuAmount,
  cpuP95: vcpuAmount,
  cpuPeak: vcpuAmount,
  memP95MiB: mibAmount,
  memPeakMiB: mibAmount,
  memSource: z.enum(['guest', 'rss']),
});

const JobUpdateSchema = z.object({
  status: z.nativeEnum(JobStatus),
  workerId: workerIdSchema,
  error: z.string().max(4_000).optional(),
  usage: UsageSchema.optional(),
});

/** Returns a check for the worker bearer token. Always false when no token is configured. */
export function workerTokenCheck(token: string): (req: FastifyRequest) => boolean {
  if (!token) return () => false;
  // Compare fixed-length digests so neither length nor content leaks through timing.
  const digest = (s: string) => crypto.createHash('sha256').update(s).digest();
  const expected = digest(token);
  return req => {
    const auth = req.headers['authorization'] ?? '';
    return auth.startsWith('Bearer ') && crypto.timingSafeEqual(expected, digest(auth.slice(7)));
  };
}

/**
 * Returns a preHandler that enforces Bearer token auth on worker/job routes.
 * With no token configured it rejects everything, unless BURSTGRID_INSECURE_DEV=true.
 */
function makeWorkerAuth(token: string): ((req: FastifyRequest, reply: FastifyReply) => Promise<void>) | null {
  if (!token) {
    if (insecureDevMode()) return null;
    return async (req, reply) => {
      req.log.error('worker auth rejected: BURSTGRID_WORKER_TOKEN is not configured');
      await reply.status(401).send({ error: 'unauthorized' });
    };
  }
  const authorized = workerTokenCheck(token);
  return async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (!authorized(req)) {
      req.log.warn({ ip: req.ip }, 'worker auth rejected');
      await reply.status(401).send({ error: 'unauthorized' });
    }
  };
}

export function registerSchedulerRoutes(
  app: FastifyInstance,
  pool: WorkerPool,
  queue: JobQueue,
  workerToken = '',
  opts: {
    cache?: JobMetaCache; history?: IJobHistoryBackend; isDraining?: () => boolean; cluster?: ClusterCoordinator;
    /** Records finished jobs' usage for burstgrid:size=auto. */
    sizer?: JobSizer;
    /** Also sends that usage to a RunRight Platform server. */
    runright?: RunRightConfig;
  } = {},
): void {
  const { cluster } = opts;
  const workerAuth = makeWorkerAuth(workerToken);
  const preHandler = workerAuth ? [workerAuth] : [];

  app.post('/v1/workers/register', { preHandler }, async (req, reply) => {
    const parsed = RegistrationSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'invalid registration', issues: parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`) });
    }
    if (cluster) await cluster.register(parsed.data);
    else pool.register(parsed.data);
    return reply.status(200).send();
  });

  app.post<{ Params: { id: string } }>(
    '/v1/workers/:id/heartbeat',
    { preHandler },
    async (req, reply) => {
      const parsed = HeartbeatSchema.safeParse(req.body);
      if (!parsed.success || !workerIdSchema.safeParse(req.params.id).success) {
        return reply.status(400).send({ error: 'invalid heartbeat' });
      }
      const hb = { ...parsed.data, workerId: req.params.id };
      if (cluster) {
        await cluster.heartbeat(hb);
        return reply.status(200).send();
      }
      for (const job of pool.heartbeat(hb)) {
        req.log.warn({ jobId: job.id, workerId: hb.workerId }, 'job is not running on its worker, releasing it');
        pool.releaseJob(hb.workerId, job.id);
        opts.cache?.delete(job.id);
        if (!job.started) queue.requeue(job); // it never arrived
        // The reconciler provisions a new runner if GitHub still shows the job as queued.
        else if (job.githubJobId !== undefined) unmarkProvisioned(job.githubJobId);
      }
      return reply.status(200).send();
    },
  );

  // SSE stream: the scheduler pushes job assignments to workers over a persistent connection
  app.get<{ Params: { id: string } }>('/v1/workers/:id/stream', { preHandler }, async (req, reply) => {
    const workerId = req.params.id;
    if (!workerIdSchema.safeParse(workerId).success) {
      return reply.status(400).send({ error: 'invalid worker id' });
    }
    // A draining replica hands its workers over; send them to another one.
    if (cluster && opts.isDraining?.()) return reply.status(503).send({ error: 'scheduler draining' });
    if (!cluster && !pool.hasWorker(workerId)) {
      return reply.status(404).send({ error: 'worker not registered' });
    }

    const res = reply.raw;
    if (cluster && !await cluster.takeOwnership(workerId)) {
      return reply.status(404).send({ error: 'worker not registered' });
    }
    reply.hijack();
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no'); // prevents nginx from buffering SSE frames
    res.flushHeaders();

    pool.setStream(workerId, res);
    req.log.info({ workerId }, 'worker stream connected');

    const ping = setInterval(() => {
      if (res.writableEnded || res.destroyed) { clearInterval(ping); return; }
      res.write(': ping\n\n');
    }, 15_000);

    return new Promise<void>(resolve => {
      req.raw.on('close', () => {
        clearInterval(ping);
        pool.clearStream(workerId, res);
        req.log.info({ workerId }, 'worker stream disconnected');
        resolve();
      });
    });
  });

  app.post<{ Params: { id: string } }>(
    '/v1/jobs/:id/status',
    { preHandler },
    async (req, reply) => {
      const parsed = JobUpdateSchema.safeParse(req.body);
      if (!parsed.success || req.params.id.length > 128) {
        return reply.status(400).send({ error: 'invalid job update' });
      }
      const jobId = req.params.id;
      const { status, workerId, error, usage } = parsed.data;
      const isTerminal = (status as string) === 'completed' || (status as string) === 'failed';
      let meta: Omit<CachedJobMeta, 'cachedAt'> | undefined = opts.cache?.get(jobId);
      if (cluster) {
        // The job may have been dispatched by another replica, so its details come from Redis.
        if (isTerminal) meta = await cluster.finishJob(jobId, workerId) ?? meta;
        else {
          meta ??= await cluster.redis.get(jobId) ?? undefined;
          await cluster.redis.markStarted(jobId, workerId);
          await cluster.redis.publish({ op: 'running', jobId });
        }
      } else if (!isTerminal) pool.markStarted(workerId, jobId);

      req.log.info({ jobId, status, workerId, owner: meta?.owner, repo: meta?.repo, tier: meta?.tier, error }, 'job status update');
      opts.cache?.touchStatus(jobId);
      recordJobOutcome(status as string, meta?.tier ?? 'unknown', meta?.repo ?? 'unknown');
      addJobSpanEvent(jobId, status as string, { workerId, ...(error ? { error } : {}) });

      if (meta && opts.history) {
        void opts.history.record({
          jobId,
          status:    status as 'running' | 'completed' | 'failed',
          workerId,
          owner:     meta.owner,
          repo:      meta.repo,
          runId:     meta.runId,
          tier:      meta.tier,
          labels:    meta.labels,
          timestamp: new Date(),
        }).catch(err => req.log.error({ err, jobId }, 'history record error'));
      }

      if (isTerminal && usage && meta && opts.sizer) {
        const { owner, repo, runId, labels } = meta;
        void opts.sizer.record(owner, repo, labels, usage)
          .then(next => {
            req.log.info({ jobId, owner, repo, usage, nextSize: next }, 'job usage');
            if (opts.runright) {
              return exportToRunRight(opts.runright, {
                jobId, owner, repo, runId, usage, next, status: status === JobStatus.Failed ? 'failed' : 'completed',
              });
            }
          })
          .catch(err => req.log.warn({ err, jobId }, 'job usage record error'));
      }

      if (isTerminal) {
        endJobSpan(jobId, (status as string) === 'failed' ? 'error' : 'ok', error);
        opts.cache?.delete(jobId);
        pool.releaseJob(workerId, jobId);
        // Always clear on any terminal status: the runner may have picked up a job from a
        // different run, leaving this GitHub job still queued. The reconciler will re-provision
        // only if the job is genuinely still queued; no re-provision if GitHub already shows it
        // completed.
        if (meta?.githubJobId != null) {
          unmarkProvisioned(meta.githubJobId);
        }
      }

      return reply.status(200).send();
    },
  );

  // Called by the worker on spot interruption — immediately requeues inflight jobs
  // rather than waiting for the 30s heartbeat stale timeout.
  app.post<{ Params: { id: string } }>('/v1/workers/:id/evict', { preHandler }, async (req, reply) => {
    const workerId = req.params.id;
    if (!workerIdSchema.safeParse(workerId).success) return reply.status(400).send({ error: 'invalid worker id' });
    if (cluster) return reply.status(200).send({ requeued: await cluster.evict(workerId) });
    const jobs = pool.drainWorkerJobs(workerId);
    for (const job of jobs) {
      req.log.warn({ jobId: job.id, workerId }, 'evicting job to queue (spot termination)');
      queue.requeue(job);
    }
    pool.unregister(workerId);
    return reply.status(200).send({ requeued: jobs.length });
  });

  app.get('/v1/status', { preHandler }, async () => ({
    connectedWorkers: pool.connectedCount,
    totalFreeSlots: pool.totalFreeSlots,
    queuedJobs: queue.depth,
  }));

  // What burstgrid:size=auto has learned: per job, what it used last and the size it picks next.
  app.get('/v1/sizing', { preHandler }, async () => ({ jobs: await opts.sizer?.report() ?? [] }));

  app.get('/health/live',  async (_, reply) => reply.status(200).send({ ok: true }));
  app.get('/health/ready', async (_, reply) => {
    const draining = opts.isDraining?.() ?? false;
    return reply.status(draining ? 503 : 200).send({ ready: !draining });
  });
  app.get('/health', async (_, reply) => reply.status(200).send({ ok: true }));

  // Dev-only: needs BURSTGRID_INSECURE_DEV=true (never in production) and still honours worker auth when a token is set
  if (insecureDevMode()) {
    interface InjectBody { owner: string; repo: string; runId?: number; labels?: string[]; runnerToken?: string }
    app.post<{ Body: InjectBody }>('/v1/jobs/inject', { preHandler }, async (req, reply) => {
      const { owner, repo, runId = 0, labels = ['linux', 'x86_64'], runnerToken = 'dev-token' } = req.body;
      if (!owner || !repo) return reply.status(400).send({ error: 'owner and repo required' });
      const job: Job = {
        id: crypto.randomUUID(),
        owner,
        repo,
        runId,
        labels,
        tier: selectTier(labels),
        queuedAt: new Date(),
        runnerToken,
      };
      await queue.enqueue(job);
      req.log.info({ jobId: job.id, owner, repo, labels }, 'job injected (dev)');
      return reply.status(202).send({ jobId: job.id });
    });
  }
}
