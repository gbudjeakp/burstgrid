/**
 * burstgrid github-app: creates the GitHub App BurstGrid uses, in one click, and stores its key in SSM.
 *
 *   burstgrid github-app [--org <org>] [--webhook-url <url>] [--region <r>] [--no-open]
 *   burstgrid github-app --set-webhook <url>      # point the App's webhook at a deployed scheduler
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appName, buildManifest, exchangeCode, newAppUrl, redirectPage, setAppWebhook } from '../src/github/app-manifest.js';

const HELP = `
Usage: burstgrid github-app [--org <org>] [--webhook-url <url>] [--region <region>] [--no-open]
       burstgrid github-app --set-webhook <url>

Creates the GitHub App BurstGrid uses to register runners, in your account or an
organization (--org), with the workflow_job webhook already set up. Opens your browser:
review the App on GitHub, click "Create", then choose the repositories to install it on.

The App's private key goes to SSM (<prefix>/github-app-private-key) and its ID to
deploy/terraform/terraform.tfvars. \`burstgrid up\` runs this for you.

--set-webhook <url>  Points the App's webhook at <url>, signed with the webhook secret in SSM.
`.trim();

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tfvarsPath = path.join(root, 'deploy', 'terraform', 'terraform.tfvars');
const appInfoPath = path.join(root, 'deploy', 'terraform', '.github-app.json');
const args = process.argv.slice(2);
const flag = (n: string) => args.includes(`--${n}`);
const opt = (n: string) => { const i = args.indexOf(`--${n}`); return i === -1 ? undefined : args[i + 1]; };

if (flag('help') || flag('h')) { console.log(HELP); process.exit(0); }

function fail(msg: string, ...hints: string[]): never {
  console.error(`[github-app] ${msg}`);
  for (const h of hints) console.error(`  ${h}`);
  process.exit(1);
}

const tfvars = () => fs.existsSync(tfvarsPath) ? fs.readFileSync(tfvarsPath, 'utf-8') : '';
const tfvar = (name: string) => tfvars().match(new RegExp(`^${name}\\s*=\\s*"?([^"\\n]+?)"?\\s*(#.*)?$`, 'm'))?.[1];
const region = opt('region') ?? tfvar('aws_region') ?? process.env.AWS_REGION ?? 'us-east-1';
const prefix = opt('prefix') ?? tfvar('ssm_parameter_prefix') ?? '/burstgrid';

function aws(cmdArgs: string[], what: string): string {
  const r = spawnSync('aws', [...cmdArgs, '--region', region], { encoding: 'utf-8' });
  if (r.error) fail('the AWS CLI is not installed: https://aws.amazon.com/cli/');
  if (r.status !== 0) fail(`${what}: ${r.stderr.trim().split('\n')[0]}`);
  return r.stdout.trim();
}

function ssmGet(name: string): string {
  return aws(['ssm', 'get-parameter', '--name', name, '--with-decryption', '--query', 'Parameter.Value', '--output', 'text'], `could not read ${name} from SSM`);
}

function openBrowser(url: string): void {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const cmdArgs = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  spawnSync(cmd, cmdArgs, { stdio: 'ignore' });
}

function writeAppId(id: number): void {
  const current = tfvars();
  const line = `github_app_id = ${id}`;
  const next = /^github_app_id\s*=.*$/m.test(current)
    ? current.replace(/^github_app_id\s*=.*$/m, line)
    : `${current.replace(/\n*$/, '\n')}${line}\n`;
  fs.mkdirSync(path.dirname(tfvarsPath), { recursive: true });
  fs.writeFileSync(tfvarsPath, next);
}

// ── --set-webhook ────────────────────────────────────────────────────────────

const setWebhook = opt('set-webhook');
if (setWebhook) {
  if (!/^https?:\/\//.test(setWebhook)) fail(`"${setWebhook}" is not a URL.`);
  const appId = Number(tfvar('github_app_id'));
  if (!appId) fail(`no github_app_id in ${path.relative(root, tfvarsPath)}. Run \`burstgrid github-app\` first.`);
  const pem = ssmGet(`${prefix}/github-app-private-key`);
  const secret = tfvar('webhook_secret') ?? ssmGet(`${prefix}/webhook-secret`);
  try {
    await setAppWebhook(appId, pem, setWebhook, secret);
  } catch (err) {
    fail((err as Error).message);
  }
  console.log(`[github-app] App ${appId} now sends workflow_job events to ${setWebhook}`);
  process.exit(0);
}

// ── Create the App ───────────────────────────────────────────────────────────

if (tfvar('github_app_id') && Number(tfvar('github_app_id')) > 0 && !flag('force')) {
  console.log(`[github-app] github_app_id is already set in ${path.relative(root, tfvarsPath)}; pass --force to create another App.`);
  process.exit(0);
}

const org = opt('org');
const domain = tfvar('scheduler_domain_name');
// Without a domain the scheduler's address only exists after deploy; `up` sets the real URL then.
const webhookUrl = opt('webhook-url') ?? (domain ? `https://${domain}/webhook/github` : 'https://burstgrid.invalid/webhook/github');
const state = crypto.randomBytes(16).toString('hex');

const created = await new Promise<{ id: number; slug: string; owner: string }>((resolve, reject) => {
  let redirectUrl = '';
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/') {
      const manifest = buildManifest({ name: appName(org ?? 'app'), webhookUrl, redirectUrl });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(redirectPage(newAppUrl(org, state), manifest));
      return;
    }
    if (url.pathname !== '/callback') { res.writeHead(404).end(); return; }
    if (url.searchParams.get('state') !== state) { res.writeHead(400).end('State mismatch: start again with burstgrid github-app.'); return; }
    void (async () => {
      try {
        const app = await exchangeCode(url.searchParams.get('code') ?? '');
        aws(['ssm', 'put-parameter', '--name', `${prefix}/github-app-private-key`, '--type', 'SecureString', '--value', app.pem, '--overwrite'],
          'could not store the App private key in SSM');
        writeAppId(app.id);
        fs.writeFileSync(appInfoPath, JSON.stringify({ id: app.id, slug: app.slug, owner: app.owner }, null, 2) + '\n');
        const install = `https://github.com/apps/${app.slug}/installations/new`;
        res.writeHead(302, { Location: install }).end();
        server.close();
        resolve(app);
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain' }).end(`Could not finish creating the App: ${(err as Error).message}`);
        server.close();
        reject(err);
      }
    })();
  });
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address() as { port: number };
    redirectUrl = `http://127.0.0.1:${port}/callback`;
    const start = `http://127.0.0.1:${port}/`;
    console.log(`\n[github-app] Create the BurstGrid GitHub App${org ? ` in ${org}` : ''}:`);
    console.log(`  1. Review it on GitHub and click "Create GitHub App".`);
    console.log(`  2. Choose the repositories BurstGrid should run jobs for, and click "Install".`);
    console.log(`\n  ${flag('no-open') ? 'Open' : 'Opening'} ${start}\n`);
    if (!flag('no-open')) openBrowser(start);
  });
  setTimeout(() => { server.close(); reject(new Error('timed out after 10 minutes')); }, 10 * 60_000).unref();
}).catch(err => fail(`App not created: ${(err as Error).message}`));

console.log(`[github-app] Created App ${created.slug} (ID ${created.id}); key stored in SSM ${prefix}/github-app-private-key.`);
console.log(`[github-app] If you closed the install page: https://github.com/apps/${created.slug}/installations/new`);
