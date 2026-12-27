import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify from 'fastify';
import { ExecutionTier } from '../../types/index.js';
import { JobQueue } from '../queue.js';
import { WorkerPool } from '../worker-pool.js';
import { registerSchedulerRoutes } from '../server.js';
import { JobMetaCache } from '../job-meta-cache.js';
import { JobSizer, MemoryUsageHistory, usageKey } from '../sizing.js';

function buildApp(workerToken = '') {
  const app = Fastify({ logger: false });
  registerSchedulerRoutes(app, new WorkerPool(), new JobQueue(), workerToken);
  return app;
}

const REG_BODY = JSON.stringify({
  workerId: 'w-1', instanceId: 'w-1', region: 'us-east-1',
  availabilityZone: 'a', totalSlots: 4, totalVcpus: 8, totalMemoryMiB: 16_384,
  capabilities: ['linux'],
});
const JSON_HEADERS = { 'Content-Type': 'application/json' };

// ─── No token configured ─────────────────────────────────────────────────────

afterEach(() => vi.unstubAllEnvs());

describe('worker auth — no token configured', () => {
  it('fails closed: rejects register when no token is set', async () => {
    const res = await buildApp('').inject({
      method: 'POST', url: '/v1/workers/register',
      headers: JSON_HEADERS, body: REG_BODY,
    });
    expect(res.statusCode).toBe(401);
  });

  it('allows register without Authorization only with BURSTGRID_INSECURE_DEV=true', async () => {
    vi.stubEnv('BURSTGRID_INSECURE_DEV', 'true');
    const res = await buildApp('').inject({
      method: 'POST', url: '/v1/workers/register',
      headers: JSON_HEADERS, body: REG_BODY,
    });
    expect(res.statusCode).toBe(200);
  });

  it('ignores BURSTGRID_INSECURE_DEV in production', async () => {
    vi.stubEnv('BURSTGRID_INSECURE_DEV', 'true');
    vi.stubEnv('NODE_ENV', 'production');
    const res = await buildApp('').inject({
      method: 'POST', url: '/v1/workers/register',
      headers: JSON_HEADERS, body: REG_BODY,
    });
    expect(res.statusCode).toBe(401);
  });

  it('does not register the job-injection route by default', async () => {
    const res = await buildApp('').inject({
      method: 'POST', url: '/v1/jobs/inject',
      headers: JSON_HEADERS, body: JSON.stringify({ owner: 'o', repo: 'r' }),
    });
    expect(res.statusCode).toBe(404);
  });
});

// ─── Token enforced ───────────────────────────────────────────────────────────

