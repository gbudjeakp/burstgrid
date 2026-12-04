variable "vpc_id" { type = string }
variable "subnet_id" {
  type    = string
  default = "" # single-instance mode only (local emulator)
}
variable "ami" { type = string }
variable "instance_type" { type = string }
variable "webhook_secret" {
  type      = string
  sensitive = true
}
variable "worker_token" {
  type      = string
  sensitive = true
}
variable "github_token" {
  type      = string
  sensitive = true
  default   = ""
}
variable "github_app_id" {
  type    = number
  default = 0
}
variable "secret_source" { type = string }
variable "webhook_secret_ssm_parameter" { type = string }
variable "worker_token_ssm_parameter" { type = string }
variable "github_token_ssm_parameter" { type = string }
variable "github_app_key_ssm_parameter" { type = string }
variable "otel_collector_enabled" { type = bool }
variable "otel_collector_version" { type = string }
variable "otel_env_ssm_parameter" { type = string }
variable "burstgrid_fleets" { type = string } # JSON — rendered in root module
variable "s3_artifacts_bucket" { type = string }
variable "spot_queue_url" { type = string }
variable "worker_iam_role_arn" { type = string }
variable "aws_region" { type = string }
variable "tags" {
  type    = map(string)
  default = {}
}

# ALB + multi-AZ self-healing ASG is the default and the only mode used in AWS. The single-instance
# path (false) exists for the local Floci emulator, which has no load balancers.
variable "ha_enabled" {
  type    = bool
  default = true
}

# Public subnets (>=2 AZs) for the ALB. Only required/used when ha_enabled = true.
variable "subnet_ids" {
  type    = list(string)
  default = []
}

# ACM certificate for the ALB. When set (HA mode only), HTTPS is served on 443 and port 80 redirects
# to it, so the worker token and webhook payloads are encrypted in transit.
variable "certificate_arn" {
  type    = string
  default = ""
}

# Source ranges allowed to reach the public webhook endpoint (GitHub's hook IPs unless overridden at the root).
variable "webhook_cidrs" {
  type = list(string)
}

# Private subnets (>=2 AZs) for the internal ALB workers use. Only used when ha_enabled = true.
variable "internal_subnet_ids" {
  type    = list(string)
  default = []
}

# ── Security group ────────────────────────────────────────────────────────────

resource "aws_security_group" "scheduler" {
  name_prefix = "burstgrid-scheduler-"
  vpc_id      = var.vpc_id
  description = "BurstGrid scheduler"

  # Non-HA: the instance is public, so only GitHub's webhook IPs may reach it. Workers connect over
  # the VPC (private IP) via a rule added at the root from the worker security group.
  dynamic "ingress" {
    for_each = var.ha_enabled ? [] : [1]
    content {
      description = "GitHub webhooks"
      from_port   = 8080
      to_port     = 8080
      protocol    = "tcp"
      cidr_blocks = var.webhook_cidrs
    }
  }

  # HA: only the ALBs may reach the instance.
  dynamic "ingress" {
    for_each = var.ha_enabled ? [1] : []
    content {
      description     = "ALB health checks + forwarded traffic"
      from_port       = 8080
      to_port         = 8080
      protocol        = "tcp"
      security_groups = [aws_security_group.alb[0].id, aws_security_group.internal_alb[0].id]
    }
  }

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  tags = merge(var.tags, { Name = "burstgrid-scheduler" })
}

# Internet-facing ALB — stable DNS name survives instance replacement, unlike the
# EIP-per-instance model which needs a manual reassociate step today.
resource "aws_security_group" "alb" {
  count       = var.ha_enabled ? 1 : 0
  name_prefix = "burstgrid-scheduler-alb-"
  vpc_id      = var.vpc_id
  description = "BurstGrid scheduler ALB — public webhook ingress"

  ingress {
    description = "GitHub webhooks"
    from_port   = 80
    to_port     = 80
    protocol    = "tcp"
    cidr_blocks = var.webhook_cidrs
  }

  dynamic "ingress" {
    for_each = var.certificate_arn != "" ? [1] : []
    content {
      description = "GitHub webhooks (TLS)"
      from_port   = 443
      to_port     = 443
      protocol    = "tcp"
      cidr_blocks = var.webhook_cidrs
    }
  }

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  tags = merge(var.tags, { Name = "burstgrid-scheduler-alb" })
}

