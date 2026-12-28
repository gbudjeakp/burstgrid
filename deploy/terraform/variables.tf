# ── Region + network ──────────────────────────────────────────────────────────

variable "aws_region" {
  description = "AWS region for all BurstGrid resources"
  type        = string
  default     = "us-east-1"
}

variable "vpc_id" {
  description = "VPC ID"
  type        = string
}

variable "nat_subnet_id" {
  description = "Public subnet for the fck-nat instance — must have an internet gateway route"
  type        = string
}

variable "nat_instance_type" {
  description = "Instance type for the fck-nat NAT instance. t4g.nano handles up to 5Gbps burst."
  type        = string
  default     = "t4g.nano"
}

# ── AMIs ───────────────────────────────────────────────────────────────────────
# Use Ubuntu 24.04 ARM64 for ARM (m6g/c7g) or AMD64 for x86 fleets.
# Ubuntu AMI finder: https://cloud-images.ubuntu.com/locator/ec2/
# Example ARM64 us-east-1: ami-06f318091abc639be (Ubuntu 24.04, 2026-08-28)

variable "scheduler_ami" {
  description = "Ubuntu 24.04 ARM64 or AMD64 AMI for the scheduler instance"
  type        = string
}

variable "worker_ami" {
  description = "Worker instance AMI. Recommended: output of `pnpm burstgrid bake-ami` (Firecracker + runner + vmlinux + rootfs pre-installed — workers boot ready, no S3 download). A stock Ubuntu 24.04 ARM64 AMI also works; userdata.sh.tpl falls back to downloading those artifacts from S3 at boot."
  type        = string
}

# ── Additional worker settings ─────────────────────────────────────────────────

variable "worker_ami_x86" {
  description = "Worker AMI for fleets with arch = \"x86_64\" (bake with `burstgrid bake-ami --arch x86_64`). Required only if any fleet sets arch = \"x86_64\" without its own ami."
  type        = string
  default     = ""
}

variable "worker_subnet_cidrs" {
  description = "CIDR blocks for the private worker subnets, one per availability zone. AZs are the first N zones of aws_region, so changing the region needs no other edits — but pick CIDRs free in your VPC."
  type        = list(string)
  default     = ["172.31.96.0/20", "172.31.112.0/20", "172.31.128.0/20"]
}

variable "worker_extra_environment" {
  description = "Extra environment variables for the worker-agent systemd unit, e.g. { BURSTGRID_REGISTRY_MIRROR = \"http://10.0.0.5:5000\" } for an in-VPC pull-through cache."
  type        = map(string)
  default     = {}

  validation {
    condition     = alltrue([for k, v in var.worker_extra_environment : can(regex("^[A-Z_][A-Z0-9_]*$", k)) && !can(regex("[\"$`\\\\\\n]", v))])
    error_message = "worker_extra_environment keys must be UPPER_SNAKE_CASE and values must not contain quotes, backslashes, backticks, $ or newlines (they are written into a systemd unit)."
  }
}

variable "guest_aws_policy_arns" {
  description = "Managed IAM policy ARNs for the role job code in microVMs assumes (per-repo short-lived credentials via the worker's credentials broker). Empty = jobs get no AWS credentials."
  type        = list(string)
  default     = []
}

variable "worker_agent" {
  description = "Which worker agent hosts run: node (the TypeScript agent, default) or rust (the single burstgrid-worker binary, no Node.js on the host; burstgrid deploy copies it to S3)."
  type        = string
  default     = "node"

  validation {
    condition     = contains(["node", "rust"], var.worker_agent)
    error_message = "worker_agent must be node or rust."
  }
}

variable "worker_extra_user_data" {
  description = "Shell snippet run as root on each worker after the base bootstrap and before the agent starts. Use it to wire org-specific tooling such as package/Nix cache config or CA certificates."
  type        = string
  default     = ""
}

# ── Instance types ─────────────────────────────────────────────────────────────

variable "scheduler_instance_type" {
  description = "Scheduler instance type — I/O bound; t4g.small is fine for < 500 concurrent jobs"
  type        = string
  default     = "t4g.small"
}

# ── Fleet definitions ──────────────────────────────────────────────────────────
# Each fleet maps to one launch template and one autoscaler tier.
# sizeTag must match the `burstgrid:size=<name>` runner label in your workflow YAML.

