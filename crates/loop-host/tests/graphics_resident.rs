#![cfg(feature = "loop-gpu")]
use anyhow::Result;
use loop_host::runtime::graphics::{Budget, Command, Program, Session};
use serde_json::json;

#[test]
#[ignore = "requires a live Vulkan device"]
fn documented_program_draws_every_pixel() -> Result<()> {
    let snippet = include_str!("../src/runtime/graphics/README.md")
        .split("```json")
        .nth(1)
        .unwrap()
        .split("```")
        .next()
        .unwrap();
    let mut session = Session::new(&serde_json::from_str(snippet)?, Budget::default())?;
    session.submit(&[Command::Draw {
        pipeline: 0,
        vertices: 3,
        instances: 1,
    }])?;
    assert_eq!(session.read_rgba8()?, [255, 0, 0, 255].repeat(32 * 24));
    Ok(())
}

fn program() -> Program {
    serde_json::from_value(json!({
        "version":1,"width":7,"height":3,
        "buffers":[{"size":28,"usage":["storage","copy-dst","copy-src"]}],
        "shaders":[
            "@group(0) @binding(2) var<storage,read_write> a: array<u32>;
             @compute @workgroup_size(1) fn advance(@builtin(global_invocation_id) p:vec3u) {
                 a[p.x] += p.x + 3u;
             }",
            "@group(0) @binding(0) var<storage,read> a: array<u32>;
             @vertex fn vs(@builtin(vertex_index) i:u32) -> @builtin(position) vec4f {
                 return vec4f(f32(i & 1u)*4.-1., f32(i >> 1u)*4.-1., 0., 1.);
             }
             @fragment fn fs(@builtin(position) p:vec4f) -> @location(0) vec4f {
                 return vec4f(f32(a[u32(p.x)]), floor(p.y), 83., 255.) / 255.;
             }"
        ],
        "pipelines":[
            {"kind":"compute","shader":0,"entry":"advance","bindings":[{"binding":2,"buffer":0,"type":"storage"}]},
            {"kind":"render","shader":1,"vertex":"vs","fragment":"fs","bindings":[{"binding":0,"buffer":0,"type":"read-only-storage"}]}
        ]
    })).unwrap()
}

const ADVANCE: Command = Command::Dispatch {
    pipeline: 0,
    groups: [7, 1, 1],
};
const DRAW: Command = Command::Draw {
    pipeline: 1,
    vertices: 3,
    instances: 1,
};

#[test]
#[ignore = "requires a live Vulkan device"]
fn compute_feeds_draw_across_frames() -> Result<()> {
    let mut session = Session::new(&program(), Budget::default())?;
    eprintln!("{}", session.adapter());
    for step in 1..=3 {
        session.submit(&[ADVANCE, DRAW])?;
        let expected: Vec<u8> = (0..3)
            .flat_map(|y| (0..7).flat_map(move |x| [(x + 3) * step, y, 83, 255]))
            .collect();
        assert_eq!(session.read_rgba8()?, expected);
    }
    assert_eq!(session.stats().pipeline_builds, 2);
    assert_eq!(session.stats().readback_bytes, 3 * 3 * 256);
    Ok(())
}

#[test]
#[ignore = "requires a live Vulkan device"]
fn staged_shaders_keep_resident_edits_and_rollback_without_rebuild() -> Result<()> {
    let p = program();
    let mut session = Session::new(&p, Budget::default())?;
    session.submit(&[ADVANCE, DRAW])?;
    let mut edited = p.shaders.clone();
    edited[0] = edited[0].replace("+ 3u;", "+ 5u;");
    edited[1] = edited[1].replace("83.", "99.");
    let stale = session.begin_shader_build().stage(edited.clone())?;
    let build = session.begin_shader_build();
    let worker = std::thread::spawn(move || build.stage(edited));
    session.submit(&[ADVANCE, DRAW])?;
    assert_eq!(&session.read_rgba8()?[..4], &[6, 0, 83, 255]);
    assert!(session.swap_shaders(stale).is_err());
    let previous = session.swap_shaders(worker.join().unwrap()?)?;
    session.submit(&[ADVANCE, DRAW])?;
    assert_eq!(&session.read_rgba8()?[..4], &[11, 0, 99, 255]);
    let mut invalid = p.shaders.clone();
    invalid[1] = "invalid shader".into();
    assert!(session.begin_shader_build().stage(invalid).is_err());
    session.submit(&[ADVANCE, DRAW])?;
    assert_eq!(&session.read_rgba8()?[..4], &[16, 0, 99, 255]);
    let pending = session.begin_shader_build().stage(p.shaders)?;
    session.swap_shaders(previous)?;
    assert!(session.swap_shaders(pending).is_err());
    session.submit(&[ADVANCE, DRAW])?;
    assert_eq!(&session.read_rgba8()?[..4], &[19, 0, 83, 255]);
    assert_eq!(session.stats().pipeline_builds, 4);
    Ok(())
}

