//! Bounded synchronous buffer mapping and timestamp readback for native wgpu.
use anyhow::{Context, Result};
use std::{sync::mpsc, time::Duration};
use wgpu as gpu;

pub(super) fn buffer(device: &gpu::Device, size: u64, usage: gpu::BufferUsages) -> gpu::Buffer {
    device.create_buffer(&gpu::BufferDescriptor {
        label: None,
        size,
        usage,
        mapped_at_creation: false,
    })
}

pub(super) fn resolve(
    device: &gpu::Device,
    queue: &gpu::Queue,
    queries: &gpu::QuerySet,
    count: u32,
) -> Result<(Vec<u64>, f64)> {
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
    let timestamps = read(device, &readback, "timestamp", |mapped| {
        mapped
            .as_chunks::<8>()
            .0
            .iter()
            .map(|bytes| u64::from_le_bytes(*bytes))
            .collect::<Vec<_>>()
    })?;
    Ok((timestamps, period_ms))
}

pub(super) fn read<T>(
    device: &gpu::Device,
    buffer: &gpu::Buffer,
    label: &str,
    f: impl FnOnce(&[u8]) -> T,
) -> Result<T> {
    const TIMEOUT: Duration = Duration::from_secs(10);
    let slice = buffer.slice(..);
    let (tx, rx) = mpsc::channel();
    slice.map_async(gpu::MapMode::Read, move |res| {
        let _ = tx.send(res);
    });
    device
        .poll(gpu::PollType::Wait {
            submission_index: None,
            timeout: Some(TIMEOUT),
        })
        .with_context(|| format!("wait for {label} readback"))?;
    rx.recv_timeout(TIMEOUT)
        .with_context(|| format!("{label} readback channel closed"))?
        .with_context(|| format!("map {label} buffer"))?;
    let mapped = slice
        .get_mapped_range()
        .with_context(|| format!("get mapped {label} range"))?;
    let result = f(&mapped);
    drop(mapped);
    buffer.unmap();
    Ok(result)
}
