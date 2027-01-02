//! Stock, synchronous Wasmtime + wgpu host for a linked application. Each launch
//! owns an engine (including its interrupt epoch), a store and an optional GPU
//! session. No WASI context, native plugin loading or implicit dependency grants.
use crate::{profile::Linked, transfer};
use anyhow::{Result, ensure};
use std::{
    collections::BTreeMap,
    sync::{
        Arc, Weak,
        atomic::{AtomicBool, Ordering},
    },
};
use wasmtime::error::Context as WasmtimeContext;
use wasmtime::{
    Config, Engine, Store, StoreLimits, StoreLimitsBuilder,
    component::{Component, HasSelf, Linker},
};

use graphics::{Budget, Command, Program, Session};
mod admission;
pub mod graphics;
pub mod schedule;
pub mod ticks;
pub use admission::Limits;

mod bindings {
    wasmtime::component::bindgen!({
        path: "wit/runtime", world: "desktop-runner",
        additional_derives: [serde::Deserialize, serde::Serialize],
    });
}
pub use bindings::exports::loopkit::runtime::application::Input;
pub use bindings::loopkit::runtime::{controllers, pointer};
#[cfg(test)]
mod controller_tests;
#[cfg(any(test, all(windows, feature = "presentation")))]
pub(crate) mod pads;
pub const CONTROLLERS: &str = "loopkit:runtime/controllers@0.1.0";
use bindings::loopkit::runtime::{gpu, lookup};
#[cfg(test)]
pub(crate) mod pointer_tests;

pub const POINTER: &str = "loopkit:runtime/pointer@0.1.0";

pub const GPU: &str = "loopkit:runtime/gpu@0.1.0";
pub const LOOKUP: &str = "loopkit:runtime/lookup@0.1.0";
const APPLICATION: &str = "loopkit:runtime/application@0.1.0";
const MAX_RESPONSE: usize = 256 << 10;
const FUEL: u64 = 100_000_000;

/// Issued by the embedder, never deserialized from the application. Each port
/// names the *importing* node, not a transitively privileged root. Explicitly
/// granting an empty lookup allows calls but discloses no entries.
#[derive(Clone, Default)]
pub struct Grants {
    /// Allows a focused desktop session to accept capture requests.
    pub pointer: Option<String>,
    /// Allows a focused desktop session to read gamepad state.
    pub controllers: Option<String>,
    pub gpu: Option<String>,
    pub lookup: Option<(String, BTreeMap<String, u32>)>,
}

struct Gate {
    engine: Engine,
    retired: AtomicBool,
}

/// A retained cancellation handle cannot keep an instance or its engine alive.
/// Cancellation interrupts Wasm, not a driver call. An already admitted GPU
/// operation may finish, including a callback on the submitting thread. A replacement instance has a different gate.
#[derive(Clone)]
pub struct Cancellation(Weak<Gate>);
impl Cancellation {
    pub fn revoke(&self) {
        if let Some(gate) = self.0.upgrade() {
            gate.retired.store(true, Ordering::Release);
            gate.engine.increment_epoch();
        }
    }
    #[cfg(all(windows, feature = "presentation"))]
    pub(crate) fn belongs_to(&self, instance: &Instance) -> bool {
        self.0.ptr_eq(&instance.cancellation().0)
    }

    pub fn retired(&self) -> bool {
        self.0
            .upgrade()
            .is_none_or(|gate| gate.retired.load(Ordering::Acquire))
    }
}

struct State {
    limits: StoreLimits,
    gate: Arc<Gate>,
    entries: BTreeMap<String, u32>,
    active: bool,
    invalid: bool,
    command_limit: usize,
    refused_count: Option<usize>,
    pending: Option<Vec<gpu::Command>>,
    controllers_approved: bool,
    controllers: Option<controllers::Snapshot>,
    pointer_enabled: bool,
    pointer_approved: bool,
    snapshot: Option<pointer::Snapshot>,
    request: Option<bool>,
}

