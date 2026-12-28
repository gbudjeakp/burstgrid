//! Pre-booted VMs snapshotted while their init waits for a token over MMDS
//! (src/worker/snapshot-pool.ts). A restore takes milliseconds instead of a cold boot.

use crate::firecracker::{FirecrackerVm, SnapshotPaths, VmConfig};
use crate::{info, warn};
use anyhow::Result;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

pub struct SnapshotPool {
    size: usize,
    dir: PathBuf,
    base: VmConfig,
    ready: Mutex<Vec<SnapshotPaths>>,
    seq: AtomicU64,
    warming: AtomicBool,
}

impl SnapshotPool {
    pub fn new(size: Option<usize>, dir: Option<String>, base: VmConfig) -> Arc<Self> {
        Arc::new(Self {
            size: size.unwrap_or(2),
            dir: PathBuf::from(dir.unwrap_or_else(|| "/opt/burstgrid/snapshots".into())),
            base,
            ready: Mutex::new(vec![]),
            seq: AtomicU64::new(0),
            warming: AtomicBool::new(false),
        })
    }

    pub async fn warm_up(&self) -> Result<()> {
        let made = futures_util::future::try_join_all((0..self.size).map(|i| self.create(format!("warmup-{i}")))).await?;
        let n = made.len();
        self.ready.lock().unwrap().extend(made);
        info!("snapshot-pool", "{n} snapshot(s) ready");
        Ok(())
    }

    /// The next snapshot; makes one on the spot if the pool is empty.
    pub async fn acquire(self: &Arc<Self>) -> Result<SnapshotPaths> {
        let next = {
            let mut ready = self.ready.lock().unwrap();
            (!ready.is_empty()).then(|| ready.remove(0))
        };
        if let Some(p) = next {
            let me = self.clone();
            tokio::spawn(async move { me.replenish().await });
            return Ok(p);
        }
        warn!("snapshot-pool", "pool empty — cold-booting a new snapshot (consider raising poolSize)");
        self.create(format!("ondemand-{}", self.seq.fetch_add(1, Ordering::SeqCst))).await
    }

    async fn replenish(&self) {
        if self.warming.swap(true, Ordering::SeqCst) {
            return;
        }
        while self.ready.lock().unwrap().len() < self.size {
            match self.create(format!("replenish-{}", self.seq.fetch_add(1, Ordering::SeqCst))).await {
                Ok(p) => self.ready.lock().unwrap().push(p),
                Err(e) => {
                    warn!("snapshot-pool", "could not make a snapshot: {e:#}");
                    break;
                }
            }
        }
        self.warming.store(false, Ordering::SeqCst);
    }

    async fn create(&self, id: String) -> Result<SnapshotPaths> {
        let mut cfg = self.base.clone();
        cfg.vm_id = format!("bg-snap-{id}");
        cfg.runner_token.clear();
        cfg.runner_labels.clear();
        cfg.mmds_mode = true;
        let mut vm = FirecrackerVm::new(cfg);
        let paths = SnapshotPaths { snapshot_path: self.dir.join(format!("{id}.snap")), mem_file_path: self.dir.join(format!("{id}.mem")) };
        let result = async {
            vm.boot().await?;
            vm.create_snapshot(&paths).await
        }
        .await;
        vm.shutdown().await;
        result.map(|_| paths)
    }
}
