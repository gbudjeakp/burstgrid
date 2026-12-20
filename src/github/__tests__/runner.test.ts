import { describe, it, expect, vi, afterEach } from 'vitest';
import { AppClient, AppClientRegistry, RateLimitError } from '../runner.js';

vi.mock('../../telemetry/index.js', () => ({
  logEvent: vi.fn(),
  recordGithubRateLimit: vi.fn(),
  recordGithubRateLimitExceeded: vi.fn(),
}));

function mockClient(label = 'default'): AppClient {
  return { createRunnerToken: vi.fn().mockResolvedValue(`token-${label}`) } as unknown as AppClient;
}

function mockResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  } as unknown as Response;
}

describe('AppClientRegistry', () => {
  describe('fromDefault', () => {
    it('returns the default client for any owner', () => {
      const def = mockClient('default');
      const registry = AppClientRegistry.fromDefault(def);
      expect(registry.clientFor('acme')).toBe(def);
      expect(registry.clientFor('other-org')).toBe(def);
    });
  });

  describe('register + clientFor', () => {
    it('routes to the registered client for that org', () => {
      const def = mockClient('default');
      const acmeClient = mockClient('acme');
      const registry = AppClientRegistry.fromDefault(def);
      registry.register('acme', acmeClient);
      expect(registry.clientFor('acme')).toBe(acmeClient);
    });

    it('falls back to default for unregistered orgs', () => {
      const def = mockClient('default');
      const registry = AppClientRegistry.fromDefault(def);
      registry.register('acme', mockClient('acme'));
      expect(registry.clientFor('unknown-org')).toBe(def);
    });

    it('matches case-insensitively', () => {
      const def = mockClient('default');
      const acmeClient = mockClient('acme');
      const registry = AppClientRegistry.fromDefault(def);
      registry.register('Acme', acmeClient);
      expect(registry.clientFor('ACME')).toBe(acmeClient);
      expect(registry.clientFor('acme')).toBe(acmeClient);
      expect(registry.clientFor('Acme')).toBe(acmeClient);
    });

    it('supports multiple independent orgs', () => {
      const def = mockClient('default');
      const clientA = mockClient('a');
      const clientB = mockClient('b');
      const registry = AppClientRegistry.fromDefault(def);
      registry.register('org-a', clientA);
      registry.register('org-b', clientB);
      expect(registry.clientFor('org-a')).toBe(clientA);
      expect(registry.clientFor('org-b')).toBe(clientB);
      expect(registry.clientFor('org-c')).toBe(def);
    });

    it('overwrites a previously registered org', () => {
      const def = mockClient('default');
      const first = mockClient('first');
      const second = mockClient('second');
      const registry = AppClientRegistry.fromDefault(def);
      registry.register('acme', first);
      registry.register('acme', second);
      expect(registry.clientFor('acme')).toBe(second);
    });
  });
});

