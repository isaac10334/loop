use crate::program::*;
use anyhow::{Context, Result, ensure};
use std::collections::HashSet;

fn charge(remaining: &mut u64, amount: u64, label: &str) -> Result<()> {
    *remaining = remaining
        .checked_sub(amount)
        .with_context(|| format!("{label} budget exceeded"))?;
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
    /// Structural and budget checks. Session creation also validates the WGSL and
    /// pipeline layouts on the actual device before accepting commands.
    pub fn validate(&self, budget: Budget) -> Result<u64> {
        self.validate_for(budget, &wgpu::Limits::default())
    }

    pub(crate) fn validate_for(&self, budget: Budget, limits: &wgpu::Limits) -> Result<u64> {
        ensure!(self.version == 1, "unsupported GPU program version");
        ensure!(
            budget.max_in_flight > 0,
            "in-flight budget must be positive"
        );
        let dim = limits.max_texture_dimension_2d.min(4096);
        ensure!(
            (1..=dim).contains(&self.width) && (1..=dim).contains(&self.height),
            "invalid color target size"
        );
        ensure!(
            self.buffers.len() <= 64 && self.textures.len() <= 32 && self.samplers.len() <= 16,
            "resource count budget exceeded"
        );
        ensure!(
            (1..=32).contains(&self.shaders.len()) && (1..=64).contains(&self.pipelines.len()),
            "invalid shader or pipeline count"
        );
        let mut source = 1 << 20;
        for shader in &self.shaders {
            charge(&mut source, shader.len() as u64, "WGSL")?;
            ensure!(!shader.trim().is_empty(), "empty shader");
        }
        let mut bytes = budget.max_resident_bytes;
        let size = u64::from(self.width) * u64::from(self.height) * 4;
        charge(&mut bytes, size, "resident")?;
        if self.has_depth() {
            charge(&mut bytes, size, "resident")?;
        }
        for (i, b) in self.buffers.iter().enumerate() {
            ensure!(
                b.size > 0 && b.size.is_multiple_of(4) && b.size <= limits.max_buffer_size,
                "invalid size of buffer {i}"
            );
            ensure!(
                unique(&b.usage, 5),
                "empty or duplicate usage on buffer {i}"
            );
            charge(&mut bytes, b.size, "resident")?;
        }
        for (i, t) in self.textures.iter().enumerate() {
            let max = if t.size[2] > 1 {
                limits.max_texture_dimension_3d.min(2048)
            } else {
                dim
            };
            ensure!(
                t.size.iter().all(|n| (1..=max).contains(n)) && unique(&t.usage, 2),
                "invalid texture {i}"
            );
            charge(
                &mut bytes,
                4 * t.size.map(u64::from).iter().product::<u64>(),
                "resident",
            )?;
        }
        for (i, p) in self.pipelines.iter().enumerate() {
            self.layout(p, limits)
                .with_context(|| format!("pipeline {i}"))?;
        }
        Ok(budget.max_resident_bytes - bytes)
    }

    pub(crate) fn has_depth(&self) -> bool {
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
        let mut slots = HashSet::new();
        let mut resources = HashSet::new();
        for binding in p.bindings() {
            ensure!(
                binding.slot() < 16 && slots.insert(binding.slot()),
                "invalid or duplicate binding"
            );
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
                    ensure!(b.size <= max, "buffer {buffer} exceeds binding limit");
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
                Binding::Sampler { sampler, .. } => {
                    ensure!((sampler as usize) < self.samplers.len(), "unknown sampler");
                    (2, sampler)
                }
            };
            ensure!(resources.insert(resource), "aliased resource in pass");
        }
        Ok(())
    }

    fn buffer(&self, id: u32, usage: Usage) -> Result<&Buffer> {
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

    pub(crate) fn range(&self, id: u32, usage: Usage, offset: u64, size: u64) -> Result<()> {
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

    pub(crate) fn batch(
        &self,
        commands: &[Command],
        budget: Budget,
        max_axis: u32,
    ) -> Result<Transfers> {
        ensure!(
            (1..=budget.max_commands).contains(&commands.len()),
            "invalid command count"
        );
        let mut remaining = budget;
        for (i, cmd) in commands.iter().enumerate() {
            self.command(cmd, &mut remaining, max_axis)
                .with_context(|| format!("command {i}"))?;
        }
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
                ensure!(
                    groups.iter().all(|n| (1..=max_axis.min(65535)).contains(n)),
                    "invalid dispatch dimensions"
                );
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

pub(crate) struct Transfers {
    pub writes: u64,
    pub copies: u64,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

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
