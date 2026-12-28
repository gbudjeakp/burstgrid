//! One Firecracker microVM (src/worker/firecracker.ts): its own sparse copy of the rootfs, a tap
//! device on a private /30, secrets over MMDS or the kernel command line, console capture, and
//! host-side usage sampling that job code inside the VM cannot influence.

use crate::config::SecretDelivery;
use crate::tokens::{mint_cache_token, mint_credentials_token};
use crate::types::{JobUsage, MemSource};
use crate::usage::UsageTracker;
use crate::{info, warn};
use anyhow::{anyhow, bail, Context, Result};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::{Method, Request, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader};
use tokio::net::UnixStream;
use tokio::process::Command;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

/// Performance contract: a cold boot should take about this long.
pub const VM_BOOT_TARGET: Duration = Duration::from_millis(150);
const SAMPLE_EVERY: Duration = Duration::from_secs(5);

#[derive(Clone, Default)]
pub struct VmConfig {
    pub vm_id: String,
    pub job_id: String,
    pub kernel_path: String,
    pub rootfs_path: String,
    pub memory_mib: u64,
    pub vcpus: u32,
    pub runner_token: String,
    pub runner_labels: String,
    pub jit_config: Option<String>,
    pub registry_mirror: Option<String>,
    /// AWS credentials endpoint for the guest and its region.
    pub guest_aws: Option<(String, Option<String>)>,
    pub cache_results_url: Option<String>,
    pub dns_servers: Vec<String>,
    pub guest_env: Vec<(String, String)>,
    /// http://127.0.0.1:<port>/ of the cache server; the guest gets the tap gateway instead.
    pub cache_server_url: Option<String>,
    pub worker_token: String,
    pub repo_url: Option<String>,
    pub runner_url: Option<String>,
    pub secret_delivery: Option<SecretDelivery>,
    pub runner_ephemeral: bool,
    /// Token and labels arrive later through MMDS (snapshot pool).
    pub mmds_mode: bool,
    pub slot_index: u32,
    pub use_jailer: bool,
    pub jailer_uid: Option<u32>,
    pub jailer_gid: Option<u32>,
    pub jailer_chroot_base: Option<String>,
    /// authorized_keys contents (newline-separated).
    pub ssh_public_key: Option<String>,
    pub debug_target: Option<String>,
    /// Stop the VM if its runner is waiting with no job for this long. Zero = never.
    pub runner_idle_timeout: Duration,
}

pub struct SnapshotPaths {
    pub snapshot_path: PathBuf,
    pub mem_file_path: PathBuf,
}

pub struct FirecrackerVm {
    cfg: VmConfig,
    sock_dir: PathBuf,
    sock_path: PathBuf,
    tap: String,
    host_ip: String,
    guest_ip: String,
    jailed: bool,
    pid: Option<u32>,
    /// Some(exit code) once the process has exited.
    exited: Option<watch::Receiver<Option<i32>>>,
    idled_out: Arc<AtomicBool>,
    usage: Arc<Mutex<Option<UsageTracker>>>,
    tasks: CancellationToken,
}

impl FirecrackerVm {
    pub fn new(cfg: VmConfig) -> Self {
        let jailed = cfg.use_jailer;
        let sock_dir = if jailed {
            Path::new(cfg.jailer_chroot_base.as_deref().unwrap_or("/srv/jailer")).join("firecracker").join(&cfg.vm_id).join("root")
        } else {
            std::env::temp_dir().join("burstgrid").join(&cfg.vm_id)
        };
        let n = cfg.slot_index;
        Self {
            sock_path: sock_dir.join("firecracker.sock"),
            sock_dir,
            tap: format!("tap{n}"),
            host_ip: format!("172.20.0.{}", n * 4 + 1),
            guest_ip: format!("172.20.0.{}", n * 4 + 2),
            jailed,
            pid: None,
            exited: None,
            idled_out: Arc::new(AtomicBool::new(false)),
            usage: Arc::new(Mutex::new(None)),
            tasks: CancellationToken::new(),
            cfg,
        }
    }

    pub fn guest_address(&self) -> &str {
        &self.guest_ip
    }

