#!/usr/bin/env bash
# Boots a rootfs image in Firecracker and checks that BurstGrid's init runs inside it. With no
# runner token the guest stops at registration, which is as far as an offline test can go: the
# kernel booted the image and vm-init.sh got to the runner.
#
# Without /dev/kvm (GitHub's hosted arm64 runners) it boots the image in QEMU instead, emulating
# the CPU in software, with Ubuntu's kernel: Firecracker's kernel has no driver for QEMU's serial
# port. That checks the image and its init, not the Firecracker kernel. Needs qemu-system-<arch>.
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

cp --sparse=always "$IMG" "$WORK/rootfs.img"
KEY_B64="$(printf 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBoottest boot-test' | base64 -w0)"
GUEST_ARGS="reboot=k panic=1 init=/sbin/burstgrid-init RUNNER_TOKEN=boot-test RUNNER_REPO_URL=https://github.com/burstgrid/boot-test RUNNER_LABELS=boot-test SSH_PUBKEY_B64=$KEY_B64"

if [ -r /dev/kvm ] && [ -w /dev/kvm ]; then
curl -fsSL "https://github.com/firecracker-microvm/firecracker/releases/download/${FC_VERSION}/firecracker-${FC_VERSION}-${ARCH}.tgz" \
  | tar -xz -C "$WORK"
FC="$WORK/release-${FC_VERSION}-${ARCH}/firecracker-${FC_VERSION}-${ARCH}"
curl -fsSL "$KERNEL_URL" -o "$WORK/vmlinux"

cat > "$WORK/vm.json" <<JSON
{
  "boot-source": {
    "kernel_image_path": "$WORK/vmlinux",
    "boot_args": "console=ttyS0 pci=off $GUEST_ARGS"
  },
  "drives": [{ "drive_id": "rootfs", "path_on_host": "$WORK/rootfs.img", "is_root_device": true, "is_read_only": false }],
  "machine-config": { "vcpu_count": 2, "mem_size_mib": 2048 },
  "balloon": { "amount_mib": 0, "deflate_on_oom": true, "stats_polling_interval_s": 1 }
}
JSON

echo "[boot-test] booting $(basename "$IMG") ($ARCH) in Firecracker..."
start=$(date +%s)
timeout 180 "$FC" --no-api --config-file "$WORK/vm.json" > "$WORK/console.log" 2>&1 || true
else
case "$ARCH" in
  aarch64) QEMU=(qemu-system-aarch64 -M virt -cpu max); UARCH=arm64; CONSOLE=ttyAMA0 ;;
  x86_64)  QEMU=(qemu-system-x86_64 -M q35); UARCH=amd64; CONSOLE=ttyS0 ;;
  *) echo "[boot-test] unsupported arch $ARCH" >&2; exit 2 ;;
esac
command -v "${QEMU[0]}" >/dev/null || { echo "[boot-test] no /dev/kvm and no ${QEMU[0]}: install qemu-system" >&2; exit 2; }
curl -fsSL "https://cloud-images.ubuntu.com/noble/current/unpacked/noble-server-cloudimg-${UARCH}-vmlinuz-generic" -o "$WORK/vmlinuz"
echo "[boot-test] no /dev/kvm: booting $(basename "$IMG") ($ARCH) in QEMU, emulated (slower)..."
start=$(date +%s)
timeout 900 "${QEMU[@]}" -smp 2 -m 2048 -nographic -no-reboot -kernel "$WORK/vmlinuz" \
  -drive "file=$WORK/rootfs.img,format=raw,if=none,id=d0" -device virtio-blk-pci,drive=d0 \
  -append "console=$CONSOLE root=/dev/vda rw $GUEST_ARGS" > "$WORK/console.log" 2>&1 || true
fi
echo "[boot-test] guest stopped after $(( $(date +%s) - start ))s"

ok=1
for want in 'sshd started for debug access' '[init]'; do
  if grep -qF "$want" "$WORK/console.log"; then echo "  ok  $want"; else echo "  MISSING $want"; ok=0; fi
done
if [ "$ok" = 0 ]; then
  echo "--- console (last 60 lines) ---"; tail -60 "$WORK/console.log"
  exit 1
fi
