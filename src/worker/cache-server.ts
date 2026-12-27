/**
 * Lightweight GitHub Actions artifact-cache protocol server backed by S3, with a copy of recent entries
 * on the worker's local disk so restores on the same host don't cross the network.
 * Inject ACTIONS_CACHE_URL=http://localhost:<port>/ into VMs to activate actions/cache.
 */
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { LocalCacheStore } from './local-cache.js';
import {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
  HeadObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { logEvent } from '../telemetry/index.js';
import { mintScopedToken, verifyScopedToken, repoScope } from './scoped-token.js';

/** Repo-scoped credential for the guest's cache access; see scoped-token.ts. */
export function mintCacheToken(workerToken: string, repoUrl?: string): string {
  return mintScopedToken(workerToken, 'cache', repoScope(repoUrl));
}

export interface CacheServerConfig {
  bucketName: string;
  region?: string;
  /** Interface to bind. Guests reach the host over tap links, so 127.0.0.1 only works for process mode. Default: 127.0.0.1. */
  host?: string;
  keyPrefix?: string;
  /** Secret used to verify cache tokens minted with mintCacheToken(). */
  workerToken: string;
  /** Local copy of recent entries. Unset = S3 only. */
  localDir?: string;
  /** Local copy's size limit. Default 50 GiB. */
  localMaxBytes?: number;
}

interface PendingUpload {
  scope: string;
  key: string;
  /** Upload in progress, written chunk by chunk at each chunk's offset. */
  file: string;
  fh: fsp.FileHandle;
  /** Bytes written so far by uploads without a Content-Range. */
  end: number;
}

const BLOB_PATH = '/_apis/burstgrid/blob/';
const URL_TTL_SEC = 3_600;

export class CacheServer {
  private readonly s3: S3Client;
  private readonly bucket: string;
  private readonly prefix: string;
  private readonly pending = new Map<number, PendingUpload>();
  private nextCacheId = 1;
  private server: http.Server | null = null;
  private local: LocalCacheStore | null = null;
  public port = 0;

  constructor(private readonly cfg: CacheServerConfig) {
    // Path-style addressing works against every S3-compatible endpoint (real AWS, MinIO, local
    // emulators); virtual-hosted-style depends on wildcard DNS/Host-header support we can't assume.
    this.s3 = new S3Client({ region: cfg.region, forcePathStyle: true });
    this.bucket = cfg.bucketName;
    this.prefix = cfg.keyPrefix?.replace(/\/$/, '') ?? 'actions-cache';
  }

  async start(): Promise<void> {
    if (this.cfg.localDir) {
      const store = new LocalCacheStore(this.cfg.localDir, this.cfg.localMaxBytes ?? 50 * 1_073_741_824);
      if (await store.init()) this.local = store;
    }
    this.server = http.createServer((req, res) => {
      void this.handle(req, res).catch(err => {
        logEvent('cache-server', 'error', 'unhandled error:', err);
        if (!res.writableEnded) res.writeHead(500).end(JSON.stringify({ message: String(err) }));
      });
    });
    await new Promise<void>(resolve => {
      this.server!.listen(0, this.cfg.host ?? '127.0.0.1', () => {
        this.port = (this.server!.address() as { port: number }).port;
        resolve();
      });
    });
    logEvent('cache-server', 'info', `listening on port ${this.port} (bucket: ${this.bucket}${this.local ? `, local copy: ${this.local.dir}` : ''})`);
  }

  stop(): void {
    this.server?.close();
  }

  /** Returns the caller's repo scope, or null when unauthenticated. */
  private auth(req: http.IncomingMessage): string | null {
    const header = req.headers['authorization'] ?? req.headers['x-tfs-fedauthtoken'] ?? '';
    return verifyScopedToken(this.cfg.workerToken, 'cache', String(header).replace(/^Bearer\s+/i, ''));
  }

  private s3Key(scope: string, cacheKey: string, version: string): string {
    const hash = crypto.createHash('sha256').update(`${scope}\0${cacheKey}\0${version}`).digest('hex');
    return `${this.prefix}/${hash}`;
  }

  /** Signature for a local download URL; the download itself carries no Authorization header. */
  private blobSig(name: string, exp: number): string {
    return crypto.createHmac('sha256', this.cfg.workerToken).update(`blob\n${name}\n${exp}`).digest('hex').slice(0, 40);
  }

  /** Where the guest downloads a local entry: this server, at the address the guest used to reach it. */
  private blobUrl(req: http.IncomingMessage, name: string): string | undefined {
    const host = String(req.headers.host ?? '');
    if (!/^[A-Za-z0-9.:[\]-]{1,255}$/.test(host)) return undefined;
    const exp = Math.floor(Date.now() / 1000) + URL_TTL_SEC;
    return `http://${host}${BLOB_PATH}${name}?exp=${exp}&sig=${this.blobSig(name, exp)}`;
  }

  private async serveBlob(url: URL, res: http.ServerResponse): Promise<void> {
    const name = url.pathname.slice(BLOB_PATH.length);
    const exp = Number(url.searchParams.get('exp'));
    const sig = url.searchParams.get('sig') ?? '';
    const want = this.blobSig(name, exp);
    const valid = this.local && /^[a-f0-9]{1,64}$/.test(name) && exp > Date.now() / 1000
      && sig.length === want.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want));
    if (!valid) { res.writeHead(403).end(); return; }
    const file = this.local!.filePath(name);
    const st = await fsp.stat(file).catch(() => undefined);
    if (!st) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': st.size });
    fs.createReadStream(file).pipe(res);
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    res.setHeader('Content-Type', 'application/json');
    const reqUrl = new URL(req.url ?? '/', 'http://localhost');
    if (req.method === 'GET' && reqUrl.pathname.startsWith(BLOB_PATH)) return this.serveBlob(reqUrl, res);

    const scope = this.auth(req);
    if (scope === null) {
      res.writeHead(401).end(JSON.stringify({ message: 'Unauthorized' }));
      return;
    }

    const url = reqUrl;
    const urlPath = url.pathname;

    // GET /_apis/artifactcache/cache?keys=key1,key2&version=<ver>
    if (req.method === 'GET' && urlPath.startsWith('/_apis/artifactcache/cache')) {
      const keys = (url.searchParams.get('keys') ?? '').split(',').map(k => k.trim()).filter(Boolean);
      const version = url.searchParams.get('version') ?? '';

      for (const key of keys) {
        const s3key = this.s3Key(scope, key, version);
        const localUrl = this.local && await this.local.size(s3key) !== undefined ? this.blobUrl(req, this.local.name(s3key)) : undefined;
        if (localUrl) {
          res.writeHead(200).end(JSON.stringify({ cacheKey: key, scope: 'refs/heads/main', archiveLocation: localUrl }));
          return;
        }
        try {
          const head = await this.s3.send(new HeadObjectCommand({ Bucket: this.bucket, Key: s3key })) as { ContentLength?: number };
          this.local?.warm(s3key, head?.ContentLength, async () =>
            ((await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: s3key }))) as { Body: Readable }).Body);
          const downloadUrl = await getSignedUrl(
            this.s3,
            new GetObjectCommand({ Bucket: this.bucket, Key: s3key }),
            { expiresIn: 3600 },
          );
          res.writeHead(200).end(JSON.stringify({
            cacheKey: key, scope: 'refs/heads/main', archiveLocation: downloadUrl,
          }));
          return;
        } catch {
          // key not found — try next
        }
      }
      res.writeHead(204).end();
      return;
    }

    // POST /_apis/artifactcache/caches  — reserve a cache entry
    if (req.method === 'POST' && urlPath === '/_apis/artifactcache/caches') {
      const body = await readBody(req);
      const { key, version } = JSON.parse(body) as { key: string; version: string };
      const cacheId = this.nextCacheId++;
      const file = this.local
        ? this.local.partialPath(`up-${cacheId}`)
        : path.join(os.tmpdir(), `burstgrid-cache-${process.pid}-${cacheId}`);
      const fh = await fsp.open(file, 'w');
      this.pending.set(cacheId, { scope, key: this.s3Key(scope, key, version), file, fh, end: 0 });
      res.writeHead(201).end(JSON.stringify({ cacheId }));
      return;
    }

    // PATCH /_apis/artifactcache/caches/:id  — upload chunk
    if (req.method === 'PATCH' && urlPath.startsWith('/_apis/artifactcache/caches/')) {
      const id = parseInt(urlPath.split('/').at(-1) ?? '', 10);
      const entry = this.pending.get(id);
      if (!entry || entry.scope !== scope) { res.writeHead(404).end(); return; }
      const chunk = await readBodyRaw(req);
      // actions/cache sends several chunks at once, each with its offset in Content-Range.
      const range = /^bytes (\d+)-\d+\/(\*|\d+)$/.exec(String(req.headers['content-range'] ?? ''));
      const at = range ? Number(range[1]) : entry.end;
      await entry.fh.write(chunk, 0, chunk.length, at);
      entry.end = Math.max(entry.end, at + chunk.length);
      res.writeHead(204).end();
      return;
    }

    // POST /_apis/artifactcache/caches/:id  — finalize upload
    if (req.method === 'POST' && /\/_apis\/artifactcache\/caches\/\d+$/.test(urlPath)) {
      const id = parseInt(urlPath.split('/').at(-1) ?? '', 10);
      const entry = this.pending.get(id);
      if (!entry || entry.scope !== scope) { res.writeHead(404).end(); return; }
      this.pending.delete(id);
      await entry.fh.close();
      try {
        const { size } = await fsp.stat(entry.file);
        await this.s3.send(new PutObjectCommand({
          Bucket: this.bucket,
          Key: entry.key,
          Body: fs.createReadStream(entry.file),
          ContentLength: size,
        }));
        if (this.local) await this.local.adopt(entry.key, entry.file);
      } finally {
        await fsp.rm(entry.file, { force: true });
      }
      res.writeHead(200).end();
      return;
    }

    res.writeHead(404).end(JSON.stringify({ message: 'Not found' }));
  }
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', reject);
  });
}

function readBodyRaw(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
