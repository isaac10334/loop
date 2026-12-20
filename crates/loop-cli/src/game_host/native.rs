//! Native Windows wgpu + semantic Loop UI viewport driven by a compiled Rust Wasm Component.
use anyhow::{Context, Result, ensure};
use serde_json::json;
use std::{
    path::PathBuf,
    sync::Arc,
    time::{Duration, Instant},
};
use winit::{
    application::ApplicationHandler,
    dpi::{PhysicalPosition, PhysicalSize},
    event::{DeviceEvent, DeviceId, ElementState, MouseButton, WindowEvent},
    event_loop::{ActiveEventLoop, ControlFlow, EventLoop},
    keyboard::{KeyCode, PhysicalKey},
    window::{CursorGrabMode, Fullscreen, Window, WindowId},
};

use super::{
    GameCommand, GameComponentRuntime, InstanceGuard, MeasureMode, NativeRunConfig, SceneState,
    input::Input,
    presentation::{Frame, Presentation},
    semantic_hud::Hud,
    sha256_bytes, workload,
};

const INITIAL: PhysicalSize<u32> = PhysicalSize::new(960, 540);
const RESIZED: PhysicalSize<u32> = PhysicalSize::new(800, 480);
const BENCHMARK_SIZE: PhysicalSize<u32> = PhysicalSize::new(1920, 1080);

fn accepts_capture(authored: bool, hud_consumed: bool, button: MouseButton) -> bool {
    !hud_consumed && (button == MouseButton::Right || (authored && button == MouseButton::Left))
}

#[test]
fn authored_background_captures_but_controls_keep_the_pointer() {
    for button in [MouseButton::Left, MouseButton::Right] {
        assert!(accepts_capture(true, false, button));
        assert!(!accepts_capture(true, true, button));
    }
    assert!(!accepts_capture(false, false, MouseButton::Left));
    assert!(accepts_capture(false, false, MouseButton::Right));
}

pub(crate) fn run_native_window(
    component: wasmtime::component::Component,
    mut config: NativeRunConfig,
    guard: &mut InstanceGuard,
) -> Result<serde_json::Value> {
    let event_loop = EventLoop::new()?;
    let gpu = wgpu::Instance::new(wgpu::InstanceDescriptor {
        backends: wgpu::Backends::VULKAN,
        ..wgpu::InstanceDescriptor::new_without_display_handle()
    });
    let mut app = App {
        component,
        gpu,
        windows: [None, None],
        started: false,
        recorder: config.recorder.take(),
        config,
        stop_file: guard.stop_request_path(),
        next_redraw: Instant::now(),
        failure: None,
        smoke: None,
        measured_report: None,
        measure_deadline: Instant::now() + Duration::from_secs(60),
        screenshot_captured: false,
        copied_surface: false,
        stopped_by: "window-closed".to_string(),
        final_scene: None,
        authored_scene: serde_json::Value::Null,
        adapter_name: String::new(),
        total_frames: 0,
    };
    if app.config.smoke {
        app.smoke = Some(Smoke::new());
    }
    let outcome = event_loop.run_app(&mut app);
    // An error can exit the event loop with a live pointer grab. Join every
    // remaining viewport, including siblings, without masking the first error.
    for slot in 0..app.windows.len() {
        if let Err(error) = app.close(slot) {
            app.failure.get_or_insert(error);
        }
    }
    outcome?;
    if let Some(error) = app.failure {
        return Err(error);
    }
    ensure!(
        app.smoke.is_none_or(|s| s.stage == Stage::Passed),
        "native smoke stopped before all lifecycle assertions passed"
    );
    ensure!(
        app.config.measure.is_none() || app.measured_report.is_some(),
        "1080p benchmark closed before collecting all measured frames"
    );
    ensure!(
        !app.config.replica_stdio || app.config.screenshot.is_none() || app.screenshot_captured,
        "E_REPLICA_SCREENSHOT: requested snapshot was not captured"
    );
    let scene = app.final_scene.unwrap_or_default();
    let interaction = if let Some(recorder) = app.recorder {
        guard.check_replay()?;
        ensure!(
            app.stopped_by == "recording-complete",
            "E_INTERACTION_INCOMPLETE: window closed before all frames were presented"
        );
        app.copied_surface = recorder.capture;
        Some(recorder.publish(&app.config, &app.adapter_name, &scene, guard)?)
    } else {
        None
    };
    let state_json = serde_json::to_vec(&scene)?;
    let state_sha256 = sha256_bytes(&state_json);
    let receipt = json!({
        "mode": "native",
        "instance": guard.instance_id(),
        "epoch": guard.epoch(),
        "adapter": app.adapter_name,
        "componentSha256": app.config.component_sha256,
        "brushSha256": app.config.brush_sha256,
        "scope": app.config.scope,
        "framesPresented": app.total_frames,
        "screenshot": app.config.screenshot.as_ref().map(|p| p.display().to_string()),
        "screenshotCaptured": app.screenshot_captured,
        "surfaceCopied": app.copied_surface,
        "stoppedBy": app.stopped_by,
        "scene": scene,
        "authoredScene": app.authored_scene,
        "stateSha256": state_sha256,
        "benchmark": app.measured_report,
        "interaction":interaction,
    });
    Ok(receipt)
}