# Internal ALB: the only path workers use. No inbound rules here — the root module allows the worker
# security group in, so nothing outside the workers can reach the worker API.
resource "aws_security_group" "internal_alb" {
  count       = var.ha_enabled ? 1 : 0
  name_prefix = "burstgrid-scheduler-internal-"
  vpc_id      = var.vpc_id
  description = "BurstGrid scheduler internal ALB — workers only"

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  tags = merge(var.tags, { Name = "burstgrid-scheduler-internal-alb" })
}

# ── IAM role + policies ───────────────────────────────────────────────────────

resource "aws_iam_role" "scheduler" {
  name_prefix = "burstgrid-scheduler-"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Action = "sts:AssumeRole", Effect = "Allow", Principal = { Service = "ec2.amazonaws.com" } }]
  })
  tags = var.tags
}

resource "aws_iam_role_policy" "scheduler" {
  name = "burstgrid-scheduler"
  role = aws_iam_role.scheduler.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "ReadBurstGridSecrets"
        Effect = "Allow"
        Action = ["ssm:GetParameter"]
        Resource = [
          "arn:aws:ssm:${var.aws_region}:*:parameter${var.webhook_secret_ssm_parameter}",
          "arn:aws:ssm:${var.aws_region}:*:parameter${var.worker_token_ssm_parameter}",
          "arn:aws:ssm:${var.aws_region}:*:parameter${var.github_token_ssm_parameter}",
          "arn:aws:ssm:${var.aws_region}:*:parameter${var.github_app_key_ssm_parameter}",
          "arn:aws:ssm:${var.aws_region}:*:parameter${var.otel_env_ssm_parameter}",
        ]
      },
      {
        Sid    = "LaunchWorkers"
        Effect = "Allow"
        Action = [
          "ec2:RunInstances",
          "ec2:TerminateInstances",
          "ec2:DescribeInstances",
          "ec2:DescribeInstanceStatus",
          "ec2:CreateTags",
        ]
        Resource = "*"
      },
      {
        Sid      = "PassWorkerRole"
        Effect   = "Allow"
        Action   = "iam:PassRole"
        Resource = var.worker_iam_role_arn
      },
      {
        # Scheduler polls this queue for spot interruption warnings forwarded by workers
        Sid      = "SpotQueue"
        Effect   = "Allow"
        Action   = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"]
        Resource = "*"
      },
      {
        Sid    = "S3Artifacts"
        Effect = "Allow"
        Action = ["s3:GetObject", "s3:ListBucket"]
        Resource = [
          "arn:aws:s3:::${var.s3_artifacts_bucket}",
          "arn:aws:s3:::${var.s3_artifacts_bucket}/*",
        ]
      },
    ]
  })
}

# SSM allows shell access without SSH keys — no key pair needed on the instance
resource "aws_iam_role_policy_attachment" "scheduler_ssm" {
  role       = aws_iam_role.scheduler.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_instance_profile" "scheduler" {
  name_prefix = "burstgrid-scheduler-"
  role        = aws_iam_role.scheduler.name
}

locals {
  scheduler_userdata = templatefile("${path.module}/userdata.sh.tpl", {
    webhook_secret               = var.webhook_secret
    worker_token                 = var.worker_token
    github_token                 = var.github_token
    github_app_id                = var.github_app_id
    secret_source                = var.secret_source
    webhook_secret_ssm_parameter = var.webhook_secret_ssm_parameter
    worker_token_ssm_parameter   = var.worker_token_ssm_parameter
    github_token_ssm_parameter   = var.github_token_ssm_parameter
    github_app_key_ssm_parameter = var.github_app_key_ssm_parameter
    otel_collector_enabled       = var.otel_collector_enabled
    otel_collector_version       = var.otel_collector_version
    otel_env_ssm_parameter       = var.otel_env_ssm_parameter
    burstgrid_fleets             = var.burstgrid_fleets
    s3_artifacts_bucket          = var.s3_artifacts_bucket
    spot_queue_url               = var.spot_queue_url
    aws_region                   = var.aws_region
  })
}

# ── Elastic IP (non-HA only) ──────────────────────────────────────────────────
# Stable public address for the GitHub webhook URL.
# Persists across instance replacements — just reassociate after terraform apply.
# In HA mode the ALB's DNS name is the stable address instead; see below.

resource "aws_eip" "scheduler" {
  count  = var.ha_enabled ? 0 : 1
  domain = "vpc"
  tags   = merge(var.tags, { Name = "burstgrid-scheduler" })
}

resource "aws_eip_association" "scheduler" {
  count                = var.ha_enabled ? 0 : 1
  network_interface_id = aws_network_interface.scheduler[0].id
  allocation_id        = aws_eip.scheduler[0].id
}

