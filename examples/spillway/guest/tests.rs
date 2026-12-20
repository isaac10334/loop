use super::*;
use checkpoint::Guest as _;
use field::Guest as _;
use replica::Guest as _;
use simulation::Guest as _;
use viewport::Guest as _;
fn limits() -> field::Limits {
    field::Limits {
        slots: 64,
        max_cells: 8,
    }
}
fn changed() -> Vec<u8> {
    let mut b = Basin::initial().bytes;
    b[2 + 27] -= 1;
    b[1] += 1;
    b.to_vec()
}
#[test]
fn receipts_and_sparse_updates() {
    Game::init(2).unwrap();
    let b = Basin::initial().bytes.to_vec();
    assert!(Game::receive(0, b.clone()).is_ok());
    let p = Game::render_field(4, None, limits());
    assert!(matches!(p.update,field::Change::Replace(ref pages) if pages.len()==64));
    assert!(matches!(
        Game::render_field(4, Some(0), limits()).update,
        field::Change::Reuse
    ));
    let altered = changed();
    assert!(Game::receive(0, altered.clone()).is_err());
    assert!(Game::receive(3, altered.clone()).is_ok());
    assert!(Game::receive(2, b.clone()).is_err());
    assert!(Game::receive(3, altered.clone()).is_ok());
    let p = Game::render_field(4, Some(0), limits());
    assert_eq!(p.view.revision, 3);
    assert!(matches!(p.update,field::Change::Patch(ref e) if e.len()==1 && e[0].slot==27));
    assert!(matches!(
        Game::render_field(5, Some(3), limits()).update,
        field::Change::Replace(_)
    ));
    assert!(matches!(
        Game::render_field(5, Some(0), limits()).update,
        field::Change::Replace(_)
    ));
    let mut bad = altered.clone();
    bad[2] = 33;
    assert!(Game::receive(4, bad).is_err());
    let mut bad = altered.clone();
    bad[66] += 1;
    assert!(Game::receive(4, bad).is_err());
    let mut bad = altered.clone();
    bad[1] += 1;
    assert!(Game::receive(4, bad).is_err());
    let mut bad = altered.clone();
    bad[0] = 2;
    assert!(Game::receive(4, bad).is_err());
    assert!(Game::receive(4, vec![1]).is_err());
    assert_eq!(Game::save_logical().bytes[0..8], 3u64.to_le_bytes());
}
#[test]
fn intent_no_optimism_and_bounded_queue() {
    Game::init(2).unwrap();
    let before = Game::save_logical().bytes;
    let snap = Game::snapshot();
    Game::set_input(0, 64, 0., 0., 0);
    Game::set_input(0, 16, 0., 0., 0);
    assert_eq!(Game::take_intent(), Some(vec![1, 27]));
    assert_eq!(Game::take_intent(), None);
    assert_eq!(Game::save_logical().bytes, before);
    assert_eq!(Game::snapshot().tick, snap.tick);
    Game::set_input(0, 4 | 128, 0., 0., 0);
    assert_eq!(Game::take_intent(), Some(vec![2, 28]));
    Game::set_input(0, 16, 0., 0., 0);
    assert_eq!(Game::take_intent(), Some(vec![3, 0]));
    assert!(matches!(
        Game::render_field(1, None, limits()).update,
        field::Change::Replace(_)
    ));
    assert!(matches!(
        Game::render_field(1, Some(0), limits()).update,
        field::Change::Reuse
    ));
    Game::set_input(0, 64, 0., 0., 0);
    Game::receive(1, changed()).unwrap();
    assert_eq!(Game::take_intent(), None);
}
#[test]
fn checkpoint_cold_restore_and_validation() {
    Game::init(2).unwrap();
    let zero = Game::save_logical();
    Game::load_logical(zero).unwrap();
    Game::receive(5, changed()).unwrap();
    Game::set_input(8, 4, 0., 0., 50);
    let saved = Game::save_logical();
    let bytes = saved.bytes.clone();
    let mesh = Game::render(None).mesh.unwrap();
    Game::init(2).unwrap();
    Game::load_logical(saved).unwrap();
    assert_eq!(Game::save_logical().bytes, bytes);
    assert!(matches!(
        Game::render_field(1, Some(5), limits()).update,
        field::Change::Replace(_)
    ));
    let restored = Game::render(Some(5)).mesh.unwrap();
    assert_eq!(mesh.indices, restored.indices);
    assert_eq!(mesh.vertices.len(), restored.vertices.len());
    for (a, b) in mesh.vertices.iter().zip(&restored.vertices) {
        assert_eq!(
            (a.position, a.normal, a.color),
            (b.position, b.normal, b.color)
        );
    }
    let mut bad = Game::save_logical();
    bad.bytes[138] = 64;
    assert!(Game::load_logical(bad).is_err());
    assert_eq!(Game::save_logical().bytes, bytes);
}
