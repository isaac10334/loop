//! Public CLI, fresh project and independent reference outputs. No JS or sibling checkout.
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::Path,
    process::{Command, Output},
};

fn cli(root: &Path, args: &[&str]) -> Output {
    let cli =
        std::env::var_os("LOOP_TEST_BINARY").unwrap_or_else(|| env!("CARGO_BIN_EXE_loop").into());
    Command::new(cli)
        .current_dir(root)
        .env_remove("LOOP_HOST_SOURCE")
        .args(args)
        .output()
        .unwrap()
}
#[test]
fn typed_calls_reject_game_replay_before_opening_inputs() {
    let root = tempfile::tempdir().unwrap();
    for path in [".", "missing"] {
        let output = cli(
            root.path(),
            &[
                "run",
                path,
                "--headless",
                "--wit-input",
                "call.json",
                "--replay-interaction",
                "frames",
            ],
        );
        assert_eq!(output.status.code(), Some(2), "{output:?}");
        let error = String::from_utf8_lossy(&output.stderr);
        assert!(
            error.contains("--wit-input") && error.contains("--replay-interaction"),
            "{error}"
        );
    }
    assert_eq!(fs::read_dir(root.path()).unwrap().count(), 0);
}

fn ok(root: &Path, args: &[&str]) -> Output {
    let output = cli(root, args);
    assert!(output.status.success(), "{args:?}: {output:?}");
    output
}
fn denied(root: &Path, args: &[&str], code: &str) {
    let output = cli(root, args);
    assert!(
        !output.status.success() && String::from_utf8_lossy(&output.stderr).contains(code),
        "expected {code}: {args:?}: {output:?}"
    );
}
fn receipt(output: Output) -> Value {
    let envelope: Value = serde_json::from_slice(&output.stdout).unwrap();
    let receipt = &envelope["receipt"];
    assert_eq!(
        envelope["sha256"],
        format!("{:x}", Sha256::digest(serde_json::to_vec(receipt).unwrap()))
    );
    receipt.clone()
}
const MANIFEST: &str = r#"version = 1
name = "batch-check"
type = "component"
language = "rust"
source = "component"
host = "embedded"
bindings = "example:checks/validator@1.0.0"
grants = "none"
[runtime]
wit = "component/wit/contract.wit"
world = "validator"
max_fuel = 30000000
"#;
fn setup(dir: &Path, manifest: &str, wit: &str) {
    fs::create_dir_all(dir.join("component/wit")).unwrap();
    fs::write(dir.join("loop.toml"), manifest).unwrap();
    fs::write(dir.join("component/wit/contract.wit"), wit).unwrap();
}
const ORACLE: &[&str] = &[
    "oracle",
    "candidate.wasm",
    "--project",
    ".",
    "--cases",
    "cases.json",
    "--json",
];

