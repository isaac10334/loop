use super::{
    guest::{bad_abi, guest},
    *,
};
use loop_host::runtime::{
    Grants, Instance,
    graphics::graph::reload::{Pins, Renderer},
};
use std::sync::{Arc, Mutex};

const TAG: &str = "COUNTER1";

fn checkpoint(value: u32) -> Vec<u8> {
    [TAG.as_bytes(), &value.to_le_bytes()].concat()
}

#[test]
fn tagged_application_resumes_and_pins_cover_both_inputs() -> Result<()> {
    let linked = guest(2, TAG, false)?;
    let mut app = Instance::launch(&linked, linked.sha256(), Grants::default())?;
    let mut input = app.input();
    input.checkpoint = Some(checkpoint(17));
    assert_eq!(app.frame(&input)?, checkpoint(19));
    assert_eq!(app.frame(&app.input())?, checkpoint(21));
    let bad = bad_abi()?;
    assert!(Instance::launch(&bad, bad.sha256(), Grants::default()).is_err());

    let mut plan = graph(16, 8, false);
    let pins = Pins::measure(&linked, &plan)?;
    assert_ne!(pins, Pins::measure(&guest(1, TAG, false)?, &plan)?);
    plan.base.shaders[0].push('\n');
    let shader = Pins::measure(&linked, &plan)?;
    assert_ne!(pins, shader);
    plan.inputs.clear();
    assert_ne!(shader, Pins::measure(&linked, &plan)?);
    Ok(())
}

fn apply(renderer: &mut Renderer) -> Result<Duration> {
    let start = Instant::now();
    let input = renderer.input();
    loop {
        let trial = Instant::now();
        if renderer.try_apply(&input)? {
            return Ok(trial.elapsed());
        }
        assert!(start.elapsed() < Duration::from_secs(20), "worker stalled");
        std::thread::sleep(Duration::from_millis(1));
    }
}

fn handles(instance: &wgpu::Instance) -> [usize; 14] {
    let hub = instance.generate_report().unwrap().hub;
    [
        hub.devices,
        hub.pipeline_layouts,
        hub.queues,
        hub.buffers,
        hub.textures,
        hub.texture_views,
        hub.bind_groups,
        hub.samplers,
        hub.shader_modules,
        hub.bind_group_layouts,
        hub.command_buffers,
        hub.command_encoders,
        hub.render_pipelines,
        hub.compute_pipelines,
    ]
    .map(|r| r.num_kept_from_user)
}

fn check(renderer: &mut Renderer, value: u32, revised: bool, sparse: bool) -> Result<()> {
    assert_eq!(renderer.checkpoint(), checkpoint(value));
    let mut expected = reference([16, 8], [value, 99, 0, 0], &mut [[0.; 3]; 4], false);
    let (pixels, _) = expected.as_chunks_mut::<4>();
    if revised {
        pixels[..16].fill([255, 0, 255, 255]);
    }
    if sparse {
        // Only one fill invocation. The second page is drawn from a zero texel.
        for pixel in pixels[17..].iter_mut().step_by(4) {
            *pixel = [0, 128, 64, 255];
        }
    }
    let pixels = renderer.read_rgba8()?;
    assert_eq!(pixels.len(), expected.len());
    assert!(pixels.iter().zip(expected).all(|(a, b)| a.abs_diff(b) <= 1));
    Ok(())
}

