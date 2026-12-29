//! Exercise the installed command surface without GPU/window requirements.
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{fs, process::Command};

#[test]
fn named_consent_is_local_exact_and_revocable() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join("app");
    let user = tmp.path().join("operator");
    fs::create_dir(&dir).unwrap();
    fs::create_dir(&user).unwrap();
    let wasm = wat::parse_str("(component)").unwrap();
    fs::write(dir.join("app.wasm"), &wasm).unwrap();
    let text = format!(
        "version=1\nroot='app'\n[[component]]\nid='app'\nfile='app.wasm'\nsha256='{:x}'\n",
        Sha256::digest(&wasm)
    );
    let profile = dir.join("app.loop.toml");
    fs::write(&profile, &text).unwrap();
    let run = |args: &[&str], ok: bool| {
        let output = Command::new(env!("CARGO_BIN_EXE_loop"))
            .args(args)
            .current_dir(&dir)
            .env_remove("CI")
            .env("LOCALAPPDATA", &user)
            .env("HOME", &user)
            .output()
            .unwrap();
        let error = String::from_utf8_lossy(&output.stderr);
        assert_eq!(output.status.success(), ok, "{args:?}: {error}");
        if ok {
            serde_json::from_slice::<Value>(&output.stdout).unwrap()
        } else {
            Value::String(error.into_owned())
        }
    };
    let v = run(&["profile", "preview", "demo", "app.loop.toml"], true);
    let token = v["approval"].as_str().unwrap();
    let short = ["run", "--named", "demo"];
    let inspect = ["profile", "inspect", "demo"];
    let approval = [
        "profile",
        "approve",
        "demo",
        "app.loop.toml",
        "--approve",
        token,
    ];
    assert!(
        run(&short, false)
            .as_str()
            .unwrap()
            .contains("E_NAMED_MISSING")
    );
    run(
        &[
            "profile",
            "approve",
            "demo",
            "app.loop.toml",
            "--headless",
            "--approve",
            token,
        ],
        false,
    );
    run(&approval, true);
    run(&approval, false);
    assert_eq!(run(&inspect, true), v);
    #[cfg(windows)]
    assert!(
        run(
            &["profile", "develop", "demo", "--approve-dev", token],
            false
        )
        .as_str()
        .unwrap()
        .contains("E_DEV_PROGRAM")
    );
    run(&["run", "--named", "demo", "--headless"], false);
    run(&["run", ".", "--named", "demo"], false);
    run(&["profile", "inspect", "../demo"], false);
    fs::write(&profile, format!("{text}# changed\n")).unwrap();
    assert!(
        run(&short, false)
            .as_str()
            .unwrap()
            .contains("profileSha256")
    );
    fs::write(&profile, text).unwrap();
    fs::write(dir.join("app.wasm"), b"wrong").unwrap();
    assert!(
        run(&short, false)
            .as_str()
            .unwrap()
            .contains("E_NAMED_STALE")
    );
    let receipt = user.join(".loop-user/linked-v1/profile-demo.json");
    let mut changed: Value = serde_json::from_slice(&fs::read(&receipt).unwrap()).unwrap();
    changed["request"]["headless"] = true.into();
    fs::write(receipt, serde_json::to_vec(&changed).unwrap()).unwrap();
    assert!(
        run(&short, false)
            .as_str()
            .unwrap()
            .contains("E_NAMED_CHANGED")
    );
    run(&["profile", "revoke", "demo"], true);
    run(&inspect, false);
}