struct App {
    component: wasmtime::component::Component,
    gpu: wgpu::Instance,
    windows: [Option<Viewport>; 2],
    started: bool,
    recorder: Option<super::interaction::Recorder>,
    config: NativeRunConfig,
    stop_file: PathBuf,
    next_redraw: Instant,
    failure: Option<anyhow::Error>,
    smoke: Option<Smoke>,
    measured_report: Option<serde_json::Value>,
    measure_deadline: Instant,
    screenshot_captured: bool,
    copied_surface: bool,
    stopped_by: String,
    final_scene: Option<SceneState>,
    authored_scene: serde_json::Value,
    adapter_name: String,
    total_frames: u64,
}

struct Viewport {
    link: Option<super::replica::Link>,
    gpu: Presentation,
    input: Input,
    hud: Hud,
    with_hud: bool,
    interactive: bool,
    runtime: GameComponentRuntime,
    scene: SceneState,
    commands: Option<std::vec::IntoIter<GameCommand>>,
    frames: u64,
    resized_frames: u64,
    last_input: Instant,
}

impl Viewport {
    fn update_title(&self) {
        if self.runtime.is_authored() {
            self.gpu
                .window
                .set_title("Loop — Click or Enter to capture · Esc to release");
            return;
        }
        self.gpu.window.set_title(if self.scene.paused {
            "Loop Native Game Host (wgpu) — Paused"
        } else {
            "Loop Native Game Host (wgpu) — Right-click capture, Escape release, Tab HUD"
        });
    }

    fn release(&mut self) {
        if self.input.is_captured() {
            if let Err(error) = self.gpu.window.set_cursor_grab(CursorGrabMode::None) {
                eprintln!("release viewport cursor: {error}");
            }
            self.gpu.window.set_cursor_visible(true);
        }
        self.input.set_capture(false);
        self.last_input = Instant::now();
    }

    fn capture(&mut self) {
        if !self.input.is_focused() || self.input.is_captured() {
            return;
        }
        match self
            .gpu
            .window
            .set_cursor_grab(CursorGrabMode::Locked)
            .or_else(|_| self.gpu.window.set_cursor_grab(CursorGrabMode::Confined))
        {
            Ok(()) => {
                self.gpu.window.set_cursor_visible(false);
                self.input.set_capture(true);
                self.last_input = Instant::now();
            }
            Err(error) => eprintln!("pointer capture unavailable: {error}"),
        }
    }

