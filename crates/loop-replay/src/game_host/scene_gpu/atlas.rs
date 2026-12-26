//! The atlas retains only GPU-produced geometry. The compact, sorted input
//! table in the validated frame is authoritative even after a skipped capture.
use super::{Upload, scene};
use crate::game_host::readback;
use anyhow::{Result, ensure};
use pages::{MAX_SLOTS, Page, Pages, VERTEX_STRIDE, VERTICES_PER_SLOT};
use serde_json::{Value, json};
use std::time::Instant;
use wgpu as gpu;
mod pages;

#[derive(Clone, Copy, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::game_host) struct Batch {
    pub wit_bytes: usize,
    pub descriptor_bytes: usize,
    pub changed_pages: usize,
    pub generated_vertices: u32,
    pub workgroups: u32,
    pub cpu_submit_ns: u64,
    pub compute_pipelines_created: u32,
}

pub(super) struct Atlas {
    pages: Pages,
    active: Vec<Page>,
    epoch: Option<u64>,
    revision: u64,
}
impl Atlas {
    pub(super) fn new(device: &gpu::Device) -> Self {
        Self {
            pages: Pages::new(device, MAX_SLOTS),
            active: vec![],
            epoch: None,
            revision: 0,
        }
    }
    // Only reachable after full host-side transaction validation. Compare with
    // this device's actual resident descriptors, not the previous simulation tick.
    pub(super) fn update(
        &mut self,
        device: &gpu::Device,
        queue: &gpu::Queue,
        table: &scene::FieldFrame,
        revision: u64,
        stamp: Option<(&gpu::QuerySet, u32)>,
        upload: &mut Upload,
    ) {
        let cold = self.epoch.is_none();
        let full = table.full || self.epoch != Some(table.epoch);
        let mut dirty = Vec::new();
        if full || self.revision != revision {
            let mut next = Vec::with_capacity(table.pages.len());
            for input in table.pages.iter() {
                let t = &input.data;
                let page = Page {
                    slot: input.slot,
                    cells: t.cells,
                    origin: [t.origin.0, t.origin.1],
                    extent: t.extent,
                    base_height: t.base_height,
                    amplitude: t.amplitude,
                    moisture: t.moisture,
                    rgb: [t.rgb.0, t.rgb.1, t.rgb.2],
                };
                if full
                    || self
                        .active
                        .binary_search_by_key(&page.slot, |p| p.slot)
                        .map(|i| self.active[i] != page)
                        .unwrap_or(true)
                {
                    dirty.push(page);
                }
                next.push(page);
            }
            self.active = next;
        }
        let mut submit = 0;
        if !dirty.is_empty() {
            let mut encoder = device.create_command_encoder(&Default::default());
            self.pages.encode_dirty(queue, &mut encoder, &dirty, stamp);
            let command = encoder.finish();
            // One ordered queue. Never overwrite the descriptor buffer before
            // submitting the pass that reads it. No CPU wait or staging output.
            let start = Instant::now();
            queue.submit([command]);
            submit = start.elapsed().as_nanos() as u64;
        }
        self.epoch = Some(table.epoch);
        self.revision = revision;
        upload.full_rebuild = full;
        upload.geometry_buffers_created = if cold { 2 } else { 0 };
        upload.index_bytes = if cold { self.pages.static_bytes() } else { 0 };
        upload.buffer_writes = usize::from(cold) + usize::from(!dirty.is_empty());
        upload.retained_bytes = self.pages.retained_bytes();
        upload.draw_count = self.active.len();
        upload.field = Some(Batch {
            wit_bytes: table.wit_bytes,
            descriptor_bytes: dirty.len() * 64,
            changed_pages: dirty.len(),
            workgroups: VERTICES_PER_SLOT.div_ceil(64) * dirty.len() as u32,
            generated_vertices: dirty
                .iter()
                .map(|p| (p.cells + 1).pow(2) + 8 * (p.cells + 1))
                .sum(),
            cpu_submit_ns: submit,
            compute_pipelines_created: self.pages.take_pipeline_creations(),
        });
    }
    pub(super) fn draw<'a>(&'a self, pass: &mut gpu::RenderPass<'a>) {
        self.pages.draw(pass, &self.active);
    }
    // A profiling-only postlude, not part of draw. At most one center vertex
    // per live slot (2,304 bytes total), read via one asynchronous mapping.
    pub(super) fn probe(&self, device: &gpu::Device, queue: &gpu::Queue) -> Result<Value> {
        let start = Instant::now();
        let size = self.active.len() as u64 * VERTEX_STRIDE;
        let mut worst = 0f32;
        let mut samples = Vec::new();
        if size != 0 {
            let buffer = device.create_buffer(&gpu::BufferDescriptor {
                label: Some("field summary"),
                size,
                usage: gpu::BufferUsages::MAP_READ | gpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            let mut encoder = device.create_command_encoder(&Default::default());
            for (i, p) in self.active.iter().enumerate() {
                self.pages
                    .copy_center(&mut encoder, p, &buffer, i as u64 * VERTEX_STRIDE);
            }
            queue.submit([encoder.finish()]);
            readback::read(device, &buffer, "field summary", |bytes| -> Result<()> {
                for (row, p) in bytes.as_chunks::<36>().0.iter().zip(&self.active) {
                    let reference = pages::oracle(p, p.cells / 2, p.cells / 2);
                    let mut got = [0f32; 9];
                    for ((value, expect), chunk) in
                        got.iter_mut().zip(reference).zip(row.as_chunks::<4>().0)
                    {
                        *value = f32::from_le_bytes(*chunk);
                        ensure!(value.is_finite(), "E_FIELD_SAMPLE: nonfinite value");
                        worst = worst.max((*value - expect).abs());
                    }
                    samples.push(json!({"slot":p.slot,"vertex":got}));
                }
                Ok(())
            })??;
        }
        Ok(
            json!({"revision":self.revision,"bytes":size,"samples":samples,"maxAbsoluteError":worst,"elapsedNs":start.elapsed().as_nanos() as u64}),
        )
    }
}
