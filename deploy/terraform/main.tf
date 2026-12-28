terraform {
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 6.0" # fck-nat module requires >= 6.0
    }
    http = {
      source  = "hashicorp/http"
      version = ">= 3.4"
    }
  }
  required_version = ">= 1.9"
}

provider "aws" {
  region = var.aws_region
}

# ── Private subnets for workers ────────────────────────────────────────────────
# Workers in private subnets get no public IP → saves $0.12/worker/day under
# the 2024 AWS per-IP pricing. fck-nat below provides their internet egress.

data "aws_availability_zones" "available" {
  state = "available"
}

locals {
  # One private subnet per AZ — spread for spot capacity diversification.
  worker_azs = slice(sort(data.aws_availability_zones.available.names), 0, length(var.worker_subnet_cidrs))
  worker_private_subnets = {
    for i, cidr in var.worker_subnet_cidrs : local.worker_azs[i] => cidr
  }
}

resource "aws_subnet" "worker_private" {
  for_each = local.worker_private_subnets

  vpc_id                  = var.vpc_id
  availability_zone       = each.key
  cidr_block              = each.value
  map_public_ip_on_launch = false

  tags = merge(var.tags, { Name = "burstgrid-workers-${each.key}" })
}

resource "aws_route_table" "worker_private" {
  for_each = local.worker_private_subnets

  vpc_id = var.vpc_id
  tags   = merge(var.tags, { Name = "burstgrid-workers-${each.key}" })
}

resource "aws_route_table_association" "worker_private" {
  for_each = local.worker_private_subnets

  subnet_id      = aws_subnet.worker_private[each.key].id
  route_table_id = aws_route_table.worker_private[each.key].id
}

# ── NAT Instance (fck-nat) ────────────────────────────────────────────────────
# Replaces Managed NAT Gateway: ~$1.08/day → ~$0.10/day on a t4g.nano.
# HA mode keeps an ASG so the instance self-recovers on failure.

module "nat" {
  source  = "RaJiska/fck-nat/aws"
  version = "~> 1.6"

  name      = "burstgrid-nat"
  vpc_id    = var.vpc_id
  subnet_id = var.nat_subnet_id

  instance_type      = var.nat_instance_type
  ha_mode            = true
  use_spot_instances = false # NAT interruption would kill in-progress CI jobs

  # Automatically inject 0.0.0.0/0 → fck-nat ENI into each private route table.
  update_route_tables = true
  route_tables_ids = {
    for az, _ in local.worker_private_subnets :
    az => aws_route_table.worker_private[az].id
  }

  tags = var.tags
}

# ── Worker fleet ───────────────────────────────────────────────────────────────
# Must be declared before scheduler so launch template IDs are available.

module "worker_fleet" {
  source = "./modules/worker-fleet"

  vpc_id                = var.vpc_id
  subnet_ids            = [for s in aws_subnet.worker_private : s.id]
  ami                   = var.worker_ami
  ami_x86               = var.worker_ami_x86
  extra_environment     = var.worker_extra_environment
  worker_agent          = var.worker_agent
  guest_aws_policy_arns = var.guest_aws_policy_arns
  extra_user_data       = var.worker_extra_user_data
  # coalesce() errors if every argument is null/empty, which var.scheduler_url_override's
  # default ("") plus an unresolved module output would trigger at lint/plan time.
  scheduler_url              = var.scheduler_url_override != "" ? var.scheduler_url_override : module.scheduler.worker_url
  fleets                     = var.fleets
  worker_token               = var.worker_token != null ? var.worker_token : ""
  secret_source              = var.secret_source
  worker_token_ssm_parameter = "${var.ssm_parameter_prefix}/worker-token"
  otel_collector_enabled     = var.otel_collector_enabled
  otel_collector_version     = var.otel_collector_version
  otel_env_ssm_parameter     = "${var.ssm_parameter_prefix}/otel-collector-env"
  s3_artifacts_bucket        = var.s3_artifacts_bucket
  aws_region                 = var.aws_region
  tags                       = var.tags
}

# Build the BURSTGRID_FLEETS JSON that the scheduler reads at startup.
locals {
  fleets_for_scheduler = [
    for f in var.fleets : merge(
      {
        name                  = f.name
        sizeTag               = "burstgrid:size=${f.name}"
        launchTemplateId      = module.worker_fleet.launch_template_ids[f.name]
        subnetIds             = [for s in aws_subnet.worker_private : s.id]
        slotsPerWorker        = f.slots_per_worker
        scaleUpThreshold      = coalesce(f.scale_up_threshold, 1)
        capacityType          = coalesce(f.capacity_type, "spot")
        scaleDownAfterIdleSec = coalesce(f.scale_down_after_idle, 300)
        minIdleWorkers        = coalesce(f.min_idle_workers, 0)
        arch                  = f.arch
      },
      f.max_workers != null ? { maxWorkers = f.max_workers } : {},
      f.warm_free_slots != null ? { warmFreeSlots = f.warm_free_slots } : {},
      f.instance_types != null ? { instanceTypes = f.instance_types } : {},
      f.instance_vcpus != null ? { instanceVcpus = f.instance_vcpus } : {},
      f.instance_memory_mib != null ? { instanceMemoryMiB = f.instance_memory_mib } : {},
    )
  ]
}

# ── Scheduler ──────────────────────────────────────────────────────────────────
#
# Two paths, so the worker API is never internet-facing:
#   GitHub -> public endpoint (only /webhook/github; only GitHub's IPs; HTTPS when a domain is set)
#   workers -> private endpoint inside the VPC (security-group restricted)

