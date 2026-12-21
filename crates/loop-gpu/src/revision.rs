//! Compile against existing resource layouts without borrowing the live session.
use super::{Pass, Program, Resources, Session, compile};
use anyhow::{Context, Result, ensure};
use std::{mem, sync::Arc};

/// Send to a bounded worker. Holds device and resource handles, but no queue or
/// window. Drop unused requests and join workers before disposing the session.
pub struct ShaderBuild {
    generation: Arc<()>,
    ticket: Arc<()>,
    device: wgpu::Device,
    resources: Resources,
    program: Program,
}

/// Opaque, single-use replacement. Dropping discards it without modifying live state.
pub struct ShaderRevision {
    generation: Arc<()>,
    ticket: Option<Arc<()>>,
    sources: Vec<String>,
    passes: Vec<(usize, Pass)>,
}

impl ShaderBuild {
    /// Accept only WGSL changes. Build every affected pass before exposing any.
    pub fn stage(self, sources: Vec<String>) -> Result<ShaderRevision> {
        ensure!(
            sources.len() == self.program.shaders.len()
                && sources.iter().map(String::len).sum::<usize>() <= 1 << 20,
            "invalid shader count or size"
        );
        let mut passes = Vec::new();
        for (index, source) in sources.iter().enumerate() {
            if *source == self.program.shaders[index] {
                continue;
            }
            ensure!(!source.trim().is_empty(), "empty replacement WGSL");
            let module =
                compile(&self.device, source).with_context(|| format!("shader {index}"))?;
            for (i, p) in self
                .program
                .pipelines
                .iter()
                .enumerate()
                .filter(|(_, p)| p.shader() == index)
            {
                passes.push((
                    i,
                    Pass::build(&self.device, &self.resources, p, &module)
                        .with_context(|| format!("pipeline {i}"))?,
                ));
            }
        }
        Ok(ShaderRevision {
            generation: self.generation,
            ticket: Some(self.ticket),
            sources,
            passes,
        })
    }
}

impl Session {
    /// Supersede any earlier build, even if this request eventually fails. A
    /// previous rollback stays valid until a revision actually commits.
    pub fn begin_shader_build(&mut self) -> ShaderBuild {
        self.shader_ticket = Arc::new(());
        ShaderBuild {
            generation: self.shader_generation.clone(),
            ticket: self.shader_ticket.clone(),
            device: self.device.clone(),
            resources: self.resources.clone(),
            program: self.program.clone(),
        }
    }

    /// Call between frames after rechecking operator authority. The returned
    /// inverse restores pipelines without compilation or rewinding resident data.
    pub fn swap_shaders(&mut self, mut revision: ShaderRevision) -> Result<ShaderRevision> {
        ensure!(
            Arc::ptr_eq(&self.shader_generation, &revision.generation)
                && revision
                    .ticket
                    .as_ref()
                    .is_none_or(|ticket| Arc::ptr_eq(ticket, &self.shader_ticket)),
            "stale shader revision"
        );
        if revision.ticket.take().is_some() {
            self.stats.pipeline_builds += revision.passes.len() as u64;
        }
        for (index, pass) in &mut revision.passes {
            mem::swap(&mut self.passes[*index], pass);
        }
        mem::swap(&mut self.program.shaders, &mut revision.sources);
        self.shader_generation = Arc::new(());
        revision.generation = self.shader_generation.clone();
        Ok(revision)
    }
}
