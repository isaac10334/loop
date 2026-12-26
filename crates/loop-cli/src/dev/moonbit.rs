use super::*;
use std::{collections::BTreeMap, io::Write};

const BINDGEN: &str = "wit-bindgen-0.64.1-x86_64-windows/wit-bindgen.exe";
const MOON: &str = "moon/bin/moon.exe";
const STARTER: &str = include_str!("../../assets/moonbit.json");
pub(super) const BINDINGS: &str = "example:checks/validator@1.0.0";

pub(super) fn scaffold(dir: &Path) -> Result<()> {
    for (path, contents) in serde_json::from_str::<BTreeMap<String, String>>(STARTER)? {
        let file = if path == "check.mbt" {
            "component/src/check.mbt"
        } else {
            &path
        };
        write(dir.join(file), contents)?;
    }
    write(
        dir.join("call.json"),
        "{\"export\":\"check\",\"args\":{\"count\":41}}\n",
    )?;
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

pub(super) fn build(dir: &Path, manifest: &Manifest) -> Result<PathBuf> {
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
    run(
        BINDGEN,
        &[
            "moonbit",
            "contract.wit",
            "--world",
            "validator",
            "--out-dir",
            ".",
        ],
    )?;
    fs::copy(
        dir.join("component/src/check.mbt"),
        project.join("gen/world/validator/check.mbt"),
    )
    .context("E_MOONBIT_SOURCE: expected component/src/check.mbt and validator bindings")?;
    stage_time("bindings");
    run(MOON, &["build", "--target", "wasm", "--release"])?;
    stage_time("compile");
    let core = fs::read(project.join("_build/wasm/release/build/gen/gen.wasm"))
        .context("E_MOONBIT_ARTIFACT: compiler did not emit the expected core Wasm")?;
    let bytes = crate::typed_world::moonbit_component(dir, manifest, &wit, core)?;
    let mut file = tempfile::NamedTempFile::new_in(&target)?;
    file.write_all(&bytes)?;
    let output = target.join("component.wasm");
    file.persist(&output)?;
    stage_time("componentize, verify and publish");
    Ok(output)
}
