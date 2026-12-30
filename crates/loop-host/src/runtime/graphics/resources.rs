use super::{checked, program::*};
use anyhow::{Context, Result};
use wgpu::{BufferUsages as BU, TextureUsages as TU};

pub(super) const COLOR: wgpu::TextureFormat = wgpu::TextureFormat::Rgba8Unorm;
const SCENE: wgpu::TextureFormat = wgpu::TextureFormat::Rgba16Float;
const DEPTH: wgpu::TextureFormat = wgpu::TextureFormat::Depth32Float;

#[derive(Clone)]
pub(super) struct Resources {
    pub buffers: Vec<wgpu::Buffer>,
    pub(super) textures: Vec<wgpu::TextureView>,
    pub(super) samplers: Vec<wgpu::Sampler>,
    pub output: wgpu::Texture,
    pub color: wgpu::TextureView,
    scene: Option<wgpu::TextureView>,
    pub depth: Option<wgpu::TextureView>,
}

fn texture(
    device: &wgpu::Device,
    [width, height, depth]: [u32; 3],
    format: wgpu::TextureFormat,
    usage: TU,
) -> wgpu::Texture {
    device.create_texture(&wgpu::TextureDescriptor {
        label: None,
        size: wgpu::Extent3d {
            width,
            height,
            depth_or_array_layers: depth,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: if depth > 1 {
            wgpu::TextureDimension::D3
        } else {
            wgpu::TextureDimension::D2
        },
        format,
        usage,
        view_formats: &[],
    })
}

impl Resources {
    pub fn new(device: &wgpu::Device, p: &Program) -> Result<Self> {
        checked(device, || {
            let size = [p.width, p.height, 1];
            let output = texture(
                device,
                size,
                COLOR,
                TU::RENDER_ATTACHMENT | TU::COPY_SRC | TU::TEXTURE_BINDING,
            );
            let color = output.create_view(&Default::default());
            let scene = (p.version == 2).then(|| {
                texture(
                    device,
                    size,
                    SCENE,
                    TU::RENDER_ATTACHMENT | TU::TEXTURE_BINDING,
                )
                .create_view(&Default::default())
            });
            let depth = p.has_depth().then(|| {
                texture(device, size, DEPTH, TU::RENDER_ATTACHMENT).create_view(&Default::default())
            });
            let buffers = p
                .buffers
                .iter()
                .map(|b| {
                    device.create_buffer(&wgpu::BufferDescriptor {
                        label: None,
                        size: b.size,
                        mapped_at_creation: false,
                        usage: b.usage.iter().fold(BU::empty(), |flags, u| {
                            flags
                                | match u {
                                    Usage::Storage => BU::STORAGE,
                                    Usage::Uniform => BU::UNIFORM,
                                    Usage::Indirect => BU::INDIRECT,
                                    Usage::CopySrc => BU::COPY_SRC,
                                    Usage::CopyDst => BU::COPY_DST,
                                }
                        }),
                    })
                })
                .collect();
            let textures = p
                .textures
                .iter()
                .map(|t| {
                    let usage = t.usage.iter().fold(TU::empty(), |flags, u| {
                        flags
                            | match u {
                                TextureUsage::Storage => TU::STORAGE_BINDING,
                                TextureUsage::Sampled => TU::TEXTURE_BINDING,
                            }
                    });
                    texture(device, t.size, COLOR, usage).create_view(&Default::default())
                })
                .collect();
            let samplers = p
                .samplers
                .iter()
                .map(|filter| {
                    let mode = match filter {
                        Filter::Nearest => wgpu::FilterMode::Nearest,
                        Filter::Linear => wgpu::FilterMode::Linear,
                    };
                    device.create_sampler(&wgpu::SamplerDescriptor {
                        mag_filter: mode,
                        min_filter: mode,
                        ..Default::default()
                    })
                })
                .collect();
            Self {
                output,
                color,
                scene,
                depth,
                buffers,
                textures,
                samplers,
            }
        })
        .context("allocate resident GPU resources")
    }

    // Building and encoding a pass must agree on its attachment. The display
    // pass samples the scene, so it can never bind that same view for writing.
    pub(super) fn scene_target(&self, pipeline: &Pipeline) -> Option<&wgpu::TextureView> {
        self.scene.as_ref().filter(|_| !pipeline.reads_scene())
    }

    fn binding(&self, binding: &Binding) -> (wgpu::BindingType, wgpu::BindingResource<'_>) {
        use wgpu::{BindingResource as Resource, BindingType as Type};
        match *binding {
            Binding::Uniform { buffer, .. }
            | Binding::Storage { buffer, .. }
            | Binding::ReadOnlyStorage { buffer, .. } => {
                let b = &self.buffers[buffer as usize];
                let ty = if matches!(binding, Binding::Uniform { .. }) {
                    wgpu::BufferBindingType::Uniform
                } else {
                    wgpu::BufferBindingType::Storage {
                        read_only: matches!(binding, Binding::ReadOnlyStorage { .. }),
                    }
                };
                (
                    Type::Buffer {
                        ty,
                        has_dynamic_offset: false,
                        min_binding_size: wgpu::BufferSize::new(b.size()),
                    },
                    b.as_entire_binding(),
                )
            }
            Binding::Texture { texture, .. } | Binding::StorageTexture { texture, .. } => {
                let view = &self.textures[texture as usize];
                let view_dimension = if view.texture().dimension() == wgpu::TextureDimension::D3 {
                    wgpu::TextureViewDimension::D3
                } else {
                    wgpu::TextureViewDimension::D2
                };
                let ty = if matches!(binding, Binding::Texture { .. }) {
                    Type::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension,
                        multisampled: false,
                    }
                } else {
                    Type::StorageTexture {
                        access: wgpu::StorageTextureAccess::WriteOnly,
                        format: COLOR,
                        view_dimension,
                    }
                };
                (ty, Resource::TextureView(view))
            }
            Binding::SceneColor { .. } => (
                Type::Texture {
                    sample_type: wgpu::TextureSampleType::Float { filterable: true },
                    view_dimension: wgpu::TextureViewDimension::D2,
                    multisampled: false,
                },
                Resource::TextureView(self.scene.as_ref().expect("validated scene binding")),
            ),
            Binding::Sampler { sampler, .. } => (
                Type::Sampler(wgpu::SamplerBindingType::Filtering),
                Resource::Sampler(&self.samplers[sampler as usize]),
            ),
        }
    }
}

