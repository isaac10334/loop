use super::{Session, Usage, checked};
use anyhow::{Context, Result, ensure};
use std::{
    sync::mpsc::{self, Receiver, TryRecvError},
    time::Duration,
};

pub(super) type Mapping = Receiver<Result<(), wgpu::BufferAsyncError>>;

pub(super) fn map_read(buffer: &wgpu::Buffer, size: u64) -> Mapping {
    let (tx, done) = mpsc::channel();
    buffer.map_async(wgpu::MapMode::Read, ..size, move |result| {
        let _ = tx.send(result);
    });
    done
}

pub(super) struct Pending {
    buffer: wgpu::Buffer,
    done: Mapping,
}

impl Pending {
    fn bytes(self, row: usize, pitch: usize) -> Result<Vec<u8>> {
        let mapped = self.buffer.get_mapped_range(..)?;
        let mut out = Vec::with_capacity(mapped.len() / pitch * row);
        for bytes in mapped.chunks_exact(pitch) {
            out.extend_from_slice(&bytes[..row]);
        }
        drop(mapped);
        self.buffer.unmap();
        Ok(out)
    }
}

impl Session {
    fn read(
        &mut self,
        size: u64,
        encode: impl FnOnce(&mut wgpu::CommandEncoder, &wgpu::Buffer),
    ) -> Result<Pending> {
        self.reserve()?;
        let (buffer, batch) = checked(&self.device, || {
            let buffer = self.device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("readback"),
                size,
                usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            let mut encoder = self.device.create_command_encoder(&Default::default());
            encode(&mut encoder, &buffer);
            (buffer, encoder.finish())
        })?;
        self.enqueue(batch)?;
        let done = checked(&self.device, || map_read(&buffer, size))?;
        self.stats.readback_bytes += size;
        Ok(Pending { buffer, done })
    }

    /// Explicit, blocking capture. Returns unpadded, top-to-bottom linear RGBA8.
    /// Ordinary frame submission never maps or reads device memory back.
    pub fn read_rgba8(&mut self) -> Result<Vec<u8>> {
        ensure!(self.timing.is_none(), "E_GPU_TIMING: capture disabled");
        let row = self.program.width * 4;
        let pitch = row.next_multiple_of(wgpu::COPY_BYTES_PER_ROW_ALIGNMENT);
        let output = self.resources.output.clone();
        let pending = self.read(
            u64::from(pitch) * u64::from(self.program.height),
            |encoder, buffer| {
                encoder.copy_texture_to_buffer(
                    output.as_image_copy(),
                    wgpu::TexelCopyBufferInfo {
                        buffer,
                        layout: wgpu::TexelCopyBufferLayout {
                            offset: 0,
                            bytes_per_row: Some(pitch),
                            rows_per_image: None,
                        },
                    },
                    output.size(),
                );
            },
        )?;
        self.retire(true)?;
        pending.done.recv_timeout(Duration::from_secs(1))??;
        pending.bytes(row as usize, pitch as usize)
    }

    /// Enqueue one bounded buffer snapshot for the host. No second snapshot
    /// until the first is consumed. May block for in-flight capacity, not mapping.
    pub fn request_summary(&mut self, buffer: u32, offset: u64, size: u64) -> Result<()> {
        ensure!(self.summary.is_none(), "summary already pending");
        ensure!(size <= 65536, "summary exceeds 64 KiB");
        self.program.range(buffer, Usage::CopySrc, offset, size)?;
        let src = self.resources.buffers[buffer as usize].clone();
        self.summary = Some(self.read(size, |encoder, dst| {
            encoder.copy_buffer_to_buffer(&src, offset, dst, 0, size)
        })?);
        Ok(())
    }

    /// Poll without waiting. None means the previous request is still pending.
    pub fn poll_summary(&mut self) -> Result<Option<Vec<u8>>> {
        self.device.poll(wgpu::PollType::Poll)?;
        let pending = self.summary.take().context("no summary requested")?;
        match pending.done.try_recv() {
            Ok(result) => {
                result?;
                let size = pending.buffer.size() as usize;
                Ok(Some(pending.bytes(size, size)?))
            }
            Err(TryRecvError::Empty) => {
                self.summary = Some(pending);
                Ok(None)
            }
            Err(e) => Err(e.into()),
        }
    }
}