data "http" "github_meta" {
  count = var.webhook_ingress_cidrs == null ? 1 : 0
  url   = "https://api.github.com/meta"

  request_headers = {
    Accept = "application/vnd.github+json"
  }

  lifecycle {
    postcondition {
      condition     = self.status_code == 200
      error_message = "Could not fetch GitHub's webhook IP ranges from api.github.com/meta. Retry, or set webhook_ingress_cidrs explicitly."
    }
  }
}

locals {
  # IPv4 only: the scheduler and ALBs are IPv4.
  webhook_cidrs = var.webhook_ingress_cidrs != null ? var.webhook_ingress_cidrs : [
    for c in jsondecode(data.http.github_meta[0].response_body).hooks : c if !strcontains(c, ":")
  ]

  manage_certificate = var.scheduler_domain_name != "" && var.route53_zone_id != ""
}

resource "aws_acm_certificate" "scheduler" {
  count             = local.manage_certificate ? 1 : 0
  domain_name       = var.scheduler_domain_name
  validation_method = "DNS"
  tags              = var.tags

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_route53_record" "certificate_validation" {
  for_each = local.manage_certificate ? {
    for o in aws_acm_certificate.scheduler[0].domain_validation_options : o.domain_name => o
  } : {}

  zone_id         = var.route53_zone_id
  name            = each.value.resource_record_name
  type            = each.value.resource_record_type
  records         = [each.value.resource_record_value]
  ttl             = 60
  allow_overwrite = true
}

resource "aws_acm_certificate_validation" "scheduler" {
  count                   = local.manage_certificate ? 1 : 0
  certificate_arn         = aws_acm_certificate.scheduler[0].arn
  validation_record_fqdns = [for r in aws_route53_record.certificate_validation : r.fqdn]
}

locals {
  certificate_arn  = local.manage_certificate ? aws_acm_certificate_validation.scheduler[0].certificate_arn : var.scheduler_certificate_arn
  webhook_base_url = local.manage_certificate ? "https://${var.scheduler_domain_name}" : module.scheduler.scheduler_url
}

resource "aws_route53_record" "scheduler" {
  count   = local.manage_certificate ? 1 : 0
  zone_id = var.route53_zone_id
  name    = var.scheduler_domain_name
  type    = "A"

  alias {
    name                   = module.scheduler.alb_dns_name
    zone_id                = module.scheduler.alb_zone_id
    evaluate_target_health = true
  }
}

module "scheduler" {
  source = "./modules/scheduler"

  vpc_id                = var.vpc_id
  certificate_arn       = local.certificate_arn
  webhook_cidrs         = local.webhook_cidrs
  external_worker_cidrs = var.external_worker_cidrs
  internal_subnet_ids   = [for s in aws_subnet.worker_private : s.id]
  subnet_ids            = var.scheduler_subnet_ids
  ami                   = var.scheduler_ami
  instance_type         = var.scheduler_instance_type
  # Same coalesce(x, "") pitfall as above — both args are empty/null when the
  # var is unset (the default, SSM-backed path), which coalesce() treats as an error.
  webhook_secret               = var.github_webhook_secret != null ? var.github_webhook_secret : ""
  worker_token                 = var.worker_token != null ? var.worker_token : ""
  github_token                 = var.github_token
  github_app_id                = var.github_app_id
  secret_source                = var.secret_source
  webhook_secret_ssm_parameter = "${var.ssm_parameter_prefix}/webhook-secret"
  worker_token_ssm_parameter   = "${var.ssm_parameter_prefix}/worker-token"
  github_token_ssm_parameter   = "${var.ssm_parameter_prefix}/github-token"
  github_app_key_ssm_parameter = "${var.ssm_parameter_prefix}/github-app-private-key"
  otel_collector_enabled       = var.otel_collector_enabled
  otel_collector_version       = var.otel_collector_version
  otel_env_ssm_parameter       = "${var.ssm_parameter_prefix}/otel-collector-env"
  burstgrid_fleets             = jsonencode(local.fleets_for_scheduler)
  s3_artifacts_bucket          = var.s3_artifacts_bucket
  spot_queue_url               = module.worker_fleet.spot_queue_url
  worker_iam_role_arn          = module.worker_fleet.worker_role_arn
  min_replicas                 = var.scheduler_min_replicas
  max_replicas                 = var.scheduler_max_replicas
  redis_node_type              = var.scheduler_redis_node_type
  github_extra_app_ids         = var.github_extra_app_ids
  extra_environment            = var.scheduler_extra_environment
  aws_region                   = var.aws_region
  tags                         = var.tags
}

# Workers reach the scheduler privately: the only inbound path to the worker API is from the worker
# security group, through the internal ALB.
resource "aws_vpc_security_group_ingress_rule" "workers_to_internal_alb" {
  security_group_id            = module.scheduler.internal_alb_security_group_id
  referenced_security_group_id = module.worker_fleet.security_group_id
  ip_protocol                  = "tcp"
  from_port                    = 80
  to_port                      = 80
  description                  = "Workers to internal ALB"
}

resource "terraform_data" "require_tls" {
  lifecycle {
    precondition {
      condition     = local.certificate_arn != "" || var.scheduler_allow_http
      error_message = "The GitHub webhook endpoint must use HTTPS. Set scheduler_domain_name + route53_zone_id (a certificate is issued for you) or scheduler_certificate_arn. For a trial only, set scheduler_allow_http = true."
    }
  }
}

check "webhook_uses_tls" {
  assert {
    condition     = local.certificate_arn != ""
    error_message = "The GitHub webhook endpoint is plain HTTP (scheduler_allow_http = true). Payloads are HMAC-signed but readable on the wire."
  }
}
