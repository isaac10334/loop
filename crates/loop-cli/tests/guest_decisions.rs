//! Relocate the executable and isolate all operator state from the checkout.
#[path = "support/echo.rs"]
mod echo;
#[path = "support/provider.rs"]
mod provider;
use serde_json::{Value, json};
use std::{fs, process::Command};

#[test]
fn relocated_guest_decisions() {
    let tmp = tempfile::tempdir().unwrap();
    let app = tmp.path().join("project");
    let user = tmp.path().join("operator");
    let exe = tmp
        .path()
        .join(format!("loop{}", std::env::consts::EXE_SUFFIX));
    fs::copy(env!("CARGO_BIN_EXE_loop"), &exe).unwrap();
    fs::create_dir(&app).unwrap();
    fs::create_dir(&user).unwrap();
    provider::write(&app);
    let run = |args: &[&str], status: &str| {
        let output = Command::new(&exe)
            .args(args)
            .current_dir(&app)
            .env_remove("CI")
            .env("LOCALAPPDATA", &user)
            .env("HOME", &user)
            .env("USERPROFILE", &user)
            .output()
            .unwrap();
        let v: Value = serde_json::from_slice(&output.stdout)
            .unwrap_or_else(|_| panic!("{args:?}: {output:?}"));
        assert_eq!(v["status"], status, "{args:?}: {v}");
        assert_eq!(v["schemaVersion"], 1);
        assert_eq!(
            output.status.success(),
            !matches!(status, "denied" | "unsupported" | "failed"),
            "{v}"
        );
        if !output.status.success() {
            assert!(v["repair"].is_string() && v["diagnostics"][0]["code"].is_string());
        }
        v
    };
    fs::write(
        app.join("echo.wasm"),
        echo::fixture("(list u8)", echo::ECHO, "", ""),
    )
    .unwrap();
    let review = run(
        &["ez", "echo.wasm", "--json", "--mode", "native", "--inspect"],
        "inspected",
    );
    assert_eq!(review["invoked"], false);
    let pin = review["digest"].as_str().unwrap();
    let result = run(
        &[
            "ez",
            "echo.wasm",
            "--json",
            "--mode",
            "native",
            "--expect",
            pin,
        ],
        "invoked",
    );
    assert_eq!(result["output"], "{}");
    assert_eq!(result["invoked"], true);
    assert_eq!(
        run(&["ez", "echo.wasm", "--json", "--expect", pin], "denied")["invoked"],
        false
    );
    assert_eq!(
        run(&["ez", "echo.wasm", "--json", "--deny"], "denied")["invoked"],
        false
    );
    assert_eq!(
        run(&["ez", "echo.wasm", "--json"], "failed")["invoked"],
        true
    );
    assert_eq!(
        run(&["ez", "app.wasm", "--json", "--allow-all"], "unsupported")["invoked"],
        false
    );
    fs::write(
        app.join("echo.wasm"),
        wat::parse_str("(component)").unwrap(),
    )
    .unwrap();
    run(&["ez", "echo.wasm", "--json"], "unsupported");
    let profile = "app.loop.toml";
    let scope = [profile, "--headless", "--lookup", "app:key=21"];
    let review = run(&["compose", profile], "inspected");
    let pin = review["sha256"].as_str().unwrap();
    run(
        &[
            "run",
            profile,
            "--json",
            "--headless",
            "--approve-plan",
            pin,
        ],
        "denied",
    );
    fs::write(app.join("loop.tasks.json"),r#"{"version":1,"tasks":[{"id":"preview","provider":"local:component@1","profile":"app.loop.toml"}]}"#).unwrap();
    let args = ["--json", "--", "--headless", "--approve-plan", pin];
    let plan = ["task", "plan", "preview"];
    let blocked = run(&[&plan[..], &args].concat(), "inspected");
    assert!(
        blocked["plan"]["unavailable"]
            .as_str()
            .unwrap()
            .contains("E_LOOKUP_GRANT")
    );
    let args = [&args[..], &["--lookup", "app:key=59"]].concat();
    let preview = run(&[&plan[..], &args].concat(), "inspected");
    assert!(preview["plan"]["unavailable"].is_null());
    let execute = |digest: &str, status: &str| {
        run(
            &[&["task", "run", "preview", "--expect", digest][..], &args].concat(),
            status,
        )
    };
    execute(blocked["digest"].as_str().unwrap(), "denied");
    let called = execute(preview["digest"].as_str().unwrap(), "invoked");
    assert_eq!(called["response"], json!([59, 0, 0, 0]));
    let failed = run(
        &[
            "run",
            profile,
            "--json",
            "--headless",
            "--approve-plan",
            pin,
            "--lookup",
            "app:other=21",
        ],
        "failed",
    );
    assert_eq!(failed["invoked"], true);
    assert!(
        failed["diagnostics"][0]["message"]
            .as_str()
            .unwrap()
            .contains("E_LOOKUP_DENIED")
    );
    let review = run(
        &[&["profile", "preview", "demo"][..], &scope].concat(),
        "inspected",
    );
    let token = review["approval"].as_str().unwrap();
    let approve = run(
        &[
            &["profile", "approve", "demo"][..],
            &scope,
            &["--approve", token],
        ]
        .concat(),
        "approved",
    );
    assert_eq!(approve["invoked"], false);
    let replay = ["run", "--named", "demo"];
    assert_eq!(run(&replay, "invoked")["response"], json!([21, 0, 0, 0]));
    fs::write(app.join("app.wasm"), b"tamper").unwrap();
    run(&replay, "denied");
    provider::write(&app);
    run(&["profile", "revoke", "demo"], "revoked");
    run(&replay, "denied");
}