impl controllers::Host for State {
    fn sample(&mut self) -> controllers::Snapshot {
        if self.active
            && self.controllers_approved
            && !self.gate.retired.load(Ordering::Acquire)
            && let Some(snapshot) = &self.controllers
        {
            return snapshot.clone();
        }
        controllers::Snapshot {
            granted: false,
            overflow: false,
            devices: vec![],
            events: vec![],
        }
    }
}

impl pointer::Host for State {
    fn sample(&mut self) -> pointer::Snapshot {
        if self.active
            && !self.gate.retired.load(Ordering::Acquire)
            && let Some(snapshot) = self.snapshot
        {
            return snapshot;
        }
        pointer::Snapshot {
            focused: false,
            focus_changed: false,
            capture: pointer::Capture::Denied,
            activation: false,
            motion: (0., 0.),
            wheel_lines: (0., 0.),
            wheel_pixels: (0., 0.),
            pressed: 0,
            released: 0,
            held: 0,
        }
    }

    fn request(&mut self) -> bool {
        let snapshot = self.sample();
        if self.pointer_enabled
            && self.pointer_approved
            && snapshot.focused
            && snapshot.activation
            && self.request.is_none()
        {
            self.request = Some(true);
            return true;
        }
        false
    }

    fn release(&mut self) {
        if self.active {
            self.request = Some(false);
        }
    }
}

impl lookup::Host for State {
    fn get(&mut self, key: String) -> Result<u32, String> {
        if self.gate.retired.load(Ordering::Acquire) || !self.active || key.len() > 256 {
            return Err("E_LOOKUP_DENIED".into());
        }
        self.entries
            .get(&key)
            .copied()
            .ok_or_else(|| "E_LOOKUP_DENIED".into())
    }
}
impl gpu::Host for State {
    fn submit(&mut self, commands: Vec<gpu::Command>) -> Result<(), String> {
        if !self.active
            || self.invalid
            || self.pending.is_some()
            || self.gate.retired.load(Ordering::Acquire)
            || commands.is_empty()
        {
            self.invalid = true;
            return Err("E_FRAME_BATCH".into());
        }
        if commands.len() > self.command_limit {
            self.invalid = true;
            self.refused_count = Some(commands.len());
            return Err("E_FRAME_BATCH".into());
        }
        self.pending = Some(commands);
        Ok(())
    }
}

fn lower(command: gpu::Command) -> Command {
    match command {
        gpu::Command::Write(w) => Command::Write {
            buffer: w.buffer,
            offset: w.offset,
            data: w.data,
        },
        gpu::Command::Dispatch(d) => Command::Dispatch {
            pipeline: d.pipeline,
            groups: [d.x, d.y, d.z],
        },
        gpu::Command::Draw(d) => Command::Draw {
            pipeline: d.pipeline,
            vertices: d.vertices,
            instances: d.instances,
        },
        gpu::Command::DispatchIndirect(d) => Command::DispatchIndirect {
            pipeline: d.pipeline,
            buffer: d.buffer,
            offset: d.offset,
        },
        gpu::Command::DrawIndirect(d) => Command::DrawIndirect {
            pipeline: d.pipeline,
            buffer: d.buffer,
            offset: d.offset,
        },
        gpu::Command::Copy(c) => Command::Copy {
            src: c.src,
            dst: c.dst,
            src_offset: c.src_offset,
            dst_offset: c.dst_offset,
            size: c.size,
        },
    }
}

/// A live application. Drop retires the generation. On frame failure discard
/// the instance: guest state may have advanced, even without a GPU submission.
pub struct Instance {
    store: Store<State>,
    runner: bindings::DesktopRunner,
    session: Option<Session>,
    size: [u32; 2],
    sequence: u64,
    fuel: u64,
}

