use anyhow::{Context, Result, ensure};
use loop_host::{
    profile::Linked,
    runtime::{Grants, Instance, schedule::Schedule},
};
use pollster::block_on;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{fs, path::Path, sync::mpsc, time::Duration};

const SPLIT: u64 = 810;
const END: u64 = 1440;
const BYTES: u64 = 144_609_296;
const TIMEOUT: Duration = Duration::from_secs(15);

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn grants() -> Grants {
    Grants {
        gpu: Some("app".into()),
        ..Default::default()
    }
}

fn review(bytes: &[u8], pin: &str) -> Result<Value> {
    ensure!(digest(bytes) == pin, "wrong trial pin");
    let trial: Value = serde_json::from_slice(bytes)?;
    ensure!(
        trial["schema"] == 1
            && trial["routes"]["flight"]
                == json!(["tidefall_resident.wasm", END + 1, 120, "KeyE", 1]),
        "unexpected flight route"
    );
    Ok(trial)
}

// Reuse the runner's reviewed profile and completed end frame. No executable
// from the stage is launched. Only the approved GPU guest gets instantiated.
fn inputs(stage: &Path, pin: &str, comparison: &Path) -> Result<(Linked, String, Value, Schedule)> {
    let bytes = fs::read(stage.join("trial.json"))?;
    let trial = review(&bytes, pin)?;
    let receipt: Value = serde_json::from_slice(&fs::read(comparison.join("receipt.json"))?)?;
    ensure!(
        receipt["trial"] == pin && receipt["mode"] == "compare",
        "missing matching full comparison"
    );
    let path = "flight/flight.loop.toml";
    let approved = trial["files"][path]
        .as_str()
        .context("missing flight approval")?;
    let linked = Linked::load(stage.join("inputs").join(path))?;
    Instance::check_grants(&linked, approved, &grants())?;
    let expected = &trial["plans"]["candidate"]["flight"];
    ensure!(
        expected["component"] == linked.component_sha256(),
        "changed linked guest"
    );
    let report: Value =
        serde_json::from_slice(&fs::read(comparison.join("flight-candidate.json"))?)?;
    ensure!(
        report["sha256"] == approved
            && report["frames"] == END + 1
            && report["componentSha256"] == linked.component_sha256()
            && report["hostPlanId"] == expected["hosts"]["headless"]
            && report["gpu"]["stats"]["residentBytes"] == BYTES,
        "wrong candidate run"
    );
    let endpoint = &receipt["runs"]["flight-candidate"];
    let saved = fs::read(comparison.join("flight-candidate.bin"))?;
    checkpoint(END, &saved)?;
    let rgba = fs::read(comparison.join("flight-candidate.rgba"))?;
    ensure!(
        endpoint["state"] == digest(&saved)
            && endpoint["rgba"] == digest(&rgba)
            && rgba.len() == 1920 * 1080 * 4
            && report["response"] == json!(saved),
        "damaged candidate endpoint"
    );
    let trace = report["inputTrace"]["sha256"]
        .as_str()
        .context("missing candidate input trace")?;
    let schedule = Schedule::new(END + 1, [(120, "KeyE".into())], Some(trace))?;
    Ok((linked, approved.to_owned(), receipt, schedule))
}

fn open(
    adapter: &wgpu::Adapter,
    linked: &Linked,
    approved: &str,
    max_side: u32,
) -> Result<(Instance, wgpu::Device)> {
    let (device, queue) = block_on(adapter.request_device(&wgpu::DeviceDescriptor {
        required_limits: wgpu::Limits {
            max_texture_dimension_2d: max_side,
            ..Default::default()
        },
        ..Default::default()
    }))?;
    ensure!(
        device.limits().max_texture_dimension_2d == max_side,
        "device limit not applied"
    );
    let app = Instance::launch_on(linked, approved, grants(), device.clone(), queue)?;
    let stats = app.graphics().context("missing GPU session")?.stats();
    ensure!(
        stats.resident_bytes == BYTES && stats.submissions == 0,
        "unexpected initial residency"
    );
    Ok((app, device))
}

fn drained(api: &wgpu::Instance) -> Result<()> {
    let h = api
        .generate_report()
        .context("missing Vulkan resource report")?
        .hub;
    for registry in [
        h.devices,
        h.queues,
        h.buffers,
        h.textures,
        h.texture_views,
        h.bind_groups,
        h.samplers,
        h.shader_modules,
        h.bind_group_layouts,
        h.pipeline_layouts,
        h.command_buffers,
        h.command_encoders,
        h.render_pipelines,
        h.compute_pipelines,
    ] {
        ensure!(registry.is_empty(), "resource survived retirement: {h:?}");
    }
    Ok(())
}

fn step(
    app: &mut Instance,
    schedule: &Schedule,
    tick: u64,
    saved: Option<Vec<u8>>,
) -> Result<Vec<u8>> {
    let mut input = app.input();
    // A fresh guest has sequence zero. Keep the original flight clock and
    // key schedule while delivering the new instance's own sequence.
    let sequence = input.sequence;
    input.sequence = tick;
    schedule.apply(&mut input)?;
    input.sequence = sequence;
    input.checkpoint = saved;
    app.frame(&input)
}

fn checkpoint(tick: u64, state: &[u8]) -> Result<()> {
    ensure!(
        state.len() == 9
            && &state[..4] == b"TDF1"
            && state[4..8] == (tick as u32).to_le_bytes()
            && state[8] == 1,
        "missing edit at step {tick}"
    );
    Ok(())
}