    pub async fn boot(&mut self) -> Result<()> {
        let started = Instant::now();
        tokio::fs::create_dir_all(&self.sock_dir).await?;
        let _ = tokio::fs::remove_file(&self.sock_path).await;

        // Each VM writes to its own copy: a shared ext4 image corrupts. Sparse, so only written blocks use disk.
        let copy = self.sock_dir.join("rootfs.img");
        run("cp", &["--sparse=always", &self.cfg.rootfs_path, path_str(&copy)?]).await.context("creating the VM's rootfs copy")?;
        self.setup_tap().await;

        let mut cmd = if self.jailed {
            let kernel = self.sock_dir.join("vmlinux");
            run("cp", &[&self.cfg.kernel_path, path_str(&kernel)?]).await.context("staging the kernel into the jailer chroot")?;
            let (uid, gid) = (self.cfg.jailer_uid.unwrap_or(123), self.cfg.jailer_gid.unwrap_or(100));
            let _ = run("chown", &[&format!("{uid}:{gid}"), path_str(&self.sock_dir)?, path_str(&copy)?, path_str(&kernel)?]).await;
            let mut c = Command::new("jailer");
            c.args([
                "--id",
                &self.cfg.vm_id,
                "--exec-file",
                "/usr/local/bin/firecracker",
                "--uid",
                &uid.to_string(),
                "--gid",
                &gid.to_string(),
            ])
            .args([
                "--chroot-base-dir",
                self.cfg.jailer_chroot_base.as_deref().unwrap_or("/srv/jailer"),
                "--",
                "--api-sock",
                "/firecracker.sock",
                "--level",
                "Warning",
            ]);
            c
        } else {
            let mut c = Command::new("firecracker");
            c.arg("--api-sock").arg(&self.sock_path).args(["--level", "Warning"]);
            c
        };
        self.spawn(&mut cmd)?;
        self.wait_for_socket(Duration::from_secs(5)).await?;
        self.configure(&copy).await?;
        // Scrub the token: Firecracker has it now.
        self.cfg.runner_token.clear();
        self.cfg.jit_config = None;
        self.api_put("/actions", &json!({ "action_type": "InstanceStart" })).await?;
        let took = started.elapsed();
        if took > VM_BOOT_TARGET * 2 {
            warn!("firecracker", "boot took {}ms — expected <{}ms", took.as_millis(), (VM_BOOT_TARGET * 2).as_millis());
        }
        Ok(())
    }

    /// A fresh Firecracker process restored from a snapshot, ready for inject_mmds_token() and resume().
    /// Not jailed yet: the snapshot files live outside any chroot.
    pub async fn restore_from_snapshot(mut cfg: VmConfig, paths: &SnapshotPaths) -> Result<Self> {
        cfg.use_jailer = false;
        let mut vm = Self::new(cfg);
        tokio::fs::create_dir_all(&vm.sock_dir).await?;
        let _ = tokio::fs::remove_file(&vm.sock_path).await;
        let mut cmd = Command::new("firecracker");
        cmd.arg("--api-sock").arg(&vm.sock_path).args(["--level", "Warning"]);
        vm.spawn(&mut cmd)?;
        vm.wait_for_socket(Duration::from_secs(5)).await?;
        vm.api_put(
            "/snapshot/load",
            &json!({
                "snapshot_path": path_str(&paths.snapshot_path)?,
                "mem_file_path": path_str(&paths.mem_file_path)?,
                "enable_diff_snapshots": false,
            }),
        )
        .await?;
        Ok(vm)
    }

    /// Pauses the VM and writes a full snapshot.
    pub async fn create_snapshot(&self, paths: &SnapshotPaths) -> Result<()> {
        if let Some(dir) = paths.snapshot_path.parent() {
            tokio::fs::create_dir_all(dir).await?;
        }
        self.api_patch("/vm", &json!({ "state": "Paused" })).await?;
        self.api_put(
            "/snapshot/create",
            &json!({
                "snapshot_type": "Full",
                "snapshot_path": path_str(&paths.snapshot_path)?,
                "mem_file_path": path_str(&paths.mem_file_path)?,
            }),
        )
        .await
    }

    /// PUT, not PATCH: snapshots don't carry MMDS contents, and PATCH needs existing ones.
    pub async fn inject_mmds_token(&self, token: &str, labels: &str) -> Result<()> {
        self.api_put("/mmds", &json!({ "latest": { "meta-data": self.mmds_metadata(token, labels) } })).await
    }

    pub async fn resume(&self) -> Result<()> {
        self.api_patch("/vm", &json!({ "state": "Resumed" })).await
    }

