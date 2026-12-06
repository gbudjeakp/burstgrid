/**
 * Lightweight GitHub Actions artifact-cache protocol server backed by S3.
 * Inject ACTIONS_CACHE_URL=http://localhost:<port>/ into VMs to activate actions/cache.
 */
import http from 'node:http';
import crypto from 'node:crypto';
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
}

interface PendingUpload {
  scope: string;
  key: string;
  chunks: Buffer[];
}

export class CacheServer {
  private readonly s3: S3Client;
  private readonly bucket: string;
  private readonly prefix: string;
  private readonly pending = new Map<number, PendingUpload>();
  private nextCacheId = 1;
  private server: http.Server | null = null;
  public port = 0;

  constructor(private readonly cfg: CacheServerConfig) {
    // Path-style addressing works against every S3-compatible endpoint (real AWS, MinIO, local
    // emulators); virtual-hosted-style depends on wildcard DNS/Host-header support we can't assume.
    this.s3 = new S3Client({ region: cfg.region, forcePathStyle: true });
    this.bucket = cfg.bucketName;
    this.prefix = cfg.keyPrefix?.replace(/\/$/, '') ?? 'actions-cache';
  }

  async start(): Promise<void> {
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
    logEvent('cache-server', 'info', `listening on port ${this.port} (bucket: ${this.bucket})`);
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

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    res.setHeader('Content-Type', 'application/json');

    const scope = this.auth(req);
    if (scope === null) {
      res.writeHead(401).end(JSON.stringify({ message: 'Unauthorized' }));
      return;
    }

    const url = new URL(req.url ?? '/', `http://localhost`);
    const path = url.pathname;

    // GET /_apis/artifactcache/cache?keys=key1,key2&version=<ver>
    if (req.method === 'GET' && path.startsWith('/_apis/artifactcache/cache')) {
      const keys = (url.searchParams.get('keys') ?? '').split(',').map(k => k.trim()).filter(Boolean);
      const version = url.searchParams.get('version') ?? '';

      for (const key of keys) {
        const s3key = this.s3Key(scope, key, version);
        try {
          await this.s3.send(new HeadObjectCommand({ Bucket: this.bucket, Key: s3key }));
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
    if (req.method === 'POST' && path === '/_apis/artifactcache/caches') {
      const body = await readBody(req);
      const { key, version } = JSON.parse(body) as { key: string; version: string };
      const cacheId = this.nextCacheId++;
      this.pending.set(cacheId, { scope, key: this.s3Key(scope, key, version), chunks: [] });
      res.writeHead(201).end(JSON.stringify({ cacheId }));
      return;
    }

    // PATCH /_apis/artifactcache/caches/:id  — upload chunk
    if (req.method === 'PATCH' && path.startsWith('/_apis/artifactcache/caches/')) {
      const id = parseInt(path.split('/').at(-1) ?? '', 10);
      const entry = this.pending.get(id);
      if (!entry || entry.scope !== scope) { res.writeHead(404).end(); return; }
      const chunk = await readBodyRaw(req);
      entry.chunks.push(chunk);
      res.writeHead(204).end();
      return;
    }

    // POST /_apis/artifactcache/caches/:id  — finalize upload
    if (req.method === 'POST' && /\/_apis\/artifactcache\/caches\/\d+$/.test(path)) {
      const id = parseInt(path.split('/').at(-1) ?? '', 10);
      const entry = this.pending.get(id);
      if (!entry || entry.scope !== scope) { res.writeHead(404).end(); return; }
      const body = Buffer.concat(entry.chunks);
      this.pending.delete(id);
      await this.s3.send(new PutObjectCommand({
        Bucket: this.bucket,
        Key: entry.key,
        Body: body,
        ContentLength: body.length,
      }));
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