pub fn run(stage: &Path, pin: &str, comparison: &Path) -> Result<()> {
    let (linked, approved, receipt, schedule) = inputs(stage, pin, comparison)?;

    let api = wgpu::Instance::new(wgpu::InstanceDescriptor {
        backends: wgpu::Backends::VULKAN,
        ..wgpu::InstanceDescriptor::new_without_display_handle()
    });
    let adapter = block_on(api.request_adapter(&wgpu::RequestAdapterOptions::default()))?;
    let (mut app, device) = open(&adapter, &linked, &approved, 4096)?;
    let name = app
        .graphics()
        .context("missing GPU session")?
        .adapter()
        .to_owned();
    ensure!(
        receipt["adapter"] == name,
        "different adapter from staged comparison"
    );
    for tick in 0..SPLIT {
        step(&mut app, &schedule, tick, None)?;
    }
    let saved = step(&mut app, &schedule, SPLIT, None)?;
    checkpoint(SPLIT, &saved)?;
    let split = app.capture()?;

    // 1080p still fits. Only the terrain tiles exceed this real logical
    // device's 2D limit. Keep the incumbent until a replacement is admitted.
    let err = open(&adapter, &linked, &approved, 2048)
        .err()
        .context("restricted launch succeeded")?;
    let refusal = err.root_cause().to_string();
    ensure!(
        refusal == "E_GPU_LIMIT: texture dimension requested=4096 available=2048",
        "unexpected refusal: {err:#}"
    );
    ensure!(
        app.capture()? == split,
        "failed replacement changed the incumbent"
    );
    let next = step(&mut app, &schedule, SPLIT + 1, None)?;
    checkpoint(SPLIT + 1, &next)?;
    let advanced = app.capture()?;
    ensure!(advanced != split, "incumbent stopped advancing");

    // Destroy only this probe's private logical device. The callback fences
    // the old guest before any subsequent submission or capture.
    let stale = app.cancellation();
    let gate = stale.clone();
    let (tx, rx) = mpsc::channel();
    device.set_device_lost_callback(move |reason, _| {
        gate.revoke();
        let _ = tx.send(reason);
    });
    device.destroy();
    device.poll(wgpu::PollType::Wait {
        submission_index: None,
        timeout: Some(TIMEOUT),
    })?;
    ensure!(
        rx.recv_timeout(TIMEOUT)? == wgpu::DeviceLostReason::Destroyed && stale.retired(),
        "missing destruction notification"
    );
    ensure!(
        app.capture()
            .err()
            .context("retired capture succeeded")?
            .to_string()
            == "E_FRAME_REVOKED"
    );
    ensure!(
        app.frame(&app.input())
            .err()
            .context("retired frame succeeded")?
            .to_string()
            == "E_FRAME_REVOKED"
    );
    drop((app, device));
    drained(&api)?;

    let (mut fresh, replacement) = open(&adapter, &linked, &approved, 4096)?;
    stale.revoke();
    let rebuilt = step(&mut fresh, &schedule, SPLIT, Some(saved.clone()))?;
    ensure!(
        rebuilt == saved && fresh.capture()? == split,
        "cold reconstruction mismatch"
    );
    ensure!(
        step(&mut fresh, &schedule, SPLIT + 1, None)? == next && fresh.capture()? == advanced,
        "continuation mismatch"
    );
    for tick in SPLIT + 2..END {
        step(&mut fresh, &schedule, tick, None)?;
    }
    let state = step(&mut fresh, &schedule, END, None)?;
    checkpoint(END, &state)?;
    let rgba = digest(&fresh.capture()?);
    let expected = &receipt["runs"]["flight-candidate"];
    ensure!(
        expected["state"] == digest(&state) && expected["rgba"] == rgba,
        "return differs from staged CLI"
    );
    let stats = fresh
        .graphics()
        .context("missing replacement session")?
        .stats();
    ensure!(stats.submissions == END - SPLIT + 1 && stats.resident_bytes == BYTES);
    drop((fresh, replacement));
    drained(&api)?;
    println!(
        "{}",
        json!({"trial":pin,"profile":approved,"adapter":name,
        "refusal":refusal,"logicalDevice":"destroyed","splitRgba":digest(&split),
        "nextRgba":digest(&advanced),"returnRgba":rgba,"returnState":digest(&state),
        "rebuilt":stats,"releaseQualified":false})
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_committed_edit_at_the_expected_tick_is_usable() {
        let mut saved = b"TDF1\x2a\x03\x00\x00\x01".to_vec();
        checkpoint(SPLIT, &saved).unwrap();
        assert!(checkpoint(SPLIT + 1, &saved).is_err());
        assert!(checkpoint(SPLIT, &saved[..8]).is_err());
        saved[8] = 0;
        assert!(checkpoint(SPLIT, &saved).is_err());
    }

    #[test]
    fn refuses_a_stale_trial_before_loading_the_guest() {
        let plan =
            json!({"schema":1, "routes":{"flight":["tidefall_resident.wasm",1441,120,"KeyE",1]}});
        let bytes = serde_json::to_vec(&plan).unwrap();
        let pin = digest(&bytes);
        assert_eq!(review(&bytes, &pin).unwrap(), plan);
        assert!(review(&bytes, &"0".repeat(64)).is_err());
        let mut wrong = plan;
        wrong["routes"]["flight"][1] = json!(121);
        let smoke = serde_json::to_vec(&wrong).unwrap();
        assert!(review(&smoke, &digest(&smoke)).is_err());
    }
}
