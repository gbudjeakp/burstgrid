//! The worker's conversation with the scheduler (src/worker/agent.ts): register, a heartbeat every
//! 10s, jobs over a server-sent-event stream, and a status report for each job.

use crate::config::{Mode, SecretDelivery, Settings};
use crate::debug::{debug_keys, debug_target};
use crate::firecracker::VmConfig;
use crate::slot::{Slot, SlotConfig};
use crate::snapshot_pool::SnapshotPool;
use crate::types::{JobAssignment, JobStatus, JobUpdate, JobUsage, WorkerHeartbeat, WorkerRegistration};
use crate::{info, warn};
use anyhow::{bail, Result};
use futures_util::StreamExt;
use serde::Serialize;
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

const STATUS_ATTEMPTS: u32 = 4;
const STATUS_RETRY: Duration = Duration::from_millis(500);
const HEARTBEAT_EVERY: Duration = Duration::from_secs(10);

/// What the agent hands every VM, besides the job's own details.
pub struct Services {
    pub cache_server_url: Option<String>,
    pub guest_aws: Option<(String, Option<String>)>,
    pub snapshot_pool: Option<Arc<SnapshotPool>>,
}

pub struct Agent {
    cfg: Settings,
    worker_id: String,
    capabilities: Vec<String>,
    services: Services,
    http: reqwest::Client,
    github_base: String,
    ec2_instance_id: Mutex<Option<String>>,
    used_slots: AtomicU32,
    used_vcpus: AtomicI64,
    used_memory: AtomicI64,
    free_slots: Mutex<Vec<u32>>,
    running: Mutex<HashSet<String>>,
    registered: AtomicBool,
    stream_connected: AtomicBool,
    images: Arc<Vec<crate::config::RootfsImage>>,
}

impl Agent {
    pub fn new(cfg: Settings, worker_id: String, capabilities: Vec<String>, services: Services, http: reqwest::Client) -> Arc<Self> {
        Arc::new(Self {
            free_slots: Mutex::new((0..cfg.slots).collect()),
            images: Arc::new(cfg.images.clone()),
            worker_id,
            capabilities,
            services,
            http,
            github_base: "https://github.com".into(),
            ec2_instance_id: Mutex::new(None),
            used_slots: AtomicU32::new(0),
            used_vcpus: AtomicI64::new(0),
            used_memory: AtomicI64::new(0),
            running: Mutex::default(),
            registered: AtomicBool::new(false),
            stream_connected: AtomicBool::new(false),
            cfg,
        })
    }

    pub fn is_ready(&self) -> bool {
        self.registered.load(Ordering::SeqCst) && self.stream_connected.load(Ordering::SeqCst)
    }

