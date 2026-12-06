import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CredentialsServer, mintCredentialsToken, CREDENTIALS_PATH, type StsLike } from '../credentials-server.js';
import { mintCacheToken } from '../cache-server.js';

vi.mock('../../telemetry/index.js', () => ({ logEvent: vi.fn() }));

const SECRET = 'worker-secret';
const REPO = 'https://github.com/Acme/App';

function makeServer(expiresInMs = 3_600_000) {
  const assumeRole = vi.fn<StsLike['assumeRole']>().mockImplementation(async ({ sessionName }) => ({
    AccessKeyId: 'AKIA', SecretAccessKey: 'secret', Token: `tok-${sessionName}`,
    Expiration: new Date(Date.now() + expiresInMs).toISOString(),
  }));
  const server = new CredentialsServer({ workerToken: SECRET, roleArn: 'arn:aws:iam::1:role/guest', sts: { assumeRole } });
  return { server, assumeRole };
}

describe('CredentialsServer', () => {
  let ctx: ReturnType<typeof makeServer>;
  beforeEach(() => { ctx = makeServer(); });

  it('returns ECS-format credentials for a valid repo token and names the session after the repo', async () => {
    const res = await ctx.server.respond('GET', CREDENTIALS_PATH, mintCredentialsToken(SECRET, REPO));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ AccessKeyId: 'AKIA', SecretAccessKey: 'secret', Token: 'tok-burstgrid-acme-app' });
    expect(ctx.assumeRole.mock.calls[0][0]).toMatchObject({ roleArn: 'arn:aws:iam::1:role/guest', sessionName: 'burstgrid-acme-app' });
  });

  it('rejects missing, raw worker, and cache tokens', async () => {
    for (const auth of [undefined, SECRET, mintCacheToken(SECRET, REPO)]) {
      expect((await ctx.server.respond('GET', CREDENTIALS_PATH, auth)).status).toBe(401);
    }
    expect(ctx.assumeRole).not.toHaveBeenCalled();
  });

  it('caches per repo and refreshes near expiry', async () => {
    const token = mintCredentialsToken(SECRET, REPO);
    await ctx.server.respond('GET', CREDENTIALS_PATH, token);
    await ctx.server.respond('GET', CREDENTIALS_PATH, token);
    expect(ctx.assumeRole).toHaveBeenCalledTimes(1);
    await ctx.server.respond('GET', CREDENTIALS_PATH, mintCredentialsToken(SECRET, 'https://github.com/acme/other'));
    expect(ctx.assumeRole).toHaveBeenCalledTimes(2);

    const soon = makeServer(60_000); // inside the refresh margin
    await soon.server.respond('GET', CREDENTIALS_PATH, token);
    await soon.server.respond('GET', CREDENTIALS_PATH, token);
    expect(soon.assumeRole).toHaveBeenCalledTimes(2);
  });

  it('returns 502 without leaking the STS error', async () => {
    ctx.assumeRole.mockRejectedValueOnce(new Error('AccessDenied: arn:aws:iam::1:role/guest'));
    const res = await ctx.server.respond('GET', CREDENTIALS_PATH, mintCredentialsToken(SECRET, REPO));
    expect(res.status).toBe(502);
    expect(JSON.stringify(res.body)).not.toContain('AccessDenied');
  });

  it('404s other paths', async () => {
    expect((await ctx.server.respond('GET', '/other', mintCredentialsToken(SECRET, REPO))).status).toBe(404);
  });
});
