//! Compile the same grid passes without linking the replay host or Wasmtime.
#[path = "../../../crates/loop-replay/src/game_host/workload.rs"]
mod grid;
pub(crate) use grid::{DEPTH, INDEX_BYTES, UPDATE_BYTES, VERTEX_BYTES, Workload};

pub(crate) fn new(device: &wgpu::Device, color: wgpu::TextureFormat) -> Workload {
    Workload::new(
        device,
        color,
        grid::Profile {
            shader: include_str!("workload.wgsl"),
            marker_uniform: false,
            clear: wgpu::Color::BLACK,
        },
    )
}

/// Preserve unrounded nearest ranks for both benchmark modes.
pub(crate) fn summary(mut samples: Vec<f64>) -> serde_json::Value {
    if samples.is_empty() {
        return serde_json::Value::Null;
    }
    samples.sort_unstable_by(f64::total_cmp);
    let percentile = |pct: usize| samples[(samples.len() * pct).div_ceil(100) - 1];
    serde_json::json!({"p50": percentile(50), "p95": percentile(95), "p99": percentile(99), "worst": samples.last()})
}
