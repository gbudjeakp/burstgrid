# Bakes a worker AMI with Firecracker, the GitHub Actions runner, vmlinux, and
# the default rootfs.img already embedded — so userdata.sh.tpl's S3 downloads
# are skipped entirely and workers reach "ready" in seconds instead of ~60-90s.
#
# Usage:
#   packer init deploy/packer/worker-ami.pkr.hcl
#   packer build \
#     -var "s3_artifacts_bucket=my-burstgrid-bucket" \
#     -var "region=us-east-1" \
#     -var "source_ami=ami-xxxxxxxx" \
#     deploy/packer/worker-ami.pkr.hcl
#
# The resulting AMI ID goes into terraform.tfvars as worker_ami. Rebuild and
# redeploy whenever rootfs.img, vmlinux, or the runner version changes —
# nothing here auto-updates (same tradeoff Karpenter's AMI drift detection
# solves in Kubernetes; there's no equivalent watcher here, it's a manual step).

packer {
  required_plugins {
    amazon = {
      version = ">= 1.3.0"
      source   = "github.com/hashicorp/amazon"
    }
  }
}

variable "region"              { type = string }
variable "source_ami"          { type = string } # stock Ubuntu 24.04 AMI matching `arch`
variable "arch" {
  description = "CPU architecture to bake: arm64 or x86_64. The S3 rootfs/vmlinux for that arch must already be uploaded."
  type        = string
  default     = "arm64"
  validation {
    condition     = contains(["arm64", "x86_64"], var.arch)
    error_message = "Arch must be arm64 or x86_64."
  }
}
variable "instance_type" {
  description = "Build host only — bare metal not needed to bake the image. Defaults to c6g.large (arm64) or c6i.large (x86_64)."
  type        = string
  default     = ""
}
variable "s3_artifacts_bucket" { type = string }
variable "firecracker_version" {
  type    = string
  default = "v1.16.1"
}
variable "runner_version" {
  type    = string
  default = "2.319.1"
}
variable "otelcol_version" {
  description = "OpenTelemetry Collector Contrib version embedded in the worker AMI"
  type        = string
  default     = "0.116.0"
}

locals {
  is_arm = var.arch == "arm64"
}

source "amazon-ebs" "worker" {
  region        = var.region
  source_ami    = var.source_ami
  instance_type = var.instance_type != "" ? var.instance_type : (local.is_arm ? "c6g.large" : "c6i.large")
  ssh_username  = "ubuntu"
  ami_name      = "burstgrid-worker-${var.arch}-{{timestamp}}"
  ami_description = "BurstGrid worker (${var.arch}) - pre-baked Firecracker + runner + vmlinux + rootfs.img"
  tags = {
    Name              = "burstgrid-worker-baked-${var.arch}"
    "burstgrid:role"  = "runner-ami"
    "burstgrid:arch"  = var.arch
  }
}

