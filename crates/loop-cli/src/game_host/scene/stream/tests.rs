use super::super::{
    stream_v1::{ColorSpan, IndexSpan, PlacementSpan, VertexSpan},
    tests::triangle,
};
use super::*;

// Use a small, valid Component with ordinary, disjoint buffers. Exercise the
// result of an exported function, not just arguments to a host import.
#[test]
fn wasmtime_caps_nested_list_lifting_before_the_host_receives_a_frame() {
    use wasmtime::{
        Engine, Store,
        component::{Component, Linker},
    };
    let wasm = wat::parse_str(
        r#"(component
        (core module $m
            (memory (export "memory") 1)
            (data (i32.const 0) "\08\00\00\00\02\00\00\00")
            (data (i32.const 8) "\20\00\00\00\00\01\00\00\20\01\00\00\00\01\00\00")
            (func (export "read") (result i32) i32.const 0))
        (core instance $i (instantiate $m))
        (func (export "read") (result (list (list u8)))
            (canon lift (core func $i "read") (memory $i "memory"))))"#,
    )
    .unwrap();
    let engine = Engine::default();
    let component = Component::from_binary(&engine, &wasm).unwrap();
    let read = |budget| {
        let mut store = Store::new(&engine, ());
        store.set_hostcall_fuel(budget);
        let instance = Linker::new(&engine)
            .instantiate(&mut store, &component)
            .unwrap();
        instance
            .get_typed_func::<(), (Vec<Vec<u8>>,)>(&mut store, "read")
            .unwrap()
            .call(&mut store, ())
    };
    assert_eq!(read(1024).unwrap().0, vec![vec![0; 256]; 2]);
    assert!(read(400).is_err());
}

#[cfg(windows)]
#[test]
#[ignore = "real Vulkan hardware; destroys and recreates this test's device"]
fn resident_restore_after_device_replacement_and_skipped_patch() {
    use crate::game_host::{readback, scene_gpu::SceneGpu};
    use wgpu as gpu;
    const FORMAT: gpu::TextureFormat = gpu::TextureFormat::Bgra8UnormSrgb;
    let create = || {
        let instance = gpu::Instance::new(gpu::InstanceDescriptor {
            backends: gpu::Backends::VULKAN,
            ..gpu::InstanceDescriptor::new_without_display_handle()
        });
        let adapter = pollster::block_on(instance.request_adapter(&Default::default())).unwrap();
        assert!(matches!(
            adapter.get_info().device_type,
            gpu::DeviceType::DiscreteGpu | gpu::DeviceType::IntegratedGpu
        ));
        let (device, queue) =
            pollster::block_on(adapter.request_device(&Default::default())).unwrap();
        let renderer = SceneGpu::new(&device, FORMAT);
        (device, queue, renderer)
    };
    let pixels = |d: &gpu::Device, q: &gpu::Queue, g: &SceneGpu, width, height| {
        let target = d.create_texture(&gpu::TextureDescriptor {
            label: Some("resident pixel comparison"),
            size: gpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: gpu::TextureDimension::D2,
            format: FORMAT,
            usage: gpu::TextureUsages::RENDER_ATTACHMENT | gpu::TextureUsages::COPY_SRC,
            view_formats: &[],
        });
        let depth = readback::depth(d, [width, height]);
        let mut encoder = d.create_command_encoder(&Default::default());
        g.encode(
            &mut encoder,
            &target.create_view(&Default::default()),
            &depth,
            None,
        );
        q.submit([encoder.finish()]);
        readback::rgba(d, q, &target).unwrap()
    };
    let mut r = Resident::default();
    let initial = r.accept_stream(snapshot(&r), 1, None).unwrap();
    let (d, q, mut g) = create();
    assert!(g.set_scene(&d, &q, &initial, 1.).full_rebuild);
    drop(initial);
    let before = pixels(&d, &q, &g, 256, 256);
    let mut edit = empty();
    edit.colors.push(ColorSpan {
        first: 0,
        values: vec![(0., 0., 1.); 3],
    });
    let changed = apply_patch(&mut r, edit);
    let upload = g.set_scene(&d, &q, &changed, 1.);
    assert_eq!(
        (
            upload.vertex_bytes,
            upload.index_bytes,
            upload.geometry_buffers_created
        ),
        (36, 0, 0)
    );
    drop(changed);
    let blue = pixels(&d, &q, &g, 256, 256);
    assert!(blue != before, "missed color edit");
    // Skip an intermediate color edit. A subsequent placement cannot apply
    // against a stale GPU revision even if that buffer alone would fit.
    let mut skipped = empty();
    skipped.colors.push(ColorSpan {
        first: 0,
        values: vec![(0., 1., 0.); 3],
    });
    apply_patch(&mut r, skipped);
    let mut move_it = empty();
    let moved = Placement {
        origin: (-0.5, 0., 0.),
        ..identity()
    };
    move_it.placements.push(PlacementSpan {
        first: 0,
        values: vec![moved],
    });
    let final_frame = apply_patch(&mut r, move_it);
    assert!(g.set_scene(&d, &q, &final_frame, 1.).full_rebuild);
    let expected = pixels(&d, &q, &g, 256, 256);
    assert!(expected != blue);
    g.resize(&q, 2.);
    let wide = pixels(&d, &q, &g, 512, 256);
    drop(g);
    d.destroy();
    drop(q);
    drop(d);
    let (d, q, mut g) = create();
    let upload = g.set_scene(&d, &q, &final_frame, 2.);
    assert!(upload.full_rebuild);
    assert!(pixels(&d, &q, &g, 512, 256) == wide);
    let mut full = snapshot(&r);
    full.view.tick = r.tick;
    full.view.revision = r.revision.unwrap();
    for v in &mut full.view.mesh.as_mut().unwrap().vertices {
        v.color = (0., 1., 0.);
    }
    full.update = Change::Replace(vec![moved]);
    let oracle = r.accept_stream(full, r.tick, None).unwrap();
    g.set_scene(&d, &q, &oracle, 1.);
    assert!(pixels(&d, &q, &g, 256, 256) == expected);
    g.set_scene(&d, &q, &oracle, 2.);
    assert!(pixels(&d, &q, &g, 512, 256) == wide);
}

