//! Measurement only, not for landing: per-part render times of the latest `compile_lazy_entry`.
//! Compiles are serialized by the dev engine's bundler lock, so one global set of counters is
//! enough; `take` reads and resets them. Parallel parts are CPU sums across rayon threads.
use std::sync::atomic::{AtomicU64, Ordering};

pub const PARTS: [&str; 10] = [
  "walk",
  "renderWall",
  "cloneCpu",
  "semanticCpu",
  "finalizeCpu",
  "codegenCpu",
  "collapseCpu",
  "graphRows",
  "joinWall",
  "processMapWall",
];
static NANOS: [AtomicU64; 10] = [const { AtomicU64::new(0) }; 10];
pub const WALK: usize = 0;
pub const RENDER_WALL: usize = 1;
pub const CLONE: usize = 2;
pub const SEMANTIC: usize = 3;
pub const FINALIZE: usize = 4;
pub const CODEGEN: usize = 5;
pub const COLLAPSE: usize = 6;
pub const GRAPH_ROWS: usize = 7;
pub const JOIN: usize = 8;
pub const PROCESS_MAP: usize = 9;

pub fn add(part: usize, since: std::time::Instant) {
  NANOS[part]
    .fetch_add(u64::try_from(since.elapsed().as_nanos()).unwrap_or(u64::MAX), Ordering::Relaxed);
}

/// `(part, ms)` for every part, then resets the counters.
pub fn take() -> Vec<(&'static str, f64)> {
  #[expect(clippy::cast_precision_loss, reason = "measurement")]
  PARTS
    .iter()
    .zip(&NANOS)
    .map(|(name, n)| (*name, n.swap(0, Ordering::Relaxed) as f64 / 1e6))
    .collect()
}
