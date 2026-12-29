use std::{
    fs,
    path::Path,
    process::{Command, Output},
};

fn cli(root: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_loop"))
        .current_dir(root)
        .args(args)
        .output()
        .unwrap()
}

fn json(root: &Path, args: &[&str]) -> serde_json::Value {
    let out = cli(root, args);
    assert!(out.status.success(), "{out:?}");
    serde_json::from_slice(&out.stdout).unwrap()
}

fn checked_preview(root: &Path) -> serde_json::Value {
    json(
        root,
        &[
            "task",
            "plan",
            "build",
            "--json",
            "--",
            "--offline",
            "--check-cases",
        ],
    )
}

fn checked_build(root: &Path, preview: &serde_json::Value) -> Output {
    let digest = preview["digest"].as_str().unwrap();
    cli(
        root,
        &[
            "task",
            "run",
            "build",
            "--expect",
            digest,
            "--",
            "--offline",
            "--check-cases",
        ],
    )
}

#[test]
fn stale_read_only_task_keeps_its_failure_contract() {
    let work = tempfile::tempdir().unwrap();
    let output = cli(
        work.path(),
        &["task", "run", "inspect", "--json", "--expect", "invalid"],
    );
    assert_eq!(output.status.code(), Some(5));
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["status"], "failed");
    assert_eq!(report["diagnostics"][0]["code"], "E_TASK_STALE");
    assert!(report.get("invoked").is_none());
}

#[test]
fn moonbit_default_is_inspectable_without_tools_and_pins_the_source() {
    let work = tempfile::tempdir().unwrap();
    let create = cli(
        work.path(),
        &["create", "sample", "--template", "component", "--yes"],
    );
    assert!(create.status.success(), "{create:?}");
    let root = work.path().join("sample");
    let report = json(&root, &["inspect", ".", "--json"]);
    assert_eq!(report["result"]["guest"]["language"], "moonbit");
    assert_eq!(report["result"]["guest"]["grants"], "none");
    assert_eq!(report["executedConfig"], false);
    assert!(!root.join("rust-toolchain.toml").exists());
    let args = ["task", "plan", "build", "--json", "--", "--offline"];
    let before = json(&root, &args);
    let preview = checked_preview(&root);
    assert_ne!(before["digest"], preview["digest"]);
    fs::write(root.join("cases.json"), "[]").unwrap();
    assert_eq!(before["digest"], json(&root, &args)["digest"]);
    let stale = checked_build(&root, &preview);
    assert!(
        !stale.status.success() && String::from_utf8_lossy(&stale.stderr).contains("E_TASK_STALE"),
        "{stale:?}"
    );
    assert!(!root.join("target/component.wasm").exists());
    assert!(
        !cli(&root, &["build", ".", "--check-cases"])
            .status
            .success()
    );
    fs::write(root.join("component/src/check.mbt"), "invalid").unwrap();
    assert_ne!(before["digest"], json(&root, &args)["digest"]);
    let cache = work.path().join("cache");
    for error in ["E_MOONBIT_TOOL", "E_MOONBIT_PIN"] {
        let out = Command::new(env!("CARGO_BIN_EXE_loop"))
            .current_dir(&root)
            .env("LOOP_MOONBIT_TOOLS", &cache)
            .args(["build", ".", "--offline"])
            .output()
            .unwrap();
        assert!(
            !out.status.success() && String::from_utf8_lossy(&out.stderr).contains(error),
            "{out:?}"
        );
        fs::create_dir_all(cache.join("moon/bin")).unwrap();
        fs::write(cache.join("moon/bin/moon.exe"), "wrong").unwrap();
    }
    let add = cli(&root, &["add", "component", "other"]);
    assert!(add.status.success(), "{add:?}");
    assert!(
        root.join("components/other/component/src/check.mbt")
            .is_file()
    );
    for template in ["desktop", "game"] {
        let out = cli(
            &root,
            &[
                "create",
                template,
                "--template",
                template,
                "--language",
                "moonbit",
                "--yes",
            ],
        );
        assert!(!out.status.success() && !root.join(template).exists());
    }
}

