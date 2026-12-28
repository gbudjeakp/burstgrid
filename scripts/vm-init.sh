#!/bin/sh
# BurstGrid VM init — runs as PID 1 inside the Firecracker microVM.
#
# Reads RUNNER_TOKEN, RUNNER_LABELS, and optional REGISTRY_MIRROR from
# /proc/cmdline (set by the worker agent via the Firecracker boot-source API),
# configures the GitHub Actions runner, runs the job, then halts the VM.
#
# This script is installed at /sbin/burstgrid-init in every rootfs image.
# The Firecracker kernel boot arg should be: init=/sbin/burstgrid-init
#
# Expected /proc/cmdline format (injected by worker agent):
#   console=ttyS0 reboot=k panic=1 pci=off RUNNER_TOKEN=<jwt> RUNNER_LABELS=<csv> [REGISTRY_MIRROR=<url>]

set -e

# Stop the VM. Firecracker exits when the guest reboots (reboot=k); it has no power-off. A sysrq
# reboot works in every image, including the minimal one, which has no systemd and so no halt or
# reboot commands.
halt_vm() {
  sync
  echo 1 > /proc/sys/kernel/sysrq 2>/dev/null || true
  echo b > /proc/sysrq-trigger
  sleep 10
}

# Full PATH immediately — Linux kernel gives PID 1 an empty environment.
# Every subsequent command (ip, mount, dockerd, config.sh, run.sh) needs this.
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

# ── Mount essential pseudo-filesystems ───────────────────────────────────────
mount -t proc  proc  /proc  2>/dev/null || true
mount -t sysfs sysfs /sys   2>/dev/null || true
mount -t devtmpfs devtmpfs /dev 2>/dev/null || true
mkdir -p /dev/pts
mount -t devpts devpts /dev/pts 2>/dev/null || true
mount -t tmpfs  tmpfs /tmp  2>/dev/null || true

# /etc/hosts is empty in Docker-exported rootfs; restore before any network code
printf '127.0.0.1\tlocalhost\n::1\t\tlocalhost ip6-localhost ip6-loopback\n' > /etc/hosts

# Loopback must be up for anything binding to 127.0.0.1
ip link set lo up 2>/dev/null || true

# Cgroups — required for Docker. Try unified v2 first, fall back to v1.
mkdir -p /sys/fs/cgroup
if ! mount -t cgroup2 none /sys/fs/cgroup 2>/dev/null; then
  mount -t tmpfs none /sys/fs/cgroup 2>/dev/null || true
  for subsys in cpu cpuset memory blkio devices pids freezer; do
    mkdir -p /sys/fs/cgroup/$subsys
    mount -t cgroup -o $subsys none /sys/fs/cgroup/$subsys 2>/dev/null || true
  done
fi

# Prefer IPv4 — VMs have no IPv6 routing; avoids 10-min hangs on CDN fallback
echo 'precedence ::ffff:0:0/96  100' >> /etc/gai.conf 2>/dev/null || true

# ── Parse kernel cmdline ──────────────────────────────────────────────────────
cmdline="$(cat /proc/cmdline)"

extract() {
  echo "$cmdline" | tr ' ' '\n' | grep "^$1=" | cut -d= -f2- | head -1
}

RUNNER_TOKEN="$(extract RUNNER_TOKEN)"
RUNNER_LABELS="$(extract RUNNER_LABELS)"
RUNNER_REPO_URL="$(extract RUNNER_REPO_URL)"
REGISTRY_MIRROR="$(extract REGISTRY_MIRROR)"
GUEST_IP="$(extract GUEST_IP)"
GATEWAY="$(extract GATEWAY)"
DNS_SERVERS="$(extract DNS_SERVERS)"
GUEST_ENV="$(extract GUEST_ENV)"
AWS_CREDS_URI="$(extract AWS_CREDS_URI)"
AWS_CREDS_TOKEN="$(extract AWS_CREDS_TOKEN)"
AWS_REGION="$(extract AWS_REGION)"
ACTIONS_RESULTS_URL="$(extract ACTIONS_RESULTS_URL)"
SSH_PUBKEY="$(extract SSH_PUBKEY_B64)"
DEBUG_TARGET="$(extract DEBUG_TARGET)"
MMDS_MODE="$(extract MMDS_MODE)"
ACTIONS_CACHE_URL="$(extract ACTIONS_CACHE_URL)"
ACTIONS_RUNTIME_URL="$(extract ACTIONS_RUNTIME_URL)"
ACTIONS_RUNTIME_TOKEN="$(extract ACTIONS_RUNTIME_TOKEN)"

