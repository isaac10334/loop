wit_bindgen::generate!({ world: "spatial-game", path: "wit" });
mod atlas;
use exports::loopkit::game::{
    camera_v1 as camera, checkpoint_v1 as checkpoint, simulation, stream_v1 as stream, viewport,
};
use simulation::{Command, SceneState};
use std::{
    cell::RefCell,
    f32::consts::{PI, TAU},
};
use viewport::{Frame, Mesh, Vertex, Xyz};

const END: u32 = 1440;
const CUT: u32 = 120;
const SECTOR: u32 = 16 * 64 * 6;
const BEACH: u32 = 64 * 32 * 6;
const CLOUDS: u32 = 96 * 6;
const CELL: f32 = 1. / 16.;
const SCHEMA: &str = "loopkit.tidefall";

fn smooth(t: u32, start: u32, end: u32) -> f32 {
    let x = (t.saturating_sub(start) as f32 / (end - start) as f32).min(1.);
    x * x * (3. - 2. * x)
}
fn altitude(t: u32) -> f32 {
    smooth(t, 210, 570) - smooth(t, 1000, 1360)
}
fn pose(t: u32, tick: u64, revision: u64) -> camera::Pose {
    let h = altitude(t) as f64;
    let angle = std::f64::consts::TAU * (smooth(t, 390, 1190) % 1.) as f64;
    let (s, c) = angle.sin_cos();
    let r = 17.45 + 36. * h;
    camera::Pose {
        tick,
        revision,
        anchor: (0., 0., 0.),
        eye: (r * s, -0.65 * (1. - h) + 7. * h, r * c),
        direction: (-s, 0.45 * (1. - h) - 0.13 * h, -c),
        up: (0., 1., 0.),
        fov_y: 0.88,
        near: 0.02,
        far: 512.,
    }
}
fn point(a: f32, b: f32, r: f32) -> Xyz {
    (a.sin() * b.cos() * r, b.sin() * r, a.cos() * b.cos() * r)
}

