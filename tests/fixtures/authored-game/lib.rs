//! Minimal external authored-scene guest. State alone reproduces mesh + revision.
wit_bindgen::generate!({ world: "authored-game", path: "wit" });

use exports::loopkit::game::{simulation, viewport};
use simulation::{Command, SceneState};
use std::cell::RefCell;
use viewport::{Camera, Frame, Mesh, Vertex};

thread_local! {
    static STATE: RefCell<SceneState> = const { RefCell::new(SceneState {
        tick: 0, phase_milli: 0, paused: false, speed_milli: 15,
        marker_offset_milli: 0, gain: 2, show_details: true,
    }) };
}

// Simulate the same finite rebuild in either export of the debug guest.
fn rebuild(phase: i32) -> i32 {
    let mut value = phase as u32;
    for _ in 0..5_000_000 {
        value = std::hint::black_box(value.wrapping_mul(31).wrapping_add(1));
    }
    (value % 1000) as i32
}

fn commit(state: SceneState) -> Result<SceneState, String> {
    if !(0..=500).contains(&state.marker_offset_milli) {
        return Err("marker outside fixture bounds".into());
    }
    STATE.with(|cell| *cell.borrow_mut() = state);
    Ok(state)
}

struct Game;

impl simulation::Guest for Game {
    fn init(gain: i32) -> Result<SceneState, String> {
        let state = SceneState {
            tick: 0,
            phase_milli: 0,
            paused: false,
            speed_milli: 15,
            marker_offset_milli: 0,
            gain,
            show_details: true,
        };
        Self::restore(state)
    }

    fn restore(state: SceneState) -> Result<SceneState, String> {
        // A cold restore may rebuild both the base scene and edited geometry.
        match state.speed_milli {
            -9 => for _ in 0..12 { std::hint::black_box(rebuild(state.phase_milli)); },
            -10 => loop { std::hint::spin_loop(); },
            _ => {}
        }
        commit(state)
    }

    fn step(cmd: Command) -> Result<SceneState, String> {
        let mut state = Self::snapshot();
        match cmd {
            Command::Advance(delta) => state.phase_milli += delta,
            Command::NudgeMarker(delta) => state.marker_offset_milli += delta,
            // Negative speeds are intentional hostile-output test modes.
            Command::AdjustSpeed(-6) => loop { std::hint::spin_loop(); },
            Command::AdjustSpeed(-7) => state.phase_milli = rebuild(state.phase_milli),
            Command::AdjustSpeed(mode) => state.speed_milli = mode,
            Command::SetPaused(value) => state.paused = value,
            Command::TogglePaused => state.paused = !state.paused,
            Command::ToggleDetails => state.show_details = !state.show_details,
        }
        state.tick += 1;
        commit(state)
    }

    fn snapshot() -> SceneState {
        STATE.with(|cell| *cell.borrow())
    }

    fn render_hud_json(_: bool) -> String {
        if Self::snapshot().speed_milli == -5 {
            return "{".into();
        }
        r#"{"type":"column","key":"hud","children":[{"type":"text","key":"status","text":"Authored triangle"}]}"#.into()
    }
}

impl viewport::Guest for Game {
    fn set_input(held: u32, pressed: u32, dx: f32, _: f32, elapsed_ms: u32) {
        // The same state restores both the camera and the edited occluder.
        STATE.with(|cell| {
            let mut s = cell.borrow_mut();
            let direction = i32::from(held & 8 != 0) - i32::from(held & 2 != 0);
            s.phase_milli = (s.phase_milli + direction * elapsed_ms as i32 + dx.round() as i32)
                .clamp(-1200, 1200);
            // W moves the foreground body in small steps. E makes a discrete
            // edit. Both change geometry, while A/D only move the camera.
            if held & 1 != 0 && elapsed_ms != 0 {
                s.marker_offset_milli = (s.marker_offset_milli + 1).min(500);
            }
            if pressed & 64 != 0 {
                s.marker_offset_milli = (s.marker_offset_milli + 100).min(500);
            }
        });
    }

    fn render(resident: Option<u64>) -> Frame {
        let state = <Self as simulation::Guest>::snapshot();
        if state.speed_milli == -8 {
            std::hint::black_box(rebuild(state.phase_milli));
        }
        if state.speed_milli == -4 {
            // A non-terminating export must exhaust its call budget.
            loop { std::hint::spin_loop(); }
        }
        let revision = if state.speed_milli == -1 {
            0 // Deliberate regression after a valid frame.
        } else {
            1 + state.marker_offset_milli as u64 + u64::from(state.speed_milli <= -2)
        };
        // Moving the foreground screen exposes a contrasting triangle behind it.
        let x = state.marker_offset_milli as f32 / 100.0;
        let mesh = (resident != Some(revision)).then(|| Mesh {
            vertices: vec![
                Vertex {
                    position: (-0.5 + x, -0.5, 0.0),
                    normal: (0.0, 0.0, -1.0),
                    color: (1.0, 0.0, 0.0),
                },
                Vertex {
                    position: (x, 0.5, 0.0),
                    normal: (0.0, 0.0, -1.0),
                    color: (0.0, 1.0, 0.0),
                },
                Vertex {
                    position: (0.5 + x, -0.5, 0.0),
                    normal: (0.0, 0.0, -1.0),
                    color: (0.0, 0.0, 1.0),
                },
                Vertex {
                    position: (-0.45, -0.45, 0.5),
                    normal: (0., 0., -1.),
                    color: (1., 0.6, 0.),
                },
                Vertex {
                    position: (0., 0.45, 0.5),
                    normal: (0., 0., -1.),
                    color: (1., 0.6, 0.),
                },
                Vertex {
                    position: (0.45, -0.45, 0.5),
                    normal: (0., 0., -1.),
                    color: (1., 0.6, 0.),
                },
            ],
            indices: if state.speed_milli == -3 {
                vec![0; 600_003]
            } else if state.speed_milli == -2 {
                vec![0, 1, 99]
            } else {
                vec![0, 1, 2, 3, 4, 5]
            },
        });
        Frame {
            tick: state.tick,
            revision,
            camera: Camera {
                eye: (state.phase_milli as f32 / 1000.0, 0.0, -3.0),
                target: (state.phase_milli as f32 / 1500.0, 0.0, 0.0),
                fov_y: 1.0,
            },
            sun: (0.0, 0.0, -1.0),
            sky: (0.1, 0.2, 0.3),
            mesh,
        }
    }
}

export!(Game);
