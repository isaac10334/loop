//! Resident, offscreen GPU execution for reviewed programs. The embedding host
//! verifies package identity and grants before opening a session.
#![forbid(unsafe_code)]

mod encode;
mod program;
mod readback;
mod resources;
pub mod shader;
mod validate;

use anyhow::{Context, Result, ensure};
use pollster::block_on;
pub use program::*;
use resources::{Pass, Resources, compile};
use std::{collections::VecDeque, time::Duration};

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
    in_flight: VecDeque<wgpu::SubmissionIndex>,
    summary: Option<readback::Pending>,
    stats: Stats,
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
        let instance = wgpu::Instance::new(wgpu::InstanceDescriptor {
            backends: wgpu::Backends::VULKAN,
            ..wgpu::InstanceDescriptor::new_without_display_handle()
        });
        let adapter = block_on(instance.request_adapter(&wgpu::RequestAdapterOptions::default()))
            .context("request Vulkan adapter")?;
        let (device, queue) = block_on(adapter.request_device(&wgpu::DeviceDescriptor::default()))
            .context("open GPU device")?;
        Self::from_device(program, budget, device, queue)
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
        let info = device.adapter_info();
        let adapter = format!("{} ({:?}, {:?})", info.name, info.backend, info.device_type);
        let modules = program
            .shaders
            .iter()
            .enumerate()
            .map(|(i, s)| compile(&device, s).with_context(|| format!("shader {i}")))
            .collect::<Result<Vec<_>>>()?;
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
        Ok(Self {
            device,
            queue,
            adapter,
            program: program.clone(),
            budget,
            resources,
            passes,
            stats,
            in_flight: VecDeque::new(),
            summary: None,
        })
    }

    pub fn adapter(&self) -> &str {
        &self.adapter
    }
    pub fn stats(&self) -> Stats {
        self.stats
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
        let other = self.program.shaders.iter().map(String::len).sum::<usize>() - old.len();
        ensure!(
            source.len() <= (1 << 20) - other && !source.trim().is_empty(),
            "invalid replacement WGSL size"
        );
        let module = compile(&self.device, source).with_context(|| format!("shader {index}"))?;
        let mut changed = Vec::new();
        for (i, p) in self
            .program
            .pipelines
            .iter()
            .enumerate()
            .filter(|(_, p)| p.shader() == index)
        {
            changed.push((
                i,
                Pass::build(&self.device, &self.resources, p, &module)
                    .with_context(|| format!("pipeline {i}"))?,
            ));
        }
        self.stats.pipeline_builds += changed.len() as u64;
        for (i, pass) in changed {
            self.passes[i] = pass;
        }
        self.program.shaders[index] = source.to_owned();
        Ok(())
    }

    /// Validate the entire batch before enqueueing even its first write. The
    /// first draw clears transparent black; the first depth draw clears to 1.
    /// A compute-only batch leaves the previous color target intact.
    pub fn submit(&mut self, commands: &[Command]) -> Result<()> {
        let transfers = self.program.batch(
            commands,
            self.budget,
            self.device.limits().max_compute_workgroups_per_dimension,
        )?;
        self.reserve()?;
        let batch = self.encode(commands, transfers.writes)?;
        self.enqueue(batch)?;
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
