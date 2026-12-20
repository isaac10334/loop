//! Fixed field demo with separately checkpointed logical field edits.
wit_bindgen::generate!({ world: "field-game", path: "wit" });
use exports::loopkit::game::{
    checkpoint_v1 as checkpoint, field_v1 as field, simulation, viewport,
};
#[cfg(test)]
mod capacity_tests;
mod cpu_mesh;
#[path = "checkpoint.rs"]
mod logical_checkpoint;
use cpu_mesh::mesh;
use simulation::{Command, SceneState};
use std::cell::RefCell;
use viewport::{Camera, Frame, Mesh, Vertex};

#[derive(Clone, Copy, PartialEq)]
struct Edits {
    dig: u32,
    wet: bool,
    tail: bool,
    cells: u32,
}
impl Default for Edits {
    fn default() -> Self {
        Self {
            dig: 0,
            wet: false,
            tail: true,
            cells: 32,
        }
    }
}
// One turn in integer camera steps. Convert the full cycle to exactly tau.
const TURN: i32 = 6_283;
fn initial(gain: i32) -> SceneState {
    SceneState {
        tick: 0,
        phase_milli: 0,
        paused: false,
        speed_milli: 15,
        marker_offset_milli: 0,
        gain,
        show_details: true,
    }
}
struct State {
    scene: SceneState,
    edits: Edits,
    revision: u64,
    sent: Option<(u64, u64, Edits, u32, u32)>,
    viewport_dirty: bool,
}
thread_local! { static STATE: RefCell<State> = RefCell::new(State { scene: initial(2), edits: Edits::default(), revision: 1, sent: None, viewport_dirty: true }); }
fn valid(s: &SceneState) -> bool {
    (0..TURN).contains(&s.phase_milli)
        && (5..=60).contains(&s.speed_milli)
        && (-500..=500).contains(&s.marker_offset_milli)
        && (1..=8).contains(&s.gain)
}
fn tile(slot: u32, e: Edits) -> Option<field::Tile> {
    if slot == 63 && !e.tail {
        return None;
    }
    let col = slot % 8;
    let row = slot / 8;
    let light = (row + col) % 2 == 0;
    Some(field::Tile {
        cells: if slot == 27 { e.cells } else { 32 },
        origin: (col as f32 - 4.0, row as f32 - 4.0),
        extent: 1.0,
        base_height: if slot == 27 {
            -(e.dig as f32) / 16.0
        } else {
            0.0
        },
        amplitude: 1.0,
        moisture: if slot == 27 && e.wet { 0.65 } else { 0.0 },
        rgb: if light {
            (0.46, 0.72, 0.22)
        } else {
            (0.18, 0.38, 0.10)
        },
    })
}
fn frame(s: SceneState, rev: u64, mesh: Option<Mesh>) -> Frame {
    let a = s.phase_milli as f32 * (std::f32::consts::TAU / TURN as f32);
    Frame {
        tick: s.tick,
        revision: rev,
        camera: Camera {
            eye: (10.0 * a.sin(), 9.0, -10.0 * a.cos()),
            target: (0.0, 0.0, 0.0),
            fov_y: 0.85,
        },
        sun: (-0.4082483, 0.8164966, -0.4082483),
        sky: (0.055, 0.075, 0.11),
        mesh,
    }
}
struct Game;
impl simulation::Guest for Game {
    fn init(gain: i32) -> Result<SceneState, String> {
        Self::restore(initial(gain))
    }
    fn restore(s: SceneState) -> Result<SceneState, String> {
        if !valid(&s) {
            return Err("scene state out of bounds".into());
        }
        STATE.with(|c| {
            let mut st = c.borrow_mut();
            // A successful restore starts a new host epoch.
            st.scene = s;
            st.edits = Edits::default();
            st.revision = 1;
            st.sent = None;
            st.viewport_dirty = true;
            Ok(s)
        })
    }
    fn snapshot() -> SceneState {
        STATE.with(|c| c.borrow().scene)
    }
    fn step(cmd: Command) -> Result<SceneState, String> {
        STATE.with(|c| {
            let mut st = c.borrow_mut();
            let mut s = st.scene;
            match cmd {
                Command::Advance(d) => {
                    if !(-1100..=1100).contains(&d) {
                        return Err("advance out of range".into());
                    }
                    if !s.paused {
                        s.phase_milli = (s.phase_milli + d * s.gain).rem_euclid(TURN);
                    }
                }
                Command::SetPaused(v) => s.paused = v,
                Command::TogglePaused => s.paused = !s.paused,
                Command::AdjustSpeed(d) => {
                    s.speed_milli = s.speed_milli.saturating_add(d).clamp(5, 60)
                }
                Command::NudgeMarker(d) => {
                    s.marker_offset_milli = s.marker_offset_milli.saturating_add(d).clamp(-500, 500)
                }
                Command::ToggleDetails => s.show_details = !s.show_details,
            }
            s.tick = s.tick.saturating_add(1);
            st.scene = s;
            Ok(s)
        })
    }
    fn render_hud_json(_: bool) -> String {
        r#"{"type":"column","key":"hud","children":[{"type":"text","key":"help","text":"A/D orbit · E dig · Space moisture · R remove/restore · W resolution"}]}"#.into()
    }
}
impl viewport::Guest for Game {
    fn set_input(held: u32, pressed: u32, _dx: f32, _dy: f32, ms: u32) {
        STATE.with(|c| {
            let mut st = c.borrow_mut();
            let dir = i32::from(held & 8 != 0) - i32::from(held & 2 != 0);
            st.scene.phase_milli =
                (st.scene.phase_milli + dir * ms.min(100) as i32).rem_euclid(TURN);
            let old = st.edits;
            if pressed & 64 != 0 {
                st.edits.dig = st.edits.dig.saturating_add(1).min(16);
            }
            if pressed & 16 != 0 {
                st.edits.wet = !st.edits.wet;
            }
            if pressed & 128 != 0 {
                st.edits.tail = !st.edits.tail;
            }
            if pressed & 1 != 0 {
                st.edits.cells = match st.edits.cells {
                    32 => 8,
                    8 => 16,
                    _ => 32,
                };
            }
            if old != st.edits {
                if st.revision < logical_checkpoint::MAX_REVISION {
                    st.revision += 1;
                } else {
                    st.edits = old;
                }
            }
        });
    }
    fn render(resident: Option<u64>) -> Frame {
        STATE.with(|c| {
            let mut st = c.borrow_mut();
            let needs_mesh = st.viewport_dirty || resident != Some(st.revision);
            st.viewport_dirty = false;
            frame(st.scene, st.revision, needs_mesh.then(|| mesh(st.edits)))
        })
    }
}
impl field::Guest for Game {
    fn render_field(epoch: u64, base: Option<u64>, capacity: field::Limits) -> field::Proposal {
        STATE.with(|c| {
            let mut st = c.borrow_mut();
            // The fixed package accepts only 8, 16, or 32 cells per side.
            let max_cells = if capacity.max_cells >= 32 {
                32
            } else if capacity.max_cells >= 16 {
                16
            } else if capacity.max_cells >= 8 {
                8
            } else {
                0
            };
            let slots = if max_cells == 0 {
                0
            } else {
                capacity.slots.min(64)
            };
            // Capacity is fixed for an epoch. A new host advertises limits on
            // a cold request, not by advancing the saved simulation revision.
            let rev = st.revision;
            let e = st.edits;
            // Keep the edited center tile when a small atlas cannot hold slot 27.
            let logical_slot = |slot| {
                if slots <= 27 && slot + 1 == slots {
                    27
                } else {
                    slot
                }
            };
            let effective_tile = |slot| {
                tile(logical_slot(slot), e).map(|mut t| {
                    t.cells = t.cells.min(max_cells);
                    t
                })
            };
            let update = match (base, st.sent) {
                (Some(b), Some((ep, r, _, n, m)))
                    if ep == epoch && b == r && b == rev && n == slots && m == max_cells =>
                {
                    field::Change::Reuse
                }
                (Some(b), Some((ep, r, old, n, m)))
                    if ep == epoch && b == r && b < rev && n == slots && m == max_cells =>
                {
                    let mut edits: Vec<_> = (0..slots)
                        .filter_map(|slot| {
                            let logical = logical_slot(slot);
                            let changed = if logical == 27 {
                                old.dig != e.dig || old.wet != e.wet || old.cells != e.cells
                            } else {
                                logical == 63 && old.tail != e.tail
                            };
                            changed.then(|| field::Edit {
                                slot,
                                value: effective_tile(slot),
                            })
                        })
                        .collect();
                    // Empty patches are not portable. Replace when edits are invisible
                    // at this capacity (or cancel before presentation).
                    if edits.is_empty() {
                        if slots > 0 {
                            edits.push(field::Edit {
                                slot: 0,
                                value: effective_tile(0),
                            });
                        } else {
                            st.sent = Some((epoch, rev, e, slots, max_cells));
                            return field::Proposal {
                                epoch,
                                base,
                                view: frame(st.scene, rev, None),
                                update: field::Change::Replace(vec![]),
                            };
                        }
                    }
                    field::Change::Patch(edits)
                }
                _ => field::Change::Replace(
                    (0..slots)
                        .filter_map(|slot| {
                            effective_tile(slot).map(|data| field::Page { slot, data })
                        })
                        .collect(),
                ),
            };
            st.sent = Some((epoch, rev, e, slots, max_cells));
            field::Proposal {
                epoch,
                base,
                view: frame(st.scene, rev, None),
                update,
            }
        })
    }
}
export!(Game);

