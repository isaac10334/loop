use super::*;
use camera::Guest as _;
use checkpoint::Guest as _;
use simulation::Guest as _;
use stream::Guest as _;
use viewport::Guest as _;
#[test]
fn moving_surfaces_stay_continuous_at_the_period_boundary() {
    for i in 0..SECTORS {
        let at = |orbit| {
            placement(
                i,
                Logical {
                    orbit,
                    fractured: true,
                    ..Logical::default()
                },
            )
            .origin
        };
        let a = at(9999);
        let b = at(0);
        let c = at(1);
        let distance = |x: (f32, f32, f32), y: (f32, f32, f32)| {
            ((x.0 - y.0).powi(2) + (x.1 - y.1).powi(2) + (x.2 - y.2).powi(2)).sqrt()
        };
        assert!(distance(a, b) < 1.1 * distance(b, c));
    }
}

#[test]
fn trace_and_restore() {
    Game::init(0).unwrap();
    let a = Game::render_resident(2, None);
    let r = a.view.revision;
    assert!(matches!(a.update, stream::Change::Replace(_)));
    Game::set_input(1 | 8 | 256 | 1024, 0, 0., 0., 100);
    assert!(matches!(
        Game::render_resident(2, Some(r)).update,
        stream::Change::Reuse
    ));
    Game::set_input(0, 128, 0., 0., 0);
    let p = Game::view_pose(123, r);
    assert_eq!((p.tick, p.revision), (123, r));
    assert_eq!(p.anchor, (274877906944., 274877906944., 274877906944.));
    let dot = p.direction.0 * p.up.0 + p.direction.1 * p.up.1 + p.direction.2 * p.up.2;
    assert!(dot.abs() < 1e-10);
    Game::set_input(0, 16, 0., 0., 0);
    let q = Game::render_resident(2, Some(r));
    let r = q.view.revision;
    match q.update {
        stream::Change::Patch(d) => {
            assert_eq!(d.placements.len(), 1);
            assert!(d.vertices.is_empty())
        }
        _ => panic!(),
    }
    Game::step(Command::Advance(0)).unwrap();
    let q = Game::render_resident(2, Some(r));
    let r = q.view.revision;
    match q.update {
        stream::Change::Patch(d) => {
            assert_eq!(d.placements.len(), 1);
            assert!(d.vertices.is_empty())
        }
        _ => panic!(),
    }
    Game::set_input(0, 64, 0., 0., 0);
    let q = Game::render_resident(2, Some(r));
    match q.update {
        stream::Change::Patch(d) => {
            assert_eq!(d.vertices.len(), 1);
            assert!(d.placements.is_empty());
            assert_eq!(d.vertices[0].values.len(), 1)
        }
        _ => panic!(),
    }
    let saved = Game::save_logical();
    let scene = Game::snapshot();
    let full = Game::render_resident(2, None);
    let expected = format!("{:?}", full.update);
    let expected_mesh = format!("{:?}", full.view.mesh);
    let expected_pose = format!("{:?}", Game::view_pose(scene.tick, full.view.revision));
    Game::init(0).unwrap();
    Game::restore(scene).unwrap();
    Game::load_logical(saved).unwrap();
    let restored = Game::render_resident(2, None);
    assert_eq!(format!("{:?}", restored.update), expected);
    assert!(format!("{:?}", restored.view.mesh) == expected_mesh);
    assert_eq!(
        format!("{:?}", Game::view_pose(scene.tick, restored.view.revision)),
        expected_pose
    );
}
#[test]
fn legacy_and_excavation_are_bounded() {
    Game::init(0).unwrap();
    let first = Game::render(None);
    let original = first.mesh.unwrap();
    assert!(Game::render(Some(first.revision)).mesh.is_none());
    Game::set_input(0, 16, 0., 0., 0);
    let broken = Game::render(Some(first.revision));
    let moved = broken.mesh.unwrap();
    let shard = V + 5 * N + 4;
    assert_ne!(
        original.vertices[shard].position,
        moved.vertices[shard].position
    );
    Game::set_input(0, 64, 0., 0., 0);
    let dug = Game::render(Some(broken.revision));
    let dugmesh = dug.mesh.unwrap();
    assert!(
        (moved.vertices[shard].position.1 - dugmesh.vertices[shard].position.1 - 0.0625).abs()
            < 1e-6
    );
    assert_eq!(moved.indices, dugmesh.indices);
    assert!(Game::render(Some(dug.revision)).mesh.is_none());
}
#[test]
fn corrupt_checkpoint_is_atomic() {
    Game::init(0).unwrap();
    let before = Game::save_logical();
    let mut bad = Game::save_logical();
    bad.bytes[13] = 2;
    assert!(Game::load_logical(bad).is_err());
    assert_eq!(Game::save_logical().bytes, before.bytes);
}