    /// Waits for the VM to stop. Ok for a clean exit or the idle-runner stop.
    pub async fn wait(&self) -> Result<()> {
        let mut rx = self.exited.clone().ok_or_else(|| anyhow!("VM not booted"))?;
        let code = loop {
            if let Some(code) = *rx.borrow() {
                break code;
            }
            rx.changed().await.map_err(|_| anyhow!("lost track of firecracker"))?;
        };
        if code == 0 || self.idled_out.load(Ordering::SeqCst) {
            Ok(())
        } else {
            bail!("firecracker exited {code}")
        }
    }

    pub fn usage(&self) -> Option<JobUsage> {
        self.usage.lock().unwrap().as_ref().and_then(UsageTracker::summary)
    }

    pub async fn shutdown(&mut self) {
        self.tasks.cancel();
        self.kill();
        if self.jailed {
            // Jail files belong to the jailer's uid.
            let _ = run("sudo", &["rm", "-rf", &self.sock_dir.to_string_lossy()]).await;
        } else {
            let _ = tokio::fs::remove_dir_all(&self.sock_dir).await;
        }
        let _ = run("ip", &["link", "del", &self.tap]).await;
    }

    fn kill(&self) {
        kill_if_running(self.pid, self.exited.as_ref());
    }

    fn spawn(&mut self, cmd: &mut Command) -> Result<()> {
        let mut child = cmd
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .context("starting firecracker")?;
        let pid = child.id();
        self.pid = pid;
        let (tx, rx) = watch::channel(None);
        self.exited = Some(rx.clone());

        let watcher = Arc::new(RunnerWatch {
            timeout: self.cfg.runner_idle_timeout,
            vm_id: self.cfg.vm_id.clone(),
            got_job: AtomicBool::new(false),
            timer_started: AtomicBool::new(false),
            idled_out: self.idled_out.clone(),
            pid,
            exited: rx,
            stop: self.tasks.child_token(),
        });
        if let Some(out) = child.stdout.take() {
            tokio::spawn(forward_console(out, self.cfg.vm_id.clone(), "stdout", watcher.clone()));
        }
        if let Some(err) = child.stderr.take() {
            tokio::spawn(forward_console(err, self.cfg.vm_id.clone(), "stderr", watcher));
        }
        tokio::spawn(async move {
            let code = match child.wait().await {
                Ok(s) => s.code().unwrap_or(-1),
                Err(_) => -1,
            };
            let _ = tx.send(Some(code));
        });
        self.start_sampling();
        Ok(())
    }

