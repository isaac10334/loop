#[path = "../src/decision.rs"]
#[allow(dead_code)]
mod decision;
#[path = "../src/ez.rs"]
mod ez;
#[path = "../src/tui.rs"]
mod tui;

use clap::Parser;
use ez::{ComponentSource, EzOptions, parse_component_ref, run_with_io, sha256_hex};
use loop_core::surface::SurfaceState;
use serde_json::json;
use std::io::Cursor;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tui::{TuiSession, render_frame_to_tui};

#[derive(Parser)]
struct TestCli {
    #[command(flatten)]
    ez: EzOptions,
}

#[test]
fn ez_options_parse_defaults_and_flags() {
    let parsed = TestCli::try_parse_from(["ez", "demo.wasm"]).unwrap();
    assert_eq!(parsed.ez.component_ref, "demo.wasm");
    assert_eq!(parsed.ez.mode, "tui");
    assert!(!parsed.ez.allow_all);
    assert!(!parsed.ez.deny);
    assert!(parsed.ez.grants.is_empty());

    let parsed = TestCli::try_parse_from([
        "ez",
        "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        "--mode",
        "native",
        "--grant",
        "fs:read",
        "--grant",
        "net:fetch",
        "--input",
        r#"{"x":1}"#,
    ])
    .unwrap();
    assert_eq!(parsed.ez.mode, "native");
    assert_eq!(parsed.ez.grants, vec!["fs:read", "net:fetch"]);
    assert_eq!(parsed.ez.input.as_deref(), Some(r#"{"x":1}"#));
}

#[test]
fn parse_component_ref_handles_digest_and_local_paths() {
    let hex = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    assert_eq!(
        parse_component_ref(&format!("sha256:{hex}")).unwrap(),
        ComponentSource::CloudDigest(hex.to_string())
    );
    assert_eq!(
        parse_component_ref(hex).unwrap(),
        ComponentSource::CloudDigest(hex.to_string())
    );
    assert!(parse_component_ref("sha256:not-valid-hex").is_err());
    assert_eq!(
        parse_component_ref("./my-app.wasm").unwrap(),
        ComponentSource::LocalPath("./my-app.wasm".into())
    );
}

#[test]
fn tui_renders_controls_and_dispatches_valid_events() {
    let frame = r#"{
        "revision": 0,
        "root": {
            "key": "app",
            "type": "column",
            "children": [
                { "key": "title", "type": "text", "text": "Settings" },
                { "key": "name", "type": "input", "label": "Name", "value": "Ada" },
                { "key": "dark", "type": "toggle", "label": "Dark Mode", "value": false },
                {
                    "key": "env",
                    "type": "select",
                    "label": "Env",
                    "value": "dev",
                    "options": [
                        { "value": "dev", "label": "Development" },
                        { "value": "prod", "label": "Production" }
                    ]
                },
                { "key": "save", "type": "button", "label": "Save" }
            ]
        }
    }"#;

    let rendered = render_frame_to_tui(frame).unwrap();
    assert!(rendered.contains("┌─ Loop TUI (rev 0) ─"));
    assert!(rendered.contains("[> Name: Ada_ <]"));
    assert!(rendered.contains("[ [ ] Dark Mode ]"));
    assert!(rendered.contains("[ Env: <Development> ]"));
    assert!(rendered.contains("[ Save ]"));

    let mut surface = SurfaceState::new();
    surface.commit_frame(frame).unwrap();

    let mut session = TuiSession::new(frame).unwrap();
    assert_eq!(session.focused_key(), Some("name"));

    // Tab -> toggle -> select -> button
    session.dispatch_key("Tab");
    assert_eq!(session.focused_key(), Some("dark"));
    let toggle_ev = session.dispatch_key("Space").unwrap();
    assert_eq!(toggle_ev["type"], "change");
    assert_eq!(toggle_ev["value"], true);
    surface.submit_event(&toggle_ev.to_string()).unwrap();

    session.dispatch_key("Tab");
    assert_eq!(session.focused_key(), Some("env"));
    let select_ev = session.dispatch_key("Enter").unwrap();
    assert_eq!(select_ev["type"], "change");
    assert_eq!(select_ev["value"], "prod");
    surface.submit_event(&select_ev.to_string()).unwrap();

    session.dispatch_key("Tab");
    assert_eq!(session.focused_key(), Some("save"));
    let click_ev = session.dispatch_key("Enter").unwrap();
    assert_eq!(click_ev["type"], "activate");
    assert_eq!(click_ev["key"], "save");
    surface.submit_event(&click_ev.to_string()).unwrap();
}

#[path = "support/echo.rs"]
mod echo;

#[tokio::test]
async fn ez_requires_actual_guest_output_and_fences_inspected_plans() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("hello.wasm");
    let run = |args: &[&str]| {
        let opts = TestCli::try_parse_from(
            ["ez", path.to_str().unwrap()]
                .into_iter()
                .chain(args.iter().copied()),
        )
        .unwrap()
        .ez;
        async move {
            let mut output = Vec::new();
            run_with_io(opts, &mut output, &mut Cursor::new(Vec::<u8>::new()), false).await?;
            Ok::<_, anyhow::Error>(String::from_utf8(output)?)
        }
    };
    std::fs::write(&path, wat::parse_str("(module)").unwrap()).unwrap();
    for mode in ["native", "tui"] {
        assert!(
            run(&["--mode", mode])
                .await
                .unwrap_err()
                .to_string()
                .contains("E_EZ_UNSUPPORTED")
        );
    }
    let review: serde_json::Value =
        serde_json::from_str(&run(&["--inspect", "--json"]).await.unwrap()).unwrap();
    assert_eq!(review["supported"], false);
    assert_eq!(review["invoked"], false);
    std::fs::write(&path, echo::fixture("(list u8)", echo::ECHO, "", "")).unwrap();
    let frame = r#"{"revision":7,"root":{"key":"greeting","type":"text","text":"guest result"}}"#;
    let tui = run(&["--input", frame]).await.unwrap();
    assert!(tui.contains("guest result") && tui.contains("rev 7"));
    assert!(
        run(&[])
            .await
            .unwrap_err()
            .to_string()
            .contains("E_EZ_FRAME")
    );
    let review: serde_json::Value = serde_json::from_str(
        &run(&["--mode", "native", "--inspect", "--json"])
            .await
            .unwrap(),
    )
    .unwrap();
    let digest = review["digest"].as_str().unwrap();
    let output: serde_json::Value = serde_json::from_str(
        &run(&["--mode", "native", "--json", "--expect", digest])
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(output["output"], "{}");
    assert!(
        run(&["--mode", "native", "--expect", digest, "--input", "changed"])
            .await
            .unwrap_err()
            .to_string()
            .contains("E_EZ_STALE")
    );
    assert!(
        run(&["--deny"])
            .await
            .unwrap_err()
            .to_string()
            .contains("E_CAPABILITY_DENIED")
    );
    std::fs::write(&path, echo::fixture("(list u8)", "unreachable", "", "")).unwrap();
    assert!(
        run(&["--mode", "native"])
            .await
            .unwrap_err()
            .to_string()
            .contains("E_EZ_INVOKE")
    );
}

async fn spawn_mock_cloud(
    digest: String,
    wasm_bytes: Vec<u8>,
    requested_caps: Vec<String>,
) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let digest = digest.clone();
            let wasm_bytes = wasm_bytes.clone();
            let requested_caps = requested_caps.clone();
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("");
                if first_line.contains(&format!("/api/v1/components/{digest}")) {
                    let body = json!({
                        "component": {
                            "name": "cloud-counter",
                            "version": "1.0.0",
                            "wit_world": "loopkit:ui/app@0.1.0",
                            "requested_capabilities": requested_caps,
                        },
                        "lineage": []
                    })
                    .to_string();
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = socket.write_all(resp.as_bytes()).await;
                } else if first_line.contains(&format!("/api/v1/blobs/{digest}")) {
                    let header = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/wasm\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        wasm_bytes.len()
                    );
                    let _ = socket.write_all(header.as_bytes()).await;
                    let _ = socket.write_all(&wasm_bytes).await;
                } else {
                    let _ = socket
                        .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                        .await;
                }
            });
        }
    });
    format!("http://{addr}")
}