#[test]
#[ignore = "requires a prepared Windows x64 LOOP_MOONBIT_TOOLS cache"]
fn moonbit_workspace_rebuild_and_oracle() {
    let work = tempfile::tempdir().unwrap();
    let create = cli(
        work.path(),
        &[
            "create",
            "sample",
            "--template",
            "component",
            "--language",
            "moonbit",
            "--yes",
        ],
    );
    assert!(create.status.success(), "{create:?}");
    let root = work.path().join("sample");
    let plan = json(
        &root,
        &["task", "plan", "build", "--json", "--", "--offline"],
    );
    let build = cli(
        &root,
        &[
            "task",
            "run",
            "build",
            "--expect",
            plan["digest"].as_str().unwrap(),
            "--",
            "--offline",
        ],
    );
    assert!(build.status.success(), "{build:?}");
    let wasm = root.join("target/component.wasm");
    let original = fs::read(&wasm).unwrap();
    let call = [
        "run",
        ".",
        "--offline",
        "--headless",
        "--wit-input",
        "call.json",
        "--json",
    ];
    let oracle = [
        "oracle",
        "target/component.wasm",
        "--project",
        ".",
        "--cases",
        "cases.json",
        "--json",
    ];
    assert_eq!(json(&root, &call)["receipt"]["observation"]["result"], 42);
    assert_eq!(fs::read(&wasm).unwrap(), original);
    assert_eq!(json(&root, &oracle)["receipt"]["passed"], true);
    let src = root.join("component/src/check.mbt");
    let source = fs::read_to_string(&src).unwrap();
    fs::write(&src, "invalid").unwrap();
    assert!(!cli(&root, &call).status.success());
    assert_eq!(fs::read(&wasm).unwrap(), original);
    fs::write(&src, source.replace("+ 1U", "+ 2U")).unwrap();
    let rejected = checked_build(&root, &checked_preview(&root));
    assert!(
        !rejected.status.success()
            && String::from_utf8_lossy(&rejected.stderr).contains("E_WIT_MISMATCH"),
        "{rejected:?}"
    );
    assert_eq!(fs::read(&wasm).unwrap(), original);
    assert_eq!(json(&root, &call)["receipt"]["observation"]["result"], 43);
    let broken = cli(&root, &oracle);
    assert!(
        !broken.status.success()
            && String::from_utf8_lossy(&broken.stderr).contains("E_WIT_MISMATCH"),
        "{broken:?}"
    );
}

#[test]
fn component_task_discovers_without_loading_or_authorizing_the_selected_profile() {
    let work = tempfile::tempdir().unwrap();
    let root = work.path();
    for (name, ok) in [
        ("preview.loop.toml", true),
        ("../preview.loop.toml", false),
        ("con.loop.toml", false),
        ("loop.toml", false),
    ] {
        let binding = serde_json::json!({"version":1,"tasks":[{"id":"preview","provider":"local:component@1","profile":name}]});
        fs::write(root.join("loop.tasks.json"), binding.to_string()).unwrap();
        let list = cli(root, &["task", "list", "--json"]);
        assert_eq!(list.status.success(), ok, "{list:?}");
        if ok {
            let report: serde_json::Value = serde_json::from_slice(&list.stdout).unwrap();
            assert_eq!(report["tasks"][1]["grants"], serde_json::json!([]));
            assert!(report["tasks"][1]["unavailable"].is_string());
            assert!(!cli(root, &["task", "run", "preview"]).status.success());
        }
    }
}

#[test]
fn kit_entry_changed_between_task_preview_and_start() {
    let work = tempfile::tempdir().unwrap();
    let root = work.path();
    let entry = root.join("loop.config.ts");
    fs::write(&entry, "export default {}").unwrap();
    let args = [
        "--",
        "--config",
        "loop.config.ts",
        "--target",
        "service",
        "--trust-local-config",
    ];
    let plan = json(
        root,
        &[&["task", "plan", "run", "--json"][..], &args].concat(),
    );
    fs::write(&entry, "throw Error('not approved')").unwrap();
    let run = cli(
        root,
        &[
            &[
                "task",
                "run",
                "run",
                "--expect",
                plan["digest"].as_str().unwrap(),
            ][..],
            &args,
        ]
        .concat(),
    );
    assert!(
        String::from_utf8_lossy(&run.stderr).contains("E_TASK_STALE"),
        "{run:?}"
    );
}