    /// Every 5s from the host: CPU from the Firecracker process, memory from the guest kernel via the
    /// balloon device, or the process's resident memory when the guest can't say.
    fn start_sampling(&self) {
        let Some(pid) = self.pid else { return };
        *self.usage.lock().unwrap() = Some(UsageTracker::new(self.cfg.vcpus, self.cfg.memory_mib));
        let usage = self.usage.clone();
        let sock = self.sock_path.clone();
        let stop = self.tasks.child_token();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval_at(tokio::time::Instant::now() + SAMPLE_EVERY, SAMPLE_EVERY);
            let mut last: Option<(u64, Instant)> = None;
            loop {
                tokio::select! { _ = stop.cancelled() => return, _ = tick.tick() => {} }
                let Some((ticks, rss_bytes)) = proc_sample(pid).await else { continue };
                let now = Instant::now();
                let prev = last.replace((ticks, now));
                let Some((prev_ticks, prev_at)) = prev else { continue }; // no CPU baseline yet
                let secs = now.duration_since(prev_at).as_secs_f64();
                // USER_HZ is 100 on every Linux we target.
                let cpu = if secs > 0.0 { ticks.saturating_sub(prev_ticks) as f64 / 100.0 / secs } else { 0.0 };
                let (mem, source) = match guest_memory_used_mib(&sock).await {
                    Some(m) => (m, MemSource::Guest),
                    None => (rss_bytes as f64 / 1_048_576.0, MemSource::Rss),
                };
                if let Some(t) = usage.lock().unwrap().as_mut() {
                    t.add(cpu, mem, source);
                }
            }
        });
    }

    async fn setup_tap(&self) {
        let _ = run("ip", &["tuntap", "add", &self.tap, "mode", "tap"]).await;
        let _ = run("ip", &["addr", "add", &format!("{}/30", self.host_ip), "dev", &self.tap]).await;
        let _ = run("ip", &["link", "set", &self.tap, "up"]).await;
    }

    async fn configure(&self, rootfs_copy: &Path) -> Result<()> {
        let kernel = if self.jailed { "/vmlinux".to_string() } else { self.cfg.kernel_path.clone() };
        let rootfs = if self.jailed { "/rootfs.img".to_string() } else { path_str(rootfs_copy)?.to_string() };
        let vsock = if self.jailed { "/vsock.sock".to_string() } else { path_str(&self.sock_dir.join("vsock.sock"))?.to_string() };

        self.api_put("/boot-source", &json!({ "kernel_image_path": kernel, "boot_args": self.boot_args() })).await?;
        if self.use_mmds() {
            let meta = if self.cfg.mmds_mode {
                self.mmds_metadata("", "")
            } else {
                self.mmds_metadata(&self.cfg.runner_token, &self.cfg.runner_labels)
            };
            self.api_put("/mmds", &json!({ "latest": { "meta-data": meta } })).await?;
        }
        self.api_put(
            "/drives/rootfs",
            &json!({ "drive_id": "rootfs", "path_on_host": rootfs, "is_root_device": true, "is_read_only": false }),
        )
        .await?;
        self.api_put("/machine-config", &json!({ "vcpu_count": self.cfg.vcpus, "mem_size_mib": self.cfg.memory_mib })).await?;
        self.api_put(
            "/network-interfaces/eth0",
            &json!({
                "iface_id": "eth0",
                "guest_mac": format!("AA:FC:00:00:00:{:02}", self.cfg.slot_index),
                "host_dev_name": self.tap,
            }),
        )
        .await?;
        // After the interface: Firecracker rejects an MMDS config naming no existing interface.
        if self.use_mmds() {
            self.api_put("/mmds/config", &json!({ "ipv4_address": "169.254.169.254", "network_interfaces": ["eth0"] })).await?;
        }
        // Never inflated: only there so the guest reports its real memory use.
        if let Err(e) = self.api_put("/balloon", &json!({ "amount_mib": 0, "deflate_on_oom": true, "stats_polling_interval_s": 5 })).await {
            warn!("firecracker", "balloon device unavailable; memory usage will be an overestimate {e}");
        }
        // Guest CID 3; the guest reaches the host's OTel collector at CID 2.
        self.api_put("/vsock", &json!({ "guest_cid": 3, "uds_path": vsock })).await
    }

    fn use_mmds(&self) -> bool {
        self.cfg.mmds_mode || self.cfg.secret_delivery != Some(SecretDelivery::Cmdline)
    }

    pub fn boot_args(&self) -> String {
        let c = &self.cfg;
        let mut a = String::from("console=ttyS0 reboot=k panic=1 pci=off init_on_free=1 nomodule init=/sbin/burstgrid-init");
        let dns = (!c.dns_servers.is_empty()).then(|| format!(" DNS_SERVERS={}", c.dns_servers.join(",")));
        if self.use_mmds() {
            a += &format!(" MMDS_MODE=1 GUEST_IP={} GATEWAY={}{}", self.guest_ip, self.host_ip, dns.unwrap_or_default());
            return a;
        }
        a += &format!(
            " RUNNER_TOKEN={} RUNNER_LABELS={} GUEST_IP={} GATEWAY={}",
            c.runner_token, c.runner_labels, self.guest_ip, self.host_ip
        );
        if let Some(url) = c.runner_url.as_ref().or(c.repo_url.as_ref()) {
            a += &format!(" RUNNER_REPO_URL={url}");
        }
        a += &dns.unwrap_or_default();
        if let Some(r) = &c.cache_results_url {
            a += &format!(" ACTIONS_RESULTS_URL={r}");
        }
        let env = self.guest_env_encoded();
        if !env.is_empty() {
            a += &format!(" GUEST_ENV={env}");
        }
        if let Some((uri, region)) = c.guest_aws.as_ref().filter(|_| !c.worker_token.is_empty()) {
            a += &format!(" AWS_CREDS_URI={uri} AWS_CREDS_TOKEN={}", mint_credentials_token(&c.worker_token, c.repo_url.as_deref()));
            if let Some(r) = region {
                a += &format!(" AWS_REGION={r}");
            }
        }
        if let Some(m) = &c.registry_mirror {
            a += &format!(" REGISTRY_MIRROR={m}");
        }
        if c.runner_ephemeral {
            a += " runner_ephemeral=1";
        }
        if c.cache_server_url.is_some() {
            let u = self.guest_cache_url();
            a += &format!(" ACTIONS_CACHE_URL={u} ACTIONS_RUNTIME_URL={u} ACTIONS_RUNTIME_TOKEN={}", self.cache_token());
        }
        if let Some(keys) = &c.ssh_public_key {
            // Base64: an SSH key has spaces, and the kernel splits its command line on them.
            a += &format!(" SSH_PUBKEY_B64={}", B64.encode(cmdline_keys(keys)));
            if let Some(t) = &c.debug_target {
                a += &format!(" DEBUG_TARGET={t}");
            }
        }
        a
    }

    pub fn mmds_metadata(&self, token: &str, labels: &str) -> Value {
        let c = &self.cfg;
        let aws = c.guest_aws.as_ref().filter(|_| !c.worker_token.is_empty());
        json!({
            "runner-token": token,
            "runner-labels": labels,
            "runner-jit-config": c.jit_config.clone().unwrap_or_default(),
            "runner-repo-url": c.runner_url.clone().or_else(|| c.repo_url.clone()).unwrap_or_default(),
            "registry-mirror": c.registry_mirror.clone().unwrap_or_default(),
            "dns-servers": c.dns_servers.join(","),
            "guest-env": self.guest_env_encoded(),
            "aws-creds-uri": aws.map(|(u, _)| u.clone()).unwrap_or_default(),
            "aws-creds-token": aws.map(|_| mint_credentials_token(&c.worker_token, c.repo_url.as_deref())).unwrap_or_default(),
            "aws-region": c.guest_aws.as_ref().and_then(|(_, r)| r.clone()).unwrap_or_default(),
            "actions-results-url": c.cache_results_url.clone().unwrap_or_default(),
            "actions-cache-url": self.guest_cache_url(),
            "actions-runtime-url": self.guest_cache_url(),
            "actions-runtime-token": self.cache_token(),
            "runner-ephemeral": if c.runner_ephemeral { "1" } else { "0" },
            "ssh-public-key-b64": c.ssh_public_key.as_ref().map(|k| B64.encode(k)).unwrap_or_default(),
            "debug-target": if c.ssh_public_key.is_some() { c.debug_target.clone().unwrap_or_default() } else { String::new() },
        })
    }

    /// The host's loopback is unreachable from the guest: point it at the host end of the tap link.
    fn guest_cache_url(&self) -> String {
        let Some(raw) = &self.cfg.cache_server_url else { return String::new() };
        match url::Url::parse(raw) {
            Ok(mut u) => {
                let _ = u.set_host(Some(&self.host_ip));
                u.to_string()
            }
            Err(_) => String::new(),
        }
    }

    fn cache_token(&self) -> String {
        if self.cfg.worker_token.is_empty() {
            String::new()
        } else {
            mint_cache_token(&self.cfg.worker_token, self.cfg.repo_url.as_deref())
        }
    }

    /// KEY:base64(value),... so values may hold spaces and newlines.
    fn guest_env_encoded(&self) -> String {
        self.cfg.guest_env.iter().map(|(k, v)| format!("{k}:{}", B64.encode(v))).collect::<Vec<_>>().join(",")
    }

    async fn api_put(&self, path: &str, body: &Value) -> Result<()> {
        api(&self.sock_path, Method::PUT, path, Some(body)).await.map(|_| ())
    }

    async fn api_patch(&self, path: &str, body: &Value) -> Result<()> {
        api(&self.sock_path, Method::PATCH, path, Some(body)).await.map(|_| ())
    }

    async fn wait_for_socket(&self, timeout: Duration) -> Result<()> {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if self.sock_path.exists() {
                return Ok(());
            }
            if self.exited.as_ref().is_some_and(|rx| rx.borrow().is_some()) {
                bail!("firecracker exited before opening its API socket");
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        bail!("socket {} not ready after {}ms", self.sock_path.display(), timeout.as_millis())
    }
}

