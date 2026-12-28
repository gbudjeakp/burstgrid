//! GitHub Actions cache protocol (v1, `/_apis/artifactcache`) backed by S3, with recent entries
//! also kept on the worker's disk (src/worker/cache-server.ts).

use crate::http::{empty, json, serve, Body};
use crate::local_cache::LocalCacheStore;
use crate::tokens::verify_scoped;
use crate::{info, warn};
use anyhow::{Context, Result};
use bytes::Bytes;
use futures_util::{stream::BoxStream, StreamExt, TryStreamExt};
use hmac::{Hmac, Mac};
use http_body_util::{BodyExt, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::{Method, Request, Response, StatusCode};
use regex::Regex;
use serde_json::json as j;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::future::Future;
use std::os::unix::fs::FileExt;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use subtle::ConstantTimeEq;
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

const BLOB_PATH: &str = "/_apis/burstgrid/blob/";
const URL_TTL: u64 = 3_600;

type BoxFut<'a, T> = Pin<Box<dyn Future<Output = Result<T>> + Send + 'a>>;
pub type ByteStream = BoxStream<'static, Result<Bytes, String>>;

/// The S3 calls the cache needs; a fake stands in for tests.
pub trait ObjectStore: Send + Sync {
    /// Size of the object, or None if it doesn't exist.
    fn head<'a>(&'a self, key: &'a str) -> BoxFut<'a, Option<u64>>;
    fn get<'a>(&'a self, key: &'a str) -> BoxFut<'a, ByteStream>;
    fn presign_get<'a>(&'a self, key: &'a str) -> BoxFut<'a, String>;
    fn put_file<'a>(&'a self, key: &'a str, file: &'a std::path::Path, size: u64) -> BoxFut<'a, ()>;
}

pub struct S3Store {
    client: aws_sdk_s3::Client,
    bucket: String,
}

impl S3Store {
    pub async fn new(bucket: String, region: Option<String>) -> Self {
        let mut loader = aws_config::defaults(aws_config::BehaviorVersion::latest());
        if let Some(r) = region {
            loader = loader.region(aws_config::Region::new(r));
        }
        // Path-style works against every S3-compatible endpoint.
        let conf = aws_sdk_s3::config::Builder::from(&loader.load().await).force_path_style(true).build();
        Self { client: aws_sdk_s3::Client::from_conf(conf), bucket }
    }
}

impl ObjectStore for S3Store {
    fn head<'a>(&'a self, key: &'a str) -> BoxFut<'a, Option<u64>> {
        Box::pin(async move {
            match self.client.head_object().bucket(&self.bucket).key(key).send().await {
                Ok(o) => Ok(Some(o.content_length.unwrap_or(0).max(0) as u64)),
                Err(e) if e.as_service_error().is_some_and(|s| s.is_not_found()) => Ok(None),
                Err(e) => Err(anyhow::Error::new(e).context("S3 HeadObject")),
            }
        })
    }

    fn get<'a>(&'a self, key: &'a str) -> BoxFut<'a, ByteStream> {
        Box::pin(async move {
            let o = self.client.get_object().bucket(&self.bucket).key(key).send().await.context("S3 GetObject")?;
            let stream = futures_util::stream::unfold(o.body, |mut body| async move {
                match body.try_next().await {
                    Ok(Some(b)) => Some((Ok(b), body)),
                    Ok(None) => None,
                    Err(e) => Some((Err(e.to_string()), body)),
                }
            });
            Ok(stream.boxed())
        })
    }

    fn presign_get<'a>(&'a self, key: &'a str) -> BoxFut<'a, String> {
        Box::pin(async move {
            let cfg = aws_sdk_s3::presigning::PresigningConfig::expires_in(Duration::from_secs(URL_TTL))?;
            let req = self.client.get_object().bucket(&self.bucket).key(key).presigned(cfg).await?;
            Ok(req.uri().to_string())
        })
    }

