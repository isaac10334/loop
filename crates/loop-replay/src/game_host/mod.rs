//! Fixed contract implementation. No tool execution or project discovery.

#[cfg(windows)]
mod gpu_buffer;
#[cfg(windows)]
mod hud_gpu;
#[cfg(windows)]
mod input;
#[cfg(windows)]
mod interaction;
mod memory;
#[cfg(windows)]
mod native;
#[cfg(windows)]
mod offscreen;
#[cfg(windows)]
mod presentation;
#[cfg(windows)]
mod readback;
#[cfg(windows)]
pub(crate) mod replica;
mod save;
mod scene;
#[cfg(windows)]
mod scene_gpu;
#[cfg(windows)]
mod semantic_hud;
#[cfg(windows)]
mod window_metrics;
#[cfg(windows)]
mod workload;
pub const AUTHORED: &str = "loopkit:game/authored-game@0.1.0";
pub const SPATIAL: &str = "loopkit:game/spatial-game@0.1.0";
pub const LINKED_FIELD: &str = "loopkit:game/linked-field@0.1.0";
pub const FIELD: &str = "loopkit:game/field-game@0.1.0";
pub const RESIDENT: &str = "loopkit:game/resident-game@0.1.0";

use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
#[cfg(windows)]
use std::process::{Command, Stdio};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use wasmtime::{
    Config, Engine, Store,
    component::{Component, Linker},
};
use wasmtime_wasi::{ResourceTable, WasiCtx, WasiCtxBuilder, WasiCtxView, WasiView};

wasmtime::component::bindgen!({
    world: "game-app",
    path: "assets/game.wit",
});

