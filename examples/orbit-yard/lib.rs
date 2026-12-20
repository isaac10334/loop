wit_bindgen::generate!({ world: "spatial-game", path: "wit" });
use exports::loopkit::game::{
    camera_v1 as camera, checkpoint_v1 as checkpoint, simulation, stream_v1 as stream, viewport,
};
use simulation::{Command, SceneState};
use std::cell::RefCell;
use viewport::{Camera, Frame, Mesh, Vertex};

const SECTORS: usize = 7;
const N: usize = 9;
const TOP: usize = N * N;
const V: usize = TOP + N + 1;
const I: usize = (N - 1) * (N - 1) * 6 + (N - 1) * 9;
const MAX_REV: u64 = u64::MAX - 1;
#[derive(Clone, Copy)]
struct Logical {
    rev: u64,
    orbit: u32,
    dig: u8,
    fractured: bool,
    far: bool,
    yaw: i32,
    tilt: i32,
    roll: i32,
    zoom: i32,
}
impl Default for Logical {
    fn default() -> Self {
        Self {
            rev: 1,
            orbit: 0,
            dig: 0,
            fractured: false,
            far: false,
            yaw: 450,
            tilt: 450,
            roll: 0,
            zoom: 1800,
        }
    }
}
struct State {
    scene: SceneState,
    logical: Logical,
    sent: Option<(u64, u64, Logical)>,
}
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
thread_local! { static STATE:RefCell<State> = RefCell::new(State{scene:initial(0),logical:Logical::default(),sent:None}); }
fn vertex(sector: usize, i: usize, dig: u8) -> Vertex {
    if i >= TOP {
        if i == TOP + N {
            return Vertex {
                position: (0., -1.6, 0.),
                normal: (0., -1., 0.),
                color: (0.14, 0.19, 0.24),
            };
        }
        let angle = (sector as f32 + (i - TOP) as f32 / (N - 1) as f32) * std::f32::consts::TAU
            / SECTORS as f32;
        return Vertex {
            position: (4.6 * angle.cos(), -0.9, 4.6 * angle.sin()),
            normal: (angle.cos() * 0.7, -0.7141428, angle.sin() * 0.7),
            color: (0.17 + 0.025 * sector as f32, 0.24, 0.25),
        };
    }
    let r = i / N;
    let c = i % N;
    let angle =
        (sector as f32 + c as f32 / (N - 1) as f32) * std::f32::consts::TAU / SECTORS as f32;
    let radius = 0.20 + r as f32 / (N - 1) as f32 * 4.4;
    let x = radius * angle.cos();
    let z = radius * angle.sin();
    let mut y = 1.35 - (radius * radius) * 0.065
        + 0.24 * (angle * 3.0).sin()
        + 0.12 * (radius * 1.7 + angle).cos();
    if sector == 1 && r == 5 && c == 4 {
        y -= dig as f32 / 16.0;
    }
    let colors = [
        (0.25, 0.58, 0.48),
        (0.72, 0.43, 0.24),
        (0.35, 0.48, 0.72),
        (0.69, 0.64, 0.32),
        (0.42, 0.67, 0.61),
        (0.61, 0.40, 0.60),
        (0.32, 0.57, 0.38),
    ];
    let mut color = colors[sector];
    if (sector == 1 && r == 5 && c == 4 && dig > 0) || (sector == 4 && r >= 6 && c >= 5) {
        color = (0.94, 0.78, 0.38);
    }
    if sector == 5 && r == 3 && c == 5 {
        y += 1.4;
        color = (0.93, 0.26, 0.20);
    }
    if sector == 2 && r == 6 && c == 3 {
        y += 0.9;
        color = (0.27, 0.86, 0.91);
    }
    Vertex {
        position: (x, y, z),
        normal: (0.0, 1.0, 0.0),
        color,
    }
}
fn indices() -> Vec<u32> {
    let mut out = Vec::new();
    for s in 0..SECTORS {
        for r in 0..N - 1 {
            for c in 0..N - 1 {
                let a = (s * V + r * N + c) as u32;
                out.extend_from_slice(&[
                    a,
                    a + 1,
                    a + N as u32,
                    a + 1,
                    a + N as u32 + 1,
                    a + N as u32,
                ]);
            }
        }
        for c in 0..N - 1 {
            let top = (s * V + (N - 1) * N + c) as u32;
            let low = (s * V + TOP + c) as u32;
            let center = (s * V + TOP + N) as u32;
            out.extend_from_slice(&[
                top,
                top + 1,
                low,
                top + 1,
                low + 1,
                low,
                center,
                low,
                low + 1,
            ]);
        }
    }
    out
}
fn placement(i: usize, l: Logical) -> stream::Placement {
    let (x, y, z) = if l.fractured {
        // Both paths complete an integral number of turns in 10,000 steps.
        let phase =
            |cycles| (l.orbit * cycles % 10000u32) as f32 * (std::f32::consts::TAU / 10000.);
        let a = (i as f32 * std::f32::consts::TAU / SECTORS as f32) + phase(72u32);
        let d = 1.3 + (i as f32) * 0.20;
        (
            a.cos() * d,
            ((i as f32) * 1.7 + phase(48u32)).sin() * 0.65,
            a.sin() * d,
        )
    } else {
        (0., 0., 0.)
    };
    stream::Placement {
        first: (i * I) as u32,
        count: I as u32,
        right: (1., 0., 0.),
        up: (0., 1., 0.),
        forward: (0., 0., 1.),
        origin: (x, y, z),
    }
}
fn placements(l: Logical) -> Vec<stream::Placement> {
    (0..SECTORS).map(|i| placement(i, l)).collect()
}
fn mesh(l: Logical, flatten: bool) -> Mesh {
    let mut vertices = Vec::new();
    for s in 0..SECTORS {
        let p = placement(s, l).origin;
        for i in 0..V {
            let mut v = vertex(s, i, l.dig);
            if flatten {
                v.position.0 += p.0;
                v.position.1 += p.1;
                v.position.2 += p.2;
            }
            vertices.push(v);
        }
    }
    Mesh {
        vertices,
        indices: indices(),
    }
}
fn camera_vectors(l: Logical) -> ([f64; 3], [f64; 3], [f64; 3]) {
    let yaw = l.yaw as f64 / 1000.;
    let tilt = l.tilt as f64 / 1000.;
    let roll = l.roll as f64 / 1000.;
    let dist = l.zoom as f64 / 100.;
    let radial = [tilt.cos() * yaw.sin(), tilt.sin(), -tilt.cos() * yaw.cos()];
    let eye = [radial[0] * dist, radial[1] * dist, radial[2] * dist];
    let dir = [-radial[0], -radial[1], -radial[2]];
    let up0 = [-tilt.sin() * yaw.sin(), tilt.cos(), tilt.sin() * yaw.cos()];
    let right = [yaw.cos(), 0., yaw.sin()];
    let up = [
        up0[0] * roll.cos() + right[0] * roll.sin(),
        up0[1] * roll.cos(),
        up0[2] * roll.cos() + right[2] * roll.sin(),
    ];
    (eye, dir, up)
}
fn frame(s: SceneState, l: Logical, data: Option<Mesh>) -> Frame {
    let (mut e, _, _) = camera_vectors(l);
    if e[0] * e[0] + e[2] * e[2] <= e[1] * e[1] * 0.000001 {
        e[2] += 0.1;
    }
    Frame {
        tick: s.tick,
        revision: l.rev,
        camera: Camera {
            eye: (e[0] as f32, e[1] as f32, e[2] as f32),
            target: (0., 0., 0.),
            fov_y: 0.9,
        },
        sun: (-0.4082483, 0.8164966, -0.4082483),
        sky: (0.035, 0.055, 0.1),
        mesh: data,
    }
}
fn delta(a: Logical, b: Logical) -> stream::Delta {
    let vertices = if a.dig != b.dig {
        let i = 1 * V + 5 * N + 4;
        vec![stream::VertexSpan {
            first: i as u32,
            values: vec![vertex(1, 5 * N + 4, b.dig)],
        }]
    } else {
        vec![]
    };
    let placements = if a.fractured != b.fractured || (b.fractured && a.orbit != b.orbit) {
        vec![stream::PlacementSpan {
            first: 0,
            values: placements(b),
        }]
    } else {
        vec![]
    };
    stream::Delta {
        vertex_count: (V * SECTORS) as u32,
        index_count: (I * SECTORS) as u32,
        placement_count: SECTORS as u32,
        vertices,
        colors: vec![],
        indices: vec![],
        placements,
    }
}
struct Game;
impl simulation::Guest for Game {
    fn init(gain: i32) -> Result<SceneState, String> {
        STATE.with(|c| {
            let mut s = c.borrow_mut();
            s.scene = initial(gain);
            s.logical = Logical::default();
            s.sent = None;
            Ok(s.scene)
        })
    }
    fn restore(scene: SceneState) -> Result<SceneState, String> {
        STATE.with(|c| {
            let mut s = c.borrow_mut();
            s.scene = scene;
            s.sent = None;
            Ok(scene)
        })
    }
    fn snapshot() -> SceneState {
        STATE.with(|s| s.borrow().scene)
    }
    fn step(cmd: Command) -> Result<SceneState, String> {
        STATE.with(|c| {
            let mut s = c.borrow_mut();
            if s.scene.tick == u64::MAX || s.logical.rev == MAX_REV {
                return Err("terminal tick or geometry revision".into());
            }
            match cmd {
                Command::Advance(_) => {
                    // Authored native hosts issue Advance(0), one per simulation step.
                    if s.logical.fractured && !s.scene.paused && s.logical.rev < MAX_REV {
                        s.logical.orbit = (s.logical.orbit + 1) % 10000;
                        s.logical.rev += 1;
                    }
                }
                Command::SetPaused(v) => s.scene.paused = v,
                Command::TogglePaused => s.scene.paused = !s.scene.paused,
                Command::AdjustSpeed(n) => s.scene.speed_milli = n,
                Command::NudgeMarker(n) => s.scene.marker_offset_milli = n,
                Command::ToggleDetails => s.scene.show_details = !s.scene.show_details,
            };
            s.scene.tick = s.scene.tick.saturating_add(1);
            Ok(s.scene)
        })
    }
    fn render_hud_json(interactive: bool) -> String {
        serde_json::json!({"type":"column","key":"hud","children":[{"type":"text","key":"title","text":"ORBIT YARD / the seven gardens"},{"type":"text","key":"help","text":"W/S tilt · A/D yaw · arrows roll / zoom · Space fracture · E excavate · R rebase"},{"type":"text","key":"status","text":if interactive {"Seven sectors, one moving garden."} else {"Observer"}}]}).to_string()
    }
}
impl viewport::Guest for Game {
    fn set_input(held: u32, pressed: u32, _dx: f32, _dy: f32, ms: u32) {
        STATE.with(|c| {
            let mut s = c.borrow_mut();
            if s.scene.tick == u64::MAX || s.logical.rev == MAX_REV {
                return;
            }
            let l = &mut s.logical;
            let dt = ms.min(100) as i32;
            let d = |a: u32, b: u32| i32::from(held & a != 0) - i32::from(held & b != 0);
            l.tilt = (l.tilt + d(1, 4) * dt * 2).rem_euclid(6284);
            l.yaw = (l.yaw + d(8, 2) * dt * 2).rem_euclid(6284);
            l.roll = (l.roll + d(512, 256) * dt * 2).rem_euclid(6284);
            l.zoom = (l.zoom + d(2048, 1024) * dt * 2).clamp(550, 6000);
            if pressed & 128 != 0 {
                l.far = !l.far;
            }
            if l.rev < MAX_REV {
                let mut changed = false;
                if pressed & 16 != 0 {
                    l.fractured = !l.fractured;
                    changed = true;
                }
                if pressed & 64 != 0 && l.dig < 16 {
                    l.dig += 1;
                    changed = true;
                }
                if changed {
                    l.rev += 1;
                }
            }
        });
    }
    fn render(resident: Option<u64>) -> Frame {
        STATE.with(|c| {
            let s = c.borrow();
            frame(
                s.scene,
                s.logical,
                if resident != Some(s.logical.rev) {
                    Some(mesh(s.logical, true))
                } else {
                    None
                },
            )
        })
    }
}
impl stream::Guest for Game {
    fn render_resident(epoch: u64, base: Option<u64>) -> stream::Proposal {
        STATE.with(|c| {
            let mut s = c.borrow_mut();
            let l = s.logical;
            let (update, data) = match (base, s.sent) {
                (Some(b), Some((e, r, _))) if e == epoch && b == r && r == l.rev => {
                    (stream::Change::Reuse, None)
                }
                (Some(b), Some((e, r, old))) if e == epoch && b == r && r < l.rev => {
                    (stream::Change::Patch(delta(old, l)), None)
                }
                _ => (stream::Change::Replace(placements(l)), Some(mesh(l, false))),
            };
            s.sent = Some((epoch, l.rev, l));
            stream::Proposal {
                epoch,
                base,
                view: frame(s.scene, l, data),
                update,
            }
        })
    }
}
impl camera::Guest for Game {
    fn view_pose(tick: u64, revision: u64) -> camera::Pose {
        STATE.with(|c| {
            let l = c.borrow().logical;
            let (e, d, u) = camera_vectors(l);
            let a = if l.far { 274877906944.0 } else { 0.0 };
            // Use the same lattice at either anchor, so a pure rebase does not
            // nudge an edge across a pixel. One step is 1/1024 of a cell.
            let snap = |v: f64| (v * 16384.).round() / 16384.;
            camera::Pose {
                tick,
                revision,
                anchor: (a, a, a),
                eye: (a + snap(e[0]), a + snap(e[1]), a + snap(e[2])),
                direction: (d[0], d[1], d[2]),
                up: (u[0], u[1], u[2]),
                fov_y: 0.9,
                near: 0.01,
                far: 512.0,
            }
        })
    }
}
impl checkpoint::Guest for Game {
    fn save_logical() -> checkpoint::Payload {
        STATE.with(|c| {
            let l = c.borrow().logical;
            let mut b = Vec::new();
            b.extend(l.rev.to_le_bytes());
            b.extend(l.orbit.to_le_bytes());
            b.extend([l.dig, l.fractured as u8, l.far as u8]);
            for n in [l.yaw, l.tilt, l.roll, l.zoom] {
                b.extend(n.to_le_bytes());
            }
            checkpoint::Payload {
                schema: "loopkit.orbit-yard".into(),
                version: 1,
                bytes: b,
            }
        })
    }
    fn load_logical(p: checkpoint::Payload) -> Result<(), String> {
        if p.schema != "loopkit.orbit-yard" || p.version != 1 || p.bytes.len() != 31 {
            return Err("invalid checkpoint header".into());
        }
        let b = &p.bytes;
        let u = |i| u32::from_le_bytes(b[i..i + 4].try_into().unwrap());
        let l = Logical {
            rev: u64::from_le_bytes(b[0..8].try_into().unwrap()),
            orbit: u(8),
            dig: b[12],
            fractured: b[13] == 1,
            far: b[14] == 1,
            yaw: u(15) as i32,
            tilt: u(19) as i32,
            roll: u(23) as i32,
            zoom: u(27) as i32,
        };
        if l.rev == 0
            || l.rev > MAX_REV
            || l.orbit >= 10000
            || l.dig > 16
            || b[13] > 1
            || b[14] > 1
            || !(0..6284).contains(&l.yaw)
            || !(0..6284).contains(&l.tilt)
            || !(0..6284).contains(&l.roll)
            || !(550..=6000).contains(&l.zoom)
        {
            return Err("invalid checkpoint fields".into());
        }
        STATE.with(|c| {
            let mut s = c.borrow_mut();
            s.logical = l;
            s.sent = None;
        });
        Ok(())
    }
}
export!(Game);
#[cfg(test)]
mod tests;