#[test]
fn explicit_roots_do_not_search_parents_or_run_config() {
    let work = tempfile::tempdir().unwrap();
    let root = work.path();
    fs::write(root.join("loop.config.ts"), "Bun.write('executed','oops')").unwrap();
    let sub = root.join("nested sample");
    fs::create_dir(&sub).unwrap();
    assert!(!cli(&sub, &["task", "plan", "dev"]).status.success());
    let plan = json(&sub, &["task", "plan", "dev", "--root", "..", "--json"]);
    assert_eq!(plan["plan"]["provider"], "local:host-kit@1");
    for args in [
        vec!["dev", "--offline"],
        vec!["task", "plan", "dev", "--", "--offline"],
    ] {
        let refused = cli(root, &args);
        assert!(
            String::from_utf8_lossy(&refused.stderr).contains("E_CONFIG_FLAGS"),
            "{refused:?}"
        );
    }
    assert_eq!(cli(root, &["dev"]).status.code(), Some(3));
    assert!(!root.join("executed").exists());
    fs::write(sub.join("loop.toml"), "malformed!").unwrap();
    assert!(!cli(&sub, &["task", "list"]).status.success());
}

#[test]
fn custom_task_pins_the_proposal_and_rejects_shadowing() {
    let work = tempfile::tempdir().unwrap();
    let root = work.path();
    let path = root.join("loop.tasks.json");
    let binding = r#"{"version":1,"tasks":[{"id":"explain","provider":"local:manifest@1"}]}"#;
    fs::write(&path, binding).unwrap();
    let plan = json(root, &["task", "plan", "explain", "--json"]);
    let args = [
        "task",
        "run",
        "explain",
        "--json",
        "--expect",
        plan["digest"].as_str().unwrap(),
    ];
    let receipt = json(root, &args);
    assert_eq!(receipt["plan"], plan["plan"]);
    assert_eq!(receipt["result"]["executedConfig"], false);
    assert!(
        !cli(
            root,
            &["task", "run", "explain", "--", "--config", "elsewhere"]
        )
        .status
        .success()
    );
    fs::write(&path, format!("{binding}\n")).unwrap();
    assert!(!cli(root, &args).status.success());
    for invalid in [
        binding.replace("explain", "inspect"),
        binding.replace("@1", "@latest"),
    ] {
        fs::write(&path, invalid).unwrap();
        assert!(!cli(root, &["task", "list"]).status.success());
    }
}

#[test]
fn capture_never_runs_config_or_accepts_an_unpinned_planner() {
    let work = tempfile::tempdir().unwrap();
    let root = work.path();
    fs::write(
        root.join("loop.config.ts"),
        "throw Error('must remain inert')",
    )
    .unwrap();
    fs::write(
        root.join("loop.tasks.json"),
        r#"{"version":1,"tasks":[{"id":"check","provider":"local:dag-check@1"}]}"#,
    )
    .unwrap();
    fs::write(root.join("untrusted.wasm"), b"invalid component").unwrap();
    let result = cli(
        root,
        &[
            "task",
            "capture",
            "check",
            "--planner",
            "untrusted.wasm",
            "--planner-sha256",
            "wrong",
            "--js-runtime",
            "bun-workbench",
            "--profile",
            "bun",
        ],
    );
    assert!(!result.status.success());
    assert!(result.stdout.is_empty());
    assert!(String::from_utf8_lossy(&result.stderr).contains("E_PLANNER_DIGEST_MISMATCH"));
    assert!(!root.join("out").exists());
}

