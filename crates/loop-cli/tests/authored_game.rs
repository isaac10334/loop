//! External CLI proof, not an in-process host mock. Requires Rust 1.98.0,
//! wasm32-wasip2 and the starter's locked Cargo dependencies cached offline.
//! Run: cargo test -p loop-cli --test authored_game -- --ignored --nocapture
//! Set LOOP_TEST_BINARY to test a relocated CLI; native smoke is separately opt-in.
use serde_json::Value;
use std::{
    fs,
    path::Path,
    process::{Command, Output},
};

fn command(root: &Path) -> Command {
    let mut command = Command::new(
        std::env::var_os("LOOP_TEST_BINARY").unwrap_or_else(|| env!("CARGO_BIN_EXE_loop").into()),
    );
    command.current_dir(root).env_remove("LOOP_HOST_SOURCE");
    command
}

fn cli(root: &Path, args: &[&str]) -> Output {
    command(root).args(args).output().unwrap()
}

fn ok(output: Output) -> Output {
    assert!(output.status.success(), "{output:?}");
    output
}

fn json(root: &Path, args: &[&str]) -> Value {
    serde_json::from_slice(&ok(cli(root, args)).stdout).unwrap()
}

fn denied(root: &Path, args: &[&str], code: &str) {
    let output = cli(root, args);
    assert!(
        !output.status.success() && output.stdout.is_empty(),
        "{output:?}"
    );
    assert!(
        String::from_utf8_lossy(&output.stderr).contains(code),
        "expected {code}: {output:?}"
    );
}