variable "fleets" {
  description = "Worker fleet tiers. Each creates one launch template and one autoscaler tier."
  type = list(object({
    name                  = string              # e.g. "medium" — must be unique
    instance_type         = string              # e.g. "m6g.large"
    slots_per_worker      = number              # concurrent jobs per host
    warm_free_slots       = optional(number)    # free slots kept ready for bursts, at most; unset = none
    max_workers           = optional(number)    # ceiling on total workers; unset = auto (demand + learned account quota)
    scale_up_threshold    = optional(number, 1) # queued jobs before launching a new host
    capacity_type         = optional(string, "spot")
    scale_down_after_idle = optional(number, 300)     # seconds idle before termination
    min_idle_workers      = optional(number, 0)       # warm standbys to keep alive
    arch                  = optional(string, "arm64") # "arm64" or "x86_64"; selects the AMI and which jobs may trigger this fleet
    ami                   = optional(string)          # overrides worker_ami / worker_ami_x86 for this fleet
    instance_types        = optional(list(string))    # extra types to try on capacity errors; must match instance_type's vCPU/memory shape
    instance_vcpus        = optional(number)          # host vCPUs for scale-up math; default slots_per_worker x job vCPUs
    instance_memory_mib   = optional(number)          # host memory for scale-up math; default 2 GiB per vCPU
  }))
  default = [
    {
      name               = "default"
      instance_type      = "m6g.large"
      slots_per_worker   = 2
      max_workers        = 10
      scale_up_threshold = 1
    }
  ]
}

# ── GitHub auth ────────────────────────────────────────────────────────────────
# Provide EITHER github_token (PAT with repo scope) OR github_app_id + a private
# key.  In the default SSM mode these are read by the scheduler at boot, never
# rendered into Terraform state or EC2 user data.

variable "github_token" {
  description = "GitHub PAT with repo scope — used to create runner registration tokens"
  type        = string
  sensitive   = true
  default     = ""
}

variable "github_app_id" {
  description = "GitHub App ID (alternative to github_token — requires SSM parameter)"
  type        = number
  default     = 0
}

variable "github_extra_app_ids" {
  description = "More GitHub Apps installed on the same org. Each has its own API quota and calls spread across them. Store each private key in SSM as <ssm_parameter_prefix>/github-app-private-key-<app id>. Requires secret_source=ssm."
  type        = list(number)
  default     = []

  validation {
    condition     = length(var.github_extra_app_ids) == 0 || var.secret_source == "ssm"
    error_message = "github_extra_app_ids requires secret_source = \"ssm\"."
  }
}

# ── Secrets ────────────────────────────────────────────────────────────────────

variable "scheduler_url_override" {
  description = "Override the URL workers use to reach the scheduler. Default is the private address inside the VPC (internal ALB, or the instance's private IP); only set this for a scheduler you run elsewhere."
  type        = string
  default     = ""
}

variable "github_webhook_secret" {
  description = "HMAC secret for GitHub webhook payload verification (required only when secret_source=terraform)"
  type        = string
  sensitive   = true
  nullable    = true
  default     = null
}

variable "worker_token" {
  description = "Shared secret workers present on /v1/workers/* routes (required only when secret_source=terraform)"
  type        = string
  sensitive   = true
  nullable    = true
  default     = null
}

variable "secret_source" {
  description = "Secret delivery mode: ssm (default, fetched by EC2 at boot) or terraform (legacy values rendered into user data)."
  type        = string
  default     = "ssm"

  validation {
    condition     = contains(["ssm", "terraform"], var.secret_source)
    error_message = "secret_source must be either ssm or terraform."
  }
}

variable "ssm_parameter_prefix" {
  description = "Prefix containing pre-created SecureString parameters: webhook-secret, worker-token, github-token, and github-app-private-key."
  type        = string
  default     = "/burstgrid"

  validation {
    condition     = startswith(var.ssm_parameter_prefix, "/") && !endswith(var.ssm_parameter_prefix, "/")
    error_message = "ssm_parameter_prefix must start with / and not end with /."
  }
}

variable "otel_collector_enabled" {
  description = "Start the bundled OpenTelemetry Collector on scheduler and workers. Requires the otel-collector-env SecureString under ssm_parameter_prefix."
  type        = bool
  default     = false
}

