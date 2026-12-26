//! Real-window lifecycle fixture. `--smoke` does not inject OS input.
#[path = "../../../crates/loop-replay/src/game_host/gpu_buffer.rs"]
mod gpu_buffer;
#[path = "../../../crates/loop-replay/src/game_host/hud_gpu.rs"]
mod hud_gpu;
mod input;
mod presentation;
mod semantic_hud;
#[path = "../../../crates/loop-replay/src/game_host/window_metrics.rs"]
mod window_metrics;
mod workload;

use anyhow::{Context, Result, ensure};
use input::Input;
use presentation::{Frame, Presentation};
use semantic_hud::{Action, Hud};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use windows_wgpu_workload::{
    Brush, Command, FIXTURE_BRUSH, FIXTURE_BRUSH_SHA256, FIXTURE_TRACE, PinnedBrush, Scene, sha256,
    trace,
};
use winit::{
    application::ApplicationHandler,
    dpi::{PhysicalPosition, PhysicalSize},
    event::{DeviceEvent, DeviceId, ElementState, MouseButton, WindowEvent},
    event_loop::{ActiveEventLoop, ControlFlow, EventLoop},
    keyboard::{KeyCode, PhysicalKey},
    window::{CursorGrabMode, Fullscreen, Window, WindowId},
};

const INITIAL: PhysicalSize<u32> = PhysicalSize::new(960, 540);
const RESIZED: PhysicalSize<u32> = PhysicalSize::new(800, 480);
const BENCHMARK_SIZE: PhysicalSize<u32> = PhysicalSize::new(1920, 1080);

fn main() -> Result<()> {
    let mut args = std::env::args_os().skip(1);
    let smoke = match args.next().as_deref().and_then(|arg| arg.to_str()) {
        None => false,
        Some("--smoke") => true,
        Some("--measure") => {
            return run(
                false,
                Some(match args.next().as_deref().and_then(|arg| arg.to_str()) {
                    Some("direct") if args.next().is_none() => Measure::Direct,
                    Some("hud") if args.next().is_none() => Measure::Hud,
                    _ => anyhow::bail!("usage: windows-wgpu-native --measure direct|hud"),
                }),
            );
        }
        _ => anyhow::bail!("usage: windows-wgpu-native [--smoke | --measure direct|hud]"),
    };
    ensure!(
        args.next().is_none(),
        "usage: windows-wgpu-native [--smoke]"
    );
    run(smoke, None)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Measure {
    Direct,
    Hud,
}

fn run(smoke: bool, measure: Option<Measure>) -> Result<()> {
    let brush = PinnedBrush::read(FIXTURE_BRUSH, FIXTURE_BRUSH_SHA256)?.brush;
    let commands = smoke.then(|| trace(FIXTURE_TRACE)).transpose()?;
    let loop_ = EventLoop::new()?;
    let gpu = wgpu::Instance::new(wgpu::InstanceDescriptor {
        backends: wgpu::Backends::VULKAN,
        ..wgpu::InstanceDescriptor::new_without_display_handle()
    });
    let mut app = App {
        gpu,
        windows: [None, None],
        started: false,
        brush,
        commands,
        next_redraw: Instant::now(),
        failure: None,
        smoke: smoke.then(Smoke::new),
        measure,
        measured: false,
        measure_deadline: Instant::now() + Duration::from_secs(45),
    };
    loop_.run_app(&mut app)?;
    if let Some(error) = app.failure {
        return Err(error);
    }
    ensure!(
        app.smoke.is_none_or(|smoke| smoke.stage == Stage::Passed),
        "smoke stopped before all assertions passed"
    );
    ensure!(
        measure.is_none() || app.measured,
        "benchmark closed before collecting all frames"
    );
    Ok(())
}

struct App {
    gpu: wgpu::Instance,
    windows: [Option<Viewport>; 2],
    started: bool,
    brush: Brush,
    commands: Option<Vec<Command>>,
    next_redraw: Instant,
    failure: Option<anyhow::Error>,
    smoke: Option<Smoke>,
    measure: Option<Measure>,
    measured: bool,
    measure_deadline: Instant,
}

struct Viewport {
    gpu: Presentation,
    input: Input,
    hud: Hud,
    with_hud: bool,
    interactive: bool,
    scene: Scene,
    brush: Brush,
    commands: Option<std::vec::IntoIter<Command>>,
    frames: u64,
    resized_frames: u64,
}

impl Viewport {
    fn update_title(&self) {
        self.gpu.window.set_title(if self.scene.paused() {
            "Loop native viewport fixture — paused"
        } else {
            "Loop native viewport fixture — right click to capture, Escape to release"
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
            }
            Err(error) => eprintln!("pointer capture unavailable: {error}"),
        }
    }

    fn draw(&mut self) -> Result<()> {
        let start = Instant::now();
        let command = match &mut self.commands {
            Some(commands) => commands.next(),
            None => {
                let (dx, _) = self.input.take_delta();
                let pointer = (dx * 2.).clamp(-1000., 1000.) as i32;
                let step = if self.input.held(KeyCode::KeyW) {
                    45
                } else {
                    15
                };
                Some(Command::Advance(step + pointer))
            }
        };
        if let Some(command) = command {
            self.scene.apply(self.brush, command)?;
        }
        if self.with_hud {
            self.hud.update(
                self.scene.time(),
                self.scene.paused(),
                self.interactive && self.commands.is_none() && !self.input.is_captured(),
            )?;
        }
        let hud = &mut self.hud;
        if matches!(
            self.gpu
                .draw(self.scene.time(), start.elapsed(), |ctx| hud.show(ctx))?,
            Frame::Presented
        ) {
            let actions = if self.with_hud {
                self.hud.drain()?
            } else {
                Vec::new()
            };
            for action in actions {
                match action {
                    Action::ToggleMode => self.scene.set_paused(!self.scene.paused()),
                    Action::ShowDetails(value) => self.hud.details = value,
                }
            }
            self.frames += 1;
            if self.gpu.window.inner_size() == RESIZED {
                self.resized_frames += 1;
            }
        }
        Ok(())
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
            deadline: Instant::now() + Duration::from_secs(30),
        }
    }
}

