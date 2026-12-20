//! Bounded, scene-only native interactions. Record the exact snapshots passed
//! across WIT, not OS events, window titles, screen coordinates or text.
use super::{
    BuildReceipt, CaptureFlags, GameCommand, GameComponentRuntime, InstanceGuard, NativeRunConfig,
    SceneState, ScopedCheckpoint, offscreen, read_bounded, sha256_bytes, sha256_file,
};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

pub(super) mod profile;

const MAX_FRAMES: usize = 2048;
const MAX_SAMPLES: usize = 32;
const MAX_MANIFEST: u64 = 4 * 1024 * 1024;
const DEADLINE: Duration = Duration::from_secs(90);

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Snapshot {
    pub held: u32,
    pub pressed: u32,
    pub dx: f32,
    pub dy: f32,
    pub elapsed_ms: u32,
}
impl Snapshot {
    pub(super) fn validate(&self) -> Result<()> {
        ensure!(
            (self.held | self.pressed) < 4096
                && self.dx.abs() <= 4096.0
                && self.dy.abs() <= 4096.0
                && self.elapsed_ms <= 100,
            "E_INTERACTION_INPUT: invalid authored snapshot"
        );
        Ok(())
    }
    pub(super) fn advance(&self, runtime: &mut GameComponentRuntime) -> Result<SceneState> {
        self.advance_observed(runtime, || {})
    }
    pub(super) fn advance_observed(
        &self,
        runtime: &mut GameComponentRuntime,
        sent: impl FnOnce(),
    ) -> Result<SceneState> {
        self.validate()?;
        runtime.set_input(self.held, self.pressed, self.dx, self.dy, self.elapsed_ms)?;
        sent();
        runtime.step(GameCommand::Advance(0))
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Timing {
    pub acquire_us: u64,
    pub encode_submit_us: u64,
    pub copy_png_us: u64,
    pub present_call_us: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Row {
    frame_id: usize,
    input_at_us: u64,
    input: Snapshot,
    simulation_ms: u64,
    tick: u64,
    state_sha256: String,
    authored_scene: Value,
    input_to_present_us: u64,
    timing: Timing,
    png_sha256: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Timeline {
    schema_version: u32,
    source: String,
    adapter: String,
    viewport: [u32; 2],
    sample_every: usize,
    initial: ScopedCheckpoint,
    frames: Vec<Row>,
    final_state_sha256: String,
}

// Always include the last frame. Replay derives filenames from the index;
// paths supplied by a manifest never reach the filesystem.
fn sampled(i: usize, count: usize, every: usize) -> bool {
    i.is_multiple_of(every) || i + 1 == count
}
fn limits(count: usize, every: usize) -> Result<()> {
    ensure!(
        (1..=MAX_FRAMES).contains(&count) && (1..=MAX_FRAMES).contains(&every),
        "E_INTERACTION_LIMIT: 1..={MAX_FRAMES} frames and stride"
    );
    ensure!(
        (0..count).filter(|&i| sampled(i, count, every)).count() <= MAX_SAMPLES,
        "E_INTERACTION_LIMIT: increase --sample-every to capture at most {MAX_SAMPLES} frames including the last"
    );
    Ok(())
}
fn filename(i: usize) -> String {
    format!("frame-{i:04}.png")
}
fn digest(state: &SceneState) -> Result<String> {
    Ok(sha256_bytes(&serde_json::to_vec(state)?))
}
fn checkpoint(config: &NativeRunConfig, scene: SceneState) -> Result<ScopedCheckpoint> {
    Ok(ScopedCheckpoint {
        version: scene.checkpoint_version(),
        scope: config.scope.clone(),
        component_sha256: config.component_sha256.clone(),
        brush_sha256: config.brush_sha256.clone(),
        state_sha256: digest(&scene)?,
        scene,
    })
}

pub(super) struct Recorder {
    destination: PathBuf,
    staging: tempfile::TempDir,
    pub(super) count: usize,
    pub(super) capture: bool,
    pub(super) profile: Option<profile::Series>,
    pub(super) viewport: [u32; 2],
    pub(super) paced: bool,
    every: usize,
    script: Option<Vec<Snapshot>>,
    initial: Option<SceneState>,
    frames: Vec<Row>,
    pub(super) start: Instant,
}
impl Recorder {
    pub(super) fn new(flags: &CaptureFlags) -> Result<Option<Self>> {
        let Some(destination) = &flags.record_interaction else {
            return Ok(None);
        };
        let count = flags
            .record_frames
            .context("E_INTERACTION_LIMIT: specify --record-frames")?;
        let capture = flags.profile_authored != Some(super::ProfileMode::NoCapture);
        ensure!(
            capture || flags.sample_every.is_none(),
            "E_PROFILE_MODE: --sample-every requires capture"
        );
        let every = if capture {
            flags.sample_every.unwrap_or(1)
        } else {
            MAX_FRAMES
        };
        limits(count, every)?;
        if flags.profile_1080p && capture {
            ensure!(
                (0..count).filter(|&i| sampled(i, count, every)).count() <= 16,
                "E_INTERACTION_LIMIT: increase --sample-every for at most 16 full HD captures"
            );
        }
        let script = if let Some(path) = &flags.input_script {
            let data = loop_core::json::decode_strict_json(&read_bounded(path, 512 * 1024)?)?;
            ensure!(
                data.as_array()
                    .is_some_and(|rows| rows.len() == count && rows.iter().all(Value::is_object)),
                "E_INTERACTION_INPUT: expected one snapshot object per frame"
            );
            let inputs: Vec<Snapshot> =
                serde_json::from_value(data).context("E_INTERACTION_INPUT: invalid script")?;
            for input in &inputs {
                input.validate()?;
            }
            Some(inputs)
        } else {
            None
        };
        let (destination, staging) = offscreen::stage(destination)?;
        Ok(Some(Self {
            destination,
            staging,
            count,
            capture,
            profile: flags.profile_authored.map(|_| profile::Series {
                paced: flags.pace_120hz,
                ..Default::default()
            }),
            viewport: if flags.profile_1080p {
                [1920, 1080]
            } else {
                [960, 540]
            },
            paced: flags.pace_120hz,
            every,
            script,
            initial: None,
            frames: Vec::new(),
            start: Instant::now(),
        }))
    }
    pub(super) fn scripted(&self) -> bool {
        self.script.is_some()
    }
    pub(super) fn waiting_for_capture(&self) -> bool {
        !self.scripted() && self.frames.is_empty()
    }
    pub(super) fn begin(&mut self, state: &SceneState) {
        self.start = Instant::now();
        self.initial = Some(state.clone());
    }
    pub(super) fn scheduled_input(&self) -> Option<Instant> {
        // Opening a window can defer its first redraw. Start the fixed input
        // cadence there, rather than bursting through a backlog of inputs that
        // predate the first redraw. Never reset the baseline on a slow frame.
        self.paced.then(|| {
            self.start
                + Duration::from_nanos(
                    self.profile
                        .as_ref()
                        .and_then(|p| p.work.first())
                        .map_or(0, |w| w.input_at_ns),
                )
                + Duration::from_nanos((self.frames.len() as u64 * 1_000_000_000).div_ceil(120))
        })
    }
    pub(super) fn check(&self) -> Result<()> {
        ensure!(
            self.start.elapsed() <= DEADLINE,
            "E_INTERACTION_TIMEOUT: recording exceeded 90s"
        );
        Ok(())
    }
    pub(super) fn next(
        &self,
        live: impl FnOnce() -> Snapshot,
    ) -> Result<(Snapshot, Option<PathBuf>)> {
        self.check()?;
        let i = self.frames.len();
        ensure!(i < self.count, "E_INTERACTION_LIMIT: unexpected redraw");
        let input = self.script.as_ref().map_or_else(live, |inputs| inputs[i]);
        let path = (self.capture && sampled(i, self.count, self.every))
            .then(|| self.staging.path().join(filename(i)));
        Ok((input, path))
    }
    pub(super) fn presented(
        &mut self,
        start: Instant,
        input: Snapshot,
        state: &SceneState,
        runtime: &mut GameComponentRuntime,
        (timing, presented): (Timing, Instant),
    ) -> Result<bool> {
        let latency = presented.duration_since(start).as_micros() as u64;
        let i = self.frames.len();
        let previous_tick = self
            .frames
            .last()
            .map(|f| f.tick)
            .or_else(|| self.initial.as_ref().map(|s| s.tick))
            .context("E_INTERACTION_START: no initial state")?;
        ensure!(
            state.tick > previous_tick && &runtime.snapshot()? == state,
            "E_INTERACTION_STATE: expected advancing tick and pure render at frame {i}"
        );
        let png_sha256 = if self.capture && sampled(i, self.count, self.every) {
            Some(sha256_file(&self.staging.path().join(filename(i)))?)
        } else {
            None
        };
        self.frames.push(Row {
            frame_id: i,
            input_at_us: start.duration_since(self.start).as_micros() as u64,
            input,
            simulation_ms: self.frames.last().map_or(0, |f| f.simulation_ms)
                + u64::from(input.elapsed_ms),
            tick: state.tick,
            state_sha256: digest(state)?,
            authored_scene: runtime.scene_receipt(),
            input_to_present_us: latency,
            timing,
            png_sha256,
        });
        Ok(self.frames.len() == self.count)
    }
    pub(super) fn publish(
        self,
        config: &NativeRunConfig,
        adapter: &str,
        scene: &SceneState,
        guard: &mut InstanceGuard,
    ) -> Result<Value> {
        self.check()?;
        ensure!(
            self.frames.len() == self.count,
            "E_INTERACTION_INCOMPLETE: stopped before all frames were presented"
        );
        let source = if self.scripted() { "script" } else { "live" };
        let initial = checkpoint(config, self.initial.context("E_INTERACTION_START")?)?;
        let last = checkpoint(config, scene.clone())?;
        let timeline = Timeline {
            schema_version: 1,
            source: source.into(),
            adapter: adapter.into(),
            viewport: self.viewport,
            sample_every: self.every,
            initial,
            frames: self.frames,
            final_state_sha256: last.state_sha256.clone(),
        };
        let bytes = serde_json::to_vec(&timeline)?;
        ensure!(
            bytes.len() as u64 <= MAX_MANIFEST,
            "E_INTERACTION_LIMIT: manifest too large"
        );
        let profile = self
            .profile
            .map(|p| {
                p.write(
                    self.staging.path(),
                    &timeline,
                    self.capture,
                    config.restore.is_some(),
                )
            })
            .transpose()?;
        // A no-capture profile is not a replayable pixel recording.
        let pin = if self.capture {
            fs::write(self.staging.path().join("interaction.json"), &bytes)?;
            Some(sha256_bytes(&bytes))
        } else {
            None
        };
        fs::write(self.staging.path().join("final.json"), last.encode()?)?;
        ensure!(
            self.start.elapsed() <= DEADLINE,
            "E_INTERACTION_TIMEOUT: finalizing recording exceeded 90s"
        );
        guard.check_replay()?;
        offscreen::publish_new(self.staging, &self.destination)
            .context("E_INTERACTION_OUTPUT: publish new directory")?;
        let mut receipt = json!({
            "manifestSha256":pin, "source":source, "frames":self.count,
            "samples":timeline.frames.iter().filter(|f|f.png_sha256.is_some()).count(),
            "surfaceCopied":self.capture, "hud":false, "stoppedBy":"recording-complete"
        });
        if let Some(profile) = profile {
            receipt["profile"] = profile;
        }
        Ok(receipt)
    }
}

fn validate(t: &Timeline, build: &BuildReceipt, scope: &str, brush: &str) -> Result<String> {
    limits(t.frames.len(), t.sample_every)?;
    let initial = &t.initial;
    ensure!(
        t.schema_version == 1
            && matches!(t.source.as_str(), "live" | "script")
            && matches!(t.viewport, [960, 540] | [1920, 1080])
            && initial.version == initial.scene.checkpoint_version()
            && initial.scope == scope
            && initial.component_sha256 == build.component_sha256
            && initial.brush_sha256 == brush
            && digest(&initial.scene)? == initial.state_sha256,
        "E_INTERACTION_IDENTITY: recording, scope, component, brush or initial checkpoint mismatch"
    );
    let mut ticks = Vec::new();
    let mut previous = initial.scene.tick;
    let (mut time, mut simulated) = (0, 0);
    for (i, row) in t.frames.iter().enumerate() {
        row.input.validate()?;
        simulated += u64::from(row.input.elapsed_ms);
        ensure!(
            row.frame_id == i
                && row.input_at_us >= time
                && row.input_at_us <= DEADLINE.as_micros() as u64
                && row.simulation_ms == simulated
                && row.tick > previous
                && row.png_sha256.is_some() == sampled(i, t.frames.len(), t.sample_every),
            "E_INTERACTION_ORDER: invalid frame {i}"
        );
        previous = row.tick;
        // Phase counters are truncated microseconds from a single CPU clock.
        let timing = &row.timing;
        let work = u128::from(timing.acquire_us)
            + u128::from(timing.encode_submit_us)
            + u128::from(timing.copy_png_us)
            + u128::from(timing.present_call_us);
        time = row.input_at_us.saturating_add(row.input_to_present_us);
        ensure!(
            work <= u128::from(row.input_to_present_us)
                && u128::from(time) <= DEADLINE.as_micros()
                && (row.png_sha256.is_some() || timing.copy_png_us == 0),
            "E_INTERACTION_TIMING: inconsistent durations at frame {i}"
        );
        if row.png_sha256.is_some() {
            ticks.push(format!("{}@{}x{}", row.tick, t.viewport[0], t.viewport[1]));
        }
    }
    Ok(ticks.join(","))
}

// The caller selects the directory, not the targets of links inside it.
// OPEN_REPARSE_POINT prevents following a substituted final path component;
// check the handle itself rather than trusting a pre-open metadata check.
fn read_member(path: &Path, limit: u64) -> Result<Vec<u8>> {
    use std::{
        io::Read,
        os::windows::fs::{MetadataExt, OpenOptionsExt},
    };
    const OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const REPARSE_ATTRIBUTE: u32 = 0x0400;
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(OPEN_REPARSE_POINT)
        .open(path)
        .context("E_INTERACTION_FILE: open recording member without following links")?;
    let metadata = file.metadata()?;
    ensure!(
        metadata.is_file()
            && metadata.file_attributes() & REPARSE_ATTRIBUTE == 0
            && metadata.len() <= limit,
        "E_INTERACTION_FILE: expected bounded regular file, not a reparse point"
    );
    let mut bytes = Vec::new();
    file.take(limit + 1).read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 <= limit,
        "E_INTERACTION_FILE: recording member grew beyond limit"
    );
    Ok(bytes)
}

pub(super) fn replay(
    root: &Path,
    build: &BuildReceipt,
    component: &wasmtime::component::Component,
    scope: &str,
    brush: &str,
    pin: Option<&str>,
    mut guard: InstanceGuard,
) -> Result<Value> {
    let bytes = read_member(&root.join("interaction.json"), MAX_MANIFEST)?;
    let hash = sha256_bytes(&bytes);
    ensure!(
        pin.is_none_or(|p| p.eq_ignore_ascii_case(&hash)),
        "E_INTERACTION_PIN: recording SHA-256 changed"
    );
    let t: Timeline = serde_json::from_value(loop_core::json::decode_strict_json(&bytes)?)
        .context("E_INTERACTION_MANIFEST: invalid recording")?;
    let ticks = validate(&t, build, scope, brush)?;
    guard.check_replay()?;
    let mut runtime = GameComponentRuntime::instantiate(component)?;
    guard.check_replay()?;
    let initial = runtime.restore(t.initial.scene.clone())?;
    ensure!(
        initial == t.initial.scene && runtime.is_authored(),
        "E_INTERACTION_START: cannot restore authored state"
    );
    let dir = tempfile::tempdir()?;
    let mut gpu = offscreen::Capture::new(dir.path().join("comparison"), &ticks, false)?;
    ensure!(
        gpu.adapter_name() == t.adapter,
        "E_INTERACTION_ADAPTER: recording used {}, replay selected {}",
        t.adapter,
        gpu.adapter_name()
    );
    let first = runtime
        .frame(initial.tick)?
        .context("E_INTERACTION_START: no frame")?;
    gpu.observe(&mut runtime, &initial, first, 0)?;
    ensure!(
        runtime.snapshot()? == initial,
        "E_INTERACTION_STATE: initial render mutation"
    );
    let started = Instant::now();
    for row in &t.frames {
        let i = row.frame_id;
        guard.check_replay()?;
        ensure!(
            started.elapsed() <= DEADLINE,
            "E_INTERACTION_TIMEOUT: replay exceeded 90s"
        );
        let state = row.input.advance(&mut runtime)?;
        let frame = runtime
            .frame(state.tick)?
            .context("E_INTERACTION_WORLD: not authored")?;
        ensure!(
            state.tick == row.tick
                && digest(&state)? == row.state_sha256
                && runtime.scene_receipt() == row.authored_scene,
            "E_INTERACTION_STATE: scene or state differs at frame {i}"
        );
        gpu.observe(&mut runtime, &state, frame, i + 1)?;
        ensure!(
            runtime.snapshot()? == state,
            "E_INTERACTION_STATE: render mutation at frame {i}"
        );
        if let Some(expected) = &row.png_sha256 {
            // A 1080p RGBA PNG may exceed the original 540p member limit.
            let max = if t.viewport == [1920, 1080] { 9 } else { 3 };
            let stored = read_member(&root.join(filename(i)), max * 1024 * 1024)?;
            ensure!(
                sha256_bytes(&stored) == *expected && gpu.last_png() == Some(expected.as_str()),
                "E_INTERACTION_PIXELS: submitted or replayed pixels differ at frame {i}"
            );
        }
    }
    let state = runtime.snapshot()?;
    let last: ScopedCheckpoint = serde_json::from_value(loop_core::json::decode_strict_json(
        &read_member(&root.join("final.json"), 64 * 1024)?,
    )?)?;
    ensure!(
        last.version == last.scene.checkpoint_version()
            && last.scope == scope
            && last.brush_sha256 == brush
            && last.component_sha256 == build.component_sha256
            && last.scene == state
            && last.state_sha256 == t.final_state_sha256
            && digest(&state)? == last.state_sha256,
        "E_INTERACTION_FINAL: checkpoint mismatch"
    );
    guard.check_replay()?;
    ensure!(
        started.elapsed() <= DEADLINE,
        "E_INTERACTION_TIMEOUT: replay exceeded 90s"
    );
    guard.set_stopped_by("interaction-verified");
    let stop = guard.dispose()?;
    Ok(json!({
        "mode":"headless", "scope":scope, "componentSha256":build.component_sha256,
        "brushSha256":brush, "scene":state, "stateSha256":last.state_sha256,
        "manifestSha256":hash, "manifestPinned":pin.is_some(), "adapter":gpu.adapter_name(),
        "framesVerified":t.frames.len(),
        "samplesVerified":t.frames.iter().filter(|row|row.png_sha256.is_some()).count(),
        "stoppedBy":"interaction-verified", "stopReceipt":stop
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn members_are_bounded_regular_files_without_link_traversal() {
        let dir = tempfile::tempdir().unwrap();
        let sample = dir.path().join("sample.png");
        fs::write(&sample, b"sample").unwrap();
        assert!(read_member(&sample, 5).is_err());
        assert_eq!(read_member(&sample, 6).unwrap(), b"sample");
        let link = dir.path().join("redirect.png");
        match std::os::windows::fs::symlink_file(&sample, &link) {
            Ok(()) => assert!(read_member(&link, 6).is_err()),
            Err(e) if e.raw_os_error() == Some(1314) => {
                eprintln!("symlink creation privilege unavailable; skipped reparse case")
            }
            Err(e) => panic!("create test link: {e}"),
        }
    }

    // Scene receipts widen f32 camera and sky channels through serde_json::Value.
    // Replay compares them exactly; the parser must not move them by one f64 ULP.
    #[test]
    fn scene_numbers_round_trip_through_strict_manifest_parser() {
        let scene = json!({"eye": [0.096_f32, 0.0, -3.0], "target": [0.064_f32,0.0,0.0],
            "sky": [0.1_f32, 0.2_f32, 0.3_f32]});
        let bytes = serde_json::to_vec(&scene).unwrap();
        assert_eq!(loop_core::json::decode_strict_json(&bytes).unwrap(), scene);
    }

    #[test]
    fn count_includes_last_and_input_matches_native_domain() {
        assert!(limits(0, 1).is_err());
        assert!(limits(1, 0).is_err());
        assert!(limits(2049, 100).is_err());
        assert!(limits(64, 2).is_err());
        assert!(limits(63, 2).is_ok());
        assert!(sampled(7, 8, 3));
        assert!(!sampled(5, 8, 3));
        let ok = Snapshot {
            held: 4095,
            pressed: 4095,
            dx: -4096.0,
            dy: 4096.0,
            elapsed_ms: 100,
        };
        assert!(ok.validate().is_ok());
        for bad in [
            Snapshot {
                pressed: 4096,
                ..ok
            },
            Snapshot { held: 4096, ..ok },
            Snapshot { dx: f32::NAN, ..ok },
            Snapshot {
                elapsed_ms: 101,
                ..ok
            },
        ] {
            assert!(bad.validate().is_err());
        }
    }
}
