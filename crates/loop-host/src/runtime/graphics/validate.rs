use super::program::*;
use anyhow::{Context, Result, ensure};
use std::collections::HashSet;

pub(crate) fn limit(
    label: &str,
    requested: impl Into<u64>,
    available: impl Into<u64>,
) -> Result<()> {
    let (requested, available) = (requested.into(), available.into());
    ensure!(
        requested <= available,
        "E_GPU_LIMIT: {label} requested={requested} available={available}"
    );
    Ok(())
}

pub(super) fn charge(remaining: &mut u64, amount: u64, label: &str) -> Result<()> {
    limit(label, amount, *remaining)?;
    *remaining -= amount;
    Ok(())
}

fn unique<T: PartialEq>(items: &[T], max: usize) -> bool {
    (1..=max).contains(&items.len())
        && items
            .iter()
            .enumerate()
            .all(|(i, x)| !items[..i].contains(x))
}

impl Program {
    /// Dry structural, budget and WGSL checks without device allocation. The
    /// device still validates actual pipeline creation and driver support.
    pub fn validate(&self, budget: Budget) -> Result<u64> {
        self.validate_for(budget, &wgpu::Limits::default())
    }

    pub(crate) fn validate_for(&self, budget: Budget, limits: &wgpu::Limits) -> Result<u64> {
        ensure!(
            (1..=64).contains(&self.pipelines.len()),
            "invalid shader or pipeline count"
        );
        let bytes = self.validate_resources(budget, limits)?;
        for (i, p) in self.pipelines.iter().enumerate() {
            self.layout(p, limits)
                .with_context(|| format!("pipeline {i}"))?;
        }
        for shader in 0..self.shaders.len() {
            self.validate_shader(shader, limits)
                .with_context(|| format!("shader {shader}"))?;
        }
        Ok(bytes)
    }

    pub(super) fn validate_resources(&self, budget: Budget, limits: &wgpu::Limits) -> Result<u64> {
        ensure!(
            matches!(self.version, 1 | 2),
            "unsupported GPU program version"
        );
        ensure!(
            budget.max_in_flight > 0,
            "in-flight budget must be positive"
        );
        let dim = limits.max_texture_dimension_2d.min(4096);
        limit("color dimension", self.width.max(self.height), dim)?;
        ensure!(
            self.width > 0 && self.height > 0,
            "invalid color target size"
        );
        ensure!(
            self.buffers.len() <= 64 && self.textures.len() <= 32 && self.samplers.len() <= 16,
            "resource count budget exceeded"
        );
        ensure!(
            (1..=32).contains(&self.shaders.len()),
            "invalid shader or pipeline count"
        );
        let mut source = 1 << 20;
        for shader in &self.shaders {
            charge(&mut source, shader.len() as u64, "WGSL")?;
            ensure!(!shader.trim().is_empty(), "empty shader");
        }
        let size = u64::from(self.width) * u64::from(self.height) * 4;
        // Offscreen readback pads each row to a 256-byte boundary.
        limit(
            "readback bytes",
            u64::from((self.width * 4).next_multiple_of(256)) * u64::from(self.height),
            limits.max_buffer_size,
        )?;
        let mut bytes = if self.has_depth() { size * 2 } else { size };
        if self.version == 2 {
            ensure!(
                self.pipelines.iter().any(Pipeline::reads_scene)
                    && self
                        .pipelines
                        .iter()
                        .any(|p| matches!(p, Pipeline::Render { .. }) && !p.reads_scene()),
                "v2 requires scene and display pipelines"
            );
            bytes += size * 2; // RGBA16Float
        }
        for (i, b) in self.buffers.iter().enumerate() {
            limit("buffer bytes", b.size, limits.max_buffer_size)?;
            ensure!(
                b.size > 0 && b.size.is_multiple_of(4),
                "invalid size of buffer {i}"
            );
            ensure!(
                unique(&b.usage, 5),
                "empty or duplicate usage on buffer {i}"
            );
            bytes = bytes
                .checked_add(b.size)
                .context("resident size overflow")?;
        }
        for (i, t) in self.textures.iter().enumerate() {
            let max = if t.size[2] > 1 {
                limits.max_texture_dimension_3d.min(2048)
            } else {
                dim
            };
            limit("texture dimension", *t.size.iter().max().unwrap(), max)?;
            ensure!(
                !t.size.contains(&0) && unique(&t.usage, 2),
                "invalid texture {i}"
            );
            bytes = bytes
                .checked_add(4 * t.size.map(u64::from).iter().product::<u64>())
                .context("resident size overflow")?;
        }
        limit("resident", bytes, budget.max_resident_bytes)?;
        Ok(bytes)
    }

