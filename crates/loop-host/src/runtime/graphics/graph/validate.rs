use super::super::{
    TextureUsage, Usage,
    validate::{charge, limit},
};
use super::{
    Budget, Context, Count, Format, Graph, Node, Port, Result, Target, View, Work, ensure,
};
use std::collections::HashSet;

#[cfg(test)]
mod tests;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum Resource {
    Buffer(u32),
    Texture(u32),
    Sampler(u32),
    Image(View),
}

// A read must have a producer in the strict prefix of the schedule. This
// excludes cycles without sorting or changing the application's draw order.
// Previous slices are independent allocations; check their writers at the end.
#[derive(Default)]
struct Dependencies {
    produced: HashSet<Resource>,
    history: HashSet<Resource>,
    used: HashSet<Resource>,
}

impl Dependencies {
    fn access(&mut self, resource: Resource, reads: bool, writes: bool) -> Result<()> {
        ensure!(self.used.insert(resource), "aliased resource {resource:?}");
        ensure!(
            !reads || self.produced.contains(&resource),
            "missing producer for {resource:?}"
        );
        if writes {
            self.produced.insert(resource);
        }
        Ok(())
    }
}

impl Target {
    fn bytes(&self, limits: &wgpu::Limits) -> Result<u64> {
        let side = self.size[0].max(self.size[1]);
        limit(
            "target dimension",
            side,
            limits.max_texture_dimension_2d.min(4096),
        )?;
        limit("array layers", self.layers, limits.max_texture_array_layers)?;
        ensure!(!self.size.contains(&0) && self.layers > 0, "empty target");
        ensure!(
            (1..=side.ilog2() + 1).contains(&self.mips),
            "invalid mip count"
        );
        let stride = if self.format == Format::Hdr { 8 } else { 4 };
        let pixels: u64 = (0..self.mips)
            .map(|mip| self.extent(mip).map(u64::from).iter().product::<u64>())
            .sum();
        Ok(pixels * stride * u64::from(self.layers) * if self.history { 2 } else { 1 })
    }

    fn extent(&self, mip: u32) -> [u32; 2] {
        self.size.map(|n| (n >> mip).max(1))
    }
}

impl Graph {
    pub(super) fn validate_for(&self, mut budget: Budget, limits: &wgpu::Limits) -> Result<u64> {
        ensure!(
            self.base.version == 1 && self.base.pipelines.is_empty(),
            "expected v1 resources without pipelines"
        );
        ensure!(
            self.targets.len() <= 32 && (1..=64).contains(&self.passes.len()),
            "invalid target or pass count"
        );
        limit(
            "commands",
            self.passes.len() as u64,
            budget.max_commands as u64,
        )?;
        limit("bind groups", 1u32, limits.max_bind_groups)?;
        let mut bytes = self.base.validate_resources(budget, limits)?;
        for target in &self.targets {
            bytes = bytes
                .checked_add(target.bytes(limits)?)
                .context("target size overflow")?;
        }
        limit("resident", bytes, budget.max_resident_bytes)?;
        let mut schedule = Dependencies::default();
        for &id in &self.inputs {
            self.base.buffer(id, Usage::CopyDst)?;
            ensure!(
                schedule.produced.insert(Resource::Buffer(id)),
                "duplicate input"
            );
        }
        for (i, node) in self.passes.iter().enumerate() {
            schedule.used.clear();
            self.check_pass(node, &mut schedule, &mut budget, limits)
                .with_context(|| format!("pass {i}"))?;
        }
        ensure!(
            schedule.produced.contains(&Resource::Image(View::Output)),
            "missing output"
        );
        ensure!(
            schedule.history.is_subset(&schedule.produced),
            "missing history producer"
        );
        Ok(bytes)
    }

    fn view_info(&self, view: View) -> Result<(Format, [u32; 2])> {
        let View::Slice {
            target,
            mip,
            layer,
            previous,
        } = view
        else {
            return Ok((Format::Color, [self.base.width, self.base.height]));
        };
        let t = self
            .targets
            .get(target as usize)
            .context("unknown target")?;
        ensure!(mip < t.mips && layer < t.layers, "invalid target slice");
        ensure!(!previous || t.history, "target has no history");
        Ok((t.format, t.extent(mip)))
    }

