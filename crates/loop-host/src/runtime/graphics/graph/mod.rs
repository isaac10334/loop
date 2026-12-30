//! Ordered, host-reviewed native GPU passes. See the graphics README for
//! resource lifetimes, shader obligations and recovery.
mod encode;
pub mod reload;
mod shader;
mod validate;
use super::{Budget, Command, Program, Session, Stats, checked};
use anyhow::{Context, Result, ensure};
use std::{collections::HashMap, sync::Arc};

/// A reviewed native schedule. The base supplies dimensions, buffers, textures,
/// samplers and WGSL. Leave its pipeline list empty and use version 1.
#[derive(serde::Serialize, Clone, Debug)]
pub struct Graph {
    pub base: Program,
    /// Only these buffers can be uploaded. Initially zero.
    pub inputs: Vec<u32>,
    pub targets: Vec<Target>,
    pub passes: Vec<Node>,
}

#[derive(serde::Serialize, Clone, Copy, Debug)]
pub struct Target {
    pub size: [u32; 2],
    pub layers: u32,
    pub mips: u32,
    pub format: Format,
    pub history: bool,
}

#[derive(serde::Serialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum Format {
    Hdr,
    Color,
    Depth,
}

/// Single 2D slice. Previous reads the last successful frame, initially zero.
#[derive(serde::Serialize, Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum View {
    Output,
    Slice {
        target: u32,
        mip: u32,
        layer: u32,
        previous: bool,
    },
}

#[derive(serde::Serialize, Clone, Copy, Debug)]
pub enum Port {
    Uniform(u32),
    Read(u32),
    Write(u32),
    ReadWrite(u32),
    Texture(u32),
    Store(u32),
    Sampler(u32),
    Sample(View),
}

#[derive(serde::Serialize, Clone, Copy, Debug)]
pub struct Color {
    pub view: View,
    pub load: bool,
    pub blend: bool,
}

#[derive(serde::Serialize, Clone, Debug)]
pub struct Node {
    pub shader: u32,
    /// Group zero, in consecutive binding order.
    pub ports: Vec<Port>,
    pub work: Work,
}

#[derive(serde::Serialize, Clone, Debug)]
pub enum Work {
    Compute {
        entry: String,
        groups: Count,
    },
    Raster {
        vertex: String,
        fragment: String,
        colors: Vec<Color>,
        depth: Option<View>,
        draw: Count,
    },
}

#[derive(serde::Serialize, Clone, Copy, Debug)]
pub enum Count {
    /// Workgroups XYZ or vertices, instances, 1.
    Direct([u32; 3]),
    Indirect {
        buffer: u32,
        offset: u64,
    },
}

/// A graph owns its session. Only input writes are exposed to callers.
pub struct GraphSession {
    session: Session,
    schedule: encode::Schedule,
    modules: Arc<HashMap<String, wgpu::ShaderModule>>,
    inputs: Vec<u32>,
    commands: usize,
}

// Only immutable compiled objects cross generations. In particular, no
// bind group, input, output or history view is shared with a trial frame.
struct Reuse {
    device: wgpu::Device,
    modules: Arc<HashMap<String, wgpu::ShaderModule>>,
    pipelines: Vec<encode::Cached>,
}

impl Graph {
    /// Dry check against core limits. Driver and allocation checks happen at open.
    pub fn validate(&self, budget: Budget) -> Result<u64> {
        self.admit(budget, &wgpu::Limits::default())
    }

    fn admit(&self, budget: Budget, limits: &wgpu::Limits) -> Result<u64> {
        let bytes = self.validate_for(budget, limits)?;
        self.reflect(limits)?;
        Ok(bytes)
    }

    /// Open a fresh headless Vulkan session. The caller approves the entire
    /// graph, including all WGSL and bounds on generated indirect arguments.
    pub fn open(&self, budget: Budget) -> Result<GraphSession> {
        self.validate(budget)?;
        let (device, queue) = Session::open_device(|limits| self.validate_for(budget, limits))?;
        self.from_device(budget, device, queue)
    }

