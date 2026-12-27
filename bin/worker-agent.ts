import os from 'node:os';
import { WorkerAgent } from '../src/worker/agent.js';
import { detectCapabilities, detectWorkerId, kvmProblem } from '../src/worker/detect.js';
import { loadConfig } from '../src/config/index.js';
import { startWorkerHealthServer } from '../src/worker/health.js';
import { initTelemetry, logEvent } from '../src/telemetry/index.js';
import { insecureDevMode } from '../src/config/security.js';

const cfg = loadConfig();

// Auto-detect host capabilities: arch + Docker availability.
// Override any individual label with BURSTGRID_CAPABILITIES.

const {
  BURSTGRID_SCHEDULER_URL = 'http://localhost:8080',
  BURSTGRID_WORKER_ID,
  BURSTGRID_SLOTS,
  BURSTGRID_VCPUS,
  BURSTGRID_MEMORY_MIB,
  // Held back from advertised capacity for the host OS, agent and Firecracker VMM overhead.
  BURSTGRID_RESERVED_VCPUS,
  BURSTGRID_RESERVED_MEMORY_MIB,
  BURSTGRID_CAPABILITIES,
  BURSTGRID_VM_IMAGE = '/var/lib/burstgrid/runner.img',
  BURSTGRID_KERNEL = '/var/lib/burstgrid/vmlinux',
  // 'firecracker' (default), 'process' (bare-metal/GPU), or 'simulate' (local dev)
  BURSTGRID_MODE = 'firecracker',
  BURSTGRID_IMAGE_DIR,
  BURSTGRID_RUNNER_PATH,
  // Pull-through registry mirror — set to http://<host>:5000 to cache Docker Hub pulls
  BURSTGRID_REGISTRY_MIRROR = cfg.worker?.registryMirror,
  BURSTGRID_DNS_SERVERS = cfg.worker?.dnsServers?.join(','),
  BURSTGRID_GUEST_ENV = cfg.worker?.guestEnv ? JSON.stringify(cfg.worker.guestEnv) : undefined,
  BURSTGRID_SECRET_DELIVERY = cfg.worker?.secretDelivery ?? 'mmds',
  BURSTGRID_WORKER_TOKEN = '',
  BURSTGRID_HEALTH_PORT = '9090',
  // Loopback by default; set 0.0.0.0 only if an external probe must reach the worker.
  BURSTGRID_HEALTH_HOST = '127.0.0.1',
  BURSTGRID_FLEET,
  // Run Firecracker through jailer (chroot + dropped-privilege uid/gid). Requires the
  // jailer binary + a writable chroot base dir on the host. Default: false.
  BURSTGRID_USE_JAILER,
  // SSH key let into burstgrid:debug jobs' VMs (every VM with BURSTGRID_SSH_ALL_JOBS=true). No host port
  // is opened: the guest is only reachable from this worker host itself.
  BURSTGRID_SSH_PUBLIC_KEY,
  BURSTGRID_SSH_ALL_JOBS,
} = process.env;

const cpuCount = os.cpus().length;
const reservedVcpus = Number(BURSTGRID_RESERVED_VCPUS ?? 0);
const reservedMemMiB = Number(BURSTGRID_RESERVED_MEMORY_MIB ?? 2_048);
const totalVcpus   = Number(BURSTGRID_VCPUS   ?? Math.max(1, cpuCount - reservedVcpus));
// An explicit BURSTGRID_MEMORY_MIB is taken as-is; the detected value has the reserve subtracted.
const totalMemMiB  = Number(BURSTGRID_MEMORY_MIB ?? Math.max(512, Math.floor(os.totalmem() / 1024 / 1024) - reservedMemMiB));
// Default slots: half the logical CPUs, min 1
const defaultSlots = Math.max(1, Math.floor(cpuCount / 2));
const maxSlots     = Number(BURSTGRID_SLOTS ?? defaultSlots);

