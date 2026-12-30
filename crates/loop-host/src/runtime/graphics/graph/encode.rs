use super::{Color, Count, Format, Graph, Node, Port, Session, Target, View, Work, checked};
use anyhow::{Context, Result};
use std::collections::HashMap;
use wgpu::{BindingResource, TextureFormat, TextureUsages};

// Keep the pipeline and both sets of bindings resident. Frame parity only
// selects handles; swapping history never edits an in-flight bind group.
pub(super) struct Schedule {
    steps: Vec<Step>,
    views: [Views; 2],
}

type Views = HashMap<View, wgpu::TextureView>;

struct Step {
    compiled: Cached,
    colors: Vec<Color>,
    depth: Option<View>,
    groups: Option<[wgpu::BindGroup; 2]>,
    count: Count,
}

#[derive(Clone)]
enum Pipeline {
    Compute(wgpu::ComputePipeline),
    Raster(wgpu::RenderPipeline),
}

// Match the inputs to create_*_pipeline, independent of pass order,
// dispatch dimensions, load operations and the resources bound this frame.
#[derive(Clone, PartialEq)]
enum PipelineKey {
    Compute(String),
    Raster {
        vertex: String,
        fragment: String,
        targets: Vec<Option<wgpu::ColorTargetState>>,
        depth: bool,
    },
}

impl PipelineKey {
    fn of(work: &Work, views: &Views) -> Self {
        match work {
            Work::Compute { entry, .. } => Self::Compute(entry.clone()),
            Work::Raster {
                vertex,
                fragment,
                colors,
                depth,
                ..
            } => Self::Raster {
                vertex: vertex.clone(),
                fragment: fragment.clone(),
                targets: colors
                    .iter()
                    .map(|c| {
                        Some(wgpu::ColorTargetState {
                            format: views[&c.view].texture().format(),
                            blend: c.blend.then_some(wgpu::BlendState::ALPHA_BLENDING),
                            write_mask: wgpu::ColorWrites::ALL,
                        })
                    })
                    .collect(),
                depth: depth.is_some(),
            },
        }
    }
}

#[derive(Clone)]
pub(super) struct Cached {
    module: wgpu::ShaderModule,
    key: PipelineKey,
    pipeline: Pipeline,
}

fn allocate(device: &wgpu::Device, target: &Target) -> wgpu::Texture {
    device.create_texture(&wgpu::TextureDescriptor {
        label: None,
        size: wgpu::Extent3d {
            width: target.size[0],
            height: target.size[1],
            depth_or_array_layers: target.layers,
        },
        mip_level_count: target.mips,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: match target.format {
            Format::Hdr => TextureFormat::Rgba16Float,
            Format::Color => TextureFormat::Rgba8Unorm,
            Format::Depth => TextureFormat::Depth32Float,
        },
        usage: TextureUsages::RENDER_ATTACHMENT | TextureUsages::TEXTURE_BINDING,
        view_formats: &[],
    })
}

fn create_views(session: &Session, graph: &Graph) -> Result<[Views; 2]> {
    let device = &session.device;
    let targets = checked(device, || {
        graph
            .targets
            .iter()
            .map(|target| {
                let first = allocate(device, target);
                let second = if target.history {
                    allocate(device, target)
                } else {
                    first.clone()
                };
                [first, second]
            })
            .collect::<Vec<_>>()
    })?;
    checked(device, || {
        let mut views = [Views::new(), Views::new()];
        for table in &mut views {
            table.insert(View::Output, session.output().clone());
        }
        // Every sampled slice has a current-frame producer. Only materialize
        // the referenced subresources, not the entire mip/layer product.
        for node in &graph.passes {
            let Work::Raster { colors, depth, .. } = &node.work else {
                continue;
            };
            for view in colors.iter().map(|c| c.view).chain(depth.iter().copied()) {
                let View::Slice {
                    target, mip, layer, ..
                } = view
                else {
                    continue;
                };
                if views[0].contains_key(&view) {
                    continue;
                }
                for (index, texture) in targets[target as usize].iter().enumerate() {
                    let slice = texture.create_view(&wgpu::TextureViewDescriptor {
                        dimension: Some(wgpu::TextureViewDimension::D2),
                        base_mip_level: mip,
                        mip_level_count: Some(1),
                        base_array_layer: layer,
                        array_layer_count: Some(1),
                        ..Default::default()
                    });
                    if graph.targets[target as usize].history {
                        let previous = View::Slice {
                            target,
                            mip,
                            layer,
                            previous: true,
                        };
                        views[index ^ 1].insert(previous, slice.clone());
                    }
                    views[index].insert(view, slice);
                }
            }
        }
        views
    })
}

fn bind(
    session: &Session,
    layout: &wgpu::BindGroupLayout,
    ports: &[Port],
    views: &Views,
) -> wgpu::BindGroup {
    let resources = &session.resources;
    let entries = ports
        .iter()
        .enumerate()
        .map(|(slot, port)| {
            let resource = match *port {
                Port::Uniform(i) | Port::Read(i) | Port::Write(i) | Port::ReadWrite(i) => {
                    resources.buffers[i as usize].as_entire_binding()
                }
                Port::Texture(i) | Port::Store(i) => {
                    BindingResource::TextureView(&resources.textures[i as usize])
                }
                Port::Sampler(i) => BindingResource::Sampler(&resources.samplers[i as usize]),
                Port::Sample(view) => BindingResource::TextureView(&views[&view]),
            };
            wgpu::BindGroupEntry {
                binding: slot as u32,
                resource,
            }
        })
        .collect::<Vec<_>>();
    session
        .device
        .create_bind_group(&wgpu::BindGroupDescriptor {
            label: None,
            layout,
            entries: &entries,
        })
}