#[test]
fn dag_check_requires_operator_inputs_and_explicit_review() {
    let work = tempfile::tempdir().unwrap();
    let root = work.path();
    let path = root.join("loop.tasks.json");
    let binding = r#"{"version":1,"tasks":[{"id":"check","provider":"local:dag-check@1"}]}"#;
    fs::write(&path, binding).unwrap();
    let catalog = json(root, &["task", "list", "--json"]);
    let task = catalog["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == "check")
        .unwrap();
    assert_eq!(task["grants"], serde_json::json!([]));
    assert!(
        task["requested"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v == "execute:host")
    );
    for (args, reason) in [
        (vec!["task", "run", "check"], "E_TASK_PIN"),
        (vec!["task", "plan", "check"], "E_TASK_ARGS"),
        (
            vec!["task", "run", "check", "--expect", "a", "--", "--online"],
            "E_TASK_ARGS",
        ),
        (
            vec![
                "task",
                "plan",
                "check",
                "--",
                "--planner",
                "x",
                "--planner-sha256",
                "x",
                "--manifest",
                "x",
                "--js-runtime",
                "bun",
                "--changed",
                "test.ts",
                "--cache-dir",
                root.to_str().unwrap(),
            ],
            "E_TASK_CACHE",
        ),
    ] {
        let out = cli(root, &args);
        assert!(!out.status.success());
        assert!(
            String::from_utf8_lossy(&out.stderr).contains(reason),
            "{out:?}"
        );
    }
    fs::write(
        &path,
        binding.replace("\"check\"", r#""check","args":["--planner","x"]"#),
    )
    .unwrap();
    assert!(!cli(root, &["task", "list"]).status.success());
    assert!(!root.join("out").exists());
}

#[test]
fn diagnostic_json_and_explicit_target_are_decided_before_execution() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::write(root.join("loop.config.ts"), "throw Error('not executed')").unwrap();
    let args = [
        "task",
        "plan",
        "run",
        "--json",
        "--",
        "--config",
        "loop.config.ts",
        "--trust-local-config",
    ];
    let plan = json(root, &args);
    assert!(
        plan["plan"]["unavailable"]
            .as_str()
            .unwrap()
            .contains("--target")
    );
    let invalid = cli(root, &[&args[..], &["--headless"]].concat());
    assert!(!invalid.status.success());
    let report: serde_json::Value = serde_json::from_slice(&invalid.stdout).unwrap();
    assert_eq!(report["diagnostics"][0]["code"], "E_CONFIG_FLAGS");
    let missing = cli(root, &["task", "plan", "missing", "--json"]);
    let report: serde_json::Value = serde_json::from_slice(&missing.stdout).unwrap();
    assert_eq!(report["status"], "failed");
    assert_eq!(report["diagnostics"][0]["code"], "E_TASK_MISSING");
}

#[test]
fn terminal_and_json_share_discovery_approval_and_receipts() {
    use std::{io::Write, process::Stdio};
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::write(
        root.join("loop.tasks.json"),
        r#"{"version":1,"tasks":[{"id":"explain","provider":"local:manifest@1"}]}"#,
    )
    .unwrap();
    fs::write(
        root.join("loop.config.ts"),
        "throw Error('must not execute')",
    )
    .unwrap();
    let plan = json(root, &["task", "plan", "explain", "--json"]);
    let receipt = json(root, &["task", "run", "explain", "--json"]);
    let mut child = Command::new(env!("CARGO_BIN_EXE_loop"))
        .current_dir(root)
        .args(["task", "browse"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(b"/explain\nplan inspect\nhelp explain\nstart\nplan explain\nstart\nlogs\nretry\ncancel\nstart\nquit\n")
        .unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success());
    let text = String::from_utf8(out.stdout).unwrap();
    assert!(text.contains("requested: read:manifest") && text.contains("granted: none"));
    assert_eq!(text.matches(&plan.to_string()).count(), 2);
    assert_eq!(text.matches(&receipt.to_string()).count(), 3, "{text}");
    assert_eq!(text.matches("Plan an available task first").count(), 2);
    assert_eq!(fs::read_dir(root).unwrap().count(), 2);
    let bare = cli(root, &[]);
    assert_eq!(bare.status.code(), Some(2));
    assert!(!String::from_utf8_lossy(&bare.stdout).contains("recommended"));
}

#[test]
fn game_task_retains_native_selectors_and_direct_routes_ignore_custom_catalogs() {
    let work = tempfile::tempdir().unwrap();
    let create = cli(
        work.path(),
        &[
            "create",
            "sample",
            "--template",
            "game",
            "--language",
            "rust",
            "--yes",
        ],
    );
    assert!(create.status.success(), "{create:?}");
    let root = work.path().join("sample");
    let preview = json(
        &root,
        &[
            "task",
            "plan",
            "run",
            "--json",
            "--",
            "--headless",
            "--instance",
            "demo",
            "--json",
        ],
    );
    assert_eq!(preview["plan"]["target"], "sample");
    fs::write(root.join("loop.tasks.json"), r#"{"version":2,"tasks":[]}"#).unwrap();
    let list = cli(&root, &["task", "list"]);
    assert!(
        String::from_utf8_lossy(&list.stderr).contains("E_TASK_SCHEMA"),
        "{list:?}"
    );
    let direct = cli(&root, &["dev", "--once", "--offline"]);
    let message = String::from_utf8_lossy(&direct.stderr);
    assert!(
        !message.contains("E_TASK_SCHEMA") && !message.contains("E_TASK_UNAVAILABLE"),
        "{direct:?}"
    );
}

#[test]
fn typescript_dev_pins_the_generated_entry_without_running_the_compiler() {
    let work = tempfile::tempdir().unwrap();
    let create = cli(
        work.path(),
        &[
            "create",
            "sample",
            "--template",
            "component",
            "--language",
            "typescript",
            "--yes",
        ],
    );
    assert!(create.status.success(), "{create:?}");
    let root = work.path().join("sample");
    let plan = || json(&root, &["task", "plan", "dev", "--json", "--", "--once"]);
    let before = plan();
    for id in ["dev", "build", "run"] {
        let rejected = cli(&root, &["task", "plan", id, "--", "--offline"]);
        assert!(!rejected.status.success());
        assert!(
            String::from_utf8_lossy(&rejected.stderr).contains("E_TASK_OFFLINE"),
            "{rejected:?}"
        );
    }
    let entry = root.join("component/app.ts");
    assert!(entry.is_file());
    fs::write(entry, "throw Error('do not run');").unwrap();
    assert_ne!(before["digest"], plan()["digest"]);
    assert!(!root.join("component/node_modules").exists());
}

#[test]
fn toml_dev_selects_frozen_preview_and_excludes_config() {
    let work = tempfile::Builder::new()
        .prefix("external workspace ")
        .tempdir()
        .unwrap();
    let create = cli(
        work.path(),
        &[
            "create",
            "sample",
            "--template",
            "component",
            "--language",
            "rust",
            "--yes",
        ],
    );
    assert!(create.status.success(), "{:?}", create);
    let root = work.path().join("sample");
    for mixed in [false, true] {
        if mixed {
            fs::write(root.join("loop.config.ts"), "throw Error('never load me')").unwrap();
            let explicit = json(
                &root,
                &[
                    "task",
                    "plan",
                    "dev",
                    "--json",
                    "--",
                    "--config",
                    "loop.config.ts",
                    "--target",
                    "service",
                ],
            );
            assert_eq!(explicit["plan"]["provider"], "local:host-kit@1");
            assert!(explicit["plan"]["unavailable"].is_string());
            for flag in ["--offline", "--once"] {
                let refused = cli(
                    &root,
                    &[
                        "task",
                        "plan",
                        "dev",
                        "--",
                        "--config",
                        "loop.config.ts",
                        flag,
                    ],
                );
                assert!(
                    String::from_utf8_lossy(&refused.stderr).contains("cannot be used with"),
                    "{refused:?}"
                );
            }
        }
        let proposal = json(
            &root,
            &["task", "plan", "dev", "--json", "--", "--once", "--offline"],
        );
        assert_eq!(proposal["plan"]["provider"], "local:toml-watch@1");
        assert!(proposal["plan"]["unavailable"].is_null());
        fs::write(
            root.join("component/src/lib.rs"),
            format!("compile_error!(\"changed-{mixed}\");"),
        )
        .unwrap();
        let stale = cli(
            &root,
            &[
                "task",
                "run",
                "dev",
                "--expect",
                proposal["digest"].as_str().unwrap(),
                "--",
                "--once",
                "--offline",
            ],
        );
        assert!(
            String::from_utf8_lossy(&stale.stderr).contains("E_TASK_STALE"),
            "{stale:?}"
        );
        assert!(!root.join("component/target").exists());
    }
}