#[test]
fn strict_package_and_bounded_residency() {
    let mut data = serde_json::to_value(program()).unwrap();
    let parse = |value| serde_json::from_value::<Program>(value);
    let p = parse(data.clone()).unwrap();
    assert_eq!(p.validate(Budget::default()).unwrap(), 112);
    assert!(
        p.validate(Budget {
            max_resident_bytes: 111,
            ..Budget::default()
        })
        .is_err()
    );
    data["pipelines"][0]["bindings"][0]["unreviewed"] = json!(true);
    assert!(parse(data).is_err());
    for (path, value) in [
        ("/version", json!(2)),
        ("/width", json!(0)),
        ("/height", json!(4097)),
        ("/buffers/0/size", json!(u64::MAX)),
        ("/buffers/0/usage", json!(["copy-dst"])),
        ("/buffers/0/usage", json!(["storage", "storage"])),
        ("/pipelines/0/shader", json!(2)),
        ("/pipelines/1/bindings/0/type", json!("storage")),
        ("/pipelines/1/bindings/0/buffer", json!(u32::MAX)),
        (
            "/pipelines/0/bindings",
            json!([{"binding":0,"type":"storage","buffer":0},{"binding":1,"type":"read-only-storage","buffer":0}]),
        ),
    ] {
        let mut data = serde_json::to_value(&p).unwrap();
        *data.pointer_mut(path).unwrap() = value;
        assert!(
            parse(data).unwrap().validate(Budget::default()).is_err(),
            "{path}"
        );
    }
}

fn write(buffer: u32, words: &[u32]) -> Command {
    Command::Write {
        buffer,
        offset: 0,
        data: words.iter().flat_map(|w| w.to_le_bytes()).collect(),
    }
}

#[test]
#[ignore = "requires a live Vulkan device"]
fn rejected_batches_have_no_prefix_effects() -> Result<()> {
    let mut s = Session::new(
        &program(),
        Budget {
            max_write_bytes: 4,
            max_workgroups: 7,
            max_vertices: 3,
            ..Budget::default()
        },
    )?;
    for bad in [
        write(0, &[99]),
        write(1, &[99]),
        Command::Write {
            buffer: 0,
            offset: u64::MAX - 3,
            data: vec![1; 4],
        },
        Command::Write {
            buffer: 0,
            offset: 2,
            data: vec![2; 4],
        },
        Command::Copy {
            src: 0,
            dst: 0,
            src_offset: 0,
            dst_offset: 4,
            size: 4,
        },
        Command::Dispatch {
            pipeline: 1,
            groups: [1, 1, 1],
        },
        Command::Dispatch {
            pipeline: 0,
            groups: [8, 1, 1],
        },
        Command::Dispatch {
            pipeline: 0,
            groups: [65536, 1, 1],
        },
        Command::Draw {
            pipeline: 1,
            vertices: 2,
            instances: 2,
        },
        Command::DrawIndirect {
            pipeline: 1,
            buffer: 0,
            offset: 0,
        },
        Command::DispatchIndirect {
            pipeline: 0,
            buffer: 0,
            offset: 0,
        },
    ] {
        assert!(s.submit(&[write(0, &[88]), bad]).is_err());
    }
    assert!(s.submit(&[ADVANCE, ADVANCE]).is_err());
    assert_eq!(s.stats().submissions, 0);
    s.submit(&[DRAW])?;
    let expected: Vec<u8> = (0..3)
        .flat_map(|y| (0..7).flat_map(move |_| [0, y, 83, 255]))
        .collect();
    assert_eq!(s.read_rgba8()?, expected);
    Ok(())
}