    fn put_file<'a>(&'a self, key: &'a str, file: &'a std::path::Path, size: u64) -> BoxFut<'a, ()> {
        Box::pin(async move {
            let body = aws_sdk_s3::primitives::ByteStream::from_path(file).await?;
            self.client
                .put_object()
                .bucket(&self.bucket)
                .key(key)
                .body(body)
                .content_length(size as i64)
                .send()
                .await
                .context("S3 PutObject")?;
            Ok(())
        })
    }
}

struct Pending {
    scope: String,
    key: String,
    path: PathBuf,
    file: Arc<std::fs::File>,
    /// Bytes written so far by chunks without a Content-Range.
    end: u64,
}

pub struct CacheServer {
    store: Arc<dyn ObjectStore>,
    prefix: String,
    worker_token: String,
    local: Option<Arc<LocalCacheStore>>,
    pending: Mutex<HashMap<u64, Pending>>,
    next_id: AtomicU64,
}

static HOST_OK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9.:\[\]-]{1,255}$").unwrap());
static RANGE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^bytes (\d+)-\d+/(\*|\d+)$").unwrap());
static FINALIZE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"/_apis/artifactcache/caches/\d+$").unwrap());

impl CacheServer {
    pub async fn new(
        store: Arc<dyn ObjectStore>,
        key_prefix: Option<String>,
        worker_token: String,
        local: Option<LocalCacheStore>,
    ) -> Arc<Self> {
        let local = match local {
            Some(l) if l.init().await => Some(Arc::new(l)),
            _ => None,
        };
        Arc::new(Self {
            store,
            prefix: key_prefix.map(|p| p.trim_end_matches('/').to_string()).unwrap_or_else(|| "actions-cache".into()),
            worker_token,
            local,
            pending: Mutex::default(),
            next_id: AtomicU64::new(1),
        })
    }

    /// Listens on an ephemeral port; returns it.
    pub async fn start(self: &Arc<Self>, host: &str, stop: CancellationToken) -> Result<u16> {
        let listener = TcpListener::bind((host, 0)).await?;
        let port = listener.local_addr()?.port();
        let me = self.clone();
        serve(listener, stop, move |req, _| {
            let me = me.clone();
            async move {
                me.handle(req).await.unwrap_or_else(|e| {
                    warn!("cache-server", "unhandled error: {e:#}");
                    json(StatusCode::INTERNAL_SERVER_ERROR, &j!({ "message": e.to_string() }))
                })
            }
        });
        let local = self.local.as_ref().map(|l| format!(", local copy: {}", l.dir.display())).unwrap_or_default();
        info!("cache-server", "listening on port {port}{local}");
        Ok(port)
    }

    fn s3_key(&self, scope: &str, key: &str, version: &str) -> String {
        format!("{}/{}", self.prefix, hex::encode(Sha256::digest(format!("{scope}\0{key}\0{version}"))))
    }

    fn blob_sig(&self, name: &str, exp: u64) -> String {
        let mut mac = Hmac::<Sha256>::new_from_slice(self.worker_token.as_bytes()).unwrap();
        mac.update(format!("blob\n{name}\n{exp}").as_bytes());
        hex::encode(mac.finalize().into_bytes())[..40].to_string()
    }

    /// The guest downloads a local entry from this server, at the address it used to reach it.
    fn blob_url(&self, host: &str, name: &str) -> Option<String> {
        if !HOST_OK.is_match(host) {
            return None;
        }
        let exp = now_secs() + URL_TTL;
        Some(format!("http://{host}{BLOB_PATH}{name}?exp={exp}&sig={}", self.blob_sig(name, exp)))
    }

