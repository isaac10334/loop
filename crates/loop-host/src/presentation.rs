//! Windows UI-thread owner for a linked application's resident RGBA8 output.
//! The swapchain follows physical window size; the reviewed output and frame
//! dimensions stay fixed. No pixel readback or guest access to window handles.

mod gamepads;
mod input;
mod live;
mod replacement;
pub use live::{Development, EditEvent};
pub use replacement::{Replacement, Transition};
mod surface;
mod timing;

pub use crate::runtime::graphics::Distribution;
use crate::{
    profile::Linked,
    runtime::{Grants, Instance},
};
use anyhow::{Context, Result, ensure};
use input::Controls;
use serde::Serialize;
use std::time::{Duration, Instant};
use surface::View;
use timing::{Cadence, Frame, Timing};
use winit::{
    application::ApplicationHandler,
    dpi::PhysicalSize,
    event::{DeviceEvent, DeviceId, WindowEvent},
    event_loop::{ActiveEventLoop, ControlFlow, EventLoop},
    platform::windows::EventLoopBuilderExtWindows,
    window::WindowId,
};

/// Trusted caller policy, never read from a guest or a profile.
pub struct Options {
    pub title: String,
    /// Initial client area in physical pixels.
    pub size: [u32; 2],
    /// Total presents including warmup; `None` runs until closed or cancelled.
    pub max_frames: Option<u64>,
    pub target_hz: u32,
    pub warmup_frames: u64,
    /// Diagnostic only: synchronously read the resident output before every Nth
    /// present, including warmup. The ordinary path performs no capture.
    pub capture_every: Option<u64>,
    /// Optional asynchronous Program v1 pass counters on a fixed instance.
    pub gpu_timing: bool,
    /// Requires at least three finite frames. After the first, request an OS
    /// resize and inject ArrowRight + center pointer for one frame. This does
    /// not simulate OS events or contribute to OS input latency samples.
    pub scripted: bool,
    /// Fixed keyboard snapshots instead of live device input. Requires a matching finite limit.
    pub schedule: Option<crate::runtime::schedule::Schedule>,
    /// Application-defined data delivered only on the first guest frame.
    pub checkpoint: Option<Vec<u8>>,
    /// Fast, monotonic predicate polled on the UI thread, including when idle
    /// and before guest command commit. Cannot preempt a driver or guest call.
    pub cancelled: Option<Box<dyn Fn() -> bool>>,
    /// Optional, explicitly authorized development session. Never inferred from the bundle.
    pub development: Option<Development>,
    /// Separate root Component development mode. Never accepts production saves.
    pub replacement: Option<Replacement>,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            title: "Loop".into(),
            size: [960, 540],
            max_frames: None,
            target_hz: 120,
            warmup_frames: 0,
            capture_every: None,
            gpu_timing: false,
            scripted: false,
            schedule: None,
            checkpoint: None,
            cancelled: None,
            development: None,
            replacement: None,
        }
    }
}

impl Options {
    fn validate(&self) -> Result<()> {
        ensure!(
            !self.gpu_timing
                || (self.capture_every.is_none()
                    && self.development.is_none()
                    && self.replacement.is_none()),
            "E_GPU_TIMING: requires fixed program without capture"
        );
        ensure!(
            self.replacement.is_none() || (self.development.is_none() && self.checkpoint.is_none()),
            "E_DEV_EXCLUSIVE"
        );
        ensure!(
            self.size.iter().all(|side| (1..=16384).contains(side)),
            "invalid initial size"
        );
        ensure!((1..=1000).contains(&self.target_hz), "invalid target Hz");
        ensure!(
            self.capture_every
                .is_none_or(|n| n > 0 && self.max_frames.is_none_or(|limit| n <= limit)),
            "capture interval must be positive and within the frame budget"
        );
        ensure!(
            self.max_frames.is_none_or(|n| n > self.warmup_frames),
            "require a frame after warmup"
        );
        if let Some(schedule) = &self.schedule {
            ensure!(
                Some(schedule.frames()) == self.max_frames
                    && !self.scripted
                    && self.development.is_none()
                    && self.replacement.is_none(),
                "E_INPUT_SCHEDULE: requires a fixed instance and matching frame limit"
            );
        }
        ensure!(
            !self.scripted || matches!(self.max_frames, Some(3..)),
            "script requires at least three finite frames"
        );
        ensure!(
            self.checkpoint
                .as_ref()
                .is_none_or(|b| b.len() <= 256 << 10),
            "E_FRAME_INPUT: checkpoint too large"
        );
        Ok(())
    }