describe('worker auth — token enforced', () => {
  const TOKEN = 'correct-token-abc123';

  it('returns 401 when Authorization header is absent', async () => {
    const res = await buildApp(TOKEN).inject({
      method: 'POST', url: '/v1/workers/register',
      headers: JSON_HEADERS, body: REG_BODY,
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ error: 'unauthorized' });
  });

  it('returns 401 on wrong token', async () => {
    const res = await buildApp(TOKEN).inject({
      method: 'POST', url: '/v1/workers/register',
      headers: { ...JSON_HEADERS, Authorization: 'Bearer wrong-token' },
      body: REG_BODY,
    });
    expect(res.statusCode).toBe(401);
  });

  it('returns 401 when the scheme is not Bearer', async () => {
    const res = await buildApp(TOKEN).inject({
      method: 'POST', url: '/v1/workers/register',
      headers: { ...JSON_HEADERS, Authorization: `Basic ${TOKEN}` },
      body: REG_BODY,
    });
    expect(res.statusCode).toBe(401);
  });

  it('accepts the correct Bearer token', async () => {
    const res = await buildApp(TOKEN).inject({
      method: 'POST', url: '/v1/workers/register',
      headers: { ...JSON_HEADERS, Authorization: `Bearer ${TOKEN}` },
      body: REG_BODY,
    });
    expect(res.statusCode).toBe(200);
  });

  it('applies auth to the SSE stream endpoint too', async () => {
    const res = await buildApp(TOKEN).inject({
      method: 'GET', url: '/v1/workers/w-1/stream',
      headers: { Accept: 'text/event-stream' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('does not apply auth to /health', async () => {
    const res = await buildApp(TOKEN).inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
  });

  it('returns 401, not 500, for a non-ASCII bearer token', async () => {
    const res = await buildApp(TOKEN).inject({
      method: 'POST', url: '/v1/workers/register',
      headers: { ...JSON_HEADERS, Authorization: 'Bearer t\u00f6ken-\u2603' },
      body: REG_BODY,
    });
    expect(res.statusCode).toBe(401);
  });

  it('protects /v1/status', async () => {
    expect((await buildApp(TOKEN).inject({ method: 'GET', url: '/v1/status' })).statusCode).toBe(401);
    const ok = await buildApp(TOKEN).inject({ method: 'GET', url: '/v1/status', headers: { Authorization: `Bearer ${TOKEN}` } });
    expect(ok.statusCode).toBe(200);
  });
});

describe('input validation', () => {
  const TOKEN = 'correct-token-abc123';
  const auth = { ...JSON_HEADERS, Authorization: `Bearer ${TOKEN}` };
  const reg = (over: Record<string, unknown>) => JSON.stringify({ ...JSON.parse(REG_BODY), ...over });

  it.each([
    ['unsafe worker id', { workerId: '../../etc/passwd' }],
    ['zero slots', { totalSlots: 0 }],
    ['absurd vCPUs', { totalVcpus: 1_000_000 }],
    ['non-array capabilities', { capabilities: 'linux' }],
  ])('rejects registration with %s', async (_name, over) => {
    const res = await buildApp(TOKEN).inject({ method: 'POST', url: '/v1/workers/register', headers: auth, body: reg(over) });
    expect(res.statusCode).toBe(400);
  });

  it('stores the fleet name from registration', async () => {
    const pool = new WorkerPool();
    const app = Fastify({ logger: false });
    registerSchedulerRoutes(app, pool, new JobQueue(), TOKEN);
    await app.inject({ method: 'POST', url: '/v1/workers/register', headers: auth, body: reg({ fleet: 'metal' }) });
    expect(pool.fleetWorkerCount('metal')).toBe(1);
  });

  it('rejects unknown job statuses', async () => {
    const res = await buildApp(TOKEN).inject({
      method: 'POST', url: '/v1/jobs/j-1/status', headers: auth,
      body: JSON.stringify({ status: 'exploded', workerId: 'w-1' }),
    });
    expect(res.statusCode).toBe(400);
  });

  it('records the usage sent with a final status', async () => {
    const history = new MemoryUsageHistory();
    const cache = new JobMetaCache();
    const labels = ['self-hosted', 'burstgrid:size=auto'];
    cache.set('j-2', { owner: 'acme', repo: 'app', runId: 1, tier: ExecutionTier.Standard, labels });
    const app = Fastify({ logger: false });
    registerSchedulerRoutes(app, new WorkerPool(), new JobQueue(), TOKEN, { cache, sizer: new JobSizer(history) });
    const usage = { vcpus: 4, memoryMiB: 4_096, durationSeconds: 60, samples: 12, cpuAvg: 1, cpuP95: 1.5, cpuPeak: 2, memP95MiB: 900, memPeakMiB: 1_000, memSource: 'guest' };
    const res = await app.inject({
      method: 'POST', url: '/v1/jobs/j-2/status', headers: auth,
      body: JSON.stringify({ status: 'completed', workerId: 'w-1', usage }),
    });
    expect(res.statusCode).toBe(200);
    await vi.waitFor(async () => expect(await history.recent(usageKey('acme', 'app', labels))).toEqual([usage]));
  });

  it('rejects malformed usage', async () => {
    const res = await buildApp(TOKEN).inject({
      method: 'POST', url: '/v1/jobs/j-1/status', headers: auth,
      body: JSON.stringify({ status: 'completed', workerId: 'w-1', usage: { vcpus: -1 } }),
    });
    expect(res.statusCode).toBe(400);
  });

  it('clamps negative free-resource heartbeats instead of rejecting them', async () => {
    const res = await buildApp(TOKEN).inject({
      method: 'POST', url: '/v1/workers/w-1/heartbeat', headers: auth,
      body: JSON.stringify({ freeSlots: -1, usedSlots: 4, freeVcpus: -2, freeMemoryMiB: -1 }),
    });
    expect(res.statusCode).toBe(200);
  });
});

// ─── Spot evict ─────────────────────────────────────────────────────────────

describe('POST /v1/workers/:id/evict', () => {
  beforeEach(() => vi.stubEnv('BURSTGRID_INSECURE_DEV', 'true'));
  it('requeues inflight jobs and unregisters the worker', async () => {
    const pool = new WorkerPool();
    const queue = new JobQueue();
    const app = Fastify({ logger: false });
    registerSchedulerRoutes(app, pool, queue);

    // Register worker
    await app.inject({
      method: 'POST', url: '/v1/workers/register',
      headers: JSON_HEADERS, body: REG_BODY,
    });

    // Simulate a tracked inflight job
    const job = {
      id: 'j-1', owner: 'o', repo: 'r', runId: 1,
      labels: ['linux'], tier: ExecutionTier.Standard, queuedAt: new Date(), runnerToken: 't',
    };
    pool.trackJob('w-1', job);

    const res = await app.inject({ method: 'POST', url: '/v1/workers/w-1/evict', headers: JSON_HEADERS, body: '{}' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ requeued: 1 });
    expect(queue.depth).toBe(1);
    expect(pool.hasWorker('w-1')).toBe(false);
  });

  it('returns requeued: 0 and unregisters when no inflight jobs', async () => {
    const pool = new WorkerPool();
    const app = Fastify({ logger: false });
    registerSchedulerRoutes(app, pool, new JobQueue());
    await app.inject({ method: 'POST', url: '/v1/workers/register', headers: JSON_HEADERS, body: REG_BODY });

    const res = await app.inject({ method: 'POST', url: '/v1/workers/w-1/evict', headers: JSON_HEADERS, body: '{}' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ requeued: 0 });
    expect(pool.hasWorker('w-1')).toBe(false);
  });
});

// ─── Health / readiness endpoints ────────────────────────────────────────────

describe('health and readiness', () => {
  it('/health/live always returns 200', async () => {
    const app = Fastify({ logger: false });
    registerSchedulerRoutes(app, new WorkerPool(), new JobQueue(), '', { isDraining: () => true });
    const res = await app.inject({ method: 'GET', url: '/health/live' });
    expect(res.statusCode).toBe(200);
  });

  it('/health/ready returns 200 when not draining', async () => {
    const app = Fastify({ logger: false });
    registerSchedulerRoutes(app, new WorkerPool(), new JobQueue(), '', { isDraining: () => false });
    const res = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ready: true });
  });

  it('/health/ready returns 503 when draining', async () => {
    const app = Fastify({ logger: false });
    registerSchedulerRoutes(app, new WorkerPool(), new JobQueue(), '', { isDraining: () => true });
    const res = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ ready: false });
  });
});
