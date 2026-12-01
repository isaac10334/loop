use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::Path,
    process::{Command, Output},
};

fn fixture(params: &str, entry: &str, start: &str, imports: &str) -> Vec<u8> {
    wat::parse_str(format!(
        r#"(component
        {imports}
        (core module $implementation
            (memory (export "memory") 1)
            (func (export "realloc") (param i32 i32 i32 i32) (result i32) i32.const 16)
            (func (export "invoke") (param i32 i32) (result i32) {entry})
            {start})
        (core instance $instance (instantiate $implementation))
        (func (export "invoke-v1") (param "request" {params}) (result (list u8))
            (canon lift (core func $instance "invoke")
                (memory $instance "memory") (realloc (func $instance "realloc")))))"#
    ))
    .unwrap()
}

const ECHO: &str =
    "i32.const 0 local.get 0 i32.store i32.const 4 local.get 1 i32.store i32.const 0";

fn run(root: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_loop"))
        .current_dir(root)
        .env_remove("LOOP_BUN")
        .env("PATH", "")
        .args(["plugin", "--store", "plugins"])
        .args(args)
        .output()
        .unwrap()
}

fn put(root: &Path, bytes: &[u8]) -> String {
    fs::write(root.join("input.wasm"), bytes).unwrap();
    format!("{:x}", Sha256::digest(bytes))
}

fn install(root: &Path, pin: &str) -> Output {
    run(root, &["install", "input.wasm", "--sha256", pin])
}

fn assert_failed(output: Output, message: &str) {
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains(message), "{stderr}");
}

fn assert_ok(output: Output) -> Value {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

#[test]
fn install_verify_and_run_without_bun_and_detect_tampering() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let bytes = fixture("(list u8)", ECHO, "", "");
    let pin = put(root, &bytes);
    assert_failed(install(root, &"0".repeat(64)), "E_PLUGIN_DIGEST");
    assert_eq!(assert_ok(install(root, &pin))["sha256"], pin);
    assert_ok(install(root, &pin));
    fs::remove_file(root.join("input.wasm")).unwrap();
    assert_eq!(
        assert_ok(run(root, &["verify", &pin]))["operation"],
        "verify"
    );
    assert_eq!(
        assert_ok(run(root, &["run", &pin, "--input", "loop"]))["outputBase64"],
        "bG9vcA=="
    );
    assert_eq!(
        assert_ok(run(root, &["run", &pin, "--input=-text"]))["outputBase64"],
        "LXRleHQ="
    );
    fs::write(
        root.join("plugins").join(format!("{pin}.wasm")),
        b"tampered",
    )
    .unwrap();
    assert_failed(run(root, &["run", &pin]), "E_PLUGIN_DIGEST");
    put(root, &bytes);
    assert_failed(install(root, &pin), "E_PLUGIN_DIGEST");
}

#[test]
fn rejects_imports_wrong_abi_and_unbounded_invocations() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let pin = put(
        root,
        &fixture("(list u8)", ECHO, "", r#"(import "ungranted" (func))"#),
    );
    assert_failed(install(root, &pin), "E_PLUGIN_IMPORTS");
    let pin = put(root, &fixture("string", ECHO, "", ""));
    assert_failed(install(root, &pin), "E_PLUGIN_ABI");
    assert!(!root.join("plugins").exists());

    for (body, start, reason) in [
        (
            ECHO,
            "(func $start unreachable) (start $start)",
            "unreachable",
        ),
        ("(loop $busy br $busy) unreachable", "", "fuel"),
        (
            "i32.const 4 i32.const 16385 i32.store i32.const 0",
            "",
            "output exceeds",
        ),
    ] {
        let pin = put(root, &fixture("(list u8)", body, start, ""));
        assert_ok(install(root, &pin));
        assert_ok(run(root, &["verify", &pin]));
        assert_failed(run(root, &["run", &pin]), reason);
    }
}
