#!/usr/bin/env node
/**
 * burstgrid setup — scaffold deploy/terraform/terraform.tfvars from live AWS resources.
 *
 * Auto-detects your default VPC, first public subnet, and the latest Ubuntu 24.04
 * ARM64 AMI. Generates webhook and worker secrets, storing them in SSM by
 * default. Writes terraform.tfvars ready for `burstgrid deploy`.
 *
 * Usage:
 *   npx burstgrid setup                     # bucket name derived from account ID
 *   npx burstgrid setup --bucket my-bucket
 *   npx burstgrid setup --region us-west-2
 *   npx burstgrid setup --ami ami-0abc123456789   # skip detection, use this AMI
 *   npx burstgrid setup --secret-source terraform # legacy: write secrets to tfvars
 *   npx burstgrid setup --force             # overwrite existing terraform.tfvars
 *   npx burstgrid setup --domain burstgrid.example.com --zone-id Z0123456789  # HTTPS webhook (ALB + ACM)
 *   npx burstgrid setup --allow-http         # trial only: plain-HTTP webhook, no domain needed
 */

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline/promises';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

const args = process.argv.slice(2);
function flag(name: string) { return args.includes(`--${name}`); }
function opt(name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i !== -1 ? args[i + 1] : undefined;
}

const force  = flag('force');
let region: string | undefined = opt('region') ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION;
const amiOverride = opt('ami');
const domain = opt('domain');
const zoneId = opt('zone-id');
if (!!domain !== !!zoneId) bail('--domain and --zone-id must be given together.');
const allowHttp = flag('allow-http');
if (!domain && !allowHttp) {
  bail(
    'The GitHub webhook endpoint must use HTTPS.',
    '  Pass --domain <name> --zone-id <Route53 zone ID> (a certificate and DNS record are created for you),',
    '  or --allow-http for a trial with a plain-HTTP webhook.',
  );
}
const secretSource = opt('secret-source') ?? 'ssm';
if (secretSource !== 'ssm' && secretSource !== 'terraform') {
  bail('--secret-source must be either "ssm" or "terraform".');
}

// ── AWS CLI helper ────────────────────────────────────────────────────────────

function awsCli(cliArgs: string[], failHint: string): string {
  // Account and region-list lookups run before a region is chosen; us-east-1 always answers them.
  const all = [...cliArgs, '--region', region ?? 'us-east-1'];
  const result = spawnSync('aws', all, { encoding: 'utf-8' });

  if (result.error) {
    if ((result.error as NodeJS.ErrnoException).code === 'ENOENT') {
      bail(
        'AWS CLI not found.',
        'Install it: https://aws.amazon.com/cli/',
      );
    }
    bail(`AWS CLI error: ${result.error.message}`);
  }

  if (result.status !== 0) {
    const stderr = result.stderr?.trim() ?? '';
    const lines = [failHint];
    if (stderr) lines.push(`  AWS said: ${stderr.split('\n')[0]}`);
    if (isCredentialError(stderr)) {
      lines.push(
        '  Fix: run `aws configure` or export AWS_ACCESS_KEY_ID + AWS_SECRET_ACCESS_KEY',
        '  Docs: https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-quickstart.html',
      );
    }
    bail(...lines);
  }

  return result.stdout.trim();
}

function isCredentialError(stderr: string) {
  return /Unable to locate credentials|NoCredentialProviders|ExpiredToken|InvalidClientTokenId/i.test(stderr);
}

function bail(...lines: string[]): never {
  console.error('\n[setup] ' + lines[0]);
  for (const l of lines.slice(1)) console.error(l);
  process.exit(1);
}

function ok(label: string, value: string) {
  const tick = '\x1b[32m✓\x1b[0m';
  console.log(`  ${tick} ${label.padEnd(28)} ${value}`);
}

// ── Main ─────────────────────────────────────────────────────────────────────

console.log('\nBurstGrid setup\n');

// 1. Verify credentials + resolve account ID and region
let identity: { Account: string };
try {
  identity = JSON.parse(awsCli(
    ['sts', 'get-caller-identity', '--output', 'json'],
    'AWS credentials not found or expired.',
  ));
} catch {
  bail(
    'AWS credentials not found or expired.',
    '  Fix: run `aws configure` or export AWS_ACCESS_KEY_ID + AWS_SECRET_ACCESS_KEY',
  );
}

