//! Opt-in Windows qualification. No live device grants or desktop capture.
use super::super::*;
use crate::runtime::{
    graphics::Samples,
    schedule::Schedule,
    ticks::{
        Replay,
        tests::{World, trace},
    },
};
use winit::{
    platform::pump_events::EventLoopExtPumpEvents,
    raw_window_handle::{HasWindowHandle, RawWindowHandle},
};

#[derive(Default)]
struct Probe {
    view: Option<View>,
    closed: bool,
}

impl ApplicationHandler for Probe {
    fn resumed(&mut self, events: &ActiveEventLoop) {
        if self.view.is_none() {
            let linked = Linked::load(std::env::var("LOOP_VOLUME_PROFILE").unwrap()).unwrap();
            let pin = std::env::var("LOOP_VOLUME_SHA256").unwrap();
            let grants = Grants {
                gpu: Some("app".into()),
                ..Default::default()
            };
            Instance::check_grants(&linked, &pin, &grants).unwrap();
            let options = Options {
                title: "Loop cadence test".into(),
                size: [320, 180],
                // Use the same non-activating window as finite keyboard replay.
                schedule: Some(Schedule::new(1, [], None).unwrap()),
                max_frames: Some(1),
                ..Default::default()
            };
            self.view = Some(View::open(events, &linked, &pin, grants, &options).unwrap());
        }
    }

    fn window_event(&mut self, _: &ActiveEventLoop, _: WindowId, event: WindowEvent) {
        self.closed |= matches!(event, WindowEvent::CloseRequested | WindowEvent::Destroyed);
    }
}

fn minimize(view: &View, minimized: bool) -> Result<()> {
    // winit's SW_RESTORE would activate the window. Use only our own HWND.
    #[link(name = "user32")]
    unsafe extern "system" {
        fn ShowWindow(hwnd: isize, command: i32) -> i32;
    }
    let RawWindowHandle::Win32(handle) = view.window.window_handle()?.as_raw() else {
        unreachable!()
    };
    const SW_SHOWMINNOACTIVE: i32 = 7;
    const SW_SHOWNOACTIVATE: i32 = 4;
    // SAFETY: the borrowed window is alive and owned by this event-loop thread.
    unsafe {
        ShowWindow(
            handle.hwnd.get(),
            if minimized {
                SW_SHOWMINNOACTIVE
            } else {
                SW_SHOWNOACTIVATE
            },
        );
    }
    ensure!(view.window.is_minimized() == Some(minimized));
    Ok(())
}

#[test]
#[ignore = "opens a real Windows Vulkan window with an explicitly pinned volume profile"]
fn volume_tick_window() -> Result<()> {
    let mut events = EventLoop::builder().with_any_thread(true).build()?;
    let mut probe = Probe::default();
    let mut pump = |probe: &mut Probe, wait| -> Result<()> {
        events.pump_app_events(Some(wait), probe);
        ensure!(!probe.closed, "window closed");
        Ok(())
    };
    pump(&mut probe, Duration::ZERO)?;
    let view = probe.view.as_mut().context("no window")?;
    let warmup = Instant::now();
    view.instance.frame(&view.instance.input())?;
    let frame = view
        .acquire(view.window.inner_size())?
        .context("initial surface")?;
    view.present(frame, false)?;
    view.drain()?;
    println!("first frame and drain {:?}", warmup.elapsed());
    let mut controls = Controls::default();
    controls.set_enabled(true);
    for minimized in [true, false] {
        minimize(view, minimized)?;
        controls.reset(&view.window)?;
        controls.snapshot(false);
        controls.apply(&view.window, Some(true))?;
        assert!(matches!(
            controls.snapshot(true).capture,
            crate::runtime::pointer::Capture::Denied
        ));
    }
    let size = PhysicalSize::new(384, 216);
    let _ = view.window.request_inner_size(size);
    pump(&mut probe, Duration::from_millis(20))?;
    let view = probe.view.as_mut().unwrap();
    ensure!(view.window.inner_size() == size);
    // Complete the progressive volume before measuring.
    view.instance.frame(&view.instance.input())?;
    view.drain()?;
    let mut yaw = 0;
    let mut reference = None;
    for mode in [wgpu::PresentMode::Fifo, wgpu::PresentMode::Immediate] {
        if mode == wgpu::PresentMode::Immediate && !probe.view.as_ref().unwrap().immediate {
            println!("Immediate unsupported");
            continue;
        }
        let view = probe.view.as_mut().unwrap();
        view.config.present_mode = mode;
        view.reconfigure = true;
        let frame = view.acquire(size)?.context("resized surface")?;
        view.present(frame, false)?;
        view.drain()?;
        for hz in [30, 60, 120, 144] {
            let mut replay = Replay::new(120, 0, trace())?;
            let mut world = World::start();
            let mut jitter = Samples::default();
            let mut latency = Samples::default();
            let mut dropped = 0;
            let mut last = Instant::now();
            let start = last;
            let mut clock = Cadence::new(start, hz);
            let mut previous = None;
            let mut stalled = false;
            while replay.next_tick() < 120 {
                ensure!(
                    start.elapsed() < Duration::from_secs(10),
                    "presentation timeout"
                );
                pump(
                    &mut probe,
                    clock.due().saturating_duration_since(Instant::now()),
                )?;
                if Instant::now() < clock.due() {
                    continue;
                }
                let view = probe.view.as_mut().unwrap();
                if !stalled && replay.next_tick() >= 10 {
                    std::thread::sleep(Duration::from_millis(250));
                    stalled = true;
                }
                let Some(frame) = view.acquire(view.window.inner_size())? else {
                    clock.advance(Instant::now());
                    continue;
                };
                let now = Instant::now();
                let mut samples = vec![];
                let offset = Duration::from_secs_f64(dropped as f64 / 120.);
                let draw = replay.advance(now - last, false, |tick, row| {
                    world.step(tick, row);
                    for event in row {
                        samples.push(start + offset + Duration::from_micros(event.us));
                    }
                });
                last = now;
                dropped += draw.dropped;
                // Project the interpolated target through the volume's two-degree
                // orbit controls. The renderer's rate limit never feeds back.
                let target = world.draw(draw.alpha).round() as i64;
                let mut input = view.instance.input();
                if target != yaw {
                    input.keys.push(
                        if target > yaw {
                            "ArrowRight"
                        } else {
                            "ArrowLeft"
                        }
                        .into(),
                    );
                    yaw += (target - yaw).signum();
                }
                view.instance.frame(&input)?;
                view.present(frame, false)?;
                let end = Instant::now();
                if let Some(previous) = previous {
                    jitter.push(
                        end.duration_since(previous)
                            .abs_diff(Duration::from_secs_f64(1. / f64::from(hz))),
                    );
                }
                previous = Some(end);
                for event in samples {
                    latency.push(end.duration_since(event));
                }
                clock.advance(end);
            }
            assert_eq!(reference.get_or_insert_with(|| world.hash()), &world.hash());
            println!(
                "{mode:?} {hz} Hz dropped={dropped} jitter_us={:?} scripted_to_present_us={:?} hash={}",
                jitter.finish(),
                latency.finish(),
                world.hash()
            );
        }
    }
    let view = probe.view.as_mut().unwrap();
    view.drain()?;
    if let Ok(path) = std::env::var("LOOP_VOLUME_CAPTURE") {
        use std::io::Write;
        std::fs::File::create_new(path)?.write_all(&view.instance.capture()?)?;
    }
    Ok(())
}
