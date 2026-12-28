//! One job's execution environment (src/worker/slot.ts): a Firecracker VM, the runner as a plain
//! process (bare-metal / GPU hosts), or a simulated job for local development.

use crate::config::{Mode, RootfsImage};
use crate::firecracker::{log_ssh_hint, FirecrackerVm, VmConfig, VM_BOOT_TARGET};
use crate::snapshot_pool::SnapshotPool;
use crate::tokens::mint_cache_token;
use crate::types::{vm_size_from_labels, JobUsage, MemSource};
use crate::warn;
use anyhow::{bail, Context, Result};
use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use tokio::process::{Child, Command};

/// Never taken from a job's env in process mode.
const BLOCKED_ENV: &[&str] = &[
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "DYLD_INSERT_LIBRARIES",
    "DYLD_LIBRARY_PATH",
    "IFS",
    "BASH_ENV",
    "ENV",
    "CDPATH",
    "PYTHONPATH",
    "RUBYLIB",
    "PERL5LIB",
    "NODE_OPTIONS",
    "NODE_PATH",
    "PATH",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
];

pub fn sanitize_env(env: &HashMap<String, String>) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = env
        .iter()
        .filter(|(k, _)| {
            let blocked = BLOCKED_ENV.contains(&k.as_str());
            if blocked {
                warn!("slot", "blocked env key from job assignment: {k}");
            }
            !blocked
        })
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    out.sort();
    out
}

/// catalog entry → <imageDir>/<name>.img → the default image.
pub fn resolve_rootfs(labels: &[String], catalog: &[RootfsImage], image_dir: Option<&str>, fallback: &str) -> String {
    let Some(name) = labels.iter().find_map(|l| {
        let i = l.to_lowercase().find("burstgrid:image=").filter(|i| *i == 0)?;
        Some(l[i + "burstgrid:image=".len()..].to_string())
    }) else {
        return fallback.to_string();
    };
    if let Some(e) = catalog.iter().find(|e| e.name.eq_ignore_ascii_case(&name)) {
        return e.path.clone();
    }
    match image_dir {
        // The name comes from a workflow label: keep it a plain file name.
        Some(dir) if !name.contains('/') && !name.contains("..") => {
            Path::new(dir).join(format!("{name}.img")).to_string_lossy().into_owned()
        }
        _ => fallback.to_string(),
    }
}

pub struct SlotConfig {
    pub mode: Mode,
    pub job_id: String,
    pub vcpus: u32,
    pub memory_mib: u64,
    pub vm_image: String,
    pub images: Arc<Vec<RootfsImage>>,
    pub image_dir: Option<String>,
    pub runner_path: Option<String>,
    pub env: HashMap<String, String>,
    pub guest_env: Vec<(String, String)>,
    /// Everything else a VM needs; token, labels and paths are filled in at start().
    pub vm: VmConfig,
    pub snapshot_pool: Option<Arc<SnapshotPool>>,
}

pub struct Slot {
    cfg: SlotConfig,
    vm: Option<FirecrackerVm>,
    proc: Option<Child>,
}

impl Slot {
    pub fn new(cfg: SlotConfig) -> Self {
        Self { cfg, vm: None, proc: None }
    }

