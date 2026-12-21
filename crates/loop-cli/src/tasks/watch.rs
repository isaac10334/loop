//! A foreground, explicitly trusted build loop. No persistence or implicit host-kit fallback.
use super::*;
use std::time::Duration;

pub(super) fn cost(once: bool, offline: bool) -> &'static str {
    match (once, offline) {
        (true, true) => "one frozen Cargo preview; trusted build scripts",
        (true, false) => "one trusted preview; may install dependencies",
        (false, true) => "watch source edits; repeat trusted frozen Cargo previews until cancelled",
        (false, false) => {
            "watch source edits; repeat trusted previews and dependency installs until cancelled"
        }
    }
}

pub(super) fn fingerprint(root: &Path, seed: &str) -> Result<String> {
    let mut inputs = Vec::new();
    for name in [
        "loop.toml",
        "rust-toolchain.toml",
        ".cargo",
        "assets",
        "host/src",
        "host/.cargo",
        "host/build.rs",
        "host/Cargo.toml",
        "host/Cargo.lock",
        "component/src",
        "component/app.ts",
        "component/wit",
        "component/.cargo",
        "component/build.rs",
        "component/Cargo.toml",
        "component/Cargo.lock",
        "component/package.json",
        "component/bun.lock",
        "component/package-lock.json",
        "component/tsconfig.json",
        "component/build.mjs",
    ] {
        match fs::symlink_metadata(root.join(name)) {
            Ok(_) => inputs.push(name.to_owned()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(e) => return Err(e.into()),
        }
    }
    if let Some(profile) = dev::Manifest::read(root)?.runtime {
        profile.validate()?;
        inputs.push(profile.wit.to_string_lossy().replace('\\', "/"));
    }
    let files = loop_host::dag_host::hash_task_inputs(root, &inputs)?;
    Ok(format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&(seed, files))?)
    ))
}

fn preview(root: &Path, manifest: &dev::Manifest, offline: bool) -> Result<()> {
    if manifest.replay_adapter() {
        let receipt = replay_build::build_game_project(root, false, offline, false)?;
        println!(
            "Built {} ({})",
            receipt.component_path, receipt.component_sha256
        );
        Ok(())
    } else if manifest.runtime.is_some() {
        println!(
            "Verified {}",
            dev::build(root, false, true, offline)?.display()
        );
        Ok(())
    } else {
        legacy_run(
            root.to_owned(),
            true,
            vec!["refresh".into()],
            false,
            offline,
        )
    }
}

pub(crate) fn run(root: &Path, once: bool, offline: bool) -> Result<()> {
    let root = root.canonicalize()?;
    let manifest = dev::Manifest::read(&root)?;
    ensure!(
        !offline || matches!(manifest.language, dev::Language::Rust),
        "E_TASK_OFFLINE: TOML --offline requires Rust sources"
    );
    let selected = literal(&root, "loop.toml")?;
    let mut previous = None;
    while !dev::cancellation_requested() {
        let current = fingerprint(&root, "")?;
        if previous.as_ref() != Some(&current) {
            ensure!(
                literal(&root, "loop.toml")? == selected,
                "E_TASK_STALE: loop.toml changed; inspect grants and restart dev"
            );
            let result = preview(&root, &manifest, offline);
            if once {
                return result;
            }
            if let Err(error) = result {
                eprintln!("Preview failed: {error:#}");
            }
            previous = Some(current);
            eprintln!("Watching {} (Ctrl+C to stop)", root.display());
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    Ok(())
}
