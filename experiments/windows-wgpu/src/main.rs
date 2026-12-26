//! Direct-wgpu, offscreen reference for a later same-workload host comparison.
#[path = "../../../crates/loop-replay/src/game_host/gpu_buffer.rs"]
mod gpu_buffer;
mod workload;
use workload::summary;

use anyhow::{Context, Result, ensure};
use serde_json::json;
use std::time::{Duration, Instant};
use wgpu as gpu;

const WIDTH: u32 = 1920;
const HEIGHT: u32 = 1080;
const WARMUP: u32 = 60;
const FRAMES: u32 = 600;
const QUEUED: u32 = 3;
const COLOR: gpu::TextureFormat = gpu::TextureFormat::Rgba8Unorm;
const COPY_ROW: u32 = (WIDTH * 4).div_ceil(256) * 256;
const TIMEOUT: Duration = Duration::from_secs(10);

fn main() -> Result<()> {
    pollster::block_on(run())
}

async fn run() -> Result<()> {
    let instance = gpu::Instance::new(gpu::InstanceDescriptor {
        backends: gpu::Backends::VULKAN,
        ..gpu::InstanceDescriptor::new_without_display_handle()
    });
    let adapter = instance
        .request_adapter(&gpu::RequestAdapterOptions {
            power_preference: gpu::PowerPreference::HighPerformance,
            ..Default::default()
        })
        .await
        .context("no Vulkan adapter; install a current GPU driver")?;
    let info = adapter.get_info();
    ensure!(
        matches!(
            info.device_type,
            gpu::DeviceType::DiscreteGpu | gpu::DeviceType::IntegratedGpu
        ),
        "hardware GPU required, selected {:?}",
        info.device_type
    );
    let timestamps = adapter.features().contains(gpu::Features::TIMESTAMP_QUERY);
    let (device, queue) = adapter
        .request_device(&gpu::DeviceDescriptor {
            label: Some("direct workload"),
            required_features: if timestamps {
                gpu::Features::TIMESTAMP_QUERY
            } else {
                gpu::Features::empty()
            },
            ..Default::default()
        })
        .await?;
    let workload = workload::new(&device, COLOR);
    let extent = gpu::Extent3d {
        width: WIDTH,
        height: HEIGHT,
        depth_or_array_layers: 1,
    };
    let texture = |format, extra| {
        device.create_texture(&gpu::TextureDescriptor {
            label: Some("offscreen attachment"),
            size: extent,
            mip_level_count: 1,
            sample_count: 1,
            dimension: gpu::TextureDimension::D2,
            format,
            usage: gpu::TextureUsages::RENDER_ATTACHMENT | extra,
            view_formats: &[],
        })
    };
    let color_image = texture(COLOR, gpu::TextureUsages::COPY_SRC);
    let depth_image = texture(workload::DEPTH, gpu::TextureUsages::empty());
    let color = color_image.create_view(&Default::default());
    let depth = depth_image.create_view(&Default::default());
    let queries = timestamps.then(|| {
        device.create_query_set(&gpu::QuerySetDescriptor {
            label: Some("measured frames"),
            ty: gpu::QueryType::Timestamp,
            count: FRAMES * 2,
        })
    });
    let mut cpu = Vec::with_capacity(FRAMES as usize);
    let mut batches = Vec::with_capacity((FRAMES / QUEUED) as usize);
    let mut batch = Instant::now();
    for step in 0..WARMUP + FRAMES {
        let start = Instant::now();
        workload.update_scene(&queue, step as f32 * 0.05, 0., 0., false);
        let mut commands = device.create_command_encoder(&Default::default());
        workload.encode(
            &mut commands,
            &color,
            &depth,
            step.checked_sub(WARMUP)
                .and_then(|frame| queries.as_ref().map(|q| (q, frame * 2))),
        );
        let submission = queue.submit([commands.finish()]);
        if step >= WARMUP {
            cpu.push(milliseconds(start.elapsed()));
        }
        if (step + 1) % QUEUED == 0 {
            wait(&device, Some(submission))?;
            if step >= WARMUP {
                batches.push(milliseconds(batch.elapsed()) / f64::from(QUEUED));
            }
            batch = Instant::now();
        }
    }

    let gpu = if let Some(queries) = queries {
        let (ticks, period_ms) = gpu_buffer::resolve(&device, &queue, &queries, FRAMES * 2)?;
        // The offscreen reference requires strictly increasing timestamp pairs.
        let values = ticks
            .as_chunks::<2>()
            .0
            .iter()
            .map(|[start, end]| {
                end.checked_sub(*start)
                    .filter(|&ticks| ticks > 0)
                    .map(|ticks| ticks as f64 * period_ms)
            })
            .collect::<Option<Vec<_>>>()
            .context("non-increasing or missing GPU timestamps")?;
        Some(summary(values))
    } else {
        None
    };

    // Exercise presentation output after measuring; do not map a render target each frame.
    let readback = gpu_buffer::buffer(
        &device,
        u64::from(COPY_ROW) * u64::from(HEIGHT),
        gpu::BufferUsages::COPY_DST | gpu::BufferUsages::MAP_READ,
    );
    let mut commands = device.create_command_encoder(&Default::default());
    commands.copy_texture_to_buffer(
        color_image.as_image_copy(),
        gpu::TexelCopyBufferInfo {
            buffer: &readback,
            layout: gpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(COPY_ROW),
                rows_per_image: Some(HEIGHT),
            },
        },
        extent,
    );
    queue.submit([commands.finish()]);
    let [background, terrain, marker] =
        gpu_buffer::read(&device, &readback, "offscreen", |mapped| {
            let mut colors = [0u32; 3];
            for row in mapped.as_chunks::<{ COPY_ROW as usize }>().0 {
                for px in row[..(WIDTH * 4) as usize].as_chunks::<4>().0 {
                    if px[..3] == [0, 0, 0] {
                        colors[0] += 1;
                    } else if px[1] > 100 && px[0] < 150 {
                        colors[1] += 1;
                    } else if px[..3] == [255, 64, 20] {
                        colors[2] += 1;
                    }
                }
            }
            colors
        })?;
    // The marker projects to about 32,660 pixels without depth rejection.
    // Require it to be both visible and materially occluded.
    ensure!(
        background > 0 && terrain > 1000 && (100..30_000).contains(&marker),
        "unexpected readback: {background} background, {terrain} terrain, {marker} marker pixels"
    );
    println!(
        "{}",
        serde_json::to_string_pretty(&json!({
            "profile": "direct-wgpu-offscreen-v1",
            "adapter": info.name, "backend": format!("{:?}", info.backend), "driver": info.driver_info,
            "resolution": [WIDTH, HEIGHT], "warmup": WARMUP, "frames": FRAMES, "queue_batch_size": QUEUED,
            "cpu_encode_submit_ms": summary(cpu), "gpu_compute_through_marker_ms": gpu,
            "batch_completion_amortized_ms": summary(batches),
            "requested_resident_workload_bytes": workload::VERTEX_BYTES + workload::INDEX_BYTES + workload::UPDATE_BYTES + u64::from(WIDTH) * u64::from(HEIGHT) * 8,
            "initial_index_upload_bytes": workload::INDEX_BYTES,
            "upload_bytes_per_frame": workload::UPDATE_BYTES,
            "final_pixels": { "background": background, "terrain": terrain, "marker": marker }
        }))?
    );
    Ok(())
}

fn wait(device: &gpu::Device, submission_index: Option<gpu::SubmissionIndex>) -> Result<()> {
    device.poll(gpu::PollType::Wait {
        submission_index,
        timeout: Some(TIMEOUT),
    })?;
    Ok(())
}

fn milliseconds(duration: Duration) -> f64 {
    duration.as_secs_f64() * 1000.0
}

#[test]
fn nearest_rank_percentiles_are_not_means() {
    assert_eq!(
        summary((1..=100).rev().map(f64::from).collect()),
        json!({"p50": 50.0, "p95": 95.0, "p99": 99.0, "worst": 100.0})
    );
}
