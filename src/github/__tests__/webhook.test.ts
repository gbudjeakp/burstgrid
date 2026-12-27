import { describe, it, expect, vi, afterEach } from 'vitest';
import crypto from 'node:crypto';
import Fastify from 'fastify';
import { JobQueue } from '../../scheduler/queue.js';
import { registerWebhookRoute, verifySignature } from '../webhook.js';
import { AppClientRegistry } from '../runner.js';
import type { AppClient } from '../runner.js';

const SECRET = 'test-webhook-secret';
afterEach(() => vi.unstubAllEnvs());

function sign(body: string): string {
  return 'sha256=' + crypto.createHmac('sha256', SECRET).update(body).digest('hex');
}

function buildApp(secret = SECRET) {
  const app = Fastify({ logger: false });
  const queue = new JobQueue();
  const mockClient = {
    runnerUrl: (o: string, r: string) => `https://github.com/${o}/${r}`,
    createRunnerToken: vi.fn().mockResolvedValue({ token: 'runner-token-xyz', expiresAt: Date.now() + 3_600_000, runnerUrl: 'https://github.com/org/repo' }),
    // Return empty list so fire-and-forget probeRun does nothing
    listJobsForRun: vi.fn().mockResolvedValue([]),
  } as unknown as AppClient;
  const registry = AppClientRegistry.fromDefault(mockClient);

  // Mirror the content type parser in bin/scheduler.ts
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
    req.rawBody = body as Buffer;
    try { done(null, JSON.parse((body as Buffer).toString())); }
    catch (err) { done(err as Error, undefined); }
  });
  registerWebhookRoute(app, secret, queue, registry);
  return { app, queue, mockClient };
}

// Auto-incrementing ID prevents markProvisioned module state from leaking across tests
let nextWebhookJobId = 1;
function workflowJobPayload(action = 'queued') {
  return {
    action,
    workflow_job: { id: nextWebhookJobId++, run_id: 42, labels: ['self-hosted', 'linux'] },
    repository: { full_name: 'org/repo', name: 'repo', owner: { login: 'org' } },
  };
}

// ─── verifySignature unit tests ───────────────────────────────────────────────

describe('verifySignature', () => {
  it('accepts a valid signature', () => {
    const body = Buffer.from('{"action":"queued"}');
    expect(verifySignature(SECRET, sign(body.toString()), body)).toBe(true);
  });

  it('rejects a signature computed over a different body', () => {
    const signed = Buffer.from('{"action":"queued"}');
    const tampered = Buffer.from('{"action":"completed"}');
    expect(verifySignature(SECRET, sign(signed.toString()), tampered)).toBe(false);
  });

  it('rejects a missing signature header', () => {
    expect(verifySignature(SECRET, undefined, Buffer.from('body'))).toBe(false);
  });

  it('rejects a header without the sha256= prefix', () => {
    expect(verifySignature(SECRET, 'deadbeef'.repeat(8), Buffer.from('body'))).toBe(false);
  });

  it('rejects a header with wrong length (malformed hex)', () => {
    expect(verifySignature(SECRET, 'sha256=short', Buffer.from('body'))).toBe(false);
  });

  it('rejects every request when the secret is empty (fails closed)', () => {
    expect(verifySignature('', undefined, Buffer.from('body'))).toBe(false);
    expect(verifySignature('', 'sha256=' + 'a'.repeat(64), Buffer.from('body'))).toBe(false);
  });

  it('allows unsigned requests with an empty secret only in explicit dev mode', () => {
    vi.stubEnv('BURSTGRID_INSECURE_DEV', 'true');
    expect(verifySignature('', undefined, Buffer.from('body'))).toBe(true);
    vi.stubEnv('NODE_ENV', 'production');
    expect(verifySignature('', undefined, Buffer.from('body'))).toBe(false);
    vi.unstubAllEnvs();
  });
});

// ─── Webhook handler integration tests ───────────────────────────────────────