fn identity() -> Placement {
    Placement {
        first: 0,
        count: 3,
        right: (1., 0., 0.),
        up: (0., 1., 0.),
        forward: (0., 0., 1.),
        origin: (0., 0., 0.),
    }
}
fn snapshot(r: &Resident) -> Proposal {
    Proposal {
        epoch: r.stream.epoch,
        base: None,
        view: triangle(),
        update: Change::Replace(vec![identity()]),
    }
}
fn empty() -> Delta {
    Delta {
        vertex_count: 3,
        index_count: 3,
        placement_count: 1,
        vertices: vec![],
        indices: vec![],
        colors: vec![],
        placements: vec![],
    }
}
fn patch(r: &Resident, d: Delta) -> Proposal {
    let mut view = triangle();
    view.mesh = None;
    view.tick = r.tick + 1;
    view.revision = r.revision.unwrap() + 1;
    Proposal {
        epoch: r.stream.epoch,
        base: r.revision,
        view,
        update: Change::Patch(d),
    }
}
fn apply_patch(r: &mut Resident, d: Delta) -> Frame {
    r.accept_stream(patch(r, d), r.tick + 1, r.revision)
        .unwrap()
}
fn denied(r: &mut Resident, p: Proposal, reason: &str) {
    let good = r.receipt.clone();
    let before = Arc::as_ptr(r.stream.shadow.as_ref().unwrap());
    let err = r.accept_stream(p, r.tick + 1, r.revision).err().unwrap();
    assert!(err.to_string().contains(reason), "{err}");
    assert_eq!(r.receipt, good);
    assert_eq!(Arc::as_ptr(r.stream.shadow.as_ref().unwrap()), before);
    let mut blocks = Blocks::default();
    assert_eq!(
        blocks.update(
            r.stream.shadow.as_ref().unwrap(),
            (0, 0),
            &Changes::default(),
            true,
            &mut Payload::default()
        ),
        r.mesh_hash
    );
}

#[test]
fn stale_late_invalid_or_oversized_proposals_are_atomic() {
    let mut r = Resident::default();
    r.accept_stream(snapshot(&r), 1, None).unwrap();
    let mut p = patch(&r, empty());
    p.epoch = Resident::default().stream.epoch;
    denied(&mut r, p, "BASE");
    let mut p = patch(&r, empty());
    p.base = Some(0);
    denied(&mut r, p, "BASE");
    let mut p = patch(&r, empty());
    p.view.tick = 0;
    denied(&mut r, p, "TICK");
    let mut p = patch(&r, empty());
    p.view.revision = 2;
    denied(&mut r, p, "REVISION");
    let mut p = patch(&r, empty());
    p.view.camera.fov_y = f32::NAN;
    denied(&mut r, p, "CAMERA");
    let mut good = empty();
    good.colors.push(ColorSpan {
        first: 1,
        values: vec![(0., 1., 0.)],
    });
    let mut bad = good.clone();
    bad.indices.push(IndexSpan {
        first: 2,
        values: vec![3],
    });
    let p = patch(&r, bad);
    denied(&mut r, p, "INDEX");
    for invalid in [
        Placement {
            origin: (f32::INFINITY, 0., 0.),
            ..identity()
        },
        Placement {
            count: u32::MAX,
            ..identity()
        },
        Placement {
            forward: (0., 0., -1.),
            ..identity()
        },
    ] {
        let mut d = good.clone();
        d.placements.push(PlacementSpan {
            first: 0,
            values: vec![invalid],
        });
        let p = patch(&r, d);
        denied(&mut r, p, "PLACEMENT");
    }
    let mut d = good.clone();
    d.vertices.push(VertexSpan {
        first: 0,
        values: triangle().mesh.unwrap().vertices,
    });
    let p = patch(&r, d);
    denied(&mut r, p, "duplicate");
    for (first, count) in [(u32::MAX, 1), (0, 0), (1, 1), (2, 2), (0, 1)] {
        let mut d = good.clone();
        d.colors.push(ColorSpan {
            first,
            values: vec![(1., 1., 1.); count],
        });
        let p = patch(&r, d);
        denied(&mut r, p, "RANGE");
    }
    let mut d = good.clone();
    d.colors = vec![good.colors[0].clone(); MAX_SPANS + 1];
    let p = patch(&r, d);
    denied(&mut r, p, "BUDGET");
    let mut d = empty();
    d.vertex_count = 4;
    let p = patch(&r, d);
    denied(&mut r, p, "RANGE");
    let mut d = empty();
    d.index_count = MAX_INDICES as u32 + 3;
    let p = patch(&r, d);
    denied(&mut r, p, "BUDGET");
    let old = patch(&r, good.clone());
    apply_patch(&mut r, good);
    denied(&mut r, old, "BASE");
    assert_eq!(
        r.stream.shadow.as_ref().unwrap().mesh.vertices[1].color,
        (0., 1., 0.)
    );
}

