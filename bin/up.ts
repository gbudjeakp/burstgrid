#!/usr/bin/env node
/**
 * burstgrid up — one command from an AWS account to a running deployment.
 *
 *   pnpm burstgrid up [--region us-west-2] [--bucket my-bucket] (--domain hooks.example.com --zone-id Z123 | --allow-http) [--image full|minimal] [--build-images] [--bake-ami] [--arch arm64|x86_64|both]
 *
 * Runs, in order: setup (skipped if deploy/terraform/terraform.tfvars exists) -> rootfs/kernel check
 * (downloaded from the published VM images, or built with --build-images) -> bake-ami (with --bake-ami) -> deploy -> init -> doctor.
 * Every step is idempotent; re-run after fixing whatever it reports.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tfDir = path.join(root, 'deploy', 'terraform');
const tfvars = path.join(tfDir, 'terraform.tfvars');
const args = process.argv.slice(2);
const flag = (n: string) => args.includes(`--${n}`);
const opt = (n: string) => { const i = args.indexOf(`--${n}`); return i === -1 ? undefined : args[i + 1]; };

if (flag('help') || flag('h')) {
  console.log(`Usage: burstgrid up [--region <r>] [--bucket <b>] (--domain <d> --zone-id <z> | --allow-http)
                    [--image full|minimal] [--build-images] [--bake-ami] [--arch arm64|x86_64|both] [--skip-doctor]
                    [--org <github-org>] [--no-github-app] [--request-quota]

  --image full     VM image with the tools of GitHub's ubuntu-latest (default)
  --image minimal  git, Docker and the runner only: smaller and faster to copy
  --build-images   build the image here instead of downloading the published one (needs Docker on Linux)
  --org <org>      create the GitHub App in this organization instead of your account
  --no-github-app  skip creating a GitHub App (use GITHUB_TOKEN or an App you made yourself)
  --request-quota  ask AWS for enough vCPU quota to run a bare-metal worker, if the account lacks it`);
  process.exit(0);
}

const cli = process.argv[1];
/** Published by .github/workflows/images.yml. BURSTGRID_IMAGES_URL points at a mirror or fork instead. */
const IMAGES_URL = process.env.BURSTGRID_IMAGES_URL ?? 'https://github.com/gbudjeakp/burstgrid/releases/download/vm-images';
const passthrough = [
  ...['region', 'bucket', 'domain', 'zone-id'].flatMap(n => (opt(n) ? [`--${n}`, opt(n)!] : [])),
  ...(flag('allow-http') ? ['--allow-http'] : []),
];

function fail(msg: string, ...hints: string[]): never {
  console.error(`\n[up] ${msg}`);
  for (const h of hints) console.error(`  ${h}`);
  process.exit(1);
}

function step(title: string, cmd: string, cmdArgs: string[], cwd = root): void {
  console.log(`\n==> ${title}`);
  const r = spawnSync(cmd, cmdArgs, { cwd, stdio: 'inherit' });
  if (r.status !== 0) fail(`"${title}" failed (exit ${r.status ?? 'signal'}). Fix the error above and re-run \`burstgrid up\`.`);
}

function burstgrid(title: string, sub: string, extra: string[] = []): void {
  step(title, process.execPath, [...process.execArgv, cli, sub, ...extra]);
}

const tfvar = (name: string) => fs.existsSync(tfvars)
  ? fs.readFileSync(tfvars, 'utf-8').match(new RegExp(`^${name}\\s*=\\s*"([^"]+)"`, 'm'))?.[1]
  : undefined;

for (const [tool, url] of [['aws', 'https://aws.amazon.com/cli/'], ['terraform', 'https://developer.hashicorp.com/terraform/install']] as const) {
  if (spawnSync(tool, ['--version'], { stdio: 'ignore' }).error) fail(`${tool} not found.`, `Install it: ${url}`);
}

// 1. Config + secrets
if (fs.existsSync(tfvars)) console.log(`\n==> setup skipped: ${path.relative(root, tfvars)} exists (delete it or run \`burstgrid setup --force\` to regenerate)`);
else burstgrid('setup: detect VPC/AMI, generate secrets in SSM', 'setup', passthrough);

