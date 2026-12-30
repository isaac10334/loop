use super::*;
use std::cell::{Cell, RefCell};
use winit::event::{
    DeviceId,
    ElementState::{Pressed, Released},
    TouchPhase,
};

#[derive(Default)]
struct FakeWindow {
    blurred: Cell<bool>,
    deny_lock: Cell<bool>,
    deny_confine: Cell<bool>,
    deny_release: Cell<bool>,
    grabs: RefCell<Vec<CursorGrabMode>>,
    visibility: RefCell<Vec<bool>>,
}

impl Cursor for FakeWindow {
    fn focused(&self) -> bool {
        !self.blurred.get()
    }

    fn grab(&self, mode: CursorGrabMode) -> bool {
        self.grabs.borrow_mut().push(mode);
        match mode {
            CursorGrabMode::Locked => !self.deny_lock.get(),
            CursorGrabMode::Confined => !self.deny_confine.get(),
            CursorGrabMode::None => !self.deny_release.get(),
        }
    }

    fn visible(&self, visible: bool) {
        self.visibility.borrow_mut().push(visible);
    }
}

fn controls(window: &FakeWindow) -> Controls {
    let mut c = Controls::default();
    c.set_enabled(true);
    c.handle(&WindowEvent::Focused(true), window).unwrap();
    c
}

fn frame(c: &mut Controls, size: (u32, u32)) -> Input {
    let mut input = Input {
        sequence: 0,
        width: 400,
        height: 100,
        keys: vec![],
        pointer: None,
        elapsed_us: 0,
        checkpoint: None,
    };
    c.sample(&mut input, size.into());
    input
}

fn mouse(button: MouseButton, state: ElementState) -> WindowEvent {
    WindowEvent::MouseInput {
        button,
        state,
        device_id: DeviceId::dummy(),
    }
}

fn wheel(delta: MouseScrollDelta) -> WindowEvent {
    WindowEvent::MouseWheel {
        device_id: DeviceId::dummy(),
        delta,
        phase: TouchPhase::Moved,
    }
}

fn capture(c: &mut Controls, window: &FakeWindow) {
    c.handle(&mouse(MouseButton::Left, Pressed), window)
        .unwrap();
    assert!(frame(c, (800, 600)).keys.is_empty());
    let s = c.snapshot(true);
    assert!(s.activation && s.pressed == 1);
    c.commit(window, Some(true)).unwrap();
    c.handle(&mouse(MouseButton::Left, Released), window)
        .unwrap();
    let s = c.snapshot(true);
    assert_eq!(s.capture, Capture::Granted);
    assert_eq!((s.held, s.pressed, s.released), (0, 0, 0));
    assert!(!s.activation);
}

#[test]
fn legacy_taps_survive_skips_but_not_focus_loss() {
    let mut c = Controls::default();
    let window = FakeWindow::default();
    c.button("Space".into(), Pressed);
    c.button("Space".into(), Released);
    c.button("ArrowLeft".into(), Pressed);
    c.handle(&mouse(MouseButton::Right, Pressed), &window)
        .unwrap();
    c.handle(&mouse(MouseButton::Right, Released), &window)
        .unwrap();
    assert_eq!(
        frame(&mut c, (80, 120)).keys,
        ["ArrowLeft", "MouseRight", "Space"]
    );
    assert_eq!(frame(&mut c, (160, 60)).keys, ["ArrowLeft"]);
    c.handle(&WindowEvent::Focused(false), &window).unwrap();
    assert!(frame(&mut c, (160, 60)).keys.is_empty());
    assert!(window.grabs.borrow().is_empty());
}

#[test]
fn raw_turns_are_independent_of_client_position_dpi_and_resize() {
    let window = FakeWindow::default();
    let mut c = controls(&window);
    c.motion((100., 100.));
    capture(&mut c, &window);
    // Winit reports physical client coordinates, even on a monitor left of primary.
    let origin = (-1920., -480.);
    let screen = (-1840., -420.);
    c.handle(
        &WindowEvent::CursorMoved {
            device_id: DeviceId::dummy(),
            position: PhysicalPosition::new(screen.0 - origin.0, screen.1 - origin.1),
        },
        &window,
    )
    .unwrap();
    // 2x DPI, fixed output. Resizing changes the UI mapping, never raw counts.
    assert_eq!(frame(&mut c, (160, 240)).pointer, Some((200., 25.)));
    assert_eq!(frame(&mut c, (320, 120)).pointer, Some((100., 50.)));
    for sign in [1., 1., -1., -1.] {
        let mut degrees = 0.;
        for _ in 0..120 {
            c.motion((sign * 16., 1.));
            c.motion((sign * 8., -1.));
            let s = c.snapshot(true);
            assert_eq!(s.motion.1, 0.);
            degrees += s.motion.0 * 0.25;
        }
        assert_eq!(degrees, sign * 720.);
    }
    assert_eq!(c.snapshot(true).motion, (0., 0.));
    assert_eq!(*window.grabs.borrow(), [CursorGrabMode::Locked]);
}

