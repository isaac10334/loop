use wgpu::{self as gpu, util::DeviceExt};

const GRID: u32 = 192;
const VERTEX_STRIDE: u64 = 32;
pub const VERTEX_BYTES: u64 = (GRID * GRID) as u64 * VERTEX_STRIDE;
pub const INDEX_COUNT: u32 = (GRID - 1) * (GRID - 1) * 6;
pub const INDEX_BYTES: u64 = INDEX_COUNT as u64 * 4;
pub const UPDATE_BYTES: u64 = 16;
pub const DEPTH: gpu::TextureFormat = gpu::TextureFormat::Depth32Float;

/// Shader-specific choices; the direct benchmark has a fixed, unbound marker.
pub struct Profile {
    pub shader: &'static str,
    pub marker_uniform: bool,
    pub clear: gpu::Color,
}

pub struct Workload {
    compute: gpu::ComputePipeline,
    compute_bindings: gpu::BindGroup,
    terrain: gpu::RenderPipeline,
    marker: gpu::RenderPipeline,
    marker_bindings: Option<gpu::BindGroup>,
    clear: gpu::Color,
    vertices: gpu::Buffer,
    indices: gpu::Buffer,
    scene: gpu::Buffer,
}

impl Workload {
    pub fn new(device: &gpu::Device, color: gpu::TextureFormat, profile: Profile) -> Self {
        let shader = device.create_shader_module(gpu::ShaderModuleDescriptor {
            label: Some("loop game scene workload"),
            source: gpu::ShaderSource::Wgsl(profile.shader.into()),
        });
        let vertices = device.create_buffer(&gpu::BufferDescriptor {
            label: Some("resident compute output / vertices"),
            size: VERTEX_BYTES,
            usage: gpu::BufferUsages::VERTEX | gpu::BufferUsages::STORAGE,
            mapped_at_creation: false,
        });
        let indices = device.create_buffer_init(&gpu::util::BufferInitDescriptor {
            label: Some("resident static indices"),
            contents: bytemuck::cast_slice(&grid_indices()),
            usage: gpu::BufferUsages::INDEX,
        });
        let scene = device.create_buffer(&gpu::BufferDescriptor {
            label: Some("per-frame scene uniform"),
            size: UPDATE_BYTES,
            usage: gpu::BufferUsages::UNIFORM | gpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let compute = device.create_compute_pipeline(&gpu::ComputePipelineDescriptor {
            label: Some("update chunk vertices"),
            layout: None,
            module: &shader,
            entry_point: Some("terrain_compute"),
            compilation_options: Default::default(),
            cache: None,
        });
        let compute_bindings = device.create_bind_group(&gpu::BindGroupDescriptor {
            label: Some("update bindings"),
            layout: &compute.get_bind_group_layout(0),
            entries: &[
                gpu::BindGroupEntry {
                    binding: 0,
                    resource: vertices.as_entire_binding(),
                },
                gpu::BindGroupEntry {
                    binding: 1,
                    resource: scene.as_entire_binding(),
                },
            ],
        });
        let formats = [Some(gpu::ColorTargetState {
            format: color,
            blend: None,
            write_mask: gpu::ColorWrites::ALL,
        })];
        let terrain_layout = [Some(gpu::VertexBufferLayout {
            array_stride: VERTEX_STRIDE,
            step_mode: gpu::VertexStepMode::Vertex,
            attributes: &gpu::vertex_attr_array![0 => Float32x4, 1 => Float32x4],
        })];
        let pipeline = |entry, buffers, write_depth| {
            device.create_render_pipeline(&gpu::RenderPipelineDescriptor {
                label: Some(entry),
                layout: None,
                vertex: gpu::VertexState {
                    module: &shader,
                    entry_point: Some(entry),
                    compilation_options: Default::default(),
                    buffers,
                },
                primitive: Default::default(),
                depth_stencil: Some(gpu::DepthStencilState {
                    format: DEPTH,
                    depth_write_enabled: Some(write_depth),
                    depth_compare: Some(gpu::CompareFunction::Less),
                    stencil: Default::default(),
                    bias: Default::default(),
                }),
                multisample: Default::default(),
                fragment: Some(gpu::FragmentState {
                    module: &shader,
                    entry_point: Some("shade"),
                    compilation_options: Default::default(),
                    targets: &formats,
                }),
                multiview_mask: None,
                cache: None,
            })
        };
        let terrain = pipeline("terrain_vs", &terrain_layout, true);
        let marker = pipeline("marker_vs", &[], false);
        let marker_bindings = profile.marker_uniform.then(|| {
            device.create_bind_group(&gpu::BindGroupDescriptor {
                label: Some("marker uniform bindings"),
                layout: &marker.get_bind_group_layout(0),
                entries: &[gpu::BindGroupEntry {
                    binding: 0,
                    resource: scene.as_entire_binding(),
                }],
            })
        });
        Self {
            clear: profile.clear,
            compute,
            compute_bindings,
            terrain,
            marker,
            marker_bindings,
            vertices,
            indices,
            scene,
        }
    }

    pub fn update_scene(
        &self,
        queue: &gpu::Queue,
        time: f32,
        marker_offset: f32,
        speed: f32,
        paused: bool,
    ) {
        let data = [time, marker_offset, speed, if paused { 1.0 } else { 0.0 }];
        queue.write_buffer(&self.scene, 0, bytemuck::bytes_of(&data));
    }

    pub fn encode(
        &self,
        encoder: &mut gpu::CommandEncoder,
        color: &gpu::TextureView,
        depth: &gpu::TextureView,
        timing: Option<(&gpu::QuerySet, u32)>,
    ) {
        {
            let mut pass = encoder.begin_compute_pass(&gpu::ComputePassDescriptor {
                label: Some("update chunk"),
                timestamp_writes: timing.map(|(query_set, start)| {
                    gpu::ComputePassTimestampWrites {
                        query_set,
                        beginning_of_pass_write_index: Some(start),
                        end_of_pass_write_index: None,
                    }
                }),
            });
            pass.set_pipeline(&self.compute);
            pass.set_bind_group(0, &self.compute_bindings, &[]);
            pass.dispatch_workgroups(GRID / 8, GRID / 8, 1);
        }
        for marker in [false, true] {
            let mut pass = encoder.begin_render_pass(&gpu::RenderPassDescriptor {
                label: Some(if marker { "marker" } else { "chunk" }),
                color_attachments: &[Some(gpu::RenderPassColorAttachment {
                    view: color,
                    depth_slice: None,
                    resolve_target: None,
                    ops: gpu::Operations {
                        load: if marker {
                            gpu::LoadOp::Load
                        } else {
                            gpu::LoadOp::Clear(self.clear)
                        },
                        store: gpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: Some(gpu::RenderPassDepthStencilAttachment {
                    view: depth,
                    depth_ops: Some(gpu::Operations {
                        load: if marker {
                            gpu::LoadOp::Load
                        } else {
                            gpu::LoadOp::Clear(1.0)
                        },
                        store: if marker {
                            gpu::StoreOp::Discard
                        } else {
                            gpu::StoreOp::Store
                        },
                    }),
                    stencil_ops: None,
                }),
                timestamp_writes: timing.filter(|_| marker).map(|(query_set, start)| {
                    gpu::RenderPassTimestampWrites {
                        query_set,
                        beginning_of_pass_write_index: None,
                        end_of_pass_write_index: Some(start + 1),
                    }
                }),
                ..Default::default()
            });
            if marker {
                pass.set_pipeline(&self.marker);
                if let Some(bindings) = &self.marker_bindings {
                    pass.set_bind_group(0, bindings, &[]);
                }
                pass.draw(0..3, 0..1);
            } else {
                pass.set_pipeline(&self.terrain);
                pass.set_vertex_buffer(0, self.vertices.slice(..));
                pass.set_index_buffer(self.indices.slice(..), gpu::IndexFormat::Uint32);
                pass.draw_indexed(0..INDEX_COUNT, 0, 0..1);
            }
        }
    }
}

fn grid_indices() -> Vec<u32> {
    (0..GRID - 1)
        .flat_map(|y| {
            (0..GRID - 1).flat_map(move |x| {
                let i = y * GRID + x;
                [i, i + 1, i + GRID, i + 1, i + GRID + 1, i + GRID]
            })
        })
        .collect()
}

#[test]
fn grid_addresses_the_whole_mesh() {
    let indices = grid_indices();
    assert_eq!(indices.len(), INDEX_COUNT as usize);
    assert_eq!(indices.iter().copied().max(), Some(GRID * GRID - 1));
}
