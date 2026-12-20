//! Spillway replica. Shared data is accepted only from the trusted parent.
wit_bindgen::generate!({ world: "linked-field", path: "wit" });
use exports::loopkit::game::{
    checkpoint_v1 as checkpoint, field_v1 as field, replica_v1 as replica, simulation, viewport,
};
use simulation::{Command, SceneState};
use std::cell::RefCell;
use viewport::{Camera, Frame, Mesh, Vertex};
mod cpu_mesh;
#[cfg(test)]
mod tests;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
struct Basin {
    bytes: [u8; 130],
}
impl Basin {
    fn initial() -> Self {
        let mut b = [0; 130];
        b[0] = 1;
        for i in 0..64 {
            let (row, col) = (i / 8, i % 8);
            let h = if col == 3 {
                if row == 3 { 8 } else { 24 }
            } else {
                (row * 7 + col * 11 + 3) % 3
            };
            b[2 + i] = h as u8;
            b[66 + i] = if col < 3 { 8 - h as u8 } else { 0 };
        }
        Self { bytes: b }
    }
    fn parse(b: &[u8]) -> Result<Self, String> {
        if b.len() != 130
            || b[0] != 1
            || b[2..66].iter().any(|&h| h > 32)
            || b[66..].iter().any(|&w| w > 168)
            || b[1] as u32 + b[2..66].iter().map(|&v| v as u32).sum::<u32>() != 232
            || b[66..].iter().map(|&v| v as u32).sum::<u32>() != 168
        {
            return Err("invalid basin payload".into());
        }
        Ok(Self {
            bytes: b.try_into().unwrap(),
        })
    }
}
fn tile(slot: u32, e: Basin) -> Option<field::Tile> {
    let i = slot as usize;
    if i >= 64 {
        return None;
    }
    let moisture = (e.bytes[66 + i] as f32 / 8.0).min(1.0);
    Some(field::Tile {
        cells: 8,
        origin: ((slot % 8) as f32 - 4.0, (slot / 8) as f32 - 4.0),
        extent: 1.0,
        base_height: e.bytes[2 + i] as f32 / 16.0,
        amplitude: 0.025,
        moisture,
        rgb: (
            0.55 - 0.3 * moisture,
            0.43 + 0.08 * moisture,
            0.24 + 0.45 * moisture,
        ),
    })
}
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
fn valid(s: &SceneState) -> bool {
    (0..1_000_000).contains(&s.phase_milli)
        && (5..=60).contains(&s.speed_milli)
        && (-500..=500).contains(&s.marker_offset_milli)
        && (1..=8).contains(&s.gain)
}
#[derive(Clone, Copy)]
struct Sent {
    epoch: u64,
    revision: u64,
    basin: Basin,
    slots: u32,
    cells: u32,
}
struct State {
    scene: SceneState,
    basin: Basin,
    revision: u64,
    selected: u8,
    orbit: i32,
    zoom: i32,
    intent: Option<[u8; 2]>,
    sent: Option<Sent>,
    viewport_dirty: bool,
}
impl State {
    fn new(gain: i32) -> Self {
        Self {
            scene: initial(gain),
            basin: Basin::initial(),
            revision: 0,
            selected: 27,
            orbit: 0,
            zoom: 850,
            intent: None,
            sent: None,
            viewport_dirty: true,
        }
    }
}
thread_local! {static STATE:RefCell<State>=RefCell::new(State::new(2));}
fn frame(s: &State, mesh: Option<Mesh>) -> Frame {
    let a = s.orbit as f32 * (std::f32::consts::TAU / 6284.0);
    let distance = 2.5 + s.zoom as f32 * 0.01;
    let target = (0.0, -0.2, 0.0);
    Frame {
        tick: s.scene.tick,
        revision: s.revision,
        camera: Camera {
            eye: (
                distance * a.sin(),
                0.6 + s.zoom as f32 * 0.008,
                -distance * a.cos(),
            ),
            target,
            fov_y: 0.85,
        },
        sun: (-0.4082483, 0.8164966, -0.4082483),
        sky: (0.055, 0.075, 0.11),
        mesh,
    }
}
struct Game;
impl replica::Guest for Game {
    fn receive(revision: u64, payload: Vec<u8>) -> Result<(), String> {
        let basin = Basin::parse(&payload)?;
        STATE.with(|c| {
            let mut s = c.borrow_mut();
            if revision < s.revision {
                return Err("stale revision".into());
            }
            if revision == s.revision {
                return if basin == s.basin {
                    Ok(())
                } else {
                    Err("revision conflicts with existing state".into())
                };
            }
            s.basin = basin;
            s.revision = revision;
            s.intent = None;
            s.viewport_dirty = true;
            Ok(())
        })
    }
    fn take_intent() -> Option<Vec<u8>> {
        STATE.with(|c| c.borrow_mut().intent.take().map(|v| v.to_vec()))
    }
}
impl simulation::Guest for Game {
    fn init(gain: i32) -> Result<SceneState, String> {
        let s = initial(gain);
        if !valid(&s) {
            return Err("scene out of bounds".into());
        }
        STATE.with(|c| *c.borrow_mut() = State::new(gain));
        Ok(s)
    }
    fn restore(s: SceneState) -> Result<SceneState, String> {
        if !valid(&s) {
            return Err("scene out of bounds".into());
        }
        STATE.with(|c| c.borrow_mut().scene = s);
        Ok(s)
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
                        return Err("advance out of bounds".into());
                    }
                    if !s.paused {
                        s.phase_milli = (s.phase_milli + d * s.gain).rem_euclid(1_000_000)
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
        STATE.with(|c| {let s=c.borrow(); format!(r#"{{"type":"column","key":"hud","children":[{{"type":"text","key":"status","text":"Selected slot {} | World revision {}"}},{{"type":"text","key":"help","text":"A/D orbit | W/S select | E dig | Space flow | R fill | Up/Down zoom"}}]}}"#,s.selected,s.revision)})
    }
}
impl viewport::Guest for Game {
    fn set_input(held: u32, pressed: u32, _dx: f32, _dy: f32, ms: u32) {
        STATE.with(|c| {
            let mut s = c.borrow_mut();
            let d = i32::from(held & 8 != 0) - i32::from(held & 2 != 0);
            s.orbit = (s.orbit + d * ms.min(100) as i32).rem_euclid(6284);
            let z = i32::from(held & 2048 != 0) - i32::from(held & 1024 != 0);
            s.zoom = (s.zoom + z * ms.min(100) as i32 / 5).clamp(0, 2500);
            if pressed & 1 != 0 {
                s.selected = s.selected.saturating_sub(1)
            }
            if pressed & 4 != 0 {
                s.selected = s.selected.saturating_add(1).min(63)
            }
            if s.intent.is_none() {
                s.intent = if pressed & 64 != 0 {
                    Some([1, s.selected])
                } else if pressed & 128 != 0 {
                    Some([2, s.selected])
                } else if pressed & 16 != 0 {
                    Some([3, 0])
                } else {
                    None
                };
            }
        });
    }
    fn render(resident: Option<u64>) -> Frame {
        STATE.with(|c| {
            let mut s = c.borrow_mut();
            let needs = s.viewport_dirty || resident != Some(s.revision);
            s.viewport_dirty = false;
            frame(&s, needs.then(|| cpu_mesh::mesh(s.basin)))
        })
    }
}
impl field::Guest for Game {
    fn render_field(epoch: u64, base: Option<u64>, capacity: field::Limits) -> field::Proposal {
        STATE.with(|c| {
            let mut s = c.borrow_mut();
            let cells = if capacity.max_cells >= 8 { 8 } else { 0 };
            let slots = if cells == 0 {
                0
            } else {
                capacity.slots.min(64)
            };
            let old = s.sent;
            let update = match (base, old) {
                (Some(b), Some(old))
                    if old.epoch == epoch
                        && old.revision == b
                        && old.slots == slots
                        && old.cells == cells
                        && b == s.revision =>
                {
                    field::Change::Reuse
                }
                (Some(b), Some(old))
                    if old.epoch == epoch
                        && old.revision == b
                        && old.slots == slots
                        && old.cells == cells
                        && b < s.revision
                        && slots > 0 =>
                {
                    let mut edits: Vec<_> = (0..slots)
                        .filter(|&i| {
                            old.basin.bytes[2 + i as usize] != s.basin.bytes[2 + i as usize]
                                || old.basin.bytes[66 + i as usize]
                                    != s.basin.bytes[66 + i as usize]
                        })
                        .map(|slot| field::Edit {
                            slot,
                            value: tile(slot, s.basin),
                        })
                        .collect();
                    if edits.is_empty() {
                        edits.push(field::Edit {
                            slot: 0,
                            value: tile(0, s.basin),
                        });
                    }
                    field::Change::Patch(edits)
                }
                _ => field::Change::Replace(
                    (0..slots)
                        .map(|slot| field::Page {
                            slot,
                            data: tile(slot, s.basin).unwrap(),
                        })
                        .collect(),
                ),
            };
            s.sent = Some(Sent {
                epoch,
                revision: s.revision,
                basin: s.basin,
                slots,
                cells,
            });
            field::Proposal {
                epoch,
                base,
                view: frame(&s, None),
                update,
            }
        })
    }
}
impl checkpoint::Guest for Game {
    fn save_logical() -> checkpoint::Payload {
        STATE.with(|c| {
            let s = c.borrow();
            let mut b = Vec::with_capacity(147);
            b.extend_from_slice(&s.revision.to_le_bytes());
            b.extend_from_slice(&s.basin.bytes);
            b.push(s.selected);
            b.extend_from_slice(&s.orbit.to_le_bytes());
            b.extend_from_slice(&s.zoom.to_le_bytes());
            checkpoint::Payload {
                schema: "spillway.basin".into(),
                version: 1,
                bytes: b,
            }
        })
    }
    fn load_logical(p: checkpoint::Payload) -> Result<(), String> {
        let b = &p.bytes;
        if p.schema != "spillway.basin" || p.version != 1 || b.len() != 147 {
            return Err("invalid checkpoint".into());
        }
        let rev = u64::from_le_bytes(b[..8].try_into().unwrap());
        let basin = Basin::parse(&b[8..138])?;
        let selected = b[138];
        let orbit = i32::from_le_bytes(b[139..143].try_into().unwrap());
        let zoom = i32::from_le_bytes(b[143..147].try_into().unwrap());
        if selected >= 64 || !(0..6284).contains(&orbit) || !(0..=2500).contains(&zoom) {
            return Err("invalid local view".into());
        }
        STATE.with(|c| {
            let mut s = c.borrow_mut();
            s.revision = rev;
            s.basin = basin;
            s.selected = selected;
            s.orbit = orbit;
            s.zoom = zoom;
            s.intent = None;
            s.sent = None;
            s.viewport_dirty = true;
        });
        Ok(())
    }
}
export!(Game);
