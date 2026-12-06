#!/usr/bin/env node
/**
 * burstgrid up — one command from an AWS account to a running deployment.
 *
 *   npx burstgrid up [--region us-west-2] [--bucket my-bucket] (--domain hooks.example.com --zone-id Z123 | --allow-http) [--build-images] [--bake-ami] [--arch arm64|x86_64|both]
 *
 * Runs, in order: setup (skipped if deploy/terraform/terraform.tfvars exists) -> rootfs/kernel check
 * (built and uploaded with --build-images) -> bake-ami (with --bake-ami) -> deploy -> init -> doctor.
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
  console.log('Usage: burstgrid up [--region <r>] [--bucket <b>] (--domain <d> --zone-id <z> | --allow-http) [--build-images] [--bake-ami] [--arch arm64|x86_64|both] [--skip-doctor]');
  process.exit(0);
}

const cli = process.argv[1];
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
const missing = ARCHES.flatMap(a => [`rootfs-${a.label}.img.gz`, `vmlinux-${a.fc}`]).filter(k => !inS3(k));
if (missing.length > 0) {
  if (!flag('build-images')) {
    fail(`Missing in s3://${bucket}: ${missing.join(', ')}.`,
      'Re-run with --build-images (needs Docker on a Linux host), or upload them as printed by `burstgrid setup`.');
  }
  if (spawnSync('docker', ['--version'], { stdio: 'ignore' }).error) fail('docker not found; it is required for --build-images.');
  for (const a of ARCHES) {
    if (missing.includes(`rootfs-${a.label}.img.gz`)) {
      step(`build ${a.label} rootfs image`, './scripts/build-rootfs.sh', ['rootfs/template/Dockerfile', `/tmp/rootfs-${a.label}.img`, '4G', a.docker, '--compress']);
      step(`upload ${a.label} rootfs image`, 'aws', ['s3', 'cp', `/tmp/rootfs-${a.label}.img.gz`, `s3://${bucket}/rootfs-${a.label}.img.gz`, '--region', region]);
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
if (!flag('skip-doctor')) {
  console.log('\n==> doctor: security and operability checks');
  spawnSync(process.execPath, [...process.execArgv, cli, 'doctor'], { cwd: root, stdio: 'inherit' }); // warnings don't fail the deploy
}

console.log('\nDone. Next:');
console.log('  1. Webhook URL:    terraform -chdir=deploy/terraform output -raw github_webhook_url');
console.log(`  2. Webhook secret: aws ssm get-parameter --name /burstgrid/webhook-secret --with-decryption --region ${region} --query Parameter.Value --output text`);
console.log('  3. Add that URL + secret as a GitHub webhook (event: Workflow jobs), then use `runs-on: [self-hosted, burstgrid:size=large]`.\n');
