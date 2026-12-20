use super::*;
use camera::Guest as _;
use checkpoint::Guest as _;
use simulation::Guest as _;
use stream::Guest as _;
use viewport::Guest as _;
#[test]
fn restore_never_strands_the_eye_outside_its_saved_world() {
    Game::init(0).unwrap();
    let small = Game::save_logical();
    let previous = small.bytes.clone();
    let mut scene = Game::snapshot();
    scene.marker_offset_milli = 12_000;
    Game::restore(scene).unwrap();
    assert!(Game::load_logical(small).is_err());
    assert_eq!(Game::save_logical().bytes, previous);
    let mut large = Game::save_logical();
    large.bytes[0] = 1;
    Game::load_logical(large).unwrap();
    Game::set_input(4, 0, 0., 0., 100);
    assert_eq!(Game::snapshot().marker_offset_milli, 11_800);
}
#[test]
fn scales_and_sparse_boundaries() {
    let mut l = fresh().logical;
    for (i, w) in [8, 32, 128].into_iter().enumerate() {
        l.scale = i as u8;
        assert_eq!(width(l), w);
        assert_eq!(sample(l, (0, 0, 0), (8, 0, 8)), Sample::Solid);
        assert_eq!(sample(l, (0, 0, 0), (8, 1, 8)), Sample::Empty);
        assert_eq!(sample(l, (w as i64 / 2, 0, 0), (0, 0, 0)), Sample::Missing);
        assert_eq!(sample(l, (0, 0, 0), (16, 0, 0)), Sample::Missing);
    }
}
#[test]
fn incremental_exact_and_cold_restore() {
    Game::init(0).unwrap();
    let first = Game::render_resident(1, None);
    let old = first.view.mesh.unwrap();
    let rev = first.view.revision;
    Game::set_input(0, 64, 0., 0., 0);
    let delta = Game::render_resident(1, Some(rev));
    let mut updated = old.vertices;
    let full = Game::render(None).mesh.unwrap();
    assert!(
        updated
            .iter()
            .zip(&full.vertices)
            .any(|(a, b)| a.position != b.position),
        "oracle catches omitted edit"
    );
    match delta.update {
        stream::Change::Patch(d) => {
            assert_eq!(d.vertices.len(), 1);
            let span = &d.vertices[0];
            for (i, v) in span.values.iter().enumerate() {
                updated[span.first as usize + i] = v.clone();
            }
        }
        _ => panic!("expected patch"),
    };
    assert_eq!(updated.len(), full.vertices.len());
    for (a, b) in updated.iter().zip(full.vertices.iter()) {
        assert_eq!(a.position, b.position);
        assert_eq!(a.color, b.color);
    }
    let save = Game::save_logical();
    let scene = Game::snapshot();
    Game::init(0).unwrap();
    Game::restore(scene).unwrap();
    Game::load_logical(save).unwrap();
    let restored = Game::render_resident(1, Some(delta.view.revision));
    assert!(matches!(restored.update, stream::Change::Replace(_)));
    let after = restored.view.mesh.unwrap();
    assert_eq!(after.vertices.len(), full.vertices.len());
    assert_eq!(after.indices, full.indices);
    for (a, b) in after.vertices.iter().zip(&full.vertices) {
        assert_eq!(
            (a.position, a.color, a.normal),
            (b.position, b.color, b.normal)
        );
    }
}
#[test]
fn scale_work_pose_and_validation() {
    Game::init(0).unwrap();
    let a = Game::render_resident(3, None);
    let reference = a.view.mesh.unwrap();
    for _ in 0..2 {
        Game::set_input(0, 16, 0., 0., 0);
        let p = Game::render_resident(3, None);
        let m = p.view.mesh.unwrap();
        assert_eq!(m.vertices.len(), reference.vertices.len());
        assert_eq!(m.indices, reference.indices);
        for (a, b) in m.vertices.iter().zip(&reference.vertices) {
            assert_eq!(a.position, b.position);
            assert_eq!(a.color, b.color);
        }
    }
    Game::set_input(0, 128, 0., 0., 0);
    let p = Game::view_pose(123, 456);
    assert_eq!((p.tick, p.revision), (123, 456));
    assert_eq!(p.anchor.0, FAR_ANCHOR as f64);
    assert!(p.near >= 0.01 && p.far <= 8192. && p.far / p.near <= 100000.);
    let before = Game::save_logical();
    let mut bad = Game::save_logical();
    bad.bytes[1] = 2;
    assert!(Game::load_logical(bad).is_err());
    assert_eq!(Game::save_logical().bytes, before.bytes);
}
#[test]
fn jump_and_boundary_scale_require_replacement() {
    Game::init(0).unwrap();
    let first = Game::render_resident(5, None);
    let mut rev = first.view.revision;
    for _ in 0..6 {
        Game::set_input(1, 0, 0., 0., 100);
    }
    let jump = Game::render_resident(5, Some(rev));
    assert!(matches!(jump.update, stream::Change::Replace(_)));
    rev = jump.view.revision;
    Game::set_input(0, 16, 0., 0., 0);
    let scale = Game::render_resident(5, Some(rev));
    assert!(matches!(scale.update, stream::Change::Replace(_)));
}
#[test]
fn switching_sites_only_patches_the_visible_difference() {
    // Travel, shrink and a lost base still take the full path. Here only the
    // choice of local site changes, including sites outside the current window.
    for (scale, center) in [(0, 0), (0, -4), (0, 3), (1, 4), (2, 5), (2, -5)] {
        for mask in 0..4 {
            Game::init(0).unwrap();
            STATE.with(|s| {
                let mut s = s.borrow_mut();
                s.logical.scale = scale;
                s.scene.marker_offset_milli = center * 1000;
                s.logical.edits = [mask & 1 != 0, mask & 2 != 0];
            });
            let start = Game::render_resident(7, None);
            let mut resident = start.view.mesh.unwrap();
            let mut revision = start.view.revision;
            for _ in 0..2 {
                Game::set_input(0, 128, 0., 0., 0);
                let next = Game::render_resident(7, Some(revision));
                assert!(
                    next.view.mesh.is_none(),
                    "a rebase must not resend the window"
                );
                let stream::Change::Patch(d) = next.update else {
                    panic!("expected a site patch")
                };
                let visible = (-3..=4).contains(&center);
                assert_eq!(
                    d.vertices.len(),
                    usize::from(visible && matches!(mask, 1 | 2))
                );
                assert!(d.colors.is_empty() && d.indices.is_empty() && d.placements.is_empty());
                for span in d.vertices {
                    assert_eq!(span.values.len(), 4);
                    let first = span.first as usize;
                    resident.vertices[first..first + 4].clone_from_slice(&span.values);
                }
                let full = STATE.with(|s| mesh(pic(&s.borrow())));
                assert_eq!(resident.indices, full.indices);
                for (a, b) in resident.vertices.iter().zip(&full.vertices) {
                    assert_eq!(
                        (a.position, a.normal, a.color),
                        (b.position, b.normal, b.color)
                    );
                }
                revision = next.view.revision;
            }
            assert!(matches!(
                Game::render_resident(8, Some(revision)).update,
                stream::Change::Replace(_)
            ));
        }
    }
}