    pub async fn start(&mut self, runner_token: &str, labels: &[String], jit_config: Option<String>) -> Result<()> {
        if self.cfg.mode == Mode::Simulate {
            tokio::time::sleep(VM_BOOT_TARGET).await;
            return Ok(());
        }
        let (label_vcpus, label_mem) = vm_size_from_labels(labels);
        let vcpus = if self.cfg.vcpus > 0 { self.cfg.vcpus } else { label_vcpus };
        let memory_mib = if self.cfg.memory_mib > 0 { self.cfg.memory_mib } else { label_mem };

        if self.cfg.mode == Mode::Firecracker {
            let mut vm_cfg = self.cfg.vm.clone();
            vm_cfg.vm_id = format!("bg-{}", self.cfg.job_id.chars().take(8).collect::<String>());
            vm_cfg.job_id = self.cfg.job_id.clone();
            vm_cfg.rootfs_path = resolve_rootfs(labels, &self.cfg.images, self.cfg.image_dir.as_deref(), &self.cfg.vm_image);
            vm_cfg.vcpus = vcpus;
            vm_cfg.memory_mib = memory_mib;
            vm_cfg.runner_token = runner_token.to_string();
            vm_cfg.runner_labels = labels.join(",");
            vm_cfg.jit_config = jit_config;

            let vm = if let Some(pool) = &self.cfg.snapshot_pool {
                let paths = pool.acquire().await?;
                vm_cfg.mmds_mode = true;
                let vm = FirecrackerVm::restore_from_snapshot(vm_cfg, &paths).await?;
                vm.inject_mmds_token(runner_token, &labels.join(",")).await?;
                vm.resume().await?;
                vm
            } else {
                let mut vm = FirecrackerVm::new(vm_cfg);
                if let Err(e) = vm.boot().await {
                    vm.shutdown().await;
                    return Err(e);
                }
                vm
            };
            if self.cfg.vm.ssh_public_key.is_some() {
                log_ssh_hint(&self.cfg.job_id, self.cfg.vm.debug_target.as_deref(), vm.guest_address());
            }
            self.vm = Some(vm);
            return Ok(());
        }

        // Process mode: the runner script straight on the host.
        let v = &self.cfg.vm;
        let slot = v.slot_index;
        let mut cmd = Command::new(self.cfg.runner_path.as_deref().unwrap_or("./run.sh"));
        cmd.envs(self.cfg.guest_env.iter().cloned())
            .envs(sanitize_env(&self.cfg.env))
            .env("RUNNER_REPO_URL", v.runner_url.clone().or_else(|| v.repo_url.clone()).unwrap_or_default())
            .env("RUNNER_SLOT_DIR", format!("/opt/actions-runner-{slot}"))
            .env("RUNNER_WORK_DIR", format!("/opt/actions-runner-work-{slot}"))
            .env("RUNNER_TOKEN", runner_token)
            .env("RUNNER_LABELS", labels.join(","))
            .env("RUNNER_EPHEMERAL", if v.runner_ephemeral { "1" } else { "0" })
            .env("RUNNER_ALLOW_RUNASROOT", "1")
            .kill_on_drop(true);
        if let Some(url) = &v.cache_server_url {
            let token = if v.worker_token.is_empty() { String::new() } else { mint_cache_token(&v.worker_token, v.repo_url.as_deref()) };
            cmd.env("ACTIONS_CACHE_URL", url).env("ACTIONS_RUNTIME_URL", url).env("ACTIONS_RUNTIME_TOKEN", token);
        }
        self.proc = Some(cmd.spawn().context("starting the runner")?);
        Ok(())
    }

    pub async fn wait(&mut self) -> Result<()> {
        if self.cfg.mode == Mode::Simulate {
            tokio::time::sleep(VM_BOOT_TARGET).await;
            return Ok(());
        }
        if let Some(vm) = &self.vm {
            return vm.wait().await;
        }
        if let Some(p) = &mut self.proc {
            let status = p.wait().await?;
            return if status.success() { Ok(()) } else { bail!("runner exited {}", status.code().unwrap_or(-1)) };
        }
        bail!("slot not started")
    }

    /// What the job's VM used, measured from the host. Call before destroy().
    pub fn usage(&self) -> Option<JobUsage> {
        if self.cfg.mode == Mode::Simulate && self.cfg.vcpus > 0 && self.cfg.memory_mib > 0 {
            // Fixed figures (60% CPU, 40% memory) so the demo shows burstgrid:size=auto at work.
            let cpu = (self.cfg.vcpus as f64 * 0.6 * 100.0).round() / 100.0;
            let mem = (self.cfg.memory_mib as f64 * 0.4).round() as u64;
            return Some(JobUsage {
                vcpus: self.cfg.vcpus,
                memory_mib: self.cfg.memory_mib,
                duration_seconds: 1,
                samples: 1,
                cpu_avg: cpu,
                cpu_p95: cpu,
                cpu_peak: cpu,
                mem_p95_mib: mem,
                mem_peak_mib: mem,
                mem_source: MemSource::Guest,
            });
        }
        self.vm.as_ref().and_then(FirecrackerVm::usage)
    }

    pub async fn destroy(&mut self) {
        if let Some(mut vm) = self.vm.take() {
            vm.shutdown().await;
        }
        if let Some(mut p) = self.proc.take() {
            let _ = p.kill().await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn l(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn rootfs_resolution() {
        let cat = vec![RootfsImage { name: "Full".into(), path: "/imgs/full.img".into() }];
        assert_eq!(resolve_rootfs(&l(&["self-hosted"]), &cat, Some("/d"), "/def.img"), "/def.img");
        assert_eq!(resolve_rootfs(&l(&["burstgrid:image=full"]), &cat, Some("/d"), "/def.img"), "/imgs/full.img");
        assert_eq!(resolve_rootfs(&l(&["burstgrid:image=gpu"]), &cat, Some("/d"), "/def.img"), "/d/gpu.img");
        assert_eq!(resolve_rootfs(&l(&["burstgrid:image=../../etc/x"]), &cat, Some("/d"), "/def.img"), "/def.img");
        assert_eq!(resolve_rootfs(&l(&["burstgrid:image=gpu"]), &[], None, "/def.img"), "/def.img");
    }

    #[test]
    fn env_sanitized() {
        let env: HashMap<String, String> =
            [("LD_PRELOAD", "x"), ("CUDA", "1"), ("PATH", "/evil")].iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        assert_eq!(sanitize_env(&env), vec![("CUDA".to_string(), "1".to_string())]);
    }
}
