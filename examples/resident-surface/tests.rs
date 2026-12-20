use super::*;
use simulation::Guest as _;
use stream::Guest as _;
use viewport::Guest as _;

fn apply(mesh: &mut Mesh, draws: &mut Vec<stream::Placement>, d: stream::Delta) {
    mesh.vertices.truncate(d.vertex_count as usize);
    mesh.indices.truncate(d.index_count as usize);
    draws.truncate(d.placement_count as usize);
    for s in d.vertices {
        for (i, v) in s.values.into_iter().enumerate() {
            let at = s.first as usize + i;
            if at == mesh.vertices.len() {
                mesh.vertices.push(v)
            } else {
                mesh.vertices[at] = v
            }
        }
    }
    for s in d.colors {
        for (i, v) in s.values.into_iter().enumerate() {
            mesh.vertices[s.first as usize + i].color = v;
        }
    }
    for s in d.indices {
        for (i, v) in s.values.into_iter().enumerate() {
            let at = s.first as usize + i;
            if at == mesh.indices.len() {
                mesh.indices.push(v)
            } else {
                mesh.indices[at] = v
            }
        }
    }
    for s in d.placements {
        for (i, v) in s.values.into_iter().enumerate() {
            let at = s.first as usize + i;
            if at == draws.len() {
                draws.push(v)
            } else {
                draws[at] = v
            }
        }
    }
    assert_eq!(
        (mesh.vertices.len(), mesh.indices.len(), draws.len()),
        (
            d.vertex_count as usize,
            d.index_count as usize,
            d.placement_count as usize
        )
    );
}
fn same_render(mesh: &Mesh, draws: &[stream::Placement], full: &Mesh) {
    // Flattened oracle orders the second shared marker last.
    for (di, p) in draws.iter().enumerate() {
        for j in 0..p.count as usize {
            let index = p.first as usize + j;
            let oracle = if di == 2 {
                full.indices.len() - 6 + j
            } else {
                index
            };
            let v = &mesh.vertices[mesh.indices[index] as usize];
            let f = &full.vertices[full.indices[oracle] as usize];
            assert_eq!(
                (
                    v.position.0 + p.origin.0,
                    v.position.1 + p.origin.1,
                    v.position.2 + p.origin.2
                ),
                f.position
            );
            assert_eq!(v.normal, f.normal);
            assert_eq!(v.color, f.color);
        }
    }
}
#[test]
fn resident_equivalence_and_invalidation() {
    Game::init(2).unwrap();
    let p = Game::render_resident(17, None);
    let mut rev = p.view.revision;
    let mut mesh = p.view.mesh.unwrap();
    let mut draws = match p.update {
        stream::Change::Replace(p) => p,
        _ => panic!(),
    };
    assert!(mesh.vertices.len() >= 132_000 && mesh.vertices.len() <= 200_000);
    assert!(mesh.indices.len() >= 560_000 && mesh.indices.len() <= 600_000);
    assert!(mesh.vertices.len() * 36 + mesh.indices.len() * 4 <= 9_600_000);
    assert!(draws.iter().map(|p| p.count as usize).sum::<usize>() <= 600_000);
    assert_eq!(draws[1].first, draws[2].first);
    same_render(&mesh, &draws, &Game::render(None).mesh.unwrap());
    let sun = Game::render(Some(rev)).sun;
    assert!((sun.0 * sun.0 + sun.1 * sun.1 + sun.2 * sun.2 - 1.0).abs() < 0.02);
    for v in &mesh.vertices {
        let n = v.normal;
        assert!((n.0 * n.0 + n.1 * n.1 + n.2 * n.2 - 1.0).abs() < 0.02);
        assert!(
            [v.color.0, v.color.1, v.color.2]
                .iter()
                .all(|x| (0.0..=1.0).contains(x))
        );
    }
    for (held, pressed, ms, kind) in [
        (1, 1, 100, "move"),
        (2, 2, 80, "camera"),
        (8, 8, 80, "camera"),
        (0, 16, 16, "color"),
        (0, 64, 16, "shrink"),
        (0, 64, 16, "grow"),
        (1, 17, 50, "combined"),
    ] {
        Game::set_input(held, pressed, 0.0, 0.0, ms);
        let p = Game::render_resident(17, Some(rev));
        rev = p.view.revision;
        match p.update {
            stream::Change::Reuse => assert_eq!(kind, "camera"),
            stream::Change::Patch(d) => {
                match kind {
                    "move" => {
                        assert_eq!(d.placements.len(), 1);
                        assert_eq!(d.placements[0].first, 1);
                        assert_eq!(d.placements[0].values.len(), 1);
                        assert!(
                            d.vertices.is_empty() && d.colors.is_empty() && d.indices.is_empty()
                        );
                    }
                    "color" => {
                        assert_eq!(d.colors[0].values.len(), COLOR_LEN);
                        assert!(
                            d.vertices.is_empty()
                                && d.indices.is_empty()
                                && d.placements.is_empty()
                        );
                    }
                    "shrink" => {
                        assert_eq!(d.vertex_count as usize, BASE_V);
                        assert!(d.vertices.is_empty() && d.indices.is_empty());
                    }
                    "grow" => {
                        assert_eq!(d.vertices[0].values.len(), TAIL_V);
                        assert_eq!(d.indices[0].values.len(), TAIL_I);
                    }
                    _ => {}
                }
                apply(&mut mesh, &mut draws, d)
            }
            _ => panic!("unexpected replacement"),
        };
        same_render(&mesh, &draws, &Game::render(None).mesh.unwrap());
        let forced = Game::render_resident(17, None);
        assert!(matches!(forced.update, stream::Change::Replace(_)));
        let fresh = forced.view.mesh.unwrap();
        assert_eq!(fresh.vertices.len(), mesh.vertices.len());
        assert_eq!(fresh.indices, mesh.indices);
        same_render(&fresh, &draws, &Game::render(None).mesh.unwrap());
    }
    assert!(matches!(
        Game::render_resident(18, Some(rev)).update,
        stream::Change::Replace(_)
    ));
    assert!(matches!(
        Game::render_resident(18, Some(0)).update,
        stream::Change::Replace(_)
    ));
    let saved = Game::snapshot();
    let before = Game::render(None).mesh.unwrap();
    Game::set_input(1, 1, 0.0, 0.0, 200);
    Game::restore(saved).unwrap();
    let after = Game::render(None).mesh.unwrap();
    assert_eq!(before.indices, after.indices);
    for (a, b) in before.vertices.iter().zip(after.vertices.iter()) {
        assert_eq!(a.position, b.position);
        assert_eq!(a.normal, b.normal);
        assert_eq!(a.color, b.color);
    }
    assert!(matches!(
        Game::render_resident(18, Some(rev)).update,
        stream::Change::Replace(_)
    ));
}