#[test]
fn rebase_revisit_and_boundary_refusal() {
    Game::init(0).unwrap();
    Game::set_input(0, 64, 0., 0., 0);
    Game::set_input(0, 128, 0., 0., 0);
    assert_eq!(
        sample(
            STATE.with(|s| s.borrow().logical),
            (FAR_ANCHOR, FAR_ANCHOR, FAR_ANCHOR),
            (8, 0, 8)
        ),
        Sample::Solid
    );
    Game::set_input(0, 128, 0., 0., 0);
    assert_eq!(
        sample(STATE.with(|s| s.borrow().logical), (0, 0, 0), (8, 0, 8)),
        Sample::Empty
    );
    for _ in 0..30 {
        Game::set_input(1, 0, 0., 0., 100);
    }
    assert!(Game::snapshot().marker_offset_milli < 4000);
    let prev = Game::snapshot().marker_offset_milli;
    for _ in 0..4 {
        Game::set_input(1, 0, 0., 0., 100);
    }
    assert_eq!(Game::snapshot().marker_offset_milli, prev);
}

#[test]
fn terminal_revision_can_reopen_but_cannot_advance_or_alias() {
    Game::init(0).unwrap();
    let mut p = Game::save_logical();
    p.bytes[4..12].copy_from_slice(&(MAX_REV - 1).to_le_bytes());
    Game::load_logical(p).unwrap();
    Game::set_input(0, 64, 0., 0., 16);
    let terminal = Game::save_logical();
    assert_eq!(terminal.bytes[4..12], MAX_REV.to_le_bytes());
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
