#!/usr/bin/env bash
# Installs a BurstGrid worker on any Linux host with KVM: a bare-metal server (Hetzner, OVH,
# on-premises) or a cloud VM with nested virtualization (GCP, Azure, DigitalOcean). It connects
# out to your scheduler; nothing needs to reach it.
#
#   curl -fsSL https://raw.githubusercontent.com/gbudjeakp/burstgrid/main/scripts/install-worker.sh \
#     | sudo bash -s -- --scheduler https://hooks.example.com --token <worker token>
#
# Options:
#   --scheduler <url>    Scheduler URL (HTTPS). With Terraform, add this host's address to
#                        external_worker_cidrs so it may reach the worker API.
#   --token <token>      Worker token (aws ssm get-parameter --name /burstgrid/worker-token --with-decryption)
#   --image full|minimal VM image (default: full)
#   --slots <n>          Concurrent jobs (default: one per 4 CPU threads)
#   --name <id>          Worker ID (default: hostname)
#   --labels <a,b>       Extra labels this host offers (e.g. gpu, my-team)
#   --agent node|rust    Worker agent: node (default) or rust (one binary, no Node.js install)
set -euo pipefail

SCHEDULER="" TOKEN="" IMAGE=full SLOTS="" NAME="$(hostname)" LABELS="" AGENT=node
IMAGES_URL="${BURSTGRID_IMAGES_URL:-https://github.com/gbudjeakp/burstgrid/releases/download/vm-images}"
FC_VERSION="${FC_VERSION:-v1.9.1}"
while [ $# -gt 0 ]; do
  case "$1" in
    --scheduler) SCHEDULER="$2"; shift ;;
    --token) TOKEN="$2"; shift ;;
    --image) IMAGE="$2"; shift ;;
    --slots) SLOTS="$2"; shift ;;
    --name) NAME="$2"; shift ;;
    --labels) LABELS="$2"; shift ;;
    --agent) AGENT="$2"; shift ;;
    -h|--help) sed -n '2,19p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
  shift
done

die() { echo "[install-worker] $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || die "run as root (sudo)"
[ -n "$SCHEDULER" ] && [ -n "$TOKEN" ] || die "--scheduler and --token are required (see --help)"
case "$SCHEDULER" in https://*|http://localhost*|http://127.*|http://10.*|http://192.168.*) ;; *) die "--scheduler must be https:// (the worker token would cross the internet in the clear)";; esac
[ "$IMAGE" = full ] || [ "$IMAGE" = minimal ] || die "--image must be full or minimal"
[ "$AGENT" = node ] || [ "$AGENT" = rust ] || die "--agent must be node or rust"

# KVM: open it, since a node can exist without hardware virtualization behind it.
modprobe kvm_intel 2>/dev/null || modprobe kvm_amd 2>/dev/null || true
if ! { exec 3<>/dev/kvm; } 2>/dev/null; then
  die "/dev/kvm is not usable. Use a bare-metal host, or a VM with nested virtualization turned on (GCP: --enable-nested-virtualization)."
fi
exec 3>&-

case "$(uname -m)" in
  x86_64) ARCH=x86_64; LABEL=x86_64; NODE_ARCH=x64 ;;
  aarch64) ARCH=aarch64; LABEL=arm64; NODE_ARCH=arm64 ;;
  *) die "unsupported CPU $(uname -m)" ;;
esac
[ -n "$SLOTS" ] || SLOTS=$(( $(nproc) / 4 > 0 ? $(nproc) / 4 : 1 ))

say() { echo "[install-worker] $*"; }
mkdir -p /var/lib/burstgrid/images /opt/burstgrid

say "packages"
if command -v apt-get >/dev/null; then
  apt-get update -qq && apt-get install -y -qq curl ca-certificates iptables iproute2 gzip >/dev/null
elif command -v dnf >/dev/null; then
  dnf install -y -q curl ca-certificates iptables iproute gzip
fi