#[test]
fn shrink_checks_retained_indices_and_draws_and_forgets_the_tail() {
    let mut r = Resident::default();
    r.accept_stream(snapshot(&r), 1, None).unwrap();
    let initial = r.mesh_hash.clone();
    let mut grow = empty();
    grow.vertex_count = 6;
    grow.index_count = 6;
    grow.placement_count = 2;
    grow.vertices.push(VertexSpan {
        first: 3,
        values: triangle().mesh.unwrap().vertices,
    });
    grow.indices.push(IndexSpan {
        first: 2,
        values: vec![5, 3, 4, 5],
    });
    grow.placements.push(PlacementSpan {
        first: 1,
        values: vec![Placement {
            first: 3,
            ..identity()
        }],
    });
    apply_patch(&mut r, grow.clone());
    let appended = r.mesh_hash.clone();
    let p = patch(&r, empty());
    denied(&mut r, p, "retained index");
    let mut shrink = empty();
    shrink.indices.push(IndexSpan {
        first: 2,
        values: vec![2],
    });
    shrink.placement_count = 2;
    let p = patch(&r, shrink.clone());
    denied(&mut r, p, "PLACEMENT");
    shrink.placement_count = 1;
    let frozen = apply_patch(&mut r, shrink);
    assert_eq!(r.mesh_hash, initial);
    apply_patch(&mut r, grow);
    assert_eq!(r.mesh_hash, appended);
    assert_eq!(frozen.stream.unwrap().geometry.mesh.indices, [0, 1, 2]);
}

#[test]
fn local_edits_match_snapshot_hash_without_copying_static_mesh() {
    let mut r = Resident::default();
    let mut source = snapshot(&r);
    let mesh = source.view.mesh.as_mut().unwrap();
    mesh.vertices.resize(132_348, mesh.vertices[0]);
    mesh.indices.resize(132_348, 2);
    source.update = Change::Replace(vec![identity(), identity()]);
    r.accept_stream(source.clone(), 1, None).unwrap();
    let mut edit = empty();
    edit.vertex_count = 132_348;
    edit.index_count = 132_348;
    edit.placement_count = 2;
    let moved = Placement {
        origin: (0.4, 0., 0.),
        ..identity()
    };
    edit.placements.push(PlacementSpan {
        first: 1,
        values: vec![moved],
    });
    let frame = apply_patch(&mut r, edit.clone()).stream.unwrap();
    assert_eq!(frame.payload.hashed_chunks, 0);
    assert_eq!(frame.payload.placement_bytes, 56);
    assert!(frame.payload.copied_bytes < 1024);
    drop(frame);
    edit.placements.clear();
    edit.colors.push(ColorSpan {
        first: 511,
        values: vec![(0., 0., 1.); 2],
    });
    let frame = apply_patch(&mut r, edit).stream.unwrap();
    assert_eq!(frame.payload.hashed_chunks, 2);
    assert!(frame.payload.copied_bytes < 1024);
    source.view.tick = r.tick;
    source.view.revision = r.revision.unwrap();
    source.update = Change::Replace(vec![identity(), moved]);
    assert!(r.accept_stream(source.clone(), r.tick, None).is_err());
    for v in &mut source.view.mesh.as_mut().unwrap().vertices[511..513] {
        v.color = (0., 0., 1.);
    }
    let hash = r.mesh_hash.clone();
    r.accept_stream(source, r.tick, None).unwrap();
    assert_eq!(r.mesh_hash, hash);
}
