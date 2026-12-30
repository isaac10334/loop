use super::*;
use crate::loopkit::game::{
    stream_v1::{ColorSpan, IndexSpan, PlacementSpan, VertexSpan},
    viewport::{Camera, Mesh},
};

fn vertex() -> Vertex {
    Vertex {
        position: (0., 0., 0.),
        normal: (0., 1., 0.),
        color: (1., 0., 0.),
    }
}

fn draw() -> Placement {
    Placement {
        first: 0,
        count: 3,
        right: (1., 0., 0.),
        up: (0., 1., 0.),
        forward: (0., 0., 1.),
        origin: (0., 0., 0.),
    }
}

fn proposal(update: Change) -> Proposal {
    let snapshot = matches!(update, Change::Replace(_));
    Proposal {
        epoch: 7,
        base: (!snapshot).then_some(1),
        view: Frame {
            tick: u64::from(!snapshot),
            revision: if matches!(update, Change::Patch(_)) {
                2
            } else {
                1
            },
            camera: Camera {
                eye: (0., 0., -2.),
                target: (0., 0., 0.),
                fov_y: 1.,
            },
            sun: (0., 1., 0.),
            sky: (0., 0., 1.),
            mesh: snapshot.then(|| Mesh {
                vertices: vec![vertex(); 3],
                indices: vec![0, 1, 2],
            }),
        },
        update,
    }
}

fn edit() -> Delta {
    Delta {
        vertex_count: 3,
        index_count: 3,
        placement_count: 1,
        vertices: vec![VertexSpan {
            first: 1,
            values: vec![vertex()],
        }],
        indices: vec![],
        colors: vec![],
        placements: vec![],
    }
}

fn uploads(commands: &[Command]) -> Vec<(u32, u64, usize)> {
    commands
        .iter()
        .filter_map(|cmd| match cmd {
            Command::Write(w) => Some((w.buffer, w.offset, w.data.len())),
            _ => None,
        })
        .collect()
}

fn loaded() -> Resident {
    let mut r = Resident::default();
    let commands = r
        .apply(7, proposal(Change::Replace(vec![draw()])), 1.)
        .unwrap();
    assert_eq!(
        uploads(&commands),
        [(1, 0, 144), (2, 0, 24), (3, 0, 64), (0, 0, 80)]
    );
    let draws: Vec<_> = commands
        .iter()
        .filter_map(|cmd| match cmd {
            Command::Draw(d) => Some((d.pipeline, d.vertices, d.instances)),
            _ => None,
        })
        .collect();
    #[cfg(feature = "hdr")]
    assert_eq!(draws, [(0, 3, 1), (1, 3, 1)]);
    #[cfg(not(feature = "hdr"))]
    assert_eq!(draws, [(0, 3, 1)]);
    r
}

#[test]
fn motion_and_edit_touch_only_their_ranges() {
    let mut r = loaded();
    let mut motion = proposal(Change::Reuse);
    motion.view.camera.eye.0 += 1.;
    let commands = r.apply(7, motion, 1.5).unwrap();
    assert_eq!(uploads(&commands), [(0, 0, 80)]);
    let mut patch = edit();
    patch.vertices[0].values[0].position.1 = 1.;
    let commands = r.apply(7, proposal(Change::Patch(patch)), 1.5).unwrap();
    assert_eq!(uploads(&commands), [(1, 48, 48), (0, 0, 80)]);
    assert!(matches!(commands.last(), Some(Command::Draw(_))));
    assert_eq!(r.base(), Some(2));
}

#[test]
fn stale_epochs_bases_and_revisions_cannot_advance_the_session() {
    let mut r = loaded();
    let patch = || proposal(Change::Patch(edit()));
    let mut stale = patch();
    stale.epoch = 6;
    assert!(r.apply(7, stale, 1.).is_err());
    let mut other = patch();
    other.epoch = 8;
    assert!(r.apply(8, other, 1.).is_err());
    let mut stale = patch();
    stale.base = Some(0);
    assert!(r.apply(7, stale, 1.).is_err());
    let mut stale = patch();
    stale.view.revision = 1;
    assert!(r.apply(7, stale, 1.).is_err());
    assert_eq!(r.base(), Some(1));
    r.apply(7, patch(), 1.).unwrap();
    assert!(r.apply(7, patch(), 1.).is_err());
}

#[test]
fn invalid_late_writes_and_views_reject_the_entire_batch() {
    let mut r = loaded();
    let mut oversize = edit();
    oversize.vertices[0].values = vec![vertex(); 3];
    let mut overflow = edit();
    overflow.vertices[0].first = u32::MAX;
    let mut overlap = edit();
    overlap.colors.push(ColorSpan {
        first: 1,
        values: vec![(0., 0., 0.)],
    });
    let mut index = edit();
    index.indices.push(IndexSpan {
        first: 2,
        values: vec![3],
    });
    let mut transform = edit();
    transform.placements.push(PlacementSpan {
        first: 0,
        values: vec![Placement {
            right: (0., 1., 0.),
            ..draw()
        }],
    });
    for bad in [oversize, overflow, overlap, index, transform] {
        assert!(r.apply(7, proposal(Change::Patch(bad)), 1.).is_err());
    }
    let mut bad = proposal(Change::Patch(edit()));
    bad.view.sun.0 = f32::NAN;
    assert!(r.apply(7, bad, 1.).is_err());
    assert_eq!(r.base(), Some(1));
    r.apply(7, proposal(Change::Patch(edit())), 1.).unwrap();
}
