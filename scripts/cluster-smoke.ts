#!/usr/bin/env node
/**
 * End-to-end check of the multi-replica scheduler: real Redis, several scheduler processes behind a
 * round-robin proxy, in-process simulated workers, and a fake GitHub. Sends signed webhooks, kills one
 * replica halfway (SIGKILL), stops another gracefully, and verifies every job ran exactly once.
 *
 * Usage: pnpm test:cluster [--jobs 2000] [--replicas 3] [--workers 12] [--redis redis://...] [--no-kill true]
 * --jit true also exercises just-in-time runner configs. Without --redis it starts a throwaway redis:7-alpine container (needs Docker).
 */
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { Redis } from 'ioredis';
import { WorkerAgent } from '../src/worker/agent.js';

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i].replace(/^--/, ''), process.argv[i + 1]);
const num = (k: string, d: number): number => Number(args.get(k) ?? d);
const JOBS = num('jobs', 2_000);
const REPLICAS = num('replicas', 3);
const WORKERS = num('workers', 12);
const KILL = args.get('no-kill') !== 'true';
const SECRET = crypto.randomBytes(24).toString('hex');
const TOKEN = crypto.randomBytes(24).toString('hex');
const BASE = num('port', 19_100);
const say = (s: string): void => { process.stderr.write(`${s}\n`); };
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
console.log = console.warn = () => {}; // the in-process workers are chatty

let container = '';
let redisUrl = args.get('redis') ?? '';
if (!redisUrl) {
  container = execFileSync('docker', ['run', '-d', '--rm', '-p', '127.0.0.1::6379', 'redis:7-alpine'], { encoding: 'utf-8' }).trim();
  redisUrl = `redis://${execFileSync('docker', ['port', container, '6379'], { encoding: 'utf-8' }).trim().split('\n')[0]}`;
}
const procs: ChildProcess[] = [];
process.on('exit', () => {
  for (const p of procs) p.kill('SIGKILL');
  if (container) execFileSync('docker', ['rm', '-f', container], { stdio: 'ignore' });
});
process.on('SIGINT', () => process.exit(130));

// Fake GitHub: counts calls; lists no runs, so only webhooks create jobs.
let githubCalls = 0;
let jitCalls = 0;
const github = http.createServer((req, res) => {
  githubCalls++;
  res.setHeader('content-type', 'application/json');
  if (req.url?.includes('generate-jitconfig')) {
    jitCalls++;
    setTimeout(() => res.writeHead(201).end(JSON.stringify({ encoded_jit_config: 'jit' })), 200); // about what GitHub takes
    return;
  }
  res.end(JSON.stringify(req.url?.includes('registration-token')
    ? { token: 'reg-token', expires_at: new Date(Date.now() + 3_600_000).toISOString() }
    : { workflow_runs: [], jobs: [] }));
}).listen(BASE);

const up = new Set<number>();
const expectedExits = new Set<number>();
setTimeout(() => { say('FAIL: timed out'); process.exit(1); }, num('timeout', 60) * 1_000).unref();
for (let i = 1; i <= REPLICAS; i++) {
  const p = spawn(process.execPath, ['--import', 'tsx/esm', 'bin/scheduler.ts'], {
    cwd: path.resolve(import.meta.dirname, '..'),
    stdio: ['ignore', args.has('verbose') ? 'inherit' : 'ignore', 'inherit'],
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'test',
      BURSTGRID_CONFIG: '/nonexistent', BURSTGRID_ENV_FILE: '/nonexistent',
      BURSTGRID_PORT: String(BASE + i), BURSTGRID_ADDR: '127.0.0.1', BURSTGRID_AUTOSCALER: 'false',
      BURSTGRID_WEBHOOK_SECRET: SECRET, BURSTGRID_WORKER_TOKEN: TOKEN, BURSTGRID_REDIS_URL: redisUrl,
      BURSTGRID_JIT_RUNNERS: String(args.get('jit') === 'true'),
      GITHUB_TOKEN: 'fake', GITHUB_API_URL: `http://127.0.0.1:${BASE}`, AWS_REGION: 'us-east-1',
    },
  });
  procs.push(p);
  p.on('exit', () => {
    up.delete(i);
    if (!expectedExits.has(i)) { say(`FAIL: replica ${i} crashed`); process.exit(1); }
  });
}
for (let i = 1; i <= REPLICAS; i++) {
  for (let t = 0; ; t++) {
    if (await fetch(`http://127.0.0.1:${BASE + i}/health/ready`).then(r => r.ok, () => false)) break;
    if (t > 150) throw new Error(`replica ${i} did not start`);
    await sleep(100);
  }
  up.add(i);
}