    pub async fn run(self: &Arc<Self>, stop: CancellationToken) -> Result<()> {
        self.register().await?;
        let me = self.clone();
        let hb_stop = stop.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval_at(tokio::time::Instant::now() + HEARTBEAT_EVERY, HEARTBEAT_EVERY);
            loop {
                tokio::select! { _ = hb_stop.cancelled() => return, _ = tick.tick() => me.heartbeat().await }
            }
        });
        self.stream_loop(stop).await;
        Ok(())
    }

    async fn register(&self) -> Result<()> {
        if self.ec2_instance_id.lock().unwrap().is_none() {
            let id = crate::detect::imds_get(&self.http, "instance-id").await;
            *self.ec2_instance_id.lock().unwrap() = id;
        }
        let c = &self.cfg;
        let reg = WorkerRegistration {
            worker_id: self.worker_id.clone(),
            instance_id: self.worker_id.clone(),
            ec2_instance_id: self.ec2_instance_id.lock().unwrap().clone(),
            fleet: c.fleet.clone(),
            region: c.region.clone(),
            availability_zone: c.availability_zone.clone(),
            total_slots: c.slots,
            total_vcpus: c.total_vcpus,
            total_memory_mi_b: c.total_memory_mib,
            capabilities: self.capabilities.clone(),
            // JIT config is too large for the kernel command line, and a patched runner can only be told not to auto-update by config.sh.
            jit_runners: c.mode != Mode::Process && c.secret_delivery != SecretDelivery::Cmdline && c.cache_results_url.is_none(),
        };
        self.post("/v1/workers/register", &reg).await?;
        self.registered.store(true, Ordering::SeqCst);
        info!("agent", "registered {} ({} slots, {} vCPU, {} MiB)", self.worker_id, c.slots, c.total_vcpus, c.total_memory_mib);
        Ok(())
    }

    async fn heartbeat(&self) {
        let used = self.used_slots.load(Ordering::SeqCst);
        let hb = WorkerHeartbeat {
            worker_id: self.worker_id.clone(),
            free_slots: self.cfg.slots.saturating_sub(used),
            used_slots: used,
            free_vcpus: self.cfg.total_vcpus as i64 - self.used_vcpus.load(Ordering::SeqCst),
            free_memory_mi_b: self.cfg.total_memory_mib as i64 - self.used_memory.load(Ordering::SeqCst),
            job_ids: self.running.lock().unwrap().iter().cloned().collect(),
        };
        if let Err(e) = self.post(&format!("/v1/workers/{}/heartbeat", self.worker_id), &hb).await {
            warn!("agent", "heartbeat failed {e:#}");
        }
    }

    /// Reconnects with exponential backoff, re-registering in case the scheduler lost our state.
    async fn stream_loop(self: &Arc<Self>, stop: CancellationToken) {
        let mut delay = Duration::from_secs(1);
        while !stop.is_cancelled() {
            let result = tokio::select! { _ = stop.cancelled() => return, r = self.connect_stream() => r };
            match result {
                Ok(()) => {
                    delay = Duration::from_secs(1);
                    // The scheduler closed it, usually to move us to another replica.
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
                Err(e) => {
                    warn!("agent", "stream error, reconnecting in {}ms {e:#}", delay.as_millis());
                    tokio::select! { _ = stop.cancelled() => return, _ = tokio::time::sleep(delay) => {} }
                    delay = (delay * 2).min(Duration::from_secs(30));
                    if let Err(e) = self.register().await {
                        warn!("agent", "re-register failed {e:#}");
                    }
                }
            }
        }
    }

    async fn connect_stream(self: &Arc<Self>) -> Result<()> {
        let url = format!("{}/v1/workers/{}/stream", self.cfg.scheduler_url, self.worker_id);
        let res = self.auth(self.http.get(url).header("accept", "text/event-stream")).send().await?;
        if !res.status().is_success() {
            bail!("stream connect failed: {}", res.status().as_u16());
        }
        self.stream_connected.store(true, Ordering::SeqCst);
        let result = async {
            let mut body = res.bytes_stream();
            let mut buf: Vec<u8> = vec![];
            while let Some(chunk) = body.next().await {
                buf.extend_from_slice(&chunk?);
                while let Some(nl) = buf.iter().position(|b| *b == b'\n') {
                    let line: Vec<u8> = buf.drain(..=nl).collect();
                    let line = String::from_utf8_lossy(&line);
                    if let Some(data) = line.trim_end_matches(['\r', '\n']).strip_prefix("data: ") {
                        self.on_event(data);
                    }
                }
            }
            anyhow::Ok(())
        }
        .await;
        self.stream_connected.store(false, Ordering::SeqCst);
        result
    }

    fn on_event(self: &Arc<Self>, data: &str) {
        let job: JobAssignment = match serde_json::from_str(data) {
            Ok(j) => j,
            Err(_) => {
                warn!("agent", "unparseable SSE event data: {data}");
                return;
            }
        };
        let mut used = self.used_slots.load(Ordering::SeqCst);
        let took = loop {
            if used >= self.cfg.slots {
                break false;
            }
            match self.used_slots.compare_exchange(used, used + 1, Ordering::SeqCst, Ordering::SeqCst) {
                Ok(_) => break true,
                Err(now) => used = now,
            }
        };
        if !took {
            warn!("agent", "received job at capacity — slot accounting drift detected");
            return;
        }
        let me = self.clone();
        tokio::spawn(async move { me.run_job(job).await });
    }

    async fn run_job(self: Arc<Self>, job: JobAssignment) {
        self.running.lock().unwrap().insert(job.job_id.clone());
        self.used_vcpus.fetch_add(job.vcpus as i64, Ordering::SeqCst);
        self.used_memory.fetch_add(job.memory_mi_b as i64, Ordering::SeqCst);
        let slot_index = self.free_slots.lock().unwrap().pop().unwrap_or(0);
        let c = &self.cfg;

        let keys = debug_keys(&self.http, &self.github_base, job.debug_user.as_deref(), c.ssh_public_key.as_deref(), c.ssh_all_jobs).await;
        let instance = self.ec2_instance_id.lock().unwrap().clone();
        let repo_url = format!("https://github.com/{}/{}", job.owner, job.repo);
        let vm = VmConfig {
            kernel_path: c.kernel.clone(),
            registry_mirror: job.registry_mirror.clone().or_else(|| c.registry_mirror.clone()),
            guest_aws: self.services.guest_aws.clone(),
            cache_results_url: c.cache_results_url.clone(),
            dns_servers: c.dns_servers.clone(),
            guest_env: c.guest_env.clone(),
            cache_server_url: self.services.cache_server_url.clone(),
            worker_token: c.worker_token.clone(),
            repo_url: Some(repo_url),
            runner_url: job.runner_url.clone(),
            secret_delivery: Some(c.secret_delivery),
            runner_ephemeral: true,
            slot_index,
            use_jailer: c.use_jailer,
            debug_target: keys.as_ref().map(|_| debug_target(instance.as_deref(), &c.region, &job.job_id)),
            ssh_public_key: keys,
            runner_idle_timeout: Duration::from_secs(c.runner_idle_timeout_sec),
            ..Default::default()
        };
        let mut slot = Slot::new(SlotConfig {
            mode: c.mode,
            job_id: job.job_id.clone(),
            vcpus: job.vcpus,
            memory_mib: job.memory_mi_b,
            vm_image: c.vm_image.clone(),
            images: self.images.clone(),
            image_dir: c.image_dir.clone(),
            runner_path: c.runner_path.clone(),
            env: job.env.clone().unwrap_or_default(),
            guest_env: c.guest_env.clone(),
            vm,
            snapshot_pool: self.services.snapshot_pool.clone(),
        });

        let mut outcome = JobStatus::Completed;
        let mut error = None;
        let mut running_report = None;
        match slot.start(&job.runner_token, &job.labels, job.jit_config.clone()).await {
            Ok(()) => {
                let me = self.clone();
                let id = job.job_id.clone();
                running_report = Some(tokio::spawn(async move { me.report(&id, JobStatus::Running, None, None).await }));
                if let Err(e) = slot.wait().await {
                    outcome = JobStatus::Failed;
                    error = Some(format!("{e:#}"));
                }
            }
            Err(e) => {
                outcome = JobStatus::Failed;
                error = Some(format!("{e:#}"));
            }
        }
        let usage = slot.usage();
        slot.destroy().await;
        self.free_slots.lock().unwrap().push(slot_index);
        self.running.lock().unwrap().remove(&job.job_id);
        self.used_slots.fetch_sub(1, Ordering::SeqCst);
        self.used_vcpus.fetch_sub(job.vcpus as i64, Ordering::SeqCst);
        self.used_memory.fetch_sub(job.memory_mi_b as i64, Ordering::SeqCst);
        // Last, because the scheduler reuses the capacity as soon as it hears the job is over; and in order.
        if let Some(r) = running_report {
            let _ = r.await;
        }
        self.report(&job.job_id, outcome, error, usage).await;
    }

    /// A lost report leaves the job looking alive, so ride out a scheduler restart or failover.
    async fn report(&self, job_id: &str, status: JobStatus, error: Option<String>, usage: Option<JobUsage>) {
        let body = JobUpdate { job_id, worker_id: &self.worker_id, status, error, usage };
        for attempt in 1..=STATUS_ATTEMPTS {
            match self.post(&format!("/v1/jobs/{job_id}/status"), &body).await {
                Ok(()) => return,
                Err(e) if attempt == STATUS_ATTEMPTS => warn!("agent", "status report failed {e:#}"),
                Err(_) => tokio::time::sleep(STATUS_RETRY * 2u32.pow(attempt - 1)).await,
            }
        }
    }

    async fn post(&self, path: &str, body: &impl Serialize) -> Result<()> {
        let res = self
            .auth(self.http.post(format!("{}{path}", self.cfg.scheduler_url)))
            .json(body)
            .timeout(Duration::from_secs(10))
            .send()
            .await?;
        if !res.status().is_success() {
            bail!("HTTP {} from {path}", res.status().as_u16());
        }
        Ok(())
    }

    fn auth(&self, req: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        if self.cfg.worker_token.is_empty() {
            req
        } else {
            req.bearer_auth(&self.cfg.worker_token)
        }
    }
}
