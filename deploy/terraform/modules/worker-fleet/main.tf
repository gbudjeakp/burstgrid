variable "vpc_id" { type = string }
variable "subnet_ids" { type = list(string) }
variable "ami" { type = string }
variable "ami_x86" {
  type    = string
  default = ""
}
variable "extra_environment" {
  type    = map(string)
  default = {}
}
variable "worker_agent" {
  description = "node: the TypeScript agent (needs Node.js on the host). rust: the burstgrid-worker binary."
  type        = string
  default     = "node"
}
variable "guest_aws_policy_arns" {
  description = "Managed policies for the role job code in microVMs assumes. Empty = no guest AWS credentials."
  type        = list(string)
  default     = []
}
variable "extra_user_data" {
  type    = string
  default = ""
}
variable "scheduler_url" { type = string }
variable "worker_token" {
  type      = string
  sensitive = true
}
variable "secret_source" { type = string }
variable "worker_token_ssm_parameter" { type = string }
variable "otel_collector_enabled" { type = bool }
variable "otel_collector_version" { type = string }
variable "otel_env_ssm_parameter" { type = string }
variable "s3_artifacts_bucket" { type = string }
variable "aws_region" { type = string }
variable "tags" {
  type    = map(string)
  default = {}
}

variable "fleets" {
  type = list(object({
    name               = string
    instance_type      = string
    slots_per_worker   = number
    max_workers        = optional(number)
    warm_free_slots    = optional(number)
    scale_up_threshold = optional(number, 1)
    capacity_type      = optional(string, "spot")
    arch               = optional(string, "arm64")
    ami                = optional(string)
  }))
}

# ── Security group ────────────────────────────────────────────────────────────
# Workers make outbound connections only (to scheduler, GitHub, AWS APIs, apt).
# No inbound needed — the scheduler connects inward via the worker's SSE stream.

resource "aws_security_group" "worker" {
  name_prefix = "burstgrid-worker-"
  vpc_id      = var.vpc_id
  description = "BurstGrid worker - egress only"

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  tags = merge(var.tags, { Name = "burstgrid-worker" })
}

# ── IAM role ──────────────────────────────────────────────────────────────────

resource "aws_iam_role" "worker" {
  name_prefix = "burstgrid-worker-"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Action = "sts:AssumeRole", Effect = "Allow", Principal = { Service = "ec2.amazonaws.com" } }]
  })
  tags = var.tags
}

resource "aws_iam_role_policy" "worker" {
  name = "burstgrid-worker"
  role = aws_iam_role.worker.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "ReadWorkerToken"
        Effect   = "Allow"
        Action   = "ssm:GetParameter"
        Resource = "arn:aws:ssm:${var.aws_region}:*:parameter${var.worker_token_ssm_parameter}"
      },
      {
        Sid      = "ReadOtelCollectorConfig"
        Effect   = "Allow"
        Action   = "ssm:GetParameter"
        Resource = "arn:aws:ssm:${var.aws_region}:*:parameter${var.otel_env_ssm_parameter}"
      },
      {
        # Download the worker-agent binary at boot
        Sid      = "S3Artifacts"
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject", "s3:ListBucket"]
        Resource = ["arn:aws:s3:::${var.s3_artifacts_bucket}", "arn:aws:s3:::${var.s3_artifacts_bucket}/*"]
      },
      {
        # Worker self-terminates when all slots are idle (no scheduler call needed)
        Sid      = "SelfTerminate"
        Effect   = "Allow"
        Action   = "ec2:TerminateInstances"
        Resource = "*"
        Condition = {
          StringEquals = { "ec2:ResourceTag/burstgrid:role" = "runner" }
        }
      },
      {
        # Tag self at boot for the SelfTerminate condition above
        Sid      = "SelfTag"
        Effect   = "Allow"
        Action   = "ec2:CreateTags"
        Resource = "*"
      },
    ]
  })
}

# ── Guest role: AWS credentials for job code inside microVMs ──────────────────
# The worker assumes this role per repo (ECS credentials protocol, 169.254.170.2) so jobs get
# short-lived credentials without ever seeing the host's instance profile.

resource "aws_iam_role" "guest" {
  count       = length(var.guest_aws_policy_arns) > 0 ? 1 : 0
  name_prefix = "burstgrid-guest-"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Action = "sts:AssumeRole", Effect = "Allow", Principal = { AWS = aws_iam_role.worker.arn } }]
  })
  tags = var.tags
}

resource "aws_iam_role_policy_attachment" "guest" {
  count      = length(aws_iam_role.guest) > 0 ? length(var.guest_aws_policy_arns) : 0
  role       = aws_iam_role.guest[0].name
  policy_arn = var.guest_aws_policy_arns[count.index]
}

resource "aws_iam_role_policy" "worker_assume_guest" {
  count = length(aws_iam_role.guest)
  name  = "burstgrid-assume-guest"
  role  = aws_iam_role.worker.id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Resource = aws_iam_role.guest[0].arn }]
  })
}

locals {
  guest_env = length(aws_iam_role.guest) > 0 ? {
    BURSTGRID_GUEST_ROLE_ARN = aws_iam_role.guest[0].arn
  } : {}
}

