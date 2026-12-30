//! A product owns approval and grants. Loop owns linking, execution and (on
//! Windows) presentation. No application-specific imports or workload names.
use anyhow::{Context, Result, bail, ensure};
use loop_host::{
    profile::Linked,
    runtime::{Grants, Instance},
};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, env, fs::File, time::Instant};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Policy {
    gpu: String,
    lookup: Option<Lookup>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Lookup {
    importer: String,
    entries: BTreeMap<String, u32>,
}

fn main() -> Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    let start = Instant::now();
    let result = match args.as_slice() {
        [mode, path] if mode == "plan" => {
            let linked = Linked::load(path)?;
            json!({"executed": false, "profile": linked.profile(), "sha256": linked.sha256(),
                "componentSha256": linked.component_sha256()})
        }
        [mode, path, approved, policy] => {
            let linked = Linked::load(path)?;
            // Only the operator supplies this file. Never derive a grant from the profile.
            let policy: Policy = serde_json::from_reader(File::open(policy)?)?;
            let grants = Grants {
                gpu: Some(policy.gpu),
                lookup: policy
                    .lookup
                    .map(|lookup| (lookup.importer, lookup.entries)),
                ..Grants::default()
            };
            let report = match mode.as_str() {
                "headless" => headless(&linked, approved, grants)?,
                #[cfg(windows)]
                "window" | "scripted" => window(&linked, approved, grants, mode == "scripted")?,
                _ => bail!("unsupported mode: {mode}"),
            };
            json!({"mode": mode, "sha256": linked.sha256(), "componentSha256": linked.component_sha256(),
                "report": report, "totalUs": start.elapsed().as_micros()})
        }
        _ => bail!(
            "expected plan PROFILE or headless|window|scripted PROFILE APPROVED_SHA256 POLICY.json"
        ),
    };
    println!("{result}");
    Ok(())
}

fn headless(linked: &Linked, approved: &str, grants: Grants) -> Result<Value> {
    let start = Instant::now();
    let mut instance = Instance::launch(linked, approved, grants)?;
    let ready = Instant::now();
    instance.frame(&instance.input())?;
    let response = instance.frame(&instance.input())?;
    let submitted = Instant::now();
    let rgba = instance.capture()?;
    let captured = Instant::now();
    let gpu = instance.graphics().context("no GPU output")?;
    Ok(json!({
        "frames": 2, "adapter": gpu.adapter(), "gpu": gpu.stats(),
        "startupUs": (ready - start).as_micros(), "submitUs": (submitted - ready).as_micros(),
        "captureUs": (captured - submitted).as_micros(), "lastResponse": response,
        "rgbaBytes": rgba.len(), "rgbaSha256": format!("{:x}", Sha256::digest(rgba)),
    }))
}

#[cfg(windows)]
fn window(linked: &Linked, approved: &str, grants: Grants, scripted: bool) -> Result<Value> {
    use loop_host::presentation::{self, Options};
    let mut options = Options::default();
    if scripted {
        options.scripted = true;
        options.max_frames = Some(180);
        options.warmup_frames = 30;
    }
    let report = presentation::run(linked, approved, grants, options)?;
    ensure!(
        !scripted || report.exit == "frame-limit",
        "script interrupted"
    );
    Ok(serde_json::to_value(report)?)
}
