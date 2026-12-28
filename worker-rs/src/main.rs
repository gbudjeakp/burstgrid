//! burstgrid-worker: a drop-in replacement for the TypeScript worker agent (bin/worker-agent.ts).
//! One static binary, so a worker host needs no Node.js.

mod agent;
mod cache_server;
mod config;
mod credentials;
mod debug;
mod detect;
mod firecracker;
mod http;
mod local_cache;
mod log;
mod slot;
mod snapshot_pool;
mod tokens;
mod types;
mod usage;

use crate::config::Mode;
use anyhow::{Context, Result};
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use tokio_util::sync::CancellationToken;

#[tokio::main]
async fn main() {
    if std::env::args().any(|a| a == "--version" || a == "-V") {
        println!("burstgrid-worker {}", env!("CARGO_PKG_VERSION"));
        return;
    }
    if let Err(e) = run().await {
        eprintln!("[worker-agent] fatal error: {e:#}");
        std::process::exit(1);
    }
}

async fn run() -> Result<()> {
    let env = config::environment();
    let cfg = config::load(&env)?;

    if cfg.worker_token.is_empty() && !cfg.insecure_dev {
        eprintln!("[worker-agent] BURSTGRID_WORKER_TOKEN is not set. Export the scheduler token, or set BURSTGRID_INSECURE_DEV=true for local development.");
        std::process::exit(1);
    }
    if !cfg.worker_token.is_empty() && !config::is_private_http(&cfg.scheduler_url) {
        warn!("worker-agent", "BURSTGRID_SCHEDULER_URL is plain http:// to a public address: the worker token travels unencrypted. Put the scheduler behind HTTPS (scheduler_certificate_arn).");
    }
    if cfg.mode == Mode::Firecracker {
        if let Some(problem) = detect::kvm_problem("/dev/kvm") {
            eprintln!("[worker] cannot start microVMs: {problem}");
            std::process::exit(1);
        }
    }

    let http = reqwest::Client::builder().user_agent(concat!("burstgrid-worker/", env!("CARGO_PKG_VERSION"))).build()?;
    let capabilities = cfg.capabilities.clone().unwrap_or_else(detect::capabilities);
    let worker_id = match &cfg.worker_id {
        Some(id) => id.clone(),
        None => detect::imds_get(&http, "instance-id").await.unwrap_or_else(detect::hostname),
    };
    info!(
        "worker-agent",
        "id={worker_id} slots={} vcpus={} mem={}MiB caps={}",
        cfg.slots,
        cfg.total_vcpus,
        cfg.total_memory_mib,
        capabilities.join(",")
    );

    let stop = CancellationToken::new();
    {
        let stop = stop.clone();
        tokio::spawn(async move {
            let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).expect("SIGTERM handler");
            tokio::select! { _ = tokio::signal::ctrl_c() => {}, _ = term.recv() => {} }
            stop.cancel();
        });
    }

    let firecracker = cfg.mode == Mode::Firecracker;
    let cache_server_url = match &cfg.s3_cache {
        Some(c) if !c.bucket_name.is_empty() => {
            let max_gib = c.local_max_gib.unwrap_or(50.0);
            let local_on = max_gib != 0.0 && (c.local_dir.is_some() || firecracker);
            let local = local_on.then(|| {
                local_cache::LocalCacheStore::new(
                    c.local_dir.clone().unwrap_or_else(|| "/var/lib/burstgrid/actions-cache".into()),
                    (max_gib * 1_073_741_824.0) as u64,
                )
            });
            let store = Arc::new(cache_server::S3Store::new(c.bucket_name.clone(), c.region.clone()).await);
            let server = cache_server::CacheServer::new(store, c.key_prefix.clone(), cfg.worker_token.clone(), local).await;
            // Guests reach the host over their tap links, so bind every interface in firecracker mode.
            let port =
                server.start(if firecracker { "0.0.0.0" } else { "127.0.0.1" }, stop.clone()).await.context("starting the cache server")?;
            Some(format!("http://127.0.0.1:{port}/"))
        }
        _ => None,
    };

    let guest_aws = match (&cfg.guest_aws, firecracker) {
        (Some(g), true) => {
            let assume = credentials::sts_assume(g.region.clone(), g.role_arn.clone(), g.duration_seconds.unwrap_or(3600));
            let server = credentials::CredentialsServer::new(cfg.worker_token.clone(), assume);
            server.start(credentials::CREDENTIALS_HOST, 80, stop.clone()).await.context("starting the credentials server")?;
            Some((format!("http://{}{}", credentials::CREDENTIALS_HOST, credentials::CREDENTIALS_PATH), g.region.clone()))
        }
        _ => None,
    };

    let snapshot_pool = match (&cfg.snapshot_pool, firecracker) {
        (Some(p), true) => {
            let base = firecracker::VmConfig {
                vm_id: "warmup".into(),
                kernel_path: cfg.kernel.clone(),
                rootfs_path: cfg.vm_image.clone(),
                memory_mib: 2_048,
                vcpus: 2,
                registry_mirror: cfg.registry_mirror.clone(),
                dns_servers: cfg.dns_servers.clone(),
                guest_env: cfg.guest_env.clone(),
                secret_delivery: Some(cfg.secret_delivery),
                cache_server_url: cache_server_url.clone(),
                worker_token: cfg.worker_token.clone(),
                ..Default::default()
            };
            let pool = snapshot_pool::SnapshotPool::new(p.size, p.snapshot_dir.clone(), base);
            pool.warm_up().await.context("warming the snapshot pool")?;
            Some(pool)
        }
        _ => None,
    };

    let health_addr: SocketAddr = format!("{}:{}", cfg.health_host, cfg.health_port).parse().context("BURSTGRID_HEALTH_HOST/PORT")?;
    let agent = agent::Agent::new(cfg, worker_id, capabilities, agent::Services { cache_server_url, guest_aws, snapshot_pool }, http);
    {
        let (agent, stop2) = (agent.clone(), stop.clone());
        http::health_server(health_addr, stop.clone(), Arc::new(move || agent.is_ready() && !stop2.is_cancelled()))
            .await
            .context("starting the health server")?;
    }

    // Registration retries: the scheduler may still be starting.
    let mut delay = Duration::from_secs(1);
    loop {
        match agent.run(stop.clone()).await {
            Ok(()) => return Ok(()),
            Err(e) if stop.is_cancelled() => return Err(e),
            Err(e) => {
                warn!("agent", "could not register, retrying in {}s {e:#}", delay.as_secs());
                tokio::select! { _ = stop.cancelled() => return Ok(()), _ = tokio::time::sleep(delay) => {} }
                delay = (delay * 2).min(Duration::from_secs(30));
            }
        }
    }
}