describe('POST /webhook/github', () => {
  it('enqueues a queued workflow_job and returns 202', async () => {
    const { app, queue } = buildApp();
    const body = JSON.stringify(workflowJobPayload('queued'));

    const res = await app.inject({
      method: 'POST',
      url: '/webhook/github',
      headers: {
        'x-github-event': 'workflow_job',
        'x-hub-signature-256': sign(body),
        'content-type': 'application/json',
      },
      payload: body,
    });

    expect(res.statusCode).toBe(202);
    expect(queue.depth).toBe(1);
  });

  it('lets the user who triggered a burstgrid:debug job SSH in', async () => {
    const { app, queue } = buildApp();
    const payload = workflowJobPayload('queued');
    payload.workflow_job.labels.push('burstgrid:debug');
    const body = JSON.stringify({ ...payload, sender: { login: 'octocat' } });
    const res = await app.inject({
      method: 'POST', url: '/webhook/github', payload: body,
      headers: { 'x-github-event': 'workflow_job', 'x-hub-signature-256': sign(body), 'content-type': 'application/json' },
    });
    expect(res.statusCode).toBe(202);
    expect(queue.dequeue()?.debugUser).toBe('octocat');
  });

  it('returns 401 for an invalid signature', async () => {
    const { app } = buildApp();
    const body = JSON.stringify(workflowJobPayload('queued'));

    const res = await app.inject({
      method: 'POST',
      url: '/webhook/github',
      headers: {
        'x-github-event': 'workflow_job',
        'x-hub-signature-256': 'sha256=' + 'a'.repeat(64),
        'content-type': 'application/json',
      },
      payload: body,
    });

    expect(res.statusCode).toBe(401);
  });

  it('ignores non-queued actions and returns 200', async () => {
    const { app, queue } = buildApp();
    const body = JSON.stringify(workflowJobPayload('completed'));

    const res = await app.inject({
      method: 'POST',
      url: '/webhook/github',
      headers: {
        'x-github-event': 'workflow_job',
        'x-hub-signature-256': sign(body),
        'content-type': 'application/json',
      },
      payload: body,
    });

    expect(res.statusCode).toBe(200);
    expect(queue.depth).toBe(0);
  });

  it('ignores non-workflow_job events and returns 200', async () => {
    const { app, queue } = buildApp();
    const body = JSON.stringify({ action: 'created', ref: 'main' });

    const res = await app.inject({
      method: 'POST',
      url: '/webhook/github',
      headers: {
        'x-github-event': 'push',
        'x-hub-signature-256': sign(body),
        'content-type': 'application/json',
      },
      payload: body,
    });

    expect(res.statusCode).toBe(200);
    expect(queue.depth).toBe(0);
  });

  it('calls createRunnerToken with the correct owner and repo', async () => {
    const { app, mockClient } = buildApp();
    const body = JSON.stringify(workflowJobPayload('queued'));

    await app.inject({
      method: 'POST',
      url: '/webhook/github',
      headers: {
        'x-github-event': 'workflow_job',
        'x-hub-signature-256': sign(body),
        'content-type': 'application/json',
      },
      payload: body,
    });

    expect(mockClient.createRunnerToken).toHaveBeenCalledWith('org', 'repo');
  });

  it('accepts requests when no webhook secret is configured and dev mode is explicit', async () => {
    vi.stubEnv('BURSTGRID_INSECURE_DEV', 'true');
    const { app, queue } = buildApp('');
    const body = JSON.stringify(workflowJobPayload('queued'));

    const res = await app.inject({
      method: 'POST',
      url: '/webhook/github',
      headers: {
        'x-github-event': 'workflow_job',
        'content-type': 'application/json',
      },
      payload: body,
    });

    expect(res.statusCode).toBe(202);
    expect(queue.depth).toBe(1);
  });

  it('returns 503 and does not enqueue when isDraining is true', async () => {
    const app = Fastify({ logger: false });
    const queue = new JobQueue();
    const mockClient = { createRunnerToken: vi.fn(), listJobsForRun: vi.fn().mockResolvedValue([]) } as unknown as AppClient;
    app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
      req.rawBody = body as Buffer;
      try { done(null, JSON.parse((body as Buffer).toString())); }
      catch (err) { done(err as Error, undefined); }
    });
    registerWebhookRoute(app, SECRET, queue, AppClientRegistry.fromDefault(mockClient), 500, () => true);

    const body = JSON.stringify(workflowJobPayload('queued'));
    const res = await app.inject({
      method: 'POST',
      url: '/webhook/github',
      headers: {
        'x-github-event': 'workflow_job',
        'x-hub-signature-256': sign(body),
        'content-type': 'application/json',
      },
      payload: body,
    });

    expect(res.statusCode).toBe(503);
    expect(queue.depth).toBe(0);
    expect(mockClient.createRunnerToken).not.toHaveBeenCalled();
  });

  it('returns 200 for a duplicate queued event for the same GitHub job ID', async () => {
    const { app, queue } = buildApp();
    const payload = workflowJobPayload('queued');
    const body = JSON.stringify(payload);
    const headers = {
      'x-github-event': 'workflow_job',
      'x-hub-signature-256': sign(body),
      'content-type': 'application/json',
    };

    const first  = await app.inject({ method: 'POST', url: '/webhook/github', headers, payload: body });
    // Send the exact same payload again (same workflow_job.id)
    const second = await app.inject({ method: 'POST', url: '/webhook/github', headers, payload: body });

    expect(first.statusCode).toBe(202);
    expect(second.statusCode).toBe(200);  // deduped via markProvisioned
    expect(queue.depth).toBe(1);           // only provisioned once
  });

  it('calls reconciler.triggerNow with the repo from the webhook', async () => {
    const app = Fastify({ logger: false });
    const queue = new JobQueue();
    const mockClient = {
      runnerUrl: (o: string, r: string) => `https://github.com/${o}/${r}`,
      createRunnerToken: vi.fn().mockResolvedValue({ token: 'tok', expiresAt: Date.now() + 3_600_000, runnerUrl: 'https://github.com/org/repo' }),
      listJobsForRun: vi.fn().mockResolvedValue([]),
    } as unknown as AppClient;
    const reconciler = { triggerNow: vi.fn() };
    app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
      req.rawBody = body as Buffer;
      try { done(null, JSON.parse((body as Buffer).toString())); }
      catch (err) { done(err as Error, undefined); }
    });
    registerWebhookRoute(app, SECRET, queue, AppClientRegistry.fromDefault(mockClient), 500, () => false, reconciler as any);

    const body = JSON.stringify(workflowJobPayload('queued'));
    await app.inject({
      method: 'POST',
      url: '/webhook/github',
      headers: { 'x-github-event': 'workflow_job', 'x-hub-signature-256': sign(body), 'content-type': 'application/json' },
      payload: body,
    });

    expect(reconciler.triggerNow).toHaveBeenCalledWith('org', 'repo');
  });

  it('routes to the per-org client when one is registered', async () => {
    const app = Fastify({ logger: false });
    const queue = new JobQueue();
    const defaultClient = { runnerUrl: (o: string, r: string) => `https://github.com/${o}/${r}`, createRunnerToken: vi.fn().mockResolvedValue({ token: 'default-token', expiresAt: Date.now() + 3_600_000, runnerUrl: 'https://github.com/org/repo' }), listJobsForRun: vi.fn().mockResolvedValue([]) } as unknown as AppClient;
    const orgClient = { runnerUrl: (o: string, r: string) => `https://github.com/${o}/${r}`, createRunnerToken: vi.fn().mockResolvedValue({ token: 'org-token', expiresAt: Date.now() + 3_600_000, runnerUrl: 'https://github.com/org/repo' }), listJobsForRun: vi.fn().mockResolvedValue([]) } as unknown as AppClient;
    const registry = AppClientRegistry.fromDefault(defaultClient);
    registry.register('org', orgClient);
    app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
      req.rawBody = body as Buffer;
      try { done(null, JSON.parse((body as Buffer).toString())); }
      catch (err) { done(err as Error, undefined); }
    });
    registerWebhookRoute(app, SECRET, queue, registry);

    const body = JSON.stringify(workflowJobPayload('queued'));
    const res = await app.inject({
      method: 'POST',
      url: '/webhook/github',
      headers: { 'x-github-event': 'workflow_job', 'x-hub-signature-256': sign(body), 'content-type': 'application/json' },
      payload: body,
    });

    expect(res.statusCode).toBe(202);
    expect(orgClient.createRunnerToken).toHaveBeenCalledWith('org', 'repo');
    expect(defaultClient.createRunnerToken).not.toHaveBeenCalled();
  });
});