#[cfg(test)]
mod tests {
    use super::*;
    use field::Guest as _;
    use simulation::Guest as _;
    use viewport::Guest as _;
    fn limits() -> field::Limits {
        field::Limits {
            slots: 64,
            max_cells: 32,
        }
    }
    #[test]
    fn orbit_left_across_zero_then_return() {
        Game::init(2).unwrap();
        Game::set_input(2, 2, 0., 0., 80);
        let eye = Game::render_field(1, None, limits()).view.camera.eye;
        assert!((eye.0 + 10.0 * 0.08_f32.sin()).abs() < 0.003, "{eye:?}");
        Game::set_input(8, 8, 0., 0., 80);
        assert_eq!(Game::snapshot().phase_milli, 0);
    }

    #[test]
    fn field_edits_and_recovery() {
        Game::init(2).unwrap();
        let first = Game::render_field(1, None, limits());
        let mut rev = first.view.revision;
        match first.update {
            field::Change::Replace(p) => assert_eq!(p.len(), 64),
            _ => panic!(),
        }
        let s = Game::snapshot();
        Game::set_input(8, 8, 0.0, 0.0, 80);
        let camera = Game::render_field(1, Some(rev), limits());
        assert!(matches!(camera.update, field::Change::Reuse));
        assert_eq!(Game::snapshot().tick, s.tick);
        for (button, slot) in [
            (64, 27),
            (16, 27),
            (128, 63),
            (128, 63),
            (1, 27),
            (1, 27),
            (1, 27),
        ] {
            Game::set_input(button, button, 0.0, 0.0, 16);
            let p = Game::render_field(1, Some(rev), limits());
            assert!(p.view.revision > rev);
            rev = p.view.revision;
            match p.update {
                field::Change::Patch(e) => {
                    assert_eq!(e.len(), 1);
                    assert_eq!(e[0].slot, slot);
                }
                _ => panic!(),
            }
        }
        assert!(matches!(
            Game::render_field(2, Some(rev), limits()).update,
            field::Change::Replace(_)
        ));
        assert!(matches!(
            Game::render_field(2, Some(0), limits()).update,
            field::Change::Replace(_)
        ));
        let before = Game::snapshot().tick;
        assert_eq!(Game::step(Command::TogglePaused).unwrap().tick, before + 1);
        assert_eq!(Game::snapshot().tick, before + 1);
        assert!(Game::step(Command::Advance(i32::MIN)).is_err());
    }
    #[test]
    fn cpu_samples_and_grid() {
        let m = mesh(Edits::default());
        assert_eq!(m.vertices.len(), 64 * (33 * 33 + 8 * 33));
        assert_eq!(m.indices.len(), 64 * (32 * 32 * 6 + 32 * 24));
        let v = &m.vertices[0];
        let x = -4.0f32;
        let z = -4.0f32;
        assert!((v.position.1 - (x * 0.1).sin() * (z * 0.1).cos()).abs() < 1e-6);
        assert!(
            (v.normal.0 * v.normal.0 + v.normal.1 * v.normal.1 + v.normal.2 * v.normal.2 - 1.0)
                .abs()
                < 1e-6
        );
    }
}