#[test]
#[ignore = "requires a live Vulkan device"]
fn reload_is_atomic_and_reuses_residency() -> Result<()> {
    let p = program();
    let mut a = Session::new(&p, Budget::default())?;
    a.submit(&[write(0, &[19]), DRAW])?;
    let original = a.read_rgba8()?;
    assert_eq!(&original[..4], &[19, 0, 83, 255]);
    assert!(a.replace_shader(1, "not WGSL").is_err());
    assert!(
        a.replace_shader(1, &p.shaders[1].replace("fn fs", "fn other"))
            .is_err()
    );
    a.submit(&[DRAW])?;
    assert_eq!(a.read_rgba8()?, original);
    let changed = p.shaders[1].replace("83.", "7.");
    a.replace_shader(1, &changed)?;
    a.replace_shader(1, &changed)?;
    a.submit(&[DRAW])?;
    let mut expected = original.clone();
    for rgba in expected.as_chunks_mut::<4>().0 {
        rgba[2] = 7;
    }
    assert_eq!(a.read_rgba8()?, expected);
    assert_eq!(a.stats().pipeline_builds, 3);
    a.replace_shader(1, &p.shaders[1])?;
    a.submit(&[DRAW])?;
    assert_eq!(a.read_rgba8()?, original);
    Ok(())
}

