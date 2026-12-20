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

**Labels are yours to choose.** Any custom label (`my-team`, `nightly`) runs on any suitable host. To pin a label to certain hosts, list it in that fleet's `capabilities` and in its workers' `BURSTGRID_CAPABILITIES`; jobs with it then only run there. Arch, OS, GPU and `docker` labels must always match the host. Set `scheduler.labelMatching: strict` to require every label to be listed. Jobs for GitHub-hosted images (`ubuntu-*`, `windows-*`, `macos-*`) are skipped unless they also name `self-hosted` or a `burstgrid:` label; change the list with `scheduler.ignoreLabels`.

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

**More than one GitHub App.** Each App has its own API quota (5k to 15k calls/h). List `extraApps` under `scheduler` or an `orgs.<org>` entry and calls spread to whichever has quota left. With Terraform, set `github_extra_app_ids` and store each key in SSM as `<prefix>/github-app-private-key-<app id>`. Runner tokens are cached, so API use depends on active repos and runs more than on job count. Extra Apps do not raise GitHub's limit of 1,500 runner registrations per 5 minutes per repo, org or enterprise; for more than that, use `runnerScope: repo` or several orgs.

**Bring your own cache.** Nothing is tied to S3 or Redis. `worker.guestEnv` (`BURSTGRID_GUEST_ENV`) sets any environment variables for job code in every VM, so Nix, niks3, a Go proxy or an npm registry is one config entry (see `burstgrid.config.yaml`). Docker pulls use `BURSTGRID_REGISTRY_MIRROR`; [`deploy/cache-services/`](deploy/cache-services/) has an optional S3 + Redis mirror you can swap for any registry. AWS access for jobs: set `guest_aws_policy_arns` in Terraform.

## Configuration

Config lives in `burstgrid.config.yaml` (or `BURSTGRID_CONFIG=/path/to/config.yaml`) — camelCase keys, every one also settable via env var. Full required/optional reference: [docs site](https://gbudjeakp.github.io/burstgrid/#configuration).

Run `npx burstgrid doctor` before a real test or production rollout — it checks local config and prints exact overrides for safer defaults.

**Environment variables.** Everything is settable by env var or a `.env` file (loaded at startup; real env vars win). `npx burstgrid env` lists every variable with its current value (secrets masked), `npx burstgrid env init` creates `.env` with generated secrets (mode 600), and `npx burstgrid env set KEY=VALUE` adds entries. `.env` is optional: inject variables from any secret manager, or point `<NAME>_FILE` (e.g. `BURSTGRID_WORKER_TOKEN_FILE=/run/secrets/token`) at a file written by an OpenBao/Vault agent or a KMS-decrypted secret.

**Running several schedulers.** Set `BURSTGRID_REDIS_URL` and start as many schedulers as you like behind one load balancer; no sticky sessions needed. They share one queue and each job is claimed atomically, so it is dispatched once. If a scheduler dies, its workers reconnect to another one and their running jobs carry on. One scheduler at a time holds a lease for scaling up and for polling GitHub. Without Redis, run exactly one. With Terraform, `scheduler_min_replicas` and `scheduler_max_replicas` create the Redis and scale schedulers on CPU. `pnpm test:cluster` checks all of this locally, killing a scheduler mid-run.

**High volume.** One scale-up pass plans for at most 500 queued jobs (`autoscaler.maxScaleUpJobs`), which limits how fast a runaway workflow can spend money. For steady loads above roughly 100 jobs/min, raise it (5,000 is reasonable) and set `maxWorkers` as the hard limit.

**Faster starts.** A job that finds no room triggers a scale-up about a second later. To shorten the rest:

- Set `scheduler.jitRunners: true` so VMs skip runner registration. Rebuild your VM images first (`burstgrid build`). Each job then costs one GitHub API call, limited to 150 a minute per GitHub App; jobs over that register as usual, and extra Apps add to it.
- Bake an AMI (`burstgrid bake-ami`). New hosts then skip package installs and image downloads.
- Set `warm_free_slots` on a Terraform fleet (`warmFreeSlots` in YAML) to keep spare room during bursts.

**Fleet ceiling.** `maxWorkers` is a fleet-wide ceiling (workers report their fleet via `BURSTGRID_FLEET`). Leave it unset for an automatic ceiling: scale-up follows demand (bounded per pass by `BURSTGRID_MAX_SCALE_UP_JOBS`) and stops at your account's vCPU/spot quota, learned from launch errors and retried every 30 minutes.

**Warm headroom (off by default).** Set `warmFreeSlots` on a fleet to cap demand-driven headroom. The autoscaler measures the recent job arrival rate and keeps whole spare hosts for the jobs expected during one host boot (~90 s), up to the cap. Hosts bill the same idle or busy, so a spare is only kept when expected arrivals would fill it; an idle or trickling fleet gets none; a burst starts on warm hosts instead of waiting for an EC2 boot. Pair it with `minIdleWorkers: 1` on your busiest fleet and `BURSTGRID_SNAPSHOT_POOL_SIZE` for the best start times.

## Production deploy

One command (needs `aws` and `terraform`; add `--build-images` if the rootfs/kernel aren't in S3 yet, `--bake-ami` for faster worker boot). HTTPS is required: pass `--domain` and `--zone-id` (Route 53) and the certificate and DNS record are created for you, or `--allow-http` for a trial:

```bash
npx burstgrid up --region us-west-2 --domain hooks.example.com --zone-id Z0123456789
```

The scheduler runs behind an ALB in a multi-AZ self-healing Auto Scaling group. By default that is one instance, replaced automatically if it fails but losing its in-memory queue (the reconciler finds those jobs again). Set `scheduler_min_replicas = 2` and `scheduler_max_replicas = 4` for no pause and a durable queue. It runs the steps below in order and prints the webhook URL and secret lookup at the end. Or run them yourself:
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