fn fixture() -> tempfile::TempDir {
    let work = tempfile::tempdir().unwrap();
    ok(cli(
        work.path(),
        &[
            "create",
            "authored-game",
            "--template",
            "game",
            "--language",
            "rust",
            "--yes",
        ],
    ));
    let root = work.path().join("authored-game");
    let manifest = root.join("loop.toml");
    let original = fs::read_to_string(&manifest).unwrap();
    assert!(original.contains("loopkit:game/game-app@0.1.0"));
    fs::write(
        manifest,
        original.replace(
            "loopkit:game/game-app@0.1.0",
            "loopkit:game/authored-game@0.1.0",
        ),
    )
    .unwrap();
    // Exercise the shipped WIT, never replace it with a checkout-specific copy.
    assert_eq!(
        fs::read(root.join("component/wit/game.wit")).unwrap(),
        include_bytes!("../../../contracts/game/wit/game.wit")
    );
    fs::write(
        root.join("component/src/lib.rs"),
        include_str!("../../../tests/fixtures/authored-game/lib.rs"),
    )
    .unwrap();
    for (name, trace) in [
        ("empty", "[]"),
        ("edit", r#"[{"nudgeMarker":125}]"#),
        ("stale", r#"[{"nudgeMarker":125},{"adjustSpeed":-1}]"#),
        ("invalid", r#"[{"adjustSpeed":-2}]"#),
        ("oversized", r#"[{"adjustSpeed":-3}]"#),
        ("exhaust", r#"[{"adjustSpeed":-4}]"#),
        ("bad-hud", r#"[{"adjustSpeed":-5}]"#),
        ("spin-step", r#"[{"adjustSpeed":-6}]"#),
        ("heavy", r#"[{"adjustSpeed":-7}]"#),
        ("heavy-render", r#"[{"adjustSpeed":-8}]"#),
        (
            "mixed",
            r#"[{"advance":0},{"adjustSpeed":-7},{"advance":0}]"#,
        ),
    ] {
        fs::write(root.join(format!("assets/{name}.json")), trace).unwrap();
    }
    work
}

#[test]
fn game_dispatch_rejects_unsupported_hosts_and_bad_manifests_before_execution() {
    let work = fixture();
    for host in ["generated", "user"] {
        denied(
            work.path(),
            &[
                "create",
                "bad",
                "--template",
                "game",
                "--host",
                host,
                "--yes",
            ],
            "E_CONFIG_FLAGS",
        );
        assert!(!work.path().join("bad").exists());
    }
    let root = work.path().join("authored-game");
    for args in [
        &["build", ".", "--target", "ignored"][..],
        &["run", ".", "--profile", "ignored"],
        &["task", "plan", "build", "--", "--target", "ignored"],
        &["task", "run", "run", "--", "--profile", "ignored"],
    ] {
        denied(&root, args, "E_CONFIG_FLAGS");
    }
    let path = root.join("loop.toml");
    let original = fs::read_to_string(&path).unwrap();
    fs::write(&path, original.replace("embedded", "generated")).unwrap();
    for args in [
        &["inspect", "."][..],
        &["task", "list"],
        &["task", "plan", "build"],
        &["task", "run", "run"],
        &["build", "."],
        &["run", "."],
    ] {
        denied(&root, args, "E_GAME_HOST");
    }
    let report = cli(&root, &["inspect", ".", "--json"]);
    assert!(!report.status.success());
    assert_eq!(
        serde_json::from_slice::<Value>(&report.stdout).unwrap()["status"],
        "failed"
    );
    assert!(!root.join(".loop").exists());
}

fn replay(root: &Path, trace: &str, extra: &[&str]) -> Value {
    let receipt = json(
        root,
        &[
            &[
                "run",
                ".",
                "--headless",
                "--offline",
                "--approve-tools",
                "--scope",
                "authored",
                "--trace",
                trace,
            ][..],
            extra,
        ]
        .concat(),
    );
    // The named instance's stop receipt is replaced by the next run.
    stopped(&receipt);
    receipt
}

fn authored(receipt: &Value) -> &Value {
    let scene = &receipt["authoredScene"];
    let hash = scene["meshSha256"].as_str().expect("authored mesh digest");
    assert_eq!(hash.len(), 64);
    assert!(hash.bytes().all(|b| b.is_ascii_hexdigit()));
    assert!(scene["revision"].is_u64());
    scene
}

fn stopped(receipt: &Value) {
    let path = receipt["stopReceipt"].as_str().expect("stop receipt path");
    let stop: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    assert_eq!(stop["instance"], receipt["instance"]);
    assert_eq!(stop["epoch"], receipt["epoch"]);
}

#[test]
#[ignore = "external Rust guest build; needs pinned toolchain, WASI target and offline Cargo cache"]
fn authored_edit_replay_and_scoped_restart() {
    let work = fixture();
    let root = work.path().join("authored-game");
    let before = replay(
        &root,
        "assets/empty.json",
        &["--save-checkpoint", "before.json"],
    );
    let edited = replay(
        &root,
        "assets/edit.json",
        &["--save-checkpoint", "edited.json"],
    );
    assert_eq!(authored(&before)["revision"], 1);
    assert_eq!(authored(&edited)["revision"], 126);
    assert_ne!(
        authored(&before)["meshSha256"],
        authored(&edited)["meshSha256"]
    );
    assert_eq!(before["componentSha256"], edited["componentSha256"]);

    let resumed = replay(&root, "assets/edit.json", &["--checkpoint", "before.json"]);
    let restarted = replay(&root, "assets/empty.json", &["--checkpoint", "edited.json"]);
    let repeated = replay(&root, "assets/edit.json", &[]);
    for receipt in [&resumed, &restarted, &repeated] {
        assert_eq!(authored(receipt), authored(&edited));
        assert_eq!(receipt["stateSha256"], edited["stateSha256"]);
        assert_eq!(receipt["scene"], edited["scene"]);
    }
    let args = [
        "run",
        ".",
        "--headless",
        "--offline",
        "--approve-tools",
        "--trace",
        "assets/empty.json",
    ];
    denied(
        &root,
        &[
            &args[..],
            &["--scope", "other", "--checkpoint", "edited.json"],
        ]
        .concat(),
        "E_CHECKPOINT_SCOPE",
    );
    denied(
        &root,
        &[
            &args[..],
            &["--scope", "authored", "--save-checkpoint", "edited.json"],
        ]
        .concat(),
        "E_CHECKPOINT_EXISTS",
    );
    // The host must validate guest output, not silently retain or draw bad geometry.
    for (trace, code) in [
        ("assets/stale.json", "E_SCENE_REVISION"),
        ("assets/invalid.json", "E_SCENE_INDEX"),
        ("assets/oversized.json", "E_SCENE_BUDGET"),
        ("assets/exhaust.json", "fuel"),
        ("assets/spin-step.json", "fuel"),
        ("assets/heavy-render.json", "fuel"),
        ("assets/bad-hud.json", "E_HUD_JSON"),
    ] {
        let started = std::time::Instant::now();
        denied(
            &root,
            &[
                "run",
                ".",
                "--headless",
                "--offline",
                "--approve-tools",
                "--scope",
                "authored",
                "--trace",
                trace,
                "--save-checkpoint",
                "rejected.json",
            ],
            code,
        );
        eprintln!("{trace} rejected in {:?}", started.elapsed());
        assert!(!root.join("rejected.json").exists());
        assert!(
            !root
                .join(".loop/instances/headless/headless/active.lock")
                .exists()
        );
        let stop: Value = serde_json::from_slice(
            &fs::read(root.join(".loop/receipts/stop-headless.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(stop["stoppedBy"], "aborted");
    }
    let started = std::time::Instant::now();
    let heavy = replay(&root, "assets/heavy.json", &[]);
    let peak = heavy["peakStepFuel"].as_u64().unwrap();
    eprintln!(
        "heavy simulation {peak} fuel in {:?} including CLI startup",
        started.elapsed()
    );
    assert!((500_000_001..=8_000_000_000).contains(&peak));
    assert_eq!(before["peakStepFuel"], 0);
    assert_eq!(
        replay(&root, "assets/mixed.json", &[])["peakStepFuel"],
        peak
    );
    interrupt_replay(&root);
    let recovered = replay(&root, "assets/edit.json", &["--checkpoint", "before.json"]);
    assert_eq!(authored(&recovered), authored(&edited));
    assert_eq!(recovered["stateSha256"], edited["stateSha256"]);
    let repeated = replay(&root, "assets/heavy.json", &[]);
    assert_eq!(repeated["stateSha256"], heavy["stateSha256"]);
    assert_eq!(repeated["peakStepFuel"], peak);
}

fn interrupt_replay(root: &Path) {
    use std::{
        process::Stdio,
        time::{Duration, Instant},
    };
    let long = vec![serde_json::json!({"adjustSpeed": -7}); 64];
    fs::write(
        root.join("assets/long.json"),
        serde_json::to_vec(&long).unwrap(),
    )
    .unwrap();
    let mut run = command(root)
        .args([
            "run",
            ".",
            "--offline",
            "--headless",
            "--instance",
            "cancel",
            "--scope",
            "authored",
            "--trace",
            "assets/long.json",
            "--save-checkpoint",
            "interrupted.json",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let dir = root.join(".loop/instances/headless/cancel");
    let lock = dir.join("active.lock");
    let started = Instant::now();
    let epoch = loop {
        if let Ok(epoch) = fs::read_to_string(&lock)
            && epoch.starts_with("e-")
            && let Ok(bytes) = fs::read(dir.join(&epoch).join("launch.json"))
            && let Ok(launch) = serde_json::from_slice::<Value>(&bytes)
            && launch["pid"] == run.id()
            && launch["state"] == "active"
        {
            break epoch;
        }
        if run.try_wait().unwrap().is_some() || started.elapsed() > Duration::from_secs(60) {
            let _ = run.kill();
            panic!("no live epoch: {:?}", run.wait_with_output().unwrap());
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    let requested = Instant::now();
    let stop = cli(root, &["stop", "cancel", "--root", ".", "--json"]);
    if !stop.status.success() {
        let _ = run.kill();
    }
    let output = run.wait_with_output().unwrap();
    eprintln!(
        "stop acknowledged and process exited in {:?}",
        requested.elapsed()
    );
    ok(stop);
    assert!(
        !output.status.success() && output.stdout.is_empty(),
        "{output:?}"
    );
    assert!(
        String::from_utf8_lossy(&output.stderr).contains("E_REPLAY_INTERRUPTED"),
        "{output:?}"
    );
    assert!(!lock.exists());
    assert!(!root.join("interrupted.json").exists());
    let stop: Value =
        serde_json::from_slice(&fs::read(root.join(".loop/receipts/stop-cancel.json")).unwrap())
            .unwrap();
    assert_eq!(stop["epoch"], epoch);
    assert_eq!(stop["stoppedBy"], "loop-stop");
}

#[cfg(windows)]
#[test]
#[ignore = "opt-in real Windows GPU/window lifecycle and screenshot; requires offline Rust guest cache"]
fn authored_native_smoke() {
    let work = fixture();
    let root = work.path().join("authored-game");
    let initial = replay(&root, "assets/empty.json", &[]);
    let edited = replay(
        &root,
        "assets/edit.json",
        &["--save-checkpoint", "edited.json"],
    );
    let capture = |trace: &str, png: &str, extra: &[&str], expected: &Value| {
        let args = [
            "run",
            ".",
            "--offline",
            "--smoke",
            "--scope",
            "authored",
            "--trace",
            trace,
            "--screenshot",
            png,
        ];
        let receipt = json(&root, &[&args[..], extra].concat());
        assert_eq!(receipt["mode"], "native");
        assert_eq!(receipt["stoppedBy"], "smoke-complete");
        assert_eq!(receipt["screenshotCaptured"], true);
        assert!(receipt["framesPresented"].as_u64().unwrap() > 0);
        assert_eq!(authored(&receipt), authored(expected));
        assert_eq!(receipt["stateSha256"], expected["stateSha256"]);
        stopped(&receipt);
        let bytes = fs::read(root.join(png)).unwrap();
        assert!(bytes.starts_with(b"\x89PNG\r\n\x1a\n"));
        bytes
    };
    let before = capture("assets/empty.json", "before.png", &[], &initial);
    let after = capture("assets/edit.json", "after.png", &[], &edited);
    let restart = capture(
        "assets/empty.json",
        "restart.png",
        &["--checkpoint", "edited.json"],
        &edited,
    );
    assert!(before != after, "occluder edit was not presented");
    assert!(after == restart, "restored scene pixels changed");
}
