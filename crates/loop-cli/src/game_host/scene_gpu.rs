//! Per-viewport authored triangle resources. No guest data or GPU handles escape.
use wgpu::{self as gpu, util::DeviceExt};

mod atlas;
#[path = "scene_gpu_stream.rs"]
mod stream;

use super::{scene, workload::DEPTH};

/// Buffer payloads handed to wgpu, not resident sizes or physical bus traffic.
#[derive(Default, Clone, Copy, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Upload {
    pub vertex_bytes: usize,
    pub index_bytes: usize,
    pub uniform_bytes: usize,
    pub geometry_buffers_created: usize,
    pub placement_bytes: usize,
    pub placement_buffers_created: usize,
    pub buffer_writes: usize,
    pub retained_bytes: usize,
    pub draw_count: usize,
    pub full_rebuild: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub field: Option<atlas::Batch>,
}

pub(crate) struct SceneGpu {
    stream: stream::StreamGpu,
    atlas: Option<atlas::Atlas>,
    stream_active: bool,
    legacy_bytes: usize,
    mesh_pipeline: gpu::RenderPipeline,
    sky_pipeline: gpu::RenderPipeline,
    bindings: gpu::BindGroup,
    uniform: gpu::Buffer,
    vertices: Option<gpu::Buffer>,
    indices: Option<gpu::Buffer>,
    index_count: u32,
    revision: Option<u64>,
    data: [[f32; 4]; 7],
    encode_gamma: f32,
}

