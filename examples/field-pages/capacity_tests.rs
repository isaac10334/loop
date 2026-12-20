use super::*;
use field::Guest as _;
use viewport::Guest as _;

#[test]
fn advertised_capacity_bounds_and_changes() {
    STATE.with(|s| {
        let mut s = s.borrow_mut();
        s.scene = initial(2);
        s.edits = Edits::default();
        s.revision = 1;
        s.sent = None;
        s.viewport_dirty = true;
    });
    let cap = |slots, max_cells| field::Limits { slots, max_cells };
    let first = Game::render_field(42, None, cap(30, 20));
    let r = first.view.revision;
    match first.update {
        field::Change::Replace(p) => {
            assert_eq!(p.len(), 30);
            assert!(p.iter().all(|p| p.slot < 30 && p.data.cells == 16));
        }
        _ => panic!(),
    }
    assert!(matches!(
        Game::render_field(42, Some(r), cap(30, 20)).update,
        field::Change::Reuse
    ));
    Game::set_input(0, 64 | 16 | 1, 0., 0., 0);
    let next = Game::render_field(42, Some(r), cap(30, 20));
    match next.update {
        field::Change::Patch(p) => {
            assert_eq!(p.len(), 1);
            let t = p[0].value.as_ref().unwrap();
            assert_eq!(p[0].slot, 27);
            assert_eq!(t.cells, 8);
            assert_eq!(t.base_height, -1.0 / 16.0);
        }
        _ => panic!(),
    }
    let small = Game::render_field(43, None, cap(2, 8));
    assert_eq!(small.view.revision, next.view.revision);
    match small.update {
        field::Change::Replace(ref pages) => {
            assert_eq!(pages.len(), 2);
            assert_eq!(pages[1].slot, 1);
            assert_eq!(pages[1].data.origin, (-1.0, -1.0));
            assert_eq!(pages[1].data.base_height, -1.0 / 16.0);
        }
        _ => panic!(),
    }
    Game::set_input(0, 64, 0., 0., 0);
    let edit = Game::render_field(43, Some(small.view.revision), cap(2, 8));
    assert!(
        matches!(edit.update, field::Change::Patch(ref p) if p.len() == 1 && p[0].slot == 1 && p[0].value.as_ref().unwrap().base_height == -0.125)
    );
    let limited = Game::render_field(44, None, cap(2, 7));
    assert_eq!(limited.view.revision, edit.view.revision);
    assert!(matches!(limited.update, field::Change::Replace(ref p) if p.is_empty()));
    let larger = Game::render_field(45, None, cap(64, 32));
    assert_eq!(larger.view.revision, limited.view.revision);
    assert!(matches!(larger.update, field::Change::Replace(ref p) if p.len() == 64));
}

#[test]
fn digging_caps_at_sixteen() {
    STATE.with(|s| {
        let mut s = s.borrow_mut();
        s.edits = Edits::default();
        s.revision = 1;
        s.sent = None;
    });
    for _ in 0..50 {
        Game::set_input(0, 64, 0., 0., 0);
    }
    STATE.with(|s| {
        let s = s.borrow();
        assert_eq!(s.edits.dig, 16);
        assert_eq!(s.revision, 17);
    });
}
