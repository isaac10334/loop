wit_bindgen::generate!({
    path: "../../contracts/runtime/wit",
    inline: "
        package example:pointer-probe@0.1.0;
        world probe {
            import loopkit:runtime/gpu@0.1.0;
            import loopkit:runtime/pointer@0.1.0;
            export loopkit:runtime/application@0.1.0;
        }
    ",
    world: "probe",
    generate_all,
});

mod display;
use exports::loopkit::runtime::application::{Guest, Input};
use loopkit::runtime::{
    gpu::{self, Command, Render, Upload},
    pointer::{self, Capture, Snapshot},
};
use std::cell::RefCell;

#[derive(Default)]
struct View {
    status: &'static str,
    yaw: f64,
    leg: usize,
    progress: f64,
    held: u32,
    edits: u32,
    wheel: f64,
    bounds: bool,
}

#[derive(Default)]
struct Probe {
    view: View,
    menu: bool,
    tab_down: bool,
}

impl Probe {
    fn step(&mut self, s: Snapshot, keys: &[String], cursor: Option<(f32, f32)>) -> Option<bool> {
        let tab = keys.iter().any(|k| k == "Tab");
        let open = tab && !self.tab_down;
        self.tab_down = tab;
        let v = &mut self.view;
        if keys.iter().any(|k| k == "KeyR") {
            *v = View::default();
        }
        v.bounds =
            cursor.is_some_and(|(x, y)| (320.0..640.0).contains(&x) && (330.0..400.0).contains(&y));
        v.held = s.held;
        v.wheel += s.wheel_lines.1;
        if open && s.focused && s.capture == Capture::Granted {
            self.menu = true;
            v.status = "MENU";
            return Some(false);
        }
        let click = s.focused && s.activation && s.pressed & 1 != 0;
        if self.menu {
            v.status = "MENU";
            if click && v.bounds {
                self.menu = false;
                return Some(true);
            }
            return None;
        }
        v.status = match s.capture {
            Capture::Denied => "DENIED",
            _ if !s.focused => "BLURRED",
            Capture::Free => "FREE",
            Capture::Granted => "GRANTED",
        };
        if s.focused && s.capture == Capture::Granted {
            let delta = s.motion.0 * 0.25;
            v.yaw += delta;
            if v.leg < 4 {
                v.progress += delta;
                // Carry overshoot across leg boundaries, even on a long frame.
                while v.leg < 4 {
                    let direction = if v.leg < 2 { 1. } else { -1. };
                    if v.progress * direction < 720. {
                        break;
                    }
                    v.leg += 1;
                    v.progress -= direction * 720.;
                }
            }
            v.edits += s.pressed & 1;
        }
        (click && s.capture != Capture::Granted).then_some(true)
    }
}

thread_local! {
    static PROBE: RefCell<Probe> = RefCell::default();
}

struct App;

impl Guest for App {
    fn frame(input: Input) -> Result<Vec<u8>, String> {
        PROBE.with_borrow_mut(|probe| {
            match probe.step(pointer::sample(), &input.keys, input.pointer) {
                Some(true) => {
                    pointer::request();
                }
                Some(false) => pointer::release(),
                None => {}
            }
            let v = &probe.view;
            gpu::submit(&[
                Command::Write(Upload {
                    buffer: 0,
                    offset: 0,
                    data: display::draw(v),
                }),
                Command::Draw(Render {
                    pipeline: 0,
                    vertices: 3,
                    instances: 1,
                }),
            ])?;
            Ok(format!(
                "{} yaw={} legs={} held={} edits={}",
                v.status, v.yaw, v.leg, v.held, v.edits
            )
            .into_bytes())
        })
    }
}

export!(App);

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(capture: Capture) -> Snapshot {
        Snapshot {
            focused: true,
            focus_changed: false,
            capture,
            activation: false,
            motion: (0., 0.),
            wheel_lines: (0., 0.),
            wheel_pixels: (0., 0.),
            pressed: 0,
            released: 0,
            held: 0,
        }
    }

    #[test]
    fn turns_menu_and_fresh_click() {
        let mut probe = Probe::default();
        let click = Snapshot {
            activation: true,
            pressed: 1,
            held: 1,
            ..sample(Capture::Free)
        };
        let mut play = sample(Capture::Granted);
        assert_eq!(probe.step(click, &[], None), Some(true));
        for (i, sign) in [1., 1., -1., -1.].into_iter().enumerate() {
            let before = probe.view.yaw;
            play.motion = (24. * sign, 0.);
            for _ in 0..120 {
                assert_eq!(probe.step(play, &[], None), None);
            }
            assert_eq!(probe.view.yaw - before, 720. * sign);
            assert_eq!(probe.view.leg, i + 1);
        }
        let tab = ["Tab".to_owned()];
        play.pressed = 1;
        assert_eq!(probe.step(play, &tab, None), Some(false));
        assert_eq!(probe.step(click, &tab, Some((640., 360.))), None);
        assert_eq!(probe.step(click, &[], Some((480., 360.))), Some(true));
        assert_eq!(probe.view.edits, 0);
        assert_eq!(probe.view.yaw, 0.);
        probe.step(play, &[], None);
        probe.step(sample(Capture::Granted), &[], None);
        assert_eq!(probe.view.edits, 1);
        assert_eq!(probe.view.held, 0);
    }

    #[test]
    fn lost_focus_and_denial_ignore_motion_and_edits() {
        let mut probe = Probe::default();
        for capture in [Capture::Free, Capture::Granted, Capture::Denied] {
            let s = Snapshot {
                focused: capture != Capture::Granted,
                pressed: 1,
                motion: (120., 0.),
                ..sample(capture)
            };
            assert_eq!(probe.step(s, &[], None), None);
            assert_eq!(probe.view.edits, 0);
            assert_eq!(probe.view.yaw, 0.);
        }
        assert_eq!(probe.view.status, "DENIED");
    }
}
