/**
 * Creates BurstGrid's GitHub App with GitHub's manifest flow: one click in the browser instead of
 * filling in the App form, copying its ID and private key, and adding a webhook by hand.
 * https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest
 */

import crypto from 'node:crypto';

export interface ManifestOptions {
  /** App name: unique across GitHub, at most 34 characters. */
  name: string;
  /** Where GitHub sends workflow_job events. */
  webhookUrl: string;
  /** Where GitHub sends the browser back with the code. */
  redirectUrl: string;
}

/** The App BurstGrid needs: runner registration (repo or org) and reading Actions runs. */
export function buildManifest(opts: ManifestOptions): Record<string, unknown> {
  return {
    name: opts.name,
    url: 'https://github.com/gbudjeakp/burstgrid',
    description: 'Self-hosted GitHub Actions runners on Firecracker microVMs.',
    public: false,
    hook_attributes: { url: opts.webhookUrl, active: true },
    redirect_url: opts.redirectUrl,
    default_events: ['workflow_job'],
    default_permissions: {
      // Registration tokens and just-in-time runner configs for repo-scoped runners.
      administration: 'write',
      // Org-scoped runners (runnerScope: org).
      organization_self_hosted_runners: 'write',
      // The reconciler lists queued runs and their jobs.
      actions: 'read',
      metadata: 'read',
    },
  };
}

/** A name like burstgrid-acme-3f9a, within GitHub's 34-character limit. */
export function appName(owner: string): string {
  const suffix = crypto.randomBytes(2).toString('hex');
  const base = owner.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 34 - 'burstgrid--'.length - suffix.length);
  return base ? `burstgrid-${base}-${suffix}` : `burstgrid-${suffix}`;
}

/** Where the manifest form is posted: the user's own settings, or an organization's. */
export function newAppUrl(org: string | undefined, state: string): string {
  const base = org ? `https://github.com/organizations/${encodeURIComponent(org)}/settings/apps/new` : 'https://github.com/settings/apps/new';
  return `${base}?state=${encodeURIComponent(state)}`;
}

/** A page that posts the manifest to GitHub as soon as it loads. */
export function redirectPage(actionUrl: string, manifest: Record<string, unknown>): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>BurstGrid: create GitHub App</title></head>
<body style="font-family: system-ui, sans-serif; margin: 4rem auto; max-width: 32rem">
<p>Taking you to GitHub to create the BurstGrid App&hellip;</p>
<form id="f" method="post" action="${esc(actionUrl)}">
<input type="hidden" name="manifest" value="${esc(JSON.stringify(manifest))}">
<button type="submit">Continue to GitHub</button>
</form>
<script>document.getElementById('f').submit()</script>
</body></html>`;
}

export interface CreatedApp {
  id: number;
  slug: string;
  pem: string;
  htmlUrl: string;
  owner: string;
}

/** Trades the one-time code GitHub returned for the App's ID and private key. */
export async function exchangeCode(code: string, fetchImpl: typeof fetch = fetch): Promise<CreatedApp> {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(code)) throw new Error('GitHub returned an invalid code');
  const res = await fetchImpl(`https://api.github.com/app-manifests/${code}/conversions`, {
    method: 'POST',
    headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`GitHub refused the App code: HTTP ${res.status} ${await res.text()}`);
  const body = await res.json() as { id: number; slug: string; pem: string; html_url: string; owner?: { login?: string } };
  return { id: body.id, slug: body.slug, pem: body.pem, htmlUrl: body.html_url, owner: body.owner?.login ?? '' };
}

/** A short-lived JWT that authenticates as the App itself. */
export function appJwt(appId: number, pem: string, now = Math.floor(Date.now() / 1000)): string {
  const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iat: now - 60, exp: now + 540, iss: String(appId) })}`;
  const signature = crypto.createSign('RSA-SHA256').update(unsigned).sign(pem).toString('base64url');
  return `${unsigned}.${signature}`;
}

/** Points the App's webhook at the scheduler, signed with the scheduler's secret. */
export async function setAppWebhook(appId: number, pem: string, url: string, secret: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  const res = await fetchImpl('https://api.github.com/app/hook/config', {
    method: 'PATCH',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${appJwt(appId, pem)}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ url, secret, content_type: 'json', insecure_ssl: '0' }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`could not set the App's webhook: HTTP ${res.status} ${await res.text()}`);
}