# Fixed network interface: gives workers a private address that exists before the instance does
# (the instance's user data needs the worker launch template IDs, which need this address).
resource "aws_network_interface" "scheduler" {
  count           = var.ha_enabled ? 0 : 1
  subnet_id       = var.subnet_id
  security_groups = [aws_security_group.scheduler.id]
  tags            = merge(var.tags, { Name = "burstgrid-scheduler" })
}

# ── EC2 instance (non-HA only) ────────────────────────────────────────────────

resource "aws_instance" "scheduler" {
  count                = var.ha_enabled ? 0 : 1
  ami                  = var.ami
  instance_type        = var.instance_type
  iam_instance_profile = aws_iam_instance_profile.scheduler.name

  network_interface {
    network_interface_id = aws_network_interface.scheduler[0].id
    device_index         = 0
  }

  # IMDSv2 required
  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }

  user_data = base64encode(local.scheduler_userdata)

  tags = merge(var.tags, { Name = "burstgrid-scheduler", "burstgrid:role" = "scheduler" })

  lifecycle {
    # The fixed ENI can only attach to one instance, so a replacement destroys the old one first.
    precondition {
      condition     = var.secret_source != "terraform" || (var.webhook_secret != "" && var.worker_token != "")
      error_message = "webhook_secret and worker_token must be set when secret_source=terraform."
    }
  }
}

# ── HA mode: ALB + self-healing ASG (desired=1) ───────────────────────────────
# Replaces the single EC2 instance + EIP with a stable ALB endpoint and an ASG
# that automatically relaunches the scheduler on an EC2 status-check or ALB
# health-check failure — no manual terraform apply or EIP reassociation needed.
# Rolling redeploys of a new launch template version still require a manual ASG
# instance refresh; this covers failure recovery, not zero-downtime deploys.

resource "aws_lb" "scheduler" {
  count                      = var.ha_enabled ? 1 : 0
  name_prefix                = "bgsch-"
  internal                   = false
  load_balancer_type         = "application"
  subnets                    = var.subnet_ids
  security_groups            = [aws_security_group.alb[0].id]
  drop_invalid_header_fields = true

  tags = merge(var.tags, { Name = "burstgrid-scheduler-alb" })
}

# Workers reach the scheduler here, inside the VPC, so the worker API is never exposed to the internet.
resource "aws_lb" "internal" {
  count                      = var.ha_enabled ? 1 : 0
  name_prefix                = "bgint-"
  internal                   = true
  load_balancer_type         = "application"
  subnets                    = var.internal_subnet_ids
  security_groups            = [aws_security_group.internal_alb[0].id]
  drop_invalid_header_fields = true

  tags = merge(var.tags, { Name = "burstgrid-scheduler-internal-alb" })
}

resource "aws_lb_target_group" "scheduler" {
  count       = var.ha_enabled ? 1 : 0
  name_prefix = "bgsch-"
  port        = 8080
  protocol    = "HTTP"
  vpc_id      = var.vpc_id
  target_type = "instance"

  # Keep the old instance in rotation while it drains (readiness fails, so it gets no new webhooks).
  deregistration_delay = 120

  health_check {
    path                = "/health/ready"
    matcher             = "200"
    interval            = 15
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }

  tags = merge(var.tags, { Name = "burstgrid-scheduler" })
}

# The public listeners answer only /webhook/github; every other path (including the worker API) is a 404.
resource "aws_lb_listener" "scheduler" {
  count             = var.ha_enabled ? 1 : 0
  load_balancer_arn = aws_lb.scheduler[0].arn
  port              = 80
  protocol          = "HTTP"

  dynamic "default_action" {
    for_each = var.certificate_arn == "" ? [1] : []
    content {
      type = "fixed-response"
      fixed_response {
        content_type = "text/plain"
        message_body = "not found"
        status_code  = "404"
      }
    }
  }

  dynamic "default_action" {
    for_each = var.certificate_arn != "" ? [1] : []
    content {
      type = "redirect"
      redirect {
        port        = "443"
        protocol    = "HTTPS"
        status_code = "HTTP_301"
      }
    }
  }
}

resource "aws_lb_listener_rule" "webhook_http" {
  count        = var.ha_enabled && var.certificate_arn == "" ? 1 : 0
  listener_arn = aws_lb_listener.scheduler[0].arn
  priority     = 10

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.scheduler[0].arn
  }

  condition {
    path_pattern {
      values = ["/webhook/github"]
    }
  }
}