#[test]
fn grant_free_oracle_validates_real_component_type_and_detects_mutant() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let wit =
        "package example:checks@1.0.0; world validator { export check: func(count: u32) -> u32; }";
    setup(root, MANIFEST, wit);
    let candidate = r#"(component
        (core module $m (func (export "check") (param i32) (result i32) local.get 0 i32.const 1 i32.add))
        (core instance $i (instantiate $m))
        (func (export "check") (param "count" u32) (result u32) (canon lift (core func $i "check"))))"#;
    let write =
        |text: &str| fs::write(root.join("candidate.wasm"), wat::parse_str(text).unwrap()).unwrap();
    write(candidate);
    let cases = json!([{"call":{"export":"check","args":{"count":41}},"expect":42}]);
    fs::write(root.join("cases.json"), cases.to_string()).unwrap();
    let first = ok(root, ORACLE);
    assert_eq!(first.stdout, ok(root, ORACLE).stdout);
    let report = receipt(first);
    assert_eq!(report["passed"], true);
    assert_eq!(report["source"]["trappedImports"], json!([]));
    assert_eq!(report["cases"][0]["observation"]["result"], 42);
    assert!(
        report["cases"][0]["observation"]["fuelUsed"]
            .as_u64()
            .unwrap()
            > 0
    );
    write(&candidate.replace("i32.const 1", "i32.const 2"));
    let mismatch = cli(root, ORACLE);
    assert!(!mismatch.status.success());
    assert_eq!(receipt(mismatch)["passed"], false);
    write(&candidate.replace("(component", r#"(component (import "ambient" (func))"#));
    denied(root, ORACLE, "E_WIT_GRANTS");
    write(candidate);
    setup(root, MANIFEST, &wit.replace("count: u32", "count: s32"));
    denied(root, ORACLE, "E_WIT_WORLD");
    for (manifest, error) in [
        (MANIFEST.replace("none", "read-write"), "E_WIT_GRANTS"),
        (MANIFEST.replace("@1.0.0", "@1.0.1"), "E_WIT_WORLD"),
        (MANIFEST.replace("component/wit/", "../"), "E_WIT_PATH"),
        (MANIFEST.replace("30000000", "0"), "E_WIT_FUEL"),
    ] {
        setup(root, &manifest, wit);
        denied(root, ORACLE, error);
    }
    setup(root, MANIFEST, wit);
    denied(
        root,
        &[ORACLE, &["--max-fuel", "30000001"]].concat(),
        "E_WIT_FUEL",
    );
    denied(root, &[ORACLE, &["--max-fuel", "1"]].concat(), "E_WIT_FUEL");
    assert_eq!(receipt(ok(root, ORACLE)), report);
    for invalid in [
        json!({"count":-1}),
        json!({"count":4294967296u64}),
        json!({"count":"41"}),
        json!({"count":41,"other":1}),
        json!({"other":41}),
    ] {
        let mut bad = cases.clone();
        bad[0]["call"]["args"] = invalid;
        fs::write(root.join("cases.json"), bad.to_string()).unwrap();
        denied(root, ORACLE, "E_WIT_INPUT");
    }
    fs::write(root.join("cases.json"), "[]").unwrap();
    denied(root, ORACLE, "E_WIT_CASES");
    denied(root, &["run", ".", "--headless"], "E_WIT_INPUT");
}

#[test]
fn oracle_distinguishes_adjacent_double_results() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    setup(
        root,
        MANIFEST,
        "package example:checks@1.0.0; world validator { export sample: func() -> f64; }",
    );
    let module = r#"(component
        (core module $m (func (export "sample") (result f64) f64.const 0x1.0000000000003p0))
        (core instance $i (instantiate $m))
        (func (export "sample") (result f64) (canon lift (core func $i "sample"))))"#;
    fs::write(root.join("candidate.wasm"), wat::parse_str(module).unwrap()).unwrap();
    let expected = r#"[{"call":{"export":"sample","args":{}},"expect":1.0000000000000007}]"#;
    fs::write(root.join("cases.json"), expected).unwrap();
    assert_eq!(receipt(ok(root, ORACLE))["passed"], true);
    fs::write(root.join("cases.json"), expected.replace('7', "9")).unwrap();
    denied(root, ORACLE, "E_WIT_MISMATCH");
}

#[test]
fn oracle_preserves_the_sign_of_zero() {
    for ty in ["f32", "f64"] {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        setup(
            root,
            MANIFEST,
            &format!(
                "package example:checks@1.0.0; world validator {{ export sample: func() -> {ty}; }}"
            ),
        );
        let module = format!(
            r#"(component
            (core module $m (func (export "sample") (result {ty}) {ty}.const -0.0))
            (core instance $i (instantiate $m))
            (func (export "sample") (result {ty}) (canon lift (core func $i "sample"))))"#
        );
        fs::write(root.join("candidate.wasm"), wat::parse_str(module).unwrap()).unwrap();
        let cases = r#"[{"call":{"export":"sample","args":{}},"expect":-0.0}]"#;
        fs::write(root.join("cases.json"), cases).unwrap();
        assert_eq!(receipt(ok(root, ORACLE))["passed"], true);
        fs::write(root.join("cases.json"), cases.replace("-0.0", "0.0")).unwrap();
        denied(root, ORACLE, "E_WIT_MISMATCH");
    }
}