    fn measurement_frames(&self) -> Result<u64> {
        let frames = self.max_frames.unwrap_or_default();
        ensure!(
            (2..=16_384).contains(&frames)
                && self.schedule.is_some()
                && self.capture_every.is_none()
                && self.warmup_frames == 0,
            "E_PRESENT_MEASUREMENT: require 2..16384 scheduled frames without capture or warmup"
        );
        Ok(frames)
    }

    fn cancelled(&self) -> bool {
        self.cancelled.as_ref().is_some_and(|f| f())
    }
}

/// Only gpu_timing.pipelines uses GPU timestamps. No field proves scanout.
/// Distributions, misses and gpu_timing exclude warmup. Other counters include it.
#[derive(Default, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub adapter: String,
    pub output_size: [u32; 2],
    pub surface_size: [u32; 2],
    pub target_hz: u32,
    pub warmup_frames: u64,
    /// Guest program counters only, excluding host blits.
    pub gpu: crate::runtime::graphics::Stats,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gpu_timing: Option<crate::runtime::graphics::GpuTiming>,
    /// Successful FIFO queue.present calls, not confirmed displays.
    pub presented: u64,
    pub skipped: u64,
    /// Changes in size between actually presented frames.
    pub resizes: u64,
    pub input_events: u64,
    pub scripted_inputs: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_trace: Option<crate::runtime::schedule::Delivery>,
    pub interval_us: Distribution,
    /// Absolute deviation of each measured interval from the target period.
    pub jitter_us: Distribution,
    /// How late redraw began relative to the scheduled start (not just timer latency).
    pub start_late_us: Distribution,
    /// Present returns after their slot's absolute end. Unlike interval overruns,
    /// this tests whether the work fit the schedule, not just inter-frame jitter.
    pub scheduled_misses: u64,
    /// Whole elapsed slots bypassed instead of issuing catch-up draws after stalls.
    pub skipped_slots: u64,
    pub captures: u64,
    pub capture_us: Distribution,
    /// SHA-256 of the last captured packed RGBA8 output, hashed after the loop.
    pub last_capture_sha256: Option<String>,
    /// Number of present-to-present intervals strictly greater than 1/target_hz.
    pub missed_deadlines: u64,
    /// Longest consecutive run of missed deadlines across all measured frames.
    pub longest_miss_streak: u64,
    pub acquire_us: Distribution,
    /// After acquisition through queue.present, including any blocking waits.
    pub frame_cpu_us: Distribution,
    /// Oldest pending OS input callback to the corresponding queue.present.
    pub input_to_present_us: Distribution,
    pub startup_us: u64,
    pub teardown_us: u64,
    /// `closed`, `cancelled`, `revoked` (development only) or `frame-limit`.
    pub exit: &'static str,
    /// Opaque guest data. Persistence and trust decisions remain with the caller.
    pub last_response: Vec<u8>,
}

/// Run one winit event loop on the calling Windows UI thread (once per
/// process). Keep this thread available for callbacks until `run` returns.
/// `keys` contains held physical winit codes (`KeyA`, `ArrowLeft`, `Space`,
/// etc.) and `MouseLeft`/`MouseMiddle`/`MouseRight`; quick taps last one frame.
/// Pointer coordinates are output pixels from top left. Elapsed time starts at
/// the first acquired frame unless a fixed keyboard schedule supplies tick time.
/// Device/surface loss and guest errors terminate the session. Restart in a
/// fresh process and never replay an uncertain submission.
pub fn run(
    linked: &Linked,
    approved_sha256: &str,
    grants: Grants,
    options: Options,
) -> Result<Report> {
    run_inner(linked, approved_sha256, grants, options, None).map(|(report, _)| report)
}

