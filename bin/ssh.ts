import { spawn, spawnSync } from 'node:child_process';
import { sshArgs, ssmArgs, validateTarget, type SshTarget } from '../src/init/ssh.js';
import { freePort, openTunnel, ssmToolsProblem } from '../src/init/tunnel.js';

const HELP = `
Usage: burstgrid ssh <instance-id> <guest-ip> [--region <region>] [--profile <profile>] [-- <ssh options>]
       burstgrid ssh --on-host <guest-ip>      (when you are already on the worker host)

Opens an SSH session into a job's VM. A job gets SSH when its runs-on labels include
burstgrid:debug; a burstgrid-debug step prints this exact command in the job log.

It forwards a local port to the VM through AWS Systems Manager, so it needs the AWS CLI,
the Session Manager plugin, permission to start SSM sessions on the worker host, and
one of the SSH keys on the GitHub account of whoever triggered the run.
`.trim();

const argv = process.argv.slice(2);
if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
  console.log(HELP);
  process.exit(argv.length === 0 ? 1 : 0);
}

const dashdash = argv.indexOf('--');
const own = dashdash >= 0 ? argv.slice(0, dashdash) : argv;
const extra = dashdash >= 0 ? argv.slice(dashdash + 1) : [];
const flag = (name: string) => {
  const i = own.indexOf(name);
  return i >= 0 ? own[i + 1] : undefined;
};
const valued = new Set(['--region', '--profile', '--on-host']);
const positional = own.filter((a, i) => !a.startsWith('--') && !valued.has(own[i - 1] ?? ''));

function fail(message: string): never {
  console.error(`burstgrid ssh: ${message}`);
  process.exit(1);
}

function runSsh(host: string, port: number): Promise<number> {
  if (spawnSync('ssh', ['-V'], { stdio: 'ignore' }).error) fail('ssh is not installed.');
  return new Promise(resolve => {
    const child = spawn('ssh', sshArgs(host, port, extra), { stdio: 'inherit' });
    // Ctrl-C belongs to the remote shell; ssh handles it.
    process.on('SIGINT', () => {});
    child.on('exit', code => resolve(code ?? 1));
  });
}

const onHost = flag('--on-host');
if (onHost !== undefined) {
  const problem = validateTarget({ instanceId: 'i-00000000', guestIp: onHost });
  if (problem) fail(problem);
  process.exit(await runSsh(onHost, 22));
}

if (positional.length !== 2) fail(`expected <instance-id> <guest-ip>.\n\n${HELP}`);
const target: SshTarget = { instanceId: positional[0], guestIp: positional[1], region: flag('--region'), profile: flag('--profile') };
const problem = validateTarget(target);
if (problem) fail(problem);

const toolsProblem = ssmToolsProblem();
if (toolsProblem) fail(toolsProblem);

const port = await freePort();
console.error(`Opening a tunnel to ${target.guestIp} through ${target.instanceId}...`);
let tunnel;
try {
  tunnel = await openTunnel(ssmArgs(target, port), port);
} catch (err) {
  fail((err as Error).message);
}

const code = await runSsh('127.0.0.1', port);
tunnel.close();
process.exit(code);