describe('AppClient rate limit handling (PAT mode)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('reports remaining/limit from response headers on a successful call', async () => {
    const { recordGithubRateLimit } = await import('../../telemetry/index.js');
    const fetchMock = vi.fn().mockResolvedValue(
      mockResponse(201, { token: 'tok-123' }, { 'x-ratelimit-remaining': '4999', 'x-ratelimit-limit': '5000' }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const client = AppClient.fromToken('pat-abc');
    const { token } = await client.createRunnerToken('acme', 'repo');

    expect(token).toBe('tok-123');
    expect(recordGithubRateLimit).toHaveBeenCalledWith('acme', 4999, 5000);
  });

  it('throws a primary RateLimitError and does not retry once quota is exhausted', async () => {
    const { recordGithubRateLimitExceeded } = await import('../../telemetry/index.js');
    const fetchMock = vi.fn().mockResolvedValue(
      mockResponse(403, { message: 'rate limit exceeded' }, {
        'x-ratelimit-remaining': '0',
        'x-ratelimit-limit': '5000',
        'x-ratelimit-reset': '1700000000',
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const client = AppClient.fromToken('pat-abc');
    const err: unknown = await client.createRunnerToken('acme', 'repo').catch(e => e);

    expect(err).toBeInstanceOf(RateLimitError);
    expect((err as RateLimitError).kind).toBe('primary');
    expect((err as RateLimitError).resetAt).toBe(1_700_000_000);
    expect(fetchMock).toHaveBeenCalledTimes(1); // RateLimitError skips the retry loop — no point burning more quota
    expect(recordGithubRateLimitExceeded).toHaveBeenCalledWith('acme', 'primary');
  });

  it('throws a secondary RateLimitError when retry-after is present without remaining=0', async () => {
    const { recordGithubRateLimitExceeded } = await import('../../telemetry/index.js');
    const fetchMock = vi.fn().mockResolvedValue(
      mockResponse(403, { message: 'secondary rate limit' }, {
        'x-ratelimit-remaining': '100',
        'x-ratelimit-limit': '5000',
        'retry-after': '30',
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const client = AppClient.fromToken('pat-abc');
    const err: unknown = await client.createRunnerToken('acme', 'repo').catch(e => e);

    expect(err).toBeInstanceOf(RateLimitError);
    expect((err as RateLimitError).kind).toBe('secondary');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(recordGithubRateLimitExceeded).toHaveBeenCalledWith('acme', 'secondary');
  });

  it('retries a plain 500 up to the normal attempt count', async () => {
    const fetchMock = vi.fn().mockResolvedValue(mockResponse(500, { message: 'boom' }));
    vi.stubGlobal('fetch', fetchMock);

    const client = AppClient.fromToken('pat-abc');
    await expect(client.createRunnerToken('acme', 'repo')).rejects.toThrow('GitHub API 500');
    expect(fetchMock).toHaveBeenCalledTimes(3); // unrelated failures still get the normal retry budget
  });
});

describe('AppClientRegistry multi-App pool', () => {
  afterEach(() => vi.restoreAllMocks());

  it('routes away from an App that hit its rate limit', async () => {
    const limited = AppClient.fromToken('a');
    const healthy = AppClient.fromToken('b');
    const reset = String(Math.floor(Date.now() / 1000) + 600);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      mockResponse(403, { message: 'rate limit exceeded' }, { 'x-ratelimit-remaining': '0', 'x-ratelimit-limit': '5000', 'x-ratelimit-reset': reset }),
    ));
    await limited.createRunnerToken('acme', 'r').catch(() => undefined);
    expect(limited.availability).toBe(0);

    const registry = AppClientRegistry.fromDefault(AppClient.fromToken('default'));
    registry.register('acme', limited);
    registry.addApp('acme', healthy);
    for (let i = 0; i < 4; i++) expect(registry.clientFor('acme')).toBe(healthy);
  });

  it('round-robins across Apps with equal quota', () => {
    const a = AppClient.fromToken('a');
    const b = AppClient.fromToken('b');
    const registry = AppClientRegistry.fromDefault(a);
    registry.registerDefault(b);
    const seen = new Set([registry.clientFor('x'), registry.clientFor('x')]);
    expect(seen.size).toBe(2);
  });
});

describe('AppClient org runner scope (PAT mode)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('defaults to repo-level registration and URL', async () => {
    const fetchMock = vi.fn().mockResolvedValue(mockResponse(201, { token: 't' }, { 'x-ratelimit-remaining': '10', 'x-ratelimit-limit': '5000' }));
    vi.stubGlobal('fetch', fetchMock);
    const client = AppClient.fromToken('pat');
    await client.createRunnerToken('acme', 'app');
    expect(fetchMock.mock.calls[0][0]).toContain('/repos/acme/app/actions/runners/registration-token');
    expect(client.runnerUrl('acme', 'app')).toBe('https://github.com/acme/app');
  });

  it('uses the org endpoint and org URL when scope is org', async () => {
    const fetchMock = vi.fn().mockResolvedValue(mockResponse(201, { token: 't' }, { 'x-ratelimit-remaining': '10', 'x-ratelimit-limit': '5000' }));
    vi.stubGlobal('fetch', fetchMock);
    const client = AppClient.fromToken('pat').withRunnerScope('org');
    await client.createRunnerToken('acme', 'app');
    expect(fetchMock.mock.calls[0][0]).toContain('/orgs/acme/actions/runners/registration-token');
    expect(client.runnerUrl('acme', 'app')).toBe('https://github.com/acme');
  });
});