impl Instance {
    /// Approve the exact profile separately from issuing rights. Program and
    /// Component bytes have already been captured; no paths are reopened.
    pub fn launch(linked: &Linked, approved_sha256: &str, grants: Grants) -> Result<Self> {
        Self::launch_with_limits(
            linked,
            approved_sha256,
            grants,
            Limits::default(),
            Limits::default(),
        )
    }

    /// Headless Program v1 timing uses the usual admission and grant checks.
    /// Unsupported adapters retain CPU counters. Call finish_gpu_timing once.
    pub fn launch_with_gpu_timing(
        linked: &Linked,
        approved_sha256: &str,
        grants: Grants,
    ) -> Result<Self> {
        let instance = Self::open(
            linked,
            approved_sha256,
            grants,
            Limits::default(),
            Limits::default(),
            Session::timed,
        )?;
        ensure!(instance.session.is_some(), "E_GPU_GRANT");
        Ok(instance)
    }

    /// Stop measuring and collect only ready counters. Incomplete pairs count
    /// as dropped. No guest buffers or pixels are accessed, even at teardown.
    pub fn finish_gpu_timing(&mut self) -> Result<Option<graphics::GpuTiming>> {
        Ok(self
            .finish_gpu_timing_with_pending()?
            .map(|(timing, _)| timing))
    }

    /// Consume the same report as [Self::finish_gpu_timing], also returning
    /// the number of pass pairs still awaiting mapping at the final poll.
    /// The count is included in dropped_samples. Neither method waits.
    pub fn finish_gpu_timing_with_pending(&mut self) -> Result<Option<(graphics::GpuTiming, u64)>> {
        match self.session.as_mut() {
            Some(session) => session.finish_timing(),
            None => Ok(None),
        }
    }

    /// Consume the same immutable closure checked by preflight. Neither a
    /// successful preview nor application metadata supplies importer grants.
    pub fn launch_with_limits(
        linked: &Linked,
        approved_sha256: &str,
        grants: Grants,
        requested: Limits,
        ceilings: Limits,
    ) -> Result<Self> {
        Self::open(
            linked,
            approved_sha256,
            grants,
            requested,
            ceilings,
            Session::new,
        )
    }

    /// Share the presenter's device without exposing it to application code.
    #[cfg(all(windows, feature = "presentation"))]
    pub fn launch_on(
        linked: &Linked,
        approved_sha256: &str,
        grants: Grants,
        device: wgpu::Device,
        queue: wgpu::Queue,
    ) -> Result<Self> {
        Self::open(
            linked,
            approved_sha256,
            grants,
            Limits::default(),
            Limits::default(),
            |program, budget| Session::from_device(program, budget, device, queue),
        )
    }

    /// Check selection and explicit grants before allocating platform resources.
    fn check_ports(linked: &Linked, approved_sha256: &str, grants: &Grants) -> Result<()> {
        ensure!(
            linked.sha256() == approved_sha256,
            "E_PROFILE_APPROVAL: expected the independently reviewed profile SHA-256"
        );
        for node in &linked.profile().component {
            for (port, target) in &node.bindings {
                ensure!(
                    target != "$host"
                        || port.starts_with("wasi:")
                        || matches!(port.as_str(), GPU | LOOKUP | POINTER | CONTROLLERS),
                    "E_PROFILE_PORT: no stock provider for {port}"
                );
            }
        }
        ensure!(
            grants.controllers.is_none()
                || grants.controllers.as_deref() == linked.importer(CONTROLLERS),
            "E_CONTROLLER_GRANT: require exact importer {:?}",
            linked.importer(CONTROLLERS)
        );
        ensure!(
            grants.pointer.is_none() || grants.pointer.as_deref() == linked.importer(POINTER),
            "E_POINTER_GRANT: require exact importer {:?}",
            linked.importer(POINTER)
        );
        ensure!(
            linked.importer(GPU) == grants.gpu.as_deref(),
            "E_GPU_GRANT: require exact importer {:?}",
            linked.importer(GPU)
        );
        ensure!(
            linked.importer(LOOKUP) == grants.lookup.as_ref().map(|(id, _)| id.as_str()),
            "E_LOOKUP_GRANT: require exact importer {:?}",
            linked.importer(LOOKUP)
        );
        ensure!(
            linked.program().is_some() == grants.gpu.is_some(),
            "E_GPU_PROGRAM: require exactly one program for a GPU import"
        );
        Ok(())
    }

