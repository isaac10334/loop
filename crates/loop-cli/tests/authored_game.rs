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
    // The finite fuel witness is calibrated against unoptimized Rust 1.98
    // without debuginfo. Debug info changes the generated Wasm instruction
    // count. Pin only the test guest, not the CLI or a user's build profile.
    command
        .current_dir(root)
        .env_remove("LOOP_HOST_SOURCE")
        .env("CARGO_PROFILE_DEV_OPT_LEVEL", "0")
        .env("CARGO_PROFILE_DEV_DEBUG", "0");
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
        ("heavy-restore", r#"[{"adjustSpeed":-9}]"#),
        ("spin-restore", r#"[{"adjustSpeed":-10}]"#),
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
    let rebuilt = replay(
        &root,
        "assets/heavy-restore.json",
        &["--save-checkpoint", "large.json"],
    );
    let cold = replay(&root, "assets/empty.json", &["--checkpoint", "large.json"]);
    assert_eq!(rebuilt["stateSha256"], cold["stateSha256"]);
    let fuel = cold["restoreFuel"].as_u64().unwrap();
    eprintln!("cold restore used {fuel} fuel");
    assert!((8_000_000_001..=10_000_000_000).contains(&fuel));
    assert_eq!(cold["peakStepFuel"], 0);
    assert_eq!(rebuilt["restoreFuel"], 0);
    replay(
        &root,
        "assets/spin-restore.json",
        &["--save-checkpoint", "spin.json"],
    );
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
            "assets/empty.json",
            "--checkpoint",
            "spin.json",
            "--save-checkpoint",
            "rejected.json",
        ],
        "all fuel consumed",
    );
    assert!(!root.join("rejected.json").exists());
    assert!(
        !root
            .join(".loop/instances/headless/headless/active.lock")
            .exists()
    );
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
    ok(stop);
    eprintln!(
        "stop acknowledged and process exited in {:?}",
        requested.elapsed()
    );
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

