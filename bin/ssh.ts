import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import { sshArgs, ssmArgs, validateTarget, type SshTarget } from '../src/init/ssh.js';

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

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

function portOpen(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const s = net.connect(port, '127.0.0.1');
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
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

if (spawnSync('aws', ['--version'], { stdio: 'ignore' }).error) {
  fail('the AWS CLI is not installed: https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html');
}
if (spawnSync('session-manager-plugin', ['--version'], { stdio: 'ignore' }).error) {
  fail('the Session Manager plugin is not installed: https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html');
}

const port = await freePort();
console.error(`Opening a tunnel to ${target.guestIp} through ${target.instanceId}...`);
const tunnel = spawn('aws', ssmArgs(target, port), { stdio: ['ignore', 'pipe', 'pipe'] });
let tunnelOutput = '';
tunnel.stdout.on('data', d => { tunnelOutput += d; });
tunnel.stderr.on('data', d => { tunnelOutput += d; });
let tunnelExited = false;
tunnel.on('exit', () => { tunnelExited = true; });
const closeTunnel = () => { if (!tunnelExited) tunnel.kill('SIGTERM'); };
process.on('exit', closeTunnel);

const deadline = Date.now() + 30_000;
while (!await portOpen(port)) {
  if (tunnelExited) fail(`could not open the SSM tunnel:\n${tunnelOutput.trim()}`);
  if (Date.now() > deadline) { closeTunnel(); fail(`the SSM tunnel did not open within 30s:\n${tunnelOutput.trim()}`); }
  await new Promise(r => setTimeout(r, 250));
}

const code = await runSsh('127.0.0.1', port);
closeTunnel();
process.exit(code);
