#![cfg(feature = "loop-gpu")]
use anyhow::Result;
use loop_host::runtime::graphics::{
    Budget, Command, Program, Session,
    shader::{Field, Live, Source, Value},
};
use serde_json::json;
use std::collections::BTreeMap;

fn gain(body: &str) -> Source {
    Source::new(
        "gain.wgsl",
        &format!("fn gain(x:f32)->f32 {{\n  return {body};\n}}"),
        &[],
    )
}

#[test]
fn partial_field_is_typed_mapped_and_dependency_scoped() -> Result<()> {
    let mut field = Field::default();
    field.declare("surface", &[Value::Vec3f], Value::F32)?;
    field.declare("gain", &[Value::F32], Value::F32)?;
    field.declare("spare", &[], Value::Bool)?;
    field.bind(
        "surface",
        Source::new(
            "distance.wgsl",
            "fn surface(p:vec3f)->f32 {return gain(length(p));}",
            &["gain"],
        ),
    )?;
    let root = Source::new(
        "view.wgsl",
        "@compute @workgroup_size(1) fn sample_field(){let v=surface(vec3f(2.));}",
        &["surface"],
    );
    assert_eq!(field.missing(&root)?, ["gain"]);
    assert!(field.link(&root).is_err());
    field.bind("gain", gain("x"))?;
    let linked = field.link(&root)?;
    let pos = linked.wgsl().find("length").unwrap();
    assert!(linked.location(pos).starts_with("distance.wgsl:1:"));
    assert!(!linked.wgsl().contains("spare"));
    field.bind("gain", gain("missing_symbol"))?;
    let message = field.link(&root).unwrap_err().to_string();
    assert!(
        message.contains("gain.wgsl:2:") && message.contains("missing_symbol"),
        "{message}"
    );
    // A different type is rejected even if the entry does not use its result.
    let unused = Source::new(
        "other.wgsl",
        "@compute @workgroup_size(1) fn other(){}",
        &["gain"],
    );
    field.bind(
        "gain",
        Source::new("wrong.wgsl", "fn gain(x:i32)->i32{return x;}", &[]),
    )?;
    let error = field.link(&unused).unwrap_err().to_string();
    assert!(
        error.contains("wrong.wgsl:1:") && error.contains("expected"),
        "{error}"
    );
    field.bind("gain", Source::new("cycle.wgsl", "", &["surface"]))?;
    assert!(field.link(&root).unwrap_err().to_string().contains("cycle"));
    assert!(field.declare("gain", &[], Value::Bool).is_err());
    Ok(())
}

// An unrelated consumer: calibrate four measurements and plot a color strip.
// Only the first pipeline depends (transitively) on the gain function.
fn meter(body: &str) -> Result<(Field, BTreeMap<u32, Source>)> {
    let mut field = Field::default();
    field.declare("gain", &[Value::F32], Value::F32)?;
    field.declare("calibrate", &[Value::F32], Value::F32)?;
    field.bind("gain", gain(body))?;
    field.bind(
        "calibrate",
        Source::new(
            "calibration.wgsl",
            "fn calibrate(t:f32)->f32{return gain(t)+1.;}",
            &["gain"],
        ),
    )?;
    let measure = Source::new(
        "measure.wgsl",
        "@group(0) @binding(0) var<storage,read_write> a:array<f32>;
         @compute @workgroup_size(1) fn measure(@builtin(global_invocation_id) p:vec3u){
             a[p.x]=calibrate(a[p.x]);
         }",
        &["calibrate"],
    );
    let display = Source::new(
        "display.wgsl",
        "@group(0) @binding(0) var<storage,read> a:array<f32>;
       @vertex fn vs(@builtin(vertex_index) i:u32)->@builtin(position) vec4f {
           return vec4f(f32(i & 1u)*4.-1.,f32(i >> 1u)*4.-1.,0.,1.);
       }
       @fragment fn fs(@builtin(position) p:vec4f)->@location(0) vec4f {
           return vec4f(a[u32(p.x)]/255.,0.,1.,1.);
       }",
        &[],
    );
    Ok((field, BTreeMap::from([(0, measure), (1, display)])))
}

fn program(field: &Field, roots: &BTreeMap<u32, Source>) -> Result<Program> {
    let program: Program = serde_json::from_value(json!({
        "version":1,"width":4,"height":1,
        "buffers":[{"size":16,"usage":["storage","copy-dst"]}],
        "shaders":[field.link(&roots[&0])?.wgsl(),field.link(&roots[&1])?.wgsl()],
        "pipelines":[
            {"kind":"compute","shader":0,"entry":"measure","bindings":[{"type":"storage","binding":0,"buffer":0}]},
            {"kind":"render","shader":1,"vertex":"vs","fragment":"fs","bindings":[{"type":"read-only-storage","binding":0,"buffer":0}]}
        ]
    }))?;
    Ok(program)
}

