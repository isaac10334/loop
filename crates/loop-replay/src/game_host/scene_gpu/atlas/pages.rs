//! Fixed page topology and host-owned pipeline. No shader input from the guest.
use gpu::util::DeviceExt;
use std::ops::Range;
use wgpu as gpu;

pub const MAX_SLOTS: u32 = 64;
pub const VERTICES_PER_SLOT: u32 = 33 * 33 + 4 * 33 * 2;
pub const VERTEX_STRIDE: u64 = 36;
const RECORD_BYTES: u64 = 64;

/// All inputs are prevalidated by the host, including unique slots in each batch.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Page {
    pub slot: u32,
    pub cells: u32, // 8, 16, or 32
    pub origin: [f32; 2],
    pub extent: f32,
    pub base_height: f32,
    pub amplitude: f32,
    pub moisture: f32,
    pub rgb: [f32; 3],
}

pub struct Pages {
    vertices: gpu::Buffer,
    indices: gpu::Buffer,
    records: gpu::Buffer,
    compute: gpu::ComputePipeline,
    pipeline_creations: u32,
    bindings: gpu::BindGroup,
    slots: u32,
}

impl Pages {
    /// Fits the default wgpu device limits, including storage binding size.
    pub fn new(device: &gpu::Device, slots: u32) -> Self {
        assert!((1..=MAX_SLOTS).contains(&slots));
        let vertices = device.create_buffer(&gpu::BufferDescriptor {
            label: Some("field resident vertex atlas"),
            size: u64::from(slots * VERTICES_PER_SLOT) * VERTEX_STRIDE,
            usage: gpu::BufferUsages::STORAGE
                | gpu::BufferUsages::VERTEX
                | gpu::BufferUsages::COPY_SRC,
            mapped_at_creation: false,
        });
        let records = device.create_buffer(&gpu::BufferDescriptor {
            label: Some("dirty page records"),
            size: u64::from(MAX_SLOTS) * RECORD_BYTES,
            usage: gpu::BufferUsages::STORAGE | gpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let index_data = grid_indices();
        let indices = device.create_buffer_init(&gpu::util::BufferInitDescriptor {
            label: Some("shared page grid indices"),
            contents: bytemuck::cast_slice(&index_data),
            usage: gpu::BufferUsages::INDEX,
        });
        let shader = device.create_shader_module(gpu::ShaderModuleDescriptor {
            label: Some("trusted page field"),
            // Freeze field-v1 at build time for offline replay. Never resolve
            // shader paths from a legacy guest or checkpoint.
            source: gpu::ShaderSource::Wgsl(
                include_str!(concat!(
                    env!("CARGO_MANIFEST_DIR"),
                    "/../../examples/spillway/pages.wgsl"
                ))
                .into(),
            ),
        });
        let compute = device.create_compute_pipeline(&gpu::ComputePipelineDescriptor {
            label: Some("generate dirty pages"),
            layout: None,
            module: &shader,
            entry_point: Some("generate"),
            compilation_options: Default::default(),
            cache: None,
        });
        let bindings = device.create_bind_group(&gpu::BindGroupDescriptor {
            label: Some("page field bindings"),
            layout: &compute.get_bind_group_layout(0),
            entries: &[
                gpu::BindGroupEntry {
                    binding: 0,
                    resource: records.as_entire_binding(),
                },
                gpu::BindGroupEntry {
                    binding: 1,
                    resource: vertices.as_entire_binding(),
                },
            ],
        });
        Self {
            vertices,
            indices,
            records,
            compute,
            pipeline_creations: 1,
            bindings,
            slots,
        }
    }

    pub fn take_pipeline_creations(&mut self) -> u32 {
        std::mem::take(&mut self.pipeline_creations)
    }

    /// One dirty batch per queue submission: upload, encode, then submit before next upload.
    /// Do not draw an ungenerated or retired slot. Only the supplied page rows are uploaded.
    pub fn encode_dirty(
        &self,
        queue: &gpu::Queue,
        encoder: &mut gpu::CommandEncoder,
        dirty: &[Page],
        stamp: Option<(&gpu::QuerySet, u32)>,
    ) {
        if dirty.is_empty() {
            return;
        }
        assert!(dirty.len() <= MAX_SLOTS as usize);
        let mut seen = 0u64;
        // Bounded stack scratch avoids a per-edit staging allocation.
        let mut packed = [0u8; MAX_SLOTS as usize * RECORD_BYTES as usize];
        let bytes = &mut packed[..dirty.len() * RECORD_BYTES as usize];
        let mut output = bytes.as_chunks_mut::<4>().0.iter_mut();
        for p in dirty {
            assert!(p.slot < self.slots && matches!(p.cells, 8 | 16 | 32));
            let bit = 1u64 << p.slot;
            assert_eq!(seen & bit, 0, "duplicate dirty slot");
            seen |= bit;
            for f in [
                p.origin[0],
                p.origin[1],
                p.extent,
                p.base_height,
                p.amplitude,
                p.moisture,
                0.0,
                0.0,
                p.rgb[0],
                p.rgb[1],
                p.rgb[2],
                0.0,
            ] {
                *output.next().unwrap() = f.to_le_bytes();
            }
            for u in [p.cells, p.slot, 0, 0] {
                *output.next().unwrap() = u.to_le_bytes();
            }
        }
        debug_assert!(output.next().is_none());
        queue.write_buffer(&self.records, 0, bytes);
        let mut pass = encoder.begin_compute_pass(&gpu::ComputePassDescriptor {
            label: Some("dirty field pages"),
            timestamp_writes: stamp.map(|(query_set, i)| gpu::ComputePassTimestampWrites {
                query_set,
                beginning_of_pass_write_index: Some(i),
                end_of_pass_write_index: Some(i + 1),
            }),
        });
        pass.set_pipeline(&self.compute);
        pass.set_bind_group(0, &self.bindings, &[]);
        pass.dispatch_workgroups(VERTICES_PER_SLOT.div_ceil(64), dirty.len() as u32, 1);
    }

    pub fn retained_bytes(&self) -> usize {
        (self.vertices.size() + self.indices.size() + self.records.size()) as usize
    }
    pub fn static_bytes(&self) -> usize {
        self.indices.size() as usize
    }
    pub fn copy_center(
        &self,
        encoder: &mut gpu::CommandEncoder,
        p: &Page,
        target: &gpu::Buffer,
        offset: u64,
    ) {
        let vertex = p.slot * VERTICES_PER_SLOT + (p.cells / 2) * (p.cells + 2);
        encoder.copy_buffer_to_buffer(
            &self.vertices,
            u64::from(vertex) * VERTEX_STRIDE,
            target,
            offset,
            VERTEX_STRIDE,
        );
    }
    /// Call within the existing mesh render pass, after binding its mesh pipeline and camera.
    /// `active` is host-owned metadata for generated pages; it need not equal the dirty batch.
    pub fn draw<'a>(&'a self, pass: &mut gpu::RenderPass<'a>, active: &[Page]) {
        pass.set_vertex_buffer(0, self.vertices.slice(..));
        pass.set_index_buffer(self.indices.slice(..), gpu::IndexFormat::Uint32);
        for p in active {
            assert!(p.slot < self.slots);
            pass.draw_indexed(
                index_range(p.cells),
                (p.slot * VERTICES_PER_SLOT) as i32,
                0..1,
            );
        }
    }
}

fn grid_indices() -> Vec<u32> {
    let mut out = Vec::new();
    for n in [8u32, 16, 32] {
        for z in 0..n {
            for x in 0..n {
                let a = z * (n + 1) + x;
                let (b, c, d) = (a + 1, a + n + 1, a + n + 2);
                out.extend_from_slice(&[a, c, b, b, c, d]);
            }
        }
        for side in 0..4 {
            for i in 0..n {
                let a = (n + 1) * (n + 1) + side * 2 * (n + 1) + i * 2;
                out.extend_from_slice(&[a, a + 2, a + 1, a + 2, a + 3, a + 1]);
            }
        }
    }
    out
}

fn index_range(cells: u32) -> Range<u32> {
    match cells {
        8 => 0..576,
        16 => 576..2496,
        32 => 2496..9408,
        _ => panic!("invalid resolution"),
    }
}

/// Analytic CPU oracle, equivalent field and RGB convention; compare floats with tolerance.
pub fn oracle(p: &Page, x_index: u32, z_index: u32) -> [f32; 9] {
    assert!(matches!(p.cells, 8 | 16 | 32) && x_index <= p.cells && z_index <= p.cells);
    let x = p.origin[0] + p.extent * x_index as f32 / p.cells as f32;
    let z = p.origin[1] + p.extent * z_index as f32 / p.cells as f32;
    let (sx, cx) = (x * 0.1).sin_cos();
    let (sz, cz) = (z * 0.1).sin_cos();
    let y = p.base_height + p.amplitude * sx * cz;
    let dx = p.amplitude * 0.1 * cx * cz;
    let dz = -p.amplitude * 0.1 * sx * sz;
    let inv = 1.0 / (dx * dx + 1.0 + dz * dz).sqrt();
    let m = p.moisture.clamp(0.0, 1.0);
    let c = |i: usize, water: f32| p.rgb[i] * (1.0 - m) + water * m;
    [
        x,
        y,
        z,
        -dx * inv,
        inv,
        -dz * inv,
        c(0, 0.03),
        c(1, 0.23),
        c(2, 0.38),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolution_ranges_and_flat_oracle() {
        assert_eq!(index_range(8), 0..576);
        assert_eq!(index_range(16), 576..2496);
        assert_eq!(index_range(32), 2496..9408);
        let p = Page {
            slot: 63,
            cells: 8,
            origin: [4.0, -2.0],
            extent: 8.0,
            base_height: 3.0,
            amplitude: 0.0,
            moisture: 0.0,
            rgb: [0.2, 0.4, 0.6],
        };
        assert_eq!(
            oracle(&p, 8, 8),
            [12.0, 3.0, 6.0, 0.0, 1.0, 0.0, 0.2, 0.4, 0.6]
        );
    }

    #[test]
    fn skirt_indices_cover_each_resolution() {
        let indices = grid_indices();
        assert_eq!(indices.len(), 9408);
        assert_eq!(VERTICES_PER_SLOT, 1353);
        assert_eq!(VERTEX_STRIDE, 36);
        for n in [8u32, 16, 32] {
            let r = index_range(n);
            assert_eq!(r.end - r.start, 6 * n * n + 24 * n);
            let slice = &indices[r.start as usize..r.end as usize];
            assert!(slice.iter().all(|&i| i < VERTICES_PER_SLOT));
            assert_eq!(
                *slice.iter().max().unwrap(),
                (n + 1) * (n + 1) + 8 * (n + 1) - 1
            );
            let a = (n + 1) * (n + 1);
            assert_eq!(
                &slice[(6 * n * n) as usize..(6 * n * n + 6) as usize],
                &[a, a + 2, a + 1, a + 2, a + 3, a + 1]
            );
        }
    }

    #[test]
    fn oracle_normal_matches_height_derivative() {
        let p = Page {
            slot: 0,
            cells: 32,
            origin: [0.0, 0.0],
            extent: 16.0,
            base_height: 1.0,
            amplitude: 2.0,
            moisture: 1.0,
            rgb: [0.8, 0.4, 0.2],
        };
        let v = oracle(&p, 4, 9);
        let x = v[0];
        let z = v[2];
        let epsilon = 0.001f32;
        let height =
            |x: f32, z: f32| p.base_height + p.amplitude * (x * 0.1).sin() * (z * 0.1).cos();
        let dx = (height(x + epsilon, z) - height(x - epsilon, z)) / (2.0 * epsilon);
        let dz = (height(x, z + epsilon) - height(x, z - epsilon)) / (2.0 * epsilon);
        assert!((v[3] / v[4] + dx).abs() < 0.0002);
        assert!((v[5] / v[4] + dz).abs() < 0.0002);
        assert_eq!(&v[6..9], &[0.03, 0.23, 0.38]);
    }
}
