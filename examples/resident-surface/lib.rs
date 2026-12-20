//! Deterministic scientific surface viewer; no host-side extensions required.
wit_bindgen::generate!({ world: "resident-game", path: "wit" });
use exports::loopkit::game::{simulation, stream_v1 as stream, viewport};
use simulation::{Command, SceneState};
use std::cell::RefCell;
use viewport::{Camera, Frame, Mesh, Vertex};

const N: usize = 306;
const GRID: usize = N * N;
const DUP: usize = 40_000; // Preserve seams as separately addressable samples.
const MARK: usize = GRID + DUP;
const BASE_V: usize = MARK + 4;
const MAIN_I: usize = (N - 1) * (N - 1) * 6;
const BASE_I: usize = MAIN_I + 6;
const T: usize = 30;
const TAIL_V: usize = T * T;
const TAIL_I: usize = (T - 1) * (T - 1) * 6;
const COLOR_START: usize = 140 * N + 130;
const COLOR_LEN: usize = 32;

fn initial(gain: i32) -> SceneState {
    SceneState {
        tick: 0,
        phase_milli: 0,
        paused: false,
        speed_milli: 0,
        marker_offset_milli: 0,
        gain,
        show_details: true,
    }
}
struct State {
    scene: SceneState,
    rev: u64,
    sent: Option<(u64, u64, SceneState)>,
}
thread_local! { static STATE:RefCell<State> = RefCell::new(State{scene:initial(2),rev:1,sent:None}); }
fn tail(s: &SceneState) -> bool {
    s.gain >= 0
}
fn same_geometry(a: &SceneState, b: &SceneState) -> bool {
    a.marker_offset_milli == b.marker_offset_milli
        && a.show_details == b.show_details
        && tail(a) == tail(b)
}
fn commit(s: SceneState, reset: bool) -> Result<SceneState, String> {
    if !(-2500..=2500).contains(&s.marker_offset_milli) || !(-3000..=3000).contains(&s.phase_milli)
    {
        return Err("state outside viewer bounds".into());
    }
    STATE.with(|c| {
        let mut st = c.borrow_mut();
        if reset || !same_geometry(&st.scene, &s) {
            st.rev = st.rev.checked_add(1).expect("revision exhausted");
        }
        if reset {
            st.sent = None;
        }
        st.scene = s;
    });
    Ok(s)
}
fn height(x: f32, z: f32) -> f32 {
    0.7 * (-0.32 * (x * x + z * z)).exp() + 0.25 * (1.7 * x).sin() * (1.4 * z).cos()
}
fn sample(x: f32, z: f32, highlighted: bool) -> Vertex {
    let y = height(x, z);
    let e = 0.01;
    let dx = (height(x + e, z) - height(x - e, z)) / (2.0 * e);
    let dz = (height(x, z + e) - height(x, z - e)) / (2.0 * e);
    let l = (dx * dx + 1.0 + dz * dz).sqrt();
    let t = ((y + 0.3) / 1.35).clamp(0.0, 1.0);
    let color = if highlighted {
        (1.0, 0.12, 0.08)
    } else {
        (
            0.06 + 0.85 * t,
            0.24 + 0.60 * (1.0 - (2.0 * t - 1.0).abs()),
            0.85 - 0.72 * t,
        )
    };
    Vertex {
        position: (x, y, z),
        normal: (-dx / l, 1.0 / l, -dz / l),
        color,
    }
}
fn grid_vertex(i: usize, s: &SceneState) -> Vertex {
    let x = (i % N) as f32 * 8.0 / (N - 1) as f32 - 4.0;
    let z = (i / N) as f32 * 8.0 / (N - 1) as f32 - 4.0;
    sample(
        x,
        z,
        !s.show_details && (COLOR_START..COLOR_START + COLOR_LEN).contains(&i),
    )
}
fn vertex(i: usize, s: &SceneState) -> Vertex {
    if i < GRID {
        grid_vertex(i, s)
    } else if i < MARK {
        let cell = i - GRID;
        let row = cell / (N - 1);
        let col = cell % (N - 1);
        grid_vertex(row * N + col, s)
    } else if i < BASE_V {
        let (x, y, z) = match i - MARK {
            0 => (0.0, 0.0, -3.7),
            1 => (0.0, 1.55, -3.7),
            2 => (0.0, 1.55, 3.7),
            _ => (0.0, 0.0, 3.7),
        };
        Vertex {
            position: (x, y, z),
            normal: (-1.0, 0.0, 0.0),
            color: (1.0, 0.82, 0.12),
        }
    } else {
        let j = i - BASE_V;
        let x = 4.15 + (j % T) as f32 * 1.4 / (T - 1) as f32;
        let z = (j / T) as f32 * 3.0 / (T - 1) as f32 - 1.5;
        let mut v = sample(x, z, false);
        v.position.1 += 0.15;
        v
    }
}
fn counts(s: &SceneState) -> (usize, usize, usize) {
    if tail(s) {
        (BASE_V + TAIL_V, BASE_I + TAIL_I, 4)
    } else {
        (BASE_V, BASE_I, 3)
    }
}
fn main_indices() -> Vec<u32> {
    let mut out = Vec::with_capacity(MAIN_I);
    for r in 0..N - 1 {
        for c in 0..N - 1 {
            let k = r * (N - 1) + c;
            let a = if k < DUP { GRID + k } else { r * N + c };
            let b = r * N + c + 1;
            let d = (r + 1) * N + c;
            let e = d + 1;
            out.extend_from_slice(&[a as u32, d as u32, b as u32, b as u32, d as u32, e as u32]);
        }
    }
    out
}
fn tail_indices() -> Vec<u32> {
    let mut out = Vec::with_capacity(TAIL_I);
    for r in 0..T - 1 {
        for c in 0..T - 1 {
            let a = BASE_V + r * T + c;
            let b = a + 1;
            let d = a + T;
            let e = d + 1;
            out.extend_from_slice(&[a as u32, d as u32, b as u32, b as u32, d as u32, e as u32]);
        }
    }
    out
}
fn placement(i: usize, s: &SceneState) -> stream::Placement {
    let (first, count, origin) = match i {
        0 => (0, MAIN_I, (0.0, 0.0, 0.0)),
        1 => (
            MAIN_I,
            6,
            (-1.5 + s.marker_offset_milli as f32 / 1000.0, 0.3, 0.0),
        ),
        2 => (MAIN_I, 6, (1.5, 0.3, 0.0)),
        _ => (BASE_I, TAIL_I, (0.0, 0.0, 0.0)),
    };
    stream::Placement {
        first: first as u32,
        count: count as u32,
        right: (1.0, 0.0, 0.0),
        up: (0.0, 1.0, 0.0),
        forward: (0.0, 0.0, 1.0),
        origin,
    }
}
fn placements(s: &SceneState) -> Vec<stream::Placement> {
    (0..counts(s).2).map(|i| placement(i, s)).collect()
}
fn mesh(s: &SceneState, flatten: bool) -> Mesh {
    let (nv, _, _) = counts(s);
    let mut vertices: Vec<_> = (0..nv).map(|i| vertex(i, s)).collect();
    let mut indices = main_indices();
    indices.extend_from_slice(&[
        MARK as u32,
        (MARK + 1) as u32,
        (MARK + 2) as u32,
        MARK as u32,
        (MARK + 2) as u32,
        (MARK + 3) as u32,
    ]);
    if tail(s) {
        indices.extend(tail_indices());
    }
    if flatten {
        // The two draws share local geometry; duplicate only the four marker vertices.
        let first = placement(1, s).origin;
        for v in &mut vertices[MARK..BASE_V] {
            v.position.0 += first.0;
            v.position.1 += first.1;
        }
        let second = placement(2, s).origin;
        let start = vertices.len() as u32;
        for i in MARK..BASE_V {
            let mut v = vertex(i, s);
            v.position.0 += second.0;
            v.position.1 += second.1;
            vertices.push(v);
        }
        indices.extend_from_slice(&[start, start + 1, start + 2, start, start + 2, start + 3]);
    }
    Mesh { vertices, indices }
}
fn frame(s: &SceneState, rev: u64, mesh: Option<Mesh>) -> Frame {
    let angle = 0.55 + s.phase_milli as f32 / 1000.0;
    Frame {
        tick: s.tick,
        revision: rev,
        camera: Camera {
            eye: (9.5 * angle.sin(), 7.0, -9.5 * angle.cos()),
            target: (0.3, 0.2, 0.0),
            fov_y: 0.85,
        },
        sun: (-0.4082483, 0.8164966, -0.4082483),
        sky: (0.055, 0.075, 0.11),
        mesh,
    }
}
fn delta(a: &SceneState, b: &SceneState) -> stream::Delta {
    let (ov, oi, op) = counts(a);
    let (nv, ni, np) = counts(b);
    let mut vertices = vec![];
    let mut colors = vec![];
    let mut indices = vec![];
    let mut ps = vec![];
    if a.show_details != b.show_details {
        colors.push(stream::ColorSpan {
            first: COLOR_START as u32,
            values: (COLOR_START..COLOR_START + COLOR_LEN)
                .map(|i| vertex(i, b).color)
                .collect(),
        });
    }
    if nv > ov {
        vertices.push(stream::VertexSpan {
            first: ov as u32,
            values: (ov..nv).map(|i| vertex(i, b)).collect(),
        });
        indices.push(stream::IndexSpan {
            first: oi as u32,
            values: tail_indices(),
        });
        ps.push(stream::PlacementSpan {
            first: op as u32,
            values: vec![placement(3, b)],
        });
    }
    if a.marker_offset_milli != b.marker_offset_milli {
        ps.insert(
            0,
            stream::PlacementSpan {
                first: 1,
                values: vec![placement(1, b)],
            },
        );
    }
    stream::Delta {
        vertex_count: nv as u32,
        index_count: ni as u32,
        placement_count: np as u32,
        vertices,
        colors,
        indices,
        placements: ps,
    }
}
struct Game;
impl simulation::Guest for Game {
    fn init(gain: i32) -> Result<SceneState, String> {
        commit(initial(gain), true)
    }
    fn restore(s: SceneState) -> Result<SceneState, String> {
        commit(s, true)
    }
    fn snapshot() -> SceneState {
        STATE.with(|s| s.borrow().scene)
    }
    fn step(cmd: Command) -> Result<SceneState, String> {
        let mut s = Self::snapshot();
        match cmd {
            Command::Advance(n) => {
                s.phase_milli = s.phase_milli.saturating_add(n).clamp(-3000, 3000)
            }
            Command::NudgeMarker(n) => {
                s.marker_offset_milli = s.marker_offset_milli.saturating_add(n).clamp(-2500, 2500)
            }
            Command::SetPaused(v) => s.paused = v,
            Command::TogglePaused => s.paused = !s.paused,
            Command::AdjustSpeed(n) => s.speed_milli = n,
            Command::ToggleDetails => s.show_details = !s.show_details,
        };
        s.tick = s.tick.saturating_add(1);
        commit(s, false)
    }
    fn render_hud_json(interactive: bool) -> String {
        let s = Self::snapshot();
        let x = -1.5 + s.marker_offset_milli as f32 / 1000.;
        serde_json::json!({"type":"column","key":"hud","children":[
            {"type":"text","key":"title","text":"Surface analysis"},
            {"type":"text","key":"section","text":format!("Section A  x = {x:+.2}   /   B  +1.50")},
            {"type":"button","key":"marker-left","label":"Move A left","disabled":!interactive || s.marker_offset_milli <= -2500},
            {"type":"button","key":"marker-right","label":"Move A right","disabled":!interactive || s.marker_offset_milli >= 2500},
            {"type":"toggle","key":"details","label":"Highlight 32 samples","value":!s.show_details,"disabled":!interactive},
            {"type":"text","key":"help","text":"A/D orbit   W move   Space highlight   E extension"}
        ]}).to_string()
    }
}
impl viewport::Guest for Game {
    fn set_input(held: u32, pressed: u32, _dx: f32, _dy: f32, ms: u32) {
        let mut s = <Self as simulation::Guest>::snapshot();
        let dt = ms.min(100) as i32;
        let dir = i32::from(held & 8 != 0) - i32::from(held & 2 != 0);
        s.phase_milli = s.phase_milli.saturating_add(dir * dt).clamp(-3000, 3000);
        if held & 1 != 0 {
            s.marker_offset_milli = s.marker_offset_milli.saturating_add(dt).min(2500);
        }
        if pressed & 16 != 0 {
            s.show_details = !s.show_details;
        }
        if pressed & 64 != 0 {
            s.gain = !s.gain;
        }
        let _ = commit(s, false);
    }
    fn render(resident: Option<u64>) -> Frame {
        STATE.with(|c| {
            let st = c.borrow();
            frame(
                &st.scene,
                st.rev,
                (resident != Some(st.rev)).then(|| mesh(&st.scene, true)),
            )
        })
    }
}
impl stream::Guest for Game {
    fn render_resident(epoch: u64, base: Option<u64>) -> stream::Proposal {
        STATE.with(|c| {
            let mut st = c.borrow_mut();
            let s = st.scene;
            let rev = st.rev;
            let (update, data) = match (base, st.sent) {
                (Some(b), Some((e, r, _))) if e == epoch && b == r && b == rev => {
                    (stream::Change::Reuse, None)
                }
                (Some(b), Some((e, r, old))) if e == epoch && b == r && b < rev => {
                    (stream::Change::Patch(delta(&old, &s)), None)
                }
                _ => (
                    stream::Change::Replace(placements(&s)),
                    Some(mesh(&s, false)),
                ),
            };
            st.sent = Some((epoch, rev, s));
            stream::Proposal {
                epoch,
                base,
                view: frame(&s, rev, data),
                update,
            }
        })
    }
}
export!(Game);
#[cfg(test)]
mod tests;
