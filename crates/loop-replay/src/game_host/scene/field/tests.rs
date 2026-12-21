use super::super::{field_v1::Edit, tests::triangle};
use super::*;

fn tile(cells: u32) -> Tile {
    Tile {
        cells,
        origin: (-1., -1.),
        extent: 2.,
        base_height: 0.,
        amplitude: 0.5,
        moisture: 0.,
        rgb: (0.3, 0.7, 0.4),
    }
}
fn offer(r: &Resident, update: Change) -> Proposal {
    let mut view = triangle();
    view.mesh = None;
    view.camera.eye = (1., 2., -3.);
    view.tick = r.tick + 1;
    view.revision = r.revision.unwrap_or(0) + 1;
    Proposal {
        epoch: r.stream.epoch,
        base: r.revision,
        view,
        update,
    }
}
fn initial(r: &mut Resident) -> Frame {
    let p = offer(
        r,
        Change::Replace(vec![
            Page {
                slot: 0,
                data: tile(8),
            },
            Page {
                slot: 63,
                data: Tile {
                    origin: (1., -1.),
                    ..tile(32)
                },
            },
        ]),
    );
    r.accept_field(p, 1, None).unwrap()
}
fn change(r: &mut Resident, slot: u32, value: Option<Tile>) -> Frame {
    let p = offer(r, Change::Patch(vec![Edit { slot, value }]));
    r.accept_field(p, r.tick + 1, r.revision).unwrap()
}
#[test]
fn field_rejects_stale_duplicate_and_invalid_batches_atomically() {
    let mut r = Resident::default();
    let p = offer(&r, Change::Reuse);
    assert!(r.accept_field(p, 1, None).is_err());
    initial(&mut r);
    let good = r.receipt.clone();
    let before = r.pages.clone();
    let valid = Edit {
        slot: 0,
        value: Some(tile(16)),
    };
    let patch = || offer(&r, Change::Patch(vec![valid]));
    let mut stale = patch();
    stale.base = Some(0);
    let mut old = patch();
    old.epoch = Resident::default().stream.epoch;
    let mut bad = patch();
    bad.view.revision = 1;
    let mut mesh = patch();
    mesh.view.mesh = triangle().mesh;
    let mut same = offer(&r, Change::Replace(vec![]));
    same.view.revision = 1;
    let mut deny = vec![
        stale,
        old,
        bad,
        mesh,
        same,
        offer(&r, Change::Patch(vec![])),
        offer(&r, Change::Patch(vec![valid; 65])),
        offer(&r, Change::Reuse),
    ];
    for e in [
        valid,
        Edit {
            slot: 1,
            value: None,
        },
        Edit {
            slot: 64,
            value: Some(tile(8)),
        },
        Edit {
            slot: 63,
            value: Some(tile(64)),
        },
        Edit {
            slot: 63,
            value: Some(Tile {
                extent: f32::NAN,
                ..tile(8)
            }),
        },
        Edit {
            slot: 63,
            value: Some(Tile {
                moisture: 1.01,
                ..tile(8)
            }),
        },
    ] {
        deny.push(offer(&r, Change::Patch(vec![valid, e])));
    }
    for p in deny {
        assert!(r.accept_field(p, 2, Some(1)).is_err());
        assert!(Arc::ptr_eq(&r.pages, &before));
        assert_eq!(r.receipt, good);
    }
    let f = change(&mut r, 63, None);
    assert_eq!(f.field.unwrap().wit_bytes, 4);
    assert_eq!(r.pages.len(), 1);
}

#[test]
fn field_checkpoint_bound_and_legacy_shape() {
    use crate::game_host::{SceneState, save::Logical};
    let scene = SceneState::default();
    assert!(!serde_json::to_string(&scene).unwrap().contains("logical"));
    let mut payload = Logical {
        schema: "sample:field".into(),
        version: 1,
        bytes: vec![255; 12 * 1024],
    };
    payload.check().unwrap();
    let checkpoint = crate::game_host::ScopedCheckpoint {
        version: 2,
        scope: "a".repeat(32),
        component_sha256: "b".repeat(64),
        brush_sha256: "c".repeat(64),
        state_sha256: "d".repeat(64),
        scene: SceneState {
            logical: Some(payload.clone()),
            ..scene
        },
    };
    let encoded = checkpoint.encode().unwrap();
    assert!(encoded.len() < 64 * 1024);
    let restored: crate::game_host::ScopedCheckpoint = serde_json::from_slice(&encoded).unwrap();
    assert_eq!(restored.scene, checkpoint.scene);
    payload.bytes.push(0);
    assert!(payload.check().is_err());
    payload.bytes.clear();
    payload.version = 0;
    assert!(payload.check().is_err());
    payload.version = 1;
    payload.schema = "bad schema".into();
    assert!(payload.check().is_err());
}

#[cfg(windows)]
#[test]
#[ignore = "real Vulkan hardware; destroy/recreate the fixture device"]
fn field_partial_compute_and_cold_device_restore() {
    use crate::game_host::scene::gpu_test::{create, pixels};
    let mut r = Resident::default();
    let first = initial(&mut r);
    let (d, q, mut g) = create();
    let u = g.set_scene(&d, &q, &first, 1.);
    assert!(u.full_rebuild);
    assert_eq!(u.index_bytes, 9408 * 4);
    assert_eq!(u.field.unwrap().descriptor_bytes, 128);
    let before = pixels(&d, &q, &g, 256, 256);
    let probe = |g: &crate::game_host::scene_gpu::SceneGpu| {
        let sample = g.field_summary(&d, &q).unwrap().unwrap();
        assert_eq!(sample["bytes"], 72);
        assert!(sample["maxAbsoluteError"].as_f64().unwrap() < 0.00001);
        sample
    };
    let a = probe(&g);
    let patch = change(
        &mut r,
        0,
        Some(Tile {
            moisture: 1.,
            ..tile(16)
        }),
    );
    let u = g.set_scene(&d, &q, &patch, 1.);
    assert_eq!(u.field.unwrap().descriptor_bytes, 64);
    assert_eq!(
        u.vertex_bytes + u.index_bytes + u.geometry_buffers_created,
        0
    );
    let after = pixels(&d, &q, &g, 256, 256);
    assert!(before != after);
    let b = probe(&g);
    assert_eq!(a["samples"][1], b["samples"][1]);
    assert_ne!(a["samples"][0], b["samples"][0]);
    change(
        &mut r,
        0,
        Some(Tile {
            base_height: -0.25,
            ..tile(8)
        }),
    ); // deliberately skip GPU submission
    let last = change(&mut r, 63, None);
    let u = g.set_scene(&d, &q, &last, 1.);
    assert_eq!(u.field.unwrap().descriptor_bytes, 64);
    assert_eq!(u.draw_count, 1);
    g.resize(&q, 2.);
    let wide = pixels(&d, &q, &g, 512, 256);
    drop(g);
    d.destroy();
    drop(q);
    drop(d);
    let (d, q, mut g) = create();
    let u = g.set_scene(&d, &q, &last, 2.);
    assert!(u.full_rebuild);
    assert_eq!(u.field.unwrap().descriptor_bytes, 64);
    assert!(wide == pixels(&d, &q, &g, 512, 256));
}