/// Like [run], requesting the approved program's physical output dimensions.
/// Requires 2..=16,384 scheduled frames without capture or warmup. Returns
/// chronological nanoseconds between successive queue.present returns, not
/// scanout timestamps. Rejects incomplete runs. Check the actual surface size
/// and resize count in the report before comparing different runs.
pub fn measure(
    linked: &Linked,
    approved_sha256: &str,
    grants: Grants,
    options: Options,
) -> Result<(Report, Vec<u64>)> {
    let frames = options.measurement_frames()?;
    let (report, intervals) = run_inner(linked, approved_sha256, grants, options, Some(frames))?;
    ensure!(
        report.exit == "frame-limit"
            && report.presented == frames
            && intervals.len() as u64 == frames - 1,
        "E_PRESENT_MEASUREMENT: incomplete presentation series"
    );
    Ok((report, intervals))
}

fn run_inner(
    linked: &Linked,
    approved_sha256: &str,
    grants: Grants,
    mut options: Options,
    measure_frames: Option<u64>,
) -> Result<(Report, Vec<u64>)> {
    let start = Instant::now();
    options.validate()?;
    ensure!(
        options.schedule.is_none() || (grants.pointer.is_none() && grants.controllers.is_none()),
        "E_INPUT_SCHEDULE: live device grants forbidden"
    );
    Instance::check_grants(linked, approved_sha256, &grants)?;
    let program = linked
        .program()
        .context("presentation requires a GPU program")?;
    let mut timing = Timing::default();
    if let Some(frames) = measure_frames {
        let output: crate::runtime::graphics::Program = serde_json::from_slice(program)?;
        options.size = [output.width, output.height];
        // The finite frame limit stops the event loop after exactly this many intervals.
        timing.intervals_ns = Some(Vec::with_capacity((frames - 1) as usize));
    }
    let event_loop = EventLoop::builder().with_any_thread(true).build()?;
    let mut app = App {
        replacement: options
            .replacement
            .take()
            .map(|policy| replacement::Session::new(linked, grants.clone(), policy))
            .transpose()?,
        live: options
            .development
            .take()
            .map(|policy| live::Session::new(linked, policy))
            .transpose()?,
        linked,
        approved: approved_sha256,
        grants: Some(grants),
        clock: Cadence::new(start, options.target_hz),
        report: Report {
            target_hz: options.target_hz,
            ..Report::default()
        },
        options,
        start,
        capture: None,
        epoch: None,
        view: None,
        outcome: None,
        controls: Controls::default(),
        timing,
    };
    event_loop.run_app(&mut app)?;
    app.report.exit = app.outcome.take().context("unexpected event loop exit")??;
    app.report.input_trace = app
        .options
        .schedule
        .take()
        .map(|s| s.delivery(app.report.presented));
    app.report.input_events = app.controls.events;
    app.report.last_capture_sha256 = app.capture.as_deref().map(crate::profile::digest);
    let intervals = app.timing.intervals_ns.take().unwrap_or_default();
    std::mem::take(&mut app.timing).finish(&mut app.report);
    Ok((std::mem::take(&mut app.report), intervals))
}

struct App<'a> {
    live: Option<live::Session>,
    replacement: Option<replacement::Session>,
    linked: &'a Linked,
    approved: &'a str,
    grants: Option<Grants>,
    options: Options,
    start: Instant,
    clock: Cadence,
    epoch: Option<Instant>,
    capture: Option<Vec<u8>>,
    view: Option<View>,
    outcome: Option<Result<&'static str>>,
    controls: Controls,
    timing: Timing,
    report: Report,
}

// The event loop can fail before exiting() runs. Release before dropping
// the window even on an early return or unwinding host callback.
impl Drop for App<'_> {
    fn drop(&mut self) {
        if let Some(view) = &self.view {
            let _ = self.controls.reset(&view.window);
        }
    }
}