impl PipelineKey {
    fn compile(&self, device: &wgpu::Device, module: &wgpu::ShaderModule) -> Result<Pipeline> {
        checked(device, || match self {
            Self::Compute(entry) => Pipeline::Compute(device.create_compute_pipeline(
                &wgpu::ComputePipelineDescriptor {
                    label: None,
                    layout: None,
                    module,
                    entry_point: Some(entry),
                    compilation_options: Default::default(),
                    cache: None,
                },
            )),
            Self::Raster {
                vertex,
                fragment,
                targets,
                depth,
            } => Pipeline::Raster(
                device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                    label: None,
                    layout: None,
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
                        targets,
                    }),
                    primitive: Default::default(),
                    depth_stencil: depth.then_some(wgpu::DepthStencilState {
                        format: TextureFormat::Depth32Float,
                        depth_write_enabled: Some(true),
                        depth_compare: Some(wgpu::CompareFunction::Less),
                        stencil: Default::default(),
                        bias: Default::default(),
                    }),
                    multisample: Default::default(),
                    multiview_mask: None,
                    cache: None,
                }),
            ),
        })
    }
}

impl Step {
    fn new(
        session: &mut Session,
        node: &Node,
        module: &wgpu::ShaderModule,
        views: &[Views; 2],
        prior: &[Cached],
    ) -> Result<Self> {
        let device = &session.device;
        let key = PipelineKey::of(&node.work, &views[0]);
        let pipeline = if let Some(hit) = prior.iter().find(|c| c.module == *module && c.key == key)
        {
            hit.pipeline.clone()
        } else {
            let pipeline = key.compile(device, module)?;
            session.stats.pipeline_builds += 1;
            pipeline
        };
        let (count, colors, depth) = match &node.work {
            Work::Compute { groups, .. } => (*groups, Vec::new(), None),
            Work::Raster {
                draw,
                colors,
                depth,
                ..
            } => (*draw, colors.clone(), *depth),
        };
        let groups = if node.ports.is_empty() {
            None
        } else {
            let layout = checked(device, || match &pipeline {
                Pipeline::Compute(p) => p.get_bind_group_layout(0),
                Pipeline::Raster(p) => p.get_bind_group_layout(0),
            })?;
            Some(checked(device, || {
                views
                    .each_ref()
                    .map(|table| bind(session, &layout, &node.ports, table))
            })?)
        };
        Ok(Self {
            compiled: Cached {
                module: module.clone(),
                key,
                pipeline,
            },
            colors,
            depth,
            groups,
            count,
        })
    }
}

impl Schedule {
    pub(super) fn cached(&self) -> Vec<Cached> {
        self.steps
            .iter()
            .map(|step| step.compiled.clone())
            .collect()
    }

    pub(super) fn new(
        session: &mut Session,
        graph: &Graph,
        modules: &[wgpu::ShaderModule],
        prior: &[Cached],
    ) -> Result<Self> {
        let views = create_views(session, graph)?;
        let steps = graph
            .passes
            .iter()
            .enumerate()
            .map(|(i, node)| {
                Step::new(session, node, &modules[node.shader as usize], &views, prior)
                    .with_context(|| format!("graph pass {i}"))
            })
            .collect::<Result<_>>()?;
        Ok(Self { steps, views })
    }

    pub(super) fn encode(
        &self,
        encoder: &mut wgpu::CommandEncoder,
        session: &Session,
        parity: usize,
    ) {
        let buffers = &session.resources.buffers;
        let views = &self.views[parity];
        let mut attachments = Vec::new();
        for step in &self.steps {
            let group = step.groups.as_ref().map(|groups| &groups[parity]);
            match &step.compiled.pipeline {
                Pipeline::Compute(pipeline) => {
                    let mut pass = encoder.begin_compute_pass(&Default::default());
                    pass.set_pipeline(pipeline);
                    if let Some(group) = group {
                        pass.set_bind_group(0, group, &[]);
                    }
                    match step.count {
                        Count::Direct([x, y, z]) => pass.dispatch_workgroups(x, y, z),
                        Count::Indirect { buffer, offset } => {
                            pass.dispatch_workgroups_indirect(&buffers[buffer as usize], offset)
                        }
                    }
                }
                Pipeline::Raster(pipeline) => {
                    attachments.clear();
                    attachments.extend(step.colors.iter().map(|color| {
                        Some(wgpu::RenderPassColorAttachment {
                            view: &views[&color.view],
                            depth_slice: None,
                            resolve_target: None,
                            ops: wgpu::Operations {
                                load: if color.load {
                                    wgpu::LoadOp::Load
                                } else {
                                    wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT)
                                },
                                store: wgpu::StoreOp::Store,
                            },
                        })
                    }));
                    let depth_stencil_attachment =
                        step.depth
                            .map(|view| wgpu::RenderPassDepthStencilAttachment {
                                view: &views[&view],
                                depth_ops: Some(wgpu::Operations {
                                    load: wgpu::LoadOp::Clear(1.0),
                                    store: wgpu::StoreOp::Store,
                                }),
                                stencil_ops: None,
                            });
                    let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                        color_attachments: &attachments,
                        depth_stencil_attachment,
                        ..Default::default()
                    });
                    pass.set_pipeline(pipeline);
                    if let Some(group) = group {
                        pass.set_bind_group(0, group, &[]);
                    }
                    match step.count {
                        Count::Direct([vertices, instances, _]) => {
                            pass.draw(0..vertices, 0..instances)
                        }
                        Count::Indirect { buffer, offset } => {
                            pass.draw_indirect(&buffers[buffer as usize], offset)
                        }
                    }
                }
            }
        }
    }
}
