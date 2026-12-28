//! Collects a VM's resource samples and summarises them when the job ends (src/worker/usage.ts).

use crate::types::{JobUsage, MemSource};
use std::time::Instant;

pub struct UsageTracker {
    vcpus: u32,
    memory_mib: u64,
    cpu: Vec<f64>,
    mem: Vec<f64>,
    rss_samples: u64,
    started: Instant,
}

impl UsageTracker {
    pub fn new(vcpus: u32, memory_mib: u64) -> Self {
        Self { vcpus, memory_mib, cpu: vec![], mem: vec![], rss_samples: 0, started: Instant::now() }
    }

    /// `cpu` is vCPUs busy over the sample window.
    pub fn add(&mut self, cpu: f64, mem_mib: f64, source: MemSource) {
        self.cpu.push(cpu.max(0.0));
        self.mem.push(mem_mib.max(0.0));
        if source == MemSource::Rss {
            self.rss_samples += 1;
        }
    }

    pub fn summary(&self) -> Option<JobUsage> {
        if self.cpu.is_empty() {
            return None;
        }
        let round2 = |n: f64| (n * 100.0).round() / 100.0;
        let max = |v: &[f64]| v.iter().cloned().fold(f64::MIN, f64::max);
        Some(JobUsage {
            vcpus: self.vcpus,
            memory_mib: self.memory_mib,
            duration_seconds: self.started.elapsed().as_secs_f64().round() as u64,
            samples: self.cpu.len() as u64,
            cpu_avg: round2(self.cpu.iter().sum::<f64>() / self.cpu.len() as f64),
            cpu_p95: round2(percentile(&self.cpu, 95.0)),
            cpu_peak: round2(max(&self.cpu)),
            mem_p95_mib: percentile(&self.mem, 95.0).round() as u64,
            mem_peak_mib: max(&self.mem).round() as u64,
            // One RSS reading makes the memory figures an overestimate, so say so.
            mem_source: if self.rss_samples > 0 { MemSource::Rss } else { MemSource::Guest },
        })
    }
}

/// Nearest-rank percentile.
pub fn percentile(values: &[f64], p: f64) -> f64 {
    if values.is_empty() {
        return 0.0;
    }
    let mut sorted = values.to_vec();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let rank = ((p / 100.0) * sorted.len() as f64).ceil() as usize;
    sorted[rank.clamp(1, sorted.len()) - 1]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nearest_rank() {
        let v: Vec<f64> = (1..=20).map(f64::from).collect();
        assert_eq!(percentile(&v, 95.0), 19.0);
        assert_eq!(percentile(&[5.0], 95.0), 5.0);
        assert_eq!(percentile(&[], 95.0), 0.0);
    }

    #[test]
    fn summary() {
        let mut t = UsageTracker::new(4, 4096);
        assert!(t.summary().is_none());
        t.add(1.234, 100.4, MemSource::Guest);
        t.add(3.0, 300.6, MemSource::Guest);
        let s = t.summary().unwrap();
        assert_eq!((s.cpu_avg, s.cpu_peak, s.mem_peak_mib, s.samples), (2.12, 3.0, 301, 2));
        assert_eq!(s.mem_source, MemSource::Guest);
        t.add(-1.0, 50.0, MemSource::Rss);
        assert_eq!(t.summary().unwrap().mem_source, MemSource::Rss);
    }
}
