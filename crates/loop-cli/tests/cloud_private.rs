//! Run only a relocated CLI against a disposable fixture on the desk's one HTTP origin.
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use loop_cloud::blob::sha256_hex;
use serde_json::{Value, json};
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    path::Path,
    process::{Command, Stdio},
    time::{Duration, Instant},
};

const ORIGIN: &str = "http://localhost:8791";
const ORG: &str = "11111111-1111-4111-8111-111111111111";
const PROJECT: &str = "22222222-2222-4222-8222-222222222222";
const REG_ORG: &str = "org_0123456789abcdef";
const REG_PROJECT: &str = "prj_0123456789abcdef";
const RELEASE: &str = "abcdef0123456789abcdef0123456789";
const SCOPE: [&str; 6] = ["--origin", ORIGIN, "--org-id", ORG, "--project-id", PROJECT];

type Step = (&'static str, Value, u16, Value);

fn respond(mut socket: TcpStream, (route, body, status, reply): Step) {
    socket.set_nonblocking(false).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let mut reader = BufReader::new(&mut socket);
    let mut lines = reader.by_ref().lines();
    assert_eq!(
        lines.next().unwrap().unwrap(),
        format!("POST /api/registry/{route} HTTP/1.1")
    );
    let headers: Vec<_> = lines
        .map(Result::unwrap)
        .take_while(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase())
        .collect();
    assert!(headers.iter().any(|h| h == "cache-control: no-store"));
    assert!(
        headers
            .iter()
            .any(|h| h == "content-type: application/json")
    );
    let auth = headers
        .iter()
        .find_map(|h| h.strip_prefix("authorization: "));
    assert_eq!(auth, (route == "execute").then_some("bearer grant-secret"));
    let length = headers
        .iter()
        .find_map(|h| h.strip_prefix("content-length: "))
        .unwrap()
        .parse::<usize>()
        .unwrap();
    assert!(length < 768 * 1024);
    let mut raw = vec![0; length];
    reader.read_exact(&mut raw).unwrap();
    assert!(
        serde_json::from_slice::<Value>(&raw).unwrap() == body,
        "wrong {route} payload"
    );
    let text = reply.to_string();
    write!(socket, "HTTP/1.1 {status} Fixture\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{text}", text.len()).unwrap();
}

fn run(
    root: &Path,
    args: &[&str],
    server: Option<&TcpListener>,
    steps: Vec<Step>,
    success: bool,
) -> String {
    let binary = root.join(format!("relocated{}", std::env::consts::EXE_SUFFIX));
    let mut child = Command::new(binary)
        .current_dir(root)
        .env("HOME", root)
        .env("USERPROFILE", root)
        .env("LOOP_CLOUD_TOKEN", "ambient-secret")
        .env("LOOP_CLOUD_URL", ORIGIN)
        .env("HTTP_PROXY", "http://127.0.0.1:1")
        .env("NO_PROXY", "")
        .args(["cloud", "private"])
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(Stdio::null())
        .spawn()
        .unwrap();
    let mut steps = steps.into_iter();
    let start = Instant::now();
    while child.try_wait().unwrap().is_none() {
        if start.elapsed() > Duration::from_secs(20) {
            let _ = child.kill();
            let _ = child.wait();
            panic!("private command timed out");
        }
        if let Some(server) = server {
            match server.accept() {
                Ok((socket, _)) => {
                    respond(socket, steps.next().expect("unexpected network action"))
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => (),
                Err(e) => panic!("{e}"),
            }
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    let output = child.wait_with_output().unwrap();
    let stdout = String::from_utf8(output.stdout).unwrap();
    let stderr = String::from_utf8(output.stderr).unwrap();
    for secret in [
        "device-secret",
        "grant-secret",
        "ambient-secret",
        "untrusted.example",
        "remote-error",
    ] {
        assert!(!stdout.contains(secret) && !stderr.contains(secret));
    }
    assert_eq!(output.status.success(), success, "{stdout}\n{stderr}");
    assert!(steps.next().is_none(), "missing registry request: {stderr}");
    stdout
}

fn approval(intent: Value) -> Vec<Step> {
    vec![
        (
            "start",
            json!({"intent":intent,"orgId":ORG,"projectId":PROJECT}),
            200,
            json!({"userCode":"ABCD-1234","deviceCode":"device-secret","url":"https://untrusted.example"}),
        ),
        (
            "poll",
            json!({"deviceCode":"device-secret"}),
            200,
            json!({"token":"grant-secret","orgId":ORG,"projectId":PROJECT,"expiresAt":4102444800000_u64}),
        ),
    ]
}

#[test]
fn relocated_private_release_round_trip_and_offline_pins() {
    // Bind before starting any client. Never contact an existing staging desk.
    let listener =
        TcpListener::bind("127.0.0.1:8791").expect("test needs exclusive local desk port 8791");
    listener.set_nonblocking(true).unwrap();
    let server = Some(&listener);
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    assert!(!root.starts_with(env!("CARGO_MANIFEST_DIR")));
    fs::copy(
        env!("CARGO_BIN_EXE_loop"),
        root.join(format!("relocated{}", std::env::consts::EXE_SUFFIX)),
    )
    .unwrap();
    // A Component with one opaque custom section, at the exact byte limit.
    let mut bytes = b"\0asm\x0d\0\x01\0\0\xf4\xff\x1f\0".to_vec();
    bytes.resize(512 * 1024, 0xff);
    let digest = sha256_hex(&bytes);
    fs::write(root.join("original.wasm"), &bytes).unwrap();
    let publish = [
        &["publish"][..],
        &SCOPE,
        &[
            "--wasm",
            "original.wasm",
            "--name",
            "demo",
            "--version",
            "1.0.0",
            "--world",
            "demo",
        ],
    ]
    .concat();
    let fetch = [
        &["fetch"][..],
        &SCOPE,
        &[
            "--release-id",
            RELEASE,
            "--digest",
            &digest,
            "--cache",
            "cache",
            "--out",
            "fetched.wasm",
        ],
    ]
    .concat();
    let pins = json!({"origin":ORIGIN,"orgId":ORG,"projectId":PROJECT,"registryOrgId":REG_ORG,"registryProjectId":REG_PROJECT,"releaseId":RELEASE,"digest":digest});
    let mut receipt = json!({"orgId":ORG,"projectId":PROJECT,"registryOrgId":REG_ORG,"registryProjectId":REG_PROJECT,
        "release":{"name":"demo","version":"1.0.0","world":"demo","releaseId":RELEASE,"digest":digest,"capabilities":[]}});
    let mut steps = approval(
        json!({"action":"publish","name":"demo","version":"1.0.0","world":"demo","digest":digest}),
    );
    steps.insert(
        1,
        (
            "poll",
            json!({"deviceCode":"device-secret"}),
            202,
            json!({}),
        ),
    );
    steps.push((
        "execute",
        json!({"wasmBase64":BASE64.encode(&bytes)}),
        200,
        receipt.clone(),
    ));
    let check_online = |stdout: String| {
        let (review, prompt) = stdout.split_once("Open ").unwrap();
        assert!(review.contains(&digest) && review.contains(ORG) && review.contains(PROJECT));
        assert!(
            review.contains("publish") || (review.contains("fetch") && review.contains(RELEASE))
        );
        assert!(prompt.contains(ORIGIN) && prompt.contains("ABCD-1234"));
        assert_eq!(
            serde_json::from_str::<Value>(stdout.lines().last().unwrap()).unwrap(),
            pins
        );
    };
    check_online(run(root, &publish, server, steps, true));
    let intent = json!({"action":"fetch","releaseId":RELEASE,"digest":digest});
    let mut wrong_grant = approval(intent.clone());
    wrong_grant[1].3["projectId"] = json!(ORG);
    run(root, &fetch, server, wrong_grant, false);
    receipt["wasmBase64"] = json!(BASE64.encode(b"\0asm\x0d\0\x01\0"));
    let mut corrupt = approval(intent.clone());
    corrupt.push(("execute", json!({}), 200, receipt.clone()));
    run(root, &fetch, server, corrupt, false);
    assert!(!root.join("fetched.wasm").exists() && !root.join("cache").exists());
    receipt["wasmBase64"] = json!(BASE64.encode(&bytes));
    let mut steps = approval(intent);
    steps.push(("execute", json!({}), 200, receipt));
    check_online(run(root, &fetch, server, steps, true));
    assert_eq!(fs::read(root.join("fetched.wasm")).unwrap(), bytes);
    run(root, &fetch, server, vec![], false);
    drop(listener);

    let mut offline = fetch.clone();
    offline[0] = "offline";
    *offline.last_mut().unwrap() = "offline.wasm";
    offline.extend([
        "--registry-org-id",
        REG_ORG,
        "--registry-project-id",
        REG_PROJECT,
    ]);
    let stdout = run(root, &offline, None, vec![], true);
    assert_eq!(serde_json::from_str::<Value>(&stdout).unwrap(), pins);
    assert_eq!(fs::read(root.join("offline.wasm")).unwrap(), bytes);
    fs::write(root.join("offline.wasm"), b"keep").unwrap();
    run(root, &offline, None, vec![], false);
    assert_eq!(fs::read(root.join("offline.wasm")).unwrap(), b"keep");
    fn change<'a>(args: &mut [&'a str], flag: &str, value: &'a str) {
        let i = args.iter().position(|s| *s == flag).unwrap();
        args[i + 1] = value;
    }
    change(&mut offline, "--out", "denied.wasm");
    for (flag, other) in [
        ("--origin", "https://cloud.example"),
        ("--org-id", PROJECT),
        ("--project-id", ORG),
        ("--registry-org-id", "org_0123456789abcdee"),
        ("--registry-project-id", "prj_0123456789abcdee"),
        ("--release-id", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
        (
            "--digest",
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        ),
    ] {
        let mut wrong = offline.clone();
        change(&mut wrong, flag, other);
        run(root, &wrong, None, vec![], false);
    }
    let files = fs::read_dir(root.join("cache"))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(files.len(), 1);
    let cached = files[0].path();
    assert_eq!(fs::read(&cached).unwrap(), bytes);
    bytes[123] ^= 1;
    fs::write(cached, &bytes).unwrap();
    run(root, &offline, None, vec![], false);
    assert!(!root.join("denied.wasm").exists());
    assert!(!root.join(".loop").exists());
}