if [ "$AGENT" = node ] && { ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 22 ]; }; then
  say "Node.js 24"
  v="$(curl -fsSL https://nodejs.org/dist/index.json | grep -o '"version":"v24[^"]*"' | head -1 | cut -d'"' -f4)"
  curl -fsSL "https://nodejs.org/dist/$v/node-$v-linux-$NODE_ARCH.tar.xz" | tar -xJ -C /usr/local --strip-components=1
fi

say "Firecracker $FC_VERSION"
curl -fsSL "https://github.com/firecracker-microvm/firecracker/releases/download/$FC_VERSION/firecracker-$FC_VERSION-$ARCH.tgz" \
  | tar -xz -C /tmp
install -m755 "/tmp/release-$FC_VERSION-$ARCH/firecracker-$FC_VERSION-$ARCH" /usr/local/bin/firecracker
install -m755 "/tmp/release-$FC_VERSION-$ARCH/jailer-$FC_VERSION-$ARCH" /usr/local/bin/jailer
rm -rf "/tmp/release-$FC_VERSION-$ARCH"

say "kernel"
curl -fsSL "https://s3.amazonaws.com/spec.ccfc.min/firecracker-ci/v1.9/$ARCH/vmlinux-6.1.102" -o /var/lib/burstgrid/vmlinux

say "$IMAGE VM image (about $([ "$IMAGE" = full ] && echo 1.2 || echo 0.4) GB)"
curl -fSL --retry 3 "$IMAGES_URL/rootfs-$IMAGE-$LABEL.img.gz" | gunzip > /var/lib/burstgrid/rootfs.img.tmp
mv /var/lib/burstgrid/rootfs.img.tmp /var/lib/burstgrid/rootfs.img

say "worker agent ($AGENT)"
if [ "$AGENT" = rust ]; then
  curl -fsSL --retry 3 "$IMAGES_URL/burstgrid-worker-$ARCH" -o /opt/burstgrid/burstgrid-worker
  chmod 755 /opt/burstgrid/burstgrid-worker
  START=/opt/burstgrid/burstgrid-worker
else
  curl -fsSL --retry 3 "$IMAGES_URL/worker-agent.mjs" -o /opt/burstgrid/worker-agent.mjs
  START="$(command -v node) /opt/burstgrid/worker-agent.mjs"
fi

say "networking"
EXT_IF="$(ip route show default | awk '{print $5; exit}')"
cat > /etc/sysctl.d/90-burstgrid.conf <<SYSCTL
net.ipv4.ip_forward = 1
SYSCTL
sysctl -q -p /etc/sysctl.d/90-burstgrid.conf
cat > /usr/local/sbin/burstgrid-net <<NET
#!/bin/sh
iptables -t nat -C POSTROUTING -o $EXT_IF -j MASQUERADE 2>/dev/null || iptables -t nat -A POSTROUTING -o $EXT_IF -j MASQUERADE
iptables -C FORWARD -i tap+ -o $EXT_IF -j ACCEPT 2>/dev/null || iptables -A FORWARD -i tap+ -o $EXT_IF -j ACCEPT
iptables -C FORWARD -o tap+ -i $EXT_IF -m state --state RELATED,ESTABLISHED -j ACCEPT 2>/dev/null || iptables -A FORWARD -o tap+ -i $EXT_IF -m state --state RELATED,ESTABLISHED -j ACCEPT
NET
chmod 755 /usr/local/sbin/burstgrid-net

say "service"
install -m600 /dev/null /etc/burstgrid-worker.env
cat > /etc/burstgrid-worker.env <<ENV
BURSTGRID_SCHEDULER_URL=$SCHEDULER
BURSTGRID_WORKER_TOKEN=$TOKEN
BURSTGRID_WORKER_ID=$NAME
BURSTGRID_SLOTS=$SLOTS
BURSTGRID_MODE=firecracker
BURSTGRID_VM_IMAGE=/var/lib/burstgrid/rootfs.img
BURSTGRID_KERNEL=/var/lib/burstgrid/vmlinux
BURSTGRID_IMAGE_DIR=/var/lib/burstgrid/images
${LABELS:+BURSTGRID_CAPABILITIES=linux,$LABEL,$LABELS}
ENV
cat > /etc/systemd/system/burstgrid-worker.service <<UNIT
[Unit]
Description=BurstGrid Worker Agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=/etc/burstgrid-worker.env
ExecStartPre=/usr/local/sbin/burstgrid-net
ExecStart=$START
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now burstgrid-worker

say "done: $NAME runs up to $SLOTS jobs at once. Logs: journalctl -u burstgrid-worker -f"