#[test]
fn adapter_imports_are_never_authority() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let wit = "package example:checks@1.0.0; world validator { export identity: func(n: f32) -> f32; export attempt: func() -> u64; }";
    setup(root, MANIFEST, wit);
    let module = r#"(component
      (import "wasi:clocks/monotonic-clock@0.2.0" (instance $clock (export "now" (func (result u64)))))
      (core func $now (canon lower (func $clock "now")))
      (core module $m
        (import "" "now" (func $f (result i64)))
        (func (export "attempt") (result i64) call $f)
        (func (export "id") (param f32) (result f32) local.get 0))
      (core instance $i (instantiate $m (with "" (instance (export "now" (func $now))))))
      (func (export "identity") (param "n" f32) (result f32) (canon lift (core func $i "id")))
      (func (export "attempt") (result u64) (canon lift (core func $i "attempt"))))"#;
    fs::write(root.join("candidate.wasm"), wat::parse_str(module).unwrap()).unwrap();
    let cases = root.join("cases.json");
    fs::write(
        &cases,
        r#"[{"call":{"export":"identity","args":{"n":0.1}},"expect":0.1}]"#,
    )
    .unwrap();
    denied(root, ORACLE, "E_WIT_GRANTS");
    setup(root, &format!("{MANIFEST}wasi = \"trap\"\n"), wit);
    assert_eq!(receipt(ok(root, ORACLE))["passed"], true);
    fs::write(
        &cases,
        r#"[{"call":{"export":"attempt","args":{}},"expect":0}]"#,
    )
    .unwrap();
    denied(root, ORACLE, "wasi:clocks/monotonic-clock@0.2.0");
    for bad in [
        r#"[{"call":{"export":"identity","args":{"n":1,"n":2}},"expect":2}]"#,
        r#"[{"call":{"export":"identity","args":{"n":{"x":1,"x":1}}},"expect":2}]"#,
        r#"[{"call":{"export":"identity","args":{"n":1}},"expect":{"ok":1,"ok":2}}]"#,
    ] {
        fs::write(&cases, bad).unwrap();
        denied(root, ORACLE, "duplicate JSON key");
    }
}

#[test]
fn trap_imports_are_checked_before_initialization_and_post_return() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    setup(
        root,
        &format!("{MANIFEST}wasi = \"trap\"\n"),
        "package example:checks@1.0.0; world validator { export check: func() -> u32; }",
    );
    fs::write(
        root.join("cases.json"),
        r#"[{"call":{"export":"check","args":{}},"expect":7}]"#,
    )
    .unwrap();
    // The scalar export needs no transfer budget reduction of its own. Pass
    // only an empty list, so a missing guard would still be safe to exercise.
    let module = r#"(component
      (import "wasi:example/adapter@0.2.0" (instance $adapter
        (export "write" (func (param "data" (list (tuple u8 u8)))))))
      (core module $mem (memory (export "memory") 1))
      (core instance $memory (instantiate $mem))
      (alias core export $memory "memory" (core memory $bytes))
      (core func $write (canon lower (func $adapter "write") (memory $bytes)))
      (core module $m
        (import "" "write" (func $write (param i32 i32)))
        (func $deny i32.const 0 i32.const 0 call $write)
        (func (export "check") (result i32) i32.const 7)
        (func (export "post") (param i32) call $deny))
      (core instance $i (instantiate $m (with "" (instance (export "write" (func $write))))))
      (alias core export $i "post" (core func $post))
      (func (export "check") (result u32)
        (canon lift (core func $i "check") (post-return $post))))"#;
    let write = |text: &str| {
        fs::write(root.join("candidate.wasm"), wat::parse_str(text).unwrap()).unwrap();
    };
    let start = module.replace("(func $deny ", "(start $deny) (func $deny ");
    let unused = module.replace("(param i32) call $deny", "(param i32)");
    for text in [module, &start, &unused] {
        write(text);
        denied(root, ORACLE, "E_WIT_BUDGET: compound trap import");
    }
    // A byte list remains linkable, but cleanup still has no WASI authority.
    // Wasmtime may reject leaving the instance before entering the stub.
    write(&unused.replace("(tuple u8 u8)", "u8"));
    assert_eq!(receipt(ok(root, ORACLE))["passed"], true);
    write(&module.replace("(tuple u8 u8)", "u8"));
    denied(root, ORACLE, "E_WIT_TRAP");
}

const PROJECT_WIT: &str = r#"package example:checks@1.0.0;
interface batches {
    record batch { label: string, octets: list<u8>, limit: option<u32> }
    enum failure { too-large, unnamed }
    record summary { label: string, digest: list<u8>, invocation: u32 }
    verify: func(input: batch) -> result<summary, failure>;
    try-clock: func() -> u64;
}
world validator { export batches; }
"#;
const GUEST: &str = r#"wit_bindgen::generate!({ world: "validator" });
use exports::example::checks::batches::{Batch,Failure,Guest,Summary};
use sha2::{Digest,Sha256};
use std::cell::Cell;
thread_local!{static COUNT:Cell<u32>=const{Cell::new(0)};}
struct Validator;
impl Guest for Validator {
    fn verify(input:Batch)->Result<Summary,Failure>{
        let invocation=COUNT.with(|c|{c.set(c.get()+1);c.get()});
        if input.label.is_empty() {return Err(Failure::Unnamed);}
        if input.limit.is_some_and(|n|input.octets.len()>n as usize){return Err(Failure::TooLarge);}
        Ok(Summary{label:input.label, digest:Sha256::digest(input.octets).to_vec(), invocation})
    }
    fn try_clock()->u64{std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs()}
}
export!(Validator);
"#;

