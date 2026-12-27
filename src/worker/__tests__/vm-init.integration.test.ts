import { describe, it, expect } from 'vitest';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

/**
 * Runs the real scripts/vm-init.sh in a container, with the kernel command line, metadata service, Docker
 * and the runner replaced by stubs that record what was called.
 */
const STUBS = String.raw`
bin=/usr/local/sbin; log=/out; : > $log; mkdir -p /opt/actions-runner/bin /meta
stub() { printf '#!/bin/sh\n%s\n' "$2" > "$1"; chmod +x "$1"; }
stub $bin/mount 'exit 0'
stub $bin/update-alternatives 'exit 0'
stub $bin/iptables 'exit 0'
stub $bin/ip 'echo "ip $*" >> /out; [ "$*" = "link set eth0 up" ] && touch /net-up; exit 0'
stub $bin/curl 'for u in "$@"; do :; done; [ -f /net-up ] && cat "/meta/$(basename "$u")" 2>/dev/null'
stub $bin/dockerd 'sleep 1; python3 -c "import socket; socket.socket(socket.AF_UNIX).bind(\"/var/run/docker.sock\")"; sleep 5'
stub $bin/halt 'echo halt >> /out; kill -9 $PPID'
stub /opt/actions-runner/config.sh 'echo "config docker=$(test -S /var/run/docker.sock && echo up || echo starting) $*" >> /out; touch .runner'
stub /opt/actions-runner/run.sh 'echo "run docker=$(test -S /var/run/docker.sock && echo up || echo starting) $*" >> /out'
printf 'MMDS_MODE=1 GUEST_IP=172.16.0.2 GATEWAY=172.16.0.1' > /cmdline
/usr/bin/mount --bind /cmdline /proc/cmdline
printf https://github.com/acme/app > /meta/runner-repo-url
printf linux > /meta/runner-labels
`;

async function runInit(setup: string): Promise<string[]> {
  const script = `${STUBS}\n${setup}\nsh /vm-init.sh >/log 2>&1\ncat /out`;
  const { stdout } = await promisify(execFile)('docker', [
    'run', '--rm', '--privileged', '-v', `${path.resolve('scripts/vm-init.sh')}:/vm-init.sh:ro`, 'python:3.11-slim', 'sh', '-c', script,
  ]);
  return stdout.trim().split('\n');
}

describe('vm-init.sh', () => {
  it('brings the network up before asking for metadata, then registers while Docker starts', async () => {
    const out = await runInit('(sleep 0.5; printf tok > /meta/runner-token) &');
    expect(out).toContain('ip route add 169.254.169.254/32 dev eth0');
    const config = out.find(l => l.startsWith('config'))!;
    expect(config).toContain('docker=starting');
    expect(config).toContain('--token tok');
    expect(config).toMatch(/--name burstgrid-172-16-0-2-[0-9a-f]{8} /);
    expect(out.find(l => l.startsWith('run'))).toContain('docker=up');
    expect(out.at(-1)).toBe('halt');
  }, 60_000);

  it('starts sshd for a debug job, with a fresh host key and the connect details', async () => {
    const out = await runInit([
      "stub $bin/ssh-keygen 'echo \"keygen $*\" >> /out'",
      "stub $bin/sshd 'echo \"sshd $*\" >> /out'",
      'printf tok > /meta/runner-token',
      `printf ${Buffer.from('ssh-ed25519 AAAAkey me').toString('base64')} > /meta/ssh-public-key-b64`,
      'printf i-0abc,us-west-2,job-1 > /meta/debug-target',
      "stub $bin/halt 'cat /root/.ssh/authorized_keys /run/burstgrid/debug-target /run/burstgrid/guest-ip >> /out; kill -9 $PPID'",
    ].join('\n'));
    expect(out).toContain('keygen -q -t ed25519 -N  -f /etc/ssh/ssh_host_ed25519_key');
    expect(out.find(l => l.startsWith('sshd'))).toContain('PasswordAuthentication=no');
    expect(out).toEqual(expect.arrayContaining(['ssh-ed25519 AAAAkey me', 'i-0abc,us-west-2,job-1', '172.16.0.2']));
  }, 60_000);

  it('skips registration when given a just-in-time config', async () => {
    const out = await runInit('printf tok > /meta/runner-token; printf abc123 > /meta/runner-jit-config');
    expect(out.some(l => l.startsWith('config'))).toBe(false);
    expect(out).toContain('run docker=up --jitconfig abc123');
    expect(out.at(-1)).toBe('halt');
  }, 60_000);
});