const MAX_BRUSH_BYTES: u64 = 16 * 1024;
const MAX_TRACE_BYTES: u64 = 256 * 1024;
// Fuel bounds guest computation, not compilation or time blocked in a host import.
const CALL_FUEL: u64 = 500_000_000;
// Init, restore and edits can rebuild the whole scene before the viewport call.
const SCENE_REBUILD_FUEL: u64 = 8_000_000_000;
// A cold authored restore can build the base scene and then reconstruct edited geometry.
// Do not charge this allowance to per-frame calls, init or legacy games.
const AUTHORED_RESTORE_FUEL: u64 = 10_000_000_000;
const MAX_COMPONENT_BYTES: u64 = 64 * 1024 * 1024;
const MAX_TRACE_COMMANDS: usize = 4096;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MeasureMode {
    Direct,
    Hud,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SceneState {
    pub tick: u64,
    pub phase_milli: i32,
    pub paused: bool,
    pub speed_milli: i32,
    pub marker_offset_milli: i32,
    pub gain: i32,
    pub show_details: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub logical: Option<save::Logical>,
}

impl SceneState {
    fn checkpoint_version(&self) -> u32 {
        if self.logical.is_some() { 2 } else { 1 }
    }

    pub fn phase_seconds(&self) -> f32 {
        self.phase_milli as f32 / 1000.0
    }

    pub fn marker_offset_f32(&self) -> f32 {
        self.marker_offset_milli as f32 / 1000.0
    }
}

impl From<exports::loopkit::game::simulation::SceneState> for SceneState {
    fn from(s: exports::loopkit::game::simulation::SceneState) -> Self {
        Self {
            logical: None,
            tick: s.tick,
            phase_milli: s.phase_milli,
            paused: s.paused,
            speed_milli: s.speed_milli,
            marker_offset_milli: s.marker_offset_milli,
            gain: s.gain,
            show_details: s.show_details,
        }
    }
}

impl From<SceneState> for exports::loopkit::game::simulation::SceneState {
    fn from(s: SceneState) -> Self {
        Self {
            tick: s.tick,
            phase_milli: s.phase_milli,
            paused: s.paused,
            speed_milli: s.speed_milli,
            marker_offset_milli: s.marker_offset_milli,
            gain: s.gain,
            show_details: s.show_details,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum GameCommand {
    Advance(i32),
    SetPaused(bool),
    TogglePaused,
    AdjustSpeed(i32),
    NudgeMarker(i32),
    ToggleDetails,
}

impl From<GameCommand> for exports::loopkit::game::simulation::Command {
    fn from(cmd: GameCommand) -> Self {
        use exports::loopkit::game::simulation::Command as WitCmd;
        match cmd {
            GameCommand::Advance(d) => WitCmd::Advance(d),
            GameCommand::SetPaused(p) => WitCmd::SetPaused(p),
            GameCommand::TogglePaused => WitCmd::TogglePaused,
            GameCommand::AdjustSpeed(d) => WitCmd::AdjustSpeed(d),
            GameCommand::NudgeMarker(d) => WitCmd::NudgeMarker(d),
            GameCommand::ToggleDetails => WitCmd::ToggleDetails,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct BrushAsset {
    pub gain: i32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopedCheckpoint {
    pub version: u32,
    pub scope: String,
    pub component_sha256: String,
    pub brush_sha256: String,
    pub scene: SceneState,
    pub state_sha256: String,
}

struct HostState {
    limits: memory::Tracked,
    wasi: WasiCtx,
    table: ResourceTable,
}

impl WasiView for HostState {
    fn ctx(&mut self) -> WasiCtxView<'_> {
        WasiCtxView {
            ctx: &mut self.wasi,
            table: &mut self.table,
        }
    }
}

pub struct GameComponentRuntime {
    store: Store<HostState>,
    instance: GameApp,
    authored: Option<scene::viewport::Guest>,
    stream: Option<scene::stream_v1::Guest>,
    field: Option<scene::field_v1::Guest>,
    replica: Option<scene::replica_v1::Guest>,
    camera: Option<scene::camera_v1::Guest>,
    field_cpu: bool,
    save: Option<scene::checkpoint_v1::Guest>,
    resident: scene::Resident,
}

impl GameComponentRuntime {
    fn compile(component_path: &Path, expected_sha256: &str) -> Result<Component> {
        let bytes = read_bounded(component_path, MAX_COMPONENT_BYTES)?;
        let actual_sha256 = sha256_bytes(&bytes);
        ensure!(
            actual_sha256.eq_ignore_ascii_case(expected_sha256),
            "E_COMPONENT_CHECKSUM_MISMATCH: expected {expected_sha256}, found {actual_sha256}"
        );
        let mut config = Config::new();
        config.wasm_component_model(true).consume_fuel(true);
        let engine = Engine::new(&config).map_err(|e| anyhow::anyhow!("create engine: {e:#}"))?;
        Component::from_binary(&engine, &bytes)
            .map_err(|e| anyhow::anyhow!("compile game Wasm Component in Wasmtime: {e:#}"))
    }

    // Share compiled code, never stores, mutable guest state or GPU resources.
    fn instantiate(component: &Component) -> Result<Self> {
        let engine = component.engine();
        let mut linker: Linker<HostState> = Linker::new(engine);
        wasmtime_wasi::p2::add_to_linker_sync(&mut linker)
            .map_err(|e| anyhow::anyhow!("link WASI p2: {e:#}"))?;
        let mut store = Store::new(
            engine,
            HostState {
                limits: wasmtime::StoreLimitsBuilder::new()
                    .memory_size(64 * 1024 * 1024)
                    .memories(2)
                    .instances(32)
                    .tables(8)
                    .table_elements(65_536)
                    .build()
                    .into(),
                wasi: WasiCtxBuilder::new().build(),
                table: ResourceTable::new(),
            },
        );
        let has_viewport = component
            .get_export_index(None, "loopkit:game/viewport@0.1.0")
            .is_some();
        // Bound nested WIT lists during lifting, before validation of the
        // individual spans. A legal snapshot is at most 9.6 MB plus draws.
        let has_stream = component
            .get_export_index(None, "loopkit:game/stream-v1@0.1.0")
            .is_some();
        let has_field = component
            .get_export_index(None, "loopkit:game/field-v1@0.1.0")
            .is_some();
        let has_save = component
            .get_export_index(None, "loopkit:game/checkpoint-v1@0.1.0")
            .is_some();
        ensure!(
            !has_field || (has_viewport && !has_stream && has_save),
            "E_GAME_BINDINGS: field requires viewport and checkpoint, not stream"
        );
        if has_field || has_save {
            store.set_hostcall_fuel(64 * 1024);
        } else if has_stream {
            store.set_hostcall_fuel(12 * 1024 * 1024);
        }
        // Apply before instantiation, including start functions and legacy guests.
        store.limiter(|state| &mut state.limits);
        store.set_fuel(CALL_FUEL)?;
        // Both interfaces must refer to the very same Component instance.
        let raw = linker
            .instantiate(&mut store, component)
            .map_err(|e| anyhow::anyhow!("instantiate game: {e:#}"))?;
        let instance = GameApp::new(&mut store, &raw)
            .map_err(|e| anyhow::anyhow!("bind game simulation: {e:#}"))?;
        let pre = raw.instance_pre(&store);
        let authored = if has_viewport {
            Some(
                scene::viewport::GuestIndices::new(&pre)
                    .and_then(|indices| indices.load(&mut store, &raw))
                    .map_err(|e| anyhow::anyhow!("bind authored game: {e:#}"))?,
            )
        } else {
            None
        };
        let stream = if has_stream {
            ensure!(
                has_viewport,
                "E_GAME_BINDINGS: resident world requires viewport fallback"
            );
            Some(
                scene::stream_v1::GuestIndices::new(&pre)
                    .and_then(|indices| indices.load(&mut store, &raw))
                    .map_err(|e| anyhow::anyhow!("bind resident stream: {e:#}"))?,
            )
        } else {
            None
        };
        let field = has_field
            .then(|| {
                scene::field_v1::GuestIndices::new(&pre).and_then(|i| i.load(&mut store, &raw))
            })
            .transpose()
            .map_err(|e| anyhow::anyhow!("bind field: {e:#}"))?;
        let camera = component
            .get_export_index(None, "loopkit:game/camera-v1@0.1.0")
            .map(|_| {
                scene::camera_v1::GuestIndices::new(&pre).and_then(|i| i.load(&mut store, &raw))
            })
            .transpose()
            .map_err(|e| anyhow::anyhow!("bind camera: {e:#}"))?;
        let replica = component
            .get_export_index(None, "loopkit:game/replica-v1@0.1.0")
            .map(|_| {
                scene::replica_v1::GuestIndices::new(&pre).and_then(|i| i.load(&mut store, &raw))
            })
            .transpose()
            .map_err(|e| anyhow::anyhow!("bind replica: {e:#}"))?;
        let save = has_save
            .then(|| {
                scene::checkpoint_v1::GuestIndices::new(&pre).and_then(|i| i.load(&mut store, &raw))
            })
            .transpose()
            .map_err(|e| anyhow::anyhow!("bind checkpoint: {e:#}"))?;
        Ok(Self {
            store,
            instance,
            authored,
            field,
            replica,
            camera,
            field_cpu: has_field && std::env::var_os("LOOP_FIELD_CPU").is_some_and(|v| v == "1"),
            save,
            stream,
            resident: scene::Resident::default(),
        })
    }

    pub fn init(&mut self, gain: i32) -> Result<SceneState> {
        self.store.set_fuel(SCENE_REBUILD_FUEL)?;
        let state = self
            .instance
            .loopkit_game_simulation()
            .call_init(&mut self.store, gain)
            .map_err(|e| anyhow::anyhow!("call init: {e:#}"))?
            .map_err(|e| anyhow::anyhow!("component init rejected: {e}"))?;
        if self.stream.is_some() || self.field.is_some() {
            self.resident = scene::Resident::default();
        }
        self.complete_scene(state.into())
    }

    fn restore_budget(&self) -> u64 {
        if self.authored.is_some() {
            AUTHORED_RESTORE_FUEL
        } else {
            SCENE_REBUILD_FUEL
        }
    }

    pub fn restore(&mut self, state: SceneState) -> Result<SceneState> {
        self.store.set_fuel(self.restore_budget())?;
        let restored = self
            .instance
            .loopkit_game_simulation()
            .call_restore(&mut self.store, state.clone().into())
            .map_err(|e| anyhow::anyhow!("call restore: {e:#}"))?
            .map_err(|e| anyhow::anyhow!("component restore rejected: {e}"))?;
        if self.stream.is_some() || self.field.is_some() {
            self.resident = scene::Resident::default();
        }
        self.load_logical(state.logical.clone())?;
        let mut out: SceneState = restored.into();
        if self.save.is_some() {
            // load-logical is guest code: its result can invalidate the earlier
            // scalar restore. Re-read both halves without granting extra fuel.
            out.logical = state.logical.clone();
            ensure!(
                out == state && self.snapshot_with_remaining_fuel()? == state,
                "E_SAVE_ROUNDTRIP: restored state does not match"
            );
        }
        Ok(out)
    }

    pub fn step(&mut self, cmd: GameCommand) -> Result<SceneState> {
        self.store.set_fuel(SCENE_REBUILD_FUEL)?;
        let next = self
            .instance
            .loopkit_game_simulation()
            .call_step(&mut self.store, cmd.into())
            .map_err(|e| anyhow::anyhow!("call step: {e:#}"))?
            .map_err(|e| anyhow::anyhow!("component step rejected: {e}"))?;
        self.complete_scene(next.into())
    }

    pub fn snapshot(&mut self) -> Result<SceneState> {
        self.store.set_fuel(CALL_FUEL)?;
        self.snapshot_with_remaining_fuel()
    }

    fn snapshot_with_remaining_fuel(&mut self) -> Result<SceneState> {
        let state = self
            .instance
            .loopkit_game_simulation()
            .call_snapshot(&mut self.store)
            .map_err(|e| anyhow::anyhow!("call snapshot: {e:#}"))?;
        self.complete_scene(state.into())
    }

    pub fn render_hud_json(&mut self, interactive: bool) -> Result<String> {
        self.store.set_fuel(CALL_FUEL)?;
        let hud = self
            .instance
            .loopkit_game_simulation()
            .call_render_hud_json(&mut self.store, interactive)
            .map_err(|e| anyhow::anyhow!("call render-hud-json: {e:#}"))?;
        ensure!(hud.len() <= 256 * 1024, "E_HUD_BUDGET: HUD exceeds 256 KiB");
        Ok(hud)
    }
}

fn read_bounded(path: &Path, limit: u64) -> Result<Vec<u8>> {
    let file = fs::File::open(path).with_context(|| format!("open {}", path.display()))?;
    ensure!(
        file.metadata()?.is_file(),
        "E_GAME_FILE: expected regular file"
    );
    let mut bytes = Vec::new();
    file.take(limit + 1).read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 <= limit,
        "E_GAME_BUDGET: {} exceeds {limit} bytes",
        path.display()
    );
    Ok(bytes)
}

pub fn sha256_bytes(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for b in digest {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

pub fn sha256_file(path: &Path) -> Result<String> {
    let mut file = fs::File::open(path).with_context(|| format!("hash file {}", path.display()))?;
    let mut digest = Sha256::new();
    std::io::copy(&mut file, &mut digest)?;
    Ok(format!("{:x}", digest.finalize()))
}

pub fn validate_scope(scope: &str) -> Result<()> {
    ensure!(
        !scope.is_empty()
            && scope.len() <= 32
            && scope
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'),
        "E_INVALID_SCOPE: scope must be 1..=32 ASCII alphanumeric, hyphen, or underscore characters"
    );
    Ok(())
}

pub fn read_pinned_brush(
    path: &Path,
    expected_sha256: Option<&str>,
) -> Result<(BrushAsset, String)> {
    let meta = fs::metadata(path).with_context(|| format!("stat brush {}", path.display()))?;
    ensure!(
        meta.len() <= MAX_BRUSH_BYTES,
        "E_BRUSH_TOO_LARGE: brush exceeds {MAX_BRUSH_BYTES} bytes"
    );
    let bytes = read_bounded(path, MAX_BRUSH_BYTES)?;
    let actual = sha256_bytes(&bytes);
    if let Some(expected) = expected_sha256 {
        ensure!(
            actual.eq_ignore_ascii_case(expected),
            "E_CHECKSUM_MISMATCH: brush {} sha256 mismatch (expected {expected}, got {actual})",
            path.display()
        );
    }
    let brush: BrushAsset = serde_json::from_slice(&bytes)
        .with_context(|| format!("parse brush {}", path.display()))?;
    ensure!(
        (1..=8).contains(&brush.gain),
        "E_INVALID_BRUSH: gain must be in 1..=8, got {}",
        brush.gain
    );
    Ok((brush, actual))
}

pub fn read_trace(path: &Path) -> Result<Vec<GameCommand>> {
    Ok(trace_with_digest(path)?.0)
}

fn trace_with_digest(path: &Path) -> Result<(Vec<GameCommand>, String)> {
    let meta = fs::metadata(path).with_context(|| format!("stat trace {}", path.display()))?;
    ensure!(
        meta.len() <= MAX_TRACE_BYTES,
        "E_TRACE_TOO_LARGE: trace exceeds {MAX_TRACE_BYTES} bytes"
    );
    let bytes = read_bounded(path, MAX_TRACE_BYTES)?;
    let commands: Vec<GameCommand> = serde_json::from_slice(&bytes)
        .with_context(|| format!("parse trace {}", path.display()))?;
    ensure!(
        commands.len() <= MAX_TRACE_COMMANDS,
        "E_TRACE_TOO_LONG: trace has {} commands (max {MAX_TRACE_COMMANDS})",
        commands.len()
    );
    Ok((commands, sha256_bytes(&bytes)))
}

// Readers in other processes must never see a partially rewritten lifecycle record.
fn publish_record(path: &Path, record: &Value) -> Result<()> {
    let mut file =
        tempfile::NamedTempFile::new_in(path.parent().context("missing record directory")?)?;
    file.write_all(&serde_json::to_vec_pretty(record)?)?;
    file.flush()?;
    file.persist(path)?;
    Ok(())
}

pub struct InstanceGuard {
    cancelled: fn() -> bool,
    project_root: PathBuf,
    mode: String,
    instance_id: String,
    epoch: String,
    epoch_dir: PathBuf,
    lock_file: PathBuf,
    // Serialize acquisition and stale-lock recovery, even across CLI processes.
    _owner: fs::File,
    stopped_by: String,
    disposed: bool,
}

impl InstanceGuard {
    pub fn acquire(project_root: &Path, mode: &str, instance_id: &str) -> Result<Self> {
        ensure!(
            !instance_id.is_empty()
                && !instance_id.ends_with('.')
                && instance_id.len() <= 64
                && instance_id.bytes().all(|b| b.is_ascii_lowercase()
                    || b.is_ascii_digit()
                    || b == b'-'
                    || b == b'.'),
            "E_INSTANCE: invalid instance id `{instance_id}`"
        );
        let inst_dir = project_root
            .join(".loop/instances")
            .join(mode)
            .join(instance_id);
        fs::create_dir_all(&inst_dir)?;
        let owner = fs::File::options()
            .write(true)
            .create(true)
            .truncate(false)
            .open(inst_dir.join("game.owner"))?;
        owner
            .try_lock()
            .context("E_INSTANCE_BUSY: game instance already reserved")?;
        let lock_file = inst_dir.join("active.lock");
        if lock_file.is_file() {
            // Check if owning PID in the locked epoch's launch.json is still alive; otherwise reclaim stale lock cleanly.
            let locked_epoch = fs::read_to_string(&lock_file)?;
            ensure!(
                locked_epoch.starts_with("e-")
                    && locked_epoch[2..]
                        .bytes()
                        .all(|b| b.is_ascii_digit() || b == b'-'),
                "E_INSTANCE_BUSY: invalid reservation"
            );
            let record = inst_dir.join(&locked_epoch).join("launch.json");
            let mut old: Value = serde_json::from_slice(&read_bounded(&record, 65536)?)?;
            ensure!(
                old["kind"] == "game"
                    && old["epoch"] == locked_epoch
                    && old["pid"]
                        .as_u64()
                        .and_then(|p| u32::try_from(p).ok())
                        .is_some_and(|pid| !is_pid_running(pid)),
                "E_INSTANCE_BUSY: cannot confirm stale game owner"
            );
            old["state"] = json!("stopped");
            old["stoppedBy"] = json!("stale-owner");
            publish_record(&record, &old)?;
            fs::remove_file(&lock_file)?;
        }
        let mut stamp = unix_now_millis();
        let (epoch, epoch_dir) = loop {
            let epoch = format!("e-{stamp}-{}", std::process::id());
            let dir = inst_dir.join(&epoch);
            match fs::create_dir(&dir) {
                Ok(()) => break (epoch, dir),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => stamp += 1,
                Err(e) => return Err(e.into()),
            }
        };
        let pid = std::process::id();
        let launch = json!({
            "schemaVersion": 1,
            "kind": "game",
            "mode": mode,
            "target": mode,
            "instanceId": instance_id,
            "instance": instance_id,
            "epoch": epoch,
            "pid": pid,
            "state": "active",
            "startedAtUnix": unix_now(),
        });
        // A crash before lock publication leaves no active candidate for stop.
        // Afterwards the reservation always points to a complete, recoverable record.
        let record = epoch_dir.join("launch.json");
        let mut pending = launch.clone();
        pending["state"] = json!("preparing");
        publish_record(&record, &pending)?;
        let mut reservation = tempfile::NamedTempFile::new_in(&inst_dir)?;
        reservation.write_all(epoch.as_bytes())?;
        reservation.flush()?;
        reservation
            .persist_noclobber(&lock_file)
            .context("E_INSTANCE_BUSY: game reservation exists")?;
        if let Err(error) = publish_record(&record, &launch) {
            fs::remove_file(&lock_file)?;
            return Err(error);
        }
        Ok(Self {
            cancelled: || false,
            _owner: owner,
            project_root: project_root.to_path_buf(),
            mode: mode.to_string(),
            instance_id: instance_id.to_string(),
            epoch,
            epoch_dir,
            lock_file,
            stopped_by: "aborted".to_string(),
            disposed: false,
        })
    }

    pub fn instance_id(&self) -> &str {
        &self.instance_id
    }

    pub fn epoch(&self) -> &str {
        &self.epoch
    }

    pub fn stop_request_path(&self) -> PathBuf {
        self.epoch_dir.join("stop.request")
    }

    fn check_replay(&mut self) -> Result<()> {
        let reason = if self.stop_request_path().try_exists()? {
            "loop-stop"
        } else if (self.cancelled)() {
            "ctrl-c"
        } else {
            return Ok(());
        };
        self.set_stopped_by(reason);
        bail!("E_REPLAY_INTERRUPTED: {reason} before checkpoint commit")
    }

    fn replay_steps(
        &mut self,
        commands: &[GameCommand],
        mut apply: impl FnMut(GameCommand) -> Result<()>,
    ) -> Result<()> {
        for &cmd in commands {
            self.check_replay()?;
            apply(cmd)?;
        }
        self.check_replay()
    }

    pub fn set_stopped_by(&mut self, reason: impl Into<String>) {
        self.stopped_by = reason.into();
    }

    pub fn dispose(mut self) -> Result<PathBuf> {
        let receipt_path = self.finish_disposal()?;
        self.disposed = true;
        Ok(receipt_path)
    }

    fn finish_disposal(&self) -> Result<PathBuf> {
        let launch_path = self.epoch_dir.join("launch.json");
        let stopped_at = unix_now();
        let launch = json!({
            "schemaVersion": 1,
            "kind": "game",
            "mode": self.mode,
            "target": self.mode,
            "instanceId": self.instance_id,
            "instance": self.instance_id,
            "epoch": self.epoch,
            "pid": std::process::id(),
            "state": "stopped",
            "stoppedBy": self.stopped_by,
            "stoppedAtUnix": stopped_at,
        });
        ensure!(
            fs::read_to_string(&self.lock_file)? == self.epoch,
            "E_INSTANCE: reservation changed"
        );
        publish_record(&launch_path, &launch)?;
        // The owner file stays locked until disposal returns. A failed receipt
        // must not leave a stopped epoch blocking the next acquisition.
        fs::remove_file(&self.lock_file)?;
        let receipt_dir = self.project_root.join(".loop/receipts");
        fs::create_dir_all(&receipt_dir)?;
        let receipt_path = receipt_dir.join(format!("stop-{}.json", self.instance_id));
        let receipt = json!({
            "schemaVersion": 1,
            "instance": self.instance_id,
            "mode": self.mode,
            "epoch": self.epoch,
            "pid": std::process::id(),
            "stoppedBy": self.stopped_by,
            "stoppedAtUnix": stopped_at,
        });
        // Keep the legacy last-stop path for old readers, but return immutable
        // evidence scoped to the actual target and epoch, even for equal IDs.
        let canonical = self.epoch_dir.join("stop.json");
        publish_record(&canonical, &receipt)?;
        publish_record(&receipt_path, &receipt)?;
        Ok(canonical)
    }
}

impl Drop for InstanceGuard {
    fn drop(&mut self) {
        if !self.disposed {
            let _ = self.finish_disposal();
            self.disposed = true;
        }
    }
}

fn is_pid_running(pid: u32) -> bool {
    #[cfg(windows)]
    {
        Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH"])
            .stdin(Stdio::null())
            .output()
            .map(|o| {
                !o.status.success() || String::from_utf8_lossy(&o.stdout).contains(&pid.to_string())
            })
            .unwrap_or(true)
    }
    #[cfg(not(windows))]
    {
        // No reliable process probe here. Never reclaim an uncertain owner.
        let _ = pid;
        true
    }
}

#[derive(clap::ValueEnum, Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProfileMode {
    NoCapture,
    Capture,
}

#[derive(clap::Args, Debug, Default)]
pub struct CaptureFlags {
    /// Connect a trusted local supervisor to a linked-field viewport via bounded JSON lines.
    #[arg(long, requires="json", conflicts_with_all=["smoke","headless","trace","checkpoint","save_checkpoint","offscreen","measure","record_interaction","config","hold_ms","actions","writable","approve_tools"])]
    pub replica_stdio: bool,
    /// Capture a native GPU screenshot (PNG) from the live wgpu viewport.
    #[arg(long)]
    pub screenshot: Option<PathBuf>,
    /// Take the native smoke screenshot after the resize to 800x480.
    #[arg(long, requires_all = ["smoke", "screenshot"], conflicts_with_all = ["headless", "measure"])]
    pub screenshot_after_resize: bool,
    /// Capture selected authored frames in a new directory without creating a window.
    #[arg(long, requires_all=["headless","capture_ticks","trace"], conflicts_with_all=["smoke","measure","screenshot","save_checkpoint","hold_ms"])]
    pub offscreen: Option<PathBuf>,
    /// Ascending absolute ticks, optionally sized individually: 0,1@800x480,4.
    #[arg(long, requires = "offscreen")]
    pub capture_ticks: Option<String>,
    /// Include the non-interactive semantic HUD at 1x scale.
    #[arg(long, requires = "offscreen")]
    pub capture_hud: bool,
    /// Refuse a different trace byte digest before replay.
    #[arg(long, requires = "offscreen")]
    pub trace_sha256: Option<String>,
    /// Record scene-only submitted viewport pixels and authored input in a new directory.
    #[arg(long, requires = "record_frames", conflicts_with_all = [
        "replay_interaction", "offscreen", "headless", "config", "smoke", "measure",
        "trace", "screenshot", "save_checkpoint", "hold_ms", "actions", "writable"
    ])]
    pub record_interaction: Option<PathBuf>,
    /// Stop after this many successful authored redraws (1..=2048).
    #[arg(long, requires = "record_interaction")]
    pub record_frames: Option<usize>,
    /// Save every Nth presented frame starting at zero and always the last (max 32 samples).
    #[arg(long, requires = "record_interaction")]
    pub sample_every: Option<usize>,
    /// Drive a native recording with one authored input snapshot per redraw instead of live input.
    #[arg(long, requires = "record_interaction")]
    pub input_script: Option<PathBuf>,
    /// Profile each scripted authored frame in the recording directory, with or without PNGs.
    #[arg(long, value_enum, requires_all = ["record_interaction", "input_script"])]
    pub profile_authored: Option<ProfileMode>,
    /// Request an exact borderless 1920x1080 surface for a scripted profile.
    #[arg(long, requires = "profile_authored")]
    pub profile_1080p: bool,
    /// Schedule scripted inputs against an absolute 120 Hz wall-clock timeline.
    #[arg(long, requires = "profile_authored")]
    pub pace_120hz: bool,
    /// Headlessly restore and compare a recorded interaction, including all sampled pixels.
    #[arg(long, requires = "headless", conflicts_with_all = [
        "offscreen", "config", "smoke", "measure", "trace", "screenshot", "checkpoint",
        "save_checkpoint", "hold_ms", "actions", "writable"
    ])]
    pub replay_interaction: Option<PathBuf>,
    /// Pin the exact original interaction.json bytes during verification.
    #[arg(long, requires = "replay_interaction")]
    pub interaction_sha256: Option<String>,
}

pub struct RunOptions {
    pub project_root: PathBuf,
    pub headless: bool,
    pub cancelled: fn() -> bool,
    pub instance: String,
    pub scope: String,
    pub brush: Option<PathBuf>,
    pub brush_sha256: Option<String>,
    pub trace: Option<PathBuf>,
    pub checkpoint: Option<PathBuf>,
    pub save_checkpoint: Option<PathBuf>,
    pub smoke: bool,
    pub measure: Option<MeasureMode>,
    pub capture: CaptureFlags,
    pub hold_ms: Option<u64>,
}

pub struct NativeRunConfig {
    cancelled: fn() -> bool,
    pub replica_stdio: bool,
    pub component_sha256: String,
    pub brush_gain: i32,
    pub brush_sha256: String,
    pub scope: String,
    pub trace: Option<Vec<GameCommand>>,
    pub restore: Option<SceneState>,
    pub smoke: bool,
    pub measure: Option<MeasureMode>,
    pub screenshot: Option<PathBuf>,
    pub screenshot_after_resize: bool,
    #[cfg(windows)]
    recorder: Option<interaction::Recorder>,
}

/// Legacy exact contract set. New projects implement the composable runtime ports instead.
pub fn supports(world: &str) -> bool {
    matches!(
        world,
        "loopkit:game/game-app@0.1.0" | AUTHORED | RESIDENT | FIELD | LINKED_FIELD | SPATIAL
    )
}

impl loop_core::host_plan::native::NativeKit for Prepared {
    fn selection(&self) -> loop_core::host_plan::native::Selection {
        use loop_core::host_plan::{VersionedId, native::Selection};
        let (id, version) = self.world.split_once('@').expect("validated world");
        Selection {
            kit: VersionedId {
                id: "loop:kit/replay".into(),
                version: env!("CARGO_PKG_VERSION").into(),
            },
            profile: VersionedId {
                id: id.into(),
                version: version.into(),
            },
            application: self.component_sha256.clone(),
            config: sha256_bytes(self.world.as_bytes()),
            options: json!({"world":self.world}),
        }
    }
}

pub struct Prepared {
    world: String,
    component: Component,
    component_sha256: String,
}
impl Prepared {
    pub fn sha256(&self) -> &str {
        &self.component_sha256
    }
    /// Verify the content pin and compile. No guest entry until verification or run.
    pub fn open(path: &Path, expected_sha256: &str, world: &str) -> Result<Self> {
        ensure!(
            supports(world),
            "E_GAME_BINDINGS: unsupported legacy contract {world}"
        );
        let component = GameComponentRuntime::compile(path, expected_sha256)?;
        Ok(Self {
            component,
            world: world.to_owned(),
            component_sha256: expected_sha256.to_ascii_lowercase(),
        })
    }
    /// Probe the declared exports and initial HUD in a disposable store.
    pub fn verify(&self) -> Result<u64> {
        let world = self.world.as_str();
        let mut rt = GameComponentRuntime::instantiate(&self.component)?;
        ensure!(
            rt.is_authored()
                == matches!(world, AUTHORED | RESIDENT | FIELD | LINKED_FIELD | SPATIAL)
                && rt.stream.is_some() == matches!(world, RESIDENT | SPATIAL)
                && rt.field.is_some() == matches!(world, FIELD | LINKED_FIELD)
                && rt.save.is_some() == (rt.field.is_some() || world == SPATIAL)
                && rt.camera.is_some() == (world == SPATIAL)
                && rt.replica.is_some() == (world == LINKED_FIELD),
            "E_GAME_BINDINGS: viewport export must match the declared game world"
        );
        let init_state = rt.init(2)?;
        rt.frame(init_state.tick)?;
        let _ = rt.render_hud_json(true)?;

        Ok(init_state.tick)
    }
    pub fn run(&self, options: RunOptions) -> Result<Value> {
        self.verify()?;
        let component = self.component.clone();
        #[cfg(not(windows))]
        ensure!(
            !options.capture.replica_stdio
                && options.capture.offscreen.is_none()
                && options.capture.record_interaction.is_none()
                && options.capture.replay_interaction.is_none(),
            "E_CAPTURE_UNAVAILABLE: offscreen replay requires Windows Vulkan hardware"
        );
        let dir = options.project_root.canonicalize()?;
        validate_scope(&options.scope)?;
        let brush_path = options
            .brush
            .unwrap_or_else(|| dir.join("assets/brush.json"));
        let (brush, brush_sha256) =
            read_pinned_brush(&brush_path, options.brush_sha256.as_deref())?;

        let restore = if let Some(cp_path) = &options.checkpoint {
            let cp: ScopedCheckpoint = serde_json::from_slice(
                &read_bounded(cp_path, 64 * 1024)
                    .with_context(|| format!("read checkpoint {}", cp_path.display()))?,
            )
            .with_context(|| format!("parse checkpoint {}", cp_path.display()))?;
            ensure!(
                cp.version == cp.scene.checkpoint_version(),
                "E_CHECKPOINT_VERSION: unsupported checkpoint version {}",
                cp.version
            );
            ensure!(
                cp.scope == options.scope,
                "E_CHECKPOINT_SCOPE: checkpoint scope `{}` does not match requested scope `{}`",
                cp.scope,
                options.scope
            );
            ensure!(
                cp.brush_sha256.eq_ignore_ascii_case(&brush_sha256),
                "E_CHECKPOINT_BRUSH_MISMATCH: checkpoint brush sha256 does not match"
            );
            ensure!(
                cp.component_sha256
                    .eq_ignore_ascii_case(&self.component_sha256),
                "E_CHECKPOINT_COMPONENT_MISMATCH: checkpoint component sha256 does not match"
            );
            ensure!(
                cp.state_sha256 == sha256_bytes(&serde_json::to_vec(&cp.scene)?),
                "E_CHECKPOINT_STATE: state digest mismatch"
            );
            Some(cp.scene)
        } else {
            None
        };
        if options.headless {
            let mut guard = InstanceGuard::acquire(&dir, "headless", &options.instance)?;
            guard.cancelled = options.cancelled;
            #[cfg(windows)]
            if let Some(root) = &options.capture.replay_interaction {
                return interaction::replay(
                    root,
                    &self.component_sha256,
                    &component,
                    &options.scope,
                    &brush_sha256,
                    options.capture.interaction_sha256.as_deref(),
                    guard,
                );
            }
            let trace_path = options
                .trace
                .unwrap_or_else(|| dir.join("assets/trace.json"));
            let (commands, trace_sha256) = trace_with_digest(&trace_path)?;
            if let Some(expected) = &options.capture.trace_sha256 {
                ensure!(
                    trace_sha256.eq_ignore_ascii_case(expected),
                    "E_CAPTURE_TRACE: trace SHA-256 mismatch"
                );
            }
            guard.check_replay()?;
            let mut runtime = GameComponentRuntime::instantiate(&component)?;
            guard.check_replay()?;
            let (restore_fuel, restored) = if let Some(state) = restore {
                let restored = runtime.restore(state)?;
                (
                    runtime.restore_budget() - runtime.store.get_fuel()?,
                    Some(restored),
                )
            } else {
                runtime.init(brush.gain)?;
                (0, None)
            };
            guard.check_replay()?;
            let mut scene = runtime.snapshot()?;
            if let Some(expected) = restored.filter(|s| s.logical.is_some()) {
                ensure!(
                    scene == expected,
                    "E_SAVE_ROUNDTRIP: initial snapshot differs from checkpoint"
                );
            }
            #[cfg(windows)]
            let mut capture = if let Some(destination) = options.capture.offscreen {
                ensure!(
                    runtime.is_authored(),
                    "E_CAPTURE_WORLD: capture requires authored-game"
                );
                Some(offscreen::Capture::new(
                    destination,
                    options
                        .capture
                        .capture_ticks
                        .as_deref()
                        .context("E_CAPTURE_TICKS: select ticks")?,
                    options.capture.capture_hud,
                )?)
            } else {
                None
            };
            #[cfg(windows)]
            let initial_state_sha256 = sha256_bytes(&serde_json::to_vec(&scene)?);
            let mut observe = |runtime: &mut GameComponentRuntime,
                               state: &SceneState,
                               _step: usize|
             -> Result<()> {
                let _frame = runtime.frame(state.tick)?;
                if _frame.is_some() {
                    ensure!(
                        runtime.snapshot()? == *state,
                        "E_CAPTURE_STATE: render changed simulation state"
                    );
                }
                #[cfg(windows)]
                if let Some(gpu) = &mut capture {
                    gpu.observe(
                        runtime,
                        state,
                        _frame.context("E_CAPTURE_WORLD: missing frame")?,
                        _step,
                    )?;
                }
                Ok(())
            };
            observe(&mut runtime, &scene, 0)?;
            let mut step = 0;
            let mut peak_step_fuel = 0;
            guard.replay_steps(&commands, |cmd| {
                scene = runtime.step(cmd)?;
                peak_step_fuel = peak_step_fuel.max(SCENE_REBUILD_FUEL - runtime.store.get_fuel()?);
                step += 1;
                observe(&mut runtime, &scene, step)
            })?;
            let hud: Value = serde_json::from_str(&runtime.render_hud_json(true)?)
                .context("E_HUD_JSON: invalid replay HUD")?;
            // The interactive HUD is a separate guest call even without a HUD overlay.
            // Never publish a checkpoint or capture for state the guest has since changed.
            if runtime.is_authored() {
                ensure!(
                    runtime.snapshot()? == scene,
                    "E_CAPTURE_STATE: final HUD changed simulation state"
                );
            }
            let state_sha256 = sha256_bytes(&serde_json::to_vec(&scene)?);

            if let Some(save_path) = &options.save_checkpoint {
                let cp = ScopedCheckpoint {
                    version: scene.checkpoint_version(),
                    scope: options.scope.clone(),
                    component_sha256: self.component_sha256.clone(),
                    brush_sha256: brush_sha256.clone(),
                    scene: scene.clone(),
                    state_sha256: state_sha256.clone(),
                };
                save_checkpoint_noclobber(save_path, &cp, || guard.check_replay())?;
            } else {
                guard.check_replay()?;
            }
            #[cfg(windows)]
            let capture_receipt = capture
                .map(|gpu| {
                    let identity = json!({
                        "componentSha256": self.component_sha256,
                        "brushSha256": brush_sha256,
                        "traceSha256": trace_sha256,
                        "scope": options.scope,
                        "initialStateSha256": initial_state_sha256,
                        "finalStateSha256": state_sha256,
                    });
                    gpu.publish(&mut guard, identity)
                })
                .transpose()?;
            #[cfg(not(windows))]
            let capture_receipt: Option<Value> = None;
            // A stop during the optional hold ends a completed replay. It cannot
            // roll back an already published checkpoint.

            let mut stopped_by = "replay-complete".to_string();
            if let Some(hold_ms) = options.hold_ms {
                let deadline = Instant::now() + Duration::from_millis(hold_ms);
                let stop_file = guard.stop_request_path();
                while Instant::now() < deadline {
                    if stop_file.is_file() {
                        stopped_by = "loop-stop".to_string();
                        break;
                    }
                    if (options.cancelled)() {
                        stopped_by = "ctrl-c".to_string();
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
            }
            guard.set_stopped_by(&stopped_by);
            let instance_id = guard.instance_id().to_string();
            let epoch = guard.epoch().to_string();
            let stop_receipt = guard.dispose().with_context(|| {
                if capture_receipt.is_some() {
                    "E_CAPTURE_COMMITTED: frames published, but instance cleanup failed"
                } else {
                    "headless instance cleanup failed"
                }
            })?;
            Ok(json!({
                "schemaVersion": 1,
                "mode": "headless",
                "capture": capture_receipt,
                "traceSha256":trace_sha256,
                "instance": instance_id,
                "epoch": epoch,
                "scope": options.scope,
                "componentSha256": self.component_sha256,
                "brushSha256": brush_sha256,
                "steps": commands.len(),
                "authoredScene": runtime.scene_receipt(),
                "scene": scene,
                "stateSha256": state_sha256,
                "restoreFuel": restore_fuel,
                "peakStepFuel": peak_step_fuel,
                "hud": hud,
                "stoppedBy": stopped_by,
                "stopReceipt": stop_receipt.display().to_string(),
            }))
        } else {
            #[cfg(windows)]
            {
                let recorder = interaction::Recorder::new(&options.capture)?;
                let trace = if let Some(tp) = options.trace {
                    Some(read_trace(&tp)?)
                } else if options.smoke {
                    Some(read_trace(&dir.join("assets/trace.json"))?)
                } else {
                    None
                };
                let mut guard = InstanceGuard::acquire(&dir, "native", &options.instance)?;
                let mut receipt = native::run_native_window(
                    component,
                    NativeRunConfig {
                        cancelled: options.cancelled,
                        replica_stdio: options.capture.replica_stdio,
                        component_sha256: self.component_sha256.clone(),
                        brush_gain: brush.gain,
                        brush_sha256,
                        scope: options.scope,
                        trace,
                        restore,
                        smoke: options.smoke,
                        measure: options.measure,
                        screenshot: options.capture.screenshot,
                        screenshot_after_resize: options.capture.screenshot_after_resize,
                        recorder,
                    },
                    &mut guard,
                )?;
                let stopped_by = receipt["stoppedBy"]
                    .as_str()
                    .unwrap_or("window-closed")
                    .to_string();
                guard.set_stopped_by(stopped_by);
                let stop_receipt = guard.dispose().with_context(|| {
                if receipt["interaction"].is_object() {
                    "E_INTERACTION_COMMITTED: recording published; failed to dispose native instance"
                } else {
                    "dispose native instance"
                }
            })?;
                if let Some(obj) = receipt.as_object_mut() {
                    obj.insert(
                        "stopReceipt".to_string(),
                        Value::String(stop_receipt.display().to_string()),
                    );
                }
                Ok(receipt)
            }
            #[cfg(not(windows))]
            {
                bail!(
                    "E_NATIVE_UNSUPPORTED: native wgpu viewport is currently qualified on Windows x64; use `--headless` for portable deterministic replay (no web window fallback)"
                );
            }
        }
    }
}
fn save_checkpoint_noclobber(
    path: &Path,
    checkpoint: &ScopedCheckpoint,
    before_commit: impl FnOnce() -> Result<()>,
) -> Result<()> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    fs::create_dir_all(parent)?;
    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    temp.write_all(&checkpoint.encode()?)?;
    temp.flush()?;
    before_commit()?;
    temp.persist_noclobber(path).map_err(|e| {
        anyhow::anyhow!(
            "E_CHECKPOINT_EXISTS: refusing to overwrite existing checkpoint {}: {}",
            path.display(),
            e.error
        )
    })?;
    Ok(())
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

fn unix_now_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis())
}

/// Pure-Rust RGBA8 PNG encoder using uncompressed zlib blocks (zero extra crate dependencies).
pub fn write_png_rgba(path: &Path, width: u32, height: u32, rgba: &[u8]) -> Result<()> {
    ensure!(
        rgba.len() == (width as usize) * (height as usize) * 4,
        "RGBA buffer size mismatch"
    );
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        fs::create_dir_all(parent)?;
    }
    let row_bytes = (width as usize) * 4;
    let mut raw = Vec::with_capacity((row_bytes + 1) * (height as usize));
    for y in 0..height as usize {
        raw.push(0u8); // filter type 0 (None)
        raw.extend_from_slice(&rgba[y * row_bytes..(y + 1) * row_bytes]);
    }
    let zlib = zlib_stored(&raw);
    let mut out = Vec::with_capacity(zlib.len() + 128);
    out.extend_from_slice(&[137, 80, 78, 71, 13, 10, 26, 10]); // PNG signature
    let mut ihdr = Vec::with_capacity(13);
    ihdr.extend_from_slice(&width.to_be_bytes());
    ihdr.extend_from_slice(&height.to_be_bytes());
    ihdr.extend_from_slice(&[8, 6, 0, 0, 0]); // 8-bit RGBA
    write_png_chunk(&mut out, *b"IHDR", &ihdr);
    write_png_chunk(&mut out, *b"IDAT", &zlib);
    write_png_chunk(&mut out, *b"IEND", &[]);
    fs::write(path, out).with_context(|| format!("write PNG {}", path.display()))?;
    Ok(())
}

