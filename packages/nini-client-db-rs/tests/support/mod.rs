//! Shared helpers for the integration tests.
#![allow(dead_code)]

use nini_client_db::Db;

/// In-memory database with the shared schema applied.
pub fn fresh() -> Db {
    let db = Db::open_in_memory().expect("open in memory");
    db.apply_schema().expect("apply schema");
    db
}

/// Nearest-rank percentile of an already collected sample (sorted in place).
pub fn percentile(samples: &mut [f64], percent: f64) -> f64 {
    samples.sort_by(|a, b| a.partial_cmp(b).unwrap());
    if samples.is_empty() {
        return 0.0;
    }
    let rank = ((percent / 100.0) * samples.len() as f64).ceil() as usize;
    samples[rank.clamp(1, samples.len()) - 1]
}
