/**
 * SSH debugging for `burstgrid:debug` jobs: which keys a VM lets in, and what the guest prints so
 * someone can connect.
 *
 * Keys are the public keys on the GitHub account of whoever triggered the run (or the user named in
 * `burstgrid:debug=<user>`), plus the worker's own BURSTGRID_SSH_PUBLIC_KEY. The VM is still reachable
 * only from its worker host, so connecting also takes AWS access to that host (`burstgrid ssh` goes
 * through SSM). The keys decide who, the host decides from where.
 */

import { logEvent } from '../telemetry/index.js';
import { isGithubLogin } from '../scheduler/labels.js';

const KEY_LINE = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) [A-Za-z0-9+/]+={0,3}$/;
const MAX_KEYS = 10;
const CACHE_MS = 5 * 60_000;
const cache = new Map<string, { at: number; keys: string[] }>();

/** Public SSH keys on a GitHub account (github.com/<user>.keys). Empty on any failure. */
export async function githubKeys(login: string, fetchImpl: typeof fetch = fetch): Promise<string[]> {
  if (!isGithubLogin(login)) return [];
  const hit = cache.get(login.toLowerCase());
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.keys;
  try {
    const res = await fetchImpl(`https://github.com/${login}.keys`, { signal: AbortSignal.timeout(5_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const keys = (await res.text()).split('\n').map(l => l.trim()).filter(l => KEY_LINE.test(l)).slice(0, MAX_KEYS);
    cache.set(login.toLowerCase(), { at: Date.now(), keys });
    return keys;
  } catch (err) {
    logEvent('debug', 'warn', `could not fetch SSH keys for GitHub user ${login}`, err);
    return [];
  }
}

export interface DebugKeyOptions {
  /** From the job: undefined = not a debug job; '' = debug job with no GitHub user. */
  debugUser?: string;
  /** BURSTGRID_SSH_PUBLIC_KEY. */
  workerKey?: string;
  /** BURSTGRID_SSH_ALL_JOBS: let the worker key into every VM, not only debug jobs. */
  allJobs?: boolean;
  fetchImpl?: typeof fetch;
}

/** The authorized_keys contents for a job's VM, or undefined for no SSH at all. */
export async function debugKeys(opts: DebugKeyOptions): Promise<string | undefined> {
  const worker = opts.workerKey?.trim() ? [opts.workerKey.trim()] : [];
  if (opts.debugUser === undefined) return opts.allJobs && worker.length ? worker.join('\n') : undefined;
  const user = opts.debugUser ? await githubKeys(opts.debugUser, opts.fetchImpl) : [];
  const keys = [...new Set([...user, ...worker])];
  if (keys.length === 0) {
    logEvent('debug', 'warn', opts.debugUser
      ? `burstgrid:debug job, but GitHub user ${opts.debugUser} has no public SSH keys and the worker has none: SSH stays off`
      : 'burstgrid:debug job with no GitHub user and no BURSTGRID_SSH_PUBLIC_KEY: SSH stays off');
    return undefined;
  }
  return keys.join('\n');
}

/**
 * What the guest needs to print a connect command: `<instance-id>,<region>,<job-id>`. No spaces, so it
 * also fits on the kernel command line.
 */
export function debugTarget(instanceId: string | undefined, region: string, jobId: string): string {
  const clean = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, '');
  return [clean(instanceId ?? ''), clean(region), clean(jobId)].join(',');
}
