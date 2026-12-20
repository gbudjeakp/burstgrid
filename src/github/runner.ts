import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { App } from '@octokit/app';
import { Octokit } from '@octokit/core';
import { logEvent, recordGithubRateLimit, recordGithubRateLimitExceeded } from '../telemetry/index.js';

// Overridable so a local GitHub-compatible emulator (e.g. vercel-labs/emulate) can stand in for
// api.github.com in dev — production always leaves this unset and talks to real GitHub.
const GITHUB_API_URL = process.env.GITHUB_API_URL ?? 'https://api.github.com';
const CustomOctokit = Octokit.defaults({ baseUrl: GITHUB_API_URL });

export class CircuitOpenError extends Error {
  readonly isCircuitOpen = true;
  constructor() { super('GitHub API circuit breaker is open — request rejected until cooldown expires'); }
}

/** Thrown instead of a generic Error when GitHub rejects a call for exceeding a rate limit. */
export class RateLimitError extends Error {
  readonly isRateLimit = true;
  constructor(readonly resetAt: number, readonly kind: 'primary' | 'secondary') {
    super(`GitHub API ${kind} rate limit exceeded, resets at ${new Date(resetAt * 1000).toISOString()}`);
  }
}

type HeaderSource = Headers | Record<string, string | number | undefined> | undefined;

function header(headers: HeaderSource, key: string): string | undefined {
  if (!headers) return undefined;
  if (headers instanceof Headers) return headers.get(key) ?? undefined;
  const value = headers[key];
  return value === undefined ? undefined : String(value);
}

/** Warn in logs once quota drops below this fraction of the window's total limit. */
const RATE_LIMIT_WARN_RATIO = 0.1;

/** Samples x-ratelimit-* headers off every GitHub response (success or failure) and exports them as gauges. */
function trackRateLimit(owner: string, headers: HeaderSource): void {
  const remaining = header(headers, 'x-ratelimit-remaining');
  const limit = header(headers, 'x-ratelimit-limit');
  if (remaining === undefined || limit === undefined) return;
  const remainingNum = Number(remaining);
  const limitNum = Number(limit);
  recordGithubRateLimit(owner, remainingNum, limitNum);
  if (limitNum > 0 && remainingNum / limitNum < RATE_LIMIT_WARN_RATIO) {
    logEvent('github', 'warn', `${owner}: GitHub API quota at ${remainingNum}/${limitNum} remaining`);
  }
}

/** Distinguishes a primary (quota exhausted) or secondary (abuse detection) rate limit from a plain error response. */
function rateLimitFromResponse(owner: string, status: number, headers: HeaderSource): RateLimitError | null {
  if (status !== 403 && status !== 429) return null;
  const remaining = header(headers, 'x-ratelimit-remaining');
  if (remaining === '0') {
    const resetAt = Number(header(headers, 'x-ratelimit-reset') ?? 0);
    recordGithubRateLimitExceeded(owner, 'primary');
    return new RateLimitError(resetAt, 'primary');
  }
  const retryAfter = header(headers, 'retry-after');
  if (retryAfter !== undefined) {
    const resetAt = Math.floor(Date.now() / 1000) + Number(retryAfter);
    recordGithubRateLimitExceeded(owner, 'secondary');
    return new RateLimitError(resetAt, 'secondary');
  }
  return null;
}

/** Converts an octokit RequestError into a RateLimitError when its response is rate-limit-shaped, otherwise passes it through. */
function toRateLimitError(owner: string, err: unknown): unknown {
  const e = err as { status?: number; response?: { headers?: Record<string, string | undefined> } };
  if (typeof e.status === 'number' && e.response?.headers) {
    trackRateLimit(owner, e.response.headers);
    return rateLimitFromResponse(owner, e.status, e.response.headers) ?? err;
  }
  return err;
}

class CircuitBreaker {
  private failures = 0;
  private openUntil = 0;

  constructor(
    private readonly threshold = 5,
    private readonly cooldownMs = 30_000,
    private readonly onError?: (err: unknown) => void,
  ) {}

  async execute<T>(fn: () => Promise<T>): Promise<T> {
    if (Date.now() < this.openUntil) throw new CircuitOpenError();
    try {
      const result = await fn();
      this.failures = 0; // reset on success (handles half-open recovery)
      return result;
    } catch (err) {
      this.onError?.(err);
      if (!(err instanceof CircuitOpenError)) {
        this.failures++;
        if (this.failures >= this.threshold) {
          this.openUntil = Date.now() + this.cooldownMs;
          logEvent('circuit-breaker', 'error', `GitHub API opened after ${this.failures} failures, cooldown ${this.cooldownMs}ms`);
        }
      }
      throw err;
    }
  }
}

