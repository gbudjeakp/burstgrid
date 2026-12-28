//! The worker's own copy of Actions cache entries on local disk, in front of S3
//! (src/worker/local-cache.ts). Least recently used entries go first when it is full.

use crate::warn;
use futures_util::{Stream, StreamExt};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;
use tokio::io::AsyncWriteExt;

pub struct LocalCacheStore {
    pub dir: PathBuf,
    partial: PathBuf,
    max_bytes: u64,
    warming: Mutex<HashSet<String>>,
}

impl LocalCacheStore {
    pub fn new(dir: impl Into<PathBuf>, max_bytes: u64) -> Self {
        let dir = dir.into();
        Self { partial: dir.join(".partial"), dir, max_bytes, warming: Mutex::default() }
    }

    /// Creates the directories and clears unfinished files. False if the disk isn't writable.
    pub async fn init(&self) -> bool {
        let ok = async {
            tokio::fs::create_dir_all(&self.partial).await?;
            let probe = self.dir.join(".write-test");
            tokio::fs::write(&probe, b"").await?;
            tokio::fs::remove_file(&probe).await?;
            let mut rd = tokio::fs::read_dir(&self.partial).await?;
            while let Some(e) = rd.next_entry().await? {
                let _ = tokio::fs::remove_file(e.path()).await;
            }
            std::io::Result::Ok(())
        }
        .await;
        if let Err(e) = &ok {
            warn!("cache-server", "local cache disabled: {} is not writable {e}", self.dir.display());
        }
        ok.is_ok()
    }

    /// File name for an entry: the hash part of the S3 key, so it can't leave the directory.
    pub fn name(&self, key: &str) -> String {
        let base = key.rsplit('/').next().unwrap_or("");
        base.chars().filter(|c| matches!(c, '0'..='9' | 'a'..='f')).take(64).collect()
    }

    pub fn file_path(&self, name: &str) -> PathBuf {
        self.dir.join(name)
    }

    pub fn partial_path(&self, id: &str) -> PathBuf {
        self.partial.join(id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect::<String>())
    }

    /// The entry's size if this host has it, marking it recently used.
    pub async fn size(&self, key: &str) -> Option<u64> {
        let name = self.name(key);
        if name.is_empty() {
            return None;
        }
        let file = self.file_path(&name);
        let len = tokio::fs::metadata(&file).await.ok()?.len();
        let f = std::fs::File::options().write(true).open(&file).ok()?;
        let _ = f.set_modified(SystemTime::now());
        Some(len)
    }

    /// Moves a finished file into the store, then makes room.
    pub async fn adopt(&self, key: &str, file: &Path) -> std::io::Result<()> {
        let len = tokio::fs::metadata(file).await?.len();
        if len > self.max_bytes / 2 {
            return tokio::fs::remove_file(file).await;
        }
        tokio::fs::rename(file, self.file_path(&self.name(key))).await?;
        self.evict().await
    }

    /// Whether a background copy should start; the caller then calls `fill`.
    pub fn begin_warm(&self, key: &str, size: Option<u64>) -> bool {
        let name = self.name(key);
        if name.is_empty() || size.is_some_and(|s| s > self.max_bytes / 2) {
            return false;
        }
        self.warming.lock().unwrap().insert(name)
    }

    /// Copies an entry from S3 so the next job on this host reads it locally.
    pub async fn fill<S, E>(&self, key: &str, mut body: S)
    where
        S: Stream<Item = Result<bytes::Bytes, E>> + Unpin,
        E: std::fmt::Display,
    {
        let name = self.name(key);
        let tmp = self.partial_path(&format!("warm-{name}"));
        let result: Result<(), String> = async {
            let mut f = tokio::fs::File::create(&tmp).await.map_err(|e| e.to_string())?;
            while let Some(chunk) = body.next().await {
                f.write_all(&chunk.map_err(|e| e.to_string())?).await.map_err(|e| e.to_string())?;
            }
            f.flush().await.map_err(|e| e.to_string())?;
            drop(f);
            self.adopt(key, &tmp).await.map_err(|e| e.to_string())
        }
        .await;
        if let Err(e) = result {
            let _ = tokio::fs::remove_file(&tmp).await;
            warn!("cache-server", "could not copy cache entry {name} to local disk {e}");
        }
        self.warming.lock().unwrap().remove(&name);
    }

    /// Deletes least recently used entries until the store is within its limit.
    pub async fn evict(&self) -> std::io::Result<()> {
        let mut entries = vec![];
        let mut rd = tokio::fs::read_dir(&self.dir).await?;
        while let Some(e) = rd.next_entry().await? {
            let Ok(md) = e.metadata().await else { continue };
            if md.is_file() {
                entries.push((md.modified().unwrap_or(SystemTime::UNIX_EPOCH), md.len(), e.path()));
            }
        }
        entries.sort();
        let mut total: u64 = entries.iter().map(|e| e.1).sum();
        for (_, len, path) in entries {
            if total <= self.max_bytes {
                break;
            }
            let _ = tokio::fs::remove_file(&path).await;
            total -= len;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[tokio::test]
    async fn lru_eviction() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalCacheStore::new(dir.path(), 10);
        assert!(store.init().await);
        for (name, data, age) in [("aa", "1234", 3000), ("bb", "1234", 2000), ("cc", "12", 1000)] {
            let tmp = store.partial_path(name);
            tokio::fs::write(&tmp, data).await.unwrap();
            store.adopt(&format!("p/{name}"), &tmp).await.unwrap();
            let f = std::fs::File::options().write(true).open(store.file_path(name)).unwrap();
            f.set_modified(SystemTime::now() - Duration::from_secs(age)).unwrap();
        }
        assert_eq!(store.size("p/aa").await, Some(4)); // now the most recently used
        let tmp = store.partial_path("dd");
        tokio::fs::write(&tmp, "1234").await.unwrap();
        store.adopt("p/dd", &tmp).await.unwrap();
        assert!(!store.file_path("bb").exists());
        assert!(store.file_path("aa").exists());
    }

    #[test]
    fn names_stay_inside() {
        let store = LocalCacheStore::new("/x", 1);
        assert_eq!(store.name("actions-cache/../../etc/abc123"), "abc123");
        assert_eq!(store.partial_path("up-1/../x").file_name().unwrap(), "up-1x");
    }
}
