use serde_json::{Value, json};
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

fn diagnostic(out: &Output) -> String {
    assert!(!out.status.success(), "{out:?}");
    let report: Value = serde_json::from_slice(&out.stdout).unwrap();
    report["diagnostics"][0]["code"]
        .as_str()
        .unwrap()
        .to_owned()
}

fn pin(digit: &str) -> String {
    format!("sha256:{}", digit.repeat(64))
}

fn binding() -> Value {
    json!({
        "id": "review",
        "provider": "local:dag-check@1",
        "aliases": ["quick"],
        "recipe": {
            "plannerSha256": pin("a"),
            "graphDigest": pin("b"),
            "runtime": "bun",
            "inputs": ["package.json", "src"]
        }
    })
}

fn write_catalog(root: &Path, tasks: Value) {
    let catalog = json!({"version": 1, "tasks": tasks});
    fs::write(root.join("loop.tasks.json"), catalog.to_string()).unwrap();
}

fn workspace(source: &str) -> tempfile::TempDir {
    let work = tempfile::tempdir().unwrap();
    let root = work.path();
    fs::write(
        root.join("loop.config.ts"),
        "throw Error('discovery must leave configuration inert')",
    )
    .unwrap();
    fs::write(root.join("package.json"), "{}").unwrap();
    fs::create_dir(root.join("src")).unwrap();
    fs::write(root.join("src/data.ts"), source).unwrap();
    write_catalog(root, json!([binding()]));
    work
}

#[test]
fn two_workspaces_discover_the_same_recipe_and_alias_without_a_planner() {
    let first = workspace("export const data = 1");
    let second = workspace("export const data = 2");
    for work in [first, second] {
        let text = cli(work.path(), &["task", "list"]);
        assert!(text.status.success());
        assert!(String::from_utf8_lossy(&text.stdout).contains("quick -> review"));
        let out = cli(work.path(), &["task", "list", "--json"]);
        assert!(out.status.success(), "{out:?}");
        let catalog: Value = serde_json::from_slice(&out.stdout).unwrap();
        let tasks = catalog["tasks"].as_array().unwrap();
        for (id, alias_of) in [("review", None), ("quick", Some("review"))] {
            let mut matches = tasks.iter().filter(|task| task["id"] == id);
            let task = matches.next().unwrap();
            assert!(matches.next().is_none(), "duplicate {id}");
            assert_eq!(task["provider"], "local:dag-check@1");
            assert_eq!(task["recipe"], binding()["recipe"]);
            assert_eq!(task.get("aliasOf"), alias_of.map(Value::from).as_ref());
            assert_eq!(task["grants"], json!([]));
        }
    }
}

#[test]
fn planning_an_unrelated_task_still_validates_every_recipe_and_alias() {
    let work = workspace("export {}");
    let root = work.path();
    let plan = || cli(root, &["task", "plan", "explain", "--json"]);
    let explain = json!({"id": "explain", "provider": "local:manifest@1"});
    let mut plain = binding();
    plain.as_object_mut().unwrap().remove("aliases");
    write_catalog(root, json!([explain, plain]));
    let valid = plan();
    assert!(valid.status.success(), "{valid:?}");

    let reject = |bad: Value| {
        write_catalog(root, json!([explain, bad]));
        let out = plan();
        assert!(!out.status.success(), "accepted {bad}: {out:?}");
        assert!(diagnostic(&out).starts_with("E_TASK_"), "{bad}: {out:?}");
    };
    for aliases in [
        json!(["review"]),
        json!(["explain"]),
        json!(["quick", "quick"]),
        json!(["inspect"]),
        json!(["dev"]),
        json!(["run"]),
        json!(["build"]),
        json!(["bad/name"]),
    ] {
        let mut bad = binding();
        bad["aliases"] = aliases;
        reject(bad);
    }
    for (key, value) in [
        ("plannerSha256", json!(pin("A"))),
        ("graphDigest", json!("sha256:abcd")),
        ("inputs", json!([])),
        ("inputs", json!(["src", "../outside"])),
        ("inputs", json!(["/absolute"])),
        ("command", json!("bun test")),
    ] {
        let mut bad = plain.clone();
        bad["recipe"][key] = value;
        reject(bad);
    }
    let mut redirect = plain.clone();
    redirect["aliasOf"] = json!("explain");
    reject(redirect);
    let mut missing = plain.clone();
    missing["recipe"].as_object_mut().unwrap().remove("inputs");
    reject(missing);
    let mut wrong_provider = plain;
    wrong_provider["provider"] = json!("local:manifest@1");
    reject(wrong_provider);
    let mut legacy = binding();
    legacy.as_object_mut().unwrap().remove("recipe");
    reject(legacy);

    let mut other = binding();
    other["id"] = json!("other");
    write_catalog(root, json!([explain, binding(), other]));
    let collision = plan();
    assert_eq!(diagnostic(&collision), "E_TASK_COLLISION");
}

#[test]
fn alias_checks_the_operator_pin_before_opening_the_planner() {
    let work = workspace("export {}");
    let cache = tempfile::tempdir().unwrap();
    let out = cli(
        work.path(),
        &[
            "task",
            "plan",
            "quick",
            "--json",
            "--",
            "--planner",
            "missing.wasm",
            "--planner-sha256",
            &pin("c"),
            "--manifest",
            "missing.json",
            "--cache-dir",
            cache.path().to_str().unwrap(),
            "--js-runtime",
            "bun",
            "--changed",
            "src/data.ts",
        ],
    );
    assert_eq!(diagnostic(&out), "E_TASK_RECIPE");
}