impl SceneGpu {
    pub(crate) fn new(device: &gpu::Device, format: gpu::TextureFormat) -> Self {
        let shader = device.create_shader_module(gpu::ShaderModuleDescriptor {
            label: Some("authored scene"),
            source: gpu::ShaderSource::Wgsl(include_str!("scene.wgsl").into()),
        });
        let uniform = device.create_buffer(&gpu::BufferDescriptor {
            label: Some("resident authored camera and lighting"),
            size: 112,
            usage: gpu::BufferUsages::UNIFORM | gpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let bind_layout = device.create_bind_group_layout(&gpu::BindGroupLayoutDescriptor {
            label: Some("authored scene uniforms"),
            entries: &[gpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: gpu::ShaderStages::VERTEX_FRAGMENT,
                ty: gpu::BindingType::Buffer {
                    ty: gpu::BufferBindingType::Uniform,
                    has_dynamic_offset: false,
                    min_binding_size: None,
                },
                count: None,
            }],
        });
        let bindings = device.create_bind_group(&gpu::BindGroupDescriptor {
            label: Some("authored scene bindings"),
            layout: &bind_layout,
            entries: &[gpu::BindGroupEntry {
                binding: 0,
                resource: uniform.as_entire_binding(),
            }],
        });
        let layout = device.create_pipeline_layout(&gpu::PipelineLayoutDescriptor {
            label: Some("authored scene layout"),
            bind_group_layouts: &[Some(&bind_layout)],
            immediate_size: 0,
        });
        let attributes = gpu::vertex_attr_array![0 => Float32x3, 1 => Float32x3, 2 => Float32x3];
        let buffers = [Some(gpu::VertexBufferLayout {
            array_stride: 36,
            step_mode: gpu::VertexStepMode::Vertex,
            attributes: &attributes,
        })];
        let targets = [Some(gpu::ColorTargetState {
            format,
            blend: None,
            write_mask: gpu::ColorWrites::ALL,
        })];
        let pipeline = |sky| {
            device.create_render_pipeline(&gpu::RenderPipelineDescriptor {
                label: Some(if sky {
                    "authored sky"
                } else {
                    "authored triangles"
                }),
                layout: Some(&layout),
                vertex: gpu::VertexState {
                    module: &shader,
                    entry_point: Some(if sky { "sky_vs" } else { "mesh_vs" }),
                    compilation_options: Default::default(),
                    buffers: if sky { &[] } else { &buffers },
                },
                primitive: gpu::PrimitiveState {
                    cull_mode: None,
                    ..Default::default()
                },
                depth_stencil: Some(gpu::DepthStencilState {
                    format: DEPTH,
                    depth_write_enabled: Some(!sky),
                    depth_compare: Some(if sky {
                        gpu::CompareFunction::Always
                    } else {
                        gpu::CompareFunction::Less
                    }),
                    stencil: Default::default(),
                    bias: Default::default(),
                }),
                multisample: Default::default(),
                fragment: Some(gpu::FragmentState {
                    module: &shader,
                    entry_point: Some(if sky { "sky_fs" } else { "mesh_fs" }),
                    compilation_options: Default::default(),
                    targets: &targets,
                }),
                multiview_mask: None,
                cache: None,
            })
        };
        let stream = stream::StreamGpu::new(device, &shader, &layout, format);
        Self {
            stream,
            stream_active: false,
            atlas: None,
            legacy_bytes: 0,
            mesh_pipeline: pipeline(false),
            sky_pipeline: pipeline(true),
            bindings,
            uniform,
            vertices: None,
            indices: None,
            index_count: 0,
            revision: None,
            data: [[0.0; 4]; 7],
            encode_gamma: if format.is_srgb() { 0.0 } else { 1.0 },
        }
    }

    pub(crate) fn set_scene(
        &mut self,
        device: &gpu::Device,
        queue: &gpu::Queue,
        frame: &scene::Frame,
        aspect: f32,
    ) -> Upload {
        self.upload(device, queue, frame, aspect, None)
    }
    pub(super) fn field_summary(
        &self,
        device: &gpu::Device,
        queue: &gpu::Queue,
    ) -> anyhow::Result<Option<serde_json::Value>> {
        self.atlas
            .as_ref()
            .map(|atlas| atlas.probe(device, queue))
            .transpose()
    }
    pub(super) fn upload(
        &mut self,
        device: &gpu::Device,
        queue: &gpu::Queue,
        frame: &scene::Frame,
        aspect: f32,
        stamp: Option<(&gpu::QuerySet, u32)>,
    ) -> Upload {
        let mut upload = Upload::default();
        if frame.field.is_none() {
            self.atlas = None;
        }
        if let Some(field) = &frame.field {
            if self.stream_active {
                self.stream.clear();
                self.stream_active = false;
            }
            self.vertices = None;
            self.indices = None;
            self.index_count = 0;
            self.revision = None;
            self.legacy_bytes = 0;
            self.atlas
                .get_or_insert_with(|| atlas::Atlas::new(device))
                .update(device, queue, field, frame.revision, stamp, &mut upload);
        } else if let Some(stream) = &frame.stream {
            self.stream
                .set(device, queue, stream, frame.revision, &mut upload);
            self.stream_active = true;
            self.vertices = None;
            self.indices = None;
            self.index_count = 0;
            self.legacy_bytes = 0;
            self.revision = None;
        } else {
            if self.stream_active {
                self.stream.clear();
                self.stream_active = false;
                self.revision = None;
            }
            if self.revision != Some(frame.revision) {
                upload.full_rebuild = true;
                self.legacy_bytes = 0;
                self.vertices = None;
                self.indices = None;
                self.index_count = 0;
                if let Some(mesh) = &frame.mesh {
                    // Explicit packing keeps the portable Vertex free of GPU ABI requirements.
                    let packed: Vec<[f32; 9]> = mesh
                        .vertices
                        .iter()
                        .map(|v| {
                            [
                                v.position.0,
                                v.position.1,
                                v.position.2,
                                v.normal.0,
                                v.normal.1,
                                v.normal.2,
                                v.color.0,
                                v.color.1,
                                v.color.2,
                            ]
                        })
                        .collect();
                    self.vertices =
                        Some(device.create_buffer_init(&gpu::util::BufferInitDescriptor {
                            label: Some("resident authored vertices"),
                            contents: bytemuck::cast_slice(&packed),
                            usage: gpu::BufferUsages::VERTEX,
                        }));
                    self.indices =
                        Some(device.create_buffer_init(&gpu::util::BufferInitDescriptor {
                            label: Some("resident authored indices"),
                            contents: bytemuck::cast_slice(&mesh.indices),
                            usage: gpu::BufferUsages::INDEX,
                        }));
                    upload.vertex_bytes = size_of_val(packed.as_slice());
                    upload.index_bytes = size_of_val(mesh.indices.as_slice());
                    upload.geometry_buffers_created = 2;
                    self.legacy_bytes = upload.vertex_bytes + upload.index_bytes;
                    self.index_count = mesh.indices.len() as u32;
                }
                self.revision = Some(frame.revision);
            }
            upload.retained_bytes = self.legacy_bytes;
            upload.draw_count = usize::from(self.vertices.is_some() && self.indices.is_some());
        }
        let distance = 18.0_f32;
        let [eye, right, up, forward] = if let Some(basis) = frame.basis {
            basis.rows(aspect)
        } else {
            let eye = array(frame.camera.eye);
            let delta = sub(array(frame.camera.target), eye);
            // A target specifies direction, not scene scale. Varying the length of
            // an otherwise identical look vector must not change fog or clipping.
            let forward = normalize(delta, [0.0, 0.0, 1.0]);
            let world_up = if forward[1].abs() > 0.999 {
                [0.0, 0.0, 1.0]
            } else {
                [0.0, 1.0, 0.0]
            };
            let right = normalize(cross(world_up, forward), [1.0, 0.0, 0.0]);
            let up = cross(forward, right);
            let tan = (frame.camera.fov_y * 0.5).tan();
            let near = (distance * 0.001).max(0.001);
            let far = (distance * 200.0).max(1000.0);
            [
                [eye[0], eye[1], eye[2], near],
                [right[0], right[1], right[2], tan * aspect],
                [up[0], up[1], up[2], tan],
                [forward[0], forward[1], forward[2], far],
            ]
        };
        self.data = [
            eye,
            right,
            up,
            forward,
            [frame.sun.0, frame.sun.1, frame.sun.2, 0.0],
            [frame.sky.0, frame.sky.1, frame.sky.2, 0.0],
            [
                distance,
                self.encode_gamma,
                f32::from(frame.basis.is_some()),
                0.0,
            ],
        ];
        queue.write_buffer(&self.uniform, 0, bytemuck::cast_slice(&self.data));
        upload.uniform_bytes = size_of_val(&self.data);
        upload.buffer_writes += 1;
        upload
    }

    pub(crate) fn resize(&mut self, queue: &gpu::Queue, aspect: f32) {
        self.data[1][3] = self.data[2][3] * aspect;
        queue.write_buffer(&self.uniform, 0, bytemuck::cast_slice(&self.data));
    }

    pub(crate) fn encode(
        &self,
        encoder: &mut gpu::CommandEncoder,
        color: &gpu::TextureView,
        depth: &gpu::TextureView,
        timing: Option<(&gpu::QuerySet, u32)>,
    ) {
        let mut pass = encoder.begin_render_pass(&gpu::RenderPassDescriptor {
            label: Some("authored scene and sky"),
            color_attachments: &[Some(gpu::RenderPassColorAttachment {
                view: color,
                depth_slice: None,
                resolve_target: None,
                ops: gpu::Operations {
                    load: gpu::LoadOp::Clear(gpu::Color::BLACK),
                    store: gpu::StoreOp::Store,
                },
            })],
            depth_stencil_attachment: Some(gpu::RenderPassDepthStencilAttachment {
                view: depth,
                depth_ops: Some(gpu::Operations {
                    load: gpu::LoadOp::Clear(1.0),
                    store: gpu::StoreOp::Store,
                }),
                stencil_ops: None,
            }),
            timestamp_writes: timing.map(|(query_set, start)| gpu::RenderPassTimestampWrites {
                query_set,
                beginning_of_pass_write_index: Some(start),
                end_of_pass_write_index: Some(start + 1),
            }),
            ..Default::default()
        });
        pass.set_bind_group(0, &self.bindings, &[]);
        pass.set_pipeline(&self.sky_pipeline);
        pass.draw(0..3, 0..1);
        if let Some(atlas) = &self.atlas {
            pass.set_pipeline(&self.mesh_pipeline);
            atlas.draw(&mut pass);
        } else if self.stream_active {
            self.stream.encode(&mut pass);
        } else if let (Some(vertices), Some(indices)) = (&self.vertices, &self.indices) {
            pass.set_pipeline(&self.mesh_pipeline);
            pass.set_vertex_buffer(0, vertices.slice(..));
            pass.set_index_buffer(indices.slice(..), gpu::IndexFormat::Uint32);
            pass.draw_indexed(0..self.index_count, 0, 0..1);
        }
    }
}

fn array(v: (f32, f32, f32)) -> [f32; 3] {
    [v.0, v.1, v.2]
}
fn sub(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
fn dot(a: [f32; 3], b: [f32; 3]) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
fn cross(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}
fn normalize(v: [f32; 3], fallback: [f32; 3]) -> [f32; 3] {
    let len = dot(v, v).sqrt();
    if len > 1e-8 {
        [v[0] / len, v[1] / len, v[2] / len]
    } else {
        fallback
    }
}