const bucket = opt('bucket') ?? process.env.BURSTGRID_S3_BUCKET ?? tfvar('s3_artifacts_bucket');
const region = opt('region') ?? tfvar('aws_region') ?? process.env.AWS_REGION ?? 'us-east-1';
if (!bucket) fail('Could not determine the S3 bucket.', 'Pass --bucket <name> or set s3_artifacts_bucket in deploy/terraform/terraform.tfvars.');

// 1b. GitHub App: created in one browser click, unless there is one already or a token is used instead.
// github_app_id is a number, so unquoted; tfvar() only reads quoted strings.
const usesApp = () => Number((fs.existsSync(tfvars) ? fs.readFileSync(tfvars, 'utf-8') : '').match(/^github_app_id\s*=\s*"?(\d+)/m)?.[1] ?? 0) > 0;
if (!usesApp() && !process.env.GITHUB_TOKEN && !flag('no-github-app')) {
  burstgrid('github-app: create the GitHub App (opens your browser)', 'github-app', ['--region', region, ...(opt('org') ? ['--org', opt('org')!] : [])]);
}

// 1c. vCPU quota: one bare-metal worker needs 64 vCPUs, and new accounts often allow fewer.
const QUOTAS = [
  { code: 'L-1216C47A', name: 'On-Demand Standard instances' },
  { code: 'L-34B43A08', name: 'Standard Spot Instance Requests' },
];
const NEEDED_VCPUS = 72; // one 64-vCPU metal host plus the scheduler
for (const q of QUOTAS) {
  const r = spawnSync('aws', ['service-quotas', 'get-service-quota', '--service-code', 'ec2', '--quota-code', q.code,
    '--region', region, '--query', 'Quota.Value', '--output', 'text'], { encoding: 'utf-8' });
  const value = Number(r.stdout?.trim());
  if (r.status !== 0 || !Number.isFinite(value) || value >= NEEDED_VCPUS) continue;
  if (flag('request-quota')) {
    step(`request ${q.name} vCPU quota of 256 (AWS reviews it; usually minutes to a day)`, 'aws',
      ['service-quotas', 'request-service-quota-increase', '--service-code', 'ec2', '--quota-code', q.code, '--desired-value', '256', '--region', region]);
  } else {
    console.log(`\n[up] WARN: your ${q.name} quota in ${region} is ${value} vCPUs; a bare-metal worker needs 64.`);
    console.log('     Workers will fail to launch until it is raised. Re-run with --request-quota to ask AWS for 256.');
  }
}

// 2. VM images the workers boot from
const inS3 = (key: string) => spawnSync('aws', ['s3', 'ls', `s3://${bucket}/${key}`, '--region', region], { stdio: 'ignore' }).status === 0;
// Architectures to prepare: arm64 always (unless --arch x86_64), x86_64 when requested or when an x86 AMI is configured.
const archOpt = opt('arch');
if (archOpt && !['arm64', 'x86_64', 'both'].includes(archOpt)) fail('--arch must be arm64, x86_64 or both.');
const wantArm = archOpt !== 'x86_64';
const wantX86 = archOpt === 'x86_64' || archOpt === 'both' || (!archOpt && !!tfvar('worker_ami_x86'));
const ARCHES = [
  ...(wantArm ? [{ label: 'arm64', docker: 'arm64', fc: 'aarch64' }] : []),
  ...(wantX86 ? [{ label: 'x86_64', docker: 'amd64', fc: 'x86_64' }] : []),
];
const variant = opt('image') ?? 'full';
if (!['full', 'minimal'].includes(variant)) fail('--image must be full or minimal.');
const missing = ARCHES.flatMap(a => [`rootfs-${a.label}.img.gz`, `vmlinux-${a.fc}`]).filter(k => !inS3(k));
if (missing.length > 0) {
  const build = flag('build-images');
  if (build && spawnSync('docker', ['--version'], { stdio: 'ignore' }).error) fail('docker not found; it is required for --build-images.');
  for (const a of ARCHES) {
    if (missing.includes(`rootfs-${a.label}.img.gz`)) {
      const s3Key = `s3://${bucket}/rootfs-${a.label}.img.gz`;
      if (build) {
        const dockerfile = variant === 'full' ? 'rootfs/ubuntu-full/Dockerfile' : 'rootfs/ubuntu-docker/Dockerfile';
        step(`build ${variant} ${a.label} VM image`, './scripts/build-rootfs.sh', [dockerfile, `/tmp/rootfs-${a.label}.img`, variant === 'full' ? '16G' : '4G', a.docker, '--compress']);
        step(`upload ${a.label} VM image`, 'aws', ['s3', 'cp', `/tmp/rootfs-${a.label}.img.gz`, s3Key, '--region', region]);
      } else {
        // Straight from the release into S3: nothing is written to this machine's disk.
        const url = `${IMAGES_URL}/rootfs-${variant}-${a.label}.img.gz`;
        if (spawnSync('curl', ['-fsIL', '--retry', '2', '-o', '/dev/null', url]).status !== 0) {
          fail(`no published ${variant} ${a.label} VM image at ${url}.`,
            'Build it here instead: re-run with --build-images (needs Docker).',
            'Or point BURSTGRID_IMAGES_URL at a release that has it.');
        }
        // Under a temporary key first: a copy cut short must not look like an image on the next run.
        step(`copy the published ${variant} ${a.label} VM image to S3`, 'bash', ['-o', 'pipefail', '-c',
          'curl -fSL --retry 3 "$1" | aws s3 cp - "$2.partial" --region "$3" && aws s3 mv "$2.partial" "$2" --region "$3" '
          + '|| { aws s3 rm "$2.partial" --region "$3" >/dev/null 2>&1; exit 1; }', 'copy', url, s3Key, region]);
      }
    }
    if (missing.includes(`vmlinux-${a.fc}`)) {
      step(`download ${a.label} Firecracker kernel`, 'curl', ['-fsSL', `https://s3.amazonaws.com/spec.ccfc.min/firecracker-ci/v1.9/${a.fc}/vmlinux-6.1.102`, '-o', `/tmp/vmlinux-${a.fc}`]);
      step(`upload ${a.label} kernel`, 'aws', ['s3', 'cp', `/tmp/vmlinux-${a.fc}`, `s3://${bucket}/vmlinux-${a.fc}`, '--region', region]);
    }
  }
}

// 3. Optional baked AMI (faster worker boot)
if (flag('bake-ami')) {
  for (const a of ARCHES) {
    const source = tfvar(a.label === 'x86_64' ? 'worker_ami_x86' : 'worker_ami');
    if (!source) fail(`${a.label === 'x86_64' ? 'worker_ami_x86' : 'worker_ami'} not found in terraform.tfvars; needed as the Packer source AMI.`);
    burstgrid(`bake ${a.label} worker AMI`, 'bake-ami', ['--source-ami', source, '--arch', a.label, '--bucket', bucket, '--region', region]);
  }
}

// 4. Infrastructure, then config + health
burstgrid('deploy: build, upload, terraform apply', 'deploy', ['--bucket', bucket, '--region', region]);
burstgrid('init: write launch template IDs into burstgrid.config.yaml', 'init');

const webhookUrl = spawnSync('terraform', [`-chdir=${tfDir}`, 'output', '-raw', 'github_webhook_url'], { encoding: 'utf-8' }).stdout?.trim();
if (usesApp() && webhookUrl) burstgrid('github-app: point the App webhook at the scheduler', 'github-app', ['--set-webhook', webhookUrl, '--region', region]);
if (!flag('skip-doctor')) {
  console.log('\n==> doctor: security and operability checks');
  spawnSync(process.execPath, [...process.execArgv, cli, 'doctor'], { cwd: root, stdio: 'inherit' }); // warnings don't fail the deploy
}

const appInfo = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(tfDir, '.github-app.json'), 'utf-8')) as { slug: string }; } catch { return undefined; }
})();
console.log('\nDone.');
if (usesApp()) {
  console.log('  The GitHub App already sends workflow_job events to the scheduler.');
  if (appInfo) console.log(`  Add or remove repositories: https://github.com/apps/${appInfo.slug}/installations/new`);
} else {
  console.log('  Add a GitHub webhook (event: Workflow jobs, content type: application/json):');
  console.log(`    URL:    ${webhookUrl || 'terraform -chdir=deploy/terraform output -raw github_webhook_url'}`);
  console.log(`    Secret: aws ssm get-parameter --name /burstgrid/webhook-secret --with-decryption --region ${region} --query Parameter.Value --output text`);
}
console.log('  Then point a workflow at BurstGrid:  pnpm burstgrid migrate --write\n');
