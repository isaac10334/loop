use super::*;
use crate::task_dag::TEST_PLANNER;
use crate::toolchain_host::SPAWNS;
use loop_core::workspace::create_source_snapshot;
use std::time::Instant;

fn project() -> Result<SourceSnapshot> {
    Ok(create_source_snapshot(
        BTreeMap::from([
            (
                "src/lib.rs".into(),
                r#"macro_rules! amount { () => { 7 } }
                mod nested; mod generated;
                pub const LABEL: &str = env!("LOOP_VALUE");
                pub const VALUE: u32 = amount!() + nested::N + generated::N;"#
                    .into(),
            ),
            (
                "src/nested.rs".into(),
                "mod leaf; pub const N: u32 = leaf::N;".into(),
            ),
            ("src/nested/leaf.rs".into(), "pub const N: u32 = 11;".into()),
            ("src/generated.rs".into(), "pub const N: u32 = 17;".into()),
        ]),
        vec![],
    )?)
}

#[test]
fn reject_opaque_inputs_and_unknown_reads() -> Result<()> {
    let source = project()?;
    check_sources(&source)?;
    for (path, text) in [
        ("build.rs", "fn main() {}"),
        ("src/COM0.rs", ""),
        ("src/lib.rs", "#[proc_macro] fn bad() {}"),
        ("src/lib.rs", "extern crate arbitrary;"),
        (
            "src/lib.rs",
            r#"const BAD: &str = include_str!("../secret");"#,
        ),
        ("src/lib.rs", r#"#[path="../outside.rs"] mod outside;"#),
    ] {
        let mut files = source.files.clone();
        files.insert(path.into(), text.into());
        assert!(check_sources(&create_source_snapshot(files, vec![])?).is_err());
    }
    let valid = "inputs.d: src/lib.rs\nresult.rmeta: src/lib.rs\nsrc/lib.rs:\n";
    assert!(checked_reads(valid, &source, "a").is_ok());
    for dep in [
        "",
        "inputs.d: src/lib.rs",
        "inputs.d: src/lib.rs ../secret",
        "inputs.d: src/lib.rs\nresult.rmeta: src/lib.rs",
        "inputs.d: src/lib.rs\nresult.rmeta: src/other.rs\nsrc/lib.rs:",
    ] {
        assert!(checked_reads(dep, &source, "a").is_err());
    }
    for extra in [
        "src/lib.rs:",
        "# env-dep:PATH=bad",
        "# env-dep:LOOP_VALUE=b",
    ] {
        assert!(checked_reads(&format!("{valid}{extra}"), &source, "a").is_err());
    }
    Ok(())
}

#[test]
fn reject_script_network_or_extra_arguments() -> Result<()> {
    let bytes = wat::parse_str(TEST_PLANNER)?;
    let planner = TaskPlannerComponent::compile_deterministic(&bytes, &bytes_digest(&bytes))?;
    let graph = planner.plan(&WorkspaceContext {
        workspace_name: "test".into(),
        platform: current_platform().into(),
        js_runtime: "none".into(),
        root_digest: project()?.digest,
    })?;
    check_plan(&plan_dag(graph.clone())?)?;
    for change in 0..3 {
        let mut candidate = graph.clone();
        let node = &mut candidate.tasks[0];
        match change {
            0 => node.tool_id = "cargo".into(),
            1 => node.network_allowed = true,
            _ => node.args.push("--extern=untrusted".into()),
        }
        assert!(check_plan(&plan_dag(candidate)?).is_err());
    }
    Ok(())
}

mod actions;

fn with_rust(run: impl FnOnce(RustMetadata<'_>) -> Result<()>) -> Result<()> {
    let sysroot = std::env::var("LOOP_RUST_SYSROOT")?;
    let target = std::env::var("LOOP_RUST_TARGET")?;
    let sysroot = Path::new(&sysroot);
    let binary = format!("rustc{}", std::env::consts::EXE_SUFFIX);
    let digest = file_sha256(&sysroot.join("bin").join(&binary))?;
    let pin = ToolPin {
        tool_id: "rustc".into(),
        version: std::env::var("LOOP_RUST_VERSION")?,
        platform: current_platform().into(),
        provider_id: "installed".into(),
        archive_sha256: digest.clone(),
        binary_sha256: digest,
        source_uri: None,
    };
    let mut approvals = ApprovalPolicy::default();
    approvals.approve_pin(&pin, "local-test")?;
    let grant = ExecutionGrant::scoped("local", [pin.pin_digest()?].into(), ExecutionMode::Offline);
    let bytes = wat::parse_str(TEST_PLANNER)?;
    let planner = TaskPlannerComponent::compile_deterministic(&bytes, &bytes_digest(&bytes))?;
    let action = RustMetadata {
        sysroot,
        target: &target,
        pin: &pin,
        approvals: &approvals,
        grant: &grant,
        planner: &planner,
    };
    run(action)
}

#[test]
#[ignore = "requires an explicitly selected stable rustup sysroot and target"]
fn real_rustc_restore() -> Result<()> {
    with_rust(check_local_restore)
}

fn check_local_restore(action: RustMetadata<'_>) -> Result<()> {
    let RustMetadata {
        approvals,
        grant,
        pin,
        ..
    } = action;
    let binary = format!("rustc{}", std::env::consts::EXE_SUFFIX);
    let source = project()?;
    let mut previous = None;
    let dest = tempfile::tempdir()?;
    let output = dest.path().join(OUTPUT);
    let run = |action: &RustMetadata<'_>,
               source: &SourceSnapshot,
               value: &str,
               previous: &mut Option<LocalResult>,
               label: &str|
     -> Result<Vec<u8>> {
        let start = Instant::now();
        let before = SPAWNS.get();
        let receipt = action.run(source, value, dest.path(), previous)?;
        let count = SPAWNS.get() - before;
        eprintln!("{label}: {count} rustc, {:?}", start.elapsed());
        assert_eq!(count, usize::from(label != "warm"));
        assert_eq!(receipt.tasks[0].cache_hit, label == "warm");
        let bytes = fs::read(&output)?;
        assert_eq!(receipt.tasks[0].outputs[OUTPUT], bytes_digest(&bytes));
        fs::remove_file(&output)?;
        Ok(bytes)
    };
    let cold = run(&action, &source, "a", &mut previous, "cold")?;
    assert_eq!(
        previous.as_ref().unwrap().reads(),
        &source.files.keys().cloned().collect()
    );
    assert_eq!(cold, run(&action, &source, "a", &mut previous, "warm")?);
    assert_eq!(cold, run(&action, &source, "a", &mut None, "independent")?);
    let changed = run(&action, &source, "b", &mut previous, "environment")?;
    assert_ne!(cold, changed);
    let mut current = source.clone();
    for (name, path, from, to) in [
        ("transitive", "src/nested/leaf.rs", "11", "13"),
        ("generated", "src/generated.rs", "17", "19"),
        ("macro", "src/lib.rs", "7", "9"),
        ("membership", "src/extra.rs", "", "// unused"),
    ] {
        let mut files = current.files;
        let old = files.entry(path.into()).or_default();
        *old = old.replace(from, to);
        current = create_source_snapshot(files, vec![])?;
        run(&action, &current, "b", &mut previous, name)?;
    }
    let other = wat::parse_str(TEST_PLANNER.replace("i32.const 256", "i32.const 512"))?;
    let revised = TaskPlannerComponent::compile_deterministic(&other, &bytes_digest(&other))?;
    let action = RustMetadata {
        planner: &revised,
        ..action
    };
    run(&action, &current, "b", &mut previous, "planner")?;
    let mut policy = approvals.clone();
    policy.approve_pin(pin, "second-review")?;
    let updated = RustMetadata {
        approvals: &policy,
        ..action
    };
    run(&updated, &current, "b", &mut previous, "policy")?;
    let mut files = current.files.clone();
    files.insert(
        "src/nested/leaf.rs".into(),
        "compile_error!(\"seed\");".into(),
    );
    let broken = create_source_snapshot(files, vec![])?;
    let before = SPAWNS.get();
    assert!(
        updated
            .run(&broken, "b", dest.path(), &mut previous)
            .unwrap_err()
            .to_string()
            .contains("seed")
    );
    assert_eq!(SPAWNS.get(), before + 1);
    assert!(!output.exists());
    let before = SPAWNS.get();
    let bad = tempfile::tempdir()?;
    fs::create_dir(bad.path().join("bin"))?;
    fs::write(bad.path().join("bin").join(binary), b"changed compiler")?;
    let modified = RustMetadata {
        sysroot: bad.path(),
        ..updated
    };
    assert!(
        modified
            .run(&current, "b", dest.path(), &mut previous)
            .unwrap_err()
            .to_string()
            .contains("E_RUST_COMPILER")
    );
    let denied = RustMetadata {
        approvals: &ApprovalPolicy::default(),
        ..updated
    };
    assert!(
        denied
            .run(&current, "b", dest.path(), &mut previous)
            .is_err()
    );
    let blob = previous.as_ref().unwrap().blob.path().to_owned();
    fs::write(&blob, b"tampered")?;
    assert!(
        updated
            .run(&current, "b", dest.path(), &mut previous)
            .unwrap_err()
            .to_string()
            .contains("E_DAG_OUTPUT_TAMPERED")
    );
    fs::remove_file(blob)?;
    assert!(
        updated
            .run(&current, "b", dest.path(), &mut previous)
            .is_err()
    );
    grant.revoke();
    assert!(
        updated
            .run(&current, "b", dest.path(), &mut previous)
            .unwrap_err()
            .to_string()
            .contains("revoked")
    );
    assert_eq!(SPAWNS.get(), before);
    assert!(!output.exists());
    Ok(())
}

#[test]
fn runtime_library_bytes_and_membership_are_inputs() -> Result<()> {
    let root = tempfile::tempdir()?;
    let dir = root.path();
    fs::create_dir(dir.join("bin"))?;
    fs::create_dir_all(dir.join("lib/rustlib/test/lib"))?;
    let driver = dir.join("bin/driver.DLL");
    let empty = libraries(dir, "test")?;
    fs::write(&driver, b"first")?;
    let initial = libraries(dir, "test")?;
    assert_ne!(initial, empty);
    fs::write(driver, b"other")?;
    assert_ne!(libraries(dir, "test")?, initial);
    Ok(())
}