async function withRetry<T>(fn: () => Promise<T>, attempts = 3, baseMs = 500): Promise<T> {
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      // A rate limit won't clear within a backoff window — retrying just burns more of the same quota.
      if (err instanceof RateLimitError || i === attempts) throw err;
      await new Promise(r => setTimeout(r, baseMs * 2 ** (i - 1) + Math.random() * 100));
    }
  }
  throw new Error('unreachable');
}

export type RunnerScope = 'repo' | 'org';

export interface RunnerToken { token: string; expiresAt: number; runnerUrl: string }

/** What a job needs to get a just-in-time runner. */
export interface JitRequest { id: string; owner: string; repo: string; labels: string[] }

/**
 * GitHub allows 900 points a minute and a POST costs 5, so 180 of these calls. Stay under it to leave room
 * for everything else; jobs over the budget register with a token instead.
 */
export const JIT_PER_MINUTE = 150;
/** Below this share of hourly quota, stop spending a call per job. */
const JIT_MIN_QUOTA = 0.2;
const JIT_TIMEOUT_MS = 3_000;
const JIT_BACKOFF_MS = 60_000;
const JIT_MAX_LABELS = 100;

/** GitHub registration tokens last an hour and can register any number of runners. */
const TOKEN_LIFETIME_MS = 60 * 60_000;
/** Cached tokens are replaced while they still have this long left, so queued jobs rarely outlive theirs. */
const TOKEN_REFRESH_MS = 20 * 60_000;
const PAGE_SIZE = 100;
const MAX_PAGES = 10;

export class AppClient {
  private readonly app: App | null;
  private readonly token: string | null;
  private readonly breaker = new CircuitBreaker(5, 30_000, err => this.noteError(err));
  private scope: RunnerScope = 'repo';
  private quotaRatio = 1;
  private blockedUntil = 0;
  private jitCalls: number[] = [];
  private jitBlockedUntil = 0;
  private runnerGroupId = 1;
  private readonly runnerTokens = new Map<string, RunnerToken>();
  private readonly tokenRequests = new Map<string, Promise<RunnerToken>>();
  private readonly installations = new Map<string, number>();

  private constructor(app: App | null, token: string | null, /** Same on every replica. */ readonly id: string) {
    this.app = app;
    this.token = token;
  }

  static fromGitHubApp(appId: number, privateKeyPath: string): AppClient {
    const privateKey = fs.readFileSync(privateKeyPath, 'utf8');
    return new AppClient(new App({ appId, privateKey, Octokit: CustomOctokit }), null, `app-${appId}`);
  }

  /** Read PEM from env var directly — avoids writing a temp file from Secrets Manager/SSM. */
  static fromGitHubAppKey(appId: number, privateKey: string): AppClient {
    return new AppClient(new App({ appId, privateKey, Octokit: CustomOctokit }), null, `app-${appId}`);
  }

  /** For local dev with a PAT — skips GitHub App auth entirely. */
  static fromToken(token: string): AppClient {
    return new AppClient(null, token, `token-${createHash('sha256').update(token).digest('hex').slice(0, 12)}`);
  }

  private trackQuota(owner: string, headers: HeaderSource): void {
    trackRateLimit(owner, headers);
    const remaining = Number(header(headers, 'x-ratelimit-remaining'));
    const limit = Number(header(headers, 'x-ratelimit-limit'));
    if (limit > 0 && Number.isFinite(remaining)) this.quotaRatio = remaining / limit;
  }

  private noteError(err: unknown): void {
    if (err instanceof RateLimitError) this.blockedUntil = err.resetAt * 1000;
  }

  /** Share of API quota believed left (0 while rate limited). Used to spread load across Apps. */
  get availability(): number {
    if (Date.now() < this.blockedUntil) return 0;
    if (this.blockedUntil) { this.blockedUntil = 0; this.quotaRatio = 1; }
    return this.quotaRatio;
  }

  /** 'org' registers runners at organization level so any repo in the org (per runner-group policy) can use them. */
  withRunnerScope(scope: RunnerScope): this {
    this.scope = scope;
    return this;
  }

  /** Runner group for just-in-time runners. 1 is GitHub's default group. */
  withRunnerGroup(id: number): this {
    this.runnerGroupId = id;
    return this;
  }

