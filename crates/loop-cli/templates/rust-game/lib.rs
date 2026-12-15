wit_bindgen::generate!({
    world: "game-app",
    path: "wit",
});

use exports::loopkit::game::simulation::{Command, Guest, SceneState};
use std::cell::RefCell;

const PHASE_MOD: i32 = 1_000_000;
const MAX_ADVANCE: i32 = 1_100;
const MIN_SPEED: i32 = 5;
const MAX_SPEED: i32 = 60;
const MAX_MARKER_OFFSET: i32 = 500;

thread_local! {
    static STATE: RefCell<SceneState> = const {
        RefCell::new(SceneState {
            tick: 0,
            phase_milli: 0,
            paused: false,
            speed_milli: 15,
            marker_offset_milli: 0,
            gain: 2,
            show_details: true,
        })
    };
}

fn validate_state(state: &SceneState) -> Result<(), String> {
    if !(0..PHASE_MOD).contains(&state.phase_milli) {
        return Err(format!("phase_milli out of range: {}", state.phase_milli));
    }
    if !(MIN_SPEED..=MAX_SPEED).contains(&state.speed_milli) {
        return Err(format!("speed_milli out of range: {}", state.speed_milli));
    }
    if !(-MAX_MARKER_OFFSET..=MAX_MARKER_OFFSET).contains(&state.marker_offset_milli) {
        return Err(format!(
            "marker_offset_milli out of range: {}",
            state.marker_offset_milli
        ));
    }
    if !(1..=8).contains(&state.gain) {
        return Err(format!("brush gain out of range: {}", state.gain));
    }
    Ok(())
}

struct Game;

impl Guest for Game {
    fn init(gain: i32) -> Result<SceneState, String> {
        if !(1..=8).contains(&gain) {
            return Err(format!("brush gain out of range (1..=8): {gain}"));
        }
        let fresh = SceneState {
            tick: 0,
            phase_milli: 0,
            paused: false,
            speed_milli: 15,
            marker_offset_milli: 0,
            gain,
            show_details: true,
        };
        STATE.with(|cell| {
            *cell.borrow_mut() = fresh;
            Ok(fresh)
        })
    }

    fn restore(state: SceneState) -> Result<SceneState, String> {
        validate_state(&state)?;
        STATE.with(|cell| {
            *cell.borrow_mut() = state;
            Ok(state)
        })
    }

    fn step(cmd: Command) -> Result<SceneState, String> {
        STATE.with(|cell| {
            let mut state = *cell.borrow();
            match cmd {
                Command::Advance(delta) => {
                    if delta.abs() > MAX_ADVANCE {
                        return Err(format!("advance step out of range: {delta}"));
                    }
                    if !state.paused {
                        let step = delta
                            .checked_mul(state.gain)
                            .ok_or_else(|| "phase step overflow".to_string())?;
                        state.phase_milli = (state.phase_milli + step).rem_euclid(PHASE_MOD);
                    }
                }
                Command::SetPaused(paused) => {
                    state.paused = paused;
                }
                Command::TogglePaused => {
                    state.paused = !state.paused;
                }
                Command::AdjustSpeed(delta) => {
                    state.speed_milli = (state.speed_milli + delta).clamp(MIN_SPEED, MAX_SPEED);
                }
                Command::NudgeMarker(delta) => {
                    state.marker_offset_milli = (state.marker_offset_milli + delta)
                        .clamp(-MAX_MARKER_OFFSET, MAX_MARKER_OFFSET);
                }
                Command::ToggleDetails => {
                    state.show_details = !state.show_details;
                }
            }
            state.tick = state.tick.saturating_add(1);
            validate_state(&state)?;
            *cell.borrow_mut() = state;
            Ok(state)
        })
    }

    fn snapshot() -> SceneState {
        STATE.with(|cell| *cell.borrow())
    }

    fn render_hud_json(interactive: bool) -> String {
        let state = STATE.with(|cell| *cell.borrow());
        let phase = state.phase_milli as f32 / 1000.0;
        let marker = state.marker_offset_milli as f32 / 1000.0;
        let readout = if state.show_details {
            format!(
                "Tick {} | Phase {:.3} | Speed {} | Marker {:+.2}",
                state.tick, phase, state.speed_milli, marker
            )
        } else {
            "Live native wgpu viewport".to_string()
        };
        let mode_label = if state.paused { "Resume" } else { "Pause" };
        let disabled = !interactive;
        let tree = serde_json::json!({
            "type": "column",
            "key": "hud",
            "children": [
                { "type": "text", "key": "phase", "text": readout },
                { "type": "button", "key": "mode", "label": mode_label, "disabled": disabled },
                { "type": "button", "key": "speed-up", "label": "Speed +5", "disabled": disabled },
                { "type": "button", "key": "speed-down", "label": "Speed -5", "disabled": disabled },
                { "type": "button", "key": "marker-right", "label": "Marker +0.05", "disabled": disabled },
                { "type": "button", "key": "marker-left", "label": "Marker -0.05", "disabled": disabled },
                { "type": "toggle", "key": "details", "label": "Show telemetry", "value": state.show_details, "disabled": disabled }
            ]
        });
        tree.to_string()
    }
}

export!(Game);
