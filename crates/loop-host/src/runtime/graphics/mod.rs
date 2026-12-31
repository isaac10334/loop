//! Resident, offscreen GPU execution for reviewed programs. The embedding host
//! verifies package identity and grants before opening a session.
#![forbid(unsafe_code)]

mod abi;
mod encode;
pub mod graph;
mod program;
mod readback;
mod resources;
mod samples;
mod timing;
pub use samples::Distribution;
pub(crate) use samples::Samples;
pub(crate) use timing::timing_features;
pub use timing::{GpuTiming, PipelineTiming};
mod revision;
pub use revision::{ShaderBuild, ShaderRevision};
pub mod shader;
mod validate;
pub(crate) use validate::limit;

use anyhow::{Context, Result, ensure};
use pollster::block_on;
pub use program::*;
use resources::{Pass, Resources, compile};
use std::{
    collections::{HashMap, VecDeque},
    time::Duration,
};

/// Logical counters. Submissions count accepted command batches, not readback
/// copies, GPU completion, or presentation. Build counts exclude failed edits.
#[derive(Default, Debug, Clone, Copy, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stats {
    pub resident_bytes: u64,
    pub pipeline_builds: u64,
    pub submissions: u64,
    pub commands: u64,
    pub write_bytes: u64,
    pub copy_bytes: u64,
    pub readback_bytes: u64,
}

/// Instance-local resources and ordered queue. No guest handles escape a batch;
/// an embedder must check grants and instance generation before every call. Drop
/// retires handles through wgpu, not by destroying a potentially shared device.
/// Submission cannot preempt GPU work. Recreate a session after device loss.
pub struct Session {
    device: wgpu::Device,
    queue: wgpu::Queue,
    adapter: String,
    program: Program,
    budget: Budget,
    resources: Resources,
    passes: Vec<Pass>,
    shader_generation: std::sync::Arc<()>,
    shader_ticket: std::sync::Arc<()>,
    in_flight: VecDeque<wgpu::SubmissionIndex>,
    summary: Option<readback::Pending>,
    stats: Stats,
    pub(super) timing: Option<Box<timing::Recorder>>,
}

// Buffer/pipeline creation and encoding return invalid objects on many errors.
// Always check the scope before letting an object reach the next stage.
fn checked<T>(device: &wgpu::Device, f: impl FnOnce() -> T) -> Result<T> {
    let oom = device.push_error_scope(wgpu::ErrorFilter::OutOfMemory);
    let internal = device.push_error_scope(wgpu::ErrorFilter::Internal);
    let validation = device.push_error_scope(wgpu::ErrorFilter::Validation);
    let value = f();
    let errors = [
        block_on(validation.pop()),
        block_on(internal.pop()),
        block_on(oom.pop()),
    ];
    if let Some(error) = errors.into_iter().flatten().next() {
        return Err(error.into());
    }
    Ok(value)
}

impl Session {
    /// Open a headless Vulkan device. Does not require a surface or event loop.
    pub fn new(program: &Program, budget: Budget) -> Result<Self> {
        program.validate(budget)?;
        let (device, queue) = Self::open_device(|limits| program.validate_for(budget, limits))?;
        Self::from_device(program, budget, device, queue)
    }

    fn open_device(
        validate: impl FnOnce(&wgpu::Limits) -> Result<u64>,
    ) -> Result<(wgpu::Device, wgpu::Queue)> {
        Self::device_for(validate, false)
    }

    pub(super) fn timed(program: &Program, budget: Budget) -> Result<Self> {
        program.validate(budget)?;
        let (device, queue) =
            Self::device_for(|limits| program.validate_for(budget, limits), true)?;
        let mut session = Self::from_device(program, budget, device, queue)?;
        session.start_timing(false)?;
        Ok(session)
    }

    fn device_for(
        validate: impl FnOnce(&wgpu::Limits) -> Result<u64>,
        timing: bool,
    ) -> Result<(wgpu::Device, wgpu::Queue)> {
        let instance = wgpu::Instance::new(wgpu::InstanceDescriptor {
            backends: wgpu::Backends::VULKAN,
            ..wgpu::InstanceDescriptor::new_without_display_handle()
        });
        let adapter = block_on(instance.request_adapter(&wgpu::RequestAdapterOptions::default()))
            .context("request Vulkan adapter")?;
        validate(&adapter.limits())?;
        let (device, queue) = block_on(adapter.request_device(&wgpu::DeviceDescriptor {
            required_features: timing_features(&adapter, timing),
            ..Default::default()
        }))
        .context("open GPU device")?;
        Ok((device, queue))
    }

    /// Use a matched native device and queue selected by the trusted host, e.g.
    /// for a surface. The host owns presentation and device-loss notification.
    pub fn from_device(
        program: &Program,
        budget: Budget,
        device: wgpu::Device,
        queue: wgpu::Queue,
    ) -> Result<Self> {
        let resident_bytes = program.validate_for(budget, &device.limits())?;
        Ok(Self::allocate(program, budget, device, queue, resident_bytes, None)?.0)
    }

