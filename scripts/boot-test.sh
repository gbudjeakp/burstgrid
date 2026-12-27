#!/usr/bin/env bash
# Boots a rootfs image in Firecracker and checks that BurstGrid's init runs inside it. Needs /dev/kvm
# (GitHub's Linux runners have it). With no runner token the guest stops at registration, which is
# as far as an offline test can go: the kernel booted the image and vm-init.sh got to the runner.
#
#   ./scripts/boot-test.sh <rootfs.img> [arch: x86_64|aarch64]
set -euo pipefail

IMG="${1:?usage: $0 <rootfs.img> [x86_64|aarch64]}"
ARCH="${2:-$(uname -m)}"
[ "$ARCH" = arm64 ] && ARCH=aarch64
FC_VERSION="${FC_VERSION:-v1.9.1}"
KERNEL_URL="https://s3.amazonaws.com/spec.ccfc.min/firecracker-ci/v1.9/${ARCH}/vmlinux-6.1.102"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

curl -fsSL "https://github.com/firecracker-microvm/firecracker/releases/download/${FC_VERSION}/firecracker-${FC_VERSION}-${ARCH}.tgz" \
  | tar -xz -C "$WORK"
FC="$WORK/release-${FC_VERSION}-${ARCH}/firecracker-${FC_VERSION}-${ARCH}"
curl -fsSL "$KERNEL_URL" -o "$WORK/vmlinux"
cp --sparse=always "$IMG" "$WORK/rootfs.img"

KEY_B64="$(printf 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBoottest boot-test' | base64 -w0)"
cat > "$WORK/vm.json" <<JSON
{
  "boot-source": {
    "kernel_image_path": "$WORK/vmlinux",
    "boot_args": "console=ttyS0 reboot=k panic=1 pci=off init=/sbin/burstgrid-init RUNNER_TOKEN=boot-test RUNNER_REPO_URL=https://github.com/burstgrid/boot-test RUNNER_LABELS=boot-test SSH_PUBKEY_B64=$KEY_B64"
  },
  "drives": [{ "drive_id": "rootfs", "path_on_host": "$WORK/rootfs.img", "is_root_device": true, "is_read_only": false }],
  "machine-config": { "vcpu_count": 2, "mem_size_mib": 2048 },
  "balloon": { "amount_mib": 0, "deflate_on_oom": true, "stats_polling_interval_s": 1 }
}
JSON

echo "[boot-test] booting $(basename "$IMG") ($ARCH)..."
start=$(date +%s)
timeout 180 "$FC" --no-api --config-file "$WORK/vm.json" > "$WORK/console.log" 2>&1 || true
echo "[boot-test] guest stopped after $(( $(date +%s) - start ))s"

ok=1
for want in 'sshd started for debug access' '[init]'; do
  if grep -qF "$want" "$WORK/console.log"; then echo "  ok  $want"; else echo "  MISSING $want"; ok=0; fi
done
if [ "$ok" = 0 ]; then
  echo "--- console (last 60 lines) ---"; tail -60 "$WORK/console.log"
  exit 1
fi
