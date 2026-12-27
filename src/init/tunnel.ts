/** An SSM port forward from this machine to a port on (or reachable from) an EC2 instance. */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import net from 'node:net';

export interface Tunnel {
  port: number;
  close(): void;
}

export function ssmToolsProblem(): string | undefined {
  if (spawnSync('aws', ['--version'], { stdio: 'ignore' }).error) {
    return 'the AWS CLI is not installed: https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html';
  }
  if (spawnSync('session-manager-plugin', ['--version'], { stdio: 'ignore' }).error) {
    return 'the Session Manager plugin is not installed: https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html';
  }
  return undefined;
}

export function freePort(): Promise<number> {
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

/** Starts `aws <args>` (an ssm start-session port forward to `port`) and waits until the port answers. */
export async function openTunnel(awsArgs: string[], port: number, timeoutMs = 30_000): Promise<Tunnel> {
  const child: ChildProcess = spawn('aws', awsArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout?.on('data', d => { output += d; });
  child.stderr?.on('data', d => { output += d; });
  let exited = false;
  child.on('exit', () => { exited = true; });
  const close = () => { if (!exited) child.kill('SIGTERM'); };
  process.on('exit', close);

  const deadline = Date.now() + timeoutMs;
  while (!await portOpen(port)) {
    if (exited) throw new Error(`could not open the SSM tunnel:\n${output.trim()}`);
    if (Date.now() > deadline) { close(); throw new Error(`the SSM tunnel did not open within ${timeoutMs / 1000}s:\n${output.trim()}`); }
    await new Promise(r => setTimeout(r, 250));
  }
  return { port, close };
}