const capabilities = (BURSTGRID_CAPABILITIES ?? detectCapabilities().join(','))
  .split(',').map(s => s.trim()).filter(Boolean);

const workerId = BURSTGRID_WORKER_ID ?? await detectWorkerId();

await initTelemetry('burstgrid-worker');

logEvent('worker-agent', 'info',
  `id=${workerId} slots=${maxSlots} vcpus=${totalVcpus} mem=${totalMemMiB}MiB caps=${capabilities.join(',')}`,
);

const controller = new AbortController();
process.once('SIGINT',  () => controller.abort());
process.once('SIGTERM', () => controller.abort());

if (!BURSTGRID_WORKER_TOKEN && !insecureDevMode()) {
  console.error('[worker-agent] BURSTGRID_WORKER_TOKEN is not set. Export the scheduler token, or set BURSTGRID_INSECURE_DEV=true for local development.');
  process.exit(1);
}
if (BURSTGRID_WORKER_TOKEN && BURSTGRID_SCHEDULER_URL.startsWith('http://') && !/^http:\/\/(localhost|127\.|10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|internal-[^/]*\.elb\.amazonaws\.com|[^/]*\.(internal|local)(:|\/|$))/.test(BURSTGRID_SCHEDULER_URL)) {
  logEvent('worker-agent', 'warn', 'BURSTGRID_SCHEDULER_URL is plain http:// to a public address: the worker token travels unencrypted. Put the scheduler behind HTTPS (scheduler_certificate_arn).');
}

if (BURSTGRID_MODE === 'firecracker') {
  const problem = kvmProblem();
  if (problem) {
    console.error(`[worker] cannot start microVMs: ${problem}`);
    process.exit(1);
  }
}

const agent = new WorkerAgent({
  schedulerUrl: BURSTGRID_SCHEDULER_URL,
  workerId,
  fleet: BURSTGRID_FLEET,
  maxSlots,
  totalVcpus,
  totalMemoryMiB: totalMemMiB,
  capabilities,
  vmImagePath: BURSTGRID_VM_IMAGE,
  kernelPath: BURSTGRID_KERNEL,
  mode: BURSTGRID_MODE as 'firecracker' | 'process' | 'simulate',
  imageDir: BURSTGRID_IMAGE_DIR,
  runnerPath: BURSTGRID_RUNNER_PATH,
  registryMirror: BURSTGRID_REGISTRY_MIRROR,
  dnsServers: BURSTGRID_DNS_SERVERS?.split(',').map(s => s.trim()).filter(Boolean),
  guestEnv: BURSTGRID_GUEST_ENV ? JSON.parse(BURSTGRID_GUEST_ENV) : undefined,
  secretDelivery: BURSTGRID_SECRET_DELIVERY as 'mmds' | 'cmdline',
  s3Cache: cfg.worker?.s3Cache,
  snapshotPoolCfg: cfg.worker?.snapshotPool,
  guestAws: cfg.worker?.guestAws,
  cacheResultsUrl: cfg.worker?.cacheResultsUrl,
  workerToken: BURSTGRID_WORKER_TOKEN,
  useJailer: BURSTGRID_USE_JAILER === 'true',
  sshPublicKey: BURSTGRID_SSH_PUBLIC_KEY,
  sshAllJobs: BURSTGRID_SSH_ALL_JOBS === 'true',
  runnerIdleTimeoutMs: (cfg.worker?.runnerIdleTimeoutSec ?? 600) * 1_000,
});

const healthServer = startWorkerHealthServer(
  Number(BURSTGRID_HEALTH_PORT),
  () => agent.isReady() && !controller.signal.aborted,
  BURSTGRID_HEALTH_HOST,
);

try {
  await agent.run(controller.signal);
} catch (err) {
  if (!controller.signal.aborted) {
    console.error('[worker-agent] fatal error', err);
    process.exit(1);
  }
} finally {
  healthServer.close();
}
