import crypto from 'node:crypto';
import { selectTier } from '../scheduler/router.js';
import type { JobQueue } from '../scheduler/queue.js';
import type { AppClient } from './runner.js';
import type { Job } from '../types/index.js';
import type { RedisQueueBackend } from '../backends/redis.js';
import { openJobSpan, logEvent } from '../telemetry/index.js';

// Tracks GitHub job IDs we've already provisioned a runner for. Prevents double-provisioning
// when the same job arrives via both a webhook event and the reconciler.
const provisionedIds = new Map<number, number>(); // githubJobId -> expiresAt ms
const PROVISION_TTL_MS = 30 * 60 * 1000;
/** Expired entries are swept at most this often; sweeping on every call is slow at high job rates. */
const SWEEP_MS = 60_000;
let lastSweep = 0;

// With several scheduler replicas, marks are also kept in Redis. They are set when the job is queued
// (see RedisQueueBackend.enqueue); the local ones here just avoid pointless attempts.
let shared: RedisQueueBackend | undefined;
export function attachSharedProvisioning(backend: RedisQueueBackend | undefined): void {
  shared = backend;
}

// Per-run lock: collapse concurrent probes for the same run into one GitHub API call.
const reconciling = new Set<number>();
// Runs that arrived while a probe was in-flight; one follow-up pass is scheduled after unlock.
const pendingProbe = new Set<number>();

export function markProvisioned(id: number): boolean {
  const now = Date.now();
  if (now - lastSweep > SWEEP_MS || now < lastSweep) {
    lastSweep = now;
    for (const [k, exp] of provisionedIds) if (now > exp) provisionedIds.delete(k);
  }
  if ((provisionedIds.get(id) ?? 0) >= now) return false;
  provisionedIds.set(id, now + PROVISION_TTL_MS);
  return true;
}

export function unmarkProvisioned(id: number): void {
  provisionedIds.delete(id);
  void shared?.releaseProvision(id).catch(err => logEvent('probe', 'warn', `could not release job ${id}:`, err));
}

export interface ProbeOpts {
  owner: string;
  repo: string;
  runId: number;
  client: AppClient;
  queue: JobQueue;
  isDraining: () => boolean;
  maxQueueDepth: number;
}

export async function probeRun(opts: ProbeOpts): Promise<void> {
  const { owner, repo, runId, client, queue, isDraining, maxQueueDepth } = opts;

  if (reconciling.has(runId)) {
    // Lock held — schedule one follow-up probe so siblings missed during the in-flight call
    // are still provisioned once the current probe finishes.
    pendingProbe.add(runId);
    return;
  }
  reconciling.add(runId);

  try {
    let jobs: Array<{ id: number; status: string; labels: string[] }>;
    try {
      jobs = await client.listJobsForRun(owner, repo, runId);
    } catch {
      return;
    }

    const queued = jobs.filter(j => j.status === 'queued');
    let provisioned = 0;

    for (const sibling of queued) {
      if (isDraining() || queue.depth >= maxQueueDepth) break;
      // A job can wait longer than a provisioning mark lasts, so check the queue as well.
      if (!queue.accepts(sibling.labels) || queue.hasGithubJob(sibling.id)) continue;
      if (!markProvisioned(sibling.id)) continue;

      const job: Job = {
        id: crypto.randomUUID(),
        owner,
        repo,
        runId,
        labels: sibling.labels,
        tier: selectTier(sibling.labels),
        queuedAt: new Date(),
        runnerToken: '',
        githubJobId: sibling.id,
      };
      try {
        const { token, expiresAt, runnerUrl } = await client.createRunnerToken(owner, repo);
        Object.assign(job, { runnerToken: token, tokenExpiresAt: expiresAt, runnerUrl });
        if (!await queue.enqueue(job)) continue;
      } catch (err) {
        unmarkProvisioned(sibling.id);
        logEvent('probe', 'warn', `run=${runId} ${owner}/${repo}: could not provision job ${sibling.id}:`, err);
        continue;
      }
      openJobSpan(job.id, job.owner, job.repo, job.tier);
      provisioned++;
    }

    if (provisioned > 0) {
      logEvent('probe', 'info', `run=${runId} ${owner}/${repo}: provisioned ${provisioned} runner(s) for missed queued jobs`);
    }
  } finally {
    reconciling.delete(runId);
    // If sibling webhook events arrived while we held the lock, run one more pass.
    if (pendingProbe.delete(runId)) void probeRun(opts);
  }
}

/** Webhooks for one run arrive in bursts; probe the run at once, then at most this often. */
const PROBE_INTERVAL_MS = 15_000;
const recentProbes = new Map<number, { timer?: NodeJS.Timeout }>();

/** probeRun for webhook handlers: a burst of events for a run costs two probes, not one per event. */
export function probeRunSoon(opts: ProbeOpts): void {
  const recent = recentProbes.get(opts.runId);
  if (recent) {
    recent.timer ??= setTimeout(() => {
      recentProbes.delete(opts.runId);
      probeRunSoon(opts);
    }, PROBE_INTERVAL_MS).unref();
    return;
  }
  const entry: { timer?: NodeJS.Timeout } = {};
  recentProbes.set(opts.runId, entry);
  setTimeout(() => { if (!entry.timer) recentProbes.delete(opts.runId); }, PROBE_INTERVAL_MS).unref();
  void probeRun(opts);
}
