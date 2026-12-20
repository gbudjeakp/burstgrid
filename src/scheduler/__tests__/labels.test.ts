import { describe, it, expect, vi } from 'vitest';
import type { ServerResponse } from 'node:http';
import { isIgnoredJob } from '../labels.js';
import { WorkerPool } from '../worker-pool.js';
import { JobQueue } from '../queue.js';

const stream = () => ({ writable: true, write: vi.fn(() => true) }) as unknown as ServerResponse;

function poolWith(workers: Record<string, string[]>, labelMatching: 'any' | 'strict' = 'any'): WorkerPool {
  const pool = new WorkerPool(undefined, { labelMatching });
  for (const [workerId, capabilities] of Object.entries(workers)) {
    pool.register({ workerId, instanceId: workerId, region: 'r', availabilityZone: 'a', totalSlots: 4, totalVcpus: 16, totalMemoryMiB: 65_536, capabilities });
    pool.setStream(workerId, stream());
  }
  return pool;
}
const best = (pool: WorkerPool, labels: string[]) => pool.bestWorker(labels, 2, 2_048);

describe('label matching', () => {
  it.each([
    ['a custom label', ['my-team']],
    ['a custom label next to self-hosted', ['self-hosted', 'nightly-build']],
    ['the memory family', ['self-hosted', 'burstgrid:family=memory']],
    ['the critical tier', ['self-hosted', 'burstgrid:critical']],
    ['a Docker mirror override', ['extras=docker-mirror=http://x']],
    ["GitHub's own casing", ['self-hosted', 'Linux', 'ARM64']],
  ])('runs a job with %s on a default worker', (_name, labels) => {
    expect(best(poolWith({ w: ['linux', 'arm64'] }), labels)).toBe('w');
  });

  it.each([[['gpu']], [['X64']], [['windows']], [['burstgrid:gpu']]])('never sends %s to a Linux ARM host without it', labels => {
    expect(best(poolWith({ w: ['linux', 'arm64'] }), labels)).toBeNull();
  });

  it('treats X64 and x86_64 as the same arch', () => {
    expect(best(poolWith({ w: ['linux', 'x86_64'] }), ['X64'])).toBe('w');
  });

  it('pins a custom label to the workers that advertise it', () => {
    const pool = poolWith({ plain: ['linux'], special: ['linux', 'secure-zone'] });
    expect(best(pool, ['secure-zone'])).toBe('special');
    pool.unregister('special');
    expect(best(pool, ['secure-zone'])).toBeNull(); // still pinned while no such worker is up
  });

  it('pins a label listed by a fleet before any of its workers exist', () => {
    const pool = poolWith({ plain: ['linux'] });
    pool.reserveLabels(['linux', 'secure-zone']);
    expect(best(pool, ['secure-zone'])).toBeNull();
  });

  it('requires every label in strict mode', () => {
    expect(best(poolWith({ w: ['linux'] }, 'strict'), ['my-team'])).toBeNull();
  });
});

describe('ignored jobs', () => {
  it('skips GitHub-hosted images but takes everything else', () => {
    expect(isIgnoredJob(['ubuntu-latest'])).toBe(true);
    expect(isIgnoredJob(['my-team'])).toBe(false);
    expect(isIgnoredJob(['self-hosted', 'ubuntu-22.04'])).toBe(false);
    expect(isIgnoredJob(['ubuntu-latest', 'burstgrid:size=large'])).toBe(false);
  });

  it('can be turned off', () => {
    const queue = new JobQueue();
    queue.setIgnoreLabels([]);
    expect(queue.accepts(['ubuntu-latest'])).toBe(true);
  });
});