    pub(super) fn has_depth(&self) -> bool {
        self.pipelines
            .iter()
            .any(|p| matches!(p, Pipeline::Render { depth: true, .. }))
    }

    fn layout(&self, p: &Pipeline, limits: &wgpu::Limits) -> Result<()> {
        ensure!(p.shader() < self.shaders.len(), "invalid shader index");
        let name = |s: &str| (1..=256).contains(&s.len()) && !s.contains('\0');
        match p {
            Pipeline::Compute { entry, .. } => ensure!(name(entry), "invalid compute entry"),
            Pipeline::Render {
                vertex, fragment, ..
            } => ensure!(name(vertex) && name(fragment), "invalid render entry"),
        }
        let compute = matches!(p, Pipeline::Compute { .. });
        limit("bind groups", 1u32, limits.max_bind_groups)?;
        if !compute {
            limit("color attachments", 1u32, limits.max_color_attachments)?;
            limit(
                "color attachment bytes",
                8u32,
                limits.max_color_attachment_bytes_per_sample,
            )?;
        }
        let mut counts = [0u32; 5];
        let mut slots = HashSet::new();
        let mut resources = HashSet::new();
        for binding in p.bindings() {
            limit(
                "binding slots",
                u64::from(binding.slot()) + 1,
                limits.max_bindings_per_bind_group.min(16),
            )?;
            ensure!(slots.insert(binding.slot()), "duplicate binding");
            let (index, label, maximum) = match binding {
                Binding::Uniform { .. } => (
                    0,
                    "uniform buffers",
                    limits.max_uniform_buffers_per_shader_stage,
                ),
                Binding::Storage { .. } | Binding::ReadOnlyStorage { .. } => (
                    1,
                    "storage buffers",
                    limits.max_storage_buffers_per_shader_stage,
                ),
                Binding::SceneColor { .. } | Binding::Texture { .. } => (
                    2,
                    "sampled textures",
                    limits.max_sampled_textures_per_shader_stage,
                ),
                Binding::StorageTexture { .. } => (
                    3,
                    "storage textures",
                    limits.max_storage_textures_per_shader_stage,
                ),
                Binding::Sampler { .. } => (4, "samplers", limits.max_samplers_per_shader_stage),
            };
            counts[index] += 1;
            limit(label, counts[index], maximum)?;
            let resource = match *binding {
                Binding::Uniform { buffer, .. }
                | Binding::Storage { buffer, .. }
                | Binding::ReadOnlyStorage { buffer, .. } => {
                    ensure!(
                        compute || !matches!(binding, Binding::Storage { .. }),
                        "render storage must be read-only"
                    );
                    let (usage, max) = if matches!(binding, Binding::Uniform { .. }) {
                        (Usage::Uniform, limits.max_uniform_buffer_binding_size)
                    } else {
                        (Usage::Storage, limits.max_storage_buffer_binding_size)
                    };
                    let b = self.buffer(buffer, usage)?;
                    limit("binding bytes", b.size, max)?;
                    (0, buffer)
                }
                Binding::Texture { texture, .. } | Binding::StorageTexture { texture, .. } => {
                    let t = self
                        .textures
                        .get(texture as usize)
                        .context("unknown texture")?;
                    let storage = matches!(binding, Binding::StorageTexture { .. });
                    ensure!(!storage || compute, "storage texture requires compute");
                    let usage = if storage {
                        TextureUsage::Storage
                    } else {
                        TextureUsage::Sampled
                    };
                    ensure!(t.usage.contains(&usage), "texture usage mismatch");
                    (1, texture)
                }
                Binding::SceneColor { .. } => {
                    ensure!(
                        self.version == 2 && matches!(p, Pipeline::Render { depth: false, .. }),
                        "scene-color requires a v2 display pipeline without depth"
                    );
                    (3, 0)
                }
                Binding::Sampler { sampler, .. } => {
                    ensure!((sampler as usize) < self.samplers.len(), "unknown sampler");
                    (2, sampler)
                }
            };
            ensure!(resources.insert(resource), "aliased resource in pass");
        }
        Ok(())
    }