const accountId      = identity!.Account;

// Ask for a region unless --region / AWS_REGION supplied one. Lists the regions enabled for this account.
async function chooseRegion(): Promise<string> {
  if (!process.stdin.isTTY) {
    bail('No region given.', '  Pass --region <name> (for example us-west-2) or set AWS_REGION.');
  }
  const names = awsCli(
    ['ec2', 'describe-regions', '--query', 'Regions[].RegionName', '--output', 'text'],
    'Could not list AWS regions.',
  ).split(/\s+/).filter(Boolean).sort();
  const configured = spawnSync('aws', ['configure', 'get', 'region'], { encoding: 'utf-8' }).stdout?.trim() || undefined;

  console.log('\nWhich AWS region should BurstGrid run in?\n');
  names.forEach((n, i) => console.log(`  ${String(i + 1).padStart(2)}) ${n}${n === configured ? '   (your aws configure default)' : ''}`));

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  for (;;) {
    let answer: string;
    try {
      answer = (await rl.question(`\nNumber or region name${configured ? ` [${configured}]` : ''}: `)).trim();
    } catch {
      rl.close();
      bail('No region selected.', '  Pass --region <name> to skip the prompt.');
    }
    const pick = answer === '' && configured ? configured : names.includes(answer) ? answer : names[Number(answer) - 1];
    if (pick) { rl.close(); return pick; }
    console.log(`  "${answer}" is not in the list.`);
  }
}

region ??= await chooseRegion();
const resolvedRegion = region;
ok('Account', `${accountId} (${resolvedRegion})`);

// 2. Default VPC
const rawVpc = awsCli(
  ['ec2', 'describe-vpcs',
    '--filters', 'Name=isDefault,Values=true',
    '--query', 'Vpcs[0].VpcId', '--output', 'text'],
  'Could not detect default VPC.',
);
if (!rawVpc || rawVpc === 'None') {
  bail(
    'No default VPC found in ' + resolvedRegion + '.',
    '  Fix: run `aws ec2 create-default-vpc --region ' + resolvedRegion + '`',
    '  Or pass an existing VPC ID with --vpc-id and edit the generated file.',
  );
}
const vpcId = rawVpc;
ok('Default VPC', vpcId);

// 3. First public subnet in the default VPC
const rawSubnet = awsCli(
  ['ec2', 'describe-subnets',
    '--filters', `Name=vpc-id,Values=${vpcId}`, 'Name=map-public-ip-on-launch,Values=true',
    '--query', 'Subnets[0].SubnetId', '--output', 'text'],
  `Could not find a public subnet in ${vpcId}.`,
);
if (!rawSubnet || rawSubnet === 'None') {
  bail(
    `No public subnets found in ${vpcId}.`,
    '  Fix: enable "Auto-assign public IPv4" on a subnet, or create a default subnet:',
    `  aws ec2 create-default-subnet --availability-zone ${resolvedRegion}a`,
  );
}
const subnetId = rawSubnet;
ok('Public subnet', subnetId);

// The scheduler always runs behind an ALB with an ASG spanning two availability zones.
const subnetRows = awsCli(
  ['ec2', 'describe-subnets',
    '--filters', `Name=vpc-id,Values=${vpcId}`, 'Name=map-public-ip-on-launch,Values=true',
    '--query', 'Subnets[].[SubnetId,AvailabilityZone]', '--output', 'text'],
  `Could not list public subnets in ${vpcId}.`,
).split('\n').map(l => l.split(/\s+/));
const subnetByAz = new Map<string, string>();
for (const [id, az] of subnetRows) if (id && az && !subnetByAz.has(az)) subnetByAz.set(az, id);
const haSubnetIds = [...subnetByAz.values()].slice(0, 2);
if (haSubnetIds.length < 2) {
  bail(
    `The scheduler needs public subnets in at least two AZs of ${vpcId}; found ${haSubnetIds.length}.`,
    `  Fix: aws ec2 create-default-subnet --availability-zone ${resolvedRegion}b`,
  );
}
ok('Scheduler subnets', haSubnetIds.join(', '));

