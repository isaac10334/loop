//! Synchronous GPU readback. Captures only the supplied texture, never the desktop.
use super::workload::DEPTH;
use anyhow::{Context, Result, bail};
use std::{sync::mpsc, time::Duration};
use wgpu as gpu;

pub(super) fn depth(device: &gpu::Device, [width, height]: [u32; 2]) -> gpu::TextureView {
    device
        .create_texture(&gpu::TextureDescriptor {
            label: Some("viewport depth"),
            size: gpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: gpu::TextureDimension::D2,
            format: DEPTH,
            usage: gpu::TextureUsages::RENDER_ATTACHMENT,
            view_formats: &[],
        })
        .create_view(&Default::default())
}

pub(super) fn rgba(
    device: &gpu::Device,
    queue: &gpu::Queue,
    target: &gpu::Texture,
) -> Result<Vec<u8>> {
    let (format, width, height) = (target.format(), target.width(), target.height());
    let (red, blue) = match format {
        gpu::TextureFormat::Rgba8Unorm | gpu::TextureFormat::Rgba8UnormSrgb => (0, 2),
        gpu::TextureFormat::Bgra8Unorm | gpu::TextureFormat::Bgra8UnormSrgb => (2, 0),
        _ => bail!("E_CAPTURE_FORMAT: expected RGBA8/BGRA8, got {format:?}"),
    };
    let mut encoder = device.create_command_encoder(&Default::default());
    let unpadded = width * 4;
    let padded = unpadded.next_multiple_of(gpu::COPY_BYTES_PER_ROW_ALIGNMENT);
    let readback = device.create_buffer(&gpu::BufferDescriptor {
        label: Some("screenshot readback"),
        size: u64::from(padded) * u64::from(height),
        usage: gpu::BufferUsages::MAP_READ | gpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    });
    encoder.copy_texture_to_buffer(
        gpu::TexelCopyTextureInfo {
            texture: target,
            mip_level: 0,
            origin: gpu::Origin3d::ZERO,
            aspect: gpu::TextureAspect::All,
        },
        gpu::TexelCopyBufferInfo {
            buffer: &readback,
            layout: gpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(padded),
                rows_per_image: Some(height),
            },
        },
        gpu::Extent3d {
            width,
            height,
            depth_or_array_layers: 1,
        },
    );
    queue.submit([encoder.finish()]);
    read(device, &readback, "screenshot", |mapped| {
        let mut rgba = Vec::with_capacity(unpadded as usize * height as usize);
        for row in mapped.chunks_exact(padded as usize) {
            for px in row[..unpadded as usize].as_chunks::<4>().0 {
                rgba.extend_from_slice(&[px[red], px[1], px[blue], 255]);
            }
        }
        rgba
    })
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
