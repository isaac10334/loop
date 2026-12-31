use super::*;
use checkpoint::Guest as _;
use simulation::Guest as _;
use stream::Guest as _;
use viewport::Guest as _;

#[test]
fn flight_and_cold_return() {
    Game::init(0).unwrap();
    let start = Game::render_resident(1, None);
    assert_eq!(surface(32, 16, false), Some(16.25));
    let mut revision = start.view.revision;
    for n in 1..=END {
        Game::set_input(0, 0, 0., 0., if n % 3 == 0 { 9 } else { 8 });
        Game::step(Command::Advance(0)).unwrap();
        let frame = Game::render_resident(1, Some(revision));
        revision = frame.view.revision;
        assert_eq!(frame.view.mesh.is_some(), n == CUT);
        if n == 780 {
            assert!(placements(n)[0].origin.2 > 4.);
        }
    }
    assert_eq!(pose(0, 0, 0).eye, pose(END, 0, 0).eye);
    let scene = Game::snapshot();
    let saved = Game::save_logical();
    assert_eq!(saved.bytes[8], 1);
    assert_eq!(surface(32, 16, true), None);
    let expected = Game::render(None).mesh.unwrap();
    let before = start.view.mesh.unwrap();
    let changed = before
        .vertices
        .iter()
        .zip(&expected.vertices)
        .filter(|(a, b)| a.position != b.position)
        .count();
    assert_eq!(changed, 4);
    Game::init(0).unwrap();
    for _ in 0..12 {
        Game::step(Command::Advance(120)).unwrap();
    }
    assert_eq!(Game::save_logical().bytes, saved.bytes);
    Game::init(0).unwrap();
    Game::restore(scene).unwrap();
    Game::load_logical(saved).unwrap();
    let cold = Game::render_resident(2, None);
    assert!(matches!(cold.update, stream::Change::Replace(_)));
    let rebuilt = cold.view.mesh.unwrap();
    assert_eq!(rebuilt.indices, expected.indices);
    assert_eq!(rebuilt.vertices.len(), expected.vertices.len());
    for (a, b) in rebuilt.vertices.iter().zip(expected.vertices) {
        assert_eq!(a.position, b.position);
        assert_eq!(a.normal, b.normal);
        assert_eq!(a.color, b.color);
    }
}
#[test]
fn early_edit_and_rejected_checkpoint() {
    Game::init(0).unwrap();
    Game::set_input(0, 64, 0., 0., 8);
    Game::step(Command::Advance(0)).unwrap();
    let before = Game::save_logical();
    assert_eq!(before.bytes[8], 1);
    let mut bad = Game::save_logical();
    bad.bytes[8] = 2;
    assert!(Game::load_logical(bad).is_err());
    assert_eq!(Game::save_logical().bytes, before.bytes);
}