describe('cancelled and foreign jobs', () => {
  const send = (app: ReturnType<typeof buildApp>['app'], payload: object) => {
    const body = JSON.stringify(payload);
    return app.inject({
      method: 'POST', url: '/webhook/github', payload: body,
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(body), 'x-github-event': 'workflow_job' },
    });
  };

  it('drops a queued job that was cancelled before it got a runner', async () => {
    const { app, queue } = buildApp();
    const event = workflowJobPayload();
    await send(app, event);
    expect(queue.depth).toBe(1);
    await send(app, { ...event, action: 'completed', workflow_job: { ...event.workflow_job, conclusion: 'cancelled', runner_name: null } });
    expect(queue.depth).toBe(0);
  });

  it("keeps the entry when the job ran on a sibling's runner, since the sibling now needs this one", async () => {
    const { app, queue } = buildApp();
    const event = workflowJobPayload();
    await send(app, event);
    await send(app, { ...event, action: 'completed', workflow_job: { ...event.workflow_job, conclusion: 'cancelled', runner_name: 'other' } });
    await send(app, { ...event, action: 'completed', workflow_job: { ...event.workflow_job, conclusion: 'success', runner_name: 'other' } });
    expect(queue.depth).toBe(1);
  });

  it('ignores jobs meant for GitHub-hosted runners', async () => {
    const { app, queue, mockClient } = buildApp();
    const event = workflowJobPayload();
    const res = await send(app, { ...event, workflow_job: { ...event.workflow_job, labels: ['ubuntu-latest'] } });
    expect(res.statusCode).toBe(200);
    expect(queue.depth).toBe(0);
    expect(mockClient.createRunnerToken).not.toHaveBeenCalled();
  });
});