    /// Use a matched device and queue owned by the host. Failure never falls
    /// back to different shaders or another device.
    pub fn from_device(
        &self,
        budget: Budget,
        device: wgpu::Device,
        queue: wgpu::Queue,
    ) -> Result<GraphSession> {
        self.build(budget, device, queue, None)
    }

    fn rebuild(
        &self,
        budget: Budget,
        device: wgpu::Device,
        queue: wgpu::Queue,
        prior: &Reuse,
    ) -> Result<GraphSession> {
        ensure!(
            device == prior.device,
            "graph reload requires the same device"
        );
        self.build(budget, device, queue, Some(prior))
    }

    fn build(
        &self,
        budget: Budget,
        device: wgpu::Device,
        queue: wgpu::Queue,
        prior: Option<&Reuse>,
    ) -> Result<GraphSession> {
        let bytes = self.admit(budget, &device.limits())?;
        let (mut session, modules) = Session::allocate(
            &self.base,
            budget,
            device,
            queue,
            bytes,
            prior.map(|r| r.modules.as_ref()),
        )?;
        let schedule = encode::Schedule::new(
            &mut session,
            self,
            &modules,
            prior.map_or(&[], |r| r.pipelines.as_slice()),
        )?;
        Ok(GraphSession {
            session,
            schedule,
            modules: Arc::new(self.base.shaders.iter().cloned().zip(modules).collect()),
            inputs: self.inputs.clone(),
            commands: self.passes.len(),
        })
    }
}

impl GraphSession {
    fn reuse(&self) -> Reuse {
        Reuse {
            device: self.session.device.clone(),
            modules: self.modules.clone(),
            pipelines: self.schedule.cached(),
        }
    }

    /// Submit sparse input writes and the entire schedule as one batch.
    /// Only a successful submission advances history. Discard after device loss.
    pub fn frame(&mut self, writes: &[Command]) -> Result<()> {
        self.frame_if(writes, || true)
    }

    fn frame_if(&mut self, writes: &[Command], authorized: impl FnOnce() -> bool) -> Result<()> {
        let s = &mut self.session;
        ensure!(
            writes.len() <= s.budget.max_commands - self.commands,
            "graph command limit"
        );
        let bytes = if writes.is_empty() {
            0
        } else {
            ensure!(
                writes.iter().all(
                    |cmd| matches!(cmd,Command::Write{buffer,..} if self.inputs.contains(buffer))
                ),
                "only graph input writes allowed"
            );
            s.program
                .batch(
                    writes,
                    s.budget,
                    s.device.limits().max_compute_workgroups_per_dimension,
                )?
                .writes
        };
        s.reserve()?;
        let batch = s.encode_then(writes, bytes, |encoder| {
            self.schedule
                .encode(encoder, s, (s.stats.submissions % 2) as usize)
        })?;
        ensure!(authorized(), "render grant revoked");
        s.enqueue(batch)?;
        s.stats.submissions += 1;
        s.stats.commands += (writes.len() + self.commands) as u64;
        s.stats.write_bytes += bytes;
        Ok(())
    }

    pub fn stats(&self) -> Stats {
        self.session.stats()
    }
    pub fn adapter(&self) -> &str {
        self.session.adapter()
    }
    pub fn output(&self) -> &wgpu::TextureView {
        self.session.output()
    }
    /// Synchronous capture for oracle comparisons only.
    pub fn read_rgba8(&mut self) -> Result<Vec<u8>> {
        self.session.read_rgba8()
    }
    /// One pending snapshot, at most 64 KiB. See Session::request_summary.
    pub fn request_summary(&mut self, buffer: u32, offset: u64, size: u64) -> Result<()> {
        self.session.request_summary(buffer, offset, size)
    }
    pub fn poll_summary(&mut self) -> Result<Option<Vec<u8>>> {
        self.session.poll_summary()
    }
}
