import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { JobQueue } from '../scheduler/queue.js';
import { CircuitOpenError, AppClientRegistry } from './runner.js';
import { selectTier } from '../scheduler/router.js';
import type { Job } from '../types/index.js';
import { openJobSpan } from '../telemetry/index.js';
import { markProvisioned, unmarkProvisioned, probeRunSoon } from './probe.js';
import type { Reconciler } from '../scheduler/reconciler.js';
import { insecureDevMode } from '../config/security.js';
import { debugUser } from '../scheduler/labels.js';

// Augment Fastify's request type for the rawBody plugin
declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

interface WorkflowJobEvent {
  action: string;
  workflow_job: { id: number; run_id: number; labels: string[]; conclusion?: string | null; runner_name?: string | null };
  repository: { full_name: string; name: string; owner: { login: string } };
  /** Who triggered the run. */
  sender?: { login?: string };
}

export const DEFAULT_MAX_QUEUE_DEPTH = 20_000;

export function registerWebhookRoute(
  app: FastifyInstance,
  webhookSecret: string,
  queue: JobQueue,
  ghClient: AppClientRegistry,
  maxQueueDepth = DEFAULT_MAX_QUEUE_DEPTH,
  isDraining: () => boolean = () => false,
  reconciler?: Reconciler,
): void {
  // All of GitHub's webhooks come from a handful of addresses, so a per-IP limit would drop real events.
  // The signature check below is what keeps other senders out.
  app.post<{ Body: WorkflowJobEvent }>('/webhook/github', { config: { rateLimit: false } }, async (req, reply) => {
    const sig = req.headers['x-hub-signature-256'] as string | undefined;

    if (!verifySignature(webhookSecret, sig, req.rawBody ?? Buffer.alloc(0))) {
      return reply.status(401).send({ error: 'invalid signature' });
    }

    if (req.headers['x-github-event'] !== 'workflow_job') {
      return reply.status(200).send();
    }

    const payload = req.body;
    if (payload.action === 'completed') {
      const { id, conclusion, runner_name } = payload.workflow_job ?? {};
      // Only when no runner ever picked it up. Runners are interchangeable, so a job that did run may have
      // used a sibling's runner, and the entry still queued under its ID is the one the sibling needs.
      if (conclusion === 'cancelled' && !runner_name && await queue.cancelGithubJob(id)) {
        unmarkProvisioned(id);
        req.log.info({ githubJobId: id }, 'cancelled job removed from queue');
      }
      return reply.status(200).send();
    }
    if (payload.action !== 'queued') return reply.status(200).send();

    if (!Array.isArray(payload.workflow_job?.labels) || !payload.repository?.owner?.login) {
      return reply.status(400).send({ error: 'malformed payload' });
    }

    if (!queue.accepts(payload.workflow_job.labels)) return reply.status(200).send();

    // GitHub does not redeliver on its own after a 503; the reconciler picks these jobs up later.
    if (isDraining()) {
      return reply.status(503).send({ error: 'scheduler draining, retry later' });
    }

    if (queue.depth >= maxQueueDepth) {
      return reply.status(503).send({ error: 'scheduler queue full, retry later' });
    }

    const { id: githubJobId, run_id, labels } = payload.workflow_job;
    const { owner, name: repo, full_name } = payload.repository;

    reconciler?.triggerNow(owner.login, repo);

    // Deduplicate: job may have already been provisioned via a sibling probe
    if (queue.hasGithubJob(githubJobId) || !markProvisioned(githubJobId)) {
      req.log.info({ githubJobId, repo: full_name }, 'job already provisioned via sibling probe, skipping');
      return reply.status(200).send();
    }

    const client = ghClient.clientFor(owner.login);
    let token;
    try {
      token = await client.createRunnerToken(owner.login, repo);
    } catch (err) {
      unmarkProvisioned(githubJobId);
      if (err instanceof CircuitOpenError) {
        // Circuit open = GitHub API down; the reconciler re-finds the job once it recovers
        return reply.status(503).send({ error: 'service temporarily unavailable, retry later' });
      }
      req.log.error({ err, repo: full_name }, 'runner token error');
      return reply.status(500).send({ error: 'runner token error' });
    }

    const job: Job = {
      id: crypto.randomUUID(),
      owner: owner.login,
      repo,
      runId: run_id,
      labels,
      tier: selectTier(labels),
      queuedAt: new Date(),
      runnerToken: token.token,
      tokenExpiresAt: token.expiresAt,
      runnerUrl: token.runnerUrl,
      githubJobId,
      debugUser: debugUser(labels, payload.sender?.login),
    };

    try {
      if (!await queue.enqueue(job)) return reply.status(200).send(); // another replica has it
    } catch (err) {
      unmarkProvisioned(githubJobId);
      req.log.error({ err, repo: full_name }, 'could not store job');
      return reply.status(503).send({ error: 'queue unavailable' });
    }
    openJobSpan(job.id, job.owner, job.repo, job.tier);
    req.log.info({ jobId: job.id, repo: full_name, tier: job.tier }, 'job enqueued');

    // Probe sibling jobs in the same run — GitHub often skips queued events for parallel jobs
    probeRunSoon({ owner: owner.login, repo, runId: run_id, client, queue, isDraining, maxQueueDepth });

    return reply.status(202).send();
  });
}

export function verifySignature(secret: string, sigHeader: string | undefined, body: Buffer): boolean {
  if (!secret) return insecureDevMode(); // fail closed unless BURSTGRID_INSECURE_DEV=true
  if (!sigHeader?.startsWith('sha256=')) return false;
  const expected = crypto.createHmac('sha256', secret).update(body).digest('hex');
  const actual = sigHeader.slice('sha256='.length);
  // Length check prevents RangeError from timingSafeEqual on malformed headers
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(actual));
}