// 4. Latest Ubuntu 24.04 ARM64 AMI (Canonical owner ID 099720109477)
let amiId: string;
if (amiOverride) {
  amiId = amiOverride;
  ok('AMI', amiId);
} else {
  const rawAmi = awsCli(
    ['ec2', 'describe-images',
      '--owners', '099720109477',
      '--filters', 'Name=name,Values=ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-arm64-server-*',
      '--query', 'sort_by(Images,&CreationDate)[-1].ImageId', '--output', 'text'],
    'Could not find Ubuntu 24.04 ARM64 AMI.',
  );
  if (!rawAmi || rawAmi === 'None') {
    bail(
      `Ubuntu 24.04 ARM64 AMI not found in ${resolvedRegion}.`,
      '  This AMI should exist in every commercial region.',
      '  Fix: check your region spelling, or find the AMI manually at https://cloud-images.ubuntu.com/locator/ec2/',
      '  then edit the generated terraform.tfvars, or pass --ami <id> to skip detection.',
    );
  }
  amiId = rawAmi;
  ok('Ubuntu 24.04 ARM64 AMI', amiId);
}

// 5. S3 bucket name
const bucket = opt('bucket') ?? process.env.BURSTGRID_S3_BUCKET ?? `burstgrid-${accountId}`;
ok('S3 bucket', bucket);

// 6. Optional x86 AMI for mixed-arch fleets
let x86AmiId: string | undefined;
if (!amiOverride) {
  const rawX86Ami = awsCli(
    ['ec2', 'describe-images',
      '--owners', '099720109477',
      '--filters', 'Name=name,Values=ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*',
      '--query', 'sort_by(Images,&CreationDate)[-1].ImageId', '--output', 'text'],
    'Could not find Ubuntu 24.04 x86_64 AMI.',
  );
  if (rawX86Ami && rawX86Ami !== 'None') {
    x86AmiId = rawX86Ami;
    ok('Ubuntu 24.04 x86_64 AMI', x86AmiId);
  }
}
// 7. Generate secrets. SSM is the production default: instance bootstrap reads
// these with its IAM role, keeping both state and launch-template user data clean.
const webhookSecret = crypto.randomBytes(24).toString('hex');
const workerToken   = crypto.randomBytes(24).toString('hex');
ok('Webhook secret', '(generated)');
ok('Worker token',   '(generated)');

if (secretSource === 'ssm') {
  const overwrite = force ? ['--overwrite'] : [];
  awsCli(
    ['ssm', 'put-parameter', '--name', '/burstgrid/webhook-secret', '--type', 'SecureString', '--value', webhookSecret, ...overwrite],
    'Could not store webhook secret in SSM. Use --force to replace an existing parameter.',
  );
  awsCli(
    ['ssm', 'put-parameter', '--name', '/burstgrid/worker-token', '--type', 'SecureString', '--value', workerToken, ...overwrite],
    'Could not store worker token in SSM. Use --force to replace an existing parameter.',
  );
  ok('Secret source', 'SSM Parameter Store (/burstgrid)');
}

// ── Write terraform.tfvars ────────────────────────────────────────────────────

const tfDir  = path.join(root, 'deploy', 'terraform');
const out    = path.join(tfDir, 'terraform.tfvars');

if (fs.existsSync(out) && !force) {
  bail(
    `${path.relative(root, out)} already exists.`,
    '  Pass --force to overwrite, or edit it manually.',
  );
}

if (!fs.existsSync(tfDir)) fs.mkdirSync(tfDir, { recursive: true });

fs.writeFileSync(out, [
  `aws_region          = "${resolvedRegion}"`,
  `vpc_id              = "${vpcId}"`,
  `nat_subnet_id       = "${subnetId}"`,
  `scheduler_ami       = "${amiId}"`,
  `worker_ami          = "${amiId}"`,
  ...(x86AmiId ? [`worker_ami_x86     = "${x86AmiId}"  # x86_64 fleet AMI`] : []),
  `s3_artifacts_bucket = "${bucket}"`,
  `scheduler_subnet_ids = [${haSubnetIds.map(s => `"${s}"`).join(', ')}]`,
  ...(domain ? [
    `scheduler_domain_name = "${domain}"`,
    `route53_zone_id = "${zoneId}"`,
  ] : [`scheduler_allow_http = true  # trial only: webhook is plain HTTP`]),
  ...(secretSource === 'terraform' ? [
    `secret_source      = "terraform"`,
    `webhook_secret     = "${webhookSecret}"`,
    `worker_token       = "${workerToken}"`,
  ] : []),
  '',
].join('\n'), 'utf-8');

