#!/usr/bin/env node
import { fileURLToPath } from 'url';
import path from 'path';

const cmd = process.argv[2];

const HELP = `
Usage: burstgrid <command> [options]

Commands:
  up        One command: setup, images, deploy, init and doctor (add --build-images, --bake-ami)
  env       List, create (.env with generated secrets) and set environment variables
  scheduler Start the scheduler process
  worker    Start the worker agent process
  setup     Auto-detect VPC/subnet/AMI and write deploy/terraform/terraform.tfvars
  deploy    Build, upload artefacts to S3, and optionally run terraform apply
  build     Build a Firecracker rootfs image from a Dockerfile; optionally push to S3
  bake-ami  Bake a worker AMI (Firecracker + runner + vmlinux + rootfs pre-installed) via Packer
  doctor    Preflight hardening, observability, and spot blast-radius checks
  init      Scaffold burstgrid.config.yaml from live AWS resources
  validate  Parse and validate an existing burstgrid.config.yaml
  github-app Create BurstGrid's GitHub App in one click (up runs this)
  sizes     What burstgrid:size=auto has learned, per job
  ssh       SSH into a burstgrid:debug job's VM (through SSM; no open ports)
  migrate   Point workflows on ubuntu-latest (and other hosted Linux images) at BurstGrid

Run \`burstgrid <command> --help\` for command-specific options.
`.trim();

if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
  console.log(HELP);
  process.exit(0);
}

// Remove the subcommand so each module sees only its own flags via process.argv
process.argv.splice(2, 1);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// tsup builds to .mjs; tsx runs .ts directly as .js
const ext = __filename.endsWith('.mjs') ? '.mjs' : '.js';

switch (cmd) {
  case 'scheduler':
    await import(path.join(__dirname, `scheduler${ext}`));
    break;
  case 'worker':
  case 'worker-agent':
    await import(path.join(__dirname, `worker-agent${ext}`));
    break;
  case 'up':
    await import(path.join(__dirname, `up${ext}`));
    break;
  case 'env':
    await import(path.join(__dirname, `env${ext}`));
    break;
  case 'setup':
    await import(path.join(__dirname, `setup${ext}`));
    break;
  case 'deploy':
    await import(path.join(__dirname, `deploy${ext}`));
    break;
  case 'build':
    await import(path.join(__dirname, `build${ext}`));
    break;
  case 'bake-ami':
    await import(path.join(__dirname, `bake-ami${ext}`));
    break;
  case 'doctor':
    await import(path.join(__dirname, `doctor${ext}`));
    break;
  case 'init':
    await import(path.join(__dirname, `init${ext}`));
    break;
  case 'github-app':
    await import(path.join(__dirname, `github-app${ext}`));
    break;
  case 'sizes':
    await import(path.join(__dirname, `sizes${ext}`));
    break;
  case 'ssh':
    await import(path.join(__dirname, `ssh${ext}`));
    break;
  case 'migrate':
    await import(path.join(__dirname, `migrate${ext}`));
    break;
  case 'validate':
    await import(path.join(__dirname, `validate${ext}`));
    break;
  default:
    console.error(`Unknown command: ${cmd}\n\n${HELP}`);
    process.exit(1);
}