    fn prepare_component(bytes: &[u8]) -> Result<bindings::DesktopRunnerPre<State>> {
        let mut config = Config::new();
        config
            .consume_fuel(true)
            .epoch_interruption(true)
            .wasm_component_model(true);
        let engine = Engine::new(&config)?;
        let component = Component::from_binary(&engine, bytes)?;
        transfer::check_other_imports(
            &component,
            &[
                (LOOKUP, "get"),
                (GPU, "submit"),
                (POINTER, "sample"),
                (CONTROLLERS, "sample"),
                (POINTER, "request"),
                (POINTER, "release"),
            ],
        )?;
        let Some((_, app)) = component.get_export(None, APPLICATION) else {
            anyhow::bail!("E_PROFILE_APPLICATION: missing {APPLICATION}");
        };
        let mut linker = Linker::new(&engine);
        // Leave only validated WASI adapter members to be filled by trap stubs.
        bindings::DesktopRunner::add_to_linker::<_, HasSelf<_>>(&mut linker, |s| s)?;
        linker.define_unknown_imports_as_traps(&component)?;
        let linked = linker
            .instantiate_pre(&component)
            .context("E_PROFILE_IMPORT_ABI")?;
        // RunnerPre resolves interface indices but defers nested function
        // signatures to instantiation. Check frame before creating a device.
        let Some((wasmtime::component::types::ComponentItem::ComponentFunc(frame), _)) =
            component.get_export(Some(&app), "frame")
        else {
            anyhow::bail!("E_PROFILE_APPLICATION_ABI: missing frame");
        };
        ensure!(!frame.async_(), "E_PROFILE_APPLICATION_ABI: async frame");
        frame
            .typecheck::<(Input,), (Result<Vec<u8>, String>,)>(&linked.instance_type())
            .context("E_PROFILE_APPLICATION_ABI")?;
        Ok(bindings::DesktopRunnerPre::new(linked).context("E_PROFILE_APPLICATION_ABI")?)
    }

    fn open(
        linked: &Linked,
        approved_sha256: &str,
        grants: Grants,
        requested: Limits,
        ceilings: Limits,
        device: impl FnOnce(&Program, Budget) -> Result<Session>,
    ) -> Result<Self> {
        let program = Self::check_request(linked, approved_sha256, &grants, requested, ceilings)?;
        let size = program.as_ref().map_or([0, 0], |p| [p.width, p.height]);
        let prepared = Self::prepare_component(linked.component())?;
        let engine = prepared.engine().clone();
        // Resolve adapter constraints before guest start functions can run.
        let session = program
            .as_ref()
            .map(|p| device(p, requested.budget()))
            .transpose()?;
        let gate = Arc::new(Gate {
            engine: engine.clone(),
            retired: AtomicBool::new(false),
        });
        let mut store = Store::new(
            &engine,
            State {
                gate,
                entries: grants
                    .lookup
                    .map(|(_, entries)| entries)
                    .unwrap_or_default(),
                limits: StoreLimitsBuilder::new()
                    .memory_size(requested.memory_bytes)
                    .memories(32)
                    .instances(256)
                    .tables(64)
                    .table_elements(65536)
                    .build(),
                active: false,
                invalid: false,
                command_limit: requested.commands,
                refused_count: None,
                pending: None,
                controllers_approved: grants.controllers.is_some(),
                controllers: None,
                pointer_enabled: linked.importer(POINTER).is_some(),
                pointer_approved: grants.pointer.is_some(),
                snapshot: None,
                request: None,
            },
        );
        store.limiter(|s| &mut s.limits);
        // Wasmtime charges the outer list slots as well as the upload bytes.
        store.set_hostcall_fuel(transfer::TRANSFER_BYTES + 4096 * size_of::<gpu::Command>());
        store.set_fuel(requested.fuel)?;
        store.set_epoch_deadline(1);
        let runner = prepared
            .instantiate(&mut store)
            .context("E_PROFILE_START: link application")?;
        ensure!(
            !store.data().invalid,
            "E_PROFILE_START: work attempted before first frame"
        );
        Ok(Self {
            store,
            runner,
            session,
            size,
            sequence: 0,
            fuel: requested.fuel,
        })
    }