# SSM allows ops access without SSH key pairs
resource "aws_iam_role_policy_attachment" "worker_ssm" {
  role       = aws_iam_role.worker.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_instance_profile" "worker" {
  name_prefix = "burstgrid-worker-"
  role        = aws_iam_role.worker.name
}

# ── SQS queue: spot interruption warnings ─────────────────────────────────────
# EC2 Spot interruption notice + rebalance recommendation → EventBridge → SQS →
# scheduler (graceful drain; rebalance cordons ahead of the hard warning)

resource "aws_sqs_queue" "spot_interruptions" {
  name                       = "burstgrid-spot-interruptions"
  message_retention_seconds  = 300 # 2-minute warning; 5-minute window is enough
  visibility_timeout_seconds = 30
  tags                       = var.tags
}

resource "aws_sqs_queue_policy" "spot_interruptions" {
  queue_url = aws_sqs_queue.spot_interruptions.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "events.amazonaws.com" }
      Action    = "sqs:SendMessage"
      Resource  = aws_sqs_queue.spot_interruptions.arn
    }]
  })
}

# ── EventBridge rule ──────────────────────────────────────────────────────────

resource "aws_cloudwatch_event_rule" "spot_interruption" {
  name        = "burstgrid-spot-interruption"
  description = "EC2 Spot Instance Interruption Warning + Rebalance Recommendation → SQS"
  event_pattern = jsonencode({
    source = ["aws.ec2"]
    detail-type = [
      "EC2 Spot Instance Interruption Warning",
      "EC2 Instance Rebalance Recommendation",
    ]
  })
  tags = var.tags
}

resource "aws_cloudwatch_event_target" "spot_interruption_sqs" {
  rule      = aws_cloudwatch_event_rule.spot_interruption.name
  target_id = "burstgrid-spot-sqs"
  arn       = aws_sqs_queue.spot_interruptions.arn
}

# ── Launch templates (one per fleet tier) ─────────────────────────────────────

resource "aws_launch_template" "fleet" {
  for_each = { for f in var.fleets : f.name => f }

  name_prefix   = "burstgrid-${each.key}-"
  image_id      = each.value.ami != null ? each.value.ami : (each.value.arch == "x86_64" ? var.ami_x86 : var.ami)
  instance_type = each.value.instance_type

  iam_instance_profile { arn = aws_iam_instance_profile.worker.arn }
  vpc_security_group_ids = [aws_security_group.worker.id]

  # scheduler_endpoint is baked in by the caller (root module) after the scheduler EIP is known.
  # In the default SSM mode, worker_token is fetched at instance boot rather than embedded here.
  user_data = base64encode(templatefile("${path.module}/userdata.sh.tpl", {
    scheduler_url              = var.scheduler_url
    slots_per_worker           = each.value.slots_per_worker
    worker_token               = var.worker_token
    secret_source              = var.secret_source
    worker_token_ssm_parameter = var.worker_token_ssm_parameter
    otel_collector_enabled     = var.otel_collector_enabled
    otel_collector_version     = var.otel_collector_version
    otel_env_ssm_parameter     = var.otel_env_ssm_parameter
    s3_artifacts_bucket        = var.s3_artifacts_bucket
    aws_region                 = var.aws_region
    firecracker_version        = "v1.16.1"
    fleet_name                 = each.key
    extra_environment          = merge(var.extra_environment, local.guest_env)
    extra_user_data            = var.extra_user_data
    worker_agent               = var.worker_agent
  }))

  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }

  # 30 GiB root: 3 GiB rootfs.img + Node + packages + headroom for 32 concurrent VM sockets
  block_device_mappings {
    device_name = "/dev/sda1"
    ebs {
      volume_size           = 30
      volume_type           = "gp3"
      delete_on_termination = true
    }
  }

  tag_specifications {
    resource_type = "instance"
    tags = merge(var.tags, {
      Name              = "burstgrid-worker-${each.key}"
      "burstgrid:role"  = "runner"
      "burstgrid:fleet" = each.key
      "burstgrid:arch"  = each.value.arch
    })
  }

  lifecycle {
    create_before_destroy = true
    precondition {
      condition     = var.secret_source != "terraform" || var.worker_token != ""
      error_message = "worker_token must be set when secret_source=terraform."
    }
    precondition {
      condition     = contains(["arm64", "x86_64"], each.value.arch)
      error_message = "fleet arch must be \"arm64\" or \"x86_64\"."
    }
    precondition {
      condition     = each.value.ami != null || each.value.arch != "x86_64" || var.ami_x86 != ""
      error_message = "x86_64 fleets need worker_ami_x86 (or a per-fleet ami)."
    }
  }
}

output "worker_role_arn" { value = aws_iam_role.worker.arn }
output "security_group_id" { value = aws_security_group.worker.id }
output "launch_template_ids" { value = { for k, lt in aws_launch_template.fleet : k => lt.id } }
output "spot_queue_url" { value = aws_sqs_queue.spot_interruptions.url }
output "spot_queue_arn" { value = aws_sqs_queue.spot_interruptions.arn }
