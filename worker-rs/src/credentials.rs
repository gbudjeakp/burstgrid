//! AWS credentials for guests over the ECS container-credentials protocol
//! (src/worker/credentials-server.ts). Assumes a dedicated least-privilege role, never the host's,
//! and hands out short-lived credentials per repo.

use crate::http::{json, serve};
use crate::tokens::verify_scoped;
use crate::{info, warn};
use anyhow::{bail, Context, Result};
use serde_json::{json as j, Value};
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};
use tokio::net::TcpListener;
use tokio::sync::Mutex as AsyncMutex;
use tokio_util::sync::CancellationToken;

pub const CREDENTIALS_HOST: &str = "169.254.170.2";
pub const CREDENTIALS_PATH: &str = "/credentials";
const REFRESH_MARGIN: Duration = Duration::from_secs(300);

#[derive(Clone, Debug, PartialEq)]
pub struct Credentials {
    pub access_key_id: String,
    pub secret_access_key: String,
    pub token: String,
    pub expiration: SystemTime,
}

impl Credentials {
    fn to_json(&self) -> Value {
        j!({
            "AccessKeyId": self.access_key_id,
            "SecretAccessKey": self.secret_access_key,
            "Token": self.token,
            "Expiration": aws_smithy_time(self.expiration),
        })
    }
}

fn aws_smithy_time(t: SystemTime) -> String {
    aws_sdk_sts::primitives::DateTime::from(t).fmt(aws_sdk_sts::primitives::DateTimeFormat::DateTime).unwrap_or_default()
}

pub type AssumeFn = Arc<dyn Fn(String) -> Pin<Box<dyn Future<Output = Result<Credentials>> + Send>> + Send + Sync>;

pub fn session_name(scope: &str) -> String {
    format!("burstgrid-{scope}")
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || "_+=,.@-".contains(c) { c } else { '-' })
        .take(64)
        .collect()
}

pub fn sts_assume(region: Option<String>, role_arn: String, duration: i32) -> AssumeFn {
    let client = Arc::new(tokio::sync::OnceCell::new());
    Arc::new(move |session: String| {
        let (client, region, role_arn) = (client.clone(), region.clone(), role_arn.clone());
        Box::pin(async move {
            let c = client
                .get_or_init(|| async {
                    let mut loader = aws_config::defaults(aws_config::BehaviorVersion::latest());
                    if let Some(r) = region {
                        loader = loader.region(aws_config::Region::new(r));
                    }
                    aws_sdk_sts::Client::new(&loader.load().await)
                })
                .await;
            let out = c
                .assume_role()
                .role_arn(role_arn)
                .role_session_name(session)
                .duration_seconds(duration)
                .send()
                .await
                .context("STS AssumeRole")?;
            let Some(cr) = out.credentials else { bail!("STS AssumeRole returned no credentials") };
            Ok(Credentials {
                access_key_id: cr.access_key_id,
                secret_access_key: cr.secret_access_key,
                token: cr.session_token,
                expiration: SystemTime::try_from(cr.expiration).unwrap_or(SystemTime::now()),
            })
        })
    })
}

pub struct CredentialsServer {
    worker_token: String,
    assume: AssumeFn,
    cache: Mutex<HashMap<String, Credentials>>,
    /// One AssumeRole at a time per repo.
    locks: Mutex<HashMap<String, Arc<AsyncMutex<()>>>>,
}

impl CredentialsServer {
    pub fn new(worker_token: String, assume: AssumeFn) -> Arc<Self> {
        Arc::new(Self { worker_token, assume, cache: Mutex::default(), locks: Mutex::default() })
    }