// The hosted clean-room job skips the authored_native_smoke group: GPU
// availability is a separate prerequisite, not part of state-only replay.
#[cfg(windows)]
#[test]
#[ignore = "windowless Vulkan hardware and offline Rust guest cache"]
fn authored_native_smoke_offscreen() {
    use sha2::{Digest, Sha256};
    let work = fixture();
    let root = work.path().join("authored-game");
    let baseline = replay(
        &root,
        "assets/edit.json",
        &["--save-checkpoint", "edit.json"],
    );
    assert!(baseline["capture"].is_null());
    let trace_hash = format!(
        "{:x}",
        Sha256::digest(fs::read(root.join("assets/edit.json")).unwrap())
    );
    let receipt = replay(
        &root,
        "assets/edit.json",
        &[
            "--offscreen",
            "shot",
            "--capture-ticks",
            "0,1@801x480",
            "--trace-sha256",
            &trace_hash,
        ],
    );
    assert_eq!(receipt["stateSha256"], baseline["stateSha256"]);
    let manifest: Value =
        serde_json::from_slice(&fs::read(root.join("shot/frames.json")).unwrap()).unwrap();
    assert_eq!(receipt["capture"], manifest);
    assert_eq!(manifest["source"]["traceSha256"], trace_hash);
    assert_eq!(manifest["backend"], "Vulkan");
    let frames = manifest["frames"].as_array().unwrap();
    assert_eq!(frames.len(), 2);
    for (index, frame) in frames.iter().enumerate() {
        assert_eq!(frame["tick"], index);
        assert_eq!(frame["frameId"], index);
        assert_eq!(frame["authoredScene"]["tick"], index);
        let bytes = fs::read(root.join(format!("shot/tick-{index}.png"))).unwrap();
        assert_eq!(frame["pngSha256"], format!("{:x}", Sha256::digest(&bytes)));
    }
    assert_eq!(frames[1]["authoredScene"], baseline["authoredScene"]);
    let restored = replay(
        &root,
        "assets/empty.json",
        &[
            "--checkpoint",
            "edit.json",
            "--offscreen",
            "restored",
            "--capture-ticks",
            "1@801x480",
        ],
    );
    assert_eq!(
        restored["capture"]["frames"][0]["pngSha256"],
        frames[1]["pngSha256"]
    );
    // An edit on an unselected tick still replaces the resident geometry.
    fs::write(
        root.join("assets/gap.json"),
        r#"[{"nudgeMarker":125},{"advance":0}]"#,
    )
    .unwrap();
    let gap = replay(
        &root,
        "assets/gap.json",
        &["--offscreen", "gap", "--capture-ticks", "2@801x480"],
    );
    assert_eq!(
        gap["capture"]["frames"][0]["pngSha256"],
        frames[1]["pngSha256"]
    );
    for (trace, ticks, path, extra, error) in [
        ("edit", "1", "shot", &[][..], "E_CAPTURE_EXISTS"),
        (
            "edit",
            "1",
            ".loop/receipts/reserved",
            &[][..],
            "E_CAPTURE_OUTPUT",
        ),
        ("edit", "0,5", "missing", &[][..], "E_CAPTURE_MISSING"),
        ("stale", "0,1", "stale", &[][..], "E_SCENE_REVISION"),
        (
            "edit",
            "0",
            "pin",
            &["--trace-sha256", "bad"][..],
            "E_CAPTURE_TRACE",
        ),
        ("bad-hud", "0", "invalid", &[][..], "E_HUD_JSON"),
    ] {
        denied(
            &root,
            &[
                &[
                    "run",
                    ".",
                    "--offline",
                    "--headless",
                    "--trace",
                    &format!("assets/{trace}.json"),
                    "--offscreen",
                    path,
                    "--capture-ticks",
                    ticks,
                ][..],
                extra,
            ]
            .concat(),
            error,
        );
        if path != "shot" {
            assert!(!root.join(path).exists());
        }
    }
    assert_eq!(
        serde_json::from_slice::<Value>(&fs::read(root.join("shot/frames.json")).unwrap()).unwrap(),
        manifest
    );
    // A valid leaf can commit semantically yet emit no overlay geometry.
    let source = root.join("component/src/lib.rs");
    let original = fs::read_to_string(&source).unwrap();
    let modified = original.replace(
        "fn render_hud_json(_: bool) -> String {",
        r##"fn render_hud_json(_: bool) -> String {
        if Self::snapshot().speed_milli == -5 {
            return r#"{"type":"text","key":"status","text":"Ready"}"#.into();
        }
        if Self::snapshot().marker_offset_milli == 125 {
            STATE.with(|cell| cell.borrow_mut().marker_offset_milli += 10);
        }"##,
    );
    assert_ne!(original, modified);
    fs::write(source, modified).unwrap();
    denied(
        &root,
        &[
            "run",
            ".",
            "--offline",
            "--headless",
            "--trace",
            "assets/bad-hud.json",
            "--offscreen",
            "absent",
            "--capture-ticks",
            "1",
            "--capture-hud",
        ],
        "E_CAPTURE_HUD",
    );
    assert!(!root.join("absent").exists());
    denied(
        &root,
        &[
            "run",
            ".",
            "--offline",
            "--headless",
            "--trace",
            "assets/edit.json",
            "--offscreen",
            "mutated",
            "--capture-ticks",
            "1",
            "--capture-hud",
        ],
        "E_CAPTURE_STATE",
    );
    assert!(!root.join("mutated").exists());
    // Only the final interactive HUD mutates, after the sampled frame has passed.
    fs::write(root.join("component/src/lib.rs"), original.replace(
        "fn render_hud_json(_: bool) -> String {",
        "fn render_hud_json(interactive: bool) -> String { if interactive { STATE.with(|cell| cell.borrow_mut().marker_offset_milli += 10); }",
    )).unwrap();
    for overlay in [false, true] {
        let mut args = vec![
            "run",
            ".",
            "--offline",
            "--headless",
            "--trace",
            "assets/edit.json",
            "--offscreen",
            "final-hud",
            "--capture-ticks",
            "1",
        ];
        if overlay {
            args.push("--capture-hud");
        }
        denied(&root, &args, "E_CAPTURE_STATE");
        assert!(!root.join("final-hud").exists());
    }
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

// Read only the host encoder's single IDAT with stored DEFLATE blocks and
// filter 0. Fail on encoding changes rather than comparing compressed bytes.
#[cfg(windows)]
fn shot_pixels(png: &[u8], width: usize, height: usize) -> Vec<u8> {
    assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
    assert_eq!(&png[16..20], &(width as u32).to_be_bytes());
    assert_eq!(&png[20..24], &(height as u32).to_be_bytes());
    assert_eq!(&png[24..29], &[8, 6, 0, 0, 0]);
    assert_eq!(&png[37..43], b"IDAT\x78\x01");
    let mut data = &png[43..];
    let mut raw = Vec::new();
    loop {
        let last = data[0];
        assert!(last <= 1);
        let len = u16::from_le_bytes([data[1], data[2]]);
        assert_eq!(!len, u16::from_le_bytes([data[3], data[4]]));
        raw.extend_from_slice(&data[5..5 + usize::from(len)]);
        data = &data[5 + usize::from(len)..];
        if last == 1 {
            break;
        }
    }
    let stride = width * 4 + 1;
    assert_eq!(raw.len(), stride * height);
    raw.chunks_exact(stride)
        .flat_map(|row| {
            assert_eq!(row[0], 0);
            &row[1..]
        })
        .copied()
        .collect()
}

#[cfg(windows)]
#[test]
#[ignore = "real Windows Vulkan surface with COPY_SRC, 1x scale, offline Rust guest cache"]
fn authored_native_smoke_surface_parity() {
    let work = fixture();
    let root = work.path().join("authored-game");
    let receipt = replay(
        &root,
        "assets/edit.json",
        &[
            "--offscreen",
            "both",
            "--capture-ticks",
            "0,1",
            "--capture-hud",
        ],
    );
    let resized = replay(
        &root,
        "assets/edit.json",
        &[
            "--offscreen",
            "small",
            "--capture-ticks",
            "1@800x480",
            "--capture-hud",
        ],
    );
    for (trace, name, tick, w, h, frame) in [
        (
            "empty",
            "both",
            0,
            960,
            540,
            &receipt["capture"]["frames"][0],
        ),
        (
            "edit",
            "both",
            1,
            960,
            540,
            &receipt["capture"]["frames"][1],
        ),
        (
            "edit",
            "small",
            1,
            800,
            480,
            &resized["capture"]["frames"][0],
        ),
    ] {
        let trace_path = format!("assets/{trace}.json");
        let png = format!("{name}-{tick}.png");
        let mut args = vec![
            "run",
            ".",
            "--offline",
            "--scope",
            "authored",
            "--smoke",
            "--trace",
            &trace_path,
            "--screenshot",
            &png,
        ];
        if w == 800 {
            args.push("--screenshot-after-resize");
        }
        let native = json(&root, &args);
        assert_eq!(
            native["surfaceCopied"], true,
            "not an independent surface sample"
        );
        assert_eq!(native["adapter"], receipt["capture"]["adapter"]);
        assert_eq!(native["stateSha256"], frame["stateSha256"]);
        assert_eq!(authored(&native), &frame["authoredScene"]);
        assert_ne!(frame["rgbaSha256"], frame["sceneRgbaSha256"]);
        let off = shot_pixels(
            &fs::read(root.join(format!("{name}/tick-{tick}.png"))).unwrap(),
            w,
            h,
        );
        let live = shot_pixels(&fs::read(root.join(png)).unwrap(), w, h);
        // At the center the foreground must uncover the yellow triangle.
        let center = (h / 2 * w + w / 2) * 4;
        let pixel = &off[center..center + 3];
        assert_eq!(
            pixel[0] > 200 && pixel[1] > 140 && pixel[2] < 130,
            tick == 1,
            "wrong occluder: {pixel:?}"
        );
        let mut changed = 0;
        for (i, (a, b)) in off
            .as_chunks::<4>()
            .0
            .iter()
            .zip(live.as_chunks::<4>().0)
            .enumerate()
        {
            if a != b {
                assert!(i % w < 160 && i / w < 64, "scene mismatch at {i}");
                assert!(a.iter().zip(b).all(|(x, y)| x.abs_diff(*y) <= 1));
                changed += 1;
            }
        }
        assert!(changed <= 128);
        eprintln!("{w}x{h} tick {tick}: {changed} HUD pixels within one level, exact scene");
    }
}

#[test]
fn conflicting_interaction_modes_never_reach_project_dispatch() {
    let root = tempfile::tempdir().unwrap();
    denied(
        root.path(),
        &[
            "run",
            ".",
            "--profile-authored",
            "no-capture",
            "--sample-every",
            "2",
            "--input-script",
            "absent",
            "--record-interaction",
            "out",
            "--record-frames",
            "2",
        ],
        "E_PROFILE_MODE",
    );
    for extra in [
        "--record-interaction out --record-frames 1 --replay-interaction take",
        "--headless --replay-interaction take --offscreen out --capture-ticks 1",
        "--record-interaction out --record-frames 1 --offscreen other --capture-ticks 1",
        "--record-interaction out --record-frames 1 --headless",
        "--config other.ts --input-script x",
        "--interaction-sha256 aa",
        "--record-frames 1",
        "--input-script x",
        "--sample-every 5",
        "--profile-authored no-capture",
        "--record-interaction out --record-frames 1 --profile-authored capture",
        "--profile-authored capture --input-script x --record-interaction out --record-frames 1 --measure direct",
        "--replay-interaction take",
    ] {
        let args = ["run", "."]
            .into_iter()
            .chain(extra.split_whitespace())
            .collect::<Vec<_>>();
        let output = cli(root.path(), &args);
        assert_eq!(output.status.code(), Some(2), "{extra}: {output:?}");
        assert!(output.stdout.is_empty());
    }
    assert_eq!(fs::read_dir(root.path()).unwrap().count(), 0);
}

fn field_fixture() -> tempfile::TempDir {
    let work = fixture();
    let root = work.path().join("authored-game");
    let manifest = root.join("loop.toml");
    fs::write(
        &manifest,
        fs::read_to_string(&manifest)
            .unwrap()
            .replace("game/authored-game@", "game/field-game@"),
    )
    .unwrap();
    let example = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples/field-pages");
    for name in [
        "lib.rs",
        "cpu_mesh.rs",
        "checkpoint.rs",
        "capacity_tests.rs",
    ] {
        fs::copy(example.join(name), root.join("component/src").join(name)).unwrap();
    }
    work
}

fn field_run(root: &Path, args: &[&str], force: bool) -> Value {
    let out = command(root)
        .env("CARGO_PROFILE_DEV_OPT_LEVEL", "3")
        .env("LOOP_RESIDENT_FULL", if force { "1" } else { "0" })
        .env_remove("LOOP_FIELD_CPU")
        .args(["run", ".", "--offline", "--scope", "field", "--json"])
        .args(args)
        .output()
        .unwrap();
    serde_json::from_slice(&ok(out).stdout).unwrap()
}

#[test]
#[ignore = "headless checkpoint guest and post-load state mutation; requires offline Rust guest cache"]
fn logical_save_checks_both_halves_after_restore() {
    let work = field_fixture();
    let root = work.path().join("authored-game");
    let run = |args: &[&str], force: bool| field_run(&root, args, force);
    let original_receipt = run(
        &[
            "--approve-tools",
            "--headless",
            "--trace",
            "assets/empty.json",
            "--save-checkpoint",
            "start.json",
        ],
        false,
    );

    let restored = run(
        &[
            "--headless",
            "--trace",
            "assets/empty.json",
            "--checkpoint",
            "start.json",
        ],
        false,
    );
    assert_eq!(authored(&restored)["contract"], "field-v1");
    assert_eq!(authored(&restored)["pages"], 64);
    assert_eq!(authored(&restored)["activeVertices"], 64 * 1353);
    assert_eq!(authored(&restored), authored(&original_receipt));
    assert_eq!(restored["scene"], original_receipt["scene"]);
    assert_eq!(
        restored["scene"]["logical"]["bytes"]
            .as_array()
            .unwrap()
            .len(),
        18
    );
    // Rebuild and save under each changed Component identity. The second
    // guest mutates a scalar only when asked to serialize its loaded bytes.
    let file = root.join("component/src/checkpoint.rs");
    let original = fs::read_to_string(&file).unwrap();
    let on_load = original.replace(
        "state.edits = edits;",
        "state.edits = edits; state.scene.gain = 3;",
    );
    let on_save = original
        .replace("impl checkpoint::Guest for Game {", "thread_local! { static ARMED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) }; }\nimpl checkpoint::Guest for Game {")
        .replace("state.edits = edits;", "state.edits = edits; ARMED.set(true);")
        .replacen("let state = state.borrow();", "if ARMED.replace(false) { state.borrow_mut().scene.gain = 3; } let state = state.borrow();", 1);
    // Checkpoints are create-only. Give each guest its own seed so neither
    // case can overwrite or accidentally restore the other's state.
    for (mutated, seed) in [(on_load, "on-load.json"), (on_save, "on-save.json")] {
        assert_ne!(mutated, original);
        fs::write(&file, mutated).unwrap();
        run(
            &[
                "--approve-tools",
                "--headless",
                "--trace",
                "assets/empty.json",
                "--save-checkpoint",
                seed,
            ],
            false,
        );
        let rejected = command(&root)
            .env("CARGO_PROFILE_DEV_OPT_LEVEL", "3")
            .env_remove("LOOP_FIELD_CPU")
            .args([
                "run",
                ".",
                "--offline",
                "--scope",
                "field",
                "--headless",
                "--trace",
                "assets/empty.json",
                "--checkpoint",
                seed,
                "--save-checkpoint",
                "must-not-exist.json",
                "--json",
            ])
            .output()
            .unwrap();
        assert!(!rejected.status.success() && rejected.stdout.is_empty());
        assert!(
            String::from_utf8_lossy(&rejected.stderr).contains("E_SAVE_ROUNDTRIP"),
            "{rejected:?}"
        );
        assert!(!root.join("must-not-exist.json").exists());
    }
}

#[cfg(windows)]
#[test]
#[ignore = "real Windows Vulkan field compute, forced rebuilds and cold logical restore"]
fn authored_native_smoke_field_pages_match_full_frames_and_cold_restart() {
    let work = field_fixture();
    let root = work.path().join("authored-game");
    let run = |args: &[&str], force: bool| field_run(&root, args, force);
    run(
        &[
            "--approve-tools",
            "--headless",
            "--trace",
            "assets/empty.json",
            "--save-checkpoint",
            "start.json",
        ],
        false,
    );
    let inputs: Vec<Value> =
        serde_json::from_str(include_str!("../../../examples/field-pages/input.json")).unwrap();
    let record = |name: &str, cp: &str, script: &[Value]| {
        fs::write(root.join("input.json"), serde_json::to_vec(script).unwrap()).unwrap();
        let receipt = run(
            &[
                "--checkpoint",
                cp,
                "--record-interaction",
                name,
                "--record-frames",
                &script.len().to_string(),
                "--input-script",
                "input.json",
                "--profile-authored",
                "capture",
            ],
            name == "full",
        );
        let lines = fs::read_to_string(root.join(name).join("frames.jsonl")).unwrap();
        let rows: Vec<Value> = lines
            .lines()
            .map(|s| serde_json::from_str(s).unwrap())
            .collect();
        assert_eq!(rows.len(), script.len());
        (receipt, rows)
    };
    let (receipt, inc) = record("inc", "start.json", &inputs);
    let (_, full) = record("full", "start.json", &inputs);
    let (_, mut split) = record("first", "start.json", &inputs[..5]);
    split.extend(record("resumed", "first/final.json", &inputs[5..]).1);
    for (i, a) in inc.iter().enumerate() {
        for key in ["input", "tick", "stateSha256", "authoredScene", "pngSha256"] {
            assert_eq!(a[key], full[i][key], "full frame {i}: {key}");
            assert_eq!(a[key], split[i][key], "resumed frame {i}: {key}");
        }
        assert!(a["pngSha256"].is_string());
        let u = &a["work"]["upload"];
        assert_eq!(u["geometryBuffersCreated"], 0);
        assert_eq!(u["vertexBytes"], 0);
        assert_eq!(u["indexBytes"], 0);
        assert_eq!(u["drawCount"], if matches!(i, 4 | 5) { 63 } else { 64 });
        assert_eq!(
            u["field"]["descriptorBytes"],
            [0, 0, 64, 64, 0, 0, 64, 64][i]
        );
        assert_eq!(u["field"]["witBytes"], [0, 0, 44, 44, 4, 0, 44, 44][i]);
        assert_eq!(full[i]["work"]["upload"]["fullRebuild"], true);
    }
    assert_ne!(inc[1]["pngSha256"], inc[2]["pngSha256"]);
    assert_ne!(inc[2]["pngSha256"], inc[3]["pngSha256"]);
    let read = |name: &str| -> Value {
        serde_json::from_slice(&fs::read(root.join(name)).unwrap()).unwrap()
    };
    let profile = read("inc/profile.json");
    assert_eq!(profile["field"]["dispatches"], 4);
    assert_eq!(
        profile["initialUpload"]["field"]["computePipelinesCreated"],
        1
    );
    assert_eq!(profile["field"]["computePipelinesCreated"], 0);
    let probe = &profile["field"]["finalProbe"];
    assert_eq!(probe["bytes"], 2304);
    assert!(probe["maxAbsoluteError"].as_f64().unwrap() < 0.00002);
    let pin = receipt["interaction"]["manifestSha256"].as_str().unwrap();
    let replay = run(
        &[
            "--headless",
            "--replay-interaction",
            "inc",
            "--interaction-sha256",
            pin,
        ],
        true,
    );
    assert_eq!(replay["samplesVerified"], 8);
    let saved = read("inc/final.json");
    assert_eq!(saved["version"], 2);
    assert_eq!(read("resumed/final.json"), saved);
    let headless = run(
        &[
            "--headless",
            "--trace",
            "assets/empty.json",
            "--checkpoint",
            "inc/final.json",
        ],
        false,
    );
    assert_eq!(headless["scene"], saved["scene"]);
    assert_eq!(headless["authoredScene"], inc[7]["authoredScene"]);

    let fallback = command(&root)
        .env("CARGO_PROFILE_DEV_OPT_LEVEL", "3")
        .env("LOOP_FIELD_CPU", "1")
        .args([
            "run",
            ".",
            "--offline",
            "--scope",
            "field",
            "--headless",
            "--trace",
            "assets/empty.json",
            "--checkpoint",
            "inc/final.json",
            "--json",
        ])
        .output()
        .unwrap();
    let fallback: Value = serde_json::from_slice(&ok(fallback).stdout).unwrap();
    assert_eq!(fallback["scene"], saved["scene"]);
    assert_eq!(authored(&fallback)["contract"], "field-cpu-v1");
    assert!(authored(&fallback)["meshBytes"].as_u64().unwrap() > 4_000_000);
}

fn spatial_fixture() -> tempfile::TempDir {
    let work = fixture();
    let root = work.path().join("authored-game");
    let manifest = root.join("loop.toml");
    fs::write(
        &manifest,
        fs::read_to_string(&manifest)
            .unwrap()
            .replace("game/authored-game@", "game/spatial-game@"),
    )
    .unwrap();
    fs::write(root.join("component/src/lib.rs"), SPATIAL_GUEST).unwrap();
    work
}

const SPATIAL_GUEST: &str = include_str!("../../../examples/orbit-yard/lib.rs");

#[test]
#[ignore = "spatial WIT, cold checkpoint and invalid pose; requires offline Rust guest cache"]
fn spatial_pose_uses_the_installed_contract_and_rejects_invalid_axes() {
    let work = spatial_fixture();
    let root = work.path().join("authored-game");
    let src = root.join("component/src/lib.rs");
    let guest = SPATIAL_GUEST;
    let initial = replay(
        &root,
        "assets/empty.json",
        &["--save-checkpoint", "spatial.json"],
    );
    let cold = replay(
        &root,
        "assets/empty.json",
        &["--checkpoint", "spatial.json"],
    );
    assert_eq!(authored(&initial), authored(&cold));
    assert_eq!(authored(&initial)["camera"]["contract"], "camera-v1");
    assert_eq!(authored(&initial)["placements"], 7);
    assert_eq!(initial["scene"], cold["scene"]);
    for (before, after) in [
        ("up: (u[0], u[1], u[2])", "up: (d[0], d[1], d[2])"),
        ("near: 0.01", "near: f64::NAN"),
        (
            "let (e, d, u) = camera_vectors(l);",
            "let tick = tick + 1; let (e, d, u) = camera_vectors(l);",
        ),
    ] {
        let mutated = guest.replace(before, after);
        assert_ne!(mutated, guest);
        fs::write(&src, mutated).unwrap();
        denied(
            &root,
            &[
                "run",
                ".",
                "--offline",
                "--approve-tools",
                "--scope",
                "authored",
                "--headless",
                "--trace",
                "assets/empty.json",
                "--save-checkpoint",
                "denied.json",
                "--json",
            ],
            "E_SCENE_POSE",
        );
        assert!(!root.join("denied.json").exists());
    }
}

#[cfg(windows)]
#[test]
#[ignore = "real Windows Vulkan spatial pose, rebase, motion and edit reference"]
fn authored_native_smoke_spatial_camera_preserves_geometry_and_rebased_pixels() {
    let work = spatial_fixture();
    let root = work.path().join("authored-game");
    replay(
        &root,
        "assets/empty.json",
        &["--save-checkpoint", "start.json"],
    );
    // Roll and undo. Rebase, then pass through the upper pole before breaking
    // the island and excavating one sample of a moving sector.
    let mut keys = vec![0, 512, 256, 128];
    keys.extend([1; 8]);
    keys.extend([16, 64]);
    let frames: Vec<_> = keys
        .into_iter()
        .map(|key| {
            serde_json::json!({
                "held":key,"pressed":key,"dx":0,"dy":0,"elapsedMs":100
            })
        })
        .collect();
    fs::write(
        root.join("input.json"),
        serde_json::to_vec(&frames).unwrap(),
    )
    .unwrap();
    let record = |dest: &str, force: bool| {
        let out = command(&root)
            .env("LOOP_RESIDENT_FULL", if force { "1" } else { "0" })
            .args([
                "run",
                ".",
                "--offline",
                "--scope",
                "authored",
                "--checkpoint",
                "start.json",
                "--record-interaction",
                dest,
                "--record-frames",
                &frames.len().to_string(),
                "--input-script",
                "input.json",
                "--profile-authored",
                "capture",
                "--json",
            ])
            .output()
            .unwrap();
        let receipt: Value = serde_json::from_slice(&ok(out).stdout).unwrap();
        assert_eq!(receipt["interaction"]["surfaceCopied"], true);
        let rows = fs::read_to_string(root.join(dest).join("frames.jsonl")).unwrap();
        let rows: Vec<Value> = rows
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(rows.len(), frames.len());
        rows
    };
    let inc = record("spatial", false);
    let full = record("reference", true);
    for (i, (a, b)) in inc.iter().zip(&full).enumerate() {
        for key in ["tick", "authoredScene", "stateSha256", "pngSha256"] {
            assert_eq!(a[key], b[key], "frame {i}: {key}");
        }
        assert!(a["pngSha256"].is_string());
        let w = &a["work"];
        let g = &w["upload"];
        assert_eq!(g["fullRebuild"], false);
        assert_eq!(b["work"]["upload"]["fullRebuild"], true);
        assert_eq!(g["indexBytes"], 0);
        assert_eq!(g["vertexBytes"], if i == 13 { 36 } else { 0 });
        assert_eq!(g["placementBytes"], if i >= 12 { 7 * 48 } else { 0 });
        if i < 12 {
            assert_eq!(w["witMeshPayloadBytes"], 0);
        }
    }
    assert_ne!(inc[0]["pngSha256"], inc[1]["pngSha256"]);
    assert_eq!(inc[0]["pngSha256"], inc[2]["pngSha256"]);
    assert_eq!(inc[0]["pngSha256"], inc[3]["pngSha256"]);
    assert_eq!(
        inc[3]["authoredScene"]["camera"]["anchor"][0].as_f64(),
        Some((1u64 << 38) as f64)
    );
    for pair in inc[3..12].windows(2) {
        let right = |scene: &Value| {
            scene["authoredScene"]["camera"]["right"]
                .as_array()
                .unwrap()
                .iter()
                .map(|x| x.as_f64().unwrap())
                .collect::<Vec<_>>()
        };
        let dot: f64 = right(&pair[0])
            .iter()
            .zip(right(&pair[1]))
            .map(|(a, b)| a * b)
            .sum();
        assert!(dot > 0.999, "unexpected horizon flip");
    }
}

fn resident_fixture() -> tempfile::TempDir {
    let work = fixture();
    let root = work.path().join("authored-game");
    let manifest = root.join("loop.toml");
    fs::write(
        &manifest,
        fs::read_to_string(&manifest)
            .unwrap()
            .replace("game/authored-game@", "game/resident-game@"),
    )
    .unwrap();
    let guest = include_str!("../../../tests/fixtures/resident-game/lib.rs");
    fs::write(root.join("component/src/lib.rs"), guest).unwrap();
    fs::write(
        root.join("input.json"),
        include_str!("../../../tests/fixtures/resident-game/input.json"),
    )
    .unwrap();
    work
}

#[test]
#[ignore = "headless external resident guest; needs the offline Rust guest cache"]
fn resident_edit_survives_cold_restart() {
    let work = resident_fixture();
    let root = work.path().join("authored-game");
    let first = replay(&root, "assets/empty.json", &[]);
    let edited = replay(
        &root,
        "assets/edit.json",
        &["--save-checkpoint", "edited.json"],
    );
    let cold = replay(&root, "assets/empty.json", &["--checkpoint", "edited.json"]);
    for run in [&first, &edited, &cold] {
        assert_eq!(authored(run)["contract"], "stream-v1");
        assert_eq!(authored(run)["placements"], 2);
    }
    assert_ne!(
        authored(&first)["meshSha256"],
        authored(&edited)["meshSha256"]
    );
    // Revisions are scoped to the instance. Compare actual geometry on a new epoch.
    assert_eq!(
        authored(&cold)["meshSha256"],
        authored(&edited)["meshSha256"]
    );
    assert_eq!(cold["stateSha256"], edited["stateSha256"]);
}

// The clean-room runner has no Vulkan surface. Keep this in the explicit
// hardware suite alongside authored_native_smoke_interaction.
#[cfg(windows)]
#[test]
#[ignore = "real Windows Vulkan resident edits and forced-full pixel oracle"]
fn authored_native_smoke_resident_ranges_match_full_frames() {
    let work = resident_fixture();
    let root = work.path().join("authored-game");
    replay(
        &root,
        "assets/empty.json",
        &["--save-checkpoint", "start.json"],
    );
    let record = |dest: &str, force: bool| {
        let output = command(&root)
            .env("LOOP_RESIDENT_FULL", if force { "1" } else { "0" })
            .args([
                "run",
                ".",
                "--offline",
                "--scope",
                "authored",
                "--checkpoint",
                "start.json",
                "--record-interaction",
                dest,
                "--record-frames",
                "7",
                "--input-script",
                "input.json",
                "--profile-authored",
                "capture",
                "--json",
            ])
            .output()
            .unwrap();
        let receipt: Value = serde_json::from_slice(&ok(output).stdout).unwrap();
        assert_eq!(receipt["interaction"]["surfaceCopied"], true);
        let lines = fs::read_to_string(root.join(dest).join("frames.jsonl")).unwrap();
        let rows: Vec<Value> = lines
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(rows.len(), 7);
        (receipt, rows)
    };
    let (saved, inc) = record("ranges", false);
    let (_, full) = record("full", true);
    for (i, (a, b)) in inc.iter().zip(&full).enumerate() {
        for key in ["tick", "stateSha256", "input", "authoredScene", "pngSha256"] {
            assert_eq!(a[key], b[key], "frame {i}: {key}");
        }
        assert!(a["pngSha256"].is_string());
        let w = &a["work"];
        let g = &w["upload"];
        assert_eq!(w["witMeshPayloadBytes"], [0, 108, 0, 0, 72, 0, 120][i]);
        assert_eq!(g["vertexBytes"], [0, 108, 0, 0, 72, 0, 108][i]);
        assert_eq!(g["indexBytes"], if i == 6 { 12 } else { 0 });
        assert_eq!(g["placementBytes"], if matches!(i, 3 | 6) { 48 } else { 0 });
        assert_eq!(g["geometryBuffersCreated"], 0);
        assert_eq!(g["placementBuffersCreated"], 0);
        assert_eq!(g["drawCount"], if i == 5 { 1 } else { 2 });
        assert_eq!(g["fullRebuild"], false);
        assert_eq!(b["work"]["upload"]["fullRebuild"], true);
    }
    for pair in inc.windows(2) {
        assert_ne!(pair[0]["pngSha256"], pair[1]["pngSha256"]);
    }
    assert_eq!(inc[4]["pngSha256"], inc[6]["pngSha256"]);
    let pin = saved["interaction"]["manifestSha256"].as_str().unwrap();
    let proof = ok(command(&root)
        .env("LOOP_RESIDENT_FULL", "1")
        .args([
            "run",
            ".",
            "--offline",
            "--scope",
            "authored",
            "--headless",
            "--replay-interaction",
            "ranges",
            "--interaction-sha256",
            pin,
            "--json",
        ])
        .output()
        .unwrap());
    let replay: Value = serde_json::from_slice(&proof.stdout).unwrap();
    assert_eq!(replay["samplesVerified"], 7);
}

#[cfg(windows)]
#[test]
#[ignore = "real Windows Vulkan authored timing, input, transfers and capture overhead"]
fn authored_native_smoke_profile() {
    use sha2::{Digest, Sha256};
    let work = fixture();
    let root = work.path().join("authored-game");
    let start = replay(
        &root,
        "assets/empty.json",
        &["--save-checkpoint", "start.json"],
    );
    let mut runs = Vec::new();
    for (dir, moving, capture) in [
        ("still", false, false),
        ("moving", true, false),
        ("captured", true, true),
    ] {
        let inputs:Vec<_>=(0..12).map(|i| {
            let held=match i {0..=2=>8,3..=5=>1,9..=11=>2,_=>0};
            serde_json::json!({"held":if moving {held}else{0},"pressed":if moving && i==6{64}else{0},"dx":0,"dy":0,"elapsedMs":16})
        }).collect();
        fs::write(
            root.join("script.json"),
            serde_json::to_vec(&inputs).unwrap(),
        )
        .unwrap();
        let args = [
            "run",
            ".",
            "--offline",
            "--scope",
            "authored",
            "--checkpoint",
            "start.json",
            "--record-interaction",
            dir,
            "--record-frames",
            "12",
            "--input-script",
            "script.json",
            "--profile-authored",
            if capture { "capture" } else { "no-capture" },
            "--json",
        ];
        let out = root.join(dir);
        if !moving {
            let mut bad = args.to_vec();
            bad.extend(["--sample-every", "2"]);
            denied(&root, &bad, "E_PROFILE_MODE");
            assert!(!out.exists());
        }
        let receipt = json(&root, &args);
        let raw = fs::read_to_string(out.join("frames.jsonl")).unwrap();
        let p: Value =
            serde_json::from_slice(&fs::read(out.join("profile.json")).unwrap()).unwrap();
        assert_eq!(receipt["interaction"]["profile"], p);
        assert_eq!(p["initial"]["stateSha256"], start["stateSha256"]);
        assert_eq!(
            p["framesSha256"],
            format!("{:x}", Sha256::digest(raw.as_bytes()))
        );
        assert_eq!(p["restored"], true);
        assert_eq!(p["initialUpload"]["vertexBytes"], 216);
        assert_eq!(p["initialUpload"]["indexBytes"], 24);
        assert_eq!(p["geometryBytes"], if moving { 960 } else { 0 });
        assert_eq!(p["geometryBuffersCreated"], if moving { 8 } else { 0 });
        assert_eq!(p["uniformBytes"], 12 * 112);
        assert_eq!(p["skippedPresents"], 0);
        assert_eq!(p["simulationMs"], 192);
        assert_eq!(p["capturedFrames"], if capture { 12 } else { 0 });
        assert_eq!(p["milliseconds"]["copyPngSampled"].is_object(), capture);
        assert_eq!(receipt["surfaceCopied"], capture);
        assert_eq!(out.join("interaction.json").exists(), capture);
        assert_eq!(out.join("frame-0000.png").exists(), capture);
        let rows: Vec<Value> = raw
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(rows.len(), 12);
        let mut latencies = Vec::new();
        for (i, row) in rows.iter().enumerate() {
            assert_eq!(row["frameId"], i);
            assert_eq!(row["tick"], i + 1);
            assert_eq!(row["authoredScene"]["tick"], i + 1);
            assert_eq!(row["input"]["pressed"], inputs[i]["pressed"]);
            let w = &row["work"];
            let update = moving && (3..=6).contains(&i);
            assert_eq!(w["witMeshPayloadBytes"], if update { 240 } else { 0 });
            assert_eq!(w["upload"]["vertexBytes"], if update { 216 } else { 0 });
            assert_eq!(w["upload"]["indexBytes"], if update { 24 } else { 0 });
            assert_eq!(w["upload"]["uniformBytes"], 112);
            assert!(w["guestLinearPeakBytes"].as_u64().unwrap() > 0);
            assert_eq!(row["timing"]["copyPngUs"].as_u64().unwrap() > 0, capture);
            if i > 0 {
                assert_eq!(
                    rows[i - 1]["authoredScene"]["meshSha256"]
                        != row["authoredScene"]["meshSha256"],
                    update
                );
                assert_eq!(
                    rows[i - 1]["authoredScene"]["eye"] != row["authoredScene"]["eye"],
                    moving && !(3..9).contains(&i)
                );
            }
            latencies.push(row["inputToPresentUs"].as_u64().unwrap());
        }
        latencies.sort_unstable();
        for (key, index) in [("p50", 5), ("p95", 11), ("p99", 11), ("worst", 11)] {
            assert_eq!(
                p["milliseconds"]["inputToPresent"][key],
                latencies[index] as f64 / 1000.0
            );
        }
        let missing = rows
            .iter()
            .filter(|r| r["work"]["gpuSceneMs"].is_null())
            .count();
        assert_eq!(p["missingGpuSamples"], missing);
        assert_eq!(p["milliseconds"]["gpuScene"].is_null(), missing == 12);
        assert_eq!(p["finalStateSha256"], receipt["stateSha256"]);
        eprintln!("{dir}: {}", p["milliseconds"]);
        runs.push(rows);
    }
    // Neither timing queries nor the extra observations may change the public
    // recording. Compare actual submitted PNG digests, then verify both takes.
    let plain = json(
        &root,
        &[
            "run",
            ".",
            "--offline",
            "--scope",
            "authored",
            "--checkpoint",
            "start.json",
            "--record-interaction",
            "plain",
            "--record-frames",
            "12",
            "--input-script",
            "script.json",
            "--json",
        ],
    );
    assert!(plain["interaction"]["profile"].is_null());
    for dir in ["plain", "captured"] {
        let manifest = fs::read(root.join(dir).join("interaction.json")).unwrap();
        let data: Value = serde_json::from_slice(&manifest).unwrap();
        let ordinary = data["frames"].as_array().unwrap();
        assert_eq!(ordinary.len(), runs[2].len());
        for (a, b) in ordinary.iter().zip(&runs[2]) {
            for key in ["input", "tick", "stateSha256", "authoredScene", "pngSha256"] {
                assert_eq!(a[key], b[key]);
            }
        }
        let pin = format!("{:x}", Sha256::digest(&manifest));
        let verified = json(
            &root,
            &[
                "run",
                ".",
                "--offline",
                "--scope",
                "authored",
                "--headless",
                "--replay-interaction",
                dir,
                "--interaction-sha256",
                &pin,
                "--json",
            ],
        );
        assert_eq!(verified["samplesVerified"], 12);
        assert_eq!(verified["stateSha256"], plain["stateSha256"]);
    }
    for (left, right) in runs[1].iter().zip(&runs[2]) {
        assert_eq!(left["authoredScene"], right["authoredScene"]);
        assert_eq!(left["stateSha256"], right["stateSha256"]);
    }
    let restored = replay(
        &root,
        "assets/empty.json",
        &["--checkpoint", "moving/final.json"],
    );
    assert_eq!(restored["stateSha256"], runs[1][11]["stateSha256"]);
}

#[cfg(windows)]
#[test]
#[ignore = "external authored input, native Windows Vulkan surface copy and windowless verification"]
fn authored_native_smoke_interaction() {
    use sha2::{Digest, Sha256};
    let work = fixture();
    let root = work.path().join("authored-game");
    let initial = replay(
        &root,
        "assets/empty.json",
        &["--save-checkpoint", "start.json"],
    );
    let inputs = serde_json::json!([
        {"held":8,"pressed":8,"dx":15.5,"dy":0,"elapsedMs":80},
        {"held":0,"pressed":64,"dx":0,"dy":0,"elapsedMs":100},
        {"held":0,"pressed":0,"dx":0,"dy":0,"elapsedMs":100},
        {"held":0,"pressed":0,"dx":0,"dy":0,"elapsedMs":100},
        {"held":2,"pressed":2,"dx":-16,"dy":0,"elapsedMs":80}
    ]);
    let script = root.join("inputs.json");
    let record = [
        "run",
        ".",
        "--offline",
        "--scope",
        "authored",
        "--checkpoint",
        "start.json",
        "--record-interaction",
        "take",
        "--record-frames",
        "5",
        "--sample-every",
        "3",
        "--input-script",
        "inputs.json",
        "--json",
    ];
    let take = root.join("take");
    let mut bad = inputs.clone();
    bad[0]["elapsedMs"] = 101.into();
    fs::write(&script, bad.to_string()).unwrap();
    denied(&root, &record, "E_INTERACTION_INPUT");
    assert!(!take.exists());
    fs::write(&script, inputs.to_string()).unwrap();
    let captured = json(&root, &record);
    assert_eq!(captured["stoppedBy"], "recording-complete");
    assert_eq!(captured["surfaceCopied"], true);
    assert_eq!(captured["interaction"]["samples"], 3);
    assert_eq!(captured["scene"]["phaseMilli"], 0);
    assert_eq!(captured["scene"]["markerOffsetMilli"], 100);
    let manifest = take.join("interaction.json");
    let bytes = fs::read(&manifest).unwrap();
    let pin = format!("{:x}", Sha256::digest(&bytes));
    assert_eq!(captured["interaction"]["manifestSha256"], pin);
    let mut t: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(t["initial"]["stateSha256"], initial["stateSha256"]);
    let rows = t["frames"].as_array().unwrap();
    assert_eq!(rows.len(), 5);
    assert_ne!(
        rows[0]["authoredScene"]["eye"],
        rows[4]["authoredScene"]["eye"]
    );
    assert_ne!(
        rows[0]["authoredScene"]["meshSha256"],
        rows[1]["authoredScene"]["meshSha256"]
    );
    for (i, row) in rows.iter().enumerate() {
        assert_eq!(row["frameId"], i);
        assert_eq!(row["tick"], i + 1);
        assert_eq!(row["authoredScene"]["tick"], i + 1);
        assert_eq!(row["input"]["held"], inputs[i]["held"]);
        let sampled = matches!(i, 0 | 3 | 4);
        assert_eq!(take.join(format!("frame-{i:04}.png")).exists(), sampled);
        assert_eq!(row["pngSha256"].is_string(), sampled);
        assert!(row["inputToPresentUs"].as_u64().unwrap() > 0);
        assert_eq!(row["timing"]["copyPngUs"].as_u64().unwrap() > 0, sampled);
        if i > 0 {
            assert!(
                row["inputAtUs"].as_u64().unwrap() > rows[i - 1]["inputAtUs"].as_u64().unwrap()
            );
        }
    }
    assert_eq!(rows[4]["simulationMs"], 460);
    let verify = [
        "run",
        ".",
        "--offline",
        "--scope",
        "authored",
        "--headless",
        "--replay-interaction",
        "take",
        "--json",
    ];
    let pinned = [verify.as_slice(), &["--interaction-sha256", &pin]].concat();
    let verified = json(&root, &pinned);
    assert_eq!(verified["framesVerified"], 5);
    assert_eq!(verified["samplesVerified"], 3);
    assert_eq!(verified["stateSha256"], captured["stateSha256"]);
    let restored = replay(
        &root,
        "assets/empty.json",
        &["--checkpoint", "take/final.json"],
    );
    assert_eq!(restored["stateSha256"], verified["stateSha256"]);
    denied(&root, &record, "E_CAPTURE_EXISTS");
    // Change both the submitted image and its declared digest. Even without a pin,
    // a fresh render must reject this otherwise self-consistent stale sample.
    let after = take.join("frame-0003.png");
    let correct = fs::read(&after).unwrap();
    let wrong = fs::read(take.join("frame-0000.png")).unwrap();
    assert_ne!(wrong, correct);
    let yellow = |png: &[u8]| {
        let pixels = shot_pixels(png, 960, 540);
        let center = (270 * 960 + 480) * 4;
        let p = &pixels[center..center + 3];
        p[0] > 200 && p[1] > 140 && p[2] < 130
    };
    assert!(!yellow(&wrong) && yellow(&correct));
    fs::write(&after, &wrong).unwrap();
    t["frames"][3]["pngSha256"] = format!("{:x}", Sha256::digest(&wrong)).into();
    fs::write(&manifest, t.to_string()).unwrap();
    denied(&root, &pinned, "E_INTERACTION_PIN");
    denied(&root, &verify, "E_INTERACTION_PIXELS");
    fs::write(&after, correct).unwrap();
    fs::write(&manifest, bytes).unwrap();
    assert_eq!(json(&root, &pinned)["stateSha256"], verified["stateSha256"]);
}