#[test]
#[ignore = "requires a live Vulkan device"]
fn atomic_graph_reload() -> Result<()> {
    let instance = wgpu::Instance::new(wgpu::InstanceDescriptor {
        backends: wgpu::Backends::VULKAN,
        ..wgpu::InstanceDescriptor::new_without_display_handle()
    });
    let adapter = pollster::block_on(instance.request_adapter(&Default::default()))?;
    eprintln!("{:?}", adapter.get_info());
    let pair = pollster::block_on(adapter.request_device(&Default::default()))?;
    let plan = graph(16, 8, false);
    let resident = plan.validate(Budget::default())?;
    let budget = Budget {
        max_resident_bytes: 2 * resident,
        ..Budget::default()
    };
    let linked = guest(1, TAG, false)?;
    let original = Pins::measure(&linked, &plan)?;
    let approvals = Arc::new(Mutex::new(vec![original.clone()]));
    let grants = approvals.clone();
    // Permit the last pre-submit check, then withdraw the trial pair
    // before the post-fence publication check.
    let late = guest(201, TAG, false)?;
    let late_pins = Pins::measure(&late, &plan)?;
    let armed = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let decoded = armed.clone();
    let cancellation = Arc::new(Mutex::new(None::<loop_host::runtime::Cancellation>));
    let cancel = cancellation.clone();
    let mut renderer = Renderer::from_device(
        pair,
        linked,
        plan.clone(),
        budget,
        *b"COUNTER1",
        move |pins| {
            let mut approved = grants.lock().unwrap();
            let allowed = approved.contains(pins);
            if *pins == late_pins && armed.swap(false, std::sync::atomic::Ordering::SeqCst) {
                approved.retain(|pair| pair != pins);
            }
            allowed
        },
        move |bytes| {
            if let Some(gate) = cancel.lock().unwrap().take() {
                gate.revoke();
            }
            let value = u32::from_le_bytes(bytes[8..].try_into()?);
            if value == 232 {
                decoded.store(true, std::sync::atomic::Ordering::SeqCst);
            }
            // A valid response can still yield an out-of-bounds first write.
            Ok(vec![
                write(if value == 231 { 4 } else { 0 }, value),
                write(1, 99),
            ])
        },
    )?;
    let save = checkpoint(30);
    let mut input = renderer.input();
    input.checkpoint = Some(save.clone());
    renderer.frame(&input)?;
    check(&mut renderer, 31, false, false)?;
    let steady = handles(&instance);
    let old = renderer.cancellation();
    let mut broken = plan.clone();
    broken.base.shaders[1].push_str(" invalid WGSL");
    let mut oversized = plan.clone();
    oversized.base.buffers[0].size += 4;
    let mut invalid = plan.clone();
    invalid.passes[0].ports.pop();

    for (candidate, graph, allow) in [
        (guest(2, TAG, false)?, plan.clone(), false),
        (guest(2, TAG, false)?, broken, true),
        (guest(2, TAG, false)?, oversized, true),
        (guest(2, TAG, false)?, invalid, true),
        (bad_abi()?, plan.clone(), true),
        (guest(2, "COUNTER2", false)?, plan.clone(), true),
        (guest(2, TAG, true)?, plan.clone(), true),
        (guest(200, TAG, false)?, plan.clone(), true),
    ] {
        if allow {
            approvals
                .lock()
                .unwrap()
                .push(Pins::measure(&candidate, &graph)?);
        }
        renderer.stage(candidate, graph)?;
        let error = apply(&mut renderer).unwrap_err();
        eprintln!("rejected: {error:#}");
        assert!(!old.retired());
        assert_eq!(renderer.pins(), &original);
        check(&mut renderer, 31, false, false)?;
        assert_eq!(handles(&instance), steady);
    }

    approvals.lock().unwrap().push(Pins::measure(&late, &plan)?);
    renderer.stage(late, plan.clone())?;
    assert_eq!(
        apply(&mut renderer).unwrap_err().to_string(),
        "replacement revoked"
    );
    assert!(!old.retired());
    check(&mut renderer, 31, false, false)?;
    assert_eq!(handles(&instance), steady);
    let mut value = 31;
    let mut delta = 1;
    let mut previous_shader = false;
    for round in 0..12 {
        let mut updated = plan.clone();
        let change = round % 4 >= 2;
        if change {
            updated.base.shaders[5] =
                updated.base.shaders[5].replace("vec4f(1., 1., 0., 1.)", "vec4f(1., 0., 1., 1.)");
        }
        if let Work::Compute { groups, .. } = &mut updated.passes[1].work {
            *groups = Count::Direct([if round % 2 == 0 { 1 } else { 4 }, 1, 1]);
        }
        let next = if round % 2 == 0 { 2 } else { 1 };
        let candidate = guest(next, TAG, false)?;
        let pins = Pins::measure(&candidate, &updated)?;
        approvals.lock().unwrap().push(pins.clone());
        let prior = renderer.cancellation();
        renderer.stage(candidate, updated)?;
        assert!(renderer.stage(guest(3, TAG, false)?, plan.clone()).is_err());
        let start = Instant::now();
        if round > 0 {
            renderer.frame(&renderer.input())?;
            value += delta;
        }
        let normal = (round > 0).then(|| start.elapsed());
        let consumed = renderer.input();
        let trial = apply(&mut renderer)?;
        assert!(renderer.frame(&consumed).is_err());
        delta = u32::from(next);
        value += delta;
        assert!(prior.retired());
        assert_eq!(renderer.pins(), &pins);
        let stats = renderer.stats();
        assert_eq!(stats.pipeline_builds, u64::from(previous_shader != change));
        assert_eq!(stats.resident_bytes, resident);
        assert_eq!(stats.submissions, 1);
        previous_shader = change;
        check(&mut renderer, value, change, round % 2 == 0)?;
        assert_eq!(handles(&instance), steady);
        eprintln!(
            "round={round} frame={normal:?} fenced trial={trial:?} builds={} handles={steady:?}",
            stats.pipeline_builds
        );
    }
    assert_eq!(input.checkpoint.as_ref(), Some(&save));
    let before = renderer.stats().submissions;
    *cancellation.lock().unwrap() = Some(renderer.cancellation());
    assert!(renderer.frame(&renderer.input()).is_err());
    assert_eq!(renderer.stats().submissions, before);
    approvals.lock().unwrap().clear();
    assert!(renderer.frame(&renderer.input()).is_err());
    assert!(renderer.output().is_err());
    drop(renderer);
    assert_eq!(handles(&instance), [0; 14]);
    Ok(())
}
