use anyhow::{Context, Result};
use serde_json::{Value, json};
use std::{
    sync::mpsc,
    time::{Duration, Instant},
};
use wgpu as gpu;

pub(crate) const WARMUP: u32 = 60;
pub(crate) const FRAMES: u32 = 600;
const TIMEOUT: Duration = Duration::from_secs(10);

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

    pub(crate) fn report(&self, device: &gpu::Device, queue: &gpu::Queue) -> Result<Value> {
        let mut marker = None;
        let mut hud = None;
        let measured = self.frames.saturating_sub(WARMUP).min(FRAMES);
        if let Some(queries) = &self.queries
            && measured > 0
        {
            let stride = if self.with_hud { 3 } else { 2 };
            let count = measured * stride;
            let bytes = u64::from(count) * 8;
            let resolve = buffer(
                device,
                bytes,
                gpu::BufferUsages::QUERY_RESOLVE | gpu::BufferUsages::COPY_SRC,
            );
            let readback = buffer(
                device,
                bytes,
                gpu::BufferUsages::MAP_READ | gpu::BufferUsages::COPY_DST,
            );
            let mut commands = device.create_command_encoder(&Default::default());
            commands.resolve_query_set(queries, 0..count, &resolve, 0);
            commands.copy_buffer_to_buffer(&resolve, 0, &readback, 0, Some(bytes));
            queue.submit([commands.finish()]);
            let period_ms = f64::from(queue.get_timestamp_period()) / 1_000_000.0;
            let (marker_values, hud_values) = read(device, &readback, |mapped| {
                let timestamps: Vec<u64> = mapped
                    .as_chunks::<8>()
                    .0
                    .iter()
                    .map(|bytes| u64::from_le_bytes(*bytes))
                    .collect();
                let delta = |start: u64, end: u64| {
                    // Zero timestamp values indicate an unwritten query; equal nonzero
                    // timestamps can represent a valid stage below clock resolution.
                    if start == 0 || end == 0 {
                        return None;
                    }
                    end.checked_sub(start).map(|ticks| ticks as f64 * period_ms)
                };
                let marker_values = timestamps
                    .chunks_exact(stride as usize)
                    .map(|frame| delta(frame[0], frame[1]))
                    .collect::<Option<Vec<_>>>();
                let hud_values = if self.with_hud {
                    timestamps
                        .chunks_exact(stride as usize)
                        .map(|frame| delta(frame[0], frame[2]))
                        .collect::<Option<Vec<_>>>()
                } else {
                    None
                };
                (marker_values, hud_values)
            })?;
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

fn buffer(device: &gpu::Device, size: u64, usage: gpu::BufferUsages) -> gpu::Buffer {
    device.create_buffer(&gpu::BufferDescriptor {
        label: None,
        size,
        usage,
        mapped_at_creation: false,
    })
}

fn read<T>(
    device: &gpu::Device,
    buffer: &gpu::Buffer,
    inspect: impl FnOnce(&[u8]) -> T,
) -> Result<T> {
    let slice = buffer.slice(..);
    let (sender, receiver) = mpsc::sync_channel(1);
    slice.map_async(gpu::MapMode::Read, move |result| {
        let _ = sender.send(result);
    });
    device.poll(gpu::PollType::Wait {
        submission_index: None,
        timeout: Some(TIMEOUT),
    })?;
    receiver
        .recv_timeout(TIMEOUT)
        .context("timestamp readback timed out")??;
    let mapped = slice.get_mapped_range()?;
    let value = inspect(&mapped);
    drop(mapped);
    buffer.unmap();
    Ok(value)
}

fn milliseconds(duration: Duration) -> f64 {
    duration.as_secs_f64() * 1000.0
}

fn summary(mut samples: Vec<f64>) -> Value {
    if samples.is_empty() {
        return Value::Null;
    }
    samples.sort_unstable_by(f64::total_cmp);
    let percentile = |pct: usize| samples[(samples.len() * pct).div_ceil(100) - 1];
    json!({"p50": percentile(50), "p95": percentile(95), "p99": percentile(99), "worst": samples.last()})
}
