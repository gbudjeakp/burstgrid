//! SSH debugging for `burstgrid:debug` jobs (src/worker/debug.ts): which keys a VM lets in, and the
//! target string the guest prints so someone can connect.

use crate::warn;
use regex::Regex;
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

const MAX_KEYS: usize = 10;
const CACHE_FOR: Duration = Duration::from_secs(300);

static KEY_LINE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) [A-Za-z0-9+/]+={0,3}$").unwrap()
});
/// Login -> when fetched, keys.
type KeyCache = HashMap<String, (Instant, Vec<String>)>;
static CACHE: LazyLock<Mutex<KeyCache>> = LazyLock::new(Default::default);

/// GitHub's rule for logins: alphanumerics and single hyphens, not at either end, at most 39.
pub fn is_github_login(login: &str) -> bool {
    let b = login.as_bytes();
    if b.is_empty() || b.len() > 39 || b[0] == b'-' || b[b.len() - 1] == b'-' {
        return false;
    }
    b.iter().all(|c| c.is_ascii_alphanumeric() || *c == b'-') && !login.contains("--")
}

/// Keeps the lines of a github.com/<user>.keys body that are public keys.
pub fn parse_keys(body: &str) -> Vec<String> {
    body.lines().map(str::trim).filter(|l| KEY_LINE.is_match(l)).take(MAX_KEYS).map(String::from).collect()
}

/// Public SSH keys on a GitHub account. Empty on any failure.
pub async fn github_keys(http: &reqwest::Client, base: &str, login: &str) -> Vec<String> {
    if !is_github_login(login) {
        return vec![];
    }
    let id = login.to_lowercase();
    if let Some((at, keys)) = CACHE.lock().unwrap().get(&id) {
        if at.elapsed() < CACHE_FOR {
            return keys.clone();
        }
    }
    let res = http.get(format!("{base}/{login}.keys")).timeout(Duration::from_secs(5)).send().await;
    let body = match res {
        Ok(r) if r.status().is_success() => r.text().await.unwrap_or_default(),
        Ok(r) => {
            warn!("debug", "could not fetch SSH keys for GitHub user {login}: HTTP {}", r.status().as_u16());
            return vec![];
        }
        Err(e) => {
            warn!("debug", "could not fetch SSH keys for GitHub user {login}: {e}");
            return vec![];
        }
    };
    let keys = parse_keys(&body);
    CACHE.lock().unwrap().insert(id, (Instant::now(), keys.clone()));
    keys
}

/// authorized_keys for a job's VM, or None for no SSH. `debug_user`: None = not a debug job,
/// Some("") = debug job with no GitHub user.
pub async fn debug_keys(
    http: &reqwest::Client,
    github_base: &str,
    debug_user: Option<&str>,
    worker_key: Option<&str>,
    all_jobs: bool,
) -> Option<String> {
    let worker: Vec<String> = worker_key.map(str::trim).filter(|k| !k.is_empty()).map(String::from).into_iter().collect();
    let Some(user) = debug_user else {
        return (all_jobs && !worker.is_empty()).then(|| worker.join("\n"));
    };
    let mut keys = if user.is_empty() { vec![] } else { github_keys(http, github_base, user).await };
    for k in worker {
        if !keys.contains(&k) {
            keys.push(k);
        }
    }
    if keys.is_empty() {
        if user.is_empty() {
            warn!("debug", "burstgrid:debug job with no GitHub user and no BURSTGRID_SSH_PUBLIC_KEY: SSH stays off");
        } else {
            warn!("debug", "burstgrid:debug job, but GitHub user {user} has no public SSH keys and the worker has none: SSH stays off");
        }
        return None;
    }
    Some(keys.join("\n"))
}

/// `<instance-id>,<region>,<job-id>`, with no spaces so it fits on the kernel command line.
pub fn debug_target(instance_id: Option<&str>, region: &str, job_id: &str) -> String {
    let clean = |s: &str| s.chars().filter(|c| c.is_ascii_alphanumeric() || "._-".contains(*c)).collect::<String>();
    [clean(instance_id.unwrap_or("")), clean(region), clean(job_id)].join(",")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn logins() {
        assert!(is_github_login("octo-cat"));
        assert!(!is_github_login("-octo"));
        assert!(!is_github_login("octo--cat"));
        assert!(!is_github_login("octo/../x"));
        assert!(!is_github_login(&"a".repeat(40)));
    }

    #[test]
    fn keys_filtered() {
        let body = "ssh-ed25519 AAAAC3Nza\n\nnot a key\nssh-rsa AAAAB3== \n";
        assert_eq!(parse_keys(body), vec!["ssh-ed25519 AAAAC3Nza", "ssh-rsa AAAAB3=="]);
    }

    #[test]
    fn target() {
        assert_eq!(debug_target(Some("i-0ab"), "us-east-1", "j 1;"), "i-0ab,us-east-1,j1");
    }

    #[tokio::test]
    async fn worker_key_only_for_debug_jobs() {
        let http = reqwest::Client::new();
        let base = "http://127.0.0.1:9"; // never reached
        assert_eq!(debug_keys(&http, base, None, Some("ssh-ed25519 K"), false).await, None);
        assert_eq!(debug_keys(&http, base, None, Some("ssh-ed25519 K"), true).await.as_deref(), Some("ssh-ed25519 K"));
        assert_eq!(debug_keys(&http, base, Some(""), Some("ssh-ed25519 K"), false).await.as_deref(), Some("ssh-ed25519 K"));
        assert_eq!(debug_keys(&http, base, Some(""), None, false).await, None);
    }
}