impl App<'_> {
    fn stop(&mut self, event_loop: &ActiveEventLoop, outcome: Result<&'static str>) {
        let release = self
            .view
            .as_ref()
            .map(|v| self.controls.reset(&v.window))
            .transpose();
        self.outcome
            .get_or_insert(outcome.and_then(|reason| release.map(|_| reason)));
        event_loop.exit();
    }

    fn open(&mut self, event_loop: &ActiveEventLoop, grants: Grants) -> Result<()> {
        let view = View::open(
            event_loop,
            self.linked,
            self.approved,
            grants,
            &self.options,
        )?;
        self.controls.set_enabled(view.instance.pointer_policy().0);
        let input = view.instance.input();
        self.report.output_size = [input.width, input.height];
        self.report.adapter = view
            .instance
            .graphics()
            .context("missing GPU session")?
            .adapter()
            .to_owned();
        self.view = Some(view);
        let ready = Instant::now();
        self.report.startup_us = (ready - self.start).as_micros() as u64;
        self.start = ready;
        self.clock = Cadence::new(ready, self.options.target_hz);
        Ok(())
    }

    fn redraw(&mut self) -> Result<Option<&'static str>> {
        let view = self.view.as_mut().context("missing presentation view")?;
        let start = Instant::now();
        if start < self.clock.due() {
            return Ok(None);
        }
        let size = view.window.inner_size();
        let Some(frame) = view.acquire(size)? else {
            self.report.skipped += 1;
            self.report.skipped_slots += self.clock.advance(Instant::now());
            return Ok(None);
        };
        let acquired = Instant::now();
        let warmup = self.report.presented < self.options.warmup_frames;
        if self.options.gpu_timing {
            view.instance.graphics_mut()?.measure_frame(!warmup);
        }
        if let Some(live) = &mut self.live
            && !live.boundary(&mut view.instance)?
        {
            return Ok(Some("revoked"));
        }
        let mut input = view.instance.input();
        input.elapsed_us = (acquired - *self.epoch.get_or_insert(acquired)).as_micros() as u64;
        input.checkpoint = self.options.checkpoint.take();
        let mut event = if let Some(schedule) = &self.options.schedule {
            schedule.apply(&mut input)?;
            None
        } else {
            self.controls.sample(&mut input, size)
        };
        let owner = view.instance.cancellation();
        let (enabled, approved) = view.instance.pointer_policy();
        let snapshot = (enabled && self.options.schedule.is_none())
            .then(|| self.controls.snapshot(approved && !self.options.scripted));
        if self
            .replacement
            .as_mut()
            .is_some_and(|session| !session.authorized())
        {
            return Ok(Some("revoked"));
        }
        let controllers = self.controls.controllers(
            view.instance.controllers_approved()
                && !self.options.scripted
                && !self.options.cancelled(),
            &view.window,
        );
        if self.options.scripted && self.report.presented == 1 {
            if !input.keys.iter().any(|key| key == "ArrowRight") {
                input.keys.push("ArrowRight".into());
            }
            input.pointer = Some((input.width as f32 / 2.0, input.height as f32 / 2.0));
            self.report.scripted_inputs += 1;
            event = None;
        }
        // Distinguish cancellation actually observed by the runtime from a
        // concurrent signal arriving after an unrelated guest or GPU failure.
        let cancelled = std::cell::Cell::new(false);
        let stopping = || {
            cancelled.set(self.options.cancelled());
            cancelled.get()
        };
        let result = if let Some(session) = &mut self.replacement {
            session.frame(
                view,
                &input,
                snapshot,
                controllers,
                &self.report.last_response,
                stopping,
            )
        } else {
            view.instance
                .frame_with_devices(&input, snapshot, controllers, stopping)
        };
        self.report.last_response = match result {
            Ok(response) => response,
            Err(_) if cancelled.get() => return Ok(Some("cancelled")),
            Err(error) => return Err(error),
        };
        if !owner.belongs_to(&view.instance) {
            // No press or lock may cross a successful swap, including rollback.
            self.controls.reset(&view.window)?;
            self.controls.set_enabled(view.instance.pointer_policy().0);
        } else if enabled && self.options.schedule.is_none() {
            if stopping() || owner.retired() {
                return Ok(Some("cancelled"));
            }
            view.check()?;
            self.controls
                .apply(&view.window, view.instance.take_pointer_request())?;
        }
        let capture = if self
            .options
            .capture_every
            .is_some_and(|n| (self.report.presented + 1).is_multiple_of(n))
        {
            let before = Instant::now();
            self.capture = Some(view.instance.capture()?);
            self.report.captures += 1;
            Some(before.elapsed())
        } else {
            None
        };
        view.present(frame, self.options.gpu_timing && !warmup)?;
        let now = Instant::now();
        self.timing.record(
            &self.clock,
            Frame {
                start,
                acquired,
                presented: now,
                event,
                capture,
            },
            warmup,
        );
        self.report.skipped_slots += self.clock.advance(now);
        self.report.warmup_frames += u64::from(warmup);
        if self.report.presented > 0 && self.report.surface_size != [size.width, size.height] {
            self.report.resizes += 1;
        }
        self.report.surface_size = [size.width, size.height];
        self.report.presented += 1;
        if let Some(session) = &mut self.replacement {
            session.presented(view, self.report.presented, now)?;
        }
        if let Some(live) = &mut self.live {
            live.presented(self.report.presented, now, &mut view.instance)?;
        }
        if self.options.scripted && self.report.presented == 1 {
            let width = if size.width > 400 {
                size.width - 64
            } else {
                size.width + 64
            };
            let _ = view
                .window
                .request_inner_size(PhysicalSize::new(width, size.height));
        }
        if Some(self.report.presented) == self.options.max_frames {
            ensure!(
                !self.options.scripted || self.report.resizes > 0,
                "script did not present a resized surface"
            );
            return Ok(Some("frame-limit"));
        }
        Ok(None)
    }
}

