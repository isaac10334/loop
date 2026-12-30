//! Transactional replacement for the trusted native graph embedder.
//! No guest GPU port, file watcher, persistent save or new grant is involved.
use super::{Budget, Command, Graph, GraphSession, Stats};
use crate::{
    profile::{Linked, digest, scope},
    runtime::{Cancellation, Grants, Input, Instance},
};
use anyhow::{Context, Result, ensure};
use std::{
    sync::Arc,
    thread::{self, JoinHandle},
};

/// Compare both digests against a separately reviewed pair. A digest alone
/// grants nothing. The graph digest covers the serialized graph including WGSL.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Pins {
    pub profile: String,
    pub graph: String,
}

impl Pins {
    pub fn measure(linked: &Linked, graph: &Graph) -> Result<Self> {
        Ok(Self {
            profile: linked.sha256().into(),
            graph: digest(&serde_json::to_vec(graph)?),
        })
    }
}

type Authorize = dyn Fn(&Pins) -> bool + Send + Sync;
type Decode = dyn Fn(&[u8]) -> Result<Vec<Command>>;

struct Generation {
    pins: Pins,
    instance: Instance,
    gpu: GraphSession,
}

impl Generation {
    fn render(
        &mut self,
        input: &Input,
        policy: &Policy,
        active: impl Fn() -> bool,
    ) -> Result<Vec<u8>> {
        let gate = self.instance.cancellation();
        let valid = || active() && (policy.authorized)(&self.pins) && !gate.retired();
        let bytes = self.instance.frame_with_cancel(input, || !valid())?;
        ensure!(bytes.starts_with(&policy.tag), "incompatible checkpoint");
        let writes = (policy.decode)(&bytes)?;
        self.gpu.frame_if(&writes, valid)?;
        Ok(bytes)
    }
}

struct Policy {
    tag: [u8; 8],
    authorized: Arc<Authorize>,
    decode: Box<Decode>,
}

/// Owns one active generation and at most one unpublished replacement.
/// All calls except staging run on the frame owner. See the graphics README
/// for the checkpoint, authorization, resource and shutdown requirements.
pub struct Renderer {
    active: Generation,
    policy: Policy,
    scope: Vec<u8>,
    budget: Budget,
    checkpoint: Vec<u8>,
    worker: Option<JoinHandle<Result<Generation>>>,
    sequence: u64,
    stopped: bool,
}

impl Renderer {
    /// The CPU-only application receives no host grants. The trusted decoder
    /// validates the complete tagged response and reconstructs graph inputs.
    /// Authorization must be thread-safe, current and specific to the pair.
    pub fn from_device(
        (device, queue): (wgpu::Device, wgpu::Queue),
        linked: Linked,
        graph: Graph,
        budget: Budget,
        tag: [u8; 8],
        authorized: impl Fn(&Pins) -> bool + Send + Sync + 'static,
        decode: impl Fn(&[u8]) -> Result<Vec<Command>> + 'static,
    ) -> Result<Self> {
        ensure!(
            tag.iter().all(u8::is_ascii_alphanumeric),
            "invalid checkpoint tag"
        );
        let pins = Pins::measure(&linked, &graph)?;
        ensure!(authorized(&pins), "render pair denied");
        let instance = Instance::launch(&linked, &pins.profile, Grants::default())?;
        let gpu = graph.from_device(budget, device, queue)?;
        ensure!(authorized(&pins), "render grant revoked");
        Ok(Self {
            scope: scope(linked.profile())?,
            active: Generation {
                pins,
                instance,
                gpu,
            },
            policy: Policy {
                tag,
                authorized: Arc::new(authorized),
                decode: Box::new(decode),
            },
            budget,
            checkpoint: Vec::new(),
            worker: None,
            sequence: 0,
            stopped: false,
        })
    }

    fn check_active(&mut self) -> Result<()> {
        if !(self.policy.authorized)(&self.active.pins)
            || self.active.instance.cancellation().retired()
        {
            self.stopped = true;
        }
        ensure!(!self.stopped, "renderer stopped");
        Ok(())
    }

    /// Supply events on this envelope. A compatible save is accepted only at startup.
    pub fn input(&self) -> Input {
        let mut input = self.active.instance.input();
        input.sequence = self.sequence;
        input
    }

    pub fn checkpoint(&self) -> &[u8] {
        &self.checkpoint
    }

    pub fn pins(&self) -> &Pins {
        &self.active.pins
    }

    pub fn stats(&self) -> Stats {
        self.active.gpu.stats()
    }