fn globe(m: &mut Mesh, sector: u32) {
    let base = m.vertices.len() as u32;
    for j in 0..=64 {
        for i in 0..=16 {
            let x = (sector * 16 + i) % 128;
            let a = x as f32 * TAU / 128.;
            let b = (j as f32 - 32.) * PI / 64.;
            let (h, w) = atlas::ATLAS[(j.min(63) * 128 + x) as usize];
            let height = if j == 0 || j == 64 || ((x <= 4 || x >= 124) && (29..=35).contains(&j)) {
                0.
            } else {
                h as f32
            };
            let color = if j <= 4 || j >= 60 {
                (0.84, 0.93, 0.97)
            } else if height <= 0. {
                (0.025, 0.28 + height.max(-900.) / 5000., 0.42)
            } else if height < 90. {
                (0.88, 0.72, 0.42)
            } else if height > 620. {
                (0.78, 0.82, 0.8)
            } else {
                (0.35 - w as f32 / 1000., 0.39 + w as f32 / 1300., 0.21)
            };
            m.vertices.push(Vertex {
                position: point(a, b, 16. + height.max(0.) / 525.),
                normal: point(a, b, 1.),
                color,
            });
            if i < 16 && j < 64 {
                let k = base + j * 17 + i;
                m.indices.extend([k, k + 1, k + 18, k, k + 18, k + 17]);
            }
        }
    }
}
fn quad(m: &mut Mesh, coords: [Xyz; 4], normal: Xyz, color: Xyz) {
    let k = m.vertices.len() as u32;
    m.vertices.extend(coords.map(|position| Vertex {
        position,
        normal,
        color,
    }));
    m.indices.extend([k, k + 1, k + 2, k, k + 2, k + 3]);
}
// The same cell lookup drives contact tests and the rendered beach.
fn surface(i: u32, j: u32, cut: bool) -> Option<f32> {
    if i >= 64 || j >= 32 || j > 23 + i.abs_diff(32) / 5 || cut && (i, j) == (32, 16) {
        return None;
    }
    Some(16.25 + CELL * (16u32.saturating_sub(j) / 6) as f32)
}
fn beach(m: &mut Mesh, cut: bool) {
    for j in 0..32 {
        for i in 0..64 {
            let x = (i as f32 - 32.) * CELL;
            let y = (j as f32 - 16.) * CELL;
            let z = surface(i, j, cut).unwrap_or(15.);
            let color = if (i, j) == (32, 16) {
                (1., 0.22, 0.045)
            } else if j >= 22 {
                (0.96, 0.87, 0.65)
            } else {
                (0.81, 0.58 + ((i * 23 + j * 47) % 11) as f32 / 125., 0.31)
            };
            quad(
                m,
                [
                    (x, y, z),
                    (x + CELL, y, z),
                    (x + CELL, y + CELL, z),
                    (x, y + CELL, z),
                ],
                (0., 0., 1.),
                color,
            );
        }
    }
}
fn clouds(m: &mut Mesh) {
    for i in 0..96 {
        let a = i as f32 * 2.4;
        let b = 0.82 * (a * 0.23).sin();
        let p = |x, y| point(a + x, b + y, 19.);
        quad(
            m,
            [p(-0.12, 0.), p(0., -0.025), p(0.22, 0.), p(0.05, 0.04)],
            point(a, b, 1.),
            (0.83, 0.89, 0.94),
        );
    }
}
fn placements(t: u32) -> Vec<stream::Placement> {
    let split = 5.8 * (smooth(t, 680, 795) - smooth(t, 830, 965));
    let mut parts = Vec::new();
    let mut first = 0;
    let mut add = |count, origin| {
        parts.push(stream::Placement {
            first,
            count,
            right: (1., 0., 0.),
            up: (0., 1., 0.),
            forward: (0., 0., 1.),
            origin,
        });
        first += count;
    };
    for sector in 0..8 {
        add(SECTOR, point((sector as f32 + 0.5) * TAU / 8., 0., split));
    }
    add(BEACH, point(PI / 8., 0., split));
    add(
        CLOUDS,
        (1.2 * ((t % END) as f32 * TAU / END as f32).sin(), 0., 0.),
    );
    parts
}
fn mesh(route: Route, flatten: bool) -> Mesh {
    let t = route.t;
    let mut m = Mesh {
        vertices: Vec::new(),
        indices: Vec::new(),
    };
    for (i, p) in placements(t).iter().enumerate() {
        let start = m.vertices.len();
        match i {
            0..=7 => globe(&mut m, i as u32),
            8 => beach(&mut m, route.cut),
            _ => clouds(&mut m),
        }
        if flatten {
            for v in &mut m.vertices[start..] {
                v.position.0 += p.origin.0;
                v.position.2 += p.origin.2;
            }
        }
    }
    m
}
#[derive(Default, Clone, Copy, Debug, PartialEq)]
struct Route {
    t: u32,
    remainder: u32,
    cut: bool,
}
impl Route {
    fn advance(&mut self, steps: u32) {
        self.t = (self.t + steps).min(END);
        self.cut |= self.t >= CUT;
    }
}
struct State {
    scene: SceneState,
    route: Route,
    input: Option<(u32, bool)>,
    sent: Option<(u64, u64, Route)>,
}
impl State {
    fn new(gain: i32) -> Self {
        Self {
            scene: SceneState {
                tick: 0,
                phase_milli: 0,
                paused: false,
                speed_milli: 1000,
                marker_offset_milli: 0,
                gain,
                show_details: true,
            },
            route: Route::default(),
            input: None,
            sent: None,
        }
    }
    fn frame(&self, data: Option<Mesh>) -> Frame {
        let t = self.route.t;
        let h = altitude(t);
        let storm = smooth(t, 230, 300) - smooth(t, 320, 410);
        let light = 1. - 0.85 * storm;
        let day = 3.2 * (smooth(t, 400, 690) - smooth(t, 900, 1230));
        Frame {
            tick: self.scene.tick,
            revision: self.scene.tick + 1,
            camera: viewport::Camera {
                eye: (0., 0., 17.45 + 36. * h),
                target: (0., 0., 0.),
                fov_y: 0.88,
            },
            sun: point(day, 0.5, 1.),
            sky: (
                0.012 + 0.24 * (1. - h) * light,
                0.02 + 0.51 * (1. - h) * light,
                0.055 + 0.75 * (1. - h) * light,
            ),
            mesh: data,
        }
    }
}
thread_local! {static STATE: RefCell<State> = RefCell::new(State::new(0));}
struct Game;
impl simulation::Guest for Game {
    fn init(gain: i32) -> Result<SceneState, String> {
        STATE.with(|c| {
            *c.borrow_mut() = State::new(gain);
            Ok(c.borrow().scene)
        })
    }
    fn restore(scene: SceneState) -> Result<SceneState, String> {
        if scene.tick >= u64::MAX - 1 {
            return Err("terminal tick".into());
        }
        STATE.with(|c| {
            *c.borrow_mut() = State {
                scene,
                ..State::new(scene.gain)
            };
            Ok(scene)
        })
    }
    fn snapshot() -> SceneState {
        STATE.with(|c| c.borrow().scene)
    }
    fn step(cmd: Command) -> Result<SceneState, String> {
        STATE.with(|c| {
            let mut s = c.borrow_mut();
            if s.scene.tick >= u64::MAX - 2 {
                return Err("terminal tick".into());
            }
            match cmd {
                Command::Advance(n) => {
                    let input = s.input.take();
                    if !s.scene.paused {
                        let r = &mut s.route;
                        if let Some((ms, edit)) = input {
                            let total = r.remainder + ms * 120;
                            r.remainder = total % 1000;
                            r.cut |= edit && r.t < CUT;
                            r.advance(total / 1000);
                        } else {
                            r.advance(n.clamp(1, 120) as u32);
                        }
                    }
                }
                Command::SetPaused(p) => s.scene.paused = p,
                Command::TogglePaused => s.scene.paused = !s.scene.paused,
                Command::AdjustSpeed(n) => s.scene.speed_milli = n,
                Command::NudgeMarker(n) => s.scene.marker_offset_milli = n,
                Command::ToggleDetails => s.scene.show_details = !s.scene.show_details,
            }
            s.scene.tick += 1;
            Ok(s.scene)
        })
    }
    fn render_hud_json(_: bool) -> String {
        serde_json::json!({"type":"column","key":"hud","children":[{"type":"text","key":"title","text":"Tidefall · E to cut early"}]}).to_string()
    }
}
impl viewport::Guest for Game {
    fn set_input(_: u32, pressed: u32, _: f32, _: f32, ms: u32) {
        STATE.with(|c| c.borrow_mut().input = Some((ms.min(100), pressed & 64 != 0)))
    }
    fn render(resident: Option<u64>) -> Frame {
        STATE.with(|c| {
            let s = c.borrow();
            s.frame((resident != Some(s.scene.tick + 1)).then(|| mesh(s.route, true)))
        })
    }
}
impl stream::Guest for Game {
    fn render_resident(epoch: u64, base: Option<u64>) -> stream::Proposal {
        STATE.with(|c| {
            let mut s = c.borrow_mut();
            let r = s.route;
            let rev = s.scene.tick + 1;
            let (update, data) = match (base, s.sent) {
                (Some(b), Some((e, v, _))) if (e, v) == (epoch, b) && b == rev => {
                    (stream::Change::Reuse, None)
                }
                (Some(b), Some((e, v, prev))) if (e, v) == (epoch, b) && prev.cut == r.cut => {
                    let d = stream::Delta {
                        vertex_count: 8 * 17 * 65 + 64 * 32 * 4 + 96 * 4,
                        index_count: 8 * SECTOR + BEACH + CLOUDS,
                        placement_count: 10,
                        vertices: vec![],
                        colors: vec![],
                        indices: vec![],
                        placements: vec![stream::PlacementSpan {
                            first: 0,
                            values: placements(r.t),
                        }],
                    };
                    (stream::Change::Patch(d), None)
                }
                _ => (
                    stream::Change::Replace(placements(r.t)),
                    Some(mesh(r, false)),
                ),
            };
            s.sent = Some((epoch, rev, r));
            stream::Proposal {
                epoch,
                base,
                view: s.frame(data),
                update,
            }
        })
    }
}
impl camera::Guest for Game {
    fn view_pose(tick: u64, revision: u64) -> camera::Pose {
        STATE.with(|c| pose(c.borrow().route.t, tick, revision))
    }
}
impl checkpoint::Guest for Game {
    fn save_logical() -> checkpoint::Payload {
        STATE.with(|c| {
            let r = c.borrow().route;
            let mut bytes = r.t.to_le_bytes().to_vec();
            bytes.extend(r.remainder.to_le_bytes());
            bytes.push(r.cut as u8);
            checkpoint::Payload {
                schema: SCHEMA.into(),
                version: 1,
                bytes,
            }
        })
    }
    fn load_logical(p: checkpoint::Payload) -> Result<(), String> {
        let b = p.bytes;
        if p.schema != SCHEMA || p.version != 1 || b.len() != 9 {
            return Err("invalid route header".into());
        }
        let t = u32::from_le_bytes(b[..4].try_into().unwrap());
        let remainder = u32::from_le_bytes(b[4..8].try_into().unwrap());
        if t > END || remainder >= 1000 || b[8] > 1 || (t >= CUT && b[8] == 0) {
            return Err("invalid route state".into());
        }
        STATE.with(|c| {
            let mut s = c.borrow_mut();
            s.route = Route {
                t,
                remainder,
                cut: b[8] == 1,
            };
            s.sent = None;
            s.input = None;
        });
        Ok(())
    }
}
export!(Game);
#[cfg(test)]
mod tests;
