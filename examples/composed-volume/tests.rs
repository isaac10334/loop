use super::*;

fn event(keys: &[&str]) -> Input {
    Input {
        sequence: 0,
        elapsed_us: 0,
        width: 768,
        height: 432,
        keys: keys.iter().map(|s| s.to_string()).collect(),
        pointer: None,
        checkpoint: None,
    }
}

fn work(batch: &[Command]) -> Vec<(u32, [u32; 3])> {
    batch
        .iter()
        .filter_map(|cmd| {
            if let Command::Dispatch(d) = cmd {
                Some((d.pipeline, [d.x, d.y, d.z]))
            } else {
                None
            }
        })
        .collect()
}

#[test]
fn refined_camera_only_frames_never_rebuild() {
    let mut s = Session::default();
    let boot = s.plan(&event(&[])).unwrap();
    assert_eq!(
        work(&boot),
        [(0, [24, 16, 16]), (1, [32, 24, 12]), (2, [6, 4, 1])]
    );
    assert_eq!(
        work(&s.plan(&event(&[])).unwrap()),
        [(1, [32, 24, 12]), (2, [6, 4, 1])]
    );
    let camera = s.plan(&event(&["ArrowLeft"])).unwrap();
    assert_eq!(work(&camera), [(2, [6, 4, 1])]);
    assert!(
        matches!(camera.as_slice(),[Command::Write(view),Command::Write(reset),Command::Dispatch(_),Command::Draw(_),Command::DrawIndirect(args),Command::Draw(_)] if view.data.len()==112 && reset.data.len()==16 && args.buffer==3)
    );
    assert_eq!(s.scene.yaw, 8);
}

#[test]
fn rebasing_crosses_cells_without_losing_eye_offset() {
    let mut scene = Scene::default();
    let initial = scene.camera()[1];
    for yaw in 0..360 {
        scene.yaw = yaw;
        let [eye, center, _, _, dir] = scene.camera();
        for i in 0..3 {
            assert!((0.0..4.0).contains(&eye[i]));
            assert!((eye[i] + 10.8 * dir[i] - center[i]).abs() < 0.00001);
        }
    }
    assert_ne!(initial, scene.camera()[1]);
}

#[test]
fn bounded_dirty_work_covers_distance_and_filter_halo() {
    let cut = [[0, 0, 0, -RADIUS]];
    assert_eq!(
        dirty(&cut, [128, 96, 96], 1),
        Some(Region {
            lo: [41, 25, 25],
            hi: [88, 72, 72]
        })
    );
    assert_eq!(
        dirty(&cut, [96, 64, 64], 2),
        Some(Region {
            lo: [36, 20, 20],
            hi: [61, 45, 45]
        })
    );
    let mut s = Session::default();
    for _ in 0..2 {
        s.plan(&event(&[])).unwrap();
    }
    let edit = s.plan(&event(&["KeyB"])).unwrap();
    assert_eq!(s.scene.strokes.len(), 8);
    let dispatches = work(&edit);
    assert_eq!(dispatches.len(), 3);
    for (i, (pipeline, [x, y, z])) in dispatches[..2].iter().enumerate() {
        assert_eq!(*pipeline, i as u32);
        assert!(x * y * z < [24 * 16 * 16, 32 * 24 * 24][i] / 3);
    }
    assert_eq!(work(&s.plan(&event(&["KeyB"])).unwrap()), [(2, [6, 4, 1])]);
    assert_eq!(s.scene.strokes.len(), 8);
    s.plan(&event(&[])).unwrap();
    s.plan(&event(&["KeyB"])).unwrap();
    assert_eq!(s.scene.strokes.len(), 16);
}

#[test]
fn clipped_halo_covers_every_legal_brush_axis() {
    // Enumerate actual texel centers, independently of the scheduler's floor
    // divisions. Use double the brush units to represent fine half-steps.
    for (size, step) in [([96, 64, 64], 2), ([128, 96, 96], 1)] {
        for axis in 0..3 {
            for center in -LIMIT[axis]..=LIMIT[axis] {
                let mut stroke = [0, 0, 0, RADIUS];
                stroke[axis] = center;
                let r = dirty(&[stroke], size, step).unwrap();
                let n = size[axis];
                assert!(r.hi[axis] <= n);
                for i in 0..n {
                    let p = (2 * i as i32 + 1 - n as i32) * step;
                    let distance = (p - 2 * i32::from(center)).abs();
                    let band = 2 * (i32::from(RADIUS) + 8);
                    if distance <= band {
                        assert!(r.lo[axis] <= i.saturating_sub(1));
                        assert!(r.hi[axis] >= (i + 2).min(n));
                    }
                    if (r.lo[axis]..r.hi[axis]).contains(&i) {
                        assert!(distance <= band + 3 * step);
                    }
                }
            }
        }
    }
}

#[test]
fn restart_validates_and_replays_log_once() {
    let mut s = Session::default();
    s.plan(&event(&["Space", "ArrowRight"])).unwrap();
    let bytes = s.scene.pack();
    assert_eq!(bytes.len(), 24);
    let mut next = Session::default();
    let mut e = event(&[]);
    e.checkpoint = Some(bytes.clone());
    let commands = next.plan(&e).unwrap();
    assert!(
        matches!(&commands[0], Command::Write(w) if w.buffer==1 && w.offset==0 && w.data.len()==16)
    );
    assert_eq!(next.scene, s.scene);
    assert_eq!(next.scene.pack(), bytes);
    assert!(next.plan(&e).is_err());
    for end in 0..bytes.len() {
        assert!(Scene::unpack(&bytes[..end]).is_err());
    }
    for i in [0, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23] {
        let mut bad = bytes.clone();
        bad[i] = 100;
        assert!(Scene::unpack(&bad).is_err());
    }
}

#[test]
fn capacity_and_reset_are_atomic() {
    let mut s = Session::default();
    for _ in 0..=CAPACITY / 8 {
        s.plan(&event(&["KeyB"])).unwrap();
        s.plan(&event(&[])).unwrap();
    }
    assert_eq!(s.scene.strokes.len(), CAPACITY);
    assert_eq!(Scene::unpack(&s.scene.pack()).unwrap(), s.scene);
    s.plan(&event(&["KeyR"])).unwrap();
    assert_eq!(s.scene, Scene::default());
}