# ── Network ───────────────────────────────────────────────────────────────────
# Before MMDS: its address is only reachable once eth0 is up.
if [ -n "$GUEST_IP" ] && [ -n "$GATEWAY" ]; then
  ip addr add "${GUEST_IP}/30" dev eth0 2>/dev/null || true
  ip link set eth0 up
  ip route add default via "$GATEWAY"
  ip route add 169.254.169.254/32 dev eth0 2>/dev/null || true
  # ECS credentials address; the worker host answers on it (see src/worker/credentials-server.ts)
  ip route add 169.254.170.2/32 via "$GATEWAY" 2>/dev/null || true
fi

mmds_get() {
  curl -fsS --connect-timeout 1 --max-time 2 "http://169.254.169.254/latest/meta-data/$1" 2>/dev/null || true
}

if [ "$MMDS_MODE" = "1" ]; then
  i=0
  while [ $i -lt 600 ]; do
    RUNNER_TOKEN="$(mmds_get runner-token)"
    [ -n "$RUNNER_TOKEN" ] && break
    sleep 0.05
    i=$((i+1))
  done
  RUNNER_JIT_CONFIG="$(mmds_get runner-jit-config)"
  RUNNER_LABELS="$(mmds_get runner-labels)"
  RUNNER_REPO_URL="$(mmds_get runner-repo-url)"
  REGISTRY_MIRROR="$(mmds_get registry-mirror)"
  ACTIONS_CACHE_URL="$(mmds_get actions-cache-url)"
  ACTIONS_RUNTIME_URL="$(mmds_get actions-runtime-url)"
  ACTIONS_RUNTIME_TOKEN="$(mmds_get actions-runtime-token)"
  SSH_PUBKEY="$(mmds_get ssh-public-key-b64)"
  DEBUG_TARGET="$(mmds_get debug-target)"
  DNS_SERVERS="$(mmds_get dns-servers)"
  GUEST_ENV="$(mmds_get guest-env)"
  AWS_CREDS_URI="$(mmds_get aws-creds-uri)"
  AWS_CREDS_TOKEN="$(mmds_get aws-creds-token)"
  AWS_REGION="$(mmds_get aws-region)"
  ACTIONS_RESULTS_URL="$(mmds_get actions-results-url)"
fi

if [ -z "$RUNNER_TOKEN" ]; then
  echo "[init] ERROR: no runner token in MMDS or /proc/cmdline" >&2
  halt_vm
fi

if [ -z "$RUNNER_REPO_URL" ]; then
  echo "[init] ERROR: no runner URL in MMDS or /proc/cmdline" >&2
  halt_vm
fi

: > /etc/resolv.conf
for ns in $(echo "${DNS_SERVERS:-8.8.8.8,8.8.4.4}" | tr ',' ' '); do
  echo "nameserver $ns" >> /etc/resolv.conf
done