    fn check_ports(
        &self,
        ports: &[Port],
        compute: bool,
        schedule: &mut Dependencies,
        limits: &wgpu::Limits,
    ) -> Result<()> {
        limit(
            "bindings",
            ports.len() as u64,
            limits.max_bindings_per_bind_group.min(16),
        )?;
        let mut counts = [0u32; 5];
        for &port in ports {
            let (slot, maximum) = match port {
                Port::Uniform(id) => {
                    let b = self.base.buffer(id, Usage::Uniform)?;
                    limit(
                        "uniform bytes",
                        b.size,
                        limits.max_uniform_buffer_binding_size,
                    )?;
                    schedule.access(Resource::Buffer(id), true, false)?;
                    (0, limits.max_uniform_buffers_per_shader_stage)
                }
                Port::Read(id) | Port::Write(id) | Port::ReadWrite(id) => {
                    let b = self.base.buffer(id, Usage::Storage)?;
                    limit(
                        "storage bytes",
                        b.size,
                        limits.max_storage_buffer_binding_size,
                    )?;
                    let writes = !matches!(port, Port::Read(_));
                    ensure!(!writes || compute, "raster storage must be read-only");
                    ensure!(
                        !writes || !self.inputs.contains(&id),
                        "cannot write input buffer"
                    );
                    schedule.access(
                        Resource::Buffer(id),
                        !matches!(port, Port::Write(_)),
                        writes,
                    )?;
                    (1, limits.max_storage_buffers_per_shader_stage)
                }
                Port::Texture(id) | Port::Store(id) => {
                    let t = self
                        .base
                        .textures
                        .get(id as usize)
                        .context("unknown texture")?;
                    let store = matches!(port, Port::Store(_));
                    ensure!(!store || compute, "storage texture requires compute");
                    let usage = if store {
                        TextureUsage::Storage
                    } else {
                        TextureUsage::Sampled
                    };
                    ensure!(t.usage.contains(&usage), "texture usage mismatch");
                    schedule.access(Resource::Texture(id), !store, store)?;
                    if store {
                        (2, limits.max_storage_textures_per_shader_stage)
                    } else {
                        (3, limits.max_sampled_textures_per_shader_stage)
                    }
                }
                Port::Sample(view) => {
                    self.view_info(view)?;
                    if let View::Slice {
                        target,
                        mip,
                        layer,
                        previous: true,
                    } = view
                    {
                        schedule.history.insert(Resource::Image(View::Slice {
                            target,
                            mip,
                            layer,
                            previous: false,
                        }));
                        schedule.access(Resource::Image(view), false, false)?;
                    } else {
                        schedule.access(Resource::Image(view), true, false)?;
                    }
                    (3, limits.max_sampled_textures_per_shader_stage)
                }
                Port::Sampler(id) => {
                    ensure!((id as usize) < self.base.samplers.len(), "unknown sampler");
                    schedule.access(Resource::Sampler(id), false, false)?;
                    (4, limits.max_samplers_per_shader_stage)
                }
            };
            counts[slot] += 1;
            limit("bindings per stage", counts[slot], maximum)?;
        }
        Ok(())
    }

    fn check_pass(
        &self,
        node: &Node,
        schedule: &mut Dependencies,
        budget: &mut Budget,
        limits: &wgpu::Limits,
    ) -> Result<()> {
        ensure!(
            (node.shader as usize) < self.base.shaders.len(),
            "unknown shader"
        );
        let compute = matches!(node.work, Work::Compute { .. });
        self.check_ports(&node.ports, compute, schedule, limits)?;
        let valid_name = |s: &str| (1..=256).contains(&s.len()) && !s.contains('\0');
        let count = match &node.work {
            Work::Compute { entry, groups } => {
                ensure!(valid_name(entry), "invalid compute entry");
                *groups
            }
            Work::Raster {
                vertex,
                fragment,
                colors,
                depth,
                draw,
            } => {
                ensure!(
                    valid_name(vertex) && valid_name(fragment),
                    "invalid raster entry"
                );
                ensure!(!colors.is_empty(), "missing color attachment");
                limit(
                    "color attachments",
                    colors.len() as u64,
                    limits.max_color_attachments,
                )?;
                // Both supported color formats cost eight WebGPU attachment bytes.
                limit(
                    "color attachment bytes",
                    colors.len() as u64 * 8,
                    limits.max_color_attachment_bytes_per_sample,
                )?;
                let mut extent = None;
                for (view, load, is_depth) in colors
                    .iter()
                    .map(|c| (c.view, c.load, false))
                    .chain(depth.iter().map(|&v| (v, false, true)))
                {
                    ensure!(
                        !matches!(view, View::Slice { previous: true, .. }),
                        "cannot write previous frame"
                    );
                    let (format, size) = self.view_info(view)?;
                    ensure!(
                        (format == Format::Depth) == is_depth,
                        "attachment format mismatch"
                    );
                    ensure!(
                        *extent.get_or_insert(size) == size,
                        "attachment extent mismatch"
                    );
                    schedule.access(Resource::Image(view), load, true)?;
                }
                *draw
            }
        };
        match count {
            Count::Direct(dims) => {
                ensure!(!dims.contains(&0), "empty work");
                if compute {
                    limit(
                        "dispatch axis",
                        *dims.iter().max().unwrap(),
                        limits.max_compute_workgroups_per_dimension.min(65535),
                    )?;
                    charge(
                        &mut budget.max_workgroups,
                        dims.map(u64::from).iter().product(),
                        "dispatch",
                    )
                } else {
                    ensure!(dims[2] == 1, "invalid draw dimensions");
                    charge(
                        &mut budget.max_vertices,
                        u64::from(dims[0]) * u64::from(dims[1]),
                        "draw",
                    )
                }
            }
            Count::Indirect { buffer, offset } => {
                ensure!(budget.allow_indirect, "indirect commands not granted");
                self.base.range(
                    buffer,
                    Usage::Indirect,
                    offset,
                    if compute { 12 } else { 16 },
                )?;
                schedule.access(Resource::Buffer(buffer), true, false)
            }
        }
    }
}