#[test]
fn menu_edges_and_wheel_drain_once_without_auto_capture() {
    let window = FakeWindow::default();
    let mut c = controls(&window);
    for button in [
        MouseButton::Left,
        MouseButton::Middle,
        MouseButton::Back,
        MouseButton::Forward,
    ] {
        c.handle(&mouse(button, Pressed), &window).unwrap();
        c.handle(&mouse(button, Released), &window).unwrap();
    }
    c.handle(&mouse(MouseButton::Right, Pressed), &window)
        .unwrap();
    c.handle(&wheel(MouseScrollDelta::LineDelta(-1., 2.)), &window)
        .unwrap();
    c.handle(
        &wheel(MouseScrollDelta::PixelDelta((0.25, -1.5).into())),
        &window,
    )
    .unwrap();
    let s = c.snapshot(true);
    assert_eq!((s.pressed, s.released, s.held), (31, 29, 2));
    assert_eq!(s.wheel_lines, (-1., 2.));
    assert_eq!(s.wheel_pixels, (0.25, -1.5));
    assert!(s.activation);
    c.commit(&window, None).unwrap();
    let s = c.snapshot(true);
    assert!(!s.activation);
    assert_eq!((s.pressed, s.released, s.held), (0, 0, 2));
    assert_eq!((s.wheel_lines, s.wheel_pixels), ((0., 0.), (0., 0.)));
    c.commit(&window, Some(true)).unwrap();
    assert!(window.grabs.borrow().is_empty());
}

#[test]
fn repeated_free_or_denied_release_preserves_menu_input() {
    let window = FakeWindow::default();
    for approved in [true, false] {
        let mut c = controls(&window);
        c.button("KeyW".into(), Pressed);
        c.handle(&mouse(MouseButton::Left, Pressed), &window)
            .unwrap();
        for _ in 0..2 {
            assert_eq!(frame(&mut c, (320, 200)).keys, ["KeyW"]);
            assert_eq!(c.snapshot(approved).held, 1);
            c.commit(&window, Some(false)).unwrap();
        }
        c.handle(&mouse(MouseButton::Left, Released), &window)
            .unwrap();
        assert_eq!(c.snapshot(approved).released, 1);
    }
    assert!(window.grabs.borrow().is_empty());
}

#[test]
fn denied_or_stale_requests_never_hide_the_cursor() {
    let window = FakeWindow::default();
    let mut c = controls(&window);
    c.handle(&mouse(MouseButton::Left, Pressed), &window)
        .unwrap();
    let s = c.snapshot(false);
    assert!(!s.activation);
    assert_eq!(s.capture, Capture::Denied);
    c.commit(&window, Some(true)).unwrap();
    c.handle(&mouse(MouseButton::Left, Pressed), &window)
        .unwrap();
    assert!(c.snapshot(true).activation);
    window.blurred.set(true);
    c.commit(&window, Some(true)).unwrap();
    assert!(window.grabs.borrow().is_empty());
    window.blurred.set(false);
    window.deny_lock.set(true);
    window.deny_confine.set(true);
    c.handle(&mouse(MouseButton::Left, Pressed), &window)
        .unwrap();
    assert!(c.snapshot(true).activation);
    c.commit(&window, Some(true)).unwrap();
    assert_eq!(c.snapshot(true).capture, Capture::Denied);
    assert_eq!(
        *window.grabs.borrow(),
        [CursorGrabMode::Locked, CursorGrabMode::Confined]
    );
    assert!(window.visibility.borrow().is_empty());
    window.deny_confine.set(false);
    capture(&mut c, &window);
    assert_eq!(*window.visibility.borrow(), [false]);
}

