output "scheduler_url" {
  description = "Public base URL for the GitHub webhook (https://<scheduler_domain_name> when a domain is configured)"
  value       = local.webhook_base_url
}

output "scheduler_worker_url" {
  description = "Private URL workers use to reach the scheduler (inside the VPC)"
  value       = var.scheduler_url_override != "" ? var.scheduler_url_override : module.scheduler.worker_url
}

# Point your GitHub org/repo webhook at this URL, content-type: application/json,
# events: workflow_job, secret: var.github_webhook_secret
output "github_webhook_url" {
  description = "GitHub webhook URL — set events=[workflow_job], content-type=application/json"
  value       = "${local.webhook_base_url}/webhook/github"
}

output "scheduler_health_url" {
  description = "Health endpoint, reachable only from inside the VPC (the public endpoint serves the webhook path only)"
  value       = "${var.scheduler_url_override != "" ? var.scheduler_url_override : module.scheduler.worker_url}/health"
}

output "launch_template_ids" {
  description = "Map of fleet name → launch template ID"
  value       = module.worker_fleet.launch_template_ids
}

output "spot_queue_url" {
  description = "SQS URL for EC2 spot interruption warnings"
  value       = module.worker_fleet.spot_queue_url
}

output "nat_instance_type" {
  description = "fck-nat instance type (replaces Managed NAT Gateway)"
  value       = module.nat.instance_type
}

output "nat_eni_id" {
  description = "Static ENI used by fck-nat — visible in VPC console"
  value       = module.nat.eni_id
}
