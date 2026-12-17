//! Synchronous RGBA8 readback of a single owned texture. Never captures the desktop.
use super::workload::DEPTH;
use anyhow::{Context, Result, ensure};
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
    ensure!(
        matches!(
            format,
            gpu::TextureFormat::Rgba8Unorm
                | gpu::TextureFormat::Rgba8UnormSrgb
                | gpu::TextureFormat::Bgra8Unorm
                | gpu::TextureFormat::Bgra8UnormSrgb
        ),
        "E_CAPTURE_FORMAT: expected RGBA8/BGRA8, got {format:?}"
    );
    let mut encoder = device.create_command_encoder(&Default::default());
    let bytes_per_pixel = 4u32;
    let unpadded = width * bytes_per_pixel;
    let align = gpu::COPY_BYTES_PER_ROW_ALIGNMENT;
    let padded = unpadded.div_ceil(align) * align;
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
    let slice = readback.slice(..);
    let (tx, rx) = mpsc::channel();
    slice.map_async(gpu::MapMode::Read, move |res| {
        let _ = tx.send(res);
    });
    device
        .poll(gpu::PollType::Wait {
            submission_index: None,
            timeout: Some(Duration::from_secs(10)),
        })
        .context("wait for screenshot readback")?;
    rx.recv_timeout(Duration::from_secs(10))
        .context("screenshot readback channel closed")?
        .context("map screenshot buffer")?;
    let mapped = slice
        .get_mapped_range()
        .context("get mapped screenshot range")?;
    let is_bgra = matches!(
        format,
        gpu::TextureFormat::Bgra8Unorm | gpu::TextureFormat::Bgra8UnormSrgb
    );
    let mut rgba = Vec::with_capacity((width * height * 4) as usize);
    for row in 0..height as usize {
        let start = row * padded as usize;
        let row_bytes = &mapped[start..start + unpadded as usize];
        if is_bgra {
            for px in row_bytes.as_chunks::<4>().0 {
                rgba.extend_from_slice(&[px[2], px[1], px[0], 255]);
            }
        } else {
            for px in row_bytes.as_chunks::<4>().0 {
                rgba.extend_from_slice(&[px[0], px[1], px[2], 255]);
            }
        }
    }
    drop(mapped);
    readback.unmap();
    Ok(rgba)
}