describe('AppClient runner token cache', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  it('shares one token between concurrent and later jobs, then renews it before it expires', async () => {
    vi.useFakeTimers();
    let n = 0;
    const fetchMock = vi.fn(async () => mockResponse(201, { token: `t${++n}`, expires_at: new Date(Date.now() + 3_600_000).toISOString() }));
    vi.stubGlobal('fetch', fetchMock);
    const client = AppClient.fromToken('pat');

    const burst = await Promise.all(Array.from({ length: 50 }, () => client.createRunnerToken('acme', 'app')));
    expect(new Set(burst.map(t => t.token))).toEqual(new Set(['t1']));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await client.createRunnerToken('acme', 'other'); // repo-scoped tokens are per repo
    expect(fetchMock).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(45 * 60_000);
    expect((await client.createRunnerToken('acme', 'app')).token).toBe('t3');
    vi.unstubAllGlobals();
  });
});

describe('just-in-time runner configs', () => {
  const job = { id: 'job-1', owner: 'acme', repo: 'app', labels: ['self-hosted', 'big'] };
  const client = (): AppClient => AppClient.fromToken('pat');
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  it('asks for a uniquely named runner with the job\'s own labels', async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => mockResponse(201, { runner: { id: 1 }, encoded_jit_config: 'cfg' }));
    vi.stubGlobal('fetch', fetchMock);
    const c = client().withRunnerGroup(7);
    expect(await c.createJitConfig(job)).toBe('cfg');
    await c.createJitConfig(job);
    expect(fetchMock.mock.calls[0][0]).toMatch(/\/repos\/acme\/app\/actions\/runners\/generate-jitconfig$/);
    const [a, b] = fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body as string));
    expect(a).toMatchObject({ runner_group_id: 7, labels: ['self-hosted', 'big'] });
    expect(a.name).toMatch(/^burstgrid-job-1-/);
    expect(a.name).not.toBe(b.name); // a requeued job must not clash with its first runner
  });

  it('pauses after a failure, without affecting registration tokens', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (url.includes('jitconfig')
      ? mockResponse(403, { message: 'Resource not accessible' })
      : mockResponse(201, { token: 'reg', expires_at: new Date(Date.now() + 3_600_000).toISOString() }))));
    const registry = AppClientRegistry.fromDefault(client());
    const [c] = registry.jitClientsFor('acme');
    await expect(c.createJitConfig(job)).rejects.toThrow('403');
    expect(registry.jitClientsFor('acme')).toEqual([]);
    expect((await c.createRunnerToken('acme', 'app')).token).toBe('reg');
    vi.advanceTimersByTime(60_001);
    expect(registry.jitClientsFor('acme')).toEqual([c]);
  });

  it('stays under the per-minute budget and spreads over extra Apps', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => mockResponse(201, { encoded_jit_config: 'cfg' })));
    const first = client();
    const registry = AppClientRegistry.fromDefault(first);
    for (let i = 0; i < 150; i++) await first.createJitConfig(job);
    expect(registry.jitClientsFor('acme')).toEqual([]);
    const second = client();
    registry.register('acme', second);
    expect(registry.jitClientsFor('acme')).toEqual([second]);
    expect(await registry.createJitConfig(job, async () => false)).toBeUndefined(); // used up by other replicas
  });
});
