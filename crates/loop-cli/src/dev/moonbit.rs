use super::*;
use std::{collections::BTreeMap, io::Write};

const BINDGEN: &str = "wit-bindgen-0.64.1-x86_64-windows/wit-bindgen.exe";
const MOON: &str = "moon/bin/moon.exe";
const STARTER: &str = include_str!("../../assets/moonbit.json");
pub(super) const BINDINGS: &str = "example:checks/validator@1.0.0";

pub(crate) const PANEL: &str = "loop:task-inspector/panel@1.0.0";
pub(crate) const PARENT: &str = "loop:task-inspector/parent@1.0.0";

pub(super) fn world(bindings: &str) -> Option<&'static str> {
    match bindings {
        BINDINGS => Some("validator"),
        PANEL => Some("panel"),
        PARENT => Some("parent"),
        _ => None,
    }
}

pub(super) fn scaffold(dir: &Path, bindings: &str) -> Result<()> {
    let files: BTreeMap<String, String> = serde_json::from_str(STARTER)?;
    for name in ["pins.json", "prepare.ps1"] {
        write(dir.join(name), &files[name])?;
    }
    let wit = "component/wit/contract.wit";
    if bindings == PARENT {
        write(dir.join(wit), &files["parent.wit"])?;
        write(
            dir.join("component/src/parent.mbt"),
            include_str!("../../templates/moonbit/parent.mbt"),
        )?;
        return write(
            dir.join("README.md"),
            "# Task panel group\n\nReview prepare.ps1 and pins.json. Use a prepared LOOP_MOONBIT_TOOLS cache and `loop build . --offline`. The inspector must explicitly delegate a slot; grant-free run and oracle do not link this world. The starter requests two children, not named implementations.\n",
        );
    }
    let call = if bindings == PANEL {
        write(dir.join(wit), &files["panel.wit"])?;
        write(
            dir.join("component/src/panel.mbt"),
            include_str!("../../templates/moonbit/panel.mbt"),
        )?;
        write(
            dir.join("cases.json"),
            include_str!("../../templates/moonbit/panel-cases.json"),
        )?;
        r#"{"export":"diagnose","args":{"tasks":3,"unavailable":1,"requested":4}}"#
    } else {
        write(dir.join(wit), &files[wit])?;
        write(dir.join("component/src/check.mbt"), &files["check.mbt"])?;
        write(dir.join("cases.json"), &files["cases.json"])?;
        r#"{"export":"check","args":{"count":41}}"#
    };
    write(dir.join("call.json"), call)?;
    write(
        dir.join("README.md"),
        include_str!("../../templates/moonbit/README.md"),
    )
}

fn tools() -> Result<PathBuf> {
    let cache = std::env::var_os("LOOP_MOONBIT_TOOLS").map(PathBuf::from)
        .context("E_MOONBIT_TOOL: set LOOP_MOONBIT_TOOLS to the absolute prepared cache; see prepare.ps1. No PATH lookup")?;
    ensure!(
        cache.is_absolute(),
        "E_MOONBIT_TOOL: expected an absolute cache directory"
    );
    let starter: BTreeMap<String, String> = serde_json::from_str(STARTER)?;
    let pins: serde_json::Value = serde_json::from_str(&starter["pins.json"])?;
    for name in [MOON, "moon/bin/moonc.exe", BINDGEN] {
        let path = cache.join(name);
        let bytes = fs::read(&path).with_context(|| {
            format!(
                "E_MOONBIT_TOOL: missing {}; prepare a fresh cache",
                path.display()
            )
        })?;
        ensure!(
            pins["executables"][name] == crate::sha256_bytes(&bytes),
            "E_MOONBIT_PIN: wrong {name}; use the pinned MoonBit SDK, not Moonrepo or a PATH shim"
        );
    }
    Ok(cache)
}

pub(crate) fn checked_inputs(dir: &Path, seed: &str) -> Result<String> {
    let manifest = Manifest::read(dir)?;
    ensure!(
        matches!(manifest.language, Language::Moonbit)
            && matches!(manifest.bindings.as_str(), BINDINGS | PANEL),
        "E_WIT_PROFILE: --check-cases requires an import-free MoonBit validator or panel"
    );
    let cases =
        crate::tasks::literal(dir, "cases.json")?.context("E_WIT_CASES: missing cases.json")?;
    crate::tasks::watch::fingerprint(dir, &format!("{seed}:{}", crate::sha256_bytes(&cases)))
}

pub(crate) fn build(dir: &Path, manifest: &Manifest, check_cases: bool) -> Result<PathBuf> {
    let inputs = check_cases.then(|| checked_inputs(dir, "")).transpose()?;
    let mut start = std::time::Instant::now();
    let mut stage_time = |name: &str| {
        if std::env::var_os("LOOP_BUILD_TIMINGS").is_some() {
            eprintln!(
                "[moonbit] {name}: {:.2} ms",
                start.elapsed().as_secs_f64() * 1000.0
            );
        }
        start = std::time::Instant::now();
    };
    let cache = tools()?;
    stage_time("pins");
    let target = dir.join("target");
    fs::create_dir_all(&target)?;
    let stage = tempfile::Builder::new()
        .prefix("moonbit-")
        .tempdir_in(&target)?;
    let project = stage.path();
    let wit = crate::typed_world::moonbit_contract(dir, manifest)?;
    fs::write(project.join("contract.wit"), &wit)?;
    let run = |tool: &str, args: &[&str]| -> Result<()> {
        let mut command = Command::new(cache.join(tool));
        command
            .args(args)
            .current_dir(project)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .env("MOON_HOME", cache.join("moon"));
        ensure!(
            wait_for_tool(&mut command, tool)?.success(),
            "E_MOONBIT_BUILD: {tool} failed"
        );
        Ok(())
    };
    let world = world(&manifest.bindings).context("E_MOONBIT_WORLD: unsupported bindings")?;
    run(
        BINDGEN,
        &[
            "moonbit",
            "contract.wit",
            "--world",
            world,
            "--out-dir",
            ".",
        ],
    )?;
    let file = match world {
        "parent" => "parent.mbt",
        "panel" => "panel.mbt",
        _ => "check.mbt",
    };
    fs::copy(
        dir.join("component/src").join(file),
        project.join("gen/world").join(world).join(file),
    )
    .with_context(|| {
        format!("E_MOONBIT_SOURCE: expected component/src/{file} and {world} bindings")
    })?;
    stage_time("bindings");
    run(MOON, &["build", "--target", "wasm", "--release"])?;
    stage_time("compile");
    let core = fs::read(project.join("_build/wasm/release/build/gen/gen.wasm"))
        .context("E_MOONBIT_ARTIFACT: compiler did not emit the expected core Wasm")?;
    let bytes = crate::typed_world::moonbit_component(dir, manifest, &wit, core)?;
    let mut file = tempfile::NamedTempFile::new_in(&target)?;
    file.write_all(&bytes)?;
    let receipt = if let Some(inputs) = inputs {
        let report = crate::typed_world::judge(dir, file.path(), &dir.join("cases.json"), None)?;
        ensure!(
            report["passed"] == true,
            "E_WIT_MISMATCH: staged guest failed cases.json; previous output preserved"
        );
        ensure!(
            checked_inputs(dir, "")? == inputs,
            "E_TASK_STALE: inputs changed during build"
        );
        Some(crate::typed_world::receipt(report)?)
    } else {
        None
    };
    let output = target.join("component.wasm");
    file.persist(&output)?;
    if let Some(receipt) = receipt {
        println!("{receipt}");
    }
    stage_time("componentize, verify and publish");
    Ok(output)
}
