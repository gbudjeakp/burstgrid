//! Wire types shared with the scheduler (src/types/index.ts). Field names are camelCase on the wire.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobAssignment {
    pub job_id: String,
    pub owner: String,
    pub repo: String,
    #[serde(default)]
    pub runner_token: String,
    pub runner_url: Option<String>,
    #[serde(default)]
    pub labels: Vec<String>,
    pub vcpus: u32,
    pub memory_mi_b: u64,
    pub debug_user: Option<String>,
    pub jit_config: Option<String>,
    pub env: Option<HashMap<String, String>>,
    pub registry_mirror: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerRegistration {
    pub worker_id: String,
    pub instance_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ec2_instance_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fleet: Option<String>,
    pub region: String,
    pub availability_zone: String,
    pub total_slots: u32,
    pub total_vcpus: u32,
    pub total_memory_mi_b: u64,
    pub capabilities: Vec<String>,
    pub jit_runners: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerHeartbeat {
    pub worker_id: String,
    pub free_slots: u32,
    pub used_slots: u32,
    pub free_vcpus: i64,
    pub free_memory_mi_b: i64,
    pub job_ids: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum JobStatus {
    Running,
    Completed,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MemSource {
    Guest,
    Rss,
}

/// What a job's VM used, measured from the host.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobUsage {
    pub vcpus: u32,
    #[serde(rename = "memoryMiB")]
    pub memory_mib: u64,
    pub duration_seconds: u64,
    pub samples: u64,
    pub cpu_avg: f64,
    pub cpu_p95: f64,
    pub cpu_peak: f64,
    #[serde(rename = "memP95MiB")]
    pub mem_p95_mib: u64,
    #[serde(rename = "memPeakMiB")]
    pub mem_peak_mib: u64,
    pub mem_source: MemSource,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobUpdate<'a> {
    pub job_id: &'a str,
    pub worker_id: &'a str,
    pub status: JobStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<JobUsage>,
}

/// VM size a job's labels ask for (vmSizeFromLabels).
pub fn vm_size_from_labels(labels: &[String]) -> (u32, u64) {
    let pick = |prefix: &str| {
        labels.iter().find_map(|l| {
            let lower = l.to_lowercase();
            lower.strip_prefix(prefix).map(str::to_string)
        })
    };
    let (vcpus, mem) = match pick("burstgrid:size=").as_deref() {
        Some("small") => (1, 1_024),
        Some("large") => (4, 4_096),
        Some("xlarge") => (8, 8_192),
        Some("2xlarge") => (16, 32_768),
        Some("4xlarge") => (32, 65_536),
        Some("8xlarge") => (64, 131_072),
        _ => (2, 2_048),
    };
    let factor = match pick("burstgrid:family=").as_deref() {
        Some("compute") => 0.5,
        Some("memory") => 2.0,
        _ => return (vcpus, mem),
    };
    let mib = ((mem as f64 * factor / 256.0).round() as u64 * 256).max(256);
    (vcpus, mib)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn l(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn sizes() {
        assert_eq!(vm_size_from_labels(&l(&["self-hosted"])), (2, 2_048));
        assert_eq!(vm_size_from_labels(&l(&["burstgrid:size=xlarge"])), (8, 8_192));
        assert_eq!(vm_size_from_labels(&l(&["burstgrid:size=large", "burstgrid:family=memory"])), (4, 8_192));
        assert_eq!(vm_size_from_labels(&l(&["burstgrid:size=small", "burstgrid:family=compute"])), (1, 512));
    }

    #[test]
    fn usage_wire_names() {
        let u = JobUsage {
            vcpus: 4,
            memory_mib: 4096,
            duration_seconds: 9,
            samples: 2,
            cpu_avg: 1.0,
            cpu_p95: 2.0,
            cpu_peak: 3.0,
            mem_p95_mib: 100,
            mem_peak_mib: 200,
            mem_source: MemSource::Guest,
        };
        let v = serde_json::to_value(&u).unwrap();
        for k in ["memoryMiB", "durationSeconds", "cpuP95", "memP95MiB", "memPeakMiB", "memSource"] {
            assert!(v.get(k).is_some(), "{k}");
        }
        assert_eq!(v["memSource"], "guest");
    }

    #[test]
    fn assignment_parses() {
        let a: JobAssignment = serde_json::from_str(
            r#"{"jobId":"j1","owner":"acme","repo":"app","runId":1,
            "runnerToken":"t","labels":["self-hosted"],"tier":"standard","vcpus":2,"memoryMiB":2048}"#,
        )
        .unwrap();
        assert_eq!(a.memory_mi_b, 2048);
        assert!(a.debug_user.is_none());
    }
}