#[tokio::test]
async fn ez_cloud_digest_enforces_capability_grants_and_verifies_sha256() {
    let wasm_bytes = wat::parse_str("(module)").unwrap();
    let digest = sha256_hex(&wasm_bytes);
    let url = spawn_mock_cloud(
        digest.clone(),
        wasm_bytes.clone(),
        vec!["fs:read".into(), "net:fetch".into()],
    )
    .await;

    // Non-TTY without grants -> E_CAPABILITY_DENIED
    let mut out = Vec::new();
    let mut input = Cursor::new(Vec::<u8>::new());
    let err = run_with_io(
        EzOptions {
            component_ref: format!("sha256:{digest}"),
            url: Some(url.clone()),
            token: None,
            mode: "tui".into(),
            grants: vec!["fs:read".into()],
            allow_all: false,
            deny: false,
            input: None,
            inspect: false,
            expect: None,
            json: false,
        },
        &mut out,
        &mut input,
        false,
    )
    .await
    .unwrap_err();
    assert!(err.to_string().contains("E_CAPABILITY_DENIED"));
    assert!(err.to_string().contains("net:fetch"));

    // Explicit --grant for all requested capabilities does not bind providers
    let mut out = Vec::new();
    let mut input = Cursor::new(Vec::<u8>::new());
    let err = run_with_io(
        EzOptions {
            component_ref: digest.clone(),
            url: Some(url.clone()),
            token: None,
            mode: "tui".into(),
            grants: vec!["fs:read".into(), "net:fetch".into()],
            allow_all: false,
            deny: false,
            input: None,
            inspect: false,
            expect: None,
            json: false,
        },
        &mut out,
        &mut input,
        false,
    )
    .await
    .unwrap_err();
    assert!(err.to_string().contains("E_EZ_UNSUPPORTED"));
    let stdout = String::from_utf8(out).unwrap();
    assert!(stdout.contains("cloud-counter (1.0.0)"));
    assert!(stdout.contains("fs:read"));
    assert!(stdout.contains("net:fetch"));
    assert!(!stdout.contains("┌─ Loop TUI (rev 0) ─"));

    // Interactive TTY with "y" does not bind providers
    let mut out = Vec::new();
    let mut input = Cursor::new(b"y\n".to_vec());
    let err = run_with_io(
        EzOptions {
            component_ref: format!("sha256:{digest}"),
            url: Some(url.clone()),
            token: None,
            mode: "native".into(),
            grants: vec![],
            allow_all: false,
            deny: false,
            input: None,
            inspect: false,
            expect: None,
            json: false,
        },
        &mut out,
        &mut input,
        true,
    )
    .await
    .unwrap_err();
    assert!(err.to_string().contains("E_EZ_UNSUPPORTED"));
    let stdout = String::from_utf8(out).unwrap();
    assert!(stdout.contains("Grant capabilities [fs:read, net:fetch]?"));
    assert!(!stdout.contains("\"status\": \"approved\""));

    // Corrupt blob from server -> E_DIGEST_MISMATCH
    let bad_url = spawn_mock_cloud(digest.clone(), b"corrupted".to_vec(), vec![]).await;
    let mut out = Vec::new();
    let mut input = Cursor::new(Vec::<u8>::new());
    let err = run_with_io(
        EzOptions {
            component_ref: digest,
            url: Some(bad_url),
            token: None,
            mode: "tui".into(),
            grants: vec![],
            allow_all: true,
            deny: false,
            input: None,
            inspect: false,
            expect: None,
            json: false,
        },
        &mut out,
        &mut input,
        false,
    )
    .await
    .unwrap_err();
    assert!(err.to_string().contains("E_DIGEST_MISMATCH"));
}
