//! Worker settings, read the way the TypeScript agent reads them (bin/worker-agent.ts and
//! src/config): a `.env` file that never overrides the environment, `<NAME>_FILE` secrets, the
//! `worker` section of burstgrid.config.yaml, then BURSTGRID_* variables, which win.

use anyhow::{bail, Context, Result};
use serde::Deserialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Firecracker,
    Process,
    Simulate,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SecretDelivery {
    Mmds,
    Cmdline,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct S3Cache {
    pub bucket_name: String,
    pub region: Option<String>,
    pub key_prefix: Option<String>,
    pub local_dir: Option<String>,
    #[serde(rename = "localMaxGiB")]
    pub local_max_gib: Option<f64>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct GuestAws {
    pub role_arn: String,
    pub region: Option<String>,
    pub duration_seconds: Option<i32>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotPoolCfg {
    pub size: Option<usize>,
    pub snapshot_dir: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RootfsImage {
    pub name: String,
    pub path: String,
}

/// The `worker:` section of burstgrid.config.yaml. Unknown keys are ignored: the scheduler validates the file.
#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct WorkerFile {
    registry_mirror: Option<String>,
    dns_servers: Option<Vec<String>>,
    guest_env: Option<serde_yaml::Mapping>,
    images: Option<Vec<RootfsImage>>,
    runner_idle_timeout_sec: Option<u64>,
    s3_cache: Option<S3Cache>,
    guest_aws: Option<GuestAws>,
    cache_results_url: Option<String>,
    snapshot_pool: Option<SnapshotPoolCfg>,
    secret_delivery: Option<String>,
}

#[derive(Debug, Deserialize, Default)]
struct ConfigFile {
    worker: Option<WorkerFile>,
}

#[derive(Debug, Clone)]
pub struct Settings {
    pub scheduler_url: String,
    pub worker_id: Option<String>,
    pub fleet: Option<String>,
    pub slots: u32,
    pub total_vcpus: u32,
    pub total_memory_mib: u64,
    pub capabilities: Option<Vec<String>>,
    pub vm_image: String,
    pub kernel: String,
    pub mode: Mode,
    pub image_dir: Option<String>,
    pub images: Vec<RootfsImage>,
    pub runner_path: Option<String>,
    pub registry_mirror: Option<String>,
    pub dns_servers: Vec<String>,
    /// In insertion order: the guest receives them in this order.
    pub guest_env: Vec<(String, String)>,
    pub secret_delivery: SecretDelivery,
    pub worker_token: String,
    pub insecure_dev: bool,
    pub health_port: u16,
    pub health_host: String,
    pub use_jailer: bool,
    pub ssh_public_key: Option<String>,
    pub ssh_all_jobs: bool,
    pub s3_cache: Option<S3Cache>,
    pub guest_aws: Option<GuestAws>,
    pub cache_results_url: Option<String>,
    pub snapshot_pool: Option<SnapshotPoolCfg>,
    pub runner_idle_timeout_sec: u64,
    pub region: String,
    pub availability_zone: String,
}

pub type Env = HashMap<String, String>;

/// The process environment, with `.env` and `<NAME>_FILE` secrets filled in.
pub fn environment() -> Env {
    let mut env: Env = std::env::vars().collect();
    let file = env.get("BURSTGRID_ENV_FILE").cloned().unwrap_or_else(|| ".env".into());
    if let Ok(text) = std::fs::read_to_string(&file) {
        for (k, v) in parse_dotenv(&text) {
            env.entry(k).or_insert(v);
        }
    }
    load_secret_files(&mut env);
    env
}

/// KEY=VALUE lines; `#` comments; optional `export `; single or double quotes around the value.
pub fn parse_dotenv(text: &str) -> Vec<(String, String)> {
    text.lines()
        .filter_map(|line| {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') {
                return None;
            }
            let line = line.strip_prefix("export ").unwrap_or(line);
            let (k, v) = line.split_once('=')?;
            let v = v.trim();
            let v = if v.len() >= 2 && ((v.starts_with('"') && v.ends_with('"')) || (v.starts_with('\'') && v.ends_with('\''))) {
                v[1..v.len() - 1].to_string()
            } else {
                v.split(" #").next().unwrap_or("").trim().to_string()
            };
            Some((k.trim().to_string(), v))
        })
        .collect()
}

/// `BURSTGRID_X_FILE=/path` fills `BURSTGRID_X` from the file unless it is already set.
pub fn load_secret_files(env: &mut Env) {
    let re = regex::Regex::new(r"^(BURSTGRID|GITHUB)_[A-Z0-9_]+_FILE$").unwrap();
    let files: Vec<(String, String)> =
        env.iter().filter(|(k, v)| re.is_match(k) && !v.is_empty()).map(|(k, v)| (k.clone(), v.clone())).collect();
    for (key, file) in files {
        let name = key.trim_end_matches("_FILE").to_string();
        if env.get(&name).is_some_and(|v| !v.is_empty()) {
            continue;
        }
        match std::fs::read_to_string(&file) {
            Ok(v) => {
                env.insert(name, v.strip_suffix('\n').map(|s| s.strip_suffix('\r').unwrap_or(s)).unwrap_or(&v).to_string());
            }
            Err(e) => eprintln!("[config] could not read {key}={file}: {e}"),
        }
    }
}

fn read_config_file(env: &Env) -> Result<WorkerFile> {
    let path = env
        .get("BURSTGRID_CONFIG")
        .or_else(|| env.get("BURSTGRID_CONFIG_PATH"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("burstgrid.config.yaml"));
    if !Path::new(&path).exists() {
        return Ok(WorkerFile::default());
    }
    let text = std::fs::read_to_string(&path).with_context(|| format!("reading {}", path.display()))?;
    let file: ConfigFile = serde_yaml::from_str(&text).with_context(|| format!("parsing {}", path.display()))?;
    Ok(file.worker.unwrap_or_default())
}

fn host_memory_mib() -> u64 {
    std::fs::read_to_string("/proc/meminfo")
        .ok()
        .and_then(|m| m.lines().find(|l| l.starts_with("MemTotal:")).and_then(|l| l.split_whitespace().nth(1)?.parse::<u64>().ok()))
        .map(|kb| kb / 1024)
        .unwrap_or(4_096)
}

pub fn load(env: &Env) -> Result<Settings> {
    let file = read_config_file(env)?;
    load_with(env, file, host_memory_mib(), std::thread::available_parallelism().map(|n| n.get() as u32).unwrap_or(1))
}

fn load_with(env: &Env, file: WorkerFile, host_mem_mib: u64, cpu_count: u32) -> Result<Settings> {
    let get = |k: &str| env.get(k).filter(|v| !v.is_empty()).cloned();
    let num = |k: &str| -> Result<Option<u64>> {
        get(k).map(|v| v.trim().parse::<u64>().with_context(|| format!("{k}={v} is not a number"))).transpose()
    };
    let flag = |k: &str| get(k).as_deref() == Some("true");

    let mode = match get("BURSTGRID_MODE").as_deref().unwrap_or("firecracker") {
        "firecracker" => Mode::Firecracker,
        "process" => Mode::Process,
        "simulate" => Mode::Simulate,
        other => bail!("BURSTGRID_MODE={other}: use firecracker, process or simulate"),
    };
    let reserved_vcpus = num("BURSTGRID_RESERVED_VCPUS")?.unwrap_or(0) as u32;
    let reserved_mem = num("BURSTGRID_RESERVED_MEMORY_MIB")?.unwrap_or(2_048);
    let total_vcpus = num("BURSTGRID_VCPUS")?.map(|v| v as u32).unwrap_or_else(|| cpu_count.saturating_sub(reserved_vcpus).max(1));
    let total_memory_mib = num("BURSTGRID_MEMORY_MIB")?.unwrap_or_else(|| host_mem_mib.saturating_sub(reserved_mem).max(512));
    let slots = num("BURSTGRID_SLOTS")?.map(|v| v as u32).unwrap_or((cpu_count / 2).max(1));

    let list = |v: String| v.split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect::<Vec<_>>();

    let guest_env: Vec<(String, String)> = if let Some(json) = get("BURSTGRID_GUEST_ENV") {
        let v: serde_json::Value = serde_json::from_str(&json).context("BURSTGRID_GUEST_ENV is not a JSON object")?;
        let obj = v.as_object().context("BURSTGRID_GUEST_ENV is not a JSON object")?;
        obj.iter().map(|(k, v)| (k.clone(), v.as_str().map(String::from).unwrap_or_else(|| v.to_string()))).collect()
    } else {
        file.guest_env
            .unwrap_or_default()
            .into_iter()
            .filter_map(|(k, v)| {
                Some((
                    k.as_str()?.to_string(),
                    match v {
                        serde_yaml::Value::String(s) => s,
                        other => serde_yaml::to_string(&other).ok()?.trim().to_string(),
                    },
                ))
            })
            .collect()
    };
    let env_name = regex::Regex::new(r"^[A-Za-z_][A-Za-z0-9_]*$").unwrap();
    if let Some((bad, _)) = guest_env.iter().find(|(k, _)| !env_name.is_match(k)) {
        bail!("guest env name {bad:?} is not a valid variable name");
    }

    let secret_delivery = match get("BURSTGRID_SECRET_DELIVERY").or(file.secret_delivery).as_deref() {
        None | Some("mmds") => SecretDelivery::Mmds,
        Some("cmdline") => SecretDelivery::Cmdline,
        Some(other) => bail!("secret delivery {other}: use mmds or cmdline"),
    };

    let mut s3_cache = file.s3_cache;
    if let Some(bucket) = get("BURSTGRID_S3_CACHE_BUCKET") {
        let mut c = s3_cache.unwrap_or_default();
        c.bucket_name = bucket;
        c.region = get("BURSTGRID_S3_CACHE_REGION").or(c.region);
        if let Some(d) = get("BURSTGRID_CACHE_LOCAL_DIR") {
            c.local_dir = Some(d);
        }
        if let Some(g) = get("BURSTGRID_CACHE_LOCAL_MAX_GB").and_then(|g| g.parse::<f64>().ok()) {
            c.local_max_gib = Some(g);
        }
        s3_cache = Some(c);
    }

    let mut guest_aws = file.guest_aws;
    if let Some(arn) = get("BURSTGRID_GUEST_ROLE_ARN") {
        let mut g = guest_aws.unwrap_or_default();
        g.role_arn = arn;
        guest_aws = Some(g);
    }
    if let Some(g) = &guest_aws {
        if !g.role_arn.starts_with("arn:") {
            bail!("guest role {} is not an ARN", g.role_arn);
        }
    }

    let mut snapshot_pool = file.snapshot_pool;
    if let Some(size) = num("BURSTGRID_SNAPSHOT_POOL_SIZE")?.filter(|s| *s > 0) {
        let mut p = snapshot_pool.unwrap_or_default();
        p.size = Some(size as usize);
        snapshot_pool = Some(p);
    }

    Ok(Settings {
        scheduler_url: get("BURSTGRID_SCHEDULER_URL").unwrap_or_else(|| "http://localhost:8080".into()).trim_end_matches('/').to_string(),
        worker_id: get("BURSTGRID_WORKER_ID"),
        fleet: get("BURSTGRID_FLEET"),
        slots,
        total_vcpus,
        total_memory_mib,
        capabilities: get("BURSTGRID_CAPABILITIES").map(list),
        vm_image: get("BURSTGRID_VM_IMAGE").unwrap_or_else(|| "/var/lib/burstgrid/runner.img".into()),
        kernel: get("BURSTGRID_KERNEL").unwrap_or_else(|| "/var/lib/burstgrid/vmlinux".into()),
        mode,
        image_dir: get("BURSTGRID_IMAGE_DIR"),
        images: file.images.unwrap_or_default(),
        runner_path: get("BURSTGRID_RUNNER_PATH"),
        registry_mirror: get("BURSTGRID_REGISTRY_MIRROR").or(file.registry_mirror),
        dns_servers: get("BURSTGRID_DNS_SERVERS").map(list).or(file.dns_servers).unwrap_or_default(),
        guest_env,
        secret_delivery,
        worker_token: get("BURSTGRID_WORKER_TOKEN").unwrap_or_default(),
        insecure_dev: flag("BURSTGRID_INSECURE_DEV") && get("NODE_ENV").as_deref() != Some("production"),
        health_port: num("BURSTGRID_HEALTH_PORT")?.unwrap_or(9090) as u16,
        health_host: get("BURSTGRID_HEALTH_HOST").unwrap_or_else(|| "127.0.0.1".into()),
        use_jailer: flag("BURSTGRID_USE_JAILER"),
        ssh_public_key: get("BURSTGRID_SSH_PUBLIC_KEY"),
        ssh_all_jobs: flag("BURSTGRID_SSH_ALL_JOBS"),
        s3_cache,
        guest_aws,
        cache_results_url: get("BURSTGRID_CACHE_RESULTS_URL").or(file.cache_results_url),
        snapshot_pool,
        runner_idle_timeout_sec: num("BURSTGRID_RUNNER_IDLE_TIMEOUT_SEC")?.or(file.runner_idle_timeout_sec).unwrap_or(600),
        region: get("AWS_REGION").unwrap_or_else(|| "us-east-1".into()),
        availability_zone: get("AWS_AZ").unwrap_or_default(),
    })
}

/// Plain http:// to a public address sends the worker token in the clear.
pub fn is_private_http(url: &str) -> bool {
    let re = regex::Regex::new(r"^http://(localhost|127\.|10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|internal-[^/]*\.elb\.amazonaws\.com|[^/]*\.(internal|local)(:|/|$))").unwrap();
    !url.starts_with("http://") || re.is_match(url)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(pairs: &[(&str, &str)]) -> Env {
        pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    #[test]
    fn defaults_from_host() {
        let s = load_with(&env(&[]), WorkerFile::default(), 16_384, 8).unwrap();
        assert_eq!((s.slots, s.total_vcpus, s.total_memory_mib), (4, 8, 14_336));
        assert_eq!(s.mode, Mode::Firecracker);
        assert_eq!(s.secret_delivery, SecretDelivery::Mmds);
        assert_eq!(s.runner_idle_timeout_sec, 600);
    }

    #[test]
    fn env_beats_file() {
        let file: ConfigFile = serde_yaml::from_str(
            "worker:\n  registryMirror: http://file:5000\n  guestEnv: {B: two, A: one}\n  s3Cache: {bucketName: from-file, localMaxGiB: 10}\n  somethingNew: 1\n",
        )
        .unwrap();
        let s = load_with(
            &env(&[("BURSTGRID_REGISTRY_MIRROR", "http://env:5000"), ("BURSTGRID_S3_CACHE_BUCKET", "from-env")]),
            file.worker.unwrap(),
            4096,
            2,
        )
        .unwrap();
        assert_eq!(s.registry_mirror.as_deref(), Some("http://env:5000"));
        assert_eq!(s.guest_env, vec![("B".into(), "two".into()), ("A".into(), "one".into())]);
        let c = s.s3_cache.unwrap();
        assert_eq!((c.bucket_name.as_str(), c.local_max_gib), ("from-env", Some(10.0)));
    }

    #[test]
    fn rejects_bad_values() {
        assert!(load_with(&env(&[("BURSTGRID_MODE", "docker")]), WorkerFile::default(), 4096, 2).is_err());
        assert!(load_with(&env(&[("BURSTGRID_SLOTS", "many")]), WorkerFile::default(), 4096, 2).is_err());
        assert!(load_with(&env(&[("BURSTGRID_GUEST_ENV", r#"{"BAD NAME":"x"}"#)]), WorkerFile::default(), 4096, 2).is_err());
    }

    #[test]
    fn dotenv_and_secret_files() {
        assert_eq!(
            parse_dotenv("# c\nexport A=1\nB=\"two words\"\nC=3 # note\n"),
            vec![("A".into(), "1".into()), ("B".into(), "two words".into()), ("C".into(), "3".into()),]
        );
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("t");
        std::fs::write(&f, "tok\n").unwrap();
        let mut e = env(&[("BURSTGRID_WORKER_TOKEN_FILE", f.to_str().unwrap())]);
        load_secret_files(&mut e);
        assert_eq!(e["BURSTGRID_WORKER_TOKEN"], "tok");
    }

    #[test]
    fn private_http() {
        assert!(is_private_http("http://10.0.0.5:8080"));
        assert!(is_private_http("https://hooks.example.com"));
        assert!(!is_private_http("http://hooks.example.com"));
    }
}
