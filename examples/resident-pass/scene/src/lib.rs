//! One authored scene. The linked renderer and the native viewport request
//! the same proposals. Only the legacy viewport needs baked translations.
wit_bindgen::generate!({ world: "resident-game", path: "../../../contracts/game/wit" });

use exports::loopkit::game::{simulation, stream_v1 as stream, viewport};
use simulation::{Command, SceneState};
use std::cell::RefCell;
use viewport::{Camera, Frame, Mesh, Vertex, Xyz};

const ORIGINS: [Xyz; 5] = [
    (0., 0., 0.),
    (-0.5, 0., 0.),
    (1.65, 0., 1.25),
    (-2.4, 0., 2.1),
    (0., 0., 0.),
];
const QUADS: [u32; 5] = [1, 6, 6, 6, 3];
const FACES: u32 = 22;

fn quad(out: &mut Vec<Vertex>, color: Xyz, normal: Xyz, corners: [Xyz; 4]) {
    out.extend(corners.map(|position| Vertex {
        position,
        normal,
        color,
    }));
}

fn block(out: &mut Vec<Vertex>, r: f32, h: f32, color: Xyz) {
    // Split the corners at normal discontinuities. Each box occupies 24
    // consecutive vertices, so a height edit is a single contiguous write.
    let corners = [
        (-r, 0., -r),
        (r, 0., -r),
        (r, h, -r),
        (-r, h, -r),
        (-r, 0., r),
        (r, 0., r),
        (r, h, r),
        (-r, h, r),
    ];
    for (normal, face) in [
        ((0., 0., -1.), [0, 3, 2, 1]),
        ((0., 0., 1.), [4, 5, 6, 7]),
        ((-1., 0., 0.), [0, 4, 7, 3]),
        ((1., 0., 0.), [1, 2, 6, 5]),
        ((0., -1., 0.), [0, 1, 5, 4]),
        ((0., 1., 0.), [3, 7, 6, 2]),
    ] {
        quad(out, color, normal, face.map(|i| corners[i]));
    }
}

fn coral(out: &mut Vec<Vertex>, tall: bool) {
    block(
        out,
        0.775,
        if tall { 2.55 } else { 1.15 },
        (0.95, 0.16, 0.07),
    );
}

fn mesh(tall: bool, flatten: bool) -> Mesh {
    let mut vertices = Vec::with_capacity(FACES as usize * 4);
    let v = &mut vertices;
    quad(
        v,
        (0.27, 0.38, 0.48),
        (0., 1., 0.),
        [
            (-18., 0., -12.),
            (-18., 0., 6.),
            (18., 0., 6.),
            (18., 0., -12.),
        ],
    );
    coral(v, tall);
    block(v, 0.625, 1.85, (0.02, 0.54, 0.49));
    block(v, 0.525, 3.05, (0.98, 0.57, 0.09));
    let wall = (0.13, 0.19, 0.28);
    quad(
        v,
        wall,
        (0., 0., -1.),
        [
            (-18., 0., 6.),
            (-18., 14., 6.),
            (18., 14., 6.),
            (18., 0., 6.),
        ],
    );
    quad(
        v,
        wall,
        (1., 0., 0.),
        [
            (-18., 0., -12.),
            (-18., 14., -12.),
            (-18., 14., 6.),
            (-18., 0., 6.),
        ],
    );
    quad(
        v,
        wall,
        (-1., 0., 0.),
        [
            (18., 0., -12.),
            (18., 0., 6.),
            (18., 14., 6.),
            (18., 14., -12.),
        ],
    );
    if flatten {
        let mut remaining = vertices.as_mut_slice();
        for (count, (x, y, z)) in QUADS.into_iter().zip(ORIGINS) {
            let (part, rest) = remaining.split_at_mut(count as usize * 4);
            for vertex in part {
                vertex.position.0 += x;
                vertex.position.1 += y;
                vertex.position.2 += z;
            }
            remaining = rest;
        }
    }
    let indices = (0..FACES)
        .flat_map(|i| [0, 1, 2, 0, 2, 3].map(|j| i * 4 + j))
        .collect();
    Mesh { vertices, indices }
}

fn placements() -> Vec<stream::Placement> {
    let mut first = 0;
    QUADS
        .into_iter()
        .zip(ORIGINS)
        .map(|(faces, origin)| {
            let count = faces * 6;
            let p = stream::Placement {
                first,
                count,
                origin,
                right: (1., 0., 0.),
                up: (0., 1., 0.),
                forward: (0., 0., 1.),
            };
            first += count;
            p
        })
        .collect()
}

fn initial(gain: i32) -> SceneState {
    SceneState {
        tick: 0,
        phase_milli: 0,
        paused: false,
        speed_milli: 1,
        marker_offset_milli: 0,
        gain,
        show_details: true,
    }
}

