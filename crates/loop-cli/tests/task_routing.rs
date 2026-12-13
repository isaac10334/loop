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
