use crate::work::*;
use anyhow::{Result, ensure};
use std::{
    sync::mpsc,
    time::{Duration, Instant},
};
use wgpu::{self as g, util::DeviceExt};

pub struct Gpu {
    pub device: g::Device,
    pub queue: g::Queue,
}

impl Gpu {
    pub fn open() -> Result<Self> {
        let instance = g::Instance::new(g::InstanceDescriptor {
            backends: g::Backends::VULKAN,
            ..g::InstanceDescriptor::new_without_display_handle()
        });
        let adapter = pollster::block_on(instance.request_adapter(&Default::default()))?;
        let timing = g::Features::TIMESTAMP_QUERY | g::Features::TIMESTAMP_QUERY_INSIDE_ENCODERS;
        let (device, queue) = pollster::block_on(adapter.request_device(&g::DeviceDescriptor {
            required_features: if adapter.features().contains(timing) {
                timing
            } else {
                g::Features::empty()
            },
            ..Default::default()
        }))?;
        Ok(Self { device, queue })
    }

    fn buffer(&self, size: u64, usage: g::BufferUsages) -> g::Buffer {
        self.device.create_buffer(&g::BufferDescriptor {
            label: None,
            size,
            usage,
            mapped_at_creation: false,
        })
    }

    pub fn drain(&self) -> Result<()> {
        self.device.poll(g::PollType::Wait {
            submission_index: None,
            timeout: Some(Duration::from_secs(10)),
        })?;
        Ok(())
    }

    fn read(
        &self,
        size: u64,
        blocking: bool,
        encode: impl FnOnce(&mut g::CommandEncoder, &g::Buffer),
    ) -> Result<Vec<u8>> {
        let dst = self.buffer(size, g::BufferUsages::MAP_READ | g::BufferUsages::COPY_DST);
        let mut enc = self.device.create_command_encoder(&Default::default());
        encode(&mut enc, &dst);
        self.queue.submit([enc.finish()]);
        let (tx, rx) = mpsc::channel();
        dst.map_async(g::MapMode::Read, .., move |r| {
            let _ = tx.send(r);
        });
        if blocking {
            self.drain()?;
        }
        let start = Instant::now();
        loop {
            self.device.poll(g::PollType::Poll)?;
            if let Ok(done) = rx.try_recv() {
                done?;
                break;
            }
            ensure!(start.elapsed() < Duration::from_secs(10), "map timeout");
        }
        let out = dst.get_mapped_range(..)?.to_vec();
        dst.unmap();
        Ok(out)
    }
}

// Independent timestamp probe: the public session owns its encoder, so use
// queue markers outside the work, never pretend these are isolated pass times.
pub struct Probe {
    queries: g::QuerySet,
    resolved: g::Buffer,
}
impl Probe {
    pub fn new(gpu: &Gpu) -> Option<Self> {
        gpu.device
            .features()
            .contains(g::Features::TIMESTAMP_QUERY_INSIDE_ENCODERS)
            .then(|| Self {
                queries: gpu.device.create_query_set(&g::QuerySetDescriptor {
                    label: None,
                    ty: g::QueryType::Timestamp,
                    count: 2,
                }),
                resolved: gpu.buffer(
                    16,
                    g::BufferUsages::QUERY_RESOLVE | g::BufferUsages::COPY_SRC,
                ),
            })
    }
    pub fn sample(&self, gpu: &Gpu, submit: impl FnOnce() -> Result<()>) -> Result<f64> {
        let mut before = gpu.device.create_command_encoder(&Default::default());
        before.write_timestamp(&self.queries, 0);
        gpu.queue.submit([before.finish()]);
        submit()?;
        let bytes = gpu.read(16, true, |after, dst| {
            after.write_timestamp(&self.queries, 1);
            after.resolve_query_set(&self.queries, 0..2, &self.resolved, 0);
            after.copy_buffer_to_buffer(&self.resolved, 0, dst, 0, 16);
        })?;
        let [a, b] = *bytes.as_chunks::<8>().0.first_chunk::<2>().unwrap();
        let ticks = u64::from_le_bytes(b)
            .checked_sub(u64::from_le_bytes(a))
            .ok_or_else(|| anyhow::anyhow!("timestamp reversed"))?;
        Ok(ticks as f64 * f64::from(gpu.queue.get_timestamp_period()) / 1000.)
    }
}