    fn record(&mut self, recorder: &mut super::interaction::Recorder) -> Result<bool> {
        ensure!(
            self.gpu.recordable(recorder.viewport),
            "E_INTERACTION_SURFACE: expected {:?} copyable BGRA sRGB viewport",
            recorder.viewport
        );
        if recorder.waiting_for_capture() && !self.input.is_captured() {
            // Do not spend the requested frame budget while the user is still
            // moving focus to this viewport. about_to_wait enforces the deadline.
            return Ok(false);
        }
        let start = Instant::now();
        if recorder.scheduled_input().is_some_and(|due| start < due) {
            // Window-system redraws can arrive before our requested slot.
            return Ok(false);
        }
        let (input, path) = recorder.next(|| {
            let (held, pressed, dx, dy) = self.input.take_authored();
            let elapsed_ms = if self.input.is_captured() {
                start.duration_since(self.last_input).as_millis().min(100) as u32
            } else {
                0
            };
            super::interaction::Snapshot {
                held,
                pressed,
                dx,
                dy,
                elapsed_ms,
            }
        })?;
        self.last_input = start;
        let mut work = recorder
            .profile
            .as_ref()
            .map(|_| super::interaction::profile::Work::default());
        if let Some(w) = &mut work {
            let t = Instant::now();
            let mut sent = t;
            self.scene = input.advance_observed(&mut self.runtime, || sent = Instant::now())?;
            w.step_ns = sent.elapsed().as_nanos() as u64;
            w.set_input_ns = (sent - t).as_nanos() as u64;
            w.step_fuel = super::SCENE_REBUILD_FUEL - self.runtime.store.get_fuel()?;
            let t = Instant::now();
            let mut extracted = t;
            let frame = self
                .runtime
                .frame_observed(self.scene.tick, || extracted = Instant::now())?
                .context("E_PROFILE_SCENE: missing authored frame")?;
            w.validate_ns = extracted.elapsed().as_nanos() as u64;
            w.render_lift_ns = (extracted - t).as_nanos() as u64;
            w.render_fuel = super::CALL_FUEL - self.runtime.store.get_fuel()?;
            w.stream = frame.stream.as_ref().map(|s| s.payload);
            w.wit_mesh_payload_bytes = w.stream.map_or_else(
                || frame.mesh.as_ref().map_or(0, super::scene::packed_bytes),
                |p| p.vertex_bytes + p.color_bytes + p.index_bytes,
            );
            let t = Instant::now();
            w.upload = self.gpu.set_scene(&frame);
            w.pack_upload_ns = t.elapsed().as_nanos() as u64;
        } else {
            self.scene = input.advance(&mut self.runtime)?;
            self.refresh_scene()?;
        }
        ensure!(
            self.present_loaded(path.as_deref(), start)?,
            "E_INTERACTION_SKIPPED: simulation advanced without presenting"
        );
        let timing = self
            .gpu
            .last_timing
            .take()
            .context("E_INTERACTION_TIMING: missing present timestamp")?;
        let presented = timing.1;
        let input_at_ns = (start - recorder.start).as_nanos() as u64;
        let done = recorder.presented(start, input, &self.scene, &mut self.runtime, timing)?;
        if let (Some(mut w), Some(profile)) = (work, &mut recorder.profile) {
            w.input_at_ns = input_at_ns;
            w.cpu_present_at_ns = input_at_ns + (presented - start).as_nanos() as u64;
            w.submit_ns = self.gpu.submit_ns;
            w.guest_linear_peak_bytes = self.runtime.store.data().limits.peak;
            w.working_set_bytes = super::interaction::profile::working_set();
            w.post_present_ns = presented.elapsed().as_nanos() as u64;
            profile.work.push(w);
            if done {
                profile.resolve(self.gpu.profile_times(recorder.count)?)?;
                self.gpu.resolve_fields(profile)?;
            }
        }
        Ok(done)
    }

