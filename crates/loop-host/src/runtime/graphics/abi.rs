//! Check the selected entry points and their transitive WGSL resource uses on the CPU.
use super::{program::*, validate::limit};
use anyhow::{Context, Result, ensure};
use naga::{AddressSpace, ImageClass, ShaderStage, StorageAccess, TypeInner};

pub(super) fn parse(source: &str) -> Result<naga::Module> {
    ensure!(source.len() <= 1 << 20, "WGSL budget exceeded");
    naga::front::wgsl::parse_str(source).context("E_GPU_WGSL: parse")
}

fn entry(module: &naga::Module, stage: ShaderStage, name: &str) -> Result<usize> {
    let index = module
        .entry_points
        .iter()
        .position(|e| e.stage == stage && e.name == name)
        .with_context(|| format!("E_GPU_ENTRY: missing {stage:?} {name}"))?;
    ensure!(
        module.entry_points[index]
            .workgroup_size_overrides
            .is_none(),
        "E_GPU_ENTRY: workgroup overrides unsupported"
    );
    Ok(index)
}

pub(super) fn inspect<'a>(
    module: &'a naga::Module,
    info: &naga::valid::ModuleInfo,
    stage: ShaderStage,
    name: &str,
    limits: &wgpu::Limits,
    mut visit: impl FnMut(
        &naga::ResourceBinding,
        &naga::GlobalVariable,
        naga::valid::GlobalUse,
    ) -> Result<()>,
) -> Result<&'a naga::Function> {
    let index = entry(module, stage, name)?;
    if stage == ShaderStage::Compute {
        let dims = module.entry_points[index].workgroup_size;
        for (n, max) in dims.into_iter().zip([
            limits.max_compute_workgroup_size_x,
            limits.max_compute_workgroup_size_y,
            limits.max_compute_workgroup_size_z,
        ]) {
            limit("workgroup axis", n, max)?;
        }
        let count = dims
            .into_iter()
            .try_fold(1u64, |n, d| n.checked_mul(d.into()))
            .context("workgroup size overflow")?;
        limit(
            "workgroup invocations",
            count,
            limits.max_compute_invocations_per_workgroup,
        )?;
    }
    let uses = info.get_entry_point(index);
    let mut shared = 0u64;

    for (handle, global) in module.global_variables.iter() {
        if uses[handle].is_empty() {
            continue;
        }
        let ty = &module.types[global.ty].inner;
        let size = || {
            ty.try_size(module.to_ctx())
                .context("invalid WGSL data size")
        };
        if global.space == AddressSpace::WorkGroup {
            shared += u64::from(size()?).next_multiple_of(16);
            limit(
                "workgroup storage",
                shared,
                limits.max_compute_workgroup_storage_size,
            )?;
        }
        let Some(slot) = &global.binding else {
            continue;
        };
        visit(slot, global, uses[handle])?;
    }
    Ok(&module.entry_points[index].function)
}

impl Program {
    /// Reflect fixed workgroup sizes in pipeline order (None for render).
    /// Validate the same snapshot first. Reflection alone grants no authority.
    pub fn workgroup_sizes(&self) -> Result<Vec<Option<[u32; 3]>>> {
        ensure!(
            self.pipelines.len() <= 64 && self.shaders.len() <= 32,
            "invalid program size"
        );
        let mut sizes = vec![None; self.pipelines.len()];
        for (i, source) in self.shaders.iter().enumerate() {
            let module = parse(source)?;
            for (slot, p) in sizes.iter_mut().zip(&self.pipelines) {
                if let Pipeline::Compute { entry: name, .. } = p
                    && p.shader() == i
                {
                    *slot = Some(
                        module.entry_points[entry(&module, ShaderStage::Compute, name)?]
                            .workgroup_size,
                    );
                }
            }
        }
        ensure!(
            self.pipelines
                .iter()
                .all(|p| p.shader() < self.shaders.len()),
            "invalid shader index"
        );
        Ok(sizes)
    }

    pub(super) fn validate_shader(&self, shader: usize, limits: &wgpu::Limits) -> Result<()> {
        let module = parse(&self.shaders[shader])?;
        let info = naga::valid::Validator::new(
            naga::valid::ValidationFlags::all(),
            naga::valid::Capabilities::default(),
        )
        .validate_resolved_overrides(&module)
        .context("E_GPU_WGSL: validation")?;
        for (i, pipeline) in self
            .pipelines
            .iter()
            .enumerate()
            .filter(|(_, p)| p.shader() == shader)
        {
            let check = |stage, name: &str| -> Result<&naga::Function> {
                let mut reads_scene = false;
                let function = inspect(&module, &info, stage, name, limits, |slot, global, _| {
                    let ty = &module.types[global.ty].inner;
                    let size = || {
                        ty.try_size(module.to_ctx())
                            .context("invalid WGSL data size")
                    };
                    let binding = pipeline
                        .bindings()
                        .iter()
                        .find(|b| slot.group == 0 && b.slot() == slot.binding)
                        .with_context(|| {
                            format!("E_GPU_ABI: pipeline {i} missing binding {slot:?}")
                        })?;
                    reads_scene |= matches!(binding, Binding::SceneColor { .. });
                    self.check_type(binding, global.space, ty, size)
                        .with_context(|| {
                            format!("E_GPU_ABI: pipeline {i} binding {}", slot.binding)
                        })?;
                    Ok(())
                })?;
                ensure!(
                    stage != ShaderStage::Fragment || !pipeline.reads_scene() || reads_scene,
                    "E_GPU_ABI: display fragment must use scene-color"
                );
                Ok(function)
            };
            match pipeline {
                Pipeline::Compute { entry, .. } => {
                    check(ShaderStage::Compute, entry)?;
                }
                Pipeline::Render {
                    vertex, fragment, ..
                } => {
                    let vs = check(ShaderStage::Vertex, vertex)?;
                    let fs = check(ShaderStage::Fragment, fragment)?;
                    render_interface(&module, vs, fs, limits, 1)
                        .with_context(|| format!("E_GPU_ABI: pipeline {i} render interface"))?;
                }
            }
        }
        Ok(())
    }