    pub(super) fn buffer(&self, id: u32, usage: Usage) -> Result<&Buffer> {
        let b = self
            .buffers
            .get(id as usize)
            .with_context(|| format!("unknown buffer {id}"))?;
        ensure!(
            b.usage.contains(&usage),
            "buffer {id} lacks {usage:?} usage"
        );
        Ok(b)
    }

    pub(super) fn range(&self, id: u32, usage: Usage, offset: u64, size: u64) -> Result<()> {
        let b = self.buffer(id, usage)?;
        ensure!(
            offset.is_multiple_of(4)
                && size.is_multiple_of(4)
                && size > 0
                && offset.checked_add(size).is_some_and(|end| end <= b.size),
            "invalid range for buffer {id}"
        );
        Ok(())
    }

    pub(super) fn batch(
        &self,
        commands: &[Command],
        budget: Budget,
        max_axis: u32,
    ) -> Result<Transfers> {
        limit(
            "commands",
            commands.len() as u64,
            budget.max_commands as u64,
        )?;
        ensure!(!commands.is_empty(), "empty command batch");
        let mut remaining = budget;
        let mut scene = false;
        let mut resolved = false;
        for (i, cmd) in commands.iter().enumerate() {
            self.command(cmd, &mut remaining, max_axis)
                .with_context(|| format!("command {i}"))?;
            if self.version == 2
                && let Command::Draw { pipeline, .. } | Command::DrawIndirect { pipeline, .. } =
                    *cmd
            {
                ensure!(!resolved, "draw after display resolve");
                if self.pipelines[pipeline as usize].reads_scene() {
                    ensure!(scene, "display requires a scene in this batch");
                    resolved = true;
                } else {
                    scene = true;
                }
            }
        }
        ensure!(!scene || resolved, "missing display resolve");
        Ok(Transfers {
            writes: budget.max_write_bytes - remaining.max_write_bytes,
            copies: budget.max_copy_bytes - remaining.max_copy_bytes,
        })
    }

