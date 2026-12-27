import fs from 'node:fs';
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

/**
 * Why Firecracker can't run on this host, or undefined if it can. A machine without hardware
 * virtualization (an ordinary cloud VM without nested virtualization) may still have a /dev/kvm
 * node, but opening it fails, so open it rather than just checking it exists.
 */
export function kvmProblem(device = '/dev/kvm', open: (p: string) => number = p => fs.openSync(p, 'r+')): string | undefined {
  let fd: number;
  try {
    fd = open(device);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EACCES') return `no permission to open ${device}: run the worker as root or add its user to the kvm group`;
    return `${device} is not usable (${code ?? String(err)}). Firecracker needs hardware virtualization: `
      + 'a bare-metal host (EC2 *.metal, Hetzner, on-premises) or a cloud VM with nested virtualization turned on '
      + '(GCP --enable-nested-virtualization, Azure Dv3/Ev3 and newer, DigitalOcean)';
  }
  try { fs.closeSync(fd); } catch { /* ignore */ }
  return undefined;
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