build {
  sources = ["source.amazon-ebs.worker"]

  provisioner "shell" {
    environment_vars = [
      "S3_BUCKET=${var.s3_artifacts_bucket}",
      "FIRECRACKER_VERSION=${var.firecracker_version}",
      "RUNNER_VERSION=${var.runner_version}",
      "OTELCOL_VERSION=${var.otelcol_version}",
      "FC_ARCH=${local.is_arm ? "aarch64" : "x86_64"}",
      "RUNNER_ARCH=${local.is_arm ? "arm64" : "x64"}",
      "OTEL_ARCH=${local.is_arm ? "arm64" : "amd64"}",
      "ROOTFS_ARCH=${var.arch}",
    ]
    inline = [
      "set -euo pipefail",
      "export DEBIAN_FRONTEND=noninteractive",
      "sudo apt-get update -y",
      "sudo apt-get install -y --no-install-recommends curl ca-certificates unzip git jq build-essential libssl-dev iproute2 iptables",

      # AWS CLI v2
      "curl -fsSL https://awscli.amazonaws.com/awscli-exe-linux-$FC_ARCH.zip -o /tmp/awscliv2.zip",
      "unzip -q /tmp/awscliv2.zip -d /tmp/awscliv2",
      "sudo /tmp/awscliv2/aws/install",
      "rm -rf /tmp/awscliv2 /tmp/awscliv2.zip",

      # Firecracker binary
      "curl -fsSL https://github.com/firecracker-microvm/firecracker/releases/download/$FIRECRACKER_VERSION/firecracker-$FIRECRACKER_VERSION-$FC_ARCH.tgz | tar -xz -C /tmp",
      "sudo install -m755 /tmp/release-$FIRECRACKER_VERSION-$FC_ARCH/firecracker-$FIRECRACKER_VERSION-$FC_ARCH /usr/local/bin/firecracker",
      "rm -rf /tmp/release-$FIRECRACKER_VERSION-$FC_ARCH",

      # Node.js 24 (worker-agent runtime)
      "curl -fsSL https://deb.nodesource.com/setup_24.x | sudo bash -",
      "sudo apt-get install -y nodejs",

      # GitHub Actions runner
      "sudo mkdir -p /opt/actions-runner && cd /opt/actions-runner",
      "curl -fsSLO https://github.com/actions/runner/releases/download/v$RUNNER_VERSION/actions-runner-linux-$RUNNER_ARCH-$RUNNER_VERSION.tar.gz",
      "sudo tar xzf actions-runner-linux-$RUNNER_ARCH-$RUNNER_VERSION.tar.gz",
      "sudo ./bin/installdependencies.sh",
      "rm -f actions-runner-linux-$RUNNER_ARCH-$RUNNER_VERSION.tar.gz",

      # OpenTelemetry Collector Contrib — config is supplied by the operator at
      # deployment time; baking the binary keeps first-worker telemetry intact.
      "curl -fsSL https://github.com/open-telemetry/opentelemetry-collector-releases/releases/download/v$${OTELCOL_VERSION}/otelcol-contrib_$${OTELCOL_VERSION}_linux_$${OTEL_ARCH}.tar.gz | sudo tar -xz -C /usr/local/bin otelcol-contrib",

      # vmlinux + default rootfs.img baked in - userdata.sh.tpl skips S3 if these exist
      "sudo mkdir -p /var/lib/burstgrid",
      "VMLINUX_KEY=vmlinux-$FC_ARCH",
      "/usr/local/bin/aws s3 cp s3://$S3_BUCKET/$VMLINUX_KEY /var/lib/burstgrid/vmlinux || { VMLINUX_KEY=vmlinux; /usr/local/bin/aws s3 cp s3://$S3_BUCKET/$VMLINUX_KEY /var/lib/burstgrid/vmlinux; }",
      "/usr/local/bin/aws s3 cp s3://$S3_BUCKET/rootfs-$ROOTFS_ARCH.img.gz /tmp/rootfs.img.gz",
      "gunzip -c /tmp/rootfs.img.gz | sudo dd of=/var/lib/burstgrid/rootfs.img bs=1M iflag=fullblock conv=sparse status=none",
      "rm /tmp/rootfs.img.gz",

      # Optional ubuntu-docker image, so hosts don't download it on every boot
      "IMAGE_KEY=rootfs-$ROOTFS_ARCH-ubuntu-docker.img.gz",
      "IMAGE_ETAG=$(/usr/local/bin/aws s3api head-object --bucket $S3_BUCKET --key $IMAGE_KEY --query ETag --output text 2>/dev/null | tr -d '\"') || IMAGE_ETAG=",
      "if [ -n \"$IMAGE_ETAG\" ]; then sudo mkdir -p /var/lib/burstgrid/images; /usr/local/bin/aws s3 cp s3://$S3_BUCKET/$IMAGE_KEY /tmp/image.img.gz; gunzip -c /tmp/image.img.gz | sudo dd of=/var/lib/burstgrid/images/ubuntu-docker.img bs=1M iflag=fullblock conv=sparse status=none; rm /tmp/image.img.gz; fi",

      # Record the exact S3 object versions baked in, so userdata.sh.tpl can detect drift
      # at boot (S3 updated since this AMI was built) and re-download only what's stale
      # instead of silently trusting a possibly-outdated baked copy. Firecracker itself
      # isn't tracked here — it's pinned by firecracker_version and fetched from GitHub,
      # not iterated on in S3 the way rootfs.img/vmlinux are.
      "VMLINUX_ETAG=$(/usr/local/bin/aws s3api head-object --bucket $S3_BUCKET --key $VMLINUX_KEY --query ETag --output text | tr -d '\"')",
      "ROOTFS_ETAG=$(/usr/local/bin/aws s3api head-object --bucket $S3_BUCKET --key rootfs-$ROOTFS_ARCH.img.gz --query ETag --output text | tr -d '\"')",
      "printf 'vmlinux=%s\\nrootfs=%s\\nubuntu-docker=%s\\n' \"$VMLINUX_ETAG\" \"$ROOTFS_ETAG\" \"$IMAGE_ETAG\" | sudo tee /var/lib/burstgrid/.baked-versions > /dev/null",
    ]
  }

  # Fail the build before an incomplete or identity-bearing AMI can be shared.
  # Image-specific identities and host keys must be generated by cloud-init/sshd
  # on the launched worker, never inherited by every fleet member.
  provisioner "shell" {
    inline = [
      "set -euo pipefail",
      "test -c /dev/kvm",
      "test -x /usr/local/bin/firecracker",
      "test -x /usr/local/bin/otelcol-contrib",
      "test -x /opt/actions-runner/run.sh",
      "test -s /var/lib/burstgrid/vmlinux",
      "test -s /var/lib/burstgrid/rootfs.img",
      "sudo rm -f /etc/ssh/ssh_host_*",
      "sudo truncate -s 0 /etc/machine-id",
      "sudo rm -f /var/lib/dbus/machine-id",
      "sudo ln -s /etc/machine-id /var/lib/dbus/machine-id",
      "sudo find /var/log -type f -exec truncate -s 0 '{}' ';'",
      "sudo rm -rf /tmp/* /var/tmp/*",
    ]
  }

  # Writes manifest.json with the resulting AMI ID so `burstgrid bake-ami` can
  # pick it up and write it into terraform.tfvars automatically.
  post-processor "manifest" {
    output      = "manifest.json"
    strip_path  = true
  }
}