  /** True while this App can afford a just-in-time call without starving its other calls. */
  get jitAvailable(): boolean {
    const now = Date.now();
    this.jitCalls = this.jitCalls.filter(at => at > now - 60_000);
    return now >= this.jitBlockedUntil && this.availability > JIT_MIN_QUOTA && this.jitCalls.length < JIT_PER_MINUTE;
  }

  /**
   * Registers a single-use runner and returns its ready-made config, so the VM can skip config.sh.
   * Never retried: callers fall back to a registration token, which is faster than waiting. Kept off the
   * circuit breaker so trouble here can't block the calls every job depends on.
   */
  async createJitConfig(job: JitRequest): Promise<string> {
    this.jitCalls.push(Date.now());
    const path = `${this.runnersBase(job.owner, job.repo)}/generate-jitconfig`;
    const body = {
      name: `burstgrid-${job.id}-${randomBytes(3).toString('hex')}`, // unique per attempt: a requeued job gets a second runner
      runner_group_id: this.runnerGroupId,
      labels: job.labels.slice(0, JIT_MAX_LABELS),
    };
    const signal = AbortSignal.timeout(JIT_TIMEOUT_MS);
    try {
      if (this.token) {
        const res = await fetch(`${GITHUB_API_URL}${path}`, {
          method: 'POST',
          signal,
          headers: { Authorization: `Bearer ${this.token}`, 'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        this.trackQuota(job.owner, res.headers);
        if (!res.ok) throw rateLimitFromResponse(job.owner, res.status, res.headers) ?? new Error(`GitHub API ${res.status}: ${await res.text()}`);
        return (await res.json() as { encoded_jit_config: string }).encoded_jit_config;
      }
      const octokit = await this.app!.getInstallationOctokit(await this.getInstallationId(job.owner));
      try {
        const { data, headers } = await octokit.request(`POST ${path}`, { ...body, request: { signal } });
        this.trackQuota(job.owner, headers);
        return (data as { encoded_jit_config: string }).encoded_jit_config;
      } catch (err) {
        throw toRateLimitError(job.owner, err);
      }
    } catch (err) {
      // Permission, rate-limit and outage errors all hit the next job too, so pause instead of delaying each one.
      this.jitBlockedUntil = Math.max(Date.now() + JIT_BACKOFF_MS, err instanceof RateLimitError ? err.resetAt * 1_000 : 0);
      throw err;
    }
  }

  /** URL passed to config.sh --url. */
  runnerUrl(owner: string, repo: string): string {
    return this.scope === 'org' ? `https://github.com/${owner}` : `https://github.com/${owner}/${repo}`;
  }

  /** REST path prefix for runner endpoints at the configured scope. */
  private runnersBase(owner: string, repo: string): string {
    return this.scope === 'org' ? `/orgs/${owner}/actions/runners` : `/repos/${owner}/${repo}/actions/runners`;
  }

  /**
   * A runner registration token for this repo (or its org, in org scope). Cached and shared between jobs:
   * one API call covers every job for about 40 minutes instead of one call per job.
   */
  async createRunnerToken(owner: string, repo: string): Promise<RunnerToken> {
    const key = this.runnersBase(owner, repo);
    const cached = this.runnerTokens.get(key);
    if (cached && cached.expiresAt - Date.now() > TOKEN_REFRESH_MS) return cached;

    let request = this.tokenRequests.get(key);
    if (!request) {
      request = this.breaker.execute(() => withRetry(() => this._createRunnerToken(owner, repo)))
        .then(({ token, expires_at }) => {
          const parsed = expires_at ? Date.parse(expires_at) : NaN;
          const entry = {
            token,
            expiresAt: Number.isNaN(parsed) ? Date.now() + TOKEN_LIFETIME_MS : parsed,
            runnerUrl: this.runnerUrl(owner, repo),
          };
          this.runnerTokens.set(key, entry);
          return entry;
        })
        .finally(() => this.tokenRequests.delete(key));
      this.tokenRequests.set(key, request);
    }
    return request;
  }

  async listRunners(owner: string, repo: string): Promise<Array<{ id: number; name: string; status: string }>> {
    return this.breaker.execute(() =>
      withRetry(() => this._listRunners(owner, repo)),
    );
  }

  async deleteRunner(owner: string, repo: string, runnerId: number): Promise<void> {
    return this.breaker.execute(() =>
      withRetry(() => this._deleteRunner(owner, repo, runnerId)),
    );
  }

  async listActiveRuns(owner: string, repo: string): Promise<Array<{ id: number }>> {
    return this.breaker.execute(() =>
      withRetry(() => this._listActiveRuns(owner, repo)),
    );
  }

  private async _listActiveRuns(owner: string, repo: string): Promise<Array<{ id: number }>> {
    const fetchRuns = (status: 'queued' | 'in_progress'): Promise<Array<{ id: number }>> =>
      this.getPages(owner, `/repos/${owner}/${repo}/actions/runs?status=${status}`, 'workflow_runs');
    const [queued, inProgress] = await Promise.all([fetchRuns('queued'), fetchRuns('in_progress')]);
    const seen = new Set<number>();
    return [...queued, ...inProgress].filter(r => seen.has(r.id) ? false : (seen.add(r.id), true));
  }

  /** Reads every page of a list endpoint (up to MAX_PAGES). `path` must already have a query string. */
  private async getPages<T>(owner: string, path: string, field: string): Promise<T[]> {
    const items: T[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const url = `${path}&per_page=${PAGE_SIZE}&page=${page}`;
      const data = await this.getJson(owner, url);
      const batch = (data[field] ?? []) as T[];
      items.push(...batch);
      if (batch.length < PAGE_SIZE) break;
    }
    return items;
  }

  private async getJson(owner: string, url: string): Promise<Record<string, unknown>> {
    if (this.token) {
      const res = await fetch(`${GITHUB_API_URL}${url}`, {
        headers: { Authorization: `Bearer ${this.token}`, 'X-GitHub-Api-Version': '2022-11-28' },
      });
      this.trackQuota(owner, res.headers);
      if (!res.ok) throw rateLimitFromResponse(owner, res.status, res.headers) ?? new Error(`GitHub API ${res.status}: ${await res.text()}`);
      return await res.json() as Record<string, unknown>;
    }
    const octokit = await this.app!.getInstallationOctokit(await this.getInstallationId(owner));
    try {
      const { data, headers } = await octokit.request(`GET ${url}`);
      this.trackQuota(owner, headers);
      return data as Record<string, unknown>;
    } catch (err) {
      throw toRateLimitError(owner, err);
    }
  }

  async listJobsForRun(owner: string, repo: string, runId: number): Promise<Array<{ id: number; status: string; labels: string[] }>> {
    return this.breaker.execute(() =>
      withRetry(() => this._listJobsForRun(owner, repo, runId)),
    );
  }

  private _listJobsForRun(owner: string, repo: string, runId: number): Promise<Array<{ id: number; status: string; labels: string[] }>> {
    return this.getPages(owner, `/repos/${owner}/${repo}/actions/runs/${runId}/jobs?filter=latest`, 'jobs');
  }

  private async _listRunners(owner: string, repo: string): Promise<Array<{ id: number; name: string; status: string }>> {
    if (this.token) {
      const res = await fetch(
        `${GITHUB_API_URL}${this.runnersBase(owner, repo)}?per_page=100`,
        { headers: { Authorization: `Bearer ${this.token}`, 'X-GitHub-Api-Version': '2022-11-28' } },
      );
      this.trackQuota(owner, res.headers);
      if (!res.ok) throw rateLimitFromResponse(owner, res.status, res.headers) ?? new Error(`GitHub API ${res.status}: ${await res.text()}`);
      const data = await res.json() as { runners: Array<{ id: number; name: string; status: string }> };
      return data.runners;
    }
    const installationId = await this.getInstallationId(owner);
    const octokit = await this.app!.getInstallationOctokit(installationId);
    try {
      const { data, headers } = await octokit.request(`GET ${this.runnersBase(owner, repo)}`, { per_page: 100 });
      this.trackQuota(owner, headers);
      return data.runners as Array<{ id: number; name: string; status: string }>;
    } catch (err) {
      throw toRateLimitError(owner, err);
    }
  }

  private async _deleteRunner(owner: string, repo: string, runnerId: number): Promise<void> {
    if (this.token) {
      const res = await fetch(
        `${GITHUB_API_URL}${this.runnersBase(owner, repo)}/${runnerId}`,
        { method: 'DELETE', headers: { Authorization: `Bearer ${this.token}`, 'X-GitHub-Api-Version': '2022-11-28' } },
      );
      this.trackQuota(owner, res.headers);
      if (!res.ok && res.status !== 404) throw rateLimitFromResponse(owner, res.status, res.headers) ?? new Error(`GitHub API ${res.status}: ${await res.text()}`);
      return;
    }
    const installationId = await this.getInstallationId(owner);
    const octokit = await this.app!.getInstallationOctokit(installationId);
    try {
      const { headers } = await octokit.request(`DELETE ${this.runnersBase(owner, repo)}/{runner_id}`, { runner_id: runnerId });
      this.trackQuota(owner, headers);
    } catch (err) {
      throw toRateLimitError(owner, err);
    }
  }

  private async _createRunnerToken(owner: string, repo: string): Promise<{ token: string; expires_at?: string }> {
    if (this.token) {
      return this.createRunnerTokenWithPAT(owner, repo, this.token);
    }
    const installationId = await this.getInstallationId(owner);
    const octokit = await this.app!.getInstallationOctokit(installationId);
    try {
      const { data, headers } = await octokit.request(
        `POST ${this.runnersBase(owner, repo)}/registration-token`,
      );
      this.trackQuota(owner, headers);
      return data as { token: string; expires_at?: string };
    } catch (err) {
      throw toRateLimitError(owner, err);
    }
  }

  /** Installation IDs only change when the App is reinstalled, so look each owner up once. */
  private async getInstallationId(owner: string): Promise<number> {
    const key = owner.toLowerCase();
    const cached = this.installations.get(key);
    if (cached !== undefined) return cached;
    try {
      // App-level (JWT) quota, separate from the installation quota trackQuota follows.
      const { data } = await this.app!.octokit.request('GET /orgs/{org}/installation', { org: owner });
      this.installations.set(key, data.id);
      return data.id;
    } catch (err) {
      throw toRateLimitError(owner, err);
    }
  }

  private async createRunnerTokenWithPAT(owner: string, repo: string, token: string): Promise<{ token: string; expires_at?: string }> {
    const res = await fetch(
      `${GITHUB_API_URL}${this.runnersBase(owner, repo)}/registration-token`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'X-GitHub-Api-Version': '2022-11-28',
        },
      },
    );
    this.trackQuota(owner, res.headers);
    if (!res.ok) throw rateLimitFromResponse(owner, res.status, res.headers) ?? new Error(`GitHub API ${res.status}: ${await res.text()}`);
    return await res.json() as { token: string; expires_at?: string };
  }
}

/** Routes GitHub API calls to per-org AppClients, falling back to a default. */
export class AppClientRegistry {
  private readonly clients = new Map<string, AppClient[]>();
  private defaults: AppClient[];
  private rr = 0;