fn valid_mesh(m: &Mesh, p: &[stream::Placement]) {
    assert_eq!(m.vertices.len(), V * SECTORS);
    assert_eq!(m.indices.len(), I * SECTORS);
    for v in &m.vertices {
        for x in [v.position.0, v.position.1, v.position.2] {
            assert!(x.is_finite() && x.abs() <= 1024.);
        }
        let n = v.normal;
        assert!((n.0 * n.0 + n.1 * n.1 + n.2 * n.2 - 1.).abs() < 0.02);
        for x in [v.color.0, v.color.1, v.color.2] {
            assert!((0.0..=1.0).contains(&x));
        }
    }
    for i in &m.indices {
        assert!((*i as usize) < m.vertices.len());
    }
    for t in p {
        assert_eq!(t.first % 3, 0);
        assert_eq!(t.count % 3, 0);
        assert!(t.first + t.count <= m.indices.len() as u32);
        for x in [t.origin.0, t.origin.1, t.origin.2] {
            assert!(x.is_finite() && x.abs() <= 1024.);
        }
        assert_eq!(t.right, (1., 0., 0.));
        assert_eq!(t.up, (0., 1., 0.));
        assert_eq!(t.forward, (0., 0., 1.));
    }
}
#[test]
fn patch_matches_forced_full_and_bounds() {
    Game::init(0).unwrap();
    let initial = Game::render_resident(4, None);
    let mut revision = initial.view.revision;
    let mut mesh = initial.view.mesh.unwrap();
    let mut placements = match initial.update {
        stream::Change::Replace(p) => p,
        _ => panic!(),
    };
    valid_mesh(&mesh, &placements);
    for n in 0..40 {
        if n == 0 {
            Game::set_input(0, 16, 0., 0., 0);
        } else if n % 3 == 0 {
            Game::set_input(0, 64, 0., 0., 0);
        } else {
            Game::step(Command::Advance(0)).unwrap();
        }
        let q = Game::render_resident(4, Some(revision));
        assert!(q.view.revision > revision);
        revision = q.view.revision;
        match q.update {
            stream::Change::Patch(d) => {
                for s in d.vertices {
                    for (i, v) in s.values.into_iter().enumerate() {
                        mesh.vertices[s.first as usize + i] = v;
                    }
                }
                for s in d.placements {
                    for (i, v) in s.values.into_iter().enumerate() {
                        placements[s.first as usize + i] = v;
                    }
                }
                assert!(d.indices.is_empty() && d.colors.is_empty());
            }
            _ => panic!(),
        };
        let full = Game::render_resident(4, None);
        let full_mesh = full.view.mesh.unwrap();
        let full_placements = match full.update {
            stream::Change::Replace(p) => p,
            _ => panic!(),
        };
        assert!(format!("{:?}", mesh) == format!("{:?}", full_mesh));
        assert!(format!("{:?}", placements) == format!("{:?}", full_placements));
        valid_mesh(&mesh, &placements);
    }
}
#[test]
fn camera_poles_and_coordinate_rebase() {
    Game::init(0).unwrap();
    let rev = Game::render_resident(3, None).view.revision;
    for _ in 0..80 {
        Game::set_input(1 | 512, 0, 0., 0., 100);
        let p = Game::view_pose(99, rev);
        let dot = p.direction.0 * p.up.0 + p.direction.1 * p.up.1 + p.direction.2 * p.up.2;
        assert!(dot.abs() < 1e-10);
        assert!(p.near >= 0.01 && p.far <= 8192. && p.far / p.near <= 100000.);
        let f = Game::render(Some(rev));
        let e = f.camera.eye;
        assert!(e.0 * e.0 + e.2 * e.2 > e.1 * e.1 * 1e-8);
        assert!(matches!(
            Game::render_resident(3, Some(rev)).update,
            stream::Change::Reuse
        ));
    }
    let near = Game::view_pose(0, rev);
    Game::set_input(0, 128, 0., 0., 0);
    let far = Game::view_pose(0, rev);
    assert_eq!(near.direction, far.direction);
    assert_eq!(near.up, far.up);
    assert!(((far.eye.0 - far.anchor.0) - near.eye.0).abs() < 0.0001);
    assert!(matches!(
        Game::render_resident(3, Some(rev)).update,
        stream::Change::Reuse
    ));
}

#[test]
fn terminal_revision_can_reopen_but_cannot_advance_or_alias() {
    Game::init(0).unwrap();
    let mut p = Game::save_logical();
    p.bytes[0..8].copy_from_slice(&(MAX_REV - 1).to_le_bytes());
    Game::load_logical(p).unwrap();
    Game::set_input(0, 64, 0., 0., 16);
    let terminal = Game::save_logical();
    assert_eq!(terminal.bytes[0..8], MAX_REV.to_le_bytes());
    Game::init(0).unwrap();
    Game::load_logical(terminal).unwrap();
    let old = Game::save_logical().bytes;
    Game::set_input(1, 64, 0., 0., 16);
    assert!(Game::step(Command::Advance(0)).is_err());
    assert_eq!(Game::save_logical().bytes, old);
    let mut scene = Game::init(0).unwrap();
    scene.tick = u64::MAX - 1;
    Game::restore(scene).unwrap();
    let end = Game::step(Command::Advance(0)).unwrap();
    assert_eq!(end.tick, u64::MAX);
    Game::restore(end).unwrap();
    assert!(Game::step(Command::Advance(0)).is_err());
}
