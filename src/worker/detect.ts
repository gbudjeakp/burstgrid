import os from 'node:os';
import { execSync } from 'node:child_process';

export type ExecFn = (cmd: string, opts: { stdio: string; timeout: number }) => Buffer | string;
export type FetchFn = (url: string, init?: RequestInit) => Promise<{ ok: boolean; text(): Promise<string> }>;

export function detectCapabilities(
  arch: string = os.arch(),
  exec: ExecFn = execSync,
): string[] {
  const caps = ['linux', arch === 'arm64' ? 'arm64' : 'x86_64'];
  try { exec('docker info --format "{{.ID}}"', { stdio: 'pipe', timeout: 3_000 }); caps.push('docker'); } catch { /* not available */ }
  try { exec('nvidia-smi --query-gpu=name --format=csv,noheader', { stdio: 'pipe', timeout: 3_000 }); caps.push('gpu', 'cuda'); } catch { /* not available */ }
  return caps;
}

/** Reads EC2 instance metadata via IMDSv2 (session token); launch templates enforce http_tokens=required. */
export async function imdsGet(path: string, fetchFn: FetchFn = globalThis.fetch): Promise<string | undefined> {
  const base = 'http://169.254.169.254/latest';
  try {
    const tokenRes = await fetchFn(`${base}/api/token`, {
      method: 'PUT',
      headers: { 'X-aws-ec2-metadata-token-ttl-seconds': '60' },
      signal: AbortSignal.timeout(1_000),
    });
    const token = tokenRes.ok ? (await tokenRes.text()).trim() : '';
    const res = await fetchFn(`${base}/meta-data/${path}`, {
      headers: token ? { 'X-aws-ec2-metadata-token': token } : {},
      signal: AbortSignal.timeout(1_000),
    });
    return res.ok ? (await res.text()).trim() : undefined;
  } catch {
    return undefined; // not on EC2
  }
}

export async function detectWorkerId(
  fetchFn: FetchFn = globalThis.fetch,
  hostname: () => string = os.hostname.bind(os),
): Promise<string> {
  return (await imdsGet('instance-id', fetchFn)) ?? hostname();
}
