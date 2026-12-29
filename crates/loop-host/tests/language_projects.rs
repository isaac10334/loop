//! Opt-in native proof. Only the test harness sees executable locations.
use loop_host::language_tasks::discover;
use std::{collections::BTreeMap, env, fs, path::PathBuf, process::Command};

fn local_path(key: &str) -> PathBuf {
    let path = PathBuf::from(env::var_os(key).unwrap_or_else(|| panic!("set {key}")));
    assert!(path.is_absolute(), "{key} must be absolute");
    path
}

fn compiler(tool: &str) -> Command {
    match tool {
        "cargo" => Command::new(local_path("LOOP_CARGO")),
        "moon" => {
            let home = local_path("LOOP_MOON_HOME");
            let mut cmd = Command::new(
                home.join("bin/moon")
                    .with_extension(env::consts::EXE_EXTENSION),
            );
            cmd.env("MOON_HOME", home);
            cmd
        }
        "tsc" => {
            let mut cmd = Command::new(local_path("LOOP_NODE"));
            cmd.arg(local_path("LOOP_TSC_JS"));
            cmd
        }
        _ => panic!("unexpected tool {tool}"),
    }
}

fn check_project(target: &str, manifests: &[(&str, &str)], source: &str, program: &str) {
    let root = tempfile::tempdir().unwrap();
    let mut files: BTreeMap<String, String> = manifests
        .iter()
        .map(|&(path, text)| (path.into(), text.into()))
        .collect();
    for (value, valid) in [("42", true), ("\"bad\"", false)] {
        files.insert(source.into(), program.replace("VALUE", value));
        let project = discover(&files, target).unwrap();
        let [id] = project.plan.order.as_slice() else {
            panic!("expected one check task");
        };
        let node = &project.plan.tasks[id];
        assert!(project.dependencies.iter().any(|e| e.alias == "values"));
        assert!(!node.network_allowed);
        assert!(node.inputs.iter().any(|path| path == source));
        for (path, text) in &files {
            let file = root.path().join(path);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, text).unwrap();
        }
        let output = compiler(&node.tool_id)
            .current_dir(root.path().join(&node.working_dir))
            .args(&node.args)
            .output()
            .unwrap();
        let log = format!(
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(output.status.success(), valid, "{target}: {log}");
        if !valid {
            assert!(
                project
                    .diagnostics(&log, root.path().to_str().unwrap())
                    .iter()
                    .any(|d| { d.path == source && d.line == 2 && d.column > 0 }),
                "{target}: unmapped diagnostic in {log}"
            );
        }
    }
}

#[test]
#[ignore = "requires approved local Cargo, MoonBit, Node and TypeScript paths"]
fn check_real_language_projects() {
    check_project(
        "host",
        &[
            (
                "Cargo.toml",
                "[package]\nname='answer'\nversion='0.1.0'\nedition='2021'\n[dependencies]\nvalues={package='data',path='data'}",
            ),
            (
                "data/Cargo.toml",
                "[package]\nname='data'\nversion='0.1.0'\nedition='2021'",
            ),
            ("data/src/lib.rs", "pub const BASE:i32 = 1;"),
            (
                "Cargo.lock",
                "version = 4\n[[package]]\nname='answer'\nversion='0.1.0'\ndependencies=['data']\n[[package]]\nname='data'\nversion='0.1.0'\n",
            ),
        ],
        "src/lib.rs",
        "pub fn answer() -> i32 {\n    values::BASE + VALUE\n}\n",
    );
    check_project(
        "wasm",
        &[
            ("moon.mod", r#"name = "example/answer""#),
            ("moon.pkg", r#"import { "example/answer/data" @values, }"#),
            ("data/moon.pkg", ""),
            ("data/generated.mbt", "pub fn base() -> Int { 1 }"),
        ],
        "answer.mbt",
        "pub fn answer() -> Int {\n  @values.base() + VALUE\n}\n",
    );
    check_project(
        "ES2022",
        &[
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"target":"ES2022", "paths":{"values":["./data.ts"]}},"files":["answer.ts"]}"#,
            ),
            ("data.ts", "export { base } from './generated';"),
            ("generated.ts", "export const base = 1;"),
        ],
        "answer.ts",
        "import { base } from 'values';\nexport const answer: number = base + VALUE;\n",
    );
}

