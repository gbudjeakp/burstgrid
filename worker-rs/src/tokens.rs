//! Repo-scoped tokens for guests (src/worker/scoped-token.ts). Byte-for-byte compatible with the
//! TypeScript agent, so either can verify what the other minted.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use hmac::{Hmac, Mac};
use sha2::Sha256;
use subtle::ConstantTimeEq;

pub const DEFAULT_SCOPE: &str = "unscoped";

fn sign(secret: &str, purpose: &str, scope_b64: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("hmac takes any key");
    mac.update(format!("burstgrid-{purpose}-v1:{scope_b64}").as_bytes());
    URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
}

/// "https://github.com/Owner/Repo(.git)" -> "owner/repo".
pub fn repo_scope(repo_url: Option<&str>) -> String {
    let Some(url) = repo_url.filter(|u| !u.is_empty()) else { return DEFAULT_SCOPE.into() };
    let re = regex::Regex::new(r"^https?://[^/]+/").unwrap();
    let s = re.replace(url, "");
    s.strip_suffix(".git").unwrap_or(&s).to_lowercase()
}

pub fn mint_scoped(secret: &str, purpose: &str, scope: &str) -> String {
    let scope_b64 = URL_SAFE_NO_PAD.encode(scope);
    let mac = sign(secret, purpose, &scope_b64);
    format!("{scope_b64}.{mac}")
}

/// The scope in a valid token, or None.
pub fn verify_scoped(secret: &str, purpose: &str, token: &str) -> Option<String> {
    let mut parts = token.split('.');
    let (scope_b64, mac) = (parts.next()?, parts.next()?);
    if scope_b64.is_empty() || mac.is_empty() || parts.next().is_some() {
        return None;
    }
    let expected = sign(secret, purpose, scope_b64);
    if expected.len() != mac.len() || !bool::from(expected.as_bytes().ct_eq(mac.as_bytes())) {
        return None;
    }
    String::from_utf8(URL_SAFE_NO_PAD.decode(scope_b64).ok()?).ok()
}

pub fn mint_cache_token(worker_token: &str, repo_url: Option<&str>) -> String {
    mint_scoped(worker_token, "cache", &repo_scope(repo_url))
}

pub fn mint_credentials_token(worker_token: &str, repo_url: Option<&str>) -> String {
    mint_scoped(worker_token, "creds", &repo_scope(repo_url))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scope() {
        assert_eq!(repo_scope(Some("https://github.com/Acme/App.git")), "acme/app");
        assert_eq!(repo_scope(None), "unscoped");
    }

    #[test]
    fn round_trip_and_domain_separation() {
        let t = mint_cache_token("s3cret", Some("https://github.com/acme/app"));
        assert_eq!(verify_scoped("s3cret", "cache", &t).as_deref(), Some("acme/app"));
        assert_eq!(verify_scoped("s3cret", "creds", &t), None);
        assert_eq!(verify_scoped("other", "cache", &t), None);
        assert_eq!(verify_scoped("s3cret", "cache", "a.b.c"), None);
    }

    #[test]
    fn matches_typescript() {
        // mintScopedToken('worker-secret', 'cache', 'acme/app') from src/worker/scoped-token.ts
        assert_eq!(mint_scoped("worker-secret", "cache", "acme/app"), include_str!("../testdata/ts-cache-token.txt").trim());
    }
}