    fn command(&self, cmd: &Command, remaining: &mut Budget, max_axis: u32) -> Result<()> {
        let get = |id: u32, compute: bool| -> Result<&Pipeline> {
            let p = self
                .pipelines
                .get(id as usize)
                .context("unknown pipeline")?;
            ensure!(
                matches!(p, Pipeline::Compute { .. }) == compute,
                "wrong pipeline kind"
            );
            Ok(p)
        };
        match *cmd {
            Command::Write {
                buffer,
                offset,
                ref data,
            } => {
                let len = data.len() as u64;
                self.range(buffer, Usage::CopyDst, offset, len)?;
                charge(&mut remaining.max_write_bytes, len, "upload")
            }
            Command::Copy {
                src,
                dst,
                src_offset,
                dst_offset,
                size,
            } => {
                ensure!(src != dst, "copy cannot alias");
                self.range(src, Usage::CopySrc, src_offset, size)?;
                self.range(dst, Usage::CopyDst, dst_offset, size)?;
                charge(&mut remaining.max_copy_bytes, size, "copy")
            }
            Command::Dispatch { pipeline, groups } => {
                get(pipeline, true)?;
                limit(
                    "dispatch axis",
                    *groups.iter().max().unwrap(),
                    max_axis.min(65535),
                )?;
                ensure!(!groups.contains(&0), "invalid dispatch dimensions");
                charge(
                    &mut remaining.max_workgroups,
                    groups.map(u64::from).iter().product(),
                    "dispatch",
                )
            }
            Command::Draw {
                pipeline,
                vertices,
                instances,
            } => {
                get(pipeline, false)?;
                ensure!(vertices > 0 && instances > 0, "empty draw");
                charge(
                    &mut remaining.max_vertices,
                    u64::from(vertices) * u64::from(instances),
                    "draw",
                )
            }
            Command::DrawIndirect {
                pipeline,
                buffer,
                offset,
            }
            | Command::DispatchIndirect {
                pipeline,
                buffer,
                offset,
            } => {
                ensure!(remaining.allow_indirect, "indirect commands not granted");
                let compute = matches!(cmd, Command::DispatchIndirect { .. });
                let p = get(pipeline, compute)?;
                ensure!(
                    !p.bindings()
                        .iter()
                        .any(|b| matches!(b,Binding::Storage{buffer:id,..} if *id==buffer)),
                    "indirect argument aliases writable storage"
                );
                self.range(
                    buffer,
                    Usage::Indirect,
                    offset,
                    if compute { 12 } else { 16 },
                )
            }
        }
    }
}