    fn allocate(
        program: &Program,
        budget: Budget,
        device: wgpu::Device,
        queue: wgpu::Queue,
        resident_bytes: u64,
        prior: Option<&HashMap<String, wgpu::ShaderModule>>,
    ) -> Result<(Self, Vec<wgpu::ShaderModule>)> {
        let info = device.adapter_info();
        let adapter = format!("{} ({:?}, {:?})", info.name, info.backend, info.device_type);
        // Equal sources must resolve to one module handle, even if the
        // same WGSL occupies multiple indices in the approved program.
        let mut known = HashMap::<&str, wgpu::ShaderModule>::new();
        let mut modules = Vec::with_capacity(program.shaders.len());
        for (i, source) in program.shaders.iter().enumerate() {
            let module = match known
                .get(source.as_str())
                .or_else(|| prior.and_then(|m| m.get(source)))
            {
                Some(module) => module.clone(),
                None => {
                    let module = compile(&device, source).with_context(|| format!("shader {i}"))?;
                    known.insert(source, module.clone());
                    module
                }
            };
            modules.push(module);
        }
        let resources = Resources::new(&device, program)?;
        let passes = program
            .pipelines
            .iter()
            .enumerate()
            .map(|(i, p)| {
                Pass::build(&device, &resources, p, &modules[p.shader()])
                    .with_context(|| format!("pipeline {i}"))
            })
            .collect::<Result<Vec<_>>>()?;
        let stats = Stats {
            resident_bytes,
            pipeline_builds: passes.len() as u64,
            ..Default::default()
        };
        Ok((
            Self {
                device,
                queue,
                adapter,
                program: program.clone(),
                budget,
                resources,
                passes,
                shader_generation: Default::default(),
                shader_ticket: Default::default(),
                stats,
                in_flight: VecDeque::new(),
                summary: None,
                timing: None,
            },
            modules,
        ))
    }

    pub fn adapter(&self) -> &str {
        &self.adapter
    }
    pub fn stats(&self) -> Stats {
        self.stats
    }

    #[cfg(all(windows, feature = "presentation"))]
    pub(crate) fn program_version(&self) -> u32 {
        self.program.version
    }

    /// Sample this RGBA8Unorm view from the same device for presentation. A
    /// caller retaining cloned handles is responsible for their extra lifetime.
    pub fn output(&self) -> &wgpu::TextureView {
        &self.resources.color
    }

    /// Replace one host-reviewed WGSL source. Rebuild only dependent pipelines,
    /// keeping the last good program and all resident resources on failure.
    pub fn replace_shader(&mut self, index: u32, source: &str) -> Result<()> {
        let index = index as usize;
        let old = self.program.shaders.get(index).context("unknown shader")?;
        if old == source {
            return Ok(());
        }
        ensure!(source.len() <= 1 << 20, "invalid replacement WGSL size");
        let mut sources = self.program.shaders.clone();
        sources[index] = source.to_owned();
        let revision = self.begin_shader_build().stage(sources)?;
        self.swap_shaders(revision)?;
        Ok(())
    }

    /// Validate the entire batch before enqueueing even its first write. The
    /// first draw per attachment clears transparent black. Depth clears to 1.
    /// A compute-only batch leaves the previous color target intact.
    pub fn submit(&mut self, commands: &[Command]) -> Result<()> {
        let transfers = self.program.batch(
            commands,
            self.budget,
            self.device.limits().max_compute_workgroups_per_dimension,
        )?;
        let measuring = self.timing.as_ref().is_some_and(|t| t.active);
        let wait = (measuring && self.in_flight.len() >= self.budget.max_in_flight)
            .then(std::time::Instant::now);
        self.reserve()?;
        if measuring && let Some(mut timing) = self.timing.take() {
            if let Some(start) = wait {
                timing.wait.push(start.elapsed());
            }
            let (slot, upload) = timing.begin(&self.device, commands)?;
            let batch = self.encode_timed(commands, transfers.writes, slot, upload)?;
            let start = std::time::Instant::now();
            self.enqueue(batch)?;
            timing.submit.push(start.elapsed());
            timing.submitted(&self.device)?;
            self.timing = Some(timing);
        } else {
            let batch = self.encode_then(commands, transfers.writes, |_| {})?;
            self.enqueue(batch)?;
        }
        self.stats.submissions += 1;
        self.stats.commands += commands.len() as u64;
        self.stats.write_bytes += transfers.writes;
        self.stats.copy_bytes += transfers.copies;
        Ok(())
    }

    fn reserve(&mut self) -> Result<()> {
        if self.in_flight.len() >= self.budget.max_in_flight {
            self.retire(false)?;
        }
        Ok(())
    }
    fn enqueue(&mut self, batch: wgpu::CommandBuffer) -> Result<()> {
        let index = checked(&self.device, || self.queue.submit([batch]))?;
        self.in_flight.push_back(index);
        Ok(())
    }
    fn retire(&mut self, all: bool) -> Result<()> {
        let index = if all {
            self.in_flight.back()
        } else {
            self.in_flight.front()
        };
        if let Some(index) = index {
            self.device.poll(wgpu::PollType::Wait {
                submission_index: Some(index.clone()),
                timeout: Some(Duration::from_secs(10)),
            })?;
            if all {
                self.in_flight.clear();
            } else {
                self.in_flight.pop_front();
            }
        }
        Ok(())
    }
}
