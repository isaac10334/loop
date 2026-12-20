//! Resident stream buffers. All geometry and dirty ranges are validated upstream.
use super::{Upload, scene};
use std::ops::Range;
use wgpu as gpu;

struct Buffer {
    gpu: gpu::Buffer,
    capacity: usize,
}

pub(super) struct StreamGpu {
    pipeline: gpu::RenderPipeline,
    position: Option<Buffer>,
    color: Option<Buffer>,
    index: Option<Buffer>,
    placement: Option<Buffer>,
    epoch: Option<u64>,
    revision: Option<u64>,
    draws: Vec<Range<u32>>,
}

impl StreamGpu {
    pub(super) fn new(
        device: &gpu::Device,
        shader: &gpu::ShaderModule,
        layout: &gpu::PipelineLayout,
        format: gpu::TextureFormat,
    ) -> Self {
        let p = gpu::vertex_attr_array![0 => Float32x3, 1 => Float32x3];
        let c = gpu::vertex_attr_array![2 => Float32x3];
        let t =
            gpu::vertex_attr_array![3 => Float32x3, 4 => Float32x3, 5 => Float32x3, 6 => Float32x3];
        let buffers = [
            Some(gpu::VertexBufferLayout {
                array_stride: 24,
                step_mode: gpu::VertexStepMode::Vertex,
                attributes: &p,
            }),
            Some(gpu::VertexBufferLayout {
                array_stride: 12,
                step_mode: gpu::VertexStepMode::Vertex,
                attributes: &c,
            }),
            Some(gpu::VertexBufferLayout {
                array_stride: 48,
                step_mode: gpu::VertexStepMode::Instance,
                attributes: &t,
            }),
        ];
        let targets = [Some(gpu::ColorTargetState {
            format,
            blend: None,
            write_mask: gpu::ColorWrites::ALL,
        })];
        let pipeline = device.create_render_pipeline(&gpu::RenderPipelineDescriptor {
            label: Some("resident stream triangles"),
            layout: Some(layout),
            vertex: gpu::VertexState {
                module: shader,
                entry_point: Some("stream_vs"),
                compilation_options: Default::default(),
                buffers: &buffers,
            },
            primitive: gpu::PrimitiveState {
                cull_mode: None,
                ..Default::default()
            },
            depth_stencil: Some(gpu::DepthStencilState {
                format: super::DEPTH,
                depth_write_enabled: Some(true),
                depth_compare: Some(gpu::CompareFunction::Less),
                stencil: Default::default(),
                bias: Default::default(),
            }),
            multisample: Default::default(),
            fragment: Some(gpu::FragmentState {
                module: shader,
                entry_point: Some("mesh_fs"),
                compilation_options: Default::default(),
                targets: &targets,
            }),
            multiview_mask: None,
            cache: None,
        });
        Self {
            pipeline,
            position: None,
            color: None,
            index: None,
            placement: None,
            epoch: None,
            revision: None,
            draws: Vec::new(),
        }
    }