  constructor(defaultClient: AppClient) {
    this.defaults = [defaultClient];
  }

  static fromDefault(client: AppClient): AppClientRegistry {
    return new AppClientRegistry(client);
  }

  /** Sets the client for an org, replacing any previous pool. */
  register(org: string, client: AppClient): void {
    this.clients.set(org.toLowerCase(), [client]);
  }

  /** Adds another GitHub App for an org. Each App has its own API quota, so calls spread across them. */
  addApp(org: string, client: AppClient): void {
    const key = org.toLowerCase();
    this.clients.set(key, [...(this.clients.get(key) ?? []), client]);
  }

  /** Adds another App to the default pool used for owners without their own entry. */
  registerDefault(client: AppClient): void {
    this.defaults.push(client);
  }

  /** Apps that can afford a just-in-time runner right now, most quota first. */
  jitClientsFor(owner: string): AppClient[] {
    const pool = this.clients.get(owner.toLowerCase()) ?? this.defaults;
    const start = this.rr++ % pool.length;
    return [...pool.slice(start), ...pool.slice(0, start)]
      .filter(c => c.jitAvailable)
      .sort((a, b) => b.availability - a.availability);
  }

  /**
   * Gets a just-in-time config from the first App with room for the call, or undefined if none has.
   * `claim` enforces the per-App limit across scheduler replicas.
   */
  async createJitConfig(job: JitRequest, claim?: (appId: string) => Promise<boolean>): Promise<string | undefined> {
    for (const client of this.jitClientsFor(job.owner)) {
      if (!claim || await claim(client.id)) return client.createJitConfig(job);
    }
    return undefined;
  }

  /** The App with the most quota left for this owner; round-robin among equals so load stays even. */
  clientFor(owner: string): AppClient {
    const pool = this.clients.get(owner.toLowerCase()) ?? this.defaults;
    if (pool.length === 1) return pool[0];
    const start = this.rr++ % pool.length;
    let best = pool[start];
    for (let i = 1; i < pool.length; i++) {
      const c = pool[(start + i) % pool.length];
      if (c.availability > best.availability) best = c;
    }
    return best;
  }
}
