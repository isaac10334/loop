use super::super::{Binding, abi};
use super::{Context, Format, Graph, Port, Result, View, Work, ensure};
use naga::{ImageClass, ImageDimension, ShaderStage, TypeInner, valid::GlobalUse};

impl Graph {
    pub(super) fn reflect(&self, limits: &wgpu::Limits) -> Result<()> {
        for (shader, source) in self.base.shaders.iter().enumerate() {
            let module = abi::parse(source)?;
            let info = naga::valid::Validator::new(
                naga::valid::ValidationFlags::all(),
                naga::valid::Capabilities::default(),
            )
            .validate_resolved_overrides(&module)
            .context("E_GPU_WGSL: validation")?;
            for (index, node) in self
                .passes
                .iter()
                .enumerate()
                .filter(|(_, n)| n.shader as usize == shader)
            {
                let mut used = vec![false; node.ports.len()];
                let mut check = |stage, name: &str| {
                    abi::inspect(
                        &module,
                        &info,
                        stage,
                        name,
                        limits,
                        |slot, global, usage| {
                            let binding = slot.binding;
                            ensure!(slot.group == 0, "only group zero supported");
                            let port = *node
                                .ports
                                .get(binding as usize)
                                .context("undeclared binding")?;
                            used[binding as usize] = true;
                            let ty = &module.types[global.ty].inner;
                            let b = match port {
                                Port::Uniform(buffer) => Binding::Uniform { binding, buffer },
                                Port::Read(buffer) => Binding::ReadOnlyStorage { binding, buffer },
                                Port::Write(buffer) | Port::ReadWrite(buffer) => {
                                    ensure!(
                                        usage.intersects(GlobalUse::WRITE | GlobalUse::ATOMIC),
                                        "storage producer never writes"
                                    );
                                    ensure!(
                                        !matches!(port, Port::Write(_))
                                            || !usage
                                                .intersects(GlobalUse::READ | GlobalUse::ATOMIC),
                                        "fresh output requires write-only use"
                                    );
                                    Binding::Storage { binding, buffer }
                                }
                                Port::Sampler(sampler) => Binding::Sampler { binding, sampler },
                                Port::Texture(texture) => Binding::Texture { binding, texture },
                                Port::Store(texture) => {
                                    ensure!(
                                        usage.contains(GlobalUse::WRITE),
                                        "texture producer never writes"
                                    );
                                    Binding::StorageTexture { binding, texture }
                                }
                                Port::Sample(View::Slice { target, .. })
                                    if self.targets[target as usize].format == Format::Depth =>
                                {
                                    ensure!(
                                        matches!(
                                            ty,
                                            TypeInner::Image {
                                                dim: ImageDimension::D2,
                                                arrayed: false,
                                                class: ImageClass::Depth { multi: false }
                                            }
                                        ),
                                        "expected sampled depth"
                                    );
                                    return Ok(());
                                }
                                Port::Sample(_) => Binding::SceneColor { binding },
                            };
                            self.base.check_type(&b, global.space, ty, || {
                                ty.try_size(module.to_ctx()).context("invalid WGSL size")
                            })
                        },
                    )
                    .with_context(|| format!("graph pass {index} entry {name}"))
                };
                match &node.work {
                    Work::Compute { entry, .. } => {
                        check(ShaderStage::Compute, entry)?;
                    }
                    Work::Raster {
                        vertex,
                        fragment,
                        colors,
                        ..
                    } => {
                        let vs = check(ShaderStage::Vertex, vertex)?;
                        let fs = check(ShaderStage::Fragment, fragment)?;
                        abi::render_interface(&module, vs, fs, limits, colors.len())?;
                    }
                }
                ensure!(used.iter().all(|x| *x), "pass {index} has unused bindings");
            }
        }
        Ok(())
    }
}
