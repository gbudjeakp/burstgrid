import { describe, expect, it } from 'vitest';
import { sshArgs, ssmArgs, validateTarget } from '../ssh.js';

describe('burstgrid ssh arguments', () => {
  const t = { instanceId: 'i-0123456789abcdef0', guestIp: '172.20.0.6', region: 'us-west-2' };

  it('validates the target', () => {
    expect(validateTarget(t)).toBeUndefined();
    expect(validateTarget({ ...t, instanceId: 'i-nope' })).toMatch(/instance ID/);
    expect(validateTarget({ ...t, guestIp: '172.20.0.300' })).toMatch(/IPv4/);
    expect(validateTarget({ ...t, region: 'mars; rm -rf' })).toMatch(/region/);
  });

  it('forwards a local port to the VM through its host', () => {
    expect(ssmArgs(t, 41234)).toEqual([
      'ssm', 'start-session', '--target', 'i-0123456789abcdef0',
      '--document-name', 'AWS-StartPortForwardingSessionToRemoteHost',
      '--parameters', 'host=172.20.0.6,portNumber=22,localPortNumber=41234',
      '--region', 'us-west-2',
    ]);
  });

  it('connects as root without pinning the per-VM host key', () => {
    const args = sshArgs('127.0.0.1', 41234, ['-A']);
    expect(args.slice(0, 2)).toEqual(['-p', '41234']);
    expect(args).toContain('UserKnownHostsFile=/dev/null');
    expect(args.at(-2)).toBe('-A');
    expect(args.at(-1)).toBe('root@127.0.0.1');
  });
});