impl App {
    fn open(&mut self, event: &ActiveEventLoop, slot: usize) -> Result<()> {
        ensure!(self.windows[slot].is_none(), "viewport slot is occupied");
        let mut attributes = Window::default_attributes()
            .with_title("Loop native viewport fixture")
            .with_inner_size(INITIAL)
            .with_position(PhysicalPosition::new(30 + slot as i32 * 970, 80));
        if self.measure.is_some() {
            attributes = attributes.with_fullscreen(Some(Fullscreen::Borderless(None)));
        }
        let window = event.create_window(attributes)?;
        let with_hud = self.measure != Some(Measure::Direct);
        let gpu = pollster::block_on(Presentation::new(
            &self.gpu,
            Arc::new(window),
            self.measure.is_some(),
            with_hud,
        ))?;
        println!(
            "viewport={} adapter={} client={:?} scale={} mesh_bytes={}",
            slot,
            gpu.adapter,
            gpu.window.inner_size(),
            gpu.window.scale_factor(),
            workload::VERTEX_BYTES + workload::INDEX_BYTES
        );
        let view = Viewport {
            gpu,
            input: Input::default(),
            hud: Hud::default(),
            with_hud,
            interactive: self.measure.is_none() && self.smoke.is_none(),
            scene: Scene::default(),
            brush: self.brush,
            commands: self.commands.clone().map(Vec::into_iter),
            frames: 0,
            resized_frames: 0,
        };
        view.update_title();
        view.gpu.window.request_redraw();
        self.windows[slot] = Some(view);
        Ok(())
    }

    fn close(&mut self, slot: usize) -> Result<()> {
        if let Some(mut view) = self.windows[slot].take() {
            view.release();
            view.gpu
                .join()
                .with_context(|| format!("stop viewport {slot}"))?;
            println!("viewport={slot} joined frames={}", view.frames);
        }
        Ok(())
    }

    fn stop(&mut self, event: &ActiveEventLoop, reason: anyhow::Error) {
        if self.failure.is_none() {
            self.failure = Some(reason);
        }
        event.exit();
    }

    fn measure_step(&mut self, event: &ActiveEventLoop, mode: Measure) -> Result<()> {
        ensure!(
            Instant::now() < self.measure_deadline,
            "timed out collecting 1920x1080 presentations; use a 1080p display and keep the window visible"
        );
        let view = self.windows[0]
            .as_ref()
            .context("benchmark viewport closed")?;
        if let Some(report) = view.gpu.report_if_finished()? {
            println!(
                "{}",
                serde_json::json!({
                    "mode": if mode == Measure::Direct { "direct" } else { "hud" },
                    "adapter": view.gpu.adapter, "resolution": [BENCHMARK_SIZE.width, BENCHMARK_SIZE.height],
                    "monitorRefreshMilliHz": view.gpu.window.current_monitor().and_then(|m| m.refresh_rate_millihertz()),
                    "scale":view.gpu.window.scale_factor(), "presentMode":"fifo", "timing":report,
                    "meshBytes": workload::VERTEX_BYTES + workload::INDEX_BYTES,
                    "sceneUploadBytesPerFrame": workload::UPDATE_BYTES
                })
            );
            self.measured = true;
            event.exit();
        } else {
            view.gpu.window.request_redraw();
            event.set_control_flow(ControlFlow::Poll);
        }
        Ok(())
    }