    // Structural validation has checked every resource index and usage.
    pub(super) fn check_type(
        &self,
        binding: &Binding,
        space: AddressSpace,
        ty: &TypeInner,
        size: impl FnOnce() -> Result<u32>,
    ) -> Result<()> {
        let matches = match *binding {
            Binding::Uniform { buffer, .. }
            | Binding::Storage { buffer, .. }
            | Binding::ReadOnlyStorage { buffer, .. } => {
                let expected = match binding {
                    Binding::Uniform { .. } => AddressSpace::Uniform,
                    Binding::Storage { .. } => AddressSpace::Storage {
                        access: StorageAccess::LOAD | StorageAccess::STORE,
                    },
                    _ => AddressSpace::Storage {
                        access: StorageAccess::LOAD,
                    },
                };
                ensure!(space == expected, "buffer access mismatch");
                limit("binding bytes", size()?, self.buffers[buffer as usize].size)?;
                true
            }
            Binding::Sampler { .. } => matches!(ty, TypeInner::Sampler { comparison: false }),
            Binding::SceneColor { .. }
            | Binding::Texture { .. }
            | Binding::StorageTexture { .. } => {
                let dim = match *binding {
                    Binding::Texture { texture, .. } | Binding::StorageTexture { texture, .. }
                        if self.textures[texture as usize].size[2] > 1 =>
                    {
                        naga::ImageDimension::D3
                    }
                    _ => naga::ImageDimension::D2,
                };
                let class = if !matches!(binding, Binding::StorageTexture { .. }) {
                    ImageClass::Sampled {
                        kind: naga::ScalarKind::Float,
                        multi: false,
                    }
                } else {
                    ImageClass::Storage {
                        format: naga::StorageFormat::Rgba8Unorm,
                        access: StorageAccess::STORE,
                    }
                };
                *ty == TypeInner::Image {
                    dim,
                    arrayed: false,
                    class,
                }
            }
        };
        ensure!(matches, "resource type mismatch");
        Ok(())
    }
}

// An entry can spell its interface directly or through struct members.
// Naga validates each stage in isolation. Program v1 links them without a
// vertex buffer and with one RGBA8Unorm color attachment.
fn locations<'a>(
    module: &'a naga::Module,
    fields: impl Iterator<Item = (naga::Handle<naga::Type>, Option<&'a naga::Binding>)>,
) -> Vec<(&'a naga::Binding, &'a TypeInner)> {
    let mut result = Vec::new();
    let mut add = |ty: naga::Handle<naga::Type>, binding: Option<&'a naga::Binding>| {
        if let Some(b @ naga::Binding::Location { .. }) = binding {
            result.push((b, &module.types[ty].inner));
        }
    };
    for (ty, binding) in fields {
        if let TypeInner::Struct { members, .. } = &module.types[ty].inner {
            for member in members {
                add(member.ty, member.binding.as_ref());
            }
        } else {
            add(ty, binding);
        }
    }
    result
}

pub(super) fn render_interface<'a>(
    module: &'a naga::Module,
    vs: &'a naga::Function,
    fs: &'a naga::Function,
    limits: &wgpu::Limits,
    count: usize,
) -> Result<()> {
    let inputs = |f: &'a naga::Function| {
        locations(
            module,
            f.arguments.iter().map(|a| (a.ty, a.binding.as_ref())),
        )
    };
    let outputs = |f: &'a naga::Function| {
        locations(module, f.result.iter().map(|r| (r.ty, r.binding.as_ref())))
    };
    ensure!(inputs(vs).is_empty(), "vertex attributes unavailable");
    let varyings = outputs(vs);
    for (binding, _) in &varyings {
        if let naga::Binding::Location { location, .. } = binding {
            limit(
                "interstage locations",
                u64::from(*location) + 1,
                limits.max_inter_stage_shader_variables,
            )?;
        }
    }
    for (binding, ty) in inputs(fs) {
        ensure!(
            varyings.contains(&(binding, ty)),
            "unmatched fragment input {binding:?}"
        );
    }
    let colors = outputs(fs);
    ensure!(
        colors.len() == count
            && (0..count).all(|slot| colors.iter().any(|(binding, ty)| {
                matches!(binding,naga::Binding::Location{location,..} if *location as usize == slot)
                    && matches!(
                        ty,
                        TypeInner::Vector {
                            size: naga::VectorSize::Quad,
                            scalar: naga::Scalar::F32
                        }
                    )
            })),
        "expected {count} consecutive vec4f outputs from location 0"
    );
    Ok(())
}
