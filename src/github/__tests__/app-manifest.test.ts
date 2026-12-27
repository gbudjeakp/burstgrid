import crypto from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { appJwt, appName, buildManifest, exchangeCode, newAppUrl, redirectPage, setAppWebhook } from '../app-manifest.js';

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();

describe('GitHub App manifest', () => {
  it('asks for runner registration and workflow_job events only', () => {
    const m = buildManifest({ name: 'burstgrid-x', webhookUrl: 'https://hooks.example.com/webhook/github', redirectUrl: 'http://127.0.0.1:1/callback' });
    expect(m).toMatchObject({
      public: false,
      default_events: ['workflow_job'],
      hook_attributes: { url: 'https://hooks.example.com/webhook/github', active: true },
      default_permissions: { administration: 'write', organization_self_hosted_runners: 'write', actions: 'read', metadata: 'read' },
    });
  });

  it('makes names within GitHub\'s 34-character limit', () => {
    expect(appName('a-very-long-organization-name-indeed')).toMatch(/^burstgrid-[a-z0-9-]+-[0-9a-f]{4}$/);
    expect(appName('a-very-long-organization-name-indeed').length).toBeLessThanOrEqual(34);
    expect(appName('Acme_Inc')).toMatch(/^burstgrid-acmeinc-[0-9a-f]{4}$/);
  });

  it('posts to the user or organization settings', () => {
    expect(newAppUrl(undefined, 's1')).toBe('https://github.com/settings/apps/new?state=s1');
    expect(newAppUrl('acme', 's1')).toBe('https://github.com/organizations/acme/settings/apps/new?state=s1');
  });

  it('escapes the manifest into the form', () => {
    const html = redirectPage('https://github.com/settings/apps/new?state=s', { name: '"><script>x</script>' });
    expect(html).not.toContain('<script>x');
    expect(html).toContain('&quot;&gt;&lt;script&gt;');
  });

  it('exchanges the code for the App and its key', async () => {
    const f = vi.fn(async () => Response.json({ id: 42, slug: 'burstgrid-acme', pem, html_url: 'https://github.com/apps/burstgrid-acme', owner: { login: 'acme' } }, { status: 201 }));
    const app = await exchangeCode('abc123', f as unknown as typeof fetch);
    expect(app).toMatchObject({ id: 42, slug: 'burstgrid-acme', owner: 'acme' });
    expect(f).toHaveBeenCalledWith('https://api.github.com/app-manifests/abc123/conversions', expect.objectContaining({ method: 'POST' }));
    await expect(exchangeCode('../x', f as unknown as typeof fetch)).rejects.toThrow(/invalid code/);
  });

  it('signs a JWT GitHub accepts as the App', () => {
    const jwt = appJwt(42, pem, 1_700_000_000);
    const [h, p, sig] = jwt.split('.');
    expect(JSON.parse(Buffer.from(p, 'base64url').toString())).toEqual({ iat: 1_699_999_940, exp: 1_700_000_540, iss: '42' });
    expect(crypto.createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, Buffer.from(sig, 'base64url'))).toBe(true);
  });

  it('sets the webhook URL and secret', async () => {
    const f = vi.fn(async (_url: string, _init?: RequestInit) => new Response('{}', { status: 200 }));
    await setAppWebhook(42, pem, 'https://hooks.example.com/webhook/github', 's3cret', f as unknown as typeof fetch);
    const [url, init] = f.mock.calls[0];
    expect(url).toBe('https://api.github.com/app/hook/config');
    expect(init?.method).toBe('PATCH');
    expect(JSON.parse(String(init?.body))).toEqual({ url: 'https://hooks.example.com/webhook/github', secret: 's3cret', content_type: 'json', insecure_ssl: '0' });
  });
});