    fn draw(&mut self, screenshot: Option<&std::path::Path>) -> Result<bool> {
        let now = Instant::now();
        let remote = if let Some(link) = self.link.as_mut() {
            link.poll(&mut self.runtime)?
        } else {
            None
        };
        let command = match &mut self.commands {
            Some(commands) => commands.next(),
            None if self.runtime.is_authored() => {
                let (held, pressed, dx, dy) = self.input.take_authored();
                let elapsed_ms = if self.interactive && self.input.is_captured() {
                    now.duration_since(self.last_input).as_millis().min(100) as u32
                } else {
                    0
                };
                // Smoke exercises lifecycle, never live input. Uncaptured live frames still
                // advance exactly once, with a zero-duration, empty input snapshot.
                let (held, pressed, dx, dy) = if self.interactive {
                    (held, pressed, dx, dy)
                } else {
                    (0, 0, 0.0, 0.0)
                };
                if let Some(input) = remote {
                    self.runtime.set_input(
                        input.held,
                        input.pressed,
                        input.dx,
                        input.dy,
                        input.elapsed_ms,
                    )?;
                } else if self.interactive && self.link.as_ref().is_none_or(|l| l.accepts_input()) {
                    self.runtime.set_input(held, pressed, dx, dy, elapsed_ms)?;
                }
                Some(GameCommand::Advance(0))
            }
            None => {
                let (dx, _) = self.input.take_delta();
                let pointer = (dx * 2.0).clamp(-1000.0, 1000.0) as i32;
                let base_step = if self.input.held(KeyCode::KeyW) {
                    self.scene.speed_milli.saturating_mul(3)
                } else {
                    self.scene.speed_milli
                };
                Some(GameCommand::Advance(base_step + pointer))
            }
        };
        self.last_input = now;
        if let Some(cmd) = command {
            self.scene = self.runtime.step(cmd)?;
        }
        if let Some(link) = self.link.as_ref() {
            link.take_intent(&mut self.runtime)?;
        }
        let upload = self.refresh_scene()?;
        let presented = self.present_loaded(screenshot, now)?;
        if let Some(link) = self.link.as_mut() {
            link.publish(presented, &self.runtime, upload, now)?;
        }
        Ok(presented)
    }

    fn refresh_scene(&mut self) -> Result<super::scene_gpu::Upload> {
        Ok(self
            .runtime
            .frame(self.scene.tick)?
            .map(|frame| self.gpu.set_scene(&frame))
            .unwrap_or_default())
    }