#[test]
fn discovery_tracks_transitive_generated_lock_and_hidden_inputs_without_running_hooks() {
    use loop_host::{core::task_dag::compute_task_cache_key, dag_host::hash_task_inputs};
    let dir = tempfile::tempdir().unwrap();
    let files: BTreeMap<String, String> = [
        ("Cargo.toml", "[package]\nname='root'\nversion='0.1.0'\n[dependencies]\nmid={path='mid'}"),
        ("src/lib.rs", "pub use mid::answer;"),
        ("mid/Cargo.toml", "[package]\nname='mid'\nversion='0.1.0'\n[dependencies]\nanswer={package='leaf',path='../leaf'}"),
        ("mid/src/lib.rs", "pub use answer::answer;"),
        ("leaf/Cargo.toml", "[package]\nname='leaf'\nversion='0.1.0'"),
        ("leaf/src/lib.rs", "include!(\"generated.rs\");"),
        ("leaf/src/generated.rs", "pub fn answer() -> i32 { 42 }"),
        ("Cargo.lock", "version = 4"),
        (".settings", "1"),
        ("build.rs", r#"fn main() { std::fs::write("ran","yes").unwrap(); panic!() }"#),
    ].into_iter().map(|(k,v)|(k.into(),v.into())).collect();
    let identity = |files: &BTreeMap<String, String>| {
        for (path, text) in files {
            let dest = dir.path().join(path);
            fs::create_dir_all(dest.parent().unwrap()).unwrap();
            fs::write(dest, text).unwrap();
        }
        let result = discover(files, "").unwrap();
        assert!(!dir.path().join("ran").exists());
        assert_eq!(result.target, "host");
        assert_eq!(result.locks, ["Cargo.lock"]);
        assert_eq!(result.generated, ["leaf/src/generated.rs"]);
        assert!(
            result
                .dependencies
                .iter()
                .any(|edge| edge.manifest == "mid/Cargo.toml"
                    && edge.alias == "answer"
                    && edge.input == "leaf/Cargo.toml")
        );
        let node = &result.plan.tasks["cargo-check"];
        let inputs = hash_task_inputs(dir.path(), &node.inputs).unwrap();
        let key = compute_task_cache_key(
            node,
            &loop_host::core::workspace::content_digest("pin"),
            &inputs,
            &BTreeMap::new(),
        )
        .unwrap();
        (result.source_digest, key)
    };
    let original = identity(&files);
    for path in [
        "leaf/src/lib.rs",
        "leaf/src/generated.rs",
        "Cargo.lock",
        ".settings",
    ] {
        let mut changed = files.clone();
        changed.get_mut(path).unwrap().push('\n');
        let next = identity(&changed);
        assert_ne!(original.0, next.0, "{path}");
        assert_ne!(original.1, next.1, "{path}");
    }
    assert_eq!(identity(&files), original);
    let mut missing = files.clone();
    missing.remove("leaf/Cargo.toml");
    assert!(discover(&missing, "host").is_err());
    assert!(discover(&files, "unknown").is_err());
    for path in [".cargo/config", ".cargo/config.toml"] {
        let mut changed = files.clone();
        changed.insert(
            path.into(),
            "[build]\ntarget='wasm32-unknown-unknown'".into(),
        );
        assert!(discover(&changed, "host").is_err());
    }
    let mut missing = files.clone();
    missing.insert("src/main.rs".into(), "fn main() {}".into());
    missing
        .get_mut("Cargo.toml")
        .unwrap()
        .push_str("\n[lib]\npath='missing.rs'");
    assert!(discover(&missing, "host").is_err());
}

#[test]
fn strict_discovery_and_diagnostic_boundaries() {
    let mut files=BTreeMap::from([
        ("tsconfig.json".into(),r#"{"compilerOptions":{"target":"es2022", "paths":{"alias":["./generated.ts"]}},"files":["main.ts"]}"#.into()),
        ("main.ts".into(),"throw Error('must never execute')".into()),
        ("generated.ts".into(),"export const x = 1".into()),
    ]);
    let result = discover(&files, "").unwrap();
    assert_eq!(result.target, "ES2022");
    assert_eq!(result.generated, ["generated.ts"]);
    assert_eq!(result.dependencies.first().unwrap().alias, "alias");
    assert!(discover(&files, "ES2023").is_err());
    let diagnostics=result.diagnostics("C:\\other\\main.ts(1,1): error\nmain.ts(0,1): error\nC:\\app\\generated.ts(1,5): error TS123: text", "C:/app");
    assert_eq!(diagnostics.len(), 1);
    assert_eq!(diagnostics[0].path, "generated.ts");
    assert_eq!(diagnostics[0].column, 5);
    for extra in [
        serde_json::json!({"include":["../outside/*.ts"]}),
        serde_json::json!({"compilerOptions":{"target":"ES2022","noCheck":true}}),
        serde_json::json!({"compilerOptions":{"target":"ES2022","incremental":true,"tsBuildInfoFile":"../x"}}),
    ] {
        let mut invalid = files.clone();
        let mut config: serde_json::Value = serde_json::from_str(&files["tsconfig.json"]).unwrap();
        config
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        invalid.insert("tsconfig.json".into(), config.to_string());
        assert!(discover(&invalid, "").is_err(), "{config}");
    }
    files.remove("generated.ts");
    assert!(discover(&files, "").is_err());
    files.insert(
        "tsconfig.json".into(),
        r#"{"files":[],"files":["main.ts"]}"#.into(),
    );
    assert!(discover(&files, "").is_err());
    let mut files = BTreeMap::from([
        ("moon.mod".into(), "name = \"example/app\"".into()),
        (
            "moon.pkg".into(),
            "import { \"example/app/lib\" @util, }".into(),
        ),
        ("main.mbt".into(), "fn main { }".into()),
    ]);
    assert!(discover(&files, "wasm").is_err());
    files.insert("lib/moon.pkg".into(), String::new());
    files.insert(
        "lib/generated.mbt".into(),
        "pub fn value() -> Int { 1 }".into(),
    );
    let project = discover(&files, "wasm").unwrap();
    assert_eq!(project.dependencies.first().unwrap().alias, "util");
    assert!(discover(&files, "native").is_err());
    files.insert("Cargo.toml".into(), String::new());
    assert!(discover(&files, "").is_err());
}
