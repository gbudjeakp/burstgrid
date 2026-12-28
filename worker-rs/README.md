# burstgrid-worker (Rust)

A drop-in replacement for the TypeScript worker agent (`bin/worker-agent.ts`): one static binary,
so a worker host needs no Node.js. Idle and connected, it holds about 5 MB of memory; the Node agent about 110 MB. It reads the same environment variables and `burstgrid.config.yaml`,
speaks the same protocol to the scheduler, and mints guest tokens the TypeScript code accepts.

It covers the whole agent: registration, heartbeats and the job stream; Firecracker VMs (sparse rootfs
copy, tap /30 per slot, MMDS or kernel-command-line secrets, jailer, balloon memory stats, idle-runner
stop), process and simulate modes, `burstgrid:size=auto` usage measurement, `burstgrid:debug` SSH keys,
the Actions cache server (S3 plus the local disk copy), the guest AWS credentials server and the
snapshot pool.

Not yet ported: OpenTelemetry. VM console lines and events go to stdout (the journal) only, so the
per-VM Grafana metrics and log shipping the TypeScript agent does are missing.

## Use it

- AWS fleets: `worker_agent = "rust"` in `terraform.tfvars`, then `pnpm burstgrid deploy`.
- Other hosts: `scripts/install-worker.sh ... --agent rust`.

## Build and test

```bash
cargo test
cargo build --release --target x86_64-unknown-linux-musl   # static; needs musl-tools and cmake
```

CI (`.github/workflows/worker-rs.yml`) also runs it against the TypeScript scheduler with a real
Firecracker VM booted from the published image.
