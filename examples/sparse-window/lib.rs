//! Bounded single-layer sparse-world component. See README for limitations.
wit_bindgen::generate!({ world: "spatial-game", path: "wit" });
use exports::loopkit::game::{
    camera_v1 as camera, checkpoint_v1 as checkpoint, simulation, stream_v1 as stream, viewport,
};
use simulation::{Command, SceneState};
use std::cell::RefCell;
use viewport::{Camera, Frame, Mesh, Vertex};

const SIDE: usize = 128; // 8 chunks x 16 cells
const QUADS: usize = SIDE * SIDE;
const NV: usize = QUADS * 4;
const NI: usize = QUADS * 6;
const FAR_ANCHOR: i64 = 1_i64 << 38;
const MAX_REV: u64 = u64::MAX - 1;
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Logical {
    scale: u8,
    far: bool,
    edits: [bool; 2],
    rev: u64,
}
#[derive(Clone, Copy)]
struct Picture {
    logical: Logical,
    center: i32,
}
struct State {
    scene: SceneState,
    logical: Logical,
    sent: Option<(u64, u64, Picture)>,
    dirty: bool,
}
fn initial() -> SceneState {
    SceneState {
        tick: 0,
        phase_milli: 0,
        paused: false,
        speed_milli: 0,
        marker_offset_milli: 0,
        gain: 0,
        show_details: true,
    }
}
fn fresh() -> State {
    State {
        scene: initial(),
        logical: Logical {
            scale: 0,
            far: false,
            edits: [false; 2],
            rev: 1,
        },
        sent: None,
        dirty: true,
    }
}
thread_local! { static STATE:RefCell<State> = RefCell::new(fresh()); }
fn width(l: Logical) -> i32 {
    [8, 32, 128][l.scale as usize]
}
fn center(s: SceneState) -> i32 {
    s.marker_offset_milli.div_euclid(1000)
}
fn pic(s: &State) -> Picture {
    Picture {
        logical: s.logical,
        center: center(s.scene),
    }
}
fn valid_scene(s: SceneState) -> bool {
    (-3_141..=3_141).contains(&s.phase_milli)
        && (-64_000..=63_999).contains(&s.marker_offset_milli)
        && (-3000..=3000).contains(&s.speed_milli)
        && (-1_000_000..=1_000_000).contains(&s.gain)
}
fn anchor(l: Logical) -> i64 {
    if l.far { FAR_ANCHOR } else { 0 }
}
// Missing is not air. World is a half-open cube, with one authored solid layer y=0.
#[derive(Debug, PartialEq, Eq)]
enum Sample {
    Missing,
    Empty,
    Solid,
}
fn sample(l: Logical, chunk: (i64, i64, i64), cell: (u8, u8, u8)) -> Sample {
    if cell.0 >= 16 || cell.1 >= 16 || cell.2 >= 16 {
        return Sample::Missing;
    }
    let a = anchor(l);
    let h = i64::from(width(l) / 2);
    if [chunk.0, chunk.1, chunk.2].into_iter().any(|v| {
        let d = i128::from(v) - i128::from(a);
        d < -i128::from(h) || d >= i128::from(h)
    }) {
        return Sample::Missing;
    }
    if chunk.1 != a || cell.1 != 0 {
        return Sample::Empty;
    }
    if chunk.0 == a && chunk.2 == a && cell.0 == 8 && cell.2 == 8 && l.edits[l.far as usize] {
        Sample::Empty
    } else {
        Sample::Solid
    }
}
fn cell_at(p: Picture, i: usize) -> (i64, i64, u8, u8) {
    let a = anchor(p.logical);
    let x = i % SIDE;
    let z = i / SIDE;
    (
        a + i64::from(p.center) + (x / 16) as i64 - 4,
        a + (z / 16) as i64 - 4,
        (x % 16) as u8,
        (z % 16) as u8,
    )
}
fn quad(p: Picture, i: usize) -> [Vertex; 4] {
    let (cx, cz, x, z) = cell_at(p, i);
    let a = anchor(p.logical);
    let matter = sample(p.logical, (cx, a, cz), (x, 0, z));
    let px = (i % SIDE) as f32 / 16.0 - 4.0;
    let pz = (i / SIDE) as f32 / 16.0 - 4.0;
    let d = if matter == Sample::Solid {
        1.0 / 16.0
    } else {
        0.0
    };
    let t = ((cx - a).rem_euclid(3) + (cz - a).rem_euclid(3)) as f32;
    let color = (0.15 + t * 0.035, 0.42 + t * 0.045, 0.20);
    let v = |x, z| Vertex {
        position: (x, 0.0, z),
        normal: (0.0, 1.0, 0.0),
        color,
    };
    [v(px, pz), v(px, pz + d), v(px + d, pz), v(px + d, pz + d)]
}
fn mesh(p: Picture) -> Mesh {
    let mut vertices = Vec::with_capacity(NV);
    let mut indices = Vec::with_capacity(NI);
    for i in 0..QUADS {
        vertices.extend(quad(p, i));
        let a = (i * 4) as u32;
        indices.extend_from_slice(&[a, a + 1, a + 2, a + 2, a + 1, a + 3]);
    }
    Mesh { vertices, indices }
}
fn placement() -> stream::Placement {
    stream::Placement {
        first: 0,
        count: NI as u32,
        right: (1., 0., 0.),
        up: (0., 1., 0.),
        forward: (0., 0., 1.),
        origin: (0., 0., 0.),
    }
}
fn frame(s: &State, m: Option<Mesh>) -> Frame {
    let angle = s.scene.phase_milli as f32 / 1000.0;
    let frac = (s.scene.marker_offset_milli.rem_euclid(1000) as f32) / 1000.;
    Frame {
        tick: s.scene.tick,
        revision: s.logical.rev,
        camera: Camera {
            eye: (frac + 2.5 * angle.sin(), 2.5, -2.5 * angle.cos()),
            target: (frac, 0., 0.),
            fov_y: 0.9,
        },
        sun: (-0.4082483, 0.8164966, -0.4082483),
        sky: (0.06, 0.09, 0.13),
        mesh: m,
    }
}
fn changed(s: &mut State) -> bool {
    if s.logical.rev >= MAX_REV {
        return false;
    }
    s.logical.rev += 1;
    s.dirty = true;
    true
}
fn patch(old: Picture, new: Picture) -> stream::Delta {
    let mut vertices = Vec::new();
    // Only the one authored site can change; find it directly without a window scan.
    let x = 4 - new.center;
    if (0..8).contains(&x) {
        let i = (4 * 16 + 8) * SIDE + (x as usize * 16 + 8);
        if old.logical.edits[old.logical.far as usize]
            != new.logical.edits[new.logical.far as usize]
        {
            vertices.push(stream::VertexSpan {
                first: (i * 4) as u32,
                values: quad(new, i).into(),
            });
        }
    }
    stream::Delta {
        vertex_count: NV as u32,
        index_count: NI as u32,
        placement_count: 1,
        vertices,
        colors: vec![],
        indices: vec![],
        placements: vec![],
    }
}
struct Game;
impl simulation::Guest for Game {
    fn init(_gain: i32) -> Result<SceneState, String> {
        STATE.with(|s| {
            *s.borrow_mut() = fresh();
        });
        Ok(initial())
    }
    fn restore(scene: SceneState) -> Result<SceneState, String> {
        if !valid_scene(scene) {
            return Err("invalid scene".into());
        }
        STATE.with(|s| {
            let mut s = s.borrow_mut();
            s.scene = scene;
            s.sent = None;
            s.dirty = true;
        });
        Ok(scene)
    }
    fn snapshot() -> SceneState {
        STATE.with(|s| s.borrow().scene)
    }
    fn step(cmd: Command) -> Result<SceneState, String> {
        STATE.with(|s| {
            let mut s = s.borrow_mut();
            if s.scene.tick == u64::MAX || s.logical.rev == MAX_REV {
                return Err("terminal tick or geometry revision".into());
            }
            let mut n = s.scene;
            match cmd {
                Command::Advance(v) => {
                    n.phase_milli = n.phase_milli.saturating_add(v).clamp(-3141, 3141)
                }
                Command::SetPaused(v) => n.paused = v,
                Command::TogglePaused => n.paused = !n.paused,
                Command::AdjustSpeed(v) => n.speed_milli = v.clamp(-3000, 3000),
                Command::NudgeMarker(v) => {
                    n.marker_offset_milli =
                        n.marker_offset_milli.saturating_add(v).clamp(-4000, 3999)
                }
                Command::ToggleDetails => n.show_details = !n.show_details,
            };
            if center(n) != center(s.scene) && !changed(&mut s) {
                return Err("revision exhausted".into());
            }
            n.tick = n.tick.saturating_add(1);
            s.scene = n;
            Ok(n)
        })
    }
    fn render_hud_json(_interactive: bool) -> String {
        STATE.with(|s| { let s=s.borrow(); format!("{{\"type\":\"column\",\"key\":\"hud\",\"children\":[{{\"type\":\"text\",\"key\":\"title\",\"text\":\"Sparse slice: {}³ chunks, site (0,0,0)/(8,0,8) {}\"}},{{\"type\":\"text\",\"key\":\"help\",\"text\":\"Space scale  E edit  R rebase  A/D orbit  W/S travel\"}}]}}",width(s.logical),if s.logical.edits[s.logical.far as usize] {"empty"}else{"solid"}) })
    }
}
impl viewport::Guest for Game {
    fn set_input(held: u32, pressed: u32, _dx: f32, _dy: f32, ms: u32) {
        STATE.with(|s| {
            let mut s = s.borrow_mut();
            if s.scene.tick == u64::MAX || s.logical.rev == MAX_REV {
                return;
            }
            let dt = ms.min(100) as i32;
            let mut n = s.scene;
            let dir = i32::from(held & 8 != 0) - i32::from(held & 2 != 0);
            n.phase_milli = (n.phase_milli + dir * dt).clamp(-3141, 3141);
            let move_dir = i32::from(held & 1 != 0) - i32::from(held & 4 != 0);
            let half = width(s.logical) / 2;
            let target = n.marker_offset_milli.saturating_add(move_dir * dt * 2);
            if target >= -half * 1000 && target < half * 1000 {
                n.marker_offset_milli = target;
            }
            let mut l = s.logical;
            if pressed & 16 != 0 {
                l.scale = (l.scale + 1) % 3;
                let half = width(l) / 2;
                if n.marker_offset_milli < -half * 1000 || n.marker_offset_milli >= half * 1000 {
                    l.scale = s.logical.scale;
                }
            }
            if pressed & 64 != 0 {
                let i = l.far as usize;
                l.edits[i] = !l.edits[i];
            }
            if pressed & 128 != 0 {
                l.far = !l.far;
            }
            let geom = center(n) != center(s.scene)
                || l.far != s.logical.far
                || l.edits != s.logical.edits
                || (l.scale != s.logical.scale && center(n) != 0);
            if geom && !changed(&mut s) {
                return;
            }
            l.rev = s.logical.rev;
            s.logical = l;
            s.scene = n;
        });
    }
    fn render(resident: Option<u64>) -> Frame {
        STATE.with(|s| {
            let mut s = s.borrow_mut();
            let m = if s.dirty || resident != Some(s.logical.rev) {
                Some(mesh(pic(&s)))
            } else {
                None
            };
            s.dirty = false;
            frame(&s, m)
        })
    }
}
impl stream::Guest for Game {
    fn render_resident(epoch: u64, base: Option<u64>) -> stream::Proposal {
        STATE.with(|s| {
            let mut s = s.borrow_mut();
            let p = pic(&s);
            let rev = s.logical.rev;
            let (update, m) = match (base, s.sent) {
                (Some(b), Some((e, r, _))) if e == epoch && b == r && r == rev => {
                    (stream::Change::Reuse, None)
                }
                (Some(b), Some((e, r, old)))
                    if e == epoch
                        && b == r
                        && r < rev
                        // Site coordinates and colors are anchor-relative. With
                        // identical local bounds only the authored cell can differ.
                        && old.center == p.center
                        && (old.logical.scale == p.logical.scale || p.center == 0) =>
                {
                    (stream::Change::Patch(patch(old, p)), None)
                }
                _ => (stream::Change::Replace(vec![placement()]), Some(mesh(p))),
            };
            s.sent = Some((epoch, rev, p));
            stream::Proposal {
                epoch,
                base,
                view: frame(&s, m),
                update,
            }
        })
    }
}
impl camera::Guest for Game {
    fn view_pose(tick: u64, revision: u64) -> camera::Pose {
        STATE.with(|s| {
            let s = s.borrow();
            let a = anchor(s.logical) as f64;
            let c = f64::from(center(s.scene));
            let angle = s.scene.phase_milli as f64 / 1000.;
            let frac = f64::from(s.scene.marker_offset_milli.rem_euclid(1000)) / 1000.;
            let ex = 2.5 * angle.sin();
            let ez = -2.5 * angle.cos();
            let len = (2.5_f64 * 2.5 + 2.5 * 2.5).sqrt();
            // Use the same lattice at either anchor, so a pure rebase does not
            // nudge an edge across a pixel. One step is 1/1024 of a cell.
            let snap = |v: f64| (v * 16384.).round() / 16384.;
            camera::Pose {
                tick,
                revision,
                anchor: (a + c, a, a),
                eye: (a + c + snap(frac + ex), a + 2.5, a + snap(ez)),
                direction: (-ex / len, -2.5 / len, -ez / len),
                up: (0., 1., 0.),
                fov_y: 0.9,
                near: 0.02,
                far: 1024.,
            }
        })
    }
}
impl checkpoint::Guest for Game {
    fn save_logical() -> checkpoint::Payload {
        STATE.with(|s| {
            let l = s.borrow().logical;
            let mut bytes = vec![l.scale, l.far as u8, l.edits[0] as u8, l.edits[1] as u8];
            bytes.extend_from_slice(&l.rev.to_le_bytes());
            checkpoint::Payload {
                schema: "loopkit.sparse-window".into(),
                version: 1,
                bytes,
            }
        })
    }
    fn load_logical(p: checkpoint::Payload) -> Result<(), String> {
        if p.schema != "loopkit.sparse-window" || p.version != 1 || p.bytes.len() != 12 {
            return Err("invalid checkpoint envelope".into());
        }
        let b = &p.bytes;
        let rev = u64::from_le_bytes(b[4..12].try_into().unwrap());
        if b[0] > 2 || b[1] > 1 || b[2] > 1 || b[3] > 1 || rev == 0 || rev > MAX_REV {
            return Err("invalid checkpoint values".into());
        }
        let l = Logical {
            scale: b[0],
            far: b[1] != 0,
            edits: [b[2] != 0, b[3] != 0],
            rev,
        };
        STATE.with(|s| {
            let mut s = s.borrow_mut();
            let half = width(l) * 500;
            if !(-half..half).contains(&s.scene.marker_offset_milli) {
                return Err("eye outside saved world".into());
            }
            s.logical = l;
            s.sent = None;
            s.dirty = true;
            Ok(())
        })
    }
}
export!(Game);
#[cfg(test)]
mod tests;
