import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CacheServer, mintCacheToken } from '../cache-server.js';
import { LocalCacheStore } from '../local-cache.js';

const mockSend = vi.fn();
vi.mock('@aws-sdk/client-s3', () => {
  class S3Client { send = mockSend; }
  class GetObjectCommand { constructor(public input: unknown) {} }
  class PutObjectCommand { constructor(public input: unknown) {} }
  class HeadObjectCommand { constructor(public input: unknown) {} }
  return { S3Client, GetObjectCommand, PutObjectCommand, HeadObjectCommand };
});
vi.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: async () => 'https://s3.example/presigned' }));

const TOKEN = mintCacheToken('worker-secret', 'https://github.com/acme/app');
const auth = { Authorization: `Bearer ${TOKEN}` };
let dir: string;
let server: CacheServer;
let uploaded: Buffer | undefined;

const kind = (cmd: unknown) => (cmd as { constructor: { name: string } }).constructor.name;

beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bg-cache-'));
  uploaded = undefined;
  mockSend.mockReset();
  mockSend.mockImplementation(async (cmd: { input: { Body?: Readable } }) => {
    if (kind(cmd) === 'PutObjectCommand') {
      const parts: Buffer[] = [];
      for await (const c of cmd.input.Body!) parts.push(c as Buffer);
      uploaded = Buffer.concat(parts);
      return {};
    }
    if (kind(cmd) === 'HeadObjectCommand') throw new Error('NotFound');
    return {};
  });
  server = new CacheServer({ bucketName: 'b', workerToken: 'worker-secret', localDir: dir, localMaxBytes: 1_000_000 });
  await server.start();
});

afterEach(async () => {
  server.stop();
  await fsp.rm(dir, { recursive: true, force: true });
});

const base = () => `http://127.0.0.1:${server.port}`;

async function upload(key: string, parts: Array<{ at: number; data: string }>): Promise<void> {
  const r = await fetch(`${base()}/_apis/artifactcache/caches`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ key, version: 'v1' }),
  });
  const { cacheId } = await r.json() as { cacheId: number };
  await Promise.all(parts.map(p => fetch(`${base()}/_apis/artifactcache/caches/${cacheId}`, {
    method: 'PATCH', body: p.data,
    headers: { ...auth, 'Content-Type': 'application/octet-stream', 'Content-Range': `bytes ${p.at}-${p.at + p.data.length - 1}/*` },
  })));
  expect((await fetch(`${base()}/_apis/artifactcache/caches/${cacheId}`, { method: 'POST', headers: auth })).status).toBe(200);
}

describe('CacheServer with a local copy', () => {
  it('puts chunks at their offsets, whatever order they arrive in', async () => {
    await upload('k1', [{ at: 6, data: 'world' }, { at: 0, data: 'hello ' }]);
    expect(uploaded?.toString()).toBe('hello world');
  });

  it('restores from the host\'s disk through a signed URL', async () => {
    await upload('k1', [{ at: 0, data: 'cached bytes' }]);
    const hit = await fetch(`${base()}/_apis/artifactcache/cache?keys=k1&version=v1`, { headers: auth });
    const { archiveLocation } = await hit.json() as { archiveLocation: string };
    expect(archiveLocation).toMatch(new RegExp(`^${base()}/_apis/burstgrid/blob/[a-f0-9]{64}\\?exp=\\d+&sig=[a-f0-9]{40}$`));
    expect(await (await fetch(archiveLocation)).text()).toBe('cached bytes');
    // Not S3: no HEAD was needed for a local hit.
    expect(mockSend.mock.calls.some(([c]) => kind(c) === 'HeadObjectCommand')).toBe(false);

    const forged = archiveLocation.replace(/sig=[a-f0-9]+/, 'sig=' + '0'.repeat(40));
    expect((await fetch(forged)).status).toBe(403);
  });

  it('copies an S3 hit to local disk for the next job', async () => {
    mockSend.mockImplementation(async (cmd: unknown) => {
      if (kind(cmd) === 'HeadObjectCommand') return { ContentLength: 4 };
      if (kind(cmd) === 'GetObjectCommand') return { Body: Readable.from([Buffer.from('from')]) };
      return {};
    });
    const first = await (await fetch(`${base()}/_apis/artifactcache/cache?keys=k2&version=v1`, { headers: auth })).json() as { archiveLocation: string };
    expect(first.archiveLocation).toBe('https://s3.example/presigned');
    await vi.waitFor(async () => {
      const again = await (await fetch(`${base()}/_apis/artifactcache/cache?keys=k2&version=v1`, { headers: auth })).json() as { archiveLocation: string };
      expect(again.archiveLocation).toContain('/_apis/burstgrid/blob/');
    });
  });
});

describe('LocalCacheStore', () => {
  it('drops least recently used entries past its limit', async () => {
    const store = new LocalCacheStore(dir, 10);
    await store.init();
    const put = async (name: string, data: string, mtime: number) => {
      const tmp = store.partialPath(name);
      await fsp.writeFile(tmp, data);
      await store.adopt(`p/${name}`, tmp);
      await fsp.utimes(store.filePath(store.name(`p/${name}`)), mtime, mtime);
    };
    await put('aa', '1234', 1_000);
    await put('bb', '1234', 2_000);
    await put('cc', '12', 3_000);
    await store.evict();
    expect(await store.size('p/aa')).toBe(4);
    await put('dd', '1234', 4_000);
    await store.evict();
    expect(fs.existsSync(store.filePath('bb'))).toBe(false);
  });
});