    fn present_loaded(
        &mut self,
        screenshot: Option<&std::path::Path>,
        start: Instant,
    ) -> Result<bool> {
        if self.with_hud {
            let hud_interactive =
                self.interactive && self.commands.is_none() && !self.input.is_captured();
            let hud_json = self.runtime.render_hud_json(hud_interactive)?;
            self.hud.update_from_component_json(&hud_json)?;
        }
        let hud = &mut self.hud;
        let presented = matches!(
            self.gpu.draw(
                &self.scene,
                start.elapsed(),
                |ctx| hud.show(ctx, self.runtime.is_authored()),
                screenshot
            )?,
            Frame::Presented
        );
        if presented {
            let actions = if self.with_hud {
                self.hud.drain()?
            } else {
                Vec::new()
            };
            if self.commands.is_none() && self.interactive {
                for cmd in actions {
                    self.scene = self.runtime.step(cmd)?;
                    self.refresh_scene()?;
                    self.update_title();
                }
            }
            self.frames += 1;
            if self.gpu.window.inner_size() == RESIZED {
                self.resized_frames += 1;
            }
        }
        Ok(presented)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Stage {
    Warmup,
    Resize,
    Sibling { after: u64 },
    Restart,
    Passed,
}

struct Smoke {
    stage: Stage,
    deadline: Instant,
}

impl Smoke {
    fn new() -> Self {
        Self {
            stage: Stage::Warmup,
            deadline: Instant::now() + Duration::from_secs(35),
        }
    }
}

impl App {
    fn open(&mut self, event: &ActiveEventLoop, slot: usize) -> Result<()> {
        ensure!(self.windows[slot].is_none(), "viewport slot is occupied");
        let scripted = self.recorder.as_ref().is_some_and(|r| r.scripted());
        let mut attributes = Window::default_attributes()
            .with_title("Loop Native Game Host (wgpu)")
            .with_active(!self.config.smoke && !scripted)
            .with_resizable(self.recorder.is_none())
            .with_inner_size(INITIAL)
            .with_position(PhysicalPosition::new(30 + slot as i32 * 970, 80));
        if self.config.measure.is_some()
            || self
                .recorder
                .as_ref()
                .is_some_and(|r| r.viewport == [1920, 1080])
        {
            attributes = attributes.with_fullscreen(Some(Fullscreen::Borderless(None)));
        }
        let window = event.create_window(attributes)?;
        let with_hud = self.recorder.is_none() && self.config.measure != Some(MeasureMode::Direct);
        let gpu = pollster::block_on(Presentation::new(
            &self.gpu,
            Arc::new(window),
            self.config.measure.is_some(),
            with_hud,
            (self.config.screenshot.is_some() || self.recorder.is_some()) && slot == 0,
            self.recorder.is_some(),
            self.recorder.as_ref().is_some_and(|r| r.profile.is_some()),
        ))?;
        self.adapter_name = gpu.adapter.clone();
        eprintln!(
            "[native] viewport={} adapter={} client={:?} scale={}",
            slot,
            gpu.adapter,
            gpu.window.inner_size(),
            gpu.window.scale_factor(),
        );
        let mut runtime = GameComponentRuntime::instantiate(&self.component)?;
        let scene = match self.config.restore.clone() {
            Some(state) => runtime.restore(state)?,
            None => runtime.init(self.config.brush_gain)?,
        };
        let link = if self.config.replica_stdio {
            Some(super::replica::Link::start(&mut runtime)?)
        } else {
            None
        };
        let scene = if link.is_some() {
            runtime.snapshot()?
        } else {
            scene
        };
        let mut view = Viewport {
            link,
            gpu,
            input: Input::default(),
            hud: Hud::default(),
            with_hud,
            interactive: !scripted && self.config.measure.is_none() && self.smoke.is_none(),
            runtime,
            scene,
            commands: self.config.trace.clone().map(Vec::into_iter),
            frames: 0,
            resized_frames: 0,
            last_input: Instant::now(),
        };
        // Present authored init/restore without advancing the simulation. Subsequent
        // live redraws each perform one Advance; traces present one command per redraw.
        if view.runtime.is_authored() {
            let start = Instant::now();
            let upload = view.refresh_scene()?;
            eprintln!(
                "[native] authored mesh_bytes={}",
                upload.vertex_bytes + upload.index_bytes
            );
            let presented = view.present_loaded(None, start)?;
            if let Some(link) = view.link.as_mut() {
                link.publish(presented, &view.runtime, upload, start)?;
            }
            if let Some(recorder) = &mut self.recorder
                && let Some(profile) = &mut recorder.profile
            {
                profile.initial_upload = upload;
                profile.refresh_millihertz = view
                    .gpu
                    .window
                    .current_monitor()
                    .and_then(|monitor| monitor.refresh_rate_millihertz());
                view.gpu.start_profile(recorder.count);
            }
            ensure!(
                self.recorder.is_none() || presented,
                "E_INTERACTION_SKIPPED: initial presentation failed"
            );
        } else {
            eprintln!(
                "[native] marker mesh_bytes={}",
                workload::VERTEX_BYTES + workload::INDEX_BYTES
            );
        }
        if let Some(recorder) = &mut self.recorder {
            ensure!(
                view.runtime.is_authored() && view.gpu.recordable(recorder.viewport),
                "E_INTERACTION_SURFACE: expected authored-game and a copyable {:?} BGRA sRGB surface",
                recorder.viewport
            );
            ensure!(
                view.runtime.snapshot()? == view.scene,
                "E_INTERACTION_STATE: initial render mutation"
            );
            recorder.begin(&view.scene);
        }
        if scripted {
            view.gpu.window.set_title("Loop — Recording scripted input");
        } else {
            view.update_title();
        }
        view.gpu.window.request_redraw();
        self.windows[slot] = Some(view);
        Ok(())
    }

    fn close(&mut self, slot: usize) -> Result<()> {
        if let Some(mut view) = self.windows[slot].take() {
            if slot == 0 {
                self.final_scene = Some(view.scene.clone());
                self.authored_scene = view.runtime.scene_receipt();
            }
            self.total_frames += view.frames;
            view.release();
            view.gpu
                .join()
                .with_context(|| format!("stop viewport {slot}"))?;
            eprintln!("[native] viewport={slot} joined frames={}", view.frames);
            if let Some(link) = view.link {
                link.finish()?;
            }
        }
        Ok(())
    }

    fn stop_with_error(&mut self, event: &ActiveEventLoop, reason: anyhow::Error) {
        if self.failure.is_none() {
            self.failure = Some(reason);
        }
        event.exit();
    }

    fn measure_step(&mut self, event: &ActiveEventLoop, mode: MeasureMode) -> Result<()> {
        ensure!(
            Instant::now() < self.measure_deadline,
            "1080p benchmark timed out before completing measured frames"
        );
        let Some(view) = self.windows[0].as_ref() else {
            return Ok(());
        };
        let Some(report) = view.gpu.report_if_finished()? else {
            return Ok(());
        };
        let size = view.gpu.window.inner_size();
        ensure!(
            size == BENCHMARK_SIZE,
            "1080p benchmark requires 1920x1080 borderless window, got {}x{}",
            size.width,
            size.height
        );
        ensure!(
            mode == MeasureMode::Direct || view.gpu.drew_hud(),
            "HUD benchmark frame did not produce Loop UI meshes"
        );
        let mut report = report;
        if view.runtime.is_authored() {
            let metrics = report.as_object_mut().context("invalid window metrics")?;
            for (old, new) in [
                ("gpu_compute_through_marker_ms", "gpu_authored_scene_ms"),
                ("gpu_compute_through_hud_ms", "gpu_authored_through_hud_ms"),
            ] {
                // The older names remain wire-compatible aliases, not additional passes.
                if let Some(value) = metrics.get(old).cloned() {
                    metrics.insert(new.into(), value);
                }
            }
            metrics.insert(
                "authoredInput".into(),
                json!("none; use --profile-authored for scripted movement"),
            );
        }
        self.measured_report = Some(json!({
            "mode": match mode {
                MeasureMode::Direct => "direct",
                MeasureMode::Hud => "hud",
            },
            "adapter": view.gpu.adapter,
            "client": [size.width, size.height],
            "scale": view.gpu.window.scale_factor(),
            "metrics": report,
        }));
        self.stopped_by = "benchmark-complete".to_string();
        self.close(0)?;
        event.exit();
        Ok(())
    }

    fn smoke_step(&mut self, event: &ActiveEventLoop) -> Result<()> {
        let Some(stage) = self.smoke.as_ref().map(|smoke| smoke.stage) else {
            return Ok(());
        };
        ensure!(
            Instant::now() < self.smoke.as_ref().unwrap().deadline,
            "native viewport smoke timed out"
        );
        let frames = |slot: usize| self.windows[slot].as_ref().map_or(0, |v| v.frames);
        match stage {
            Stage::Warmup
                if frames(0) >= 8
                    && frames(1) >= 8
                    && (self.config.screenshot_after_resize
                        || self.config.screenshot.is_none()
                        || self.screenshot_captured)
                    && self
                        .windows
                        .iter()
                        .flatten()
                        .all(|v| v.commands.as_ref().is_none_or(|c| c.len() == 0)) =>
            {
                let first = self.windows[0].as_ref().unwrap();
                ensure!(first.gpu.drew_hud(), "semantic HUD did not draw meshes");
                let _ = first.gpu.window.request_inner_size(RESIZED);
                self.smoke.as_mut().unwrap().stage = Stage::Resize;
            }
            Stage::Resize
                if self.windows[0]
                    .as_ref()
                    .is_some_and(|v| v.resized_frames >= 4)
                    && (!self.config.screenshot_after_resize || self.screenshot_captured) =>
            {
                let after = frames(1) + 8;
                self.close(0)?;
                self.smoke.as_mut().unwrap().stage = Stage::Sibling { after };
            }
            Stage::Sibling { after } if frames(1) >= after => {
                self.open(event, 0)?;
                self.smoke.as_mut().unwrap().stage = Stage::Restart;
            }
            Stage::Restart
                if frames(0) >= 12
                    && self.windows[0]
                        .as_ref()
                        .is_some_and(|v| v.commands.as_ref().is_none_or(|c| c.len() == 0)) =>
            {
                let first = self.windows[0].as_ref().unwrap();
                ensure!(first.gpu.drew_hud(), "restarted viewport HUD did not draw");
                ensure!(
                    self.config.screenshot.is_none() || self.screenshot_captured,
                    "requested native screenshot was not captured"
                );
                self.final_scene = Some(first.scene.clone());
                self.close(0)?;
                self.close(1)?;
                self.smoke.as_mut().unwrap().stage = Stage::Passed;
                self.stopped_by = "smoke-complete".to_string();
                event.exit();
            }
            _ => {}
        }
        Ok(())
    }

    fn slot(&self, id: WindowId) -> Option<usize> {
        self.windows
            .iter()
            .position(|slot| slot.as_ref().is_some_and(|v| v.gpu.window.id() == id))
    }

    fn focused(&self) -> Option<usize> {
        self.windows
            .iter()
            .position(|slot| slot.as_ref().is_some_and(|v| v.input.is_focused()))
    }
}

impl ApplicationHandler for App {
    fn resumed(&mut self, event: &ActiveEventLoop) {
        if self.started {
            return;
        }
        self.started = true;
        let open = if self.smoke.is_some() {
            self.open(event, 0).and_then(|_| self.open(event, 1))
        } else {
            self.open(event, 0)
        };
        if let Err(error) = open {
            self.stop_with_error(event, error);
        }
    }

    fn window_event(&mut self, event: &ActiveEventLoop, id: WindowId, kind: WindowEvent) {
        let Some(slot) = self.slot(id) else {
            return;
        };
        let hud_consumed = !matches!(kind, WindowEvent::Focused(false))
            && self.windows[slot]
                .as_mut()
                .is_some_and(|view| view.gpu.hud_event(&kind));
        match kind {
            WindowEvent::CloseRequested => {
                if let Err(error) = self.close(slot) {
                    self.stop_with_error(event, error);
                    return;
                }
                if self.windows.iter().all(Option::is_none) {
                    event.exit();
                }
            }
            WindowEvent::Resized(size) => {
                if let Some(view) = self.windows[slot].as_mut() {
                    view.gpu.resize(size);
                }
            }
            WindowEvent::ScaleFactorChanged { .. } => {
                if let Some(view) = self.windows[slot].as_mut() {
                    let size = view.gpu.window.inner_size();
                    view.gpu.resize(size);
                }
            }
            WindowEvent::Focused(focused) => {
                if let Some(view) = self.windows[slot].as_mut() {
                    if !focused {
                        view.release();
                    }
                    view.input.focus(focused);
                }
            }
            WindowEvent::MouseInput {
                state: ElementState::Pressed,
                button,
                ..
            } => {
                if let Some(view) = self.windows[slot].as_mut()
                    && view.interactive
                    && accepts_capture(view.runtime.is_authored(), hud_consumed, button)
                {
                    view.capture();
                }
            }
            WindowEvent::KeyboardInput {
                event: key_event, ..
            } => {
                if let PhysicalKey::Code(code) = key_event.physical_key
                    && let Some(view) = self.windows[slot].as_mut()
                {
                    let pressed = key_event.state == ElementState::Pressed;
                    if pressed && code == KeyCode::Escape {
                        view.release();
                    }
                    if pressed
                        && code == KeyCode::Enter
                        && view.interactive
                        && view.runtime.is_authored()
                    {
                        view.capture();
                    }
                    if view.runtime.is_authored() {
                        if view.interactive && view.input.is_captured() {
                            view.input.key(code, pressed);
                        }
                    } else if !hud_consumed || !pressed {
                        view.input.key(code, pressed);
                    }
                }
            }
            WindowEvent::RedrawRequested => {
                if let Some(recorder) = &mut self.recorder {
                    let result = self.windows[slot]
                        .as_mut()
                        .context("missing recording viewport")
                        .and_then(|v| v.record(recorder));
                    match result {
                        Ok(true) => {
                            self.stopped_by = "recording-complete".into();
                            if let Err(err) = self.close(slot) {
                                self.stop_with_error(event, err);
                            }
                            event.exit();
                        }
                        Ok(false) => {}
                        Err(error) => self.stop_with_error(event, error),
                    }
                    return;
                }
                if self.windows[slot]
                    .as_ref()
                    .and_then(|v| v.link.as_ref())
                    .is_some_and(|l| l.closed())
                {
                    self.stopped_by = "replica-closed".into();
                    event.exit();
                    return;
                }
                let want_shot = slot == 0
                    && !self.screenshot_captured
                    && self.config.screenshot.is_some()
                    && (!self.config.screenshot_after_resize
                        || self.windows[slot].as_ref().is_some_and(|v| {
                            v.resized_frames >= 3 && v.gpu.window.inner_size() == RESIZED
                        }))
                    && self.windows[slot].as_ref().is_some_and(|view| {
                        match &view.commands {
                            // Capture after the last command, not during it. Let the
                            // HUD settle its layout even on a zero-command restore.
                            Some(commands) => commands.len() == 0 && view.frames >= 6,
                            None => self.config.replica_stdio || view.frames >= 6,
                        }
                    });
                let shot_path = want_shot
                    .then_some(self.config.screenshot.as_deref())
                    .flatten();
                let step = self.windows[slot]
                    .as_mut()
                    .map(|view| view.draw(shot_path))
                    .transpose()
                    .and_then(|presented| {
                        if want_shot && presented == Some(true) {
                            self.screenshot_captured = true;
                            self.copied_surface = self.windows[slot]
                                .as_ref()
                                .is_some_and(|v| v.gpu.can_copy_surface());
                        }
                        if let Some(mode) = self.config.measure {
                            self.measure_step(event, mode)
                        } else {
                            self.smoke_step(event)
                        }
                    });
                if let Err(error) = step {
                    self.stop_with_error(event, error);
                }
            }
            _ => {}
        }
    }

    fn device_event(&mut self, _: &ActiveEventLoop, _: DeviceId, event: DeviceEvent) {
        if let DeviceEvent::MouseMotion { delta: (dx, dy) } = event
            && let Some(slot) = self.focused()
            && let Some(view) = self.windows[slot].as_mut()
        {
            view.input.raw_motion(dx, dy);
        }
    }

    fn about_to_wait(&mut self, event: &ActiveEventLoop) {
        if crate::dev::cancellation_requested() || self.stop_file.is_file() {
            self.stopped_by = if self.stop_file.is_file() {
                "loop-stop".to_string()
            } else {
                "ctrl-c".to_string()
            };
            // Leave every viewport for the checked post-loop join. Taking a
            // slot here would hide a failed GPU join or supervisor drain.
            event.exit();
            return;
        }
        // Redraw can be suspended while minimized. A stalled parent or an
        // unpresentable snapshot must still release the foreground instance.
        if self.config.replica_stdio
            && let Err(error) = self
                .windows
                .iter()
                .flatten()
                .filter_map(|view| view.link.as_ref())
                .try_for_each(|link| link.check_lease())
        {
            self.stop_with_error(event, error);
            return;
        }
        let now = Instant::now();
        if self.config.measure.is_some() {
            for view in self.windows.iter().flatten() {
                view.gpu.window.request_redraw();
            }
            event.set_control_flow(ControlFlow::Poll);
            return;
        }
        if let Some(recorder) = &self.recorder
            && let Err(error) = recorder.check()
        {
            self.stop_with_error(event, error);
            return;
        }
        if let Some(due) = self.recorder.as_ref().and_then(|r| r.scheduled_input()) {
            if now >= due {
                for view in self.windows.iter().flatten() {
                    view.gpu.window.request_redraw();
                }
            }
            event.set_control_flow(ControlFlow::WaitUntil(if now >= due {
                now + Duration::from_millis(1)
            } else {
                due
            }));
            return;
        }
        if now >= self.next_redraw {
            for view in self.windows.iter().flatten() {
                view.gpu.window.request_redraw();
            }
            self.next_redraw = now + Duration::from_millis(8);
        }
        event.set_control_flow(ControlFlow::WaitUntil(self.next_redraw));
    }
}