impl Drop for FirecrackerVm {
    fn drop(&mut self) {
        self.tasks.cancel();
    }
}

/// The kernel command line holds about 2 KiB in all, so only as many keys as stay under 1 KiB once base64'd.
pub fn cmdline_keys(keys: &str) -> String {
    let all: Vec<&str> = keys.split('\n').filter(|k| !k.is_empty()).collect();
    let mut kept: Vec<&str> = vec![];
    for key in &all {
        let next_len = kept.iter().map(|k| k.len()).sum::<usize>() + kept.len() + key.len();
        if next_len as f64 * 4.0 / 3.0 > 1_024.0 {
            break;
        }
        kept.push(key);
    }
    if kept.len() < all.len() {
        warn!("firecracker", "kernel command line fits {} of {} SSH keys; use MMDS secret delivery for more", kept.len(), all.len());
    }
    kept.join("\n")
}

struct RunnerWatch {
    timeout: Duration,
    vm_id: String,
    got_job: AtomicBool,
    timer_started: AtomicBool,
    idled_out: Arc<AtomicBool>,
    pid: Option<u32>,
    exited: watch::Receiver<Option<i32>>,
    stop: CancellationToken,
}

impl RunnerWatch {
    /// The clock starts only once the runner says it is waiting, so an image that never prints these lines is never stopped early.
    fn line(self: &Arc<Self>, line: &str) {
        if self.timeout.is_zero() || self.got_job.load(Ordering::SeqCst) {
            return;
        }
        if line.contains("Running job:") {
            self.got_job.store(true, Ordering::SeqCst);
        } else if line.contains("Listening for Jobs") && !self.timer_started.swap(true, Ordering::SeqCst) {
            let me = self.clone();
            tokio::spawn(async move {
                tokio::select! { _ = me.stop.cancelled() => return, _ = tokio::time::sleep(me.timeout) => {} }
                if me.got_job.load(Ordering::SeqCst) {
                    return;
                }
                warn!(
                    "firecracker",
                    "{}: no job after {}s (cancelled, or taken by another runner), stopping VM",
                    me.vm_id,
                    me.timeout.as_secs()
                );
                me.idled_out.store(true, Ordering::SeqCst);
                kill_if_running(me.pid, Some(&me.exited));
            });
        }
    }
}