    /// Revocation of this instance stops its run. Revoke the pair in host
    /// policy to withdraw permission across generations.
    pub fn cancellation(&self) -> Cancellation {
        self.active.instance.cancellation()
    }

    pub fn output(&mut self) -> Result<&wgpu::TextureView> {
        self.check_active()?;
        ensure!(!self.checkpoint.is_empty(), "no committed frame");
        Ok(self.active.gpu.output())
    }

    pub fn read_rgba8(&mut self) -> Result<Vec<u8>> {
        self.output()?;
        self.active.gpu.read_rgba8()
    }

    /// Advance the current generation. An active frame error is terminal:
    /// arbitrary guest memory cannot be rewound after execution.
    pub fn frame(&mut self, input: &Input) -> Result<()> {
        self.check_active()?;
        ensure!(
            input.sequence == self.sequence && self.sequence < u64::MAX,
            "stale frame"
        );
        if let Some(save) = &input.checkpoint {
            ensure!(
                self.checkpoint.is_empty()
                    && save.len() <= crate::runtime::MAX_RESPONSE
                    && save.starts_with(&self.policy.tag),
                "incompatible save"
            );
            (self.policy.decode)(save)?;
        }
        let mut local = input.clone();
        local.sequence = self.active.instance.input().sequence;
        let result = self.active.render(&local, &self.policy, || true);
        self.stopped = result.is_err();
        let bytes = result?;
        self.check_active()?;
        self.sequence += 1;
        self.checkpoint = bytes;
        Ok(())
    }

    /// Start a single background build. Keep rendering until try_apply
    /// consumes it. The resident limit includes both resource sets.
    pub fn stage(&mut self, linked: Linked, graph: Graph) -> Result<()> {
        self.check_active()?;
        ensure!(self.worker.is_none(), "replacement already pending");
        let mut budget = self.budget;
        budget.max_resident_bytes -= self.stats().resident_bytes;
        let expected = self.scope.clone();
        let authorized = self.policy.authorized.clone();
        let live = &self.active.gpu;
        let device = live.session.device.clone();
        let queue = live.session.queue.clone();
        let prior = live.reuse();
        self.worker = Some(
            thread::Builder::new()
                .name("loop-stage-graph".into())
                .spawn(move || {
                    ensure!(
                        scope(linked.profile())? == expected,
                        "profile scope changed"
                    );
                    let pins = Pins::measure(&linked, &graph)?;
                    ensure!(authorized(&pins), "render pair denied");
                    let instance = Instance::launch(&linked, &pins.profile, Grants::default())?;
                    let gpu = graph.rebuild(budget, device, queue, &prior)?;
                    Ok(Generation {
                        pins,
                        instance,
                        gpu,
                    })
                })?,
        );
        Ok(())
    }

    /// False means still building. On false or a rejected edit the input is
    /// unconsumed and may be passed to frame. True consumes the frame.
    pub fn try_apply(&mut self, input: &Input) -> Result<bool> {
        self.check_active()?;
        let worker = self.worker.as_ref().context("no pending replacement")?;
        if !worker.is_finished() {
            return Ok(false);
        }
        let mut next = self
            .worker
            .take()
            .unwrap()
            .join()
            .map_err(|_| anyhow::anyhow!("render worker panicked"))??;
        ensure!(
            !self.checkpoint.is_empty()
                && input.checkpoint.is_none()
                && input.sequence == self.sequence
                && self.sequence < u64::MAX,
            "missing or stale checkpoint"
        );
        let mut trial = input.clone();
        trial.sequence = next.instance.input().sequence;
        trial.checkpoint = Some(self.checkpoint.clone());
        if let Err(error) = self.active.gpu.session.reserve() {
            self.stopped = true;
            return Err(error);
        }
        let gate = self.cancellation();
        let bytes = next.render(&trial, &self.policy, || {
            (self.policy.authorized)(&self.active.pins) && !gate.retired()
        })?;
        // Same queue: the candidate fence also covers every older frame.
        // A failed fence makes continued use of this device unsafe.
        if let Err(error) = next.gpu.session.retire(true) {
            self.stopped = true;
            return Err(error);
        }
        self.check_active()?;
        ensure!((self.policy.authorized)(&next.pins), "replacement revoked");
        self.active = next;
        self.sequence += 1;
        self.checkpoint = bytes;
        Ok(true)
    }
}

impl Drop for Renderer {
    fn drop(&mut self) {
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
        let _ = self.active.gpu.session.retire(true);
    }
}