impl ApplicationHandler for App<'_> {
    fn resumed(&mut self, event_loop: &ActiveEventLoop) {
        if let Some(grants) = self.grants.take()
            && let Err(error) = self.open(event_loop, grants)
        {
            self.stop(event_loop, Err(error));
        }
    }

    fn window_event(&mut self, event_loop: &ActiveEventLoop, id: WindowId, event: WindowEvent) {
        if self.outcome.is_some() || self.view.as_ref().is_none_or(|v| v.window.id() != id) {
            return;
        }
        match event {
            WindowEvent::CloseRequested | WindowEvent::Destroyed => {
                self.stop(event_loop, Ok("closed"))
            }
            WindowEvent::RedrawRequested => match self.redraw() {
                Ok(None) => (),
                Ok(Some(reason)) => self.stop(event_loop, Ok(reason)),
                Err(error) => self.stop(event_loop, Err(error)),
            },
            _ if self.options.schedule.is_some() => {}
            _ => {
                if let Some(view) = &self.view
                    && let Err(error) = self.controls.event(&event, &view.window)
                {
                    self.stop(event_loop, Err(error));
                }
            }
        }
    }

    fn device_event(&mut self, event_loop: &ActiveEventLoop, _: DeviceId, event: DeviceEvent) {
        if self.outcome.is_some() || self.options.schedule.is_some() {
            return;
        }
        match event {
            DeviceEvent::MouseMotion { delta } => self.controls.motion(delta),
            DeviceEvent::Removed => {
                if let Some(view) = &self.view
                    && view.instance.pointer_policy().0
                    && let Err(error) = self.controls.release_pointer(&view.window)
                {
                    self.stop(event_loop, Err(error));
                }
            }
            _ => {}
        }
    }

    fn about_to_wait(&mut self, event_loop: &ActiveEventLoop) {
        if self.outcome.is_some() {
            return;
        }
        let Some(view) = &self.view else { return };
        if self.options.cancelled() {
            return self.stop(event_loop, Ok("cancelled"));
        }
        if self.live.as_mut().is_some_and(live::Session::revoked)
            || self.replacement.as_mut().is_some_and(|r| !r.authorized())
        {
            return self.stop(event_loop, Ok("revoked"));
        }
        if let Err(error) = view.check() {
            return self.stop(event_loop, Err(error));
        }
        let now = Instant::now();
        let last = self.timing.last_present.unwrap_or(self.start);
        if self.options.max_frames.is_some() && now - last > Duration::from_secs(15) {
            return self.stop(
                event_loop,
                Err(anyhow::anyhow!("no presentation progress for 15 seconds")),
            );
        }
        let idle = now + Duration::from_millis(100);
        let wake = if view.window.is_minimized() == Some(true) {
            idle
        } else if now >= self.clock.due() {
            view.window.request_redraw();
            idle
        } else {
            self.clock.due().min(idle)
        };
        event_loop.set_control_flow(ControlFlow::WaitUntil(wake));
    }

    fn exiting(&mut self, _: &ActiveEventLoop) {
        if let Some(mut view) = self.view.take() {
            let start = Instant::now();
            if let Err(error) = self.controls.reset(&view.window) {
                self.outcome = Some(Err(error));
            }
            view.instance.cancellation().revoke();
            drop(self.live.take());
            drop(self.replacement.take());
            if let Some(graphics) = view.instance.graphics() {
                self.report.gpu = graphics.stats();
            }
            if let Err(error) = view.drain()
                && !matches!(self.outcome, Some(Err(_)))
            {
                self.outcome = Some(Err(error));
            }
            match view.instance.finish_gpu_timing() {
                Ok(timing) => self.report.gpu_timing = timing,
                Err(error) if !matches!(self.outcome, Some(Err(_))) => {
                    self.outcome = Some(Err(error))
                }
                Err(_) => {}
            }
            drop(view);
            self.report.teardown_us = start.elapsed().as_micros() as u64;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn schedule_requires_matching_limit_and_excludes_surface_probe() {
        let mut options = Options {
            schedule: Some(
                crate::runtime::schedule::Schedule::new(3, [(0, "A".into())], None).unwrap(),
            ),
            ..Default::default()
        };
        assert!(options.validate().is_err());
        options.max_frames = Some(4);
        assert!(options.validate().is_err());
        options.max_frames = Some(3);
        assert!(options.validate().is_ok());
        options.scripted = true;
        assert!(options.validate().is_err());
    }

    #[test]
    fn measure_presentation_requires_a_bounded_schedule_and_no_capture() {
        let mut options = Options {
            max_frames: Some(3),
            ..Default::default()
        };
        assert!(options.measurement_frames().is_err());
        for frames in [1, 2, 16_384, 16_385] {
            options.max_frames = Some(frames);
            options.schedule = Some(
                crate::runtime::schedule::Schedule::new(frames, [(0, "A".into())], None).unwrap(),
            );
            assert_eq!(
                options.measurement_frames().is_ok(),
                matches!(frames, 2 | 16_384)
            );
        }
        options.max_frames = Some(3);
        options.schedule =
            Some(crate::runtime::schedule::Schedule::new(3, [(0, "A".into())], None).unwrap());
        options.capture_every = Some(1);
        assert!(options.measurement_frames().is_err());
        options.capture_every = None;
        options.warmup_frames = 1;
        assert!(options.measurement_frames().is_err());
    }

    #[test]
    fn validate_finite_script_and_frame_budget_before_startup() {
        let mut options = Options {
            scripted: true,
            ..Options::default()
        };
        assert!(options.validate().is_err());
        options.max_frames = Some(2);
        assert!(options.validate().is_err());
        options.max_frames = Some(3);
        assert!(options.validate().is_ok());
        for n in [0, 4] {
            options.capture_every = Some(n);
            assert!(options.validate().is_err());
        }
        options.capture_every = Some(3);
        assert!(options.validate().is_ok());
        options.gpu_timing = true;
        assert!(options.validate().is_err());
        options.capture_every = None;
        assert!(options.validate().is_ok());
        options.warmup_frames = 3;
        assert!(options.validate().is_err());
    }
}