/// The guest's serial console, line by line, to our stdout.
async fn forward_console(stream: impl AsyncRead + Unpin, vm_id: String, name: &'static str, watch: Arc<RunnerWatch>) {
    let mut lines = BufReader::new(stream).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        println!("[vm {vm_id}/{name}] {line}");
        watch.line(&line);
    }
}

fn kill_if_running(pid: Option<u32>, exited: Option<&watch::Receiver<Option<i32>>>) {
    let running = exited.is_some_and(|rx| rx.borrow().is_none());
    if let (Some(pid), true) = (pid, running) {
        // SAFETY: plain kill(2) on a child we started and that has not been reaped.
        unsafe { libc::kill(pid as i32, libc::SIGKILL) };
    }
}

/// utime + stime ticks and resident bytes of a process.
async fn proc_sample(pid: u32) -> Option<(u64, u64)> {
    let stat = tokio::fs::read_to_string(format!("/proc/{pid}/stat")).await.ok()?;
    let ticks = parse_stat_ticks(&stat)?;
    let statm = tokio::fs::read_to_string(format!("/proc/{pid}/statm")).await.ok()?;
    let pages: u64 = statm.split_whitespace().nth(1)?.parse().ok()?;
    Some((ticks, pages * 4_096))
}

/// comm (field 2) may contain spaces and parens, so count fields after its closing paren.
pub fn parse_stat_ticks(stat: &str) -> Option<u64> {
    let rest = stat.get(stat.rfind(')')? + 2..)?;
    let f: Vec<&str> = rest.split(' ').collect();
    Some(f.get(11)?.parse::<u64>().ok()? + f.get(12)?.parse::<u64>().ok()?)
}

async fn guest_memory_used_mib(sock: &Path) -> Option<f64> {
    let body = tokio::time::timeout(Duration::from_secs(2), api(sock, Method::GET, "/balloon/statistics", None)).await.ok()?.ok()?;
    let v: Value = serde_json::from_slice(&body).ok()?;
    let total = v.get("total_memory")?.as_f64().filter(|t| *t > 0.0)?;
    let avail = v.get("available_memory")?.as_f64()?;
    Some((total - avail) / 1_048_576.0)
}