#[test]
#[ignore = "requires a live Vulkan device"]
fn indirect_compute_writes_volume_and_draw_arguments() -> Result<()> {
    let p: Program = serde_json::from_value(json!({
        "version":1,"width":2,"height":2,
        "buffers":[
            {"size":12,"usage":["copy-dst","copy-src"]},
            {"size":16,"usage":["storage","indirect","copy-src"]},
            {"size":12,"usage":["copy-dst","indirect"]}
        ],
        "textures":[{"size":[2,2,2],"usage":["storage","sampled"]}],"samplers":["nearest"],
        "shaders":[
            "@group(0) @binding(0) var volume:texture_storage_3d<rgba8unorm,write>;
             @group(0) @binding(1) var<storage,read_write> args:vec4u;
             @compute @workgroup_size(1) fn bake(@builtin(global_invocation_id) p:vec3u){
                 if all(p == vec3u(0)){args=vec4u(3,1,0,0);}
                 textureStore(volume,vec3i(p),vec4f(vec3f(p),1.));
             }",
            "@group(0) @binding(0) var volume:texture_3d<f32>;
             @group(0) @binding(1) var s:sampler;
             fn position(i:u32,z:f32)->vec4f {return vec4f(f32(i & 1u)*4.-1.,f32(i >> 1u)*4.-1.,z,1.);}
             @vertex fn near(@builtin(vertex_index) i:u32)->@builtin(position) vec4f{return position(i,0.25);}
             @vertex fn far(@builtin(vertex_index) i:u32)->@builtin(position) vec4f{return position(i,0.5);}
             @fragment fn slice(@builtin(position) p:vec4f)->@location(0) vec4f{
                 return textureSample(volume,s,vec3f(p.xy*0.5,0.75));
             }
             @fragment fn solid()->@location(0) vec4f{return vec4f(1.,0.,0.,1.);}"
        ],
        "pipelines":[
            {"kind":"compute","shader":0,"entry":"bake","bindings":[{"binding":0,"type":"storage-texture","texture":0},{"binding":1,"type":"storage","buffer":1}]},
            {"kind":"render","shader":1,"vertex":"near","fragment":"slice","depth":true,"bindings":[{"binding":0,"type":"texture","texture":0},{"binding":1,"type":"sampler","sampler":0}]},
            {"kind":"render","shader":1,"vertex":"far","fragment":"solid","depth":true,"bindings":[]}
        ]
    }))?;
    let mut session = Session::new(
        &p,
        Budget {
            max_in_flight: 1,
            ..Budget::default()
        },
    )?;
    session.submit(&[
        write(0, &[2, 2, 2]),
        Command::Copy {
            src: 0,
            dst: 2,
            src_offset: 0,
            dst_offset: 0,
            size: 12,
        },
        write(0, &[0, 0, 0]),
        Command::DispatchIndirect {
            pipeline: 0,
            buffer: 2,
            offset: 0,
        },
        Command::DrawIndirect {
            pipeline: 1,
            buffer: 1,
            offset: 0,
        },
        Command::Draw {
            pipeline: 2,
            vertices: 3,
            instances: 1,
        },
    ])?;
    session.request_summary(1, 0, 16)?;
    assert!(session.request_summary(1, 0, 16).is_err());
    assert_eq!(
        session.read_rgba8()?,
        [
            0, 0, 255, 255, 255, 0, 255, 255, 0, 255, 255, 255, 255, 255, 255, 255
        ]
    );
    assert_eq!(
        session.poll_summary()?,
        Some(vec![3, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
    );
    assert_eq!(session.stats().write_bytes, 24);
    assert_eq!(session.stats().copy_bytes, 12);
    Ok(())
}

#[test]
fn dry_validation_rejects_stale_entry() {
    let mut p = program();
    p.shaders[0].insert_str(0, "override scale: f32; ");
    assert!(format!("{:#}", p.validate(Budget::default()).unwrap_err()).contains("E_GPU_WGSL"));
    let mut p = program();
    p.shaders[0] = p.shaders[0].replace("advance", "renamed");
    let error = p.validate(Budget::default()).unwrap_err();
    assert!(format!("{error:#}").contains("E_GPU_ENTRY"));
}

#[test]
fn dry_validation_checks_used_bindings_and_workgroup_limits() -> Result<()> {
    let p = program();
    assert_eq!(p.workgroup_sizes()?, [Some([1, 1, 1]), None]);
    for (from, to, denial) in [
        ("@binding(2)", "@binding(1)", "E_GPU_ABI"),
        ("@group(0)", "@group(1)", "E_GPU_ABI"),
        ("array<u32>", "array<u32, 8>", "requested=32 available=28"),
        (
            "@workgroup_size(1)",
            "@workgroup_size(32, 16)",
            "requested=512 available=256",
        ),
        (
            "@workgroup_size(1)",
            "@workgroup_size(1, 1, 65)",
            "requested=65 available=64",
        ),
        (
            "@group(0)",
            "enable f16; const h = 1.0h; @group(0)",
            "E_GPU_WGSL",
        ),
    ] {
        let mut candidate = p.clone();
        candidate.shaders[0] = p.shaders[0].replace(from, to);
        let error = candidate.validate(Budget::default()).unwrap_err();
        assert!(
            format!("{error:#}").contains(denial),
            "{from} -> {to}: {error:#}"
        );
    }
    Ok(())
}

#[test]
fn dry_validation_links_render_interfaces() -> Result<()> {
    let mut p = program();
    let shader = "
        struct Output { @builtin(position) position: vec4f, @location(0) color: vec4f }
        @vertex fn vs() -> Output { return Output(vec4f(0.), vec4f(1.)); }
        @fragment fn fs(@location(0) color: vec4f) -> @location(0) vec4f { return color; }";
    p.shaders[1] = shader.to_owned();
    p.validate(Budget::default())?;
    for (from, to) in [
        ("vs()", "vs(@location(0) attr: vec4f)"),
        ("fs(@location(0)", "fs(@location(1)"),
        (
            "fs(@location(0) color: vec4f)",
            "fs(@location(0) color: vec3f)",
        ),
        ("-> @location(0)", "-> @location(1)"),
        ("vec4f { return color;", "vec4u { return vec4u(color);"),
    ] {
        p.shaders[1] = shader.replace(from, to);
        if to.ends_with("vec3f)") {
            p.shaders[1] = p.shaders[1].replace("return color;", "return vec4f(color, 1.);");
        }
        let error = p.validate(Budget::default()).unwrap_err();
        assert!(
            format!("{error:#}").contains("E_GPU_ABI"),
            "{to}: {error:#}"
        );
    }
    Ok(())
}