    /// Adds 169.254.170.2 to lo (guests route to it through their tap gateway) and serves on :80.
    pub async fn start(self: &Arc<Self>, host: &str, port: u16, stop: CancellationToken) -> Result<u16> {
        if host == CREDENTIALS_HOST {
            let out = std::process::Command::new("ip").args(["addr", "add", &format!("{CREDENTIALS_HOST}/32"), "dev", "lo"]).output();
            match out {
                Ok(o) if o.status.success() || String::from_utf8_lossy(&o.stderr).contains("File exists") => {}
                Ok(o) => bail!("could not add {CREDENTIALS_HOST} to lo: {}", String::from_utf8_lossy(&o.stderr).trim()),
                Err(e) => bail!("could not add {CREDENTIALS_HOST} to lo: {e}"),
            }
        }
        let listener = TcpListener::bind((host, port)).await?;
        let port = listener.local_addr()?.port();
        let me = self.clone();
        serve(listener, stop, move |req, _| {
            let me = me.clone();
            async move {
                let auth = req.headers().get("authorization").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
                let (status, body) = me.respond(req.method().as_str(), req.uri().path(), &auth).await;
                json(hyper::StatusCode::from_u16(status).unwrap(), &body)
            }
        });
        info!("credentials-server", "serving guest credentials on {host}:{port}");
        Ok(port)
    }

    pub async fn respond(&self, method: &str, path: &str, authorization: &str) -> (u16, Value) {
        if method != "GET" || path != CREDENTIALS_PATH {
            return (404, j!({ "message": "Not found" }));
        }
        let token = authorization.strip_prefix("Bearer ").or_else(|| authorization.strip_prefix("bearer ")).unwrap_or(authorization).trim();
        let Some(scope) = verify_scoped(&self.worker_token, "creds", token) else {
            return (401, j!({ "message": "Unauthorized" }));
        };
        match self.credentials_for(&scope).await {
            Ok(c) => (200, c.to_json()),
            Err(e) => {
                warn!("credentials-server", "AssumeRole failed for {scope}: {e:#}");
                (502, j!({ "message": "could not obtain credentials" }))
            }
        }
    }

    fn cached(&self, scope: &str) -> Option<Credentials> {
        let c = self.cache.lock().unwrap().get(scope).cloned()?;
        (c.expiration.duration_since(SystemTime::now()).unwrap_or_default() > REFRESH_MARGIN).then_some(c)
    }

    async fn credentials_for(&self, scope: &str) -> Result<Credentials> {
        if let Some(c) = self.cached(scope) {
            return Ok(c);
        }
        let lock = self.locks.lock().unwrap().entry(scope.to_string()).or_default().clone();
        let _held = lock.lock().await;
        if let Some(c) = self.cached(scope) {
            return Ok(c);
        }
        let c = (self.assume)(session_name(scope)).await?;
        self.cache.lock().unwrap().insert(scope.to_string(), c.clone());
        Ok(c)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tokens::mint_credentials_token;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn server(calls: Arc<AtomicUsize>) -> Arc<CredentialsServer> {
        CredentialsServer::new(
            "secret".into(),
            Arc::new(move |session| {
                let calls = calls.clone();
                Box::pin(async move {
                    calls.fetch_add(1, Ordering::SeqCst);
                    Ok(Credentials {
                        access_key_id: session,
                        secret_access_key: "s".into(),
                        token: "t".into(),
                        expiration: SystemTime::now() + Duration::from_secs(3600),
                    })
                })
            }),
        )
    }

    #[tokio::test]
    async fn per_repo_and_cached() {
        let calls = Arc::new(AtomicUsize::new(0));
        let s = server(calls.clone());
        let tok = mint_credentials_token("secret", Some("https://github.com/acme/app"));
        let (status, body) = s.respond("GET", "/credentials", &tok).await;
        assert_eq!(status, 200);
        assert_eq!(body["AccessKeyId"], "burstgrid-acme-app");
        assert!(body["Expiration"].as_str().unwrap().ends_with('Z'));
        s.respond("GET", "/credentials", &format!("Bearer {tok}")).await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn rejects() {
        let s = server(Arc::default());
        assert_eq!(s.respond("GET", "/credentials", "nope").await.0, 401);
        assert_eq!(s.respond("GET", "/other", "").await.0, 404);
        let cache_tok = crate::tokens::mint_cache_token("secret", None);
        assert_eq!(s.respond("GET", "/credentials", &cache_tok).await.0, 401);
    }
}