    pub(super) fn clear(&mut self) {
        self.epoch = None;
        self.revision = None;
        self.draws.clear();
        self.position = None;
        self.color = None;
        self.index = None;
        self.placement = None;
    }
    pub(super) fn set(
        &mut self,
        device: &gpu::Device,
        queue: &gpu::Queue,
        stream: &scene::StreamFrame,
        revision: u64,
        out: &mut Upload,
    ) {
        let g = &stream.geometry;
        let rebuild = stream.full
            || self.epoch != Some(stream.epoch)
            || self.revision.is_none()
            || stream.base != self.revision;
        out.full_rebuild = rebuild;
        let (nv, ni, np) = (
            g.mesh.vertices.len(),
            g.mesh.indices.len(),
            g.placements.len(),
        );
        let grow_p = ensure(
            device,
            &mut self.position,
            nv * 24,
            gpu::BufferUsages::VERTEX,
            "stream positions",
        );
        let grow_c = ensure(
            device,
            &mut self.color,
            nv * 12,
            gpu::BufferUsages::VERTEX,
            "stream colors",
        );
        let grow_i = ensure(
            device,
            &mut self.index,
            ni * 4,
            gpu::BufferUsages::INDEX,
            "stream indices",
        );
        let grow_t = ensure(
            device,
            &mut self.placement,
            np * 48,
            gpu::BufferUsages::VERTEX,
            "stream placements",
        );
        out.geometry_buffers_created += grow_p as usize + grow_c as usize + grow_i as usize;
        out.placement_buffers_created += grow_t as usize;
        let all_v = 0..nv;
        let all_i = 0..ni;
        let all_p = 0..np;
        let pos_ranges = if rebuild || grow_p {
            std::slice::from_ref(&all_v)
        } else {
            &stream.vertices[..]
        };
        for r in pos_ranges {
            for chunk in chunks(r) {
                let packed: Vec<[f32; 6]> = g.mesh.vertices[chunk.clone()]
                    .iter()
                    .map(|v| {
                        [
                            v.position.0,
                            v.position.1,
                            v.position.2,
                            v.normal.0,
                            v.normal.1,
                            v.normal.2,
                        ]
                    })
                    .collect();
                write(
                    queue,
                    self.position.as_ref().unwrap(),
                    chunk.start * 24,
                    bytemuck::cast_slice(&packed),
                    out,
                    Kind::Vertex,
                );
            }
        }
        let color_ranges = if rebuild || grow_c {
            std::slice::from_ref(&all_v)
        } else {
            &stream.vertices[..]
        };
        for r in color_ranges {
            self.write_colors(queue, g, r, out);
        }
        if !rebuild && !grow_c {
            for r in &stream.colors {
                self.write_colors(queue, g, r, out);
            }
        }
        let index_ranges = if rebuild || grow_i {
            std::slice::from_ref(&all_i)
        } else {
            &stream.indices[..]
        };
        for r in index_ranges {
            for chunk in chunks(r) {
                write(
                    queue,
                    self.index.as_ref().unwrap(),
                    chunk.start * 4,
                    bytemuck::cast_slice(&g.mesh.indices[chunk.clone()]),
                    out,
                    Kind::Index,
                );
            }
        }
        let placement_ranges = if rebuild || grow_t {
            std::slice::from_ref(&all_p)
        } else {
            &stream.placements[..]
        };
        for r in placement_ranges {
            for chunk in chunks(r) {
                let packed: Vec<[f32; 12]> = g.placements[chunk.clone()]
                    .iter()
                    .map(|p| {
                        [
                            p.right.0,
                            p.right.1,
                            p.right.2,
                            p.up.0,
                            p.up.1,
                            p.up.2,
                            p.forward.0,
                            p.forward.1,
                            p.forward.2,
                            p.origin.0,
                            p.origin.1,
                            p.origin.2,
                        ]
                    })
                    .collect();
                write(
                    queue,
                    self.placement.as_ref().unwrap(),
                    chunk.start * 48,
                    bytemuck::cast_slice(&packed),
                    out,
                    Kind::Placement,
                );
            }
        }
        self.epoch = Some(stream.epoch);
        self.revision = Some(revision);
        // Retain draw metadata only. Holding the CPU shadow here would force
        // a full Arc copy on the next single-vertex edit.
        if rebuild || !stream.placements.is_empty() || self.draws.len() != np {
            self.draws.clear();
            self.draws
                .extend(g.placements.iter().map(|p| p.first..p.first + p.count));
        }
        out.retained_bytes = self.retained_bytes();
        out.draw_count = g.placements.iter().filter(|p| p.count != 0).count();
    }
    fn write_colors(
        &self,
        queue: &gpu::Queue,
        g: &scene::Geometry,
        range: &Range<usize>,
        out: &mut Upload,
    ) {
        for chunk in chunks(range) {
            let packed: Vec<[f32; 3]> = g.mesh.vertices[chunk.clone()]
                .iter()
                .map(|v| [v.color.0, v.color.1, v.color.2])
                .collect();
            write(
                queue,
                self.color.as_ref().unwrap(),
                chunk.start * 12,
                bytemuck::cast_slice(&packed),
                out,
                Kind::Vertex,
            );
        }
    }
    pub(super) fn retained_bytes(&self) -> usize {
        [&self.position, &self.color, &self.index, &self.placement]
            .into_iter()
            .map(|b| b.as_ref().map_or(0, |b| b.capacity))
            .sum()
    }
    pub(super) fn encode<'a>(&'a self, pass: &mut gpu::RenderPass<'a>) {
        if let (Some(p), Some(c), Some(i), Some(t)) =
            (&self.position, &self.color, &self.index, &self.placement)
        {
            pass.set_pipeline(&self.pipeline);
            pass.set_vertex_buffer(0, p.gpu.slice(..));
            pass.set_vertex_buffer(1, c.gpu.slice(..));
            pass.set_vertex_buffer(2, t.gpu.slice(..));
            pass.set_index_buffer(i.gpu.slice(..), gpu::IndexFormat::Uint32);
            for (n, range) in self.draws.iter().enumerate() {
                pass.draw_indexed(range.clone(), 0, n as u32..n as u32 + 1);
            }
        }
    }
}
fn chunks(r: &Range<usize>) -> impl Iterator<Item = Range<usize>> + '_ {
    (r.start..r.end)
        .step_by(4096)
        .map(|start| start..(start + 4096).min(r.end))
}
fn ensure(
    device: &gpu::Device,
    slot: &mut Option<Buffer>,
    size: usize,
    usage: gpu::BufferUsages,
    label: &str,
) -> bool {
    if size == 0 || slot.as_ref().is_some_and(|b| b.capacity >= size) {
        return false;
    }
    // Validated scene budgets bound the requested size. Clamp geometric rounding to device limit.
    let max = device.limits().max_buffer_size as usize;
    let capacity = size
        .checked_next_power_of_two()
        .unwrap_or(size)
        .min(max)
        .max(size);
    *slot = Some(Buffer {
        gpu: device.create_buffer(&gpu::BufferDescriptor {
            label: Some(label),
            size: capacity as u64,
            usage: usage | gpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        }),
        capacity,
    });
    true
}
enum Kind {
    Vertex,
    Index,
    Placement,
}
fn write(
    queue: &gpu::Queue,
    buffer: &Buffer,
    offset: usize,
    bytes: &[u8],
    out: &mut Upload,
    kind: Kind,
) {
    if bytes.is_empty() {
        return;
    }
    queue.write_buffer(&buffer.gpu, offset as u64, bytes);
    out.buffer_writes += 1;
    match kind {
        Kind::Vertex => out.vertex_bytes += bytes.len(),
        Kind::Index => out.index_bytes += bytes.len(),
        Kind::Placement => out.placement_bytes += bytes.len(),
    }
}
