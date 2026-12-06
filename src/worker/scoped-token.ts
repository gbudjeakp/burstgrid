import crypto from 'node:crypto';

/** Scope used when a VM has no known repository. */
export const DEFAULT_SCOPE = 'unscoped';

const b64url = (v: string) => Buffer.from(v).toString('base64url');

function sign(secret: string, purpose: string, scopeB64: string): string {
  return crypto.createHmac('sha256', secret).update(`burstgrid-${purpose}-v1:${scopeB64}`).digest('base64url');
}

/** "https://github.com/Owner/Repo(.git)" -> "owner/repo". */
export function repoScope(repoUrl?: string): string {
  if (!repoUrl) return DEFAULT_SCOPE;
  return repoUrl.replace(/^https?:\/\/[^/]+\//, '').replace(/\.git$/, '').toLowerCase();
}

/**
 * Derive a credential for guest VMs from the worker secret. The `purpose` domain-separates tokens
 * (a cache token never validates as a credentials token), and the scope binds it to one repo.
 * None of these equal the scheduler Bearer token, so guest code can't use them against the scheduler.
 */
export function mintScopedToken(secret: string, purpose: string, scope: string): string {
  const scopeB64 = b64url(scope);
  return `${scopeB64}.${sign(secret, purpose, scopeB64)}`;
}

/** Returns the scope encoded in a valid token, or null if the token is invalid. */
export function verifyScopedToken(secret: string, purpose: string, token: string): string | null {
  const [scopeB64, mac, ...rest] = token.split('.');
  if (!scopeB64 || !mac || rest.length > 0) return null;
  const expected = Buffer.from(sign(secret, purpose, scopeB64));
  const given = Buffer.from(mac);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
  return Buffer.from(scopeB64, 'base64url').toString('utf-8');
}