console.log(`\n  Wrote ${path.relative(root, out)}\n`);
console.log('Next steps:');
console.log('');
console.log('  1. Request AWS vCPU quota increase (required for running multiple workers):');
console.log(`       https://${resolvedRegion}.console.aws.amazon.com/servicequotas/home/services/ec2/quotas`);
console.log('       Search "Running On-Demand Standard (A, C, D, H, I, M, R, T, Z) instances"');
console.log('       Each c6g.metal worker uses 64 vCPUs. Default account limit is often 32-64.');
console.log('       Also request "All Standard (A, C, D, H, I, M, R, T, Z) Spot Instance Requests".');
console.log('');
console.log('  2. Build rootfs images and upload to S3 (run on an ARM64 host with Docker):');
console.log('       # Default rootfs — for standard CI jobs:');
console.log('       ./scripts/build-rootfs.sh rootfs/template/Dockerfile /tmp/rootfs-arm64.img 4G arm64 --compress');
console.log(`       aws s3 cp /tmp/rootfs-arm64.img.gz s3://${bucket}/rootfs-arm64.img.gz`);
console.log('       # Docker-heavy rootfs — for jobs with Docker-in-Docker, databases, etc.:');
console.log('       ./scripts/build-rootfs.sh rootfs/ubuntu-docker/Dockerfile /tmp/rootfs-arm64-ubuntu-docker.img 16G arm64 --compress');
console.log(`       aws s3 cp /tmp/rootfs-arm64-ubuntu-docker.img.gz s3://${bucket}/rootfs-arm64-ubuntu-docker.img.gz`);
console.log('       # Download the Firecracker-compatible ARM64 kernel:');
console.log(`       curl -fsSL https://s3.amazonaws.com/spec.ccfc.min/firecracker-ci/v1.9/aarch64/vmlinux-6.1.102 -o /tmp/vmlinux-aarch64`);
console.log(`       aws s3 cp /tmp/vmlinux-aarch64 s3://${bucket}/vmlinux-aarch64`);
if (x86AmiId) {
  console.log('       # x86_64 fleets (amd64 / DinD jobs) — build on any Linux host with Docker, or use `burstgrid up --build-images --arch both`:');
  console.log('       ./scripts/build-rootfs.sh rootfs/template/Dockerfile /tmp/rootfs-x86_64.img 4G amd64 --compress');
  console.log(`       aws s3 cp /tmp/rootfs-x86_64.img.gz s3://${bucket}/rootfs-x86_64.img.gz`);
  console.log(`       curl -fsSL https://s3.amazonaws.com/spec.ccfc.min/firecracker-ci/v1.9/x86_64/vmlinux-6.1.102 -o /tmp/vmlinux-x86_64`);
  console.log(`       aws s3 cp /tmp/vmlinux-x86_64 s3://${bucket}/vmlinux-x86_64`);
}
console.log('');
console.log('  3. Bake a worker AMI (recommended default — workers boot ready, no S3 download):');
console.log('       npx burstgrid bake-ami --source-ami <stock-ubuntu-ami>');
console.log('       # writes the baked AMI ID into worker_ami below automatically.');
console.log('       # Skip this step to fall back to downloading rootfs/vmlinux from S3 at boot (slower, still supported).');
console.log('');
console.log('  4. Set GitHub credentials (choose one):');
console.log('       GitHub App (recommended):  export GITHUB_APP_ID=<id> GITHUB_PRIVATE_KEY_PATH=<path>');
console.log('       Personal access token:     export GITHUB_TOKEN=<token>  (fine-grained, repo scope)');
console.log('');
console.log('  5. Deploy infrastructure:');
console.log('       npx burstgrid deploy');
console.log('');
console.log('  6. Populate burstgrid.config.yaml with the new launch template IDs:');
console.log('       npx burstgrid init');
console.log('');
console.log('  7. Register GitHub webhook:');
console.log('       GitHub repo → Settings → Webhooks → Add webhook');
console.log(`       Payload URL:   http://<scheduler-ip>:8080/webhook`);
console.log('       Content type:  application/json');
console.log(`       Secret:        ${secretSource === 'ssm' ? '<value in SSM /burstgrid/webhook-secret>' : '<webhook_secret from deploy/terraform/terraform.tfvars>'}`);
console.log('       Events:        select "Workflow jobs" (workflow_job)');
console.log('');
