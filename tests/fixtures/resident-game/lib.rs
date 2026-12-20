//! Small deterministic resident-scene fixture; viewport is its flattened v1 oracle.
wit_bindgen::generate!({ world: "resident-game", path: "wit" });

use exports::loopkit::game::{simulation, stream_v1 as stream, viewport};
use simulation::{Command, SceneState};
use std::cell::RefCell;
use viewport::{Camera, Frame, Mesh, Vertex};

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
    revision: u64,
    // Only the last exported resident revision is a patchable base. Stale bases
    // receive a full replacement, so dropped proposals cannot corrupt a host.
    sent: Option<(u64, u64, SceneState)>,
}
thread_local! { static STATE: RefCell<State> = RefCell::new(State {
    scene: initial(2), revision: 1, sent: None,
}); }

// The spare fixture fields make the full visible scene checkpointable. Speed
// controls placement, details controls palette, and gain's sign controls tail.
fn has_tail(s: &SceneState) -> bool {
    s.gain >= 0
}
fn translation(s: &SceneState) -> f32 {
    s.speed_milli.saturating_sub(15) as f32 / 100.0
}
fn geometry_changed(a: &SceneState, b: &SceneState) -> bool {
    a.marker_offset_milli != b.marker_offset_milli
        || a.speed_milli != b.speed_milli
        || a.show_details != b.show_details
        || has_tail(a) != has_tail(b)
}
fn commit(next: SceneState, restore: bool) -> Result<SceneState, String> {
    if !(0..=500).contains(&next.marker_offset_milli) {
        return Err("marker outside fixture bounds".into());
    }
    STATE.with(|cell| {
        let mut state = cell.borrow_mut();
        if restore || geometry_changed(&state.scene, &next) {
            state.revision = state
                .revision
                .checked_add(1)
                .expect("fixture revision exhausted");
        }
        if restore {
            state.sent = None;
        }
        state.scene = next;
    });
    Ok(next)
}
fn vertex(i: usize, s: &SceneState) -> Vertex {
    let x = s.marker_offset_milli as f32 / 100.0;
    let (position, color) = match i {
        0 => ((-0.5 + x, -0.5, 0.0), (1.0, 0.0, 0.0)),
        1 => ((x, 0.5, 0.0), (0.0, 1.0, 0.0)),
        2 => ((0.5 + x, -0.5, 0.0), (0.0, 0.0, 1.0)),
        3 => ((-0.45, -0.45, 0.5), (1.0, 0.6, 0.0)),
        4 => ((0.0, 0.45, 0.5), (1.0, 0.6, 0.0)),
        _ => ((0.45, -0.45, 0.5), (1.0, 0.6, 0.0)),
    };
    let color = if s.show_details {
        color
    } else {
        (color.2, color.0, color.1)
    };
    Vertex {
        position,
        normal: (0.0, 0.0, -1.0),
        color,
    }
}
fn placement(i: u32, s: &SceneState) -> stream::Placement {
    stream::Placement {
        first: i * 3,
        count: 3,
        right: (1.0, 0.0, 0.0),
        up: (0.0, 1.0, 0.0),
        forward: (0.0, 0.0, 1.0),
        origin: (if i == 0 { translation(s) } else { 0.0 }, 0.0, 0.0),
    }
}
fn count(s: &SceneState) -> usize {
    if has_tail(s) { 6 } else { 3 }
}
fn placements(s: &SceneState) -> Vec<stream::Placement> {
    (0..(count(s) as u32 / 3))
        .map(|i| placement(i, s))
        .collect()
}
fn mesh(s: &SceneState, flatten: bool) -> Mesh {
    Mesh {
        vertices: (0..count(s))
            .map(|i| {
                let mut v = vertex(i, s);
                if flatten && i < 3 {
                    v.position.0 += translation(s);
                }
                v
            })
            .collect(),
        indices: (0..count(s) as u32).collect(),
    }
}
fn frame(s: &SceneState, revision: u64, mesh: Option<Mesh>) -> Frame {
    Frame {
        tick: s.tick,
        revision,
        camera: Camera {
            eye: (s.phase_milli as f32 / 1000.0, 0.0, -3.0),
            target: (s.phase_milli as f32 / 1500.0, 0.0, 0.0),
            fov_y: 1.0,
        },
        sun: (0.0, 0.0, -1.0),
        sky: (0.1, 0.2, 0.3),
        mesh,
    }
}
fn delta(old: &SceneState, new: &SceneState) -> stream::Delta {
    let old_n = count(old);
    let n = count(new);
    let mut vertices = Vec::new();
    let mut colors = Vec::new();
    let mut indices = Vec::new();
    let mut ps = Vec::new();
    // A vertex write carries its color; do not overlap it with a color span.
    if old.marker_offset_milli != new.marker_offset_milli {
        vertices.push(stream::VertexSpan {
            first: 0,
            values: (0..3).map(|i| vertex(i, new)).collect(),
        });
    } else if old.show_details != new.show_details {
        colors.push(stream::ColorSpan {
            first: 0,
            values: (0..3).map(|i| vertex(i, new).color).collect(),
        });
    }
    if n > old_n {
        vertices.push(stream::VertexSpan {
            first: old_n as u32,
            values: (old_n..n).map(|i| vertex(i, new)).collect(),
        });
        indices.push(stream::IndexSpan {
            first: old_n as u32,
            values: (old_n as u32..n as u32).collect(),
        });
        ps.push(stream::PlacementSpan {
            first: 1,
            values: vec![placement(1, new)],
        });
    } else if n == 6 && old_n == 6 && old.show_details != new.show_details {
        colors.push(stream::ColorSpan {
            first: 3,
            values: (3..6).map(|i| vertex(i, new).color).collect(),
        });
    }
    if old.speed_milli != new.speed_milli {
        ps.insert(
            0,
            stream::PlacementSpan {
                first: 0,
                values: vec![placement(0, new)],
            },
        );
    }
    stream::Delta {
        vertex_count: n as u32,
        index_count: n as u32,
        placement_count: n as u32 / 3,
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
    fn restore(state: SceneState) -> Result<SceneState, String> {
        commit(state, true)
    }
    fn step(cmd: Command) -> Result<SceneState, String> {
        let mut s = Self::snapshot();
        match cmd {
            Command::Advance(d) => s.phase_milli = s.phase_milli.saturating_add(d),
            Command::NudgeMarker(d) => {
                s.marker_offset_milli = s.marker_offset_milli.saturating_add(d)
            }
            Command::AdjustSpeed(v) => s.speed_milli = v,
            Command::SetPaused(v) => s.paused = v,
            Command::TogglePaused => s.paused = !s.paused,
            Command::ToggleDetails => s.show_details = !s.show_details,
        }
        s.tick = s.tick.saturating_add(1);
        commit(s, false)
    }
    fn snapshot() -> SceneState {
        STATE.with(|cell| cell.borrow().scene)
    }
    fn render_hud_json(_: bool) -> String {
        r#"{"type":"column","key":"hud","children":[{"type":"text","key":"status","text":"Authored triangle"}]}"#.into()
    }
}
impl viewport::Guest for Game {
    fn set_input(held: u32, pressed: u32, dx: f32, _: f32, elapsed_ms: u32) {
        let mut s = <Self as simulation::Guest>::snapshot();
        let direction = i32::from(held & 8 != 0) - i32::from(held & 2 != 0);
        s.phase_milli = s
            .phase_milli
            .saturating_add(direction * elapsed_ms.min(i32::MAX as u32) as i32)
            .saturating_add(dx.round() as i32)
            .clamp(-1200, 1200);
        if pressed & 64 != 0 {
            s.marker_offset_milli = (s.marker_offset_milli + 100).min(500);
        }
        if held & 1 != 0 && elapsed_ms != 0 {
            s.speed_milli = s.speed_milli.saturating_add(1).min(515);
        }
        if pressed & 16 != 0 {
            s.show_details = !s.show_details;
        }
        if pressed & 128 != 0 {
            s.gain ^= i32::MIN;
        }
        let _ = commit(s, false);
    }
    fn render(resident: Option<u64>) -> Frame {
        STATE.with(|cell| {
            let state = cell.borrow();
            frame(
                &state.scene,
                state.revision,
                (resident != Some(state.revision)).then(|| mesh(&state.scene, true)),
            )
        })
    }
}
impl stream::Guest for Game {
    fn render_resident(epoch: u64, base: Option<u64>) -> stream::Proposal {
        STATE.with(|cell| {
            let mut state = cell.borrow_mut();
            let s = state.scene;
            let rev = state.revision;
            let (update, data) = match (base, state.sent) {
                (Some(b), Some((sent_epoch, last, _)))
                    if epoch == sent_epoch && b == last && b == rev =>
                {
                    (stream::Change::Reuse, None)
                }
                (Some(b), Some((sent_epoch, last, old)))
                    if epoch == sent_epoch && b == last && b < rev =>
                {
                    (stream::Change::Patch(delta(&old, &s)), None)
                }
                _ => (
                    stream::Change::Replace(placements(&s)),
                    Some(mesh(&s, false)),
                ),
            };
            state.sent = Some((epoch, rev, s));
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
mod tests {
    use super::*;
    use simulation::Guest as _;
    use stream::Guest as _;
    use viewport::Guest as _;

    #[test]
    fn patches_match_flattened_full_frames() {
        Game::init(2).unwrap();
        let first = Game::render_resident(3, None);
        let mut rev = first.view.revision;
        let mut data = first.view.mesh.unwrap();
        let mut draws = match first.update {
            stream::Change::Replace(p) => p,
            _ => panic!(),
        };
        let inputs = [
            (8, 8, 15.5, 80),
            (0, 64, 0.0, 100),
            (2, 2, -16.0, 80),
            (1, 1, 0.0, 16),
            (0, 16, 0.0, 16),
            (0, 128, 0.0, 16),
            (0, 128, 0.0, 16),
        ];
        for (held, pressed, dx, ms) in inputs {
            Game::set_input(held, pressed, dx, 0.0, ms);
            let p = Game::render_resident(3, Some(rev));
            rev = p.view.revision;
            match p.update {
                stream::Change::Reuse => (),
                stream::Change::Replace(_) => panic!("unexpected replacement"),
                stream::Change::Patch(d) => {
                    data.vertices.truncate(d.vertex_count as usize);
                    data.indices.truncate(d.index_count as usize);
                    draws.truncate(d.placement_count as usize);
                    for span in d.vertices {
                        for (i, v) in span.values.into_iter().enumerate() {
                            let at = span.first as usize + i;
                            if at == data.vertices.len() {
                                data.vertices.push(v);
                            } else {
                                data.vertices[at] = v;
                            }
                        }
                    }
                    for span in d.colors {
                        for (i, v) in span.values.into_iter().enumerate() {
                            data.vertices[span.first as usize + i].color = v;
                        }
                    }
                    for span in d.indices {
                        for (i, v) in span.values.into_iter().enumerate() {
                            let at = span.first as usize + i;
                            if at == data.indices.len() {
                                data.indices.push(v);
                            } else {
                                data.indices[at] = v;
                            }
                        }
                    }
                    for span in d.placements {
                        for (i, v) in span.values.into_iter().enumerate() {
                            let at = span.first as usize + i;
                            if at == draws.len() {
                                draws.push(v);
                            } else {
                                draws[at] = v;
                            }
                        }
                    }
                }
            }
            let full = Game::render(None).mesh.unwrap();
            assert_eq!(data.indices, full.indices);
            for draw in &draws {
                for index in draw.first..draw.first + draw.count {
                    let vertex = &data.vertices[data.indices[index as usize] as usize];
                    let actual = (
                        vertex.position.0 + draw.origin.0,
                        vertex.position.1 + draw.origin.1,
                        vertex.position.2 + draw.origin.2,
                    );
                    let expected = &full.vertices[data.indices[index as usize] as usize];
                    assert_eq!(actual, expected.position);
                    assert_eq!(vertex.normal, expected.normal);
                    assert_eq!(vertex.color, expected.color);
                }
            }
        }
    }

    #[test]
    fn edits_and_base_rules() {
        Game::init(2).unwrap();
        let first = Game::render_resident(7, None);
        let mut rev = first.view.revision;
        assert!(matches!(first.update, stream::Change::Replace(_)));
        assert_eq!(first.view.mesh.unwrap().vertices.len(), 6);
        Game::set_input(8, 8, 15.5, 0.0, 80);
        let camera = Game::render_resident(7, Some(rev));
        assert!(matches!(camera.update, stream::Change::Reuse));
        assert!(Game::render(Some(rev)).mesh.is_none());
        Game::set_input(0, 64, 0.0, 0.0, 100);
        let edit = Game::render_resident(7, Some(rev));
        assert!(edit.view.revision > rev);
        rev = edit.view.revision;
        match edit.update {
            stream::Change::Patch(d) => {
                assert_eq!(d.vertices.len(), 1);
                assert_eq!(d.vertices[0].values.len(), 3);
                assert!(d.colors.is_empty() && d.indices.is_empty() && d.placements.is_empty());
            }
            _ => panic!("expected vertex patch"),
        }
        Game::set_input(2, 2, -16.0, 0.0, 80);
        assert!(matches!(
            Game::render_resident(7, Some(rev)).update,
            stream::Change::Reuse
        ));
        Game::set_input(1, 1, 0.0, 0.0, 16);
        let moved = Game::render_resident(7, Some(rev));
        rev = moved.view.revision;
        match moved.update {
            stream::Change::Patch(d) => {
                assert!(d.vertices.is_empty() && d.indices.is_empty() && d.colors.is_empty());
                assert_eq!(d.placements.len(), 1);
            }
            _ => panic!("expected placement patch"),
        }
        Game::set_input(0, 16, 0.0, 0.0, 16);
        let palette = Game::render_resident(7, Some(rev));
        rev = palette.view.revision;
        match palette.update {
            stream::Change::Patch(d) => {
                assert!(d.vertices.is_empty() && d.indices.is_empty() && d.placements.is_empty());
                assert_eq!(d.colors.iter().map(|s| s.values.len()).sum::<usize>(), 6);
            }
            _ => panic!("expected palette patch"),
        }
        Game::set_input(0, 128, 0.0, 0.0, 16);
        let shrink = Game::render_resident(7, Some(rev));
        rev = shrink.view.revision;
        match shrink.update {
            stream::Change::Patch(d) => {
                assert_eq!(
                    (d.vertex_count, d.index_count, d.placement_count),
                    (3, 3, 1)
                );
            }
            _ => panic!("expected shrink"),
        }
        Game::set_input(0, 128, 0.0, 0.0, 16);
        let grow = Game::render_resident(7, Some(rev));
        match grow.update {
            stream::Change::Patch(d) => {
                assert_eq!(
                    (d.vertex_count, d.index_count, d.placement_count),
                    (6, 6, 2)
                );
                assert_eq!(d.vertices[0].first, 3);
                assert_eq!(d.indices[0].first, 3);
                assert_eq!(d.placements[0].first, 1);
            }
            _ => panic!("expected growth"),
        }
        let current = grow.view.revision;
        assert!(matches!(
            Game::render_resident(8, Some(current)).update,
            stream::Change::Replace(_)
        ));
        assert!(matches!(
            Game::render_resident(8, None).update,
            stream::Change::Replace(_)
        ));
        assert!(matches!(
            Game::render_resident(8, Some(rev)).update,
            stream::Change::Replace(_)
        ));
        let snapshot = Game::snapshot();
        Game::restore(snapshot).unwrap();
        assert!(matches!(
            Game::render_resident(8, Some(current)).update,
            stream::Change::Replace(_)
        ));
    }
}