pub struct Direct {
    seed: g::Buffer,
    pixels: g::Buffer,
    compute: g::ComputePipeline,
    compute_group: g::BindGroup,
    draw: g::RenderPipeline,
    draw_group: g::BindGroup,
    color: g::Texture,
    view: g::TextureView,
    depth: g::TextureView,
}
impl Direct {
    pub fn new(gpu: &Gpu) -> Self {
        let device = &gpu.device;
        let seed = gpu.buffer(4, g::BufferUsages::UNIFORM | g::BufferUsages::COPY_DST);
        let pixels = gpu.buffer(BYTES, g::BufferUsages::STORAGE | g::BufferUsages::COPY_SRC);
        let texture = |format, usage| {
            device.create_texture(&g::TextureDescriptor {
                size: g::Extent3d {
                    width: W,
                    height: H,
                    depth_or_array_layers: 1,
                },
                format,
                usage,
                label: None,
                dimension: g::TextureDimension::D2,
                mip_level_count: 1,
                sample_count: 1,
                view_formats: &[],
            })
        };
        let usage = g::TextureUsages::RENDER_ATTACHMENT;
        let color = texture(
            g::TextureFormat::Rgba8Unorm,
            usage | g::TextureUsages::COPY_SRC | g::TextureUsages::TEXTURE_BINDING,
        );
        let view = color.create_view(&Default::default());
        let depth = texture(g::TextureFormat::Depth32Float, usage).create_view(&Default::default());
        let module = |code: &'static str| {
            device.create_shader_module(g::ShaderModuleDescriptor {
                label: None,
                source: g::ShaderSource::Wgsl(code.into()),
            })
        };
        let compute = device.create_compute_pipeline(&g::ComputePipelineDescriptor {
            label: None,
            layout: None,
            module: &module(COMPUTE),
            entry_point: Some("fill"),
            compilation_options: Default::default(),
            cache: None,
        });
        let shader = module(DRAW);
        let draw = device.create_render_pipeline(&g::RenderPipelineDescriptor {
            label: None,
            layout: None,
            vertex: g::VertexState {
                module: &shader,
                entry_point: Some("vertex"),
                compilation_options: Default::default(),
                buffers: &[],
            },
            fragment: Some(g::FragmentState {
                module: &shader,
                entry_point: Some("fragment"),
                compilation_options: Default::default(),
                targets: &[Some(color.format().into())],
            }),
            depth_stencil: Some(g::DepthStencilState {
                format: g::TextureFormat::Depth32Float,
                depth_write_enabled: Some(true),
                depth_compare: Some(g::CompareFunction::Less),
                stencil: Default::default(),
                bias: Default::default(),
            }),
            primitive: Default::default(),
            multisample: Default::default(),
            multiview_mask: None,
            cache: None,
        });
        let bind = |layout: &g::BindGroupLayout, buffers: &[&g::Buffer]| {
            device.create_bind_group(&g::BindGroupDescriptor {
                label: None,
                layout,
                entries: &buffers
                    .iter()
                    .enumerate()
                    .map(|(i, b)| g::BindGroupEntry {
                        binding: i as u32,
                        resource: b.as_entire_binding(),
                    })
                    .collect::<Vec<_>>(),
            })
        };
        let compute_group = bind(&compute.get_bind_group_layout(0), &[&seed, &pixels]);
        let draw_group = bind(&draw.get_bind_group_layout(0), &[&pixels]);
        Self {
            seed,
            pixels,
            compute,
            compute_group,
            draw,
            draw_group,
            color,
            view,
            depth,
        }
    }

    pub fn submit(&self, gpu: &Gpu, seed: u32, work: Work) {
        let staging = gpu
            .device
            .create_buffer_init(&g::util::BufferInitDescriptor {
                label: None,
                contents: &seed.to_le_bytes(),
                usage: g::BufferUsages::COPY_SRC,
            });
        let mut encoder = gpu.device.create_command_encoder(&Default::default());
        encoder.copy_buffer_to_buffer(&staging, 0, &self.seed, 0, 4);
        {
            let mut pass = encoder.begin_compute_pass(&Default::default());
            pass.set_pipeline(&self.compute);
            pass.set_bind_group(0, &self.compute_group, &[]);
            pass.dispatch_workgroups(W / 8, H / 8, 1);
        }
        if work.draw() {
            let mut pass = encoder.begin_render_pass(&g::RenderPassDescriptor {
                color_attachments: &[Some(g::RenderPassColorAttachment {
                    view: &self.view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: g::Operations {
                        load: g::LoadOp::Clear(g::Color::TRANSPARENT),
                        store: g::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: Some(g::RenderPassDepthStencilAttachment {
                    view: &self.depth,
                    depth_ops: Some(g::Operations {
                        load: g::LoadOp::Clear(1.),
                        store: g::StoreOp::Store,
                    }),
                    stencil_ops: None,
                }),
                ..Default::default()
            });
            pass.set_pipeline(&self.draw);
            pass.set_bind_group(0, &self.draw_group, &[]);
            pass.draw(0..6, 0..1);
        }
        gpu.queue.submit([encoder.finish()]);
    }
    pub fn read(&self, gpu: &Gpu, work: Work) -> Result<Vec<u8>> {
        gpu.read(work.bytes(), work.capture(), |encoder, dst| {
            if work.capture() {
                encoder.copy_texture_to_buffer(
                    self.color.as_image_copy(),
                    g::TexelCopyBufferInfo {
                        buffer: dst,
                        layout: g::TexelCopyBufferLayout {
                            offset: 0,
                            bytes_per_row: Some(W * 4),
                            rows_per_image: None,
                        },
                    },
                    self.color.size(),
                );
            } else {
                encoder.copy_buffer_to_buffer(&self.pixels, 0, dst, 0, SUMMARY);
            }
        })
    }
}