    pub fn cancellation(&self) -> Cancellation {
        Cancellation(Arc::downgrade(&self.store.data().gate))
    }
    #[cfg(all(windows, feature = "presentation"))]
    pub(crate) fn graphics_mut(&mut self) -> Result<&mut Session> {
        ensure!(!self.cancellation().retired(), "E_FRAME_REVOKED");
        self.session
            .as_mut()
            .ok_or_else(|| anyhow::anyhow!("E_GPU_GRANT"))
    }
    pub fn graphics(&self) -> Option<&Session> {
        self.session.as_ref()
    }
    #[cfg(all(windows, feature = "presentation"))]
    pub(crate) fn controllers_approved(&self) -> bool {
        self.store.data().controllers_approved && !self.cancellation().retired()
    }

    #[cfg(all(windows, feature = "presentation"))]
    pub(crate) fn pointer_policy(&self) -> (bool, bool) {
        let state = self.store.data();
        (state.pointer_enabled, state.pointer_approved)
    }

    #[cfg(any(test, all(windows, feature = "presentation")))]
    pub(crate) fn take_pointer_request(&mut self) -> Option<bool> {
        self.store.data_mut().request.take()
    }

    /// Return a fresh input envelope. The host supplies elapsed time and events.
    pub fn input(&self) -> Input {
        Input {
            sequence: self.sequence,
            width: self.size[0],
            height: self.size[1],
            elapsed_us: 0,
            keys: vec![],
            pointer: None,
            checkpoint: None,
        }
    }
    /// Submit only after a successful guest return and cancellation check.
    pub fn frame(&mut self, input: &Input) -> Result<Vec<u8>> {
        self.frame_with_cancel(input, || false)
    }

    /// Poll a cooperative cancellation source at admission and again immediately
    /// before commit. Use `cancellation().revoke()` to interrupt in-flight Wasm.
    pub fn frame_with_cancel(
        &mut self,
        input: &Input,
        cancelled: impl Fn() -> bool,
    ) -> Result<Vec<u8>> {
        self.frame_with_pointer(input, None, cancelled)
    }

    // Keep input on the caller's stack until this instance actually runs.
    // A successful replacement can park the current instance without calling it.
    pub(crate) fn frame_with_pointer(
        &mut self,
        input: &Input,
        snapshot: Option<pointer::Snapshot>,
        cancelled: impl Fn() -> bool,
    ) -> Result<Vec<u8>> {
        self.frame_with_devices(input, snapshot, None, cancelled)
    }