resource "aws_lb_listener" "scheduler_https" {
  count             = var.ha_enabled && var.certificate_arn != "" ? 1 : 0
  load_balancer_arn = aws_lb.scheduler[0].arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = var.certificate_arn

  default_action {
    type = "fixed-response"
    fixed_response {
      content_type = "text/plain"
      message_body = "not found"
      status_code  = "404"
    }
  }
}

resource "aws_lb_listener_rule" "webhook_https" {
  count        = var.ha_enabled && var.certificate_arn != "" ? 1 : 0
  listener_arn = aws_lb_listener.scheduler_https[0].arn
  priority     = 10

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.scheduler[0].arn
  }

  condition {
    path_pattern {
      values = ["/webhook/github"]
    }
  }
}

resource "aws_lb_listener" "internal" {
  count             = var.ha_enabled ? 1 : 0
  load_balancer_arn = aws_lb.internal[0].arn
  port              = 80
  protocol          = "HTTP"

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.scheduler[0].arn
  }
}

resource "aws_launch_template" "scheduler" {
  count         = var.ha_enabled ? 1 : 0
  name_prefix   = "burstgrid-scheduler-"
  image_id      = var.ami
  instance_type = var.instance_type

  iam_instance_profile {
    arn = aws_iam_instance_profile.scheduler.arn
  }

  network_interfaces {
    associate_public_ip_address = true
    security_groups             = [aws_security_group.scheduler.id]
  }

  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }

  user_data = base64encode(local.scheduler_userdata)

  tag_specifications {
    resource_type = "instance"
    tags          = merge(var.tags, { Name = "burstgrid-scheduler", "burstgrid:role" = "scheduler" })
  }

  lifecycle {
    create_before_destroy = true
    precondition {
      condition     = var.secret_source != "terraform" || (var.webhook_secret != "" && var.worker_token != "")
      error_message = "webhook_secret and worker_token must be set when secret_source=terraform."
    }
  }
}

resource "aws_autoscaling_group" "scheduler" {
  count               = var.ha_enabled ? 1 : 0
  name_prefix         = "burstgrid-scheduler-"
  vpc_zone_identifier = var.subnet_ids
  desired_capacity    = 1
  min_size            = 1
  max_size            = 2 # the second slot exists only so a rolling refresh can start the replacement first
  target_group_arns   = [aws_lb_target_group.scheduler[0].arn]

  # ELB health check means an ALB-reported unhealthy target gets replaced too,
  # not just an EC2-level status check failure. Grace period covers apt-get +
  # Node.js install + S3 downloads on first boot.
  health_check_type         = "ELB"
  health_check_grace_period = 180

  launch_template {
    id      = aws_launch_template.scheduler[0].id
    version = aws_launch_template.scheduler[0].latest_version
  }

  # Launch the replacement and wait for it to pass the ALB health check before the old instance is
  # drained, so a new version never leaves the webhook endpoint without a healthy target.
  instance_refresh {
    strategy = "Rolling"
    preferences {
      min_healthy_percentage = 100
      max_healthy_percentage = 200
      instance_warmup        = 180
    }
  }

  tag {
    key                 = "Name"
    value               = "burstgrid-scheduler"
    propagate_at_launch = true
  }
  tag {
    key                 = "burstgrid:role"
    value               = "scheduler"
    propagate_at_launch = true
  }

  lifecycle {
    create_before_destroy = true
  }
}

output "public_ip" { value = var.ha_enabled ? null : aws_eip.scheduler[0].public_ip }
output "private_ip" { value = var.ha_enabled ? null : aws_network_interface.scheduler[0].private_ip }
output "instance_id" { value = var.ha_enabled ? null : aws_instance.scheduler[0].id }

output "scheduler_url" {
  description = "Public base URL for the GitHub webhook — the public ALB in HA mode (https when a certificate is set), the EIP otherwise."
  value       = var.ha_enabled ? "${var.certificate_arn != "" ? "https" : "http"}://${aws_lb.scheduler[0].dns_name}" : "http://${aws_eip.scheduler[0].public_ip}:8080"
}

output "worker_url" {
  description = "Private base URL workers use: the internal ALB in HA mode, the instance's private IP otherwise."
  value       = var.ha_enabled ? "http://${aws_lb.internal[0].dns_name}" : "http://${aws_network_interface.scheduler[0].private_ip}:8080"
}

output "security_group_id" { value = aws_security_group.scheduler.id }
output "internal_alb_security_group_id" { value = var.ha_enabled ? aws_security_group.internal_alb[0].id : null }
output "alb_dns_name" { value = var.ha_enabled ? aws_lb.scheduler[0].dns_name : null }
output "alb_zone_id" { value = var.ha_enabled ? aws_lb.scheduler[0].zone_id : null }
