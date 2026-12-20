//! Supported Rust game host: fixed-step Wasm Component, two independently disposable modes
//! (native wgpu viewport + semantic Loop UI, and headless replay from scoped checkpoints),
//! Loop-owned pinned tool inspection/consent, build DAG receipts, and instance stop/restart.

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
use std::{
    collections::BTreeMap,
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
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

const RUST_TOOLCHAIN: &str = "1.98.0";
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

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PinnedToolInfo {
    pub id: String,
    pub toolchain: String,
    pub available: bool,
    pub path: Option<String>,
    pub version: Option<String>,
    pub sha256: Option<String>,
    pub approved: bool,
    pub approved_sha256: Option<String>,
    pub checksum_match: Option<bool>,
    pub diagnostic: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ToolApprovalsFile {
    schema_version: u32,
    toolchain: String,
    approved_at_unix: u64,
    approved_by: String,
    tools: BTreeMap<String, ApprovedToolEntry>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApprovedToolEntry {
    path: String,
    version: String,
    sha256: String,
}

fn approvals_path(project_root: &Path) -> PathBuf {
    project_root.join(".loop").join("tool-approvals.json")
}

fn find_executable_on_path(name: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    let exe_name = format!("{name}{}", std::env::consts::EXE_SUFFIX);
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(&exe_name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn probe_tool(
    tool: &str,
) -> (
    Option<PathBuf>,
    Option<String>,
    Option<String>,
    Option<String>,
) {
    // Hash the selected compiler and Cargo, not two copies of a rustup shim.
    // A standalone installation still has to report the exact pinned release.
    let path = find_executable_on_path("rustup")
        .and_then(|rustup| {
            Command::new(rustup)
                .args(["which", "--toolchain", RUST_TOOLCHAIN, tool])
                .env("RUSTUP_AUTO_INSTALL", "0")
                .stdin(Stdio::null())
                .output()
                .ok()
        })
        .filter(|output| output.status.success())
        .and_then(|output| String::from_utf8(output.stdout).ok())
        .map(|s| PathBuf::from(s.trim()))
        .filter(|p| p.is_absolute() && p.is_file())
        .or_else(|| find_executable_on_path(tool).and_then(|p| p.canonicalize().ok()));
    let Some(exe) = path else {
        return (
            None,
            None,
            None,
            Some(format!(
                "tool `{tool}` not found on PATH; install Rust {RUST_TOOLCHAIN} with target wasm32-wasip2"
            )),
        );
    };
    let hash = sha256_file(&exe).ok();
    let out = Command::new(&exe)
        .arg("--version")
        .env("RUSTUP_TOOLCHAIN", RUST_TOOLCHAIN)
        .env("RUSTUP_AUTO_INSTALL", "0")
        .stdin(Stdio::null())
        .output();
    match out {
        Ok(o) if o.status.success() => (
            Some(exe),
            Some(String::from_utf8_lossy(&o.stdout).trim().to_string()),
            hash,
            None,
        ),
        Ok(o) => (
            Some(exe),
            None,
            hash,
            Some(String::from_utf8_lossy(&o.stderr).trim().to_string()),
        ),
        Err(e) => (Some(exe), None, hash, Some(e.to_string())),
    }
}

fn probe_wasm32_wasip2_target(rustc_exe: &Path) -> (bool, Option<String>) {
    let out = Command::new(rustc_exe)
        .args(["--print", "sysroot"])
        .env("RUSTUP_TOOLCHAIN", RUST_TOOLCHAIN)
        .env("RUSTUP_AUTO_INSTALL", "0")
        .stdin(Stdio::null())
        .output();
    match out {
        Ok(o) if o.status.success() => {
            let sysroot = PathBuf::from(String::from_utf8_lossy(&o.stdout).trim());
            let target_dir = sysroot.join("lib/rustlib/wasm32-wasip2/lib");
            if target_dir.is_dir() {
                (true, None)
            } else {
                (
                    false,
                    Some(format!(
                        "missing wasm32-wasip2 target for Rust {RUST_TOOLCHAIN}; run `rustup target add wasm32-wasip2 --toolchain {RUST_TOOLCHAIN}`"
                    )),
                )
            }
        }
        Ok(o) => (
            false,
            Some(String::from_utf8_lossy(&o.stderr).trim().to_string()),
        ),
        Err(e) => (false, Some(e.to_string())),
    }
}

pub fn inspect_game_tools(project_root: &Path) -> Result<Vec<PinnedToolInfo>> {
    let approvals: Option<ToolApprovalsFile> = approvals_path(project_root)
        .is_file()
        .then(|| {
            fs::read(approvals_path(project_root))
                .ok()
                .and_then(|b| serde_json::from_slice(&b).ok())
        })
        .flatten();

    let mut infos = Vec::new();
    let mut rustc_path = None;
    for tool in ["cargo", "rustc"] {
        let (path, version, sha256, diag) = probe_tool(tool);
        if tool == "rustc" {
            rustc_path = path.clone();
        }
        let pinned = version
            .as_deref()
            .is_some_and(|v| v.split_whitespace().take(2).eq([tool, RUST_TOOLCHAIN]));
        let diag = diag.or_else(|| {
            (!pinned || sha256.is_none())
                .then(|| format!("expected hashable {tool} {RUST_TOOLCHAIN}"))
        });
        let approved_entry = approvals
            .as_ref()
            .filter(|a| a.schema_version == 1 && a.toolchain == RUST_TOOLCHAIN)
            .and_then(|a| a.tools.get(tool));
        let approved_sha256 = approved_entry.map(|e| e.sha256.clone());
        let checksum_match = match (&sha256, &approved_sha256) {
            (Some(actual), Some(expected)) => Some(actual.eq_ignore_ascii_case(expected)),
            _ => None,
        };
        infos.push(PinnedToolInfo {
            id: tool.to_string(),
            toolchain: RUST_TOOLCHAIN.to_string(),
            available: pinned && sha256.is_some(),
            path: path.map(|p| p.display().to_string()),
            version,
            sha256,
            approved: approved_entry.is_some(),
            approved_sha256,
            checksum_match,
            diagnostic: diag,
        });
    }
    let (target_ok, target_diag) = match rustc_path {
        Some(ref exe) => probe_wasm32_wasip2_target(exe),
        None => (
            false,
            Some("rustc missing; cannot verify wasm32-wasip2 target".to_string()),
        ),
    };
    infos.push(PinnedToolInfo {
        id: "target:wasm32-wasip2".to_string(),
        toolchain: RUST_TOOLCHAIN.to_string(),
        available: target_ok,
        path: None,
        version: Some("wasm32-wasip2".to_string()),
        sha256: None,
        approved: approvals.is_some(),
        approved_sha256: None,
        checksum_match: None,
        diagnostic: target_diag,
    });
    Ok(infos)
}

pub fn approve_game_tools(project_root: &Path, approved_by: &str) -> Result<Value> {
    let dir = project_root.canonicalize()?;
    let infos = inspect_game_tools(&dir)?;
    let mut tools = BTreeMap::new();
    for info in &infos {
        if !info.available {
            bail!(
                "E_TOOL_MISSING: required pinned tool `{}` unavailable ({})",
                info.id,
                info.diagnostic.as_deref().unwrap_or("missing")
            );
        }
        if info.id == "cargo" || info.id == "rustc" {
            tools.insert(
                info.id.clone(),
                ApprovedToolEntry {
                    path: info.path.clone().unwrap_or_default(),
                    version: info.version.clone().unwrap_or_default(),
                    sha256: info.sha256.clone().unwrap_or_default(),
                },
            );
        }
    }
    let file = ToolApprovalsFile {
        schema_version: 1,
        toolchain: RUST_TOOLCHAIN.to_string(),
        approved_at_unix: unix_now(),
        approved_by: approved_by.to_string(),
        tools,
    };
    let path = approvals_path(&dir);
    fs::create_dir_all(path.parent().unwrap())?;
    fs::write(&path, serde_json::to_vec_pretty(&file)?)?;
    Ok(json!({
        "schemaVersion": 1,
        "operation": "game-approve-tools",
        "projectRoot": dir.display().to_string(),
        "approvalsFile": path.display().to_string(),
        "toolchain": RUST_TOOLCHAIN,
        "approvedBy": approved_by,
        "tools": inspect_game_tools(&dir)?,
    }))
}

fn verify_approved_tools(project_root: &Path, auto_approve: bool) -> Result<Vec<PinnedToolInfo>> {
    if auto_approve && !approvals_path(project_root).is_file() {
        let _ = approve_game_tools(project_root, "explicit-flag")?;
    }
    let infos = inspect_game_tools(project_root)?;
    for info in &infos {
        if !info.available {
            bail!(
                "E_TOOL_MISSING: pinned tool `{}` unavailable ({})",
                info.id,
                info.diagnostic.as_deref().unwrap_or("missing")
            );
        }
        if info.id == "cargo" || info.id == "rustc" {
            if !info.approved {
                bail!(
                    "E_TOOL_UNAPPROVED: pinned tool `{}` ({}) requires explicit consent; inspect with `loop inspect \"{}\" --json` and approve with `--approve-tools` or `loop build \"{}\" --approve-tools`",
                    info.id,
                    info.sha256.as_deref().unwrap_or("unknown"),
                    project_root.display(),
                    project_root.display(),
                );
            }
            if info.checksum_match != Some(true) {
                bail!(
                    "E_TOOL_CHECKSUM_MISMATCH: pinned tool `{}` sha256 changed (approved {}, actual {}); re-verify and re-approve before building",
                    info.id,
                    info.approved_sha256.as_deref().unwrap_or("none"),
                    info.sha256.as_deref().unwrap_or("none"),
                );
            }
        }
    }
    Ok(infos)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DagStepReceipt {
    pub id: String,
    pub status: String,
    pub duration_ms: u128,
    pub detail: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildReceipt {
    pub schema_version: u32,
    pub project_name: String,
    pub profile: String,
    pub offline: bool,
    pub component_path: String,
    pub component_sha256: String,
    pub inputs: BTreeMap<String, String>,
    pub tools: BTreeMap<String, String>,
    pub dag_steps: Vec<DagStepReceipt>,
    pub built_at_unix: u64,
}

pub fn build_receipt_path(project_root: &Path) -> PathBuf {
    project_root
        .join(".loop")
        .join("receipts")
        .join("build.json")
}

pub fn build_game_project(
    project_root: &Path,
    release: bool,
    offline: bool,
    approve_tools: bool,
) -> Result<BuildReceipt> {
    prepare_game(project_root, release, offline, approve_tools).map(|(receipt, _)| receipt)
}

// Finish compilation before advertising a stoppable epoch. Hand off the
// verified code in memory, never a mutable store or a path to re-open.
fn prepare_game(
    project_root: &Path,
    release: bool,
    offline: bool,
    approve_tools: bool,
) -> Result<(BuildReceipt, Component)> {
    let dir = project_root.canonicalize()?;
    let manifest = crate::dev::Manifest::read(&dir)?;
    ensure!(
        manifest.item_type == "game",
        "project {} is not a Rust game project",
        dir.display()
    );
    let mut dag_steps = Vec::new();

    // DAG Step 1: verify pinned tools & operator consent
    let t0 = Instant::now();
    let tool_infos = verify_approved_tools(&dir, approve_tools)?;
    let mut tool_hashes = BTreeMap::new();
    for info in &tool_infos {
        if let Some(hash) = &info.sha256 {
            tool_hashes.insert(info.id.clone(), hash.clone());
        }
    }
    dag_steps.push(DagStepReceipt {
        id: "verify-tools".into(),
        status: "ok".into(),
        duration_ms: t0.elapsed().as_millis(),
        detail: format!("verified pinned Rust {RUST_TOOLCHAIN} + wasm32-wasip2"),
    });

    // DAG Step 2: hash declared inputs
    let t1 = Instant::now();
    let source = dir.join(&manifest.source);
    let mut inputs = BTreeMap::new();
    for rel in [
        "loop.toml",
        "component/Cargo.toml",
        "component/Cargo.lock",
        "component/wit/game.wit",
        "component/src/lib.rs",
        "assets/brush.json",
    ] {
        let p = dir.join(rel);
        if p.is_file() {
            inputs.insert(rel.to_string(), sha256_file(&p)?);
        }
    }
    dag_steps.push(DagStepReceipt {
        id: "hash-inputs".into(),
        status: "ok".into(),
        duration_ms: t1.elapsed().as_millis(),
        detail: format!("hashed {} project inputs", inputs.len()),
    });

    let profile = if release { "release" } else { "debug" };
    let expected_wasm = source.join(format!(
        "target/wasm32-wasip2/{profile}/{}.wasm",
        manifest.name.replace('-', "_")
    ));

    // Check deterministic build DAG cache hit
    let receipt_file = build_receipt_path(&dir);
    let mut cache_hit = false;
    // Authored games may depend on additional modules and path crates. Let Cargo
    // check their dependency graph instead of trusting the starter's fixed input list.
    if !matches!(
        manifest.bindings.as_str(),
        AUTHORED | RESIDENT | FIELD | LINKED_FIELD | SPATIAL
    ) && receipt_file.is_file()
        && expected_wasm.is_file()
        && let Ok(prev) = serde_json::from_slice::<BuildReceipt>(&fs::read(&receipt_file)?)
        && prev.profile == profile
        && prev.inputs == inputs
        && prev.tools == tool_hashes
        && sha256_file(&expected_wasm).ok().as_deref() == Some(prev.component_sha256.as_str())
    {
        cache_hit = true;
    }

    // DAG Step 3: compile fixed-step Rust Wasm Component
    let t2 = Instant::now();
    if cache_hit {
        dag_steps.push(DagStepReceipt {
            id: "compile-component".into(),
            status: "cached".into(),
            duration_ms: t2.elapsed().as_millis(),
            detail: "reused SHA-256 verified component.wasm from matching inputs".into(),
        });
    } else {
        if offline {
            let lock = source.join("Cargo.lock");
            ensure!(
                lock.is_file(),
                "E_OFFLINE_LOCK_MISSING: offline build requires {}; prepare it on a connected machine with `cargo +{RUST_TOOLCHAIN} generate-lockfile --manifest-path \"{}\"`",
                lock.display(),
                source.join("Cargo.toml").display()
            );
        }
        let mut args = vec!["build", "--target", "wasm32-wasip2"];
        if offline {
            args.push("--frozen");
        }
        if release {
            args.push("--release");
        }
        eprintln!("[loop-dag / compile-component] cargo {}", args.join(" "));
        let tool_path = |id: &str| {
            tool_infos
                .iter()
                .find(|info| info.id == id)
                .and_then(|info| info.path.as_deref())
                .context("E_TOOL_MISSING: missing verified path")
        };
        let mut cmd = Command::new(tool_path("cargo")?);
        cmd.args(&args)
            .env("RUSTC", tool_path("rustc")?)
            .env_remove("RUSTC_WRAPPER")
            .env_remove("RUSTC_WORKSPACE_WRAPPER")
            .current_dir(&source)
            .stdin(Stdio::null())
            .env("RUSTUP_TOOLCHAIN", RUST_TOOLCHAIN)
            .env("CARGO_TARGET_DIR", source.join("target"));
        if offline {
            cmd.env("RUSTUP_AUTO_INSTALL", "0");
        }
        let status = cmd
            .status()
            .context("spawn pinned cargo for game component build")?;
        if !status.success() {
            if offline {
                bail!(
                    "E_OFFLINE_BUILD_FAILED: frozen Cargo build failed ({status}). Prepare dependencies on a connected machine: `rustup toolchain install {RUST_TOOLCHAIN} --target wasm32-wasip2` and `cargo +{RUST_TOOLCHAIN} fetch --locked --target wasm32-wasip2 --manifest-path \"{}\"` (or Cargo vendor).",
                    source.join("Cargo.toml").display()
                );
            }
            bail!("E_BUILD_FAILED: cargo component build failed with {status}");
        }
        ensure!(
            expected_wasm.is_file(),
            "E_BUILD_MISSING_ARTIFACT: expected {}",
            expected_wasm.display()
        );
        dag_steps.push(DagStepReceipt {
            id: "compile-component".into(),
            status: "built".into(),
            duration_ms: t2.elapsed().as_millis(),
            detail: format!("compiled {}", expected_wasm.display()),
        });
    }

    // DAG Step 4: verify compiled Component in Wasmtime
    let t3 = Instant::now();
    let component_sha256 = sha256_bytes(&read_bounded(&expected_wasm, MAX_COMPONENT_BYTES)?);
    let component = GameComponentRuntime::compile(&expected_wasm, &component_sha256)?;
    let mut rt = GameComponentRuntime::instantiate(&component)?;
    ensure!(
        rt.is_authored()
            == matches!(
                manifest.bindings.as_str(),
                AUTHORED | RESIDENT | FIELD | LINKED_FIELD | SPATIAL
            )
            && rt.stream.is_some() == matches!(manifest.bindings.as_str(), RESIDENT | SPATIAL)
            && rt.field.is_some() == matches!(manifest.bindings.as_str(), FIELD | LINKED_FIELD)
            && rt.save.is_some() == (rt.field.is_some() || manifest.bindings == SPATIAL)
            && rt.camera.is_some() == (manifest.bindings == SPATIAL)
            && rt.replica.is_some() == (manifest.bindings == LINKED_FIELD),
        "E_GAME_BINDINGS: viewport export must match the declared game world"
    );
    let init_state = rt.init(2)?;
    rt.frame(init_state.tick)?;
    let _ = rt.render_hud_json(true)?;
    dag_steps.push(DagStepReceipt {
        id: "verify-component".into(),
        status: "ok".into(),
        duration_ms: t3.elapsed().as_millis(),
        detail: format!(
            "verified {} (tick={}, sha256={})",
            manifest.bindings,
            init_state.tick,
            &component_sha256[..12]
        ),
    });

    let receipt = BuildReceipt {
        schema_version: 1,
        project_name: manifest.name,
        profile: profile.to_string(),
        offline,
        component_path: expected_wasm.display().to_string(),
        component_sha256,
        inputs,
        tools: tool_hashes,
        dag_steps,
        built_at_unix: unix_now(),
    };
    fs::create_dir_all(receipt_file.parent().unwrap())?;
    fs::write(&receipt_file, serde_json::to_vec_pretty(&receipt)?)?;
    Ok((receipt, component))
}

pub fn inspect_game_project(project_root: &Path, manifest: &crate::dev::Manifest) -> Result<Value> {
    let dir = project_root.canonicalize()?;
    let lock_path = dir.join("component/Cargo.lock");
    let lock_sha256 = lock_path
        .is_file()
        .then(|| sha256_file(&lock_path))
        .transpose()?;
    let brush_path = dir.join("assets/brush.json");
    let brush_sha256 = brush_path
        .is_file()
        .then(|| sha256_file(&brush_path))
        .transpose()?;
    let tools = inspect_game_tools(&dir)?;
    let receipt: Option<BuildReceipt> = build_receipt_path(&dir)
        .is_file()
        .then(|| {
            fs::read(build_receipt_path(&dir))
                .ok()
                .and_then(|b| serde_json::from_slice(&b).ok())
        })
        .flatten();
    let mut instances = Vec::new();
    let inst_root = dir.join(".loop/instances");
    if inst_root.is_dir() {
        for mode_entry in fs::read_dir(&inst_root)? {
            let mode_entry = mode_entry?;
            if !mode_entry.file_type()?.is_dir() {
                continue;
            }
            for inst_entry in fs::read_dir(mode_entry.path())? {
                let inst_entry = inst_entry?;
                if !inst_entry.file_type()?.is_dir() {
                    continue;
                }
                for epoch_entry in fs::read_dir(inst_entry.path())? {
                    let epoch_entry = epoch_entry?;
                    let launch = epoch_entry.path().join("launch.json");
                    if launch.is_file()
                        && let Ok(v) = serde_json::from_slice::<Value>(&fs::read(&launch)?)
                    {
                        instances.push(v);
                    }
                }
            }
        }
    }
    Ok(json!({
        "projectType": "game",
        "name": manifest.name,
        "bindings": manifest.bindings,
        "host": manifest.host,
        "hostVersion": manifest.host_version,
        "embeddedHostVersion": env!("CARGO_PKG_VERSION"),
        "modes": ["native", "headless"],
        "componentLockSha256": lock_sha256,
        "brushSha256": brush_sha256,
        "tools": tools,
        "latestBuildReceipt": receipt,
        "instances": instances,
    }))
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
        } else if crate::dev::cancellation_requested() {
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

pub struct GameRunOptions {
    pub project_root: PathBuf,
    pub headless: bool,
    pub offline: bool,
    pub approve_tools: bool,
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

pub fn run_game_project(options: GameRunOptions) -> Result<Value> {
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
    let (build, component) = prepare_game(&dir, false, options.offline, options.approve_tools)?;
    let brush_path = options
        .brush
        .unwrap_or_else(|| dir.join("assets/brush.json"));
    let (brush, brush_sha256) = read_pinned_brush(&brush_path, options.brush_sha256.as_deref())?;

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
                .eq_ignore_ascii_case(&build.component_sha256),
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
        #[cfg(windows)]
        if let Some(root) = &options.capture.replay_interaction {
            return interaction::replay(
                root,
                &build,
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
        let mut observe =
            |runtime: &mut GameComponentRuntime, state: &SceneState, _step: usize| -> Result<()> {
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
                component_sha256: build.component_sha256.clone(),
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
                    "componentSha256": build.component_sha256,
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
                if crate::dev::cancellation_requested() {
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
            "componentSha256": build.component_sha256,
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
                    replica_stdio: options.capture.replica_stdio,
                    component_sha256: build.component_sha256,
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
