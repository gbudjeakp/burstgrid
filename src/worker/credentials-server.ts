/**
 * Serves AWS credentials to guest VMs using the ECS container-credentials protocol, which every AWS
 * SDK/CLI understands via AWS_CONTAINER_CREDENTIALS_FULL_URI + AWS_CONTAINER_AUTHORIZATION_TOKEN.
 *
 * Inside a microVM, 169.254.169.254 is Firecracker's MMDS, not EC2 IMDS, so the host's instance
 * profile is unreachable by design. This broker is the opt-in replacement: it assumes a dedicated,
 * least-privilege role (never the host's own role) and hands out short-lived credentials per repo.
 */
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { STSClient, AssumeRoleCommand } from '@aws-sdk/client-sts';
import { logEvent } from '../telemetry/index.js';
import { mintScopedToken, verifyScopedToken, repoScope } from './scoped-token.js';

/** ECS credentials address; SDKs allow plain HTTP to it (but not to arbitrary non-loopback hosts). */
export const CREDENTIALS_HOST = '169.254.170.2';
export const CREDENTIALS_PATH = '/credentials';
const REFRESH_MARGIN_MS = 5 * 60_000;

export interface AwsCredentials {
  AccessKeyId: string;
  SecretAccessKey: string;
  Token: string;
  Expiration: string;
}

/** Minimal STS surface, injectable for tests. */
export interface StsLike {
  assumeRole(input: { roleArn: string; sessionName: string; durationSeconds: number }): Promise<AwsCredentials>;
}

export interface CredentialsServerConfig {
  /** Secret used to verify tokens minted with mintCredentialsToken(). */
  workerToken: string;
  /** Role the guests get. Must trust the worker's instance role. */
  roleArn: string;
  region?: string;
  /** Session lifetime, 900-43200 (role-chaining caps at 3600). Default 3600. */
  durationSeconds?: number;
  /** Bind address. Default 169.254.170.2, added to the host loopback on start. */
  host?: string;
  /** Default 80 (the SDK-expected port for the ECS address). */
  port?: number;
  sts?: StsLike;
}

/** Repo-scoped token for a guest's credentials requests. */
export function mintCredentialsToken(workerToken: string, repoUrl?: string): string {
  return mintScopedToken(workerToken, 'creds', repoScope(repoUrl));
}

function sessionName(scope: string): string {
  return `burstgrid-${scope}`.replace(/[^\w+=,.@-]/g, '-').slice(0, 64);
}

function defaultSts(region?: string): StsLike {
  const client = new STSClient({ region });
  return {
    async assumeRole({ roleArn, sessionName: name, durationSeconds }) {
      const res = await client.send(new AssumeRoleCommand({
        RoleArn: roleArn, RoleSessionName: name, DurationSeconds: durationSeconds,
      }));
      const c = res.Credentials;
      if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken || !c.Expiration) {
        throw new Error('STS AssumeRole returned no credentials');
      }
      return { AccessKeyId: c.AccessKeyId, SecretAccessKey: c.SecretAccessKey, Token: c.SessionToken, Expiration: c.Expiration.toISOString() };
    },
  };
}

export class CredentialsServer {
  private readonly sts: StsLike;
  private readonly cache = new Map<string, AwsCredentials>();
  private readonly inflight = new Map<string, Promise<AwsCredentials>>();
  private server: http.Server | null = null;
  public port = 0;

  constructor(private readonly cfg: CredentialsServerConfig) {
    this.sts = cfg.sts ?? defaultSts(cfg.region);
  }

  async start(): Promise<void> {
    const host = this.cfg.host ?? CREDENTIALS_HOST;
    if (host === CREDENTIALS_HOST) {
      // Local address on the host so guests can route to it via their tap gateway; no iptables needed.
      const r = spawnSync('ip', ['addr', 'add', `${CREDENTIALS_HOST}/32`, 'dev', 'lo']);
      if (r.status !== 0 && !String(r.stderr).includes('File exists')) {
        throw new Error(`could not add ${CREDENTIALS_HOST} to lo: ${String(r.stderr).trim() || r.error?.message}`);
      }
    }
    this.server = http.createServer((req, res) => {
      void this.respond(req.method ?? '', req.url ?? '', req.headers['authorization']).then(
        ({ status, body }) => {
          res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
        },
      );
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.cfg.port ?? 80, host, () => {
        this.port = (this.server!.address() as { port: number }).port;
        resolve();
      });
    });
    logEvent('credentials-server', 'info', `serving guest credentials for ${this.cfg.roleArn} on ${host}:${this.port}`);
  }

  stop(): void {
    this.server?.close();
  }

  /** Transport-independent request handler. */
  async respond(method: string, url: string, authorization?: string): Promise<{ status: number; body: unknown }> {
    if (method !== 'GET' || new URL(url, 'http://x').pathname !== CREDENTIALS_PATH) {
      return { status: 404, body: { message: 'Not found' } };
    }
    // The SDK sends AWS_CONTAINER_AUTHORIZATION_TOKEN verbatim; tolerate a Bearer prefix too.
    const scope = verifyScopedToken(this.cfg.workerToken, 'creds', (authorization ?? '').replace(/^Bearer\s+/i, ''));
    if (scope === null) return { status: 401, body: { message: 'Unauthorized' } };
    try {
      return { status: 200, body: await this.credentialsFor(scope) };
    } catch (err) {
      logEvent('credentials-server', 'error', `AssumeRole failed for ${scope}:`, err);
      return { status: 502, body: { message: 'could not obtain credentials' } };
    }
  }

  private credentialsFor(scope: string): Promise<AwsCredentials> {
    const cached = this.cache.get(scope);
    if (cached && Date.parse(cached.Expiration) - Date.now() > REFRESH_MARGIN_MS) return Promise.resolve(cached);

    const pending = this.inflight.get(scope);
    if (pending) return pending;
    const p = this.sts.assumeRole({
      roleArn: this.cfg.roleArn,
      sessionName: sessionName(scope),
      durationSeconds: this.cfg.durationSeconds ?? 3600,
    }).then(c => {
      this.cache.set(scope, c);
      return c;
    }).finally(() => this.inflight.delete(scope));
    this.inflight.set(scope, p);
    return p;
  }
}
