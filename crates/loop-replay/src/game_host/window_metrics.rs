use anyhow::Result;
use serde_json::{Value, json};
use std::time::{Duration, Instant};
use wgpu as gpu;

pub(crate) const WARMUP: u32 = 60;
pub(crate) const FRAMES: u32 = 600;

pub(crate) struct Samples {
    queries: Option<gpu::QuerySet>,
    with_hud: bool,
    frames: u32,
    previous_submission: Option<Instant>,
    cpu: Vec<f64>,
    acquire: Vec<f64>,
    present_call: Vec<f64>,
    between_submissions: Vec<f64>,
}

impl Samples {
    pub(crate) fn new(device: &gpu::Device, with_hud: bool) -> Self {
        let stride = if with_hud { 3 } else { 2 };
        let queries = device
            .features()
            .contains(gpu::Features::TIMESTAMP_QUERY)
            .then(|| {
                device.create_query_set(&gpu::QuerySetDescriptor {
                    label: Some("window measured frames"),
                    ty: gpu::QueryType::Timestamp,
                    count: FRAMES * stride,
                })
            });
        Self {
            queries,
            with_hud,
            frames: 0,
            previous_submission: None,
            cpu: Vec::with_capacity(FRAMES as usize),
            acquire: Vec::with_capacity(FRAMES as usize),
            present_call: Vec::with_capacity(FRAMES as usize),
            between_submissions: Vec::with_capacity(FRAMES as usize),
        }
    }

    pub(crate) fn stamp(&self) -> Option<(&gpu::QuerySet, u32)> {
        if !(WARMUP..WARMUP + FRAMES).contains(&self.frames) {
            return None;
        }
        let stride = if self.with_hud { 3 } else { 2 };
        self.queries
            .as_ref()
            .map(|queries| (queries, (self.frames - WARMUP) * stride))
    }

    pub(crate) fn record(
        &mut self,
        cpu: Duration,
        acquire: Duration,
        present_call: Duration,
        submitted: Instant,
    ) {
        if (WARMUP..WARMUP + FRAMES).contains(&self.frames) {
            self.cpu.push(milliseconds(cpu));
            self.acquire.push(milliseconds(acquire));
            self.present_call.push(milliseconds(present_call));
            if let Some(previous) = self.previous_submission {
                self.between_submissions
                    .push(milliseconds(submitted.saturating_duration_since(previous)));
            }
        }
        self.previous_submission = Some(submitted);
        self.frames += 1;
    }

    pub(crate) fn finished(&self) -> bool {
        self.frames >= WARMUP + FRAMES
    }

    pub(crate) fn report(
        &self,
        device: &gpu::Device,
        queue: &gpu::Queue,
        summary: fn(Vec<f64>) -> Value,
    ) -> Result<Value> {
        let mut marker = None;
        let mut hud = None;
        let measured = self.frames.saturating_sub(WARMUP).min(FRAMES);
        if let Some(queries) = &self.queries
            && measured > 0
        {
            let stride = if self.with_hud { 3 } else { 2 };
            let count = measured * stride;
            let (timestamps, period_ms) = resolve(device, queue, queries, count)?;
            let marker_values = timestamps
                .chunks_exact(stride as usize)
                .map(|frame| delta(frame[0], frame[1], period_ms))
                .collect::<Option<Vec<_>>>();
            let hud_values = if self.with_hud {
                timestamps
                    .chunks_exact(stride as usize)
                    .map(|frame| delta(frame[0], frame[2], period_ms))
                    .collect::<Option<Vec<_>>>()
            } else {
                None
            };
            marker = marker_values.map(summary);
            hud = hud_values.map(summary);
        }
        Ok(json!({
            "warmup": WARMUP,
            "frames": FRAMES,
            "cpu_ms": summary(self.cpu.clone()),
            "acquire_ms": summary(self.acquire.clone()),
            "present_call_ms": summary(self.present_call.clone()),
            "between_submissions_ms": summary(self.between_submissions.clone()),
            "gpu_compute_through_marker_ms": marker,
            "gpu_compute_through_hud_ms": hud,
        }))
    }
}

pub(super) use super::gpu_buffer::resolve;

pub(super) fn delta(start: u64, end: u64, period_ms: f64) -> Option<f64> {
    if start == 0 || end == 0 {
        return None;
    }
    end.checked_sub(start).map(|ticks| ticks as f64 * period_ms)
}

fn milliseconds(duration: Duration) -> f64 {
    duration.as_secs_f64() * 1000.0
}

#[test]
fn query_delta_distinguishes_missing_and_below_resolution() {
    assert_eq!(delta(0, 4, 0.5), None);
    assert_eq!(delta(3, 0, 0.5), None);
    assert_eq!(delta(4, 3, 0.5), None);
    assert_eq!(delta(3, 3, 0.5), Some(0.0));
    assert_eq!(delta(3, 6, 0.5), Some(1.5));
}