variable "otel_collector_version" {
  description = "OpenTelemetry Collector Contrib version to install on non-baked hosts."
  type        = string
  default     = "0.116.0"
}

# ── Scheduler scaling ──────────────────────────────────────────────────────────

variable "scheduler_min_replicas" {
  description = "Schedulers that always run. Use 2 or more to survive losing one without a pause."
  type        = number
  default     = 1

  validation {
    condition     = var.scheduler_min_replicas >= 1
    error_message = "scheduler_min_replicas must be at least 1."
  }
}

variable "scheduler_max_replicas" {
  description = "Most schedulers to scale out to (on CPU). Above 1, a multi-AZ ElastiCache Redis is created to hold the shared queue, which adds cost."
  type        = number
  default     = 1

  validation {
    condition     = var.scheduler_max_replicas >= var.scheduler_min_replicas
    error_message = "scheduler_max_replicas must be at least scheduler_min_replicas."
  }
}

variable "scheduler_redis_node_type" {
  description = "ElastiCache node type for the shared queue (only with scheduler_max_replicas > 1)."
  type        = string
  default     = "cache.t4g.small"
}

variable "scheduler_extra_environment" {
  description = "More environment variables for the scheduler, e.g. { BURSTGRID_MAX_SCALE_UP_JOBS = \"5000\" }. Not for secrets: values are stored in Terraform state."
  type        = map(string)
  default     = {}
}

# ── Scheduler availability ──────────────────────────────────────────────────────

variable "scheduler_certificate_arn" {
  description = "Existing ACM certificate ARN for the public webhook ALB. Ignored when scheduler_domain_name + route53_zone_id are set, which create and validate a certificate for you."
  type        = string
  default     = ""
}

variable "scheduler_domain_name" {
  description = "DNS name for the GitHub webhook endpoint, e.g. burstgrid.example.com. With route53_zone_id, Terraform issues and DNS-validates an ACM certificate and creates the alias record, so the webhook is served over HTTPS with no manual steps."
  type        = string
  default     = ""

  validation {
    condition     = var.scheduler_domain_name == "" || var.route53_zone_id != ""
    error_message = "scheduler_domain_name requires route53_zone_id."
  }
}

variable "external_worker_cidrs" {
  description = "Address ranges of worker hosts outside AWS (Hetzner, GCP, DigitalOcean, on-premises) allowed to reach the worker API over the public HTTPS endpoint. Needs scheduler_domain_name (HTTPS). Install those hosts with scripts/install-worker.sh."
  type        = list(string)
  default     = []
}

variable "scheduler_allow_http" {
  description = "Serve the webhook over plain HTTP when no domain/certificate is configured. Payloads are HMAC-signed and IP-restricted but readable on the wire, so leave this false outside of trials."
  type        = bool
  default     = false
}

variable "route53_zone_id" {
  description = "Route 53 hosted zone ID that contains scheduler_domain_name."
  type        = string
  default     = ""
}

variable "webhook_ingress_cidrs" {
  description = "IPv4 CIDRs allowed to reach the public webhook endpoint. Default (null) pulls GitHub's published webhook ranges ('hooks' in https://api.github.com/meta) at plan time, so only GitHub can connect; re-run apply to refresh them. Set explicitly for GitHub Enterprise Server or an allow-listed proxy. Workers never use this path: they connect privately inside the VPC."
  type        = list(string)
  default     = null
}

variable "scheduler_subnet_ids" {
  description = "Public subnets in at least two availability zones. The scheduler always runs behind an ALB with a self-healing Auto Scaling group that spans them, so losing an AZ or an instance recovers without intervention, and a new version is rolled out by launching the replacement before the old instance is drained."
  type        = list(string)

  validation {
    condition     = length(var.scheduler_subnet_ids) >= 2
    error_message = "scheduler_subnet_ids must include public subnets in at least 2 availability zones."
  }
}

# ── S3 ─────────────────────────────────────────────────────────────────────────

variable "s3_artifacts_bucket" {
  description = "S3 bucket containing scheduler.mjs and worker-agent.mjs artifacts"
  type        = string
}

# ── Tags ───────────────────────────────────────────────────────────────────────

variable "tags" {
  description = "Tags applied to all resources"
  type        = map(string)
  default     = {}
}