#[test]
#[ignore = "requires pinned Rust WASI target and offline Cargo dependency cache"]
fn external_rust_world_offline_replay() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let manifest = format!("{MANIFEST}wasi = \"trap\"\n");
    setup(root, &manifest, PROJECT_WIT);
    fs::create_dir(root.join("component/src")).unwrap();
    fs::write(root.join("component/src/lib.rs"), GUEST).unwrap();
    fs::write(
        root.join("component/Cargo.toml"),
        r#"[workspace]
[package]
name="batch-check"
version="1.0.0"
edition="2024"
[lib]
crate-type=["cdylib"]
[dependencies]
wit-bindgen="=0.61.1"
sha2="=0.10.9"
"#,
    )
    .unwrap();
    let status = Command::new("cargo")
        .current_dir(root.join("component"))
        .env("RUSTUP_TOOLCHAIN", "1.98.0")
        .env("RUSTUP_AUTO_INSTALL", "0")
        .args(["generate-lockfile", "--offline"])
        .status()
        .unwrap();
    assert!(status.success());
    ok(root, &["build", ".", "--offline"]);
    let component = root.join("component/target/wasm32-wasip2/debug/batch_check.wasm");
    fs::copy(&component, root.join("candidate.wasm")).unwrap();
    let call = json!({"export":"example:checks/batches@1.0.0#verify","args":{"input":{"label":"café","octets":[97,98,99],"limit":{"some":3}}}});
    let expected =
        json!({"ok":{"label":"café","digest":Sha256::digest(b"abc").to_vec(),"invocation":1}});
    fs::write(root.join("call.json"), call.to_string()).unwrap();
    let args = &[
        "run",
        ".",
        "--headless",
        "--offline",
        "--wit-input",
        "call.json",
        "--json",
    ][..];
    let first = ok(root, args);
    assert_eq!(first.stdout, ok(root, args).stdout);
    let report = receipt(first);
    assert_eq!(report["observation"]["result"], expected);
    assert_eq!(
        report["source"]["componentSha256"],
        format!("{:x}", Sha256::digest(fs::read(component).unwrap()))
    );
    assert!(
        !report["source"]["trappedImports"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    denied(root, &[args, &["--max-fuel", "10"]].concat(), "E_WIT_FUEL");
    let mut too_big = call.clone();
    too_big["args"]["input"]["limit"] = json!({"some":2});
    let cases = json!([{"call":call,"expect":expected},{"call":too_big,"expect":{"err":"too-large"}},{"call":call,"expect":expected}]);
    fs::write(root.join("cases.json"), cases.to_string()).unwrap();
    let oracle = ok(root, &[ORACLE, &["--out", "passed.json"]].concat());
    assert_eq!(oracle.stdout, ok(root, ORACLE).stdout);
    assert_eq!(receipt(oracle)["passed"], true);
    denied(
        root,
        &[ORACLE, &["--out", "passed.json"]].concat(),
        "E_WIT_OUTPUT",
    );
    let clock = json!({"export":"example:checks/batches@1.0.0#try-clock","args":{}});
    fs::write(root.join("call.json"), clock.to_string()).unwrap();
    denied(root, args, "E_WIT_TRAP");
    setup(root, MANIFEST, PROJECT_WIT);
    denied(root, ORACLE, "E_WIT_GRANTS");
    setup(root, &manifest, PROJECT_WIT);
    assert_eq!(receipt(ok(root, ORACLE))["passed"], true);
    let cargo = root.join("component/Cargo.toml");
    let before = fs::read_to_string(&cargo).unwrap();
    fs::write(
        &cargo,
        before.replace("[lib]", "[lib]\nname=\"changed_name\""),
    )
    .unwrap();
    fs::write(root.join("call.json"), call.to_string()).unwrap();
    denied(root, args, "E_WIT_ARTIFACT");
    fs::write(&cargo, before).unwrap();
    assert_eq!(receipt(ok(root, args))["observation"]["result"], expected);
}
