# BurstGrid

> **Beta — experimental.** Core APIs are stable; schema may change between minor versions.

Self-hosted GitHub Actions runners on Firecracker microVMs. A TypeScript scheduler receives `workflow_job` webhooks, dispatches jobs to EC2 bare-metal hosts over SSE, and each job boots into a dedicated microVM in under 200 ms — isolated kernel, isolated disk, destroyed on exit.

**Good fit:** 20+ concurrent jobs, strict isolation (SOC 2/HIPAA), or mixed CPU + GPU pipelines.
**Not a fit:** <50 jobs/day, already on Kubernetes (use [ARC](https://github.com/actions/actions-runner-controller)), or highly variable load.

→ **[Full docs](https://gbudjeakp.github.io/burstgrid/)** — setup guide, env var reference, production deploy, HA, spot handling, observability.

## Quick start

```bash
# Docker (scheduler + simulated worker)
docker compose -f docker-compose.dev.yml up
node --import tsx/esm scripts/inject-job.ts --count 3
```

Without Docker:

```bash
pnpm install
NODE_ENV=development BURSTGRID_WEBHOOK_SECRET="" GITHUB_TOKEN=dev \
  node --import tsx/esm bin/scheduler.ts                      # terminal 1
BURSTGRID_MODE=simulate node --import tsx/esm bin/worker-agent.ts  # terminal 2
node --import tsx/esm scripts/inject-job.ts --count 5 --size large # terminal 3
```

Forward real webhooks locally: `gh webhook forward --repo=owner/repo --events=workflow_job --url=http://localhost:8080/webhook/github`

### Local AWS dev environment

```bash
make dev-aws   # or: pnpm dev:aws
```

One command: starts [Floci](https://github.com/floci-io/floci) (a local AWS emulator), seeds the same EC2/IAM/SSM/S3/SQS/DynamoDB resources Terraform creates in production, then runs the scheduler and worker agent with hot reload (`tsx watch` — edit code, see it restart automatically). Lets you confirm AWS-touching changes (autoscaling, SSM secrets, the S3 cache) actually work before paying for real AWS. `make dev-aws-stop` tears it down.

## Workflows

```yaml
jobs:
  test:
    runs-on: [self-hosted, linux, burstgrid:size=large]
    steps:
      - uses: actions/checkout@v4
      - run: pnpm test
```

Size via `burstgrid:size=` (small → 8xlarge) and memory tier via `burstgrid:family=compute|general|memory` — see the [docs](https://gbudjeakp.github.io/burstgrid/#config-shape-matrix) for the full table.

## Bin packing and capacity planning

Jobs are placed by 2D (vCPU + memory) best-fit, largest first, and a starving large job can reserve a host to drain. The autoscaler simulates that same placement against current and booting hosts, so it launches for fragmentation and memory pressure, not just summed vCPU. Fleets take an `arch` (`arm64` | `x86_64`), ordered `instanceTypes` for spot-capacity fallback, and an `instanceMemoryMiB` for memory-optimised hosts.

Replay your own job-size mix before choosing fleet sizes: `pnpm bench:pack --histogram mix.json` compares the previous vCPU-only strategy against the current one on cost, utilization and queue wait (options in [scripts/pack-sim.ts](scripts/pack-sim.ts)).

**Big jobs.** Replayed against a memory-heavy mix (`scripts/pack-heavy.json`, 40 jobs/min, 4 h), `c6g.metal` (126 GiB usable) could not place 275 jobs of `size=4xlarge,family=memory` (128 GiB). `m6g.metal` (256 GiB) placed all of them at the lowest cost. Use a dedicated heavy fleet on a bigger host and keep `c6g.metal` for small jobs:

| Host (vCPU / GiB) | Unplaceable | Peak hosts | Cost (4 h) |
|---|---|---|---|
| c6g.metal (64 / 126) | 275 | 68 | $568 |
| m6g.metal (64 / 254) | 0 | 87 | $809 |
| m5.metal x86 (96 / 382) | 0 | 56 | $1,006 |
| r6g.metal (64 / 510) | 0 | 85 | $1,043 |

**More than one GitHub App.** Each App has its own 15k/h API quota. List `extraApps` under `scheduler` or an `orgs.<org>` entry and calls spread to whichever has quota left.

**Bring your own cache.** Nothing is tied to S3 or Redis. `worker.guestEnv` (`BURSTGRID_GUEST_ENV`) sets any environment variables for job code in every VM, so Nix, niks3, a Go proxy or an npm registry is one config entry (see `burstgrid.config.yaml`). Docker pulls use `BURSTGRID_REGISTRY_MIRROR`; [`deploy/cache-services/`](deploy/cache-services/) has an optional S3 + Redis mirror you can swap for any registry. AWS access for jobs: set `guest_aws_policy_arns` in Terraform.

## Configuration

Config lives in `burstgrid.config.yaml` (or `BURSTGRID_CONFIG=/path/to/config.yaml`) — camelCase keys, every one also settable via env var. Full required/optional reference: [docs site](https://gbudjeakp.github.io/burstgrid/#configuration).

Run `npx burstgrid doctor` before a real test or production rollout — it checks local config and prints exact overrides for safer defaults.

**Environment variables.** Everything is settable by env var or a `.env` file (loaded at startup; real env vars win). `npx burstgrid env` lists every variable with its current value (secrets masked), `npx burstgrid env init` creates `.env` with generated secrets (mode 600), and `npx burstgrid env set KEY=VALUE` adds entries.

**Security defaults.** Authentication fails closed: the scheduler refuses to start without `BURSTGRID_WEBHOOK_SECRET` and `BURSTGRID_WORKER_TOKEN` (24+ chars), unsigned webhooks and unauthenticated workers are rejected, and job injection is off. For local development only, `BURSTGRID_INSECURE_DEV=true` relaxes all three (ignored when `NODE_ENV=production`). **Network security.** Two separate paths, so the worker API is never internet-facing. GitHub reaches a public endpoint that serves only `/webhook/github` (everything else is a 404), accepts connections only from GitHub's published webhook IP ranges (fetched from `api.github.com/meta` at plan time), and is HTTPS when you pass `--domain`/`--zone-id` (Terraform issues the ACM certificate and DNS record). Workers connect privately inside the VPC through an internal ALB that only the worker security group can reach. Webhooks are HMAC-signed and worker routes need the bearer token on top. `npx burstgrid up --domain hooks.example.com --zone-id Z0123456789` sets all of it up.

**Fleet ceiling.** `maxWorkers` is a fleet-wide ceiling (workers report their fleet via `BURSTGRID_FLEET`). Leave it unset for an automatic ceiling: scale-up follows demand (bounded by `BURSTGRID_MAX_QUEUE_DEPTH`) and stops at your account's vCPU/spot quota, learned from launch errors and retried every 30 minutes.

## Production deploy

One command (needs `aws` and `terraform`; add `--build-images` if the rootfs/kernel aren't in S3 yet, `--bake-ami` for faster worker boot). HTTPS is required: pass `--domain` and `--zone-id` (Route 53) and the certificate and DNS record are created for you, or `--allow-http` for a trial:

```bash
npx burstgrid up --region us-west-2 --domain hooks.example.com --zone-id Z0123456789
```

The scheduler is always highly available (ALB plus a multi-AZ self-healing Auto Scaling group, rolled out launch-before-drain), so there is no single instance to lose. It runs the steps below in order and prints the webhook URL and secret lookup at the end. Or run them yourself:
```bash
npx burstgrid setup      # detect VPC/AMI, generate secrets in SSM, write terraform.tfvars
npx burstgrid bake-ami   # optional — pre-installs Firecracker/runner/rootfs for faster worker boot
npx burstgrid deploy     # build, upload to S3, terraform apply
npx burstgrid init       # write launch template IDs into burstgrid.config.yaml
```

Then register a GitHub App (or PAT) webhook at `https://your-scheduler/webhook/github` for `workflow_job` events, and point workflows at `runs-on: [self-hosted, burstgrid:size=large]`.

See the docs for [Terraform variables](https://gbudjeakp.github.io/burstgrid/#configuration), [scheduler HA](https://gbudjeakp.github.io/burstgrid/#config-scheduler-ha), [spot interruption handling](https://gbudjeakp.github.io/burstgrid/#config-spot), and [metrics/alerts](https://gbudjeakp.github.io/burstgrid/#config-scheduler-down) — or [`deploy/terraform/`](deploy/terraform/) and [`deploy/grafana/alerts.yaml`](deploy/grafana/alerts.yaml) directly.

## Build & test

```bash
pnpm install
pnpm build       # dist/
pnpm typecheck
pnpm test
pnpm lint        # oxlint
```