/// One request to Firecracker's API over its Unix socket.
async fn api(sock: &Path, method: Method, path: &str, body: Option<&Value>) -> Result<Bytes> {
    let stream = UnixStream::connect(sock).await.with_context(|| format!("connecting to {}", sock.display()))?;
    let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream)).await?;
    tokio::spawn(conn);
    let data = body.map(|b| b.to_string()).unwrap_or_default();
    let mut req = Request::builder().method(method).uri(path).header("host", "localhost");
    if body.is_some() {
        req = req.header("content-type", "application/json").header("content-length", data.len());
    }
    let res = sender.send_request(req.body(Full::new(Bytes::from(data)))?).await?;
    let status = res.status();
    let bytes = res.into_body().collect().await?.to_bytes();
    if status.as_u16() >= StatusCode::BAD_REQUEST.as_u16() {
        bail!("Firecracker {path} returned {} {}", status.as_u16(), String::from_utf8_lossy(&bytes).trim());
    }
    Ok(bytes)
}

async fn run(cmd: &str, args: &[&str]) -> Result<()> {
    let out = Command::new(cmd).args(args).stdin(Stdio::null()).output().await.with_context(|| format!("running {cmd}"))?;
    if !out.status.success() {
        bail!("{cmd} failed: {}", String::from_utf8_lossy(&out.stderr).trim());
    }
    Ok(())
}

fn path_str(p: &Path) -> Result<&str> {
    p.to_str().ok_or_else(|| anyhow!("path {} is not UTF-8", p.display()))
}

#[allow(dead_code)]
pub fn log_ssh_hint(job_id: &str, debug_target: Option<&str>, guest_ip: &str) {
    let mut parts = debug_target.unwrap_or("").split(',');
    let (instance, region) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
    let via = if instance.is_empty() { String::new() } else { format!("burstgrid ssh {instance} {guest_ip} --region {region}, or ") };
    info!("slot", "job {job_id} debug SSH: {via}ssh root@{guest_ip} from the worker host");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vm(f: impl FnOnce(&mut VmConfig)) -> FirecrackerVm {
        let mut c = VmConfig {
            vm_id: "bg-abc".into(),
            runner_token: "TOK".into(),
            runner_labels: "self-hosted,linux".into(),
            repo_url: Some("https://github.com/acme/app".into()),
            worker_token: "secret".into(),
            slot_index: 2,
            runner_ephemeral: true,
            ..Default::default()
        };
        f(&mut c);
        FirecrackerVm::new(c)
    }

    #[test]
    fn mmds_keeps_secrets_off_the_cmdline() {
        let v = vm(|_| {});
        let args = v.boot_args();
        assert!(args.contains("MMDS_MODE=1 GUEST_IP=172.20.0.10 GATEWAY=172.20.0.9"), "{args}");
        assert!(!args.contains("TOK"));
        assert_eq!(v.mmds_metadata("TOK", "l")["runner-token"], "TOK");
    }

    #[test]
    fn cmdline_delivery() {
        let v = vm(|c| {
            c.secret_delivery = Some(SecretDelivery::Cmdline);
            c.cache_server_url = Some("http://127.0.0.1:4321/".into());
            c.guest_env = vec![("A".into(), "x y".into())];
            c.ssh_public_key = Some("ssh-ed25519 KEY me".into());
            c.debug_target = Some("i-1,us-east-1,j".into());
        });
        let a = v.boot_args();
        assert!(a.contains("RUNNER_TOKEN=TOK RUNNER_LABELS=self-hosted,linux GUEST_IP=172.20.0.10"), "{a}");
        assert!(a.contains("RUNNER_REPO_URL=https://github.com/acme/app"));
        assert!(a.contains("GUEST_ENV=A:eCB5"));
        assert!(a.contains("ACTIONS_CACHE_URL=http://172.20.0.9:4321/ "), "{a}");
        assert!(a.contains(&format!("ACTIONS_RUNTIME_TOKEN={}", mint_cache_token("secret", Some("https://github.com/acme/app")))));
        assert!(a.contains("runner_ephemeral=1"));
        assert!(a.ends_with("DEBUG_TARGET=i-1,us-east-1,j"));
    }

    #[test]
    fn ssh_keys_trimmed_for_cmdline() {
        let key = format!("ssh-rsa {}", "A".repeat(500));
        let three = [key.as_str(), key.as_str(), key.as_str()].join("\n");
        assert_eq!(cmdline_keys(&three).matches("ssh-rsa").count(), 1);
    }

    #[test]
    fn stat_parsing() {
        let stat = "123 (fire cracker) S 1 2 3 4 5 6 7 8 9 10 250 50 0 0";
        assert_eq!(parse_stat_ticks(stat), Some(300));
    }
}
