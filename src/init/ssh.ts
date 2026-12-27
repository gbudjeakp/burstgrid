/**
 * Argument building for `burstgrid ssh`: an SSH session into a job's VM through an SSM port forward
 * to its worker host, so no port is ever open to the internet.
 */

export interface SshTarget {
  instanceId: string;
  guestIp: string;
  region?: string;
  profile?: string;
}

const INSTANCE_ID = /^i-[0-9a-f]{8,17}$/;
const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

export function validateTarget(t: SshTarget): string | undefined {
  if (!INSTANCE_ID.test(t.instanceId)) return `"${t.instanceId}" is not an EC2 instance ID (i-0123456789abcdef0)`;
  if (!IPV4.test(t.guestIp)) return `"${t.guestIp}" is not an IPv4 address`;
  if (t.region !== undefined && !/^[a-z]{2}(-[a-z]+)+-\d$/.test(t.region)) return `"${t.region}" is not an AWS region`;
  return undefined;
}

/** `aws ssm start-session` arguments forwarding localPort to the VM's port 22, via its worker host. */
export function ssmArgs(t: SshTarget, localPort: number): string[] {
  return [
    'ssm', 'start-session',
    '--target', t.instanceId,
    '--document-name', 'AWS-StartPortForwardingSessionToRemoteHost',
    '--parameters', `host=${t.guestIp},portNumber=22,localPortNumber=${localPort}`,
    ...(t.region ? ['--region', t.region] : []),
    ...(t.profile ? ['--profile', t.profile] : []),
  ];
}

/**
 * `ssh` arguments. Host keys aren't checked: every VM makes a fresh one at boot, so there is nothing to
 * pin, and the tunnel itself is authenticated by AWS to the right host.
 */
export function sshArgs(host: string, port: number, extra: string[] = []): string[] {
  return [
    '-p', String(port),
    '-o', 'StrictHostKeyChecking=no',
    '-o', 'UserKnownHostsFile=/dev/null',
    '-o', 'LogLevel=ERROR',
    '-o', 'ServerAliveInterval=30',
    ...extra,
    `root@${host}`,
  ];
}