#[test]
fn blur_escape_menu_and_shutdown_drop_pending_input_and_require_fresh_press() {
    let window = FakeWindow::default();
    let mut c = controls(&window);
    assert!(c.snapshot(true).focus_changed);
    for transition in ["blur", "escape", "menu", "shutdown"] {
        capture(&mut c, &window);
        c.motion((12., -3.));
        c.handle(&mouse(MouseButton::Right, Pressed), &window)
            .unwrap();
        c.handle(&wheel(MouseScrollDelta::LineDelta(0., 1.)), &window)
            .unwrap();
        c.button("KeyW".into(), Pressed);
        match transition {
            "blur" => {
                c.handle(&WindowEvent::Focused(false), &window).unwrap();
                c.handle(&mouse(MouseButton::Right, Pressed), &window)
                    .unwrap();
                let s = c.snapshot(true);
                assert!(!s.focused && s.focus_changed && !s.activation);
                c.handle(&WindowEvent::Focused(true), &window).unwrap();
            }
            "escape" => {
                c.key(KeyCode::Escape, Pressed, &window).unwrap();
                c.key(KeyCode::Escape, Released, &window).unwrap();
                assert_eq!(frame(&mut c, (320, 200)).keys, ["Escape"]);
            }
            "menu" => {
                c.key(KeyCode::Tab, Pressed, &window).unwrap();
                assert!(frame(&mut c, (320, 200)).keys.contains(&"Tab".into()));
                c.commit(&window, Some(false)).unwrap();
            }
            _ => c.release(&window).unwrap(),
        }
        c.motion((100., 100.));
        c.handle(&mouse(MouseButton::Right, Released), &window)
            .unwrap();
        let s = c.snapshot(true);
        assert!(s.focused && !s.activation);
        assert_eq!(s.focus_changed, transition == "blur");
        assert_eq!(s.capture, Capture::Free);
        assert_eq!((s.held, s.pressed, s.released), (0, 0, 0));
        assert_eq!((s.motion, s.wheel_lines), ((0., 0.), (0., 0.)));
        assert!(frame(&mut c, (320, 200)).keys.is_empty());
        assert_eq!(window.visibility.borrow().last(), Some(&true));
    }
    assert_eq!(window.grabs.borrow().len(), 8);
}

#[test]
fn failed_ungrab_restores_visibility_and_shutdown_retries_once() {
    let window = FakeWindow::default();
    let mut c = controls(&window);
    capture(&mut c, &window);
    window.deny_release.set(true);
    assert!(c.commit(&window, Some(false)).is_err());
    assert_eq!(*window.visibility.borrow(), [false, true]);
    window.deny_release.set(false);
    c.release(&window).unwrap();
    c.release(&window).unwrap();
    assert_eq!(
        *window.grabs.borrow(),
        [
            CursorGrabMode::Locked,
            CursorGrabMode::None,
            CursorGrabMode::None
        ]
    );
}

#[test]
fn linked_guest_can_release_reacquire_and_trap_without_leaking_a_grab() -> Result<()> {
    use crate::runtime::{Grants, Instance, pointer_tests};
    let app = pointer_tests::linked()?;
    let mut guest = Instance::launch(
        &app,
        app.sha256(),
        Grants {
            pointer: Some("app".into()),
            ..Default::default()
        },
    )?;
    let window = FakeWindow::default();
    let mut c = controls(&window);
    for tick in 0..=5 {
        if tick == 0 || tick == 3 {
            c.handle(&mouse(MouseButton::Left, Pressed), &window)?;
            c.handle(&mouse(MouseButton::Left, Released), &window)?;
        }
        c.motion((7., -3.));
        let mut input = guest.input();
        c.sample(&mut input, (640, 360).into());
        assert!(input.keys.is_empty());
        let result = guest.frame_with_pointer(&input, Some(c.snapshot(true)), || false);
        if tick == 5 {
            assert!(result.unwrap_err().to_string().contains("E_FRAME_TRAP"));
            assert!(guest.cancellation().retired());
            c.release(&window)?;
            break;
        }
        let response = result?;
        let captured = tick == 1 || tick == 4;
        assert_eq!(response[2], u8::from(captured));
        let dx = f64::from_le_bytes(response[8..16].try_into()?);
        assert_eq!(dx, if captured { 7. } else { 0. });
        c.commit(&window, guest.take_pointer_request())?;
    }
    assert_eq!(*window.visibility.borrow(), [false, true, false, true]);
    assert_eq!(c.snapshot(true).motion, (0., 0.));
    Ok(())
}

#[test]
fn blur_between_frames_retires_controller_ids_without_pointer_capture() {
    use crate::runtime::pads::Raw;
    let window = FakeWindow::default();
    let mut c = Controls::default();
    c.handle(&WindowEvent::Focused(true), &window).unwrap();
    c.pads.update(42, Raw::default());
    let before = c.pads.sample().devices[0].id;
    c.pads.update(
        42,
        Raw {
            buttons: 1,
            ..Raw::default()
        },
    );
    c.handle(&WindowEvent::Focused(false), &window).unwrap();
    c.handle(&WindowEvent::Focused(true), &window).unwrap();
    let cleared = c.pads.sample();
    assert!(cleared.devices.is_empty() && cleared.events.is_empty());
    c.pads.update(
        42,
        Raw {
            buttons: 1,
            ..Raw::default()
        },
    );
    let after = c.pads.sample();
    assert_ne!(after.devices[0].id, before);
    assert_eq!(after.events.len(), 1);
    assert!(matches!(
        after.events[0].kind,
        crate::runtime::controllers::Kind::Connected
    ));
}