    pub(crate) fn frame_with_devices(
        &mut self,
        input: &Input,
        snapshot: Option<pointer::Snapshot>,
        controllers: Option<controllers::Snapshot>,
        cancelled: impl Fn() -> bool,
    ) -> Result<Vec<u8>> {
        ensure!(!cancelled(), "E_FRAME_CANCELLED");
        ensure!(
            input.sequence == self.sequence && [input.width, input.height] == self.size,
            "E_FRAME_STALE"
        );
        ensure!(
            input.keys.len() <= 256
                && input.keys.iter().all(|k| k.len() <= 128)
                && input
                    .checkpoint
                    .as_ref()
                    .is_none_or(|data| data.len() <= MAX_RESPONSE),
            "E_FRAME_INPUT"
        );
        let cancellation = self.cancellation();
        ensure!(!cancellation.retired(), "E_FRAME_REVOKED");
        self.store.data_mut().controllers = controllers;
        let result = self.execute(input, snapshot, cancelled);
        self.store.data_mut().controllers = None;
        if result.is_err() {
            self.store.data_mut().request = None;
            cancellation.revoke();
        }
        result
    }
    fn execute(
        &mut self,
        input: &Input,
        snapshot: Option<pointer::Snapshot>,
        cancelled: impl Fn() -> bool,
    ) -> Result<Vec<u8>> {
        let start = self
            .session
            .as_ref()
            .and_then(|s| s.timing.as_ref())
            .filter(|t| t.active)
            .map(|_| std::time::Instant::now());
        self.store.set_fuel(self.fuel)?;
        self.store.data_mut().request = None;
        self.store.data_mut().snapshot = snapshot;
        self.store.data_mut().active = true;
        let answer = self
            .runner
            .loopkit_runtime_application()
            .call_frame(&mut self.store, input);
        let state = self.store.data_mut();
        state.active = false;
        state.snapshot = None;
        let pending = state.pending.take();
        if let Some(count) = state.refused_count {
            graphics::limit("commands", count as u64, state.command_limit as u64)?;
        }
        let response = answer
            .context("E_FRAME_TRAP")?
            .map_err(|e| anyhow::anyhow!("E_FRAME: {e}"))?;
        ensure!(
            !state.invalid && response.len() <= MAX_RESPONSE,
            "E_FRAME_INVALID"
        );
        let next = self.sequence.checked_add(1).context("E_FRAME_EXHAUSTED")?;
        ensure!(!cancelled(), "E_FRAME_CANCELLED");
        // Commit point. Do not hold a lock over poll/submit: driver callbacks
        // may synchronously signal cancellation from this same thread.
        ensure!(
            !state.gate.retired.load(Ordering::Acquire),
            "E_FRAME_REVOKED"
        );
        if let Some(commands) = pending {
            let commands: Vec<_> = commands.into_iter().map(lower).collect();
            self.session
                .as_mut()
                .context("E_GPU_GRANT")?
                .submit(&commands)?;
        }
        if let Some(start) = start
            && let Some(t) = self.session.as_mut().and_then(|s| s.timing.as_mut())
        {
            t.cpu.push(start.elapsed());
        }
        self.sequence = next;
        Ok(response)
    }
    /// Host-only bounded buffer readback. Never grants a guest a mapping or device.
    /// At most one pending summary per instance. Poll it on this same instance.
    pub fn request_summary(&mut self, buffer: u32, offset: u64, size: u64) -> Result<()> {
        ensure!(!self.cancellation().retired(), "E_FRAME_REVOKED");
        self.session
            .as_mut()
            .context("E_GPU_GRANT")?
            .request_summary(buffer, offset, size)
    }
    /// Revocation discards even an already queued summary. Never route a pending
    /// result into the instance that replaces its owner.
    pub fn poll_summary(&mut self) -> Result<Option<Vec<u8>>> {
        ensure!(!self.cancellation().retired(), "E_FRAME_REVOKED");
        let value = self
            .session
            .as_mut()
            .context("E_GPU_GRANT")?
            .poll_summary()?;
        ensure!(!self.cancellation().retired(), "E_FRAME_REVOKED");
        Ok(value)
    }
    /// Explicit diagnostic readback, not part of the ordinary frame path.
    pub fn capture(&mut self) -> Result<Vec<u8>> {
        ensure!(
            !self.store.data().gate.retired.load(Ordering::Acquire),
            "E_FRAME_REVOKED"
        );
        self.session.as_mut().context("E_GPU_GRANT")?.read_rgba8()
    }
}