    async fn serve_blob(&self, path: &str, query: &HashMap<String, String>) -> Response<Body> {
        let name = &path[BLOB_PATH.len()..];
        let exp: u64 = query.get("exp").and_then(|e| e.parse().ok()).unwrap_or(0);
        let sig = query.get("sig").map(String::as_str).unwrap_or("");
        let want = self.blob_sig(name, exp);
        let name_ok = !name.is_empty() && name.len() <= 64 && name.bytes().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase());
        let valid = self.local.is_some()
            && name_ok
            && exp > now_secs()
            && sig.len() == want.len()
            && bool::from(sig.as_bytes().ct_eq(want.as_bytes()));
        if !valid {
            return empty(StatusCode::FORBIDDEN);
        }
        let file = self.local.as_ref().unwrap().file_path(name);
        let Ok(f) = tokio::fs::File::open(&file).await else { return empty(StatusCode::NOT_FOUND) };
        let len = f.metadata().await.map(|m| m.len()).unwrap_or(0);
        let stream = tokio_util::io::ReaderStream::new(f).map_ok(Frame::data);
        let mut res = Response::new(BodyExt::boxed(StreamBody::new(stream)));
        res.headers_mut().insert("content-type", "application/octet-stream".parse().unwrap());
        res.headers_mut().insert("content-length", len.into());
        res
    }

    async fn handle(self: &Arc<Self>, req: Request<Incoming>) -> Result<Response<Body>> {
        let path = req.uri().path().to_string();
        let query: HashMap<String, String> = url::form_urlencoded::parse(req.uri().query().unwrap_or("").as_bytes()).into_owned().collect();
        let method = req.method().clone();
        if method == Method::GET && path.starts_with(BLOB_PATH) {
            return Ok(self.serve_blob(&path, &query).await);
        }

        let header = |n: &str| req.headers().get(n).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
        let auth = if req.headers().contains_key("authorization") { header("authorization") } else { header("x-tfs-fedauthtoken") };
        let token = auth.strip_prefix("Bearer ").or_else(|| auth.strip_prefix("bearer ")).unwrap_or(&auth).trim().to_string();
        let Some(scope) = verify_scoped(&self.worker_token, "cache", &token) else {
            return Ok(json(StatusCode::UNAUTHORIZED, &j!({ "message": "Unauthorized" })));
        };
        let host = header("host");
        let range = header("content-range");

        // GET /_apis/artifactcache/cache?keys=a,b&version=v
        if method == Method::GET && path.starts_with("/_apis/artifactcache/cache") {
            let version = query.get("version").cloned().unwrap_or_default();
            let keys: Vec<String> = query
                .get("keys")
                .map(|k| k.split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect())
                .unwrap_or_default();
            for key in keys {
                let s3key = self.s3_key(&scope, &key, &version);
                if let Some(local) = &self.local {
                    if local.size(&s3key).await.is_some() {
                        if let Some(url) = self.blob_url(&host, &local.name(&s3key)) {
                            return Ok(json(StatusCode::OK, &j!({ "cacheKey": key, "scope": "refs/heads/main", "archiveLocation": url })));
                        }
                    }
                }
                let size = match self.store.head(&s3key).await {
                    Ok(Some(s)) => s,
                    Ok(None) => continue,
                    Err(e) => {
                        warn!("cache-server", "{e:#}");
                        continue;
                    }
                };
                if let Some(local) = &self.local {
                    if local.begin_warm(&s3key, Some(size)) {
                        let (store, local, k) = (self.store.clone(), local.clone(), s3key.clone());
                        tokio::spawn(async move {
                            match store.get(&k).await {
                                Ok(body) => local.fill(&k, body).await,
                                Err(e) => {
                                    local.fill(&k, futures_util::stream::once(async move { Err::<Bytes, _>(e.to_string()) }).boxed()).await;
                                }
                            }
                        });
                    }
                }
                let url = self.store.presign_get(&s3key).await?;
                return Ok(json(StatusCode::OK, &j!({ "cacheKey": key, "scope": "refs/heads/main", "archiveLocation": url })));
            }
            return Ok(empty(StatusCode::NO_CONTENT));
        }

        // POST /_apis/artifactcache/caches: reserve
        if method == Method::POST && path == "/_apis/artifactcache/caches" {
            let body = req.into_body().collect().await?.to_bytes();
            let v: serde_json::Value = serde_json::from_slice(&body).context("reserve body")?;
            let (key, version) = (v["key"].as_str().unwrap_or(""), v["version"].as_str().unwrap_or(""));
            let id = self.next_id.fetch_add(1, Ordering::SeqCst);
            let file_path = match &self.local {
                Some(l) => l.partial_path(&format!("up-{id}")),
                None => std::env::temp_dir().join(format!("burstgrid-cache-{}-{id}", std::process::id())),
            };
            let file = std::fs::File::create(&file_path)?;
            let s3key = self.s3_key(&scope, key, version);
            self.pending.lock().unwrap().insert(id, Pending { scope, key: s3key, path: file_path, file: Arc::new(file), end: 0 });
            return Ok(json(StatusCode::CREATED, &j!({ "cacheId": id })));
        }

        let id: Option<u64> = path.rsplit('/').next().and_then(|s| s.parse().ok());

        // PATCH /_apis/artifactcache/caches/:id: one chunk, at its Content-Range offset
        if method == Method::PATCH && path.starts_with("/_apis/artifactcache/caches/") {
            let file = {
                let p = self.pending.lock().unwrap();
                match id.and_then(|id| p.get(&id)) {
                    Some(e) if e.scope == scope => Some((e.file.clone(), e.end)),
                    _ => None,
                }
            };
            let Some((file, end)) = file else { return Ok(empty(StatusCode::NOT_FOUND)) };
            let chunk = req.into_body().collect().await?.to_bytes();
            let at = RANGE.captures(&range).and_then(|c| c[1].parse::<u64>().ok()).unwrap_or(end);
            let len = chunk.len() as u64;
            tokio::task::spawn_blocking(move || file.write_all_at(&chunk, at)).await??;
            if let Some(e) = self.pending.lock().unwrap().get_mut(&id.unwrap()) {
                e.end = e.end.max(at + len);
            }
            return Ok(empty(StatusCode::NO_CONTENT));
        }

        // POST /_apis/artifactcache/caches/:id: finalize
        if method == Method::POST && FINALIZE.is_match(&path) {
            let entry = {
                let mut p = self.pending.lock().unwrap();
                match id.and_then(|id| p.get(&id).map(|e| e.scope == scope)) {
                    Some(true) => p.remove(&id.unwrap()),
                    _ => None,
                }
            };
            let Some(entry) = entry else { return Ok(empty(StatusCode::NOT_FOUND)) };
            drop(entry.file);
            let result = async {
                let size = tokio::fs::metadata(&entry.path).await?.len();
                self.store.put_file(&entry.key, &entry.path, size).await?;
                if let Some(l) = &self.local {
                    l.adopt(&entry.key, &entry.path).await?;
                }
                anyhow::Ok(())
            }
            .await;
            let _ = tokio::fs::remove_file(&entry.path).await;
            result?;
            return Ok(empty(StatusCode::OK));
        }

        Ok(json(StatusCode::NOT_FOUND, &j!({ "message": "Not found" })))
    }
}

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tokens::mint_cache_token;

    #[derive(Default)]
    struct MemStore {
        objects: Mutex<HashMap<String, Vec<u8>>>,
    }

    impl ObjectStore for MemStore {
        fn head<'a>(&'a self, key: &'a str) -> BoxFut<'a, Option<u64>> {
            Box::pin(async move { Ok(self.objects.lock().unwrap().get(key).map(|v| v.len() as u64)) })
        }
        fn get<'a>(&'a self, key: &'a str) -> BoxFut<'a, ByteStream> {
            Box::pin(async move {
                let data = self.objects.lock().unwrap().get(key).cloned().unwrap_or_default();
                Ok(futures_util::stream::iter([Ok(Bytes::from(data))]).boxed())
            })
        }
        fn presign_get<'a>(&'a self, key: &'a str) -> BoxFut<'a, String> {
            Box::pin(async move { Ok(format!("https://s3.example/{key}")) })
        }
        fn put_file<'a>(&'a self, key: &'a str, file: &'a std::path::Path, _: u64) -> BoxFut<'a, ()> {
            Box::pin(async move {
                let data = tokio::fs::read(file).await?;
                self.objects.lock().unwrap().insert(key.to_string(), data);
                Ok(())
            })
        }
    }

    async fn setup(local: bool) -> (Arc<MemStore>, String, reqwest::Client, String, CancellationToken, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(MemStore::default());
        let l = local.then(|| LocalCacheStore::new(dir.path(), 1_000_000));
        let server = CacheServer::new(store.clone(), None, "worker-secret".into(), l).await;
        let stop = CancellationToken::new();
        let port = server.start("127.0.0.1", stop.clone()).await.unwrap();
        let token = mint_cache_token("worker-secret", Some("https://github.com/acme/app"));
        (store, format!("http://127.0.0.1:{port}"), reqwest::Client::new(), token, stop, dir)
    }

    async fn upload(http: &reqwest::Client, base: &str, token: &str, key: &str, parts: &[(u64, &str)]) {
        let r: serde_json::Value = http
            .post(format!("{base}/_apis/artifactcache/caches"))
            .bearer_auth(token)
            .json(&j!({ "key": key, "version": "v1" }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let id = r["cacheId"].as_u64().unwrap();
        let sends = parts.iter().map(|(at, data)| {
            http.patch(format!("{base}/_apis/artifactcache/caches/{id}"))
                .bearer_auth(token)
                .header("content-range", format!("bytes {at}-{}/*", at + data.len() as u64 - 1))
                .body(data.to_string())
                .send()
        });
        for r in futures_util::future::join_all(sends).await {
            assert_eq!(r.unwrap().status(), 204);
        }
        let done = http.post(format!("{base}/_apis/artifactcache/caches/{id}")).bearer_auth(token).send().await.unwrap();
        assert_eq!(done.status(), 200);
    }

    #[tokio::test]
    async fn chunks_land_at_their_offsets() {
        let (store, base, http, token, stop, _d) = setup(false).await;
        upload(&http, &base, &token, "k1", &[(6, "world"), (0, "hello ")]).await;
        let objects = store.objects.lock().unwrap();
        assert_eq!(objects.values().next().unwrap(), b"hello world");
        stop.cancel();
    }

    #[tokio::test]
    async fn local_hit_through_signed_url() {
        let (_store, base, http, token, stop, _d) = setup(true).await;
        upload(&http, &base, &token, "k1", &[(0, "cached bytes")]).await;
        let hit: serde_json::Value = http
            .get(format!("{base}/_apis/artifactcache/cache?keys=k1&version=v1"))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let url = hit["archiveLocation"].as_str().unwrap();
        assert!(url.starts_with(&format!("{base}/_apis/burstgrid/blob/")), "{url}");
        assert_eq!(http.get(url).send().await.unwrap().text().await.unwrap(), "cached bytes");
        let forged = Regex::new("sig=[a-f0-9]+").unwrap().replace(url, format!("sig={}", "0".repeat(40)).as_str()).to_string();
        assert_eq!(http.get(forged).send().await.unwrap().status(), 403);
        stop.cancel();
    }

    #[tokio::test]
    async fn s3_hit_is_copied_locally() {
        let (store, base, http, token, stop, _d) = setup(true).await;
        let key = {
            let s = CacheServer::new(store.clone(), None, "worker-secret".into(), None).await;
            s.s3_key("acme/app", "k2", "v1")
        };
        store.objects.lock().unwrap().insert(key, b"from s3".to_vec());
        let url = format!("{base}/_apis/artifactcache/cache?keys=k2&version=v1");
        let first: serde_json::Value = http.get(&url).bearer_auth(&token).send().await.unwrap().json().await.unwrap();
        assert!(first["archiveLocation"].as_str().unwrap().starts_with("https://s3.example/"));
        for _ in 0..50 {
            let again: serde_json::Value = http.get(&url).bearer_auth(&token).send().await.unwrap().json().await.unwrap();
            if again["archiveLocation"].as_str().unwrap().contains("/_apis/burstgrid/blob/") {
                stop.cancel();
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("never served from local disk");
    }

    #[tokio::test]
    async fn scopes_are_separate() {
        let (_store, base, http, token, stop, _d) = setup(true).await;
        upload(&http, &base, &token, "k1", &[(0, "secret")]).await;
        let other = mint_cache_token("worker-secret", Some("https://github.com/evil/repo"));
        let r = http.get(format!("{base}/_apis/artifactcache/cache?keys=k1&version=v1")).bearer_auth(other).send().await.unwrap();
        assert_eq!(r.status(), 204);
        assert_eq!(http.get(format!("{base}/_apis/artifactcache/cache?keys=k1")).send().await.unwrap().status(), 401);
        stop.cancel();
    }
}