fn build(field: &Field, roots: &BTreeMap<u32, Source>) -> Result<Session> {
    Session::new(&program(field, roots)?, Budget::default())
}

fn frame(n: f32) -> [Command; 3] {
    [
        Command::Write {
            buffer: 0,
            offset: 0,
            data: [n, 2., 3., 4.]
                .into_iter()
                .flat_map(f32::to_le_bytes)
                .collect(),
        },
        Command::Dispatch {
            pipeline: 0,
            groups: [4, 1, 1],
        },
        Command::Draw {
            pipeline: 1,
            vertices: 3,
            instances: 1,
        },
    ]
}

fn reference(body: &str) -> Result<Vec<u8>> {
    let (field, roots) = meter(body)?;
    let mut reference = build(&field, &roots)?;
    reference.submit(&frame(1.))?;
    reference.read_rgba8()
}

#[test]
#[ignore = "requires live Vulkan"]
fn generations_match_full_rebuilds_and_evict_per_device() -> Result<()> {
    let (field, roots) = meter("x")?;
    let instance = wgpu::Instance::new(wgpu::InstanceDescriptor {
        backends: wgpu::Backends::VULKAN,
        ..wgpu::InstanceDescriptor::new_without_display_handle()
    });
    let adapter = pollster::block_on(instance.request_adapter(&Default::default()))?;
    let (device, queue) = pollster::block_on(adapter.request_device(&Default::default()))?;
    let (signal, lost) = std::sync::mpsc::channel();
    device.set_device_lost_callback(move |reason, _| {
        let _ = signal.send(reason);
    });
    let session = Session::from_device(
        &program(&field, &roots)?,
        Budget::default(),
        device.clone(),
        queue,
    )?;
    let mut live = Live::attach(session, field, roots, 1)?;
    let a = reference("x")?;
    let b = reference("x*3.")?;
    assert_eq!(
        a,
        [
            2, 0, 255, 255, 3, 0, 255, 255, 4, 0, 255, 255, 5, 0, 255, 255
        ]
    );
    assert_eq!(
        b,
        [
            4, 0, 255, 255, 7, 0, 255, 255, 10, 0, 255, 255, 13, 0, 255, 255
        ]
    );
    live.submit(&frame(7.))?;
    assert_eq!(live.read_rgba8()?[0], 8);
    live.submit(&frame(1.))?;
    assert_eq!(live.read_rgba8()?, a);
    let prior = live.edit();
    let mut broken = live.edit();
    broken.field.bind("gain", gain("bad_name"))?;
    assert!(live.apply(broken).is_err());
    assert!(live.apply(prior).unwrap_err().to_string().contains("stale"));
    // The first replacement builds, but the second cannot bind the resident
    // layout. No prefix may become visible, even on a subsequent frame.
    let mut broken = live.edit();
    broken.field.bind("gain", gain("x*3."))?;
    let display = &mut broken.roots.get_mut(&1).unwrap().wgsl;
    *display = display.replace("@binding(0)", "@binding(10)");
    assert!(live.apply(broken).is_err());
    live.submit(&frame(1.))?;
    assert_eq!(live.read_rgba8()?, a);
    assert_eq!(live.session().stats().pipeline_builds, 2);
    assert_eq!(live.cached(), 0);
    let mut next = live.edit();
    next.field.bind("gain", gain("x*3."))?;
    let change = live.apply(next)?;
    assert_eq!(change.linked, [0]);
    assert_eq!(change.rebuilt, [0]);
    live.submit(&frame(1.))?;
    assert_eq!(live.read_rgba8()?, b);
    let mut back = live.edit();
    back.field.bind("gain", gain("x"))?;
    let change = live.apply(back)?;
    assert_eq!(change.reused, [0]);
    assert!(change.rebuilt.is_empty());
    assert_eq!(live.session().stats().pipeline_builds, 3);
    live.submit(&frame(1.))?;
    assert_eq!(live.read_rgba8()?, a);
    for body in ["x*2.", "x*3."] {
        // C evicts B; reentering B must rebuild.
        let mut edit = live.edit();
        edit.field.bind("gain", gain(body))?;
        assert_eq!(live.apply(edit)?.rebuilt, [0]);
        assert_eq!(live.cached(), 1);
    }
    let stale = live.edit();
    // Explicit wgpu destruction exercises the actual callback and host recovery
    // path deterministically, without claiming a spontaneous driver reset.
    device.destroy();
    device.poll(wgpu::PollType::Poll)?;
    assert_eq!(
        lost.recv_timeout(std::time::Duration::from_secs(1))?,
        wgpu::DeviceLostReason::Destroyed
    );
    drop(live);
    let (field, roots) = meter("x")?;
    let mut fresh = Live::attach(build(&field, &roots)?, field, roots, 1)?;
    assert!(fresh.apply(stale).is_err());
    fresh.submit(&frame(1.))?;
    assert_eq!(fresh.read_rgba8()?, a);
    Ok(())
}
