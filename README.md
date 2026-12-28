# BurstGrid

> **Beta — experimental.** Core APIs are stable; schema may change between minor versions.

**Self-hosted GitHub Actions runners where every job gets its own throwaway microVM.**

BurstGrid runs your Actions jobs on bare-metal EC2 hosts in your own AWS account. Each job boots a fresh [Firecracker](https://firecracker-microvm.github.io/) microVM in under 200 ms, with its own kernel and disk. The VM is destroyed when the job ends, so nothing carries over to the next one.

- **Safe for untrusted code.** Self-hosted runners normally keep state between jobs, so GitHub warns against them for public repos. A VM per job removes that risk. Jobs get full root and Docker with no privileged containers and no shared Docker socket.
- **Many jobs per host.** Jobs are packed onto hosts by vCPU and memory, so one big machine runs many builds side by side instead of one at a time.
- **Your account, your data.** Code, secrets and caches stay in your AWS account. You pay AWS directly for the hosts; there is no per-minute fee.

**Good fit:** 20+ concurrent jobs, strict isolation (SOC 2/HIPAA), public repos that take outside PRs, or mixed CPU + GPU pipelines.
**Not a fit:** <50 jobs/day (a bare-metal host costs the same idle or busy), or you're already on Kubernetes (use [ARC](https://github.com/actions/actions-runner-controller)).

→ **[Full docs](https://gbudjeakp.github.io/burstgrid/)** — setup guide, env var reference, production deploy, HA, spot handling, observability.

## Try it

### 1. On your laptop, in about 2 minutes (no AWS, no KVM)

Needs Docker, Node 22+ and pnpm. Everything runs from a clone; there is nothing to install globally.

```bash
git clone https://github.com/gbudjeakp/burstgrid && cd burstgrid && pnpm install
make demo        # scheduler + simulated worker, then queues 5 test jobs and tails the logs
make demo-stop   # tear it down
```

You'll watch jobs get queued, packed onto the worker and finished. The worker simulates VMs, so no real job code runs.

### 2. On AWS, with your real workflows

Needs `aws` and `terraform`, and costs real money from here on: a bare-metal host bills by the hour while it runs.

```bash
pnpm burstgrid up --region us-west-2 --allow-http   # trial; use --domain/--zone-id for HTTPS
```

That one command:

- copies the published VM images to your S3 bucket (nothing to build),
- opens your browser to create BurstGrid's GitHub App: click **Create**, pick the repositories, click **Install** (`--org <org>` for an organization),
- checks your EC2 vCPU quota (one bare-metal worker needs 64; `--request-quota` asks AWS for more),
- deploys, and points the App's webhook at the scheduler.

See [Production deploy](#production-deploy) for the full options.

### 3. Move a workflow over

```bash
pnpm burstgrid migrate --dir ../my-app/.github/workflows           # shows the runs-on lines it would change
pnpm burstgrid migrate --dir ../my-app/.github/workflows --write   # saves them
```

It changes `ubuntu-latest`, `ubuntu-24.04`, `ubuntu-24.04-arm` and similar to `[self-hosted, linux, x86_64, burstgrid:size=large]` (or `arm64`), leaving the rest of each file as it was. It lists lines it can't change, such as `${{ matrix.os }}` or Windows and macOS jobs, for you to edit by hand. Use `--size` to choose a different VM size.

GitHub reserves the `ubuntu-*` labels for its own runners, so this edit is required. BurstGrid can't take those jobs on its own.

> **VM images.** The default `full` image has the tools of GitHub's `ubuntu-latest`: Docker with buildx and compose, gh, the AWS CLI, Java, build tools, and Node 20/22/24, Python 3.12/3.13 and Go in the Actions tool cache, so `actions/setup-node`, `setup-python` and `setup-go` find them without downloading. It's rebuilt weekly. `--image minimal` (git, Docker and the runner) is smaller; `burstgrid build` makes your own.

### Developing BurstGrid

Run the parts by hand, without Docker:

```bash
pnpm install
NODE_ENV=development BURSTGRID_WEBHOOK_SECRET="" GITHUB_TOKEN=dev \
  node --import tsx/esm bin/scheduler.ts                      # terminal 1
BURSTGRID_MODE=simulate node --import tsx/esm bin/worker-agent.ts  # terminal 2
node --import tsx/esm scripts/inject-job.ts --count 5 --size large # terminal 3
```

Forward real webhooks locally: `gh webhook forward --repo=owner/repo --events=workflow_job --url=http://localhost:8080/webhook/github`

`make dev-aws` (or `pnpm dev:aws`) starts [Floci](https://github.com/floci-io/floci), a local AWS emulator, seeds the same EC2/IAM/SSM/S3/SQS/DynamoDB resources Terraform creates in production, and runs the scheduler and worker agent with hot reload. Use it to check AWS-touching changes (autoscaling, SSM secrets, the S3 cache) without paying for real AWS. `make dev-aws-stop` tears it down.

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

**Let BurstGrid pick the size.** `burstgrid:size=auto` sizes each VM from what the job used on its last 10 runs: p95 CPU plus 20% and p95 memory plus 30%, measured from the host so job code can't change the numbers. A job with no history gets `large`, and a job is never shrunk below that until it has 3 runs. A size grows at most one step per run and stops at `2xlarge`; change both with `scheduler.autoSize` (`BURSTGRID_AUTO_SIZE_DEFAULT`, `BURSTGRID_AUTO_SIZE_MAX`). GitHub gives a queued job to any idle runner whose labels match, so history is kept per repo and label set: give jobs that need different sizes distinct labels (`[self-hosted, burstgrid:size=auto, e2e]`). `pnpm burstgrid sizes` lists each job with what its last run used and the size `auto` picks next (through an SSM tunnel to the scheduler; `--json` for scripts), and every finished job logs the same as `job usage`. Set `BURSTGRID_RUNRIGHT_URL` (and `BURSTGRID_RUNRIGHT_API_KEY`) to send the same figures to a [RunRight Platform](https://github.com/Songram-App/runright-platform) server for dashboards and trends.

**Labels are yours to choose.** Any custom label (`my-team`, `nightly`) runs on any suitable host. To pin a label to certain hosts, list it in that fleet's `capabilities` and in its workers' `BURSTGRID_CAPABILITIES`; jobs with it then only run there. Arch, OS, GPU and `docker` labels must always match the host. Set `scheduler.labelMatching: strict` to require every label to be listed. Jobs for GitHub-hosted images (`ubuntu-*`, `windows-*`, `macos-*`) are skipped unless they also name `self-hosted` or a `burstgrid:` label; change the list with `scheduler.ignoreLabels`.

## Debug a job over SSH

Add `burstgrid:debug` to a job's labels and a `burstgrid-debug` step where you want to stop:

```yaml
jobs:
  test:
    runs-on: [self-hosted, linux, burstgrid:size=large, burstgrid:debug]
    steps:
      - uses: actions/checkout@v4
      - run: pnpm test
      - if: failure()          # or leave this out to always stop
        run: burstgrid-debug
```

The step prints the command to connect in the job log and the job summary, then waits:

```bash
pnpm burstgrid ssh i-0123456789abcdef0 172.20.0.6 --region us-west-2
```

You land as root in the job's directory, with its environment. Run `burstgrid-continue` to let the job carry on; it also carries on by itself after 30 minutes with nobody connected (`burstgrid-debug --timeout 2h`). `burstgrid-debug --no-wait` prints the command and carries on, so you can connect while later steps run. The VM is deleted when the job ends.

**Who gets in.** The VM accepts the SSH keys on the GitHub account of whoever triggered the run (or the user named in `burstgrid:debug=<user>`), plus the worker's `BURSTGRID_SSH_PUBLIC_KEY` if set. Other jobs get no SSH at all; `BURSTGRID_SSH_ALL_JOBS=true` lets the worker key into every VM, as before.

**From where.** No port is opened. The VM is reachable only from its worker host, and `burstgrid ssh` gets there with an SSM port forward, so you also need the [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html), the [Session Manager plugin](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html) and this permission:

```json
{
  "Effect": "Allow",
  "Action": "ssm:StartSession",
  "Resource": [
    "arn:aws:ec2:*:*:instance/*",
    "arn:aws:ssm:*::document/AWS-StartPortForwardingSessionToRemoteHost"
  ]
}
```

Already on the worker host? `burstgrid ssh --on-host 172.20.0.6`. The default VM images include `openssh-server`; a custom image needs it too (`burstgrid build` warns when it's missing).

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

Run `pnpm burstgrid doctor` before a real test or production rollout — it checks local config and prints exact overrides for safer defaults.

**Environment variables.** Everything is settable by env var or a `.env` file (loaded at startup; real env vars win). `pnpm burstgrid env` lists every variable with its current value (secrets masked), `pnpm burstgrid env init` creates `.env` with generated secrets (mode 600), and `pnpm burstgrid env set KEY=VALUE` adds entries. `.env` is optional: inject variables from any secret manager, or point `<NAME>_FILE` (e.g. `BURSTGRID_WORKER_TOKEN_FILE=/run/secrets/token`) at a file written by an OpenBao/Vault agent or a KMS-decrypted secret.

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
pnpm burstgrid up --region us-west-2 --domain hooks.example.com --zone-id Z0123456789
```

The scheduler runs behind an ALB in a multi-AZ self-healing Auto Scaling group. By default that is one instance, replaced automatically if it fails but losing its in-memory queue (the reconciler finds those jobs again). Set `scheduler_min_replicas = 2` and `scheduler_max_replicas = 4` for no pause and a durable queue. It runs the steps below in order and prints the webhook URL and secret lookup at the end. Or run them yourself:
```bash
pnpm burstgrid setup      # detect VPC/AMI, generate secrets in SSM, write terraform.tfvars
pnpm burstgrid bake-ami   # optional — pre-installs Firecracker/runner/rootfs for faster worker boot
pnpm burstgrid deploy     # build, upload to S3, terraform apply
pnpm burstgrid init       # write launch template IDs into burstgrid.config.yaml
```

Then register a GitHub App (or PAT) webhook at `https://your-scheduler/webhook/github` for `workflow_job` events, and point workflows at `runs-on: [self-hosted, burstgrid:size=large]`.

See the docs for [Terraform variables](https://gbudjeakp.github.io/burstgrid/#configuration), [scheduler HA](https://gbudjeakp.github.io/burstgrid/#config-scheduler-ha), [spot interruption handling](https://gbudjeakp.github.io/burstgrid/#config-spot), and [metrics/alerts](https://gbudjeakp.github.io/burstgrid/#config-scheduler-down) — or [`deploy/terraform/`](deploy/terraform/) and [`deploy/grafana/alerts.yaml`](deploy/grafana/alerts.yaml) directly.

## Rust worker agent (preview)

`worker-rs/` is the worker agent rewritten in Rust: one 13 MB static binary, so worker hosts need no Node.js; idle, it holds about 5 MB of memory against about 110 MB for the Node agent. It does everything the TypeScript agent does except OpenTelemetry export. Try it with `worker_agent = "rust"` in `terraform.tfvars` (then `pnpm burstgrid deploy`), or `--agent rust` with `install-worker.sh`. The TypeScript agent stays the default until the Rust one has run real jobs. See [worker-rs/README.md](worker-rs/README.md).

## Workers outside AWS

Any Linux host with KVM can run jobs: a bare-metal server (Hetzner, OVH, on-premises) or a cloud VM with nested virtualization turned on (GCP `--enable-nested-virtualization`, Azure, DigitalOcean). These often cost far less than EC2 `.metal`. The worker connects out to the scheduler; nothing needs to reach it.

1. Let the host reach the worker API: add its address to `external_worker_cidrs` in `terraform.tfvars` and re-run `burstgrid deploy`. This needs HTTPS (`--domain`), and every call still needs the worker token.
2. On the host:

```bash
curl -fsSL https://raw.githubusercontent.com/gbudjeakp/burstgrid/main/scripts/install-worker.sh \
  | sudo bash -s -- --scheduler https://hooks.example.com --token "$(aws ssm get-parameter --name /burstgrid/worker-token --with-decryption --query Parameter.Value --output text)"
```

It checks KVM works, installs Firecracker, the kernel, the published VM image and the worker agent, and starts it as a systemd service. These hosts aren't autoscaled: they run jobs alongside your EC2 fleets. A worker on a host without working KVM now stops at start-up and says why, instead of failing on its first job.

## Build & test

```bash
pnpm install
pnpm build       # dist/
pnpm typecheck
pnpm test
pnpm lint        # oxlint
```