pub(super) struct Transfers {
    pub writes: u64,
    pub copies: u64,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn hdr_requires_a_budgeted_scene_and_one_ordered_display_draw() {
        let mut p: Program = serde_json::from_value(json!({
            "version":2,"width":4,"height":2,"buffers":[],
            "shaders":["@group(0) @binding(0) var scene: texture_2d<f32>;
                @vertex fn vs()->@builtin(position) vec4f { return vec4f(0); }
                @fragment fn linear()->@location(0) vec4f { return vec4f(4); }
                @fragment fn display()->@location(0) vec4f { return textureLoad(scene, vec2i(0), 0); }"],
            "pipelines":[
                {"kind":"render","shader":0,"vertex":"vs","fragment":"linear","depth":true,"bindings":[]},
                {"kind":"render","shader":0,"vertex":"vs","fragment":"display",
                 "bindings":[{"type":"scene-color","binding":0}]}
            ]
        })).unwrap();
        let budget = Budget::default();
        assert_eq!(p.validate(budget).unwrap(), 128);
        assert!(
            p.validate(Budget {
                max_resident_bytes: 127,
                ..budget
            })
            .is_err()
        );
        let draw = |pipeline| Command::Draw {
            pipeline,
            vertices: 3,
            instances: 1,
        };
        let valid = |ids: &[u32]| {
            p.batch(
                &ids.iter().copied().map(draw).collect::<Vec<_>>(),
                budget,
                1,
            )
            .is_ok()
        };
        assert!(valid(&[0, 0, 1]));
        for ids in [&[1][..], &[0], &[1, 0], &[0, 1, 0], &[0, 1, 1]] {
            assert!(!valid(ids));
        }
        let mut wrong_type = p.clone();
        wrong_type.shaders[0] = wrong_type.shaders[0]
            .replace("texture_2d<f32>", "texture_2d<u32>")
            .replace(
                "return textureLoad(scene, vec2i(0), 0);",
                "return vec4f(textureLoad(scene, vec2i(0), 0));",
            );
        assert!(
            format!("{:#}", wrong_type.validate(budget).unwrap_err())
                .contains("resource type mismatch")
        );
        p.version = 1;
        assert!(p.validate(budget).is_err());
        p.version = 2;
        if let Pipeline::Render { depth, .. } = &mut p.pipelines[1] {
            *depth = true;
        }
        assert!(p.validate(budget).is_err());
        if let Pipeline::Render {
            depth, fragment, ..
        } = &mut p.pipelines[1]
        {
            *depth = false;
            *fragment = "linear".into();
        }
        assert!(format!("{:#}", p.validate(budget).unwrap_err()).contains("must use scene-color"));
        p.pipelines.pop();
        assert!(p.validate(budget).is_err());
        p.version = 1;
        assert_eq!(p.validate(budget).unwrap(), 64);
    }

    #[test]
    fn adapter_tightens_stage_and_slot_limits() {
        let p: Program = serde_json::from_value(json!({
            "version":1,"width":1,"height":1,
            "buffers":[{"size":16,"usage":["storage"]}],
            "shaders":["@compute @workgroup_size(1) fn main(){}"],
            "pipelines":[{"kind":"compute","shader":0,"entry":"main","bindings":[{"type":"storage","buffer":0,"binding":2}]}]
        })).unwrap();
        let mut limits = wgpu::Limits {
            max_bindings_per_bind_group: 2,
            ..Default::default()
        };
        let denied = |limits: &wgpu::Limits| {
            format!(
                "{:#}",
                p.validate_for(Budget::default(), limits).unwrap_err()
            )
        };
        assert!(denied(&limits).contains("binding slots requested=3 available=2"));
        limits.max_bindings_per_bind_group = 3;
        limits.max_storage_buffers_per_shader_stage = 0;
        assert!(denied(&limits).contains("storage buffers requested=1 available=0"));
        limits.max_storage_buffers_per_shader_stage = 1;
        assert_eq!(p.validate_for(Budget::default(), &limits).unwrap(), 20);
    }

    #[test]
    fn limits_are_cumulative_and_indirect_requires_explicit_usage() {
        let p:Program=serde_json::from_value(json!({
            "version":1,"width":1,"height":1,
            "buffers":[
                {"size":16,"usage":["copy-src","storage","indirect"]},
                {"size":16,"usage":["copy-dst","indirect"]},
                {"size":16,"usage":["copy-dst"]}
            ],
            "shaders":["@compute @workgroup_size(1) fn main(){}"],
            "pipelines":[{"kind":"compute","shader":0,"entry":"main","bindings":[{"type":"storage","buffer":0,"binding":0}]}]
        })).unwrap();
        let budget = Budget {
            max_commands: 3,
            max_copy_bytes: 12,
            max_write_bytes: 4,
            max_workgroups: 4,
            ..Default::default()
        };
        let valid = |commands: &[Command]| p.batch(commands, budget, 65535).is_ok();
        let indirect = |buffer, offset| Command::DispatchIndirect {
            pipeline: 0,
            buffer,
            offset,
        };
        let copy = || Command::Copy {
            src: 0,
            dst: 1,
            src_offset: 4,
            dst_offset: 4,
            size: 12,
        };
        let write = || Command::Write {
            buffer: 2,
            offset: 12,
            data: vec![0; 4],
        };
        let dispatch = || Command::Dispatch {
            pipeline: 0,
            groups: [2, 2, 1],
        };
        assert!(valid(&[write(), copy(), indirect(1, 4)]));
        assert!(valid(&[dispatch()]));
        assert!(!valid(&[]));
        assert!(!valid(&[write(), copy(), indirect(1, 4), dispatch()]));
        assert!(!valid(&[copy(), copy()]));
        assert!(!valid(&[write(), write()]));
        assert!(!valid(&[dispatch(), dispatch()]));
        assert!(!valid(&[indirect(0, 0)])); // writable storage alias
        assert!(!valid(&[indirect(2, 0)])); // missing usage
        assert!(!valid(&[indirect(1, 8)])); // overrun
        assert!(
            p.batch(
                &[indirect(1, 0)],
                Budget {
                    allow_indirect: false,
                    ..budget
                },
                65535
            )
            .is_err()
        );
    }
}