fn tall(s: &SceneState) -> bool {
    (s.tick >= 2) == s.show_details
}

struct State {
    scene: SceneState,
    revision: u64,
    sent: Option<(u64, u64)>,
}

impl State {
    fn frame(&self, mesh: Option<Mesh>) -> Frame {
        let s = self.scene;
        // Hold the camera still across the edit for an isolated pixel comparison.
        let pan = match s.tick {
            0 => 0.,
            1 | 2 => 1.,
            t => (((t - 2) % 360) as f32).to_radians().cos(),
        };
        Frame {
            tick: s.tick,
            revision: self.revision,
            camera: Camera {
                eye: (pan + s.phase_milli as f32 / 1000., 2., -6.),
                target: (0., 1., 0.),
                fov_y: 0.87,
            },
            sun: (-0.6, 0.64, -0.48),
            sky: (0.25, 0.4, 0.6),
            mesh,
        }
    }
}

thread_local! {
    static STATE: RefCell<State> = RefCell::new(State { scene: initial(2), revision: 1, sent: None });
}

fn commit(next: SceneState, reset: bool) -> Result<SceneState, String> {
    if !(-2500..=2500).contains(&next.phase_milli) {
        return Err("camera outside gallery".into());
    }
    STATE.with(|cell| {
        let mut st = cell.borrow_mut();
        if tall(&st.scene) != tall(&next) {
            st.revision = st.revision.checked_add(1).ok_or("revision exhausted")?;
        }
        if reset {
            st.sent = None;
        }
        st.scene = next;
        Ok(next)
    })
}

struct Gallery;
impl simulation::Guest for Gallery {
    fn init(gain: i32) -> Result<SceneState, String> {
        commit(initial(gain), true)
    }
    fn restore(scene: SceneState) -> Result<SceneState, String> {
        commit(scene, true)
    }
    fn snapshot() -> SceneState {
        STATE.with(|cell| cell.borrow().scene)
    }
    fn step(cmd: Command) -> Result<SceneState, String> {
        let mut s = Self::snapshot();
        match cmd {
            Command::Advance(_) => (),
            Command::SetPaused(value) => s.paused = value,
            Command::TogglePaused => s.paused = !s.paused,
            Command::AdjustSpeed(value) => s.speed_milli = value,
            Command::NudgeMarker(value) => {
                s.marker_offset_milli = s.marker_offset_milli.saturating_add(value)
            }
            Command::ToggleDetails => s.show_details = !s.show_details,
        }
        s.tick = s.tick.checked_add(1).ok_or("tick exhausted")?;
        commit(s, false)
    }
    fn render_hud_json(_: bool) -> String {
        r#"{"type":"column","key":"hud","children":[{"type":"text","key":"title","text":"Gallery"},{"type":"text","key":"help","text":"A/D pan   E change height"}]}"#.into()
    }
}

impl viewport::Guest for Gallery {
    fn set_input(held: u32, pressed: u32, _: f32, _: f32, ms: u32) {
        let mut s = <Self as simulation::Guest>::snapshot();
        let dir = i32::from(held & 8 != 0) - i32::from(held & 2 != 0);
        s.phase_milli = (s.phase_milli + 3 * dir * ms.min(100) as i32).clamp(-2500, 2500);
        if pressed & 64 != 0 {
            s.show_details = !s.show_details;
        }
        commit(s, false).expect("bounded gallery input");
    }
    fn render(resident: Option<u64>) -> Frame {
        STATE.with(|cell| {
            let st = cell.borrow();
            st.frame((resident != Some(st.revision)).then(|| mesh(tall(&st.scene), true)))
        })
    }
}

impl stream::Guest for Gallery {
    fn render_resident(epoch: u64, base: Option<u64>) -> stream::Proposal {
        STATE.with(|cell| {
            let mut st = cell.borrow_mut();
            let height = tall(&st.scene);
            let (update, data) = match base {
                Some(b) if st.sent == Some((epoch, b)) && b == st.revision => {
                    (stream::Change::Reuse, None)
                }
                Some(b) if st.sent == Some((epoch, b)) => {
                    let mut values = Vec::with_capacity(24);
                    coral(&mut values, height);
                    (
                        stream::Change::Patch(stream::Delta {
                            vertex_count: FACES * 4,
                            index_count: FACES * 6,
                            placement_count: QUADS.len() as u32,
                            vertices: vec![stream::VertexSpan { first: 4, values }],
                            colors: vec![],
                            indices: vec![],
                            placements: vec![],
                        }),
                        None,
                    )
                }
                _ => (
                    stream::Change::Replace(placements()),
                    Some(mesh(height, false)),
                ),
            };
            st.sent = Some((epoch, st.revision));
            stream::Proposal {
                epoch,
                base,
                view: st.frame(data),
                update,
            }
        })
    }
}
export!(Gallery);
