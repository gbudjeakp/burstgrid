/**
 * burstgrid sizes: what burstgrid:size=auto has learned, per job.
 *
 *   burstgrid sizes [--region <r>] [--url <scheduler url>] [--json]
 */
import { spawnSync } from 'node:child_process';
import { freePort, openTunnel, ssmToolsProblem, type Tunnel } from '../src/init/tunnel.js';
import type { SizingRow } from '../src/scheduler/sizing.js';

const HELP = `
Usage: burstgrid sizes [--region <region>] [--url <scheduler url>] [--json]

Lists each job (repo and labels) with what its last run used, measured from the host,
and the size burstgrid:size=auto picks for its next run.

The scheduler's API is only reachable inside its VPC, so by default this opens an SSM
tunnel to a scheduler instance (needs the AWS CLI and the Session Manager plugin).
--url talks to a scheduler you can reach directly. The worker token comes from
BURSTGRID_WORKER_TOKEN, else SSM /burstgrid/worker-token.
`.trim();

const args = process.argv.slice(2);
const opt = (n: string) => { const i = args.indexOf(`--${n}`); return i === -1 ? undefined : args[i + 1]; };
if (args.includes('--help') || args.includes('-h')) { console.log(HELP); process.exit(0); }
const region = opt('region') ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION;
const regionArgs = region ? ['--region', region] : [];

function fail(msg: string): never {
  console.error(`burstgrid sizes: ${msg}`);
  process.exit(1);
}

function aws(cmdArgs: string[], what: string): string {
  const r = spawnSync('aws', [...cmdArgs, ...regionArgs], { encoding: 'utf-8' });
  if (r.error) fail('the AWS CLI is not installed: https://aws.amazon.com/cli/');
  if (r.status !== 0) fail(`${what}: ${r.stderr.trim().split('\n')[0]}`);
  return r.stdout.trim();
}

const token = process.env.BURSTGRID_WORKER_TOKEN
  ?? aws(['ssm', 'get-parameter', '--name', '/burstgrid/worker-token', '--with-decryption', '--query', 'Parameter.Value', '--output', 'text'], 'could not read the worker token');

let base = opt('url')?.replace(/\/$/, '');
let tunnel: Tunnel | undefined;
if (!base) {
  const problem = ssmToolsProblem();
  if (problem) fail(`${problem} (or pass --url)`);
  const instance = aws(['ec2', 'describe-instances',
    '--filters', 'Name=tag:burstgrid:role,Values=scheduler', 'Name=instance-state-name,Values=running',
    '--query', 'Reservations[].Instances[].InstanceId | [0]', '--output', 'text'], 'could not find a scheduler instance');
  if (!instance || instance === 'None') fail('no running scheduler instance found (tag burstgrid:role=scheduler)');
  const port = await freePort();
  try {
    tunnel = await openTunnel(['ssm', 'start-session', '--target', instance, '--document-name', 'AWS-StartPortForwardingSession',
      '--parameters', `portNumber=8080,localPortNumber=${port}`, ...regionArgs], port);
  } catch (err) {
    fail((err as Error).message);
  }
  base = `http://127.0.0.1:${port}`;
}

let rows: SizingRow[];
try {
  const res = await fetch(`${base}/v1/sizing`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) fail(`the scheduler answered HTTP ${res.status}`);
  rows = (await res.json() as { jobs: SizingRow[] }).jobs;
} finally {
  tunnel?.close();
}

if (args.includes('--json')) {
  console.log(JSON.stringify(rows, null, 2));
  process.exit(0);
}
if (rows.length === 0) {
  console.log('No job usage recorded yet. It appears after jobs finish on workers running this version.');
  process.exit(0);
}

const gib = (mib: number) => `${(mib / 1024).toFixed(1)}G`;
const table = rows.map(r => ({
  job: `${r.repo} [${r.labels.filter(l => l !== 'self-hosted').join(', ')}]`,
  runs: String(r.runs),
  last: `${r.last.vcpus}cpu/${gib(r.last.memoryMiB)}`,
  used: `${r.last.cpuP95}cpu/${gib(r.last.memP95MiB)}${r.last.memSource === 'rss' ? '*' : ''}`,
  next: `${r.next.size}${r.next.family === 'general' ? '' : `/${r.next.family}`} (${r.next.vcpus}cpu/${gib(r.next.memoryMiB)})`,
}));
const head = { job: 'JOB', runs: 'RUNS', last: 'LAST VM', used: 'USED (P95)', next: 'AUTO PICKS NEXT' };
const cols = Object.keys(head) as Array<keyof typeof head>;
const width = Object.fromEntries(cols.map(c => [c, Math.max(head[c].length, ...table.map(t => t[c].length))])) as Record<keyof typeof head, number>;
for (const row of [head, ...table]) console.log(cols.map(c => row[c].padEnd(width[c])).join('  ').trimEnd());
if (rows.some(r => r.last.memSource === 'rss')) console.log('\n* memory read from outside the VM (an overestimate): the guest kernel did not report it');
