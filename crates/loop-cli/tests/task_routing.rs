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
fn toml_dev_names_missing_watch_provider_not_config_trust() {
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
        }
        let out = cli(&root, &["dev"]);
        let message = String::from_utf8_lossy(&out.stderr);
        assert!(!out.status.success());
        assert!(
            message.contains("local:toml-watch")
                && message.contains("loop run")
                && !message.contains("E_CONFIG_TRUST"),
            "{message}"
        );
    }
}