// Round-robin "load balancer". No stickiness, so consecutive requests from a worker hit different replicas.
let rr = 0;
const lb = http.createServer((req, res) => {
  const live = [...up];
  const target = live[rr++ % live.length];
  const upstream = http.request({ host: '127.0.0.1', port: BASE + target, path: req.url, method: req.method, headers: req.headers }, r => {
    res.writeHead(r.statusCode ?? 502, r.headers);
    res.flushHeaders();
    r.pipe(res);
    r.on('error', () => res.destroy());
    r.on('close', () => { if (!r.complete) res.destroy(); });
  });
  upstream.on('error', () => { if (res.headersSent) res.destroy(); else { res.writeHead(502); res.end(); } });
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
}).listen(BASE + 90);
const url = `http://127.0.0.1:${BASE + 90}`;

// Count every job a worker actually starts.
const starts = new Map<string, number>();
const controller = new AbortController();
for (let i = 0; i < WORKERS; i++) {
  const agent = new WorkerAgent({
    schedulerUrl: url, workerId: `w${i}`, maxSlots: 32, totalVcpus: 64, totalMemoryMiB: 129_024,
    capabilities: ['linux', 'arm64'], vmImagePath: '', kernelPath: '', mode: 'simulate', workerToken: TOKEN,
  });
  const inner = agent as unknown as { runJob(j: { jobId: string }): Promise<void> };
  const run = inner.runJob.bind(agent);
  inner.runJob = j => { starts.set(j.jobId, (starts.get(j.jobId) ?? 0) + 1); return run(j); };
  void agent.run(controller.signal);
}
await sleep(1_500);

const webhook = async (id: number): Promise<number> => {
  const body = JSON.stringify({
    action: 'queued',
    workflow_job: { id, run_id: Math.floor(id / 20), labels: ['self-hosted', 'Linux', `team-${id % 7}`] },
    repository: { full_name: `acme/r${id % 10}`, name: `r${id % 10}`, owner: { login: 'acme' } },
  });
  const sig = `sha256=${crypto.createHmac('sha256', SECRET).update(body).digest('hex')}`;
  return fetch(`${url}/webhook/github`, {
    method: 'POST', body,
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig, 'x-github-event': 'workflow_job' },
  }).then(r => r.status, () => 0);
};

const t0 = Date.now();
const rejected = new Map<number, number>();
let next = 1;
await Promise.all(Array.from({ length: 40 }, async () => {
  while (next <= JOBS) {
    const id = next++;
    if (KILL && id === Math.floor(JOBS / 3) && REPLICAS > 1) { expectedExits.add(1); procs[0].kill('SIGKILL'); say(`killed replica 1 at job ${id}`); }
    if (KILL && id === Math.floor(JOBS * 2 / 3) && REPLICAS > 2) { expectedExits.add(2); procs[1].kill('SIGTERM'); say(`stopping replica 2 at job ${id}`); }
    // Stand-in for redelivery: retry refused events, which also exercises duplicate suppression.
    for (let attempt = 0; attempt < 40; attempt++) {
      const status = await webhook(id);
      if (status === 202 || status === 200) break;
      rejected.set(status, (rejected.get(status) ?? 0) + 1);
      await sleep(250);
    }
  }
}));
const sent = Date.now() - t0;

const redis = new Redis(redisUrl);
const deadline = Date.now() + num('settle', 40) * 1_000;
let queued = -1;
let leftover = -1;
while (Date.now() < deadline) {
  queued = await redis.zcard('burstgrid:queue');
  leftover = (await redis.keys('burstgrid:job:*')).length;
  if (queued === 0 && leftover === 0) break;
  await sleep(250);
}
const twice = [...starts.values()].filter(n => n > 1).length;
say(JSON.stringify({
  jobs: JOBS, started: starts.size, startedTwice: twice, stillQueued: queued, neverFinished: leftover,
  webhooksPerSec: Math.round(JOBS / (sent / 1_000)), totalSec: (Date.now() - t0) / 1_000,
  refusedDuringFailover: Object.fromEntries(rejected), githubCalls, jitCalls,
}, null, 2));
controller.abort();
redis.disconnect();
lb.close();
github.close();
process.exit(starts.size === JOBS && twice === 0 && queued === 0 && leftover === 0 ? 0 : 1);