fn write_png_chunk(out: &mut Vec<u8>, kind: [u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    out.extend_from_slice(&kind);
    out.extend_from_slice(data);
    let mut crc = 0xffff_ffffu32;
    for &b in kind.iter().chain(data.iter()) {
        crc ^= u32::from(b);
        for _ in 0..8 {
            crc = if crc & 1 != 0 {
                (crc >> 1) ^ 0xedb8_8320
            } else {
                crc >> 1
            };
        }
    }
    out.extend_from_slice(&(!crc).to_be_bytes());
}

fn zlib_stored(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len() + (data.len() / 65535 + 1) * 5 + 6);
    out.push(0x78);
    out.push(0x01);
    let mut offset = 0usize;
    while offset < data.len() {
        let len = (data.len() - offset).min(65535);
        let is_final = offset + len >= data.len();
        out.push(if is_final { 1 } else { 0 });
        let len16 = len as u16;
        out.extend_from_slice(&len16.to_le_bytes());
        out.extend_from_slice(&(!len16).to_le_bytes());
        out.extend_from_slice(&data[offset..offset + len]);
        offset += len;
    }
    if data.is_empty() {
        out.extend_from_slice(&[1, 0, 0, 0xff, 0xff]);
    }
    let mut s1 = 1u32;
    let mut s2 = 0u32;
    for &b in data {
        s1 = (s1 + u32::from(b)) % 65521;
        s2 = (s2 + s1) % 65521;
    }
    let adler = (s2 << 16) | s1;
    out.extend_from_slice(&adler.to_be_bytes());
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scope_validation_rejects_traversal_and_empty() {
        assert!(validate_scope("level-1").is_ok());
        assert!(validate_scope("slot_02").is_ok());
        assert!(validate_scope("").is_err());
        assert!(validate_scope("../escape").is_err());
        assert!(validate_scope("a b").is_err());
    }

    #[test]
    fn exclusive_game_reservation_survives_contention_and_releases_on_error() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let acquire = |id| InstanceGuard::acquire(dir.path(), "native", id);
        for invalid in [".", "..", "a.", "../escape"] {
            assert!(acquire(invalid).is_err());
        }
        let first = acquire("a")?;
        assert!(acquire("a").is_err());
        let second = acquire("b")?;
        drop(first);
        acquire("a")?.dispose()?;
        assert!(acquire("b").is_err());
        second.dispose()?;
        Ok(())
    }

    #[test]
    fn receipt_failure_does_not_block_future_acquisition() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let receipts = dir.path().join(".loop/receipts");
        let first = InstanceGuard::acquire(dir.path(), "native", "blocked")?;
        fs::write(&receipts, "not a directory")?;
        assert!(first.dispose().is_err());
        fs::remove_file(receipts)?;
        InstanceGuard::acquire(dir.path(), "native", "blocked")?.dispose()?;
        Ok(())
    }

    #[test]
    fn same_name_targets_keep_their_own_stop_receipts() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let native = InstanceGuard::acquire(dir.path(), "native", "shared")?;
        let headless = InstanceGuard::acquire(dir.path(), "headless", "shared")?;
        let first = native.dispose()?;
        let second = headless.dispose()?;
        assert_ne!(first, second);
        for (path, expected) in [(first, "native"), (second, "headless")] {
            let receipt: Value = serde_json::from_slice(&fs::read(path)?)?;
            assert_eq!(receipt["mode"], expected);
        }
        Ok(())
    }

    #[cfg(windows)]
    #[test]
    fn recover_after_process_exit_without_drop() -> Result<()> {
        const ROOT: &str = "LOOP_TEST_CRASH_GAME_ROOT";
        if let Some(root) = std::env::var_os(ROOT) {
            let _owner = InstanceGuard::acquire(Path::new(&root), "native", "crash")?;
            std::process::exit(42);
        }
        let dir = tempfile::tempdir()?;
        let status = Command::new(std::env::current_exe()?)
            .args([
                "--exact",
                "game_host::tests::recover_after_process_exit_without_drop",
            ])
            .env(ROOT, dir.path())
            .status()?;
        assert_eq!(status.code(), Some(42));
        let instance = dir.path().join(".loop/instances/native/crash");
        let epoch = fs::read_to_string(instance.join("active.lock"))?;
        let previous = instance.join(epoch).join("launch.json");
        let mut launch: Value = serde_json::from_slice(&fs::read(&previous)?)?;
        // Also model interruption immediately after lock publication.
        launch["state"] = json!("preparing");
        publish_record(&previous, &launch)?;
        InstanceGuard::acquire(dir.path(), "native", "crash")?.dispose()?;
        let old: Value = serde_json::from_slice(&fs::read(previous)?)?;
        assert_eq!(old["stoppedBy"], "stale-owner");
        Ok(())
    }

    #[test]
    fn brush_checksum_mismatch_fails_closed() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let p = dir.path().join("brush.json");
        fs::write(&p, r#"{"gain":2}"#)?;
        let (_, good) = read_pinned_brush(&p, None)?;
        assert!(read_pinned_brush(&p, Some(&good)).is_ok());
        let err = read_pinned_brush(&p, Some(&"0".repeat(64))).unwrap_err();
        assert!(err.to_string().contains("E_CHECKSUM_MISMATCH"));
        Ok(())
    }

    #[test]
    fn stop_between_steps_prevents_the_next_refuel() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut guard = InstanceGuard::acquire(dir.path(), "headless", "test")?;
        let stop = guard.stop_request_path();
        let mut completed = 0;
        let err = guard
            .replay_steps(&[GameCommand::Advance(1); 3], |_| {
                completed += 1;
                fs::write(&stop, b"stop")?;
                Ok(())
            })
            .unwrap_err();
        assert_eq!(completed, 1);
        assert!(err.to_string().contains("E_REPLAY_INTERRUPTED"));
        assert_eq!(guard.stopped_by, "loop-stop");
        Ok(())
    }

    #[test]
    fn checkpoint_refuses_overwrite() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let p = dir.path().join("cp.json");
        let cp = ScopedCheckpoint {
            version: 1,
            scope: "run-1".into(),
            component_sha256: "a".repeat(64),
            brush_sha256: "b".repeat(64),
            scene: SceneState::default(),
            state_sha256: "c".repeat(64),
        };
        let mut guard = InstanceGuard::acquire(dir.path(), "headless", "test")?;
        let err = save_checkpoint_noclobber(&p, &cp, || {
            fs::write(guard.stop_request_path(), b"stop")?;
            guard.check_replay()
        })
        .unwrap_err();
        assert!(err.to_string().contains("E_REPLAY_INTERRUPTED"));
        assert!(!p.exists());
        assert_eq!(fs::read_dir(dir.path())?.count(), 1); // .loop, not a staged file
        save_checkpoint_noclobber(&p, &cp, || Ok(()))?;
        let err = save_checkpoint_noclobber(&p, &cp, || Ok(())).unwrap_err();
        assert!(err.to_string().contains("E_CHECKPOINT_EXISTS"));
        Ok(())
    }

    #[test]
    fn png_encoder_writes_valid_header_and_chunks() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let p = dir.path().join("shot.png");
        let rgba = vec![
            255, 64, 32, 255, 0, 128, 255, 255, 10, 20, 30, 255, 40, 50, 60, 255,
        ];
        write_png_rgba(&p, 2, 2, &rgba)?;
        let bytes = fs::read(&p)?;
        assert_eq!(&bytes[0..8], &[137, 80, 78, 71, 13, 10, 26, 10]);
        assert_eq!(&bytes[12..16], b"IHDR");
        assert!(bytes.ends_with(&[0, 0, 0, 0, b'I', b'E', b'N', b'D', 0xae, 0x42, 0x60, 0x82]));
        Ok(())
    }
}