# ── Optional: operator-defined environment (worker.guestEnv) ──────────────────
# Lets any cache or tool be configured (NIX_CONFIG, GOPROXY, npm registry, ...). Format:
# KEY:base64(value),KEY2:base64(value2)
if [ -n "$GUEST_ENV" ]; then
  for pair in $(echo "$GUEST_ENV" | tr ',' ' '); do
    _k="${pair%%:*}"
    case "$_k" in ""|[0-9]*|*[!A-Za-z0-9_]*) continue ;; esac
    _v="$(echo "${pair#*:}" | base64 -d 2>/dev/null)" || continue
    export "$_k=$_v"
  done
fi

# ── Optional: debug SSH access (burstgrid:debug jobs) ──────────────────────────
# No inbound port is opened on the host for this: the guest is only reachable from
# the worker host itself over its private /30 (GUEST_IP), which `burstgrid ssh` reaches
# through SSM. sshd only starts if a key was provided and the image has sshd.
mkdir -p /run/burstgrid
if [ -n "$SSH_PUBKEY" ] && command -v sshd >/dev/null 2>&1; then
  mkdir -p /root/.ssh /run/sshd
  { echo "$SSH_PUBKEY" | base64 -d; echo; } > /root/.ssh/authorized_keys
  chmod 700 /root/.ssh
  chmod 600 /root/.ssh/authorized_keys
  # A fresh host key per VM (ed25519 only: instant, where RSA can take a second).
  rm -f /etc/ssh/ssh_host_*
  ssh-keygen -q -t ed25519 -N '' -f /etc/ssh/ssh_host_ed25519_key
  "$(command -v sshd)" -o HostKey=/etc/ssh/ssh_host_ed25519_key -o PasswordAuthentication=no \
    -o KbdInteractiveAuthentication=no -o PermitRootLogin=prohibit-password
  echo "${DEBUG_TARGET}" > /run/burstgrid/debug-target
  echo "${GUEST_IP}" > /run/burstgrid/guest-ip
  # Sessions start in the job's directory with its environment (saved by burstgrid-debug).
  cat > /etc/profile.d/burstgrid-debug.sh <<'PROFILE'
if [ -f /run/burstgrid/job.env ]; then
  . /run/burstgrid/job.env 2>/dev/null
  cd "$(cat /run/burstgrid/job.cwd 2>/dev/null || echo /root)" 2>/dev/null
fi
echo
echo "  BurstGrid debug session. This VM is deleted when the job ends."
if [ -f /run/burstgrid/waiting ]; then
  echo "  The job is paused at burstgrid-debug. Run burstgrid-continue to let it carry on."
fi
echo
PROFILE
  echo "[init] sshd started for debug access at ${GUEST_IP:-unknown}"
elif [ -n "$SSH_PUBKEY" ]; then
  echo "no sshd in this VM image" > /run/burstgrid/debug-off
  echo "[init] WARN: SSH key given but this image has no sshd; add openssh-server to it" >&2
fi

# ── Optional: configure Docker registry mirror ────────────────────────────────
if [ -n "$REGISTRY_MIRROR" ] && command -v dockerd >/dev/null 2>&1; then
  mkdir -p /etc/docker
  cat > /etc/docker/daemon.json <<EOF
{"registry-mirrors": ["$REGISTRY_MIRROR"]}
EOF
fi

# ── Start Docker daemon if present ───────────────────────────────────────────
if command -v dockerd >/dev/null 2>&1; then
  # Firecracker kernel (6.1.102) has no nftables; switch to legacy iptables
  update-alternatives --set iptables  /usr/sbin/iptables-legacy  2>/dev/null || true
  update-alternatives --set ip6tables /usr/sbin/ip6tables-legacy 2>/dev/null || true
  # --iptables=false: kernel lacks iptable_raw; add manual MASQUERADE for containers instead
  dockerd --host=unix:///var/run/docker.sock \
          --storage-driver=overlay2 \
          --iptables=false \
          --log-level=warn > /tmp/dockerd.log 2>&1 &
  DOCKER_PID=$!
  # Manual NAT for containers since Docker's iptables are disabled
  iptables -t nat -A POSTROUTING -s 172.17.0.0/16 ! -o docker0 -j MASQUERADE 2>/dev/null || true
fi

# Docker starts while the runner registers; call this before the runner can take a job.
# dockerd opens its socket early and holds requests until it is ready, so the socket is enough.
wait_for_docker() {
  [ -n "${DOCKER_PID:-}" ] || return 0
  i=0
  while [ ! -S /var/run/docker.sock ] && [ $i -lt 300 ]; do
    sleep 0.05; i=$((i+1))
  done
  if [ ! -S /var/run/docker.sock ]; then
    echo "[init] WARN: dockerd (overlay2) not ready; log:" >&2
    cat /tmp/dockerd.log >&2
  fi
}

# ── Configure and run the GitHub Actions runner ───────────────────────────────
RUNNER_DIR="${RUNNER_DIR:-/opt/actions-runner}"

if [ ! -f "$RUNNER_DIR/config.sh" ]; then
  echo "[init] ERROR: runner not found at $RUNNER_DIR" >&2
  halt_vm
fi

cd "$RUNNER_DIR"

# Allow the runner to execute as root (PID 1 in a microVM is always root).
export RUNNER_ALLOW_RUNASROOT=1

# The .NET runner binary needs HOME to locate user-profile directories.
export HOME=/root
mkdir -p /root

# Exported (not just a local var) so job steps can reference $GUEST_IP directly,
# e.g. a debug step doing `echo "SSH target: $GUEST_IP"` shows it in the job's own log.
export GUEST_IP
export ACTIONS_CACHE_URL
export ACTIONS_RUNTIME_URL
export ACTIONS_RUNTIME_TOKEN

# Standard AWS SDK/CLI container-credentials variables; absent unless the operator enabled guestAws.
if [ -n "$AWS_CREDS_URI" ] && [ -n "$AWS_CREDS_TOKEN" ]; then
  export AWS_CONTAINER_CREDENTIALS_FULL_URI="$AWS_CREDS_URI"
  export AWS_CONTAINER_AUTHORIZATION_TOKEN="$AWS_CREDS_TOKEN"
  if [ -n "$AWS_REGION" ]; then
    export AWS_REGION
    export AWS_DEFAULT_REGION="$AWS_REGION"
  fi
fi

# Guest IPs repeat on every host, so the name also needs a random part: with --replace, a second
# runner of the same name would unregister the first.
_ip_tag="$(echo "${GUEST_IP:-vm}" | tr '.' '-')"
RUNNER_NAME="burstgrid-${_ip_tag}-$(od -A n -N 4 -t x4 /dev/urandom | tr -d ' \n')"

# External cache v2 server: the stock runner overwrites ACTIONS_RESULTS_URL with GitHub's endpoint on
# every job. Renaming that string in Runner.Worker.dll (UTF-16) to ACTIONS_RESULTS_ORL makes the runner
# write a dummy variable instead, so the URL exported below survives. Only done when an operator opted
# in, because the cache server must then proxy artifact traffic (falcondev's does). Auto-update is
# disabled so a runner self-update cannot restore the stock binary and silently bypass the cache.
RUNNER_EXTRA_ARGS=""
if [ -n "$ACTIONS_RESULTS_URL" ]; then
  WORKER_DLL="$RUNNER_DIR/bin/Runner.Worker.dll"
  sed -i 's/\x41\x00\x43\x00\x54\x00\x49\x00\x4F\x00\x4E\x00\x53\x00\x5F\x00\x52\x00\x45\x00\x53\x00\x55\x00\x4C\x00\x54\x00\x53\x00\x5F\x00\x55\x00\x52\x00\x4C\x00/\x41\x00\x43\x00\x54\x00\x49\x00\x4F\x00\x4E\x00\x53\x00\x5F\x00\x52\x00\x45\x00\x53\x00\x55\x00\x4C\x00\x54\x00\x53\x00\x5F\x00\x4F\x00\x52\x00\x4C\x00/g' "$WORKER_DLL" 2>/dev/null || true
  if grep -qaP 'R\x00E\x00S\x00U\x00L\x00T\x00S\x00_\x00O\x00R\x00L\x00' "$WORKER_DLL" 2>/dev/null; then
    export ACTIONS_RESULTS_URL
    export ACTIONS_CACHE_SERVICE_V2=true
    RUNNER_EXTRA_ARGS="--disableupdate"
  else
    echo "[init] WARN: could not patch runner for external cache; using GitHub's cache" >&2
    unset ACTIONS_RESULTS_URL
  fi
fi

# Just-in-time config: GitHub already registered this runner, so there is nothing to configure.
if [ -n "${RUNNER_JIT_CONFIG:-}" ]; then
  wait_for_docker
  ./run.sh --jitconfig "$RUNNER_JIT_CONFIG" || true
  halt_vm
fi

# Register as an ephemeral runner — removed automatically after one job.
# config.sh may exit non-zero even when configuration succeeds (Runner.Listener
# throws a null-ref in post-config cleanup on some ARM64 environments).
# We tolerate that by checking for the .runner sentinel file instead.
./config.sh \
  --unattended \
  --ephemeral \
  --replace \
  $RUNNER_EXTRA_ARGS \
  --url "$RUNNER_REPO_URL" \
  --token "$RUNNER_TOKEN" \
  --labels "$RUNNER_LABELS" \
  --name "$RUNNER_NAME" \
  --work _work || true

if [ ! -f ".runner" ]; then
  echo "[init] ERROR: runner configuration failed (no .runner file)" >&2
  halt_vm
fi

wait_for_docker
./run.sh

# ── Tear down and halt ────────────────────────────────────────────────────────
if [ -n "${DOCKER_PID:-}" ]; then
  kill "$DOCKER_PID" 2>/dev/null || true
fi

halt_vm
