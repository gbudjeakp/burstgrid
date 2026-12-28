//! Host detection (src/worker/detect.ts): capability labels, EC2 metadata and KVM.

use std::process::{Command, Stdio};
use std::time::Duration;

fn succeeds(cmd: &str, args: &[&str]) -> bool {
    Command::new(cmd).args(args).stdout(Stdio::null()).stderr(Stdio::null()).status().is_ok_and(|s| s.success())
}

pub fn capabilities() -> Vec<String> {
    let mut caps = vec!["linux".to_string(), if cfg!(target_arch = "aarch64") { "arm64" } else { "x86_64" }.to_string()];
    if succeeds("docker", &["info", "--format", "{{.ID}}"]) {
        caps.push("docker".into());
    }
    if succeeds("nvidia-smi", &["--query-gpu=name", "--format=csv,noheader"]) {
        caps.extend(["gpu".into(), "cuda".into()]);
    }
    caps
}

/// EC2 instance metadata over IMDSv2. None when not on EC2.
pub async fn imds_get(http: &reqwest::Client, path: &str) -> Option<String> {
    let base = "http://169.254.169.254/latest";
    let t = Duration::from_secs(1);
    let token = match http.put(format!("{base}/api/token")).header("X-aws-ec2-metadata-token-ttl-seconds", "60").timeout(t).send().await {
        Ok(r) if r.status().is_success() => r.text().await.ok()?.trim().to_string(),
        Ok(_) => String::new(),
        Err(_) => return None,
    };
    let mut req = http.get(format!("{base}/meta-data/{path}")).timeout(t);
    if !token.is_empty() {
        req = req.header("X-aws-ec2-metadata-token", token);
    }
    let res = req.send().await.ok()?;
    if !res.status().is_success() {
        return None;
    }
    Some(res.text().await.ok()?.trim().to_string())
}

pub fn hostname() -> String {
    std::fs::read_to_string("/etc/hostname")
        .ok()
        .map(|h| h.trim().to_string())
        .filter(|h| !h.is_empty())
        .or_else(|| Command::new("hostname").output().ok().map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()))
        .unwrap_or_else(|| "worker".into())
}

/// Why Firecracker can't run here, or None if it can. A /dev/kvm node can exist without hardware
/// virtualization behind it, so open it rather than check it exists.
pub fn kvm_problem(device: &str) -> Option<String> {
    match std::fs::OpenOptions::new().read(true).write(true).open(device) {
        Ok(_) => None,
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
            Some(format!("no permission to open {device}: run the worker as root or add its user to the kvm group"))
        }
        Err(e) => Some(format!(
            "{device} is not usable ({e}). Firecracker needs hardware virtualization: a bare-metal host (EC2 *.metal, Hetzner, \
             on-premises) or a cloud VM with nested virtualization turned on (GCP --enable-nested-virtualization, Azure Dv3/Ev3 \
             and newer, DigitalOcean)"
        )),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn missing_kvm_is_explained() {
        let p = super::kvm_problem("/nonexistent/kvm").unwrap();
        assert!(p.contains("hardware virtualization"), "{p}");
    }
}