pub(super) struct Pass {
    pub group: wgpu::BindGroup,
    pub pipeline: Compiled,
}

pub(super) enum Compiled {
    Compute(wgpu::ComputePipeline),
    Render(wgpu::RenderPipeline, bool),
}

pub(super) fn compile(device: &wgpu::Device, source: &str) -> Result<wgpu::ShaderModule> {
    checked(device, || {
        device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: None,
            source: wgpu::ShaderSource::Wgsl(source.into()),
        })
    })
}

impl Pass {
    pub fn build(
        device: &wgpu::Device,
        r: &Resources,
        p: &Pipeline,
        module: &wgpu::ShaderModule,
    ) -> Result<Self> {
        let visibility = match p {
            Pipeline::Compute { .. } => wgpu::ShaderStages::COMPUTE,
            Pipeline::Render { .. } => wgpu::ShaderStages::VERTEX_FRAGMENT,
        };
        let (layout_entries, entries): (Vec<_>, Vec<_>) = p
            .bindings()
            .iter()
            .map(|b| {
                let (ty, resource) = r.binding(b);
                let binding = b.slot();
                (
                    wgpu::BindGroupLayoutEntry {
                        binding,
                        visibility,
                        ty,
                        count: None,
                    },
                    wgpu::BindGroupEntry { binding, resource },
                )
            })
            .unzip();
        let (group, layout) = checked(device, || {
            let bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                label: None,
                entries: &layout_entries,
            });
            let group = device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: None,
                layout: &bgl,
                entries: &entries,
            });
            let layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: None,
                bind_group_layouts: &[Some(&bgl)],
                immediate_size: 0,
            });
            (group, layout)
        })?;
        let pipeline = checked(device, || match p {
            Pipeline::Compute { entry, .. } => Compiled::Compute(device.create_compute_pipeline(
                &wgpu::ComputePipelineDescriptor {
                    label: None,
                    layout: Some(&layout),
                    module,
                    entry_point: Some(entry),
                    compilation_options: Default::default(),
                    cache: None,
                },
            )),
            Pipeline::Render {
                vertex,
                fragment,
                depth,
                ..
            } => Compiled::Render(
                device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                    label: None,
                    layout: Some(&layout),
                    vertex: wgpu::VertexState {
                        module,
                        entry_point: Some(vertex),
                        compilation_options: Default::default(),
                        buffers: &[],
                    },
                    fragment: Some(wgpu::FragmentState {
                        module,
                        entry_point: Some(fragment),
                        compilation_options: Default::default(),
                        targets: &[Some(
                            r.scene_target(p)
                                .unwrap_or(&r.color)
                                .texture()
                                .format()
                                .into(),
                        )],
                    }),
                    primitive: Default::default(),
                    depth_stencil: depth.then(|| wgpu::DepthStencilState {
                        format: DEPTH,
                        depth_write_enabled: Some(true),
                        depth_compare: Some(wgpu::CompareFunction::Less),
                        stencil: Default::default(),
                        bias: Default::default(),
                    }),
                    multisample: Default::default(),
                    multiview_mask: None,
                    cache: None,
                }),
                *depth,
            ),
        })?;
        Ok(Self { group, pipeline })
    }
}