    fn smoke_step(&mut self, event: &ActiveEventLoop) -> Result<()> {
        let Some(smoke) = &self.smoke else {
            return Ok(());
        };
        ensure!(
            Instant::now() < smoke.deadline,
            "timed out awaiting real window frames/resize"
        );
        let frames = |i: usize| -> u64 { self.windows[i].as_ref().map_or(0, |w| w.frames) };
        let stage = match smoke.stage {
            Stage::Warmup if frames(0) >= 3 && frames(1) >= 3 => {
                if let Some(view) = self.windows[0].as_mut()
                    && let Some(size) = view.gpu.window.request_inner_size(RESIZED)
                {
                    view.gpu.resize(size);
                }
                Stage::Resize
            }
            Stage::Resize
                if self.windows[0]
                    .as_ref()
                    .is_some_and(|w| w.resized_frames >= 3) =>
            {
                println!(
                    "viewport=0 presented at resized physical size {}x{}",
                    RESIZED.width, RESIZED.height
                );
                let view = self.windows[0]
                    .as_ref()
                    .context("missing replay viewport")?;
                ensure!(
                    view.gpu.drew_hud(),
                    "native presentation did not draw HUD geometry"
                );
                ensure!(
                    view.commands
                        .as_ref()
                        .is_some_and(|commands| commands.len() == 0),
                    "viewport did not consume the trace"
                );
                println!(
                    "{}",
                    serde_json::json!({
                        "kind": "nativeReplay", "scene": view.scene,
                        "brushSha256": FIXTURE_BRUSH_SHA256, "traceSha256": sha256(FIXTURE_TRACE)
                    })
                );
                let after = frames(1);
                self.close(0)?;
                Stage::Sibling { after }
            }
            Stage::Sibling { after } if frames(1) >= after + 8 => {
                println!("viewport=1 presented 8 additional frames after sibling joined");
                self.open(event, 0)?;
                Stage::Restart
            }
            Stage::Restart if frames(0) >= 3 => {
                self.close(0)?;
                self.close(1)?;
                println!(
                    "PASS: real Windows presentation, resize, independent disposal, and restart"
                );
                event.exit();
                Stage::Passed
            }
            stage => stage,
        };
        self.smoke.as_mut().unwrap().stage = stage;
        Ok(())
    }
}

impl ApplicationHandler for App {
    fn resumed(&mut self, event: &ActiveEventLoop) {
        if self.started {
            return;
        }
        self.started = true;
        let result = self.open(event, 0).and_then(|()| {
            if self.smoke.is_some() {
                self.open(event, 1)
            } else {
                Ok(())
            }
        });
        if let Err(error) = result {
            self.stop(event, error);
        }
    }

    fn window_event(&mut self, event: &ActiveEventLoop, id: WindowId, change: WindowEvent) {
        let Some(slot) = self
            .windows
            .iter()
            .position(|slot| slot.as_ref().is_some_and(|w| w.gpu.window.id() == id))
        else {
            return;
        };
        let view = self.windows[slot].as_mut().unwrap();
        let hud_consumed = view.gpu.hud_event(&change);
        match change {
            WindowEvent::CloseRequested => {
                if let Err(error) = self.close(slot) {
                    self.stop(event, error);
                }
                if self.windows.iter().all(Option::is_none) {
                    event.exit();
                }
            }
            WindowEvent::Resized(size) => view.gpu.resize(size),
            WindowEvent::Focused(focus) => {
                if !focus {
                    view.release();
                }
                view.input.focus(focus);
            }
            WindowEvent::KeyboardInput {
                event: key,
                is_synthetic: false,
                ..
            } if view.interactive => {
                if let PhysicalKey::Code(code) = key.physical_key {
                    let pressed = key.state == ElementState::Pressed;
                    if !pressed || !hud_consumed || view.input.is_captured() {
                        view.input.key(code, pressed);
                    }
                    if pressed && !key.repeat && code == KeyCode::Escape {
                        view.release();
                    }
                }
            }
            WindowEvent::MouseInput {
                state: ElementState::Pressed,
                button: MouseButton::Right,
                ..
            } if view.interactive && !hud_consumed => view.capture(),
            WindowEvent::RedrawRequested => {
                if self.measure.is_some() && view.gpu.window.inner_size() != BENCHMARK_SIZE {
                    return;
                }
                if let Err(error) = view.draw() {
                    self.stop(event, error);
                }
            }
            _ => {}
        }
    }

    fn device_event(&mut self, _: &ActiveEventLoop, _: DeviceId, event: DeviceEvent) {
        if let DeviceEvent::MouseMotion { delta: (dx, dy) } = event {
            for view in self.windows.iter_mut().flatten() {
                view.input.raw_motion(dx, dy);
            }
        }
    }

    fn about_to_wait(&mut self, event: &ActiveEventLoop) {
        if self.failure.is_some() {
            return;
        }
        if let Some(mode) = self.measure {
            if let Err(error) = self.measure_step(event, mode) {
                self.stop(event, error);
            }
            return;
        }
        if let Err(error) = self.smoke_step(event) {
            self.stop(event, error);
            return;
        }
        let now = Instant::now();
        if now >= self.next_redraw {
            for view in self.windows.iter().flatten() {
                view.gpu.window.request_redraw();
            }
            // Avoid a redraw spin when the window is minimized or occluded.
            self.next_redraw = now + Duration::from_millis(8);
        }
        event.set_control_flow(ControlFlow::WaitUntil(self.next_redraw));
    }

    fn exiting(&mut self, _: &ActiveEventLoop) {
        for slot in 0..self.windows.len() {
            if let Err(error) = self.close(slot) {
                self.failure.get_or_insert(error);
            }
        }
    }
}
