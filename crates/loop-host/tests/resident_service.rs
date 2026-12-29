//! Real loopback and filesystem tests. No installed host, browser or live credentials.
use anyhow::{Result, bail, ensure};
use loop_host::resident::{
    BrowserAccess, Client, Handler, Job, Reply, Request, Server, Session, Snapshot, Status,
};
use serde_json::{Value, json};
use std::{
    fs,
    io::{Read, Write},
    net::{SocketAddr, TcpStream},
    sync::{
        Arc, Barrier,
        atomic::{AtomicUsize, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

const OWNER: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const READER: &str = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
const ORIGIN: &str = "http://127.0.0.1:31111";

#[derive(Default, Clone)]
struct Engine(Arc<AtomicUsize>);
impl Handler for Engine {
    fn plan(&self, input: Value) -> Result<Value> {
        Ok(json!({"preview": input}))
    }
    fn execute(&self, input: Value, approval: String, job: Job) -> Result<Value> {
        ensure!(approval == "reviewed-private", "not approved");
        self.0.fetch_add(1, Ordering::SeqCst);
        job.publish(json!("private-progress"))?;
        if input == "watch" {
            let end = Instant::now() + Duration::from_secs(10);
            while !job.cancellation.is_cancelled() {
                ensure!(Instant::now() < end, "test timed out");
                thread::sleep(Duration::from_millis(2));
            }
            bail!("cancelled");
        }
        Ok(json!("private-result"))
    }
}
fn execute(input: &str) -> Request {
    Request::Execute {
        id: "shared".into(),
        input: json!(input),
        approval: "reviewed-private".into(),
    }
}
fn observe() -> Request {
    Request::Observe {
        id: "shared".into(),
    }
}
fn snapshot(reply: Reply) -> Snapshot {
    let Reply::Job { job } = reply else {
        panic!("expected job")
    };
    job
}
fn wait(client: &Client, expected: Status) -> Result<Snapshot> {
    let end = Instant::now() + Duration::from_secs(5);
    loop {
        let job = snapshot(client.call(observe())?);
        if job.summary.status == expected && (expected != Status::Running || job.progress.is_some())
        {
            return Ok(job);
        }
        ensure!(Instant::now() < end, "waiting for {expected:?}: {job:?}");
        thread::sleep(Duration::from_millis(5));
    }
}

#[test]
fn two_clients_share_one_watch_rejoin_cancel_and_fence() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let engine = Engine::default();
    let session = Session::open(dir.path(), engine.clone())?;
    assert!(Session::open(dir.path(), engine.clone()).is_err());
    let server = Server::bind(session, 0, OWNER, None)?;
    let addr = server.addr();
    let epoch = server.epoch();
    let peer = || Client::new(addr, OWNER, epoch);
    assert!(
        Client::new(addr, READER, epoch)?
            .call(execute("watch"))
            .is_err()
    );
    assert!(
        Client::new(addr, OWNER, epoch + 1)?
            .call(execute("watch"))
            .is_err()
    );
    assert_eq!(
        peer()?.call(Request::Plan {
            input: json!("watch")
        })?,
        Reply::Plan {
            plan: json!({"preview":"watch"})
        }
    );
    assert_eq!(engine.0.load(Ordering::SeqCst), 0);
    let gate = Arc::new(Barrier::new(2));
    let a = gate.clone();
    let first = peer()?;
    let starter = thread::spawn(move || {
        a.wait();
        first.call(execute("watch"))
    });
    gate.wait();
    let other = peer()?.call(execute("watch"))?;
    assert_eq!(
        snapshot(starter.join().unwrap()?).summary,
        snapshot(other).summary
    );
    let reconnect = peer()?;
    let running = wait(&reconnect, Status::Running)?;
    assert_eq!(running.progress, Some(json!("private-progress")));
    assert!(
        reconnect
            .call(execute("changed"))
            .unwrap_err()
            .to_string()
            .contains("CONFLICT")
    );
    let mut changed = execute("watch");
    if let Request::Execute { approval, .. } = &mut changed {
        approval.push('x');
    }
    assert!(reconnect.call(changed).is_err());
    let cancel = Request::Cancel {
        id: "shared".into(),
    };
    reconnect.call(cancel.clone())?;
    wait(&peer()?, Status::Cancelled)?;
    assert_eq!(
        snapshot(peer()?.call(cancel)?).summary.status,
        Status::Cancelled
    );
    server.shutdown()?;
    let reopened = Session::open(dir.path(), engine.clone())?;
    assert!(reopened.epoch() > epoch);
    assert_eq!(
        snapshot(reopened.call(execute("watch"))?).summary.status,
        Status::Cancelled
    );
    assert_eq!(engine.0.load(Ordering::SeqCst), 1);
    Ok(())
}

#[test]
fn recovery_never_replays_incomplete_effects_or_stores_secrets() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let engine = Engine::default();
    let session = Session::open(dir.path(), engine.clone())?;
    session.call(execute("watch"))?;
    let path = dir.path().join("receipts.json");
    // Copy the actual pre-effect durable claim: this is the disk state observed
    // if the process is interrupted after admission but before terminal sync.
    let interrupted = fs::read(&path)?;
    let receipt = std::str::from_utf8(&interrupted)?;
    assert!(receipt.contains("running"));
    assert!(!receipt.contains("private") && !receipt.contains("watch"));
    session.shutdown()?;
    assert!(session.call(Request::List).is_err());
    fs::write(&path, interrupted)?;
    let before = engine.0.load(Ordering::SeqCst);
    let second = Session::open(dir.path(), engine.clone())?;
    assert_eq!(
        snapshot(second.call(execute("watch"))?).summary.status,
        Status::Unknown
    );
    assert!(second.call(execute("new")).is_err());
    second.shutdown()?;
    let third = Session::open(dir.path(), engine.clone())?;
    assert_eq!(
        snapshot(third.call(observe())?).summary.status,
        Status::Unknown
    );
    assert_eq!(engine.0.load(Ordering::SeqCst), before);
    third.shutdown()?;
    fs::write(path, b"{broken")?;
    assert!(Session::open(dir.path(), engine.clone()).is_err());
    let missing = tempfile::tempdir()?;
    fs::write(missing.path().join("owner.lock"), [0])?;
    assert!(Session::open(missing.path(), engine).is_err());
    Ok(())
}

fn raw(addr: SocketAddr, method: &str, token: &str, extra: &str, body: &str) -> Result<String> {
    let mut stream = TcpStream::connect(addr)?;
    stream.set_read_timeout(Some(Duration::from_secs(5)))?;
    let request = format!(
        "{method} /v1 HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {token}\r\n{extra}Content-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(request.as_bytes())?;
    let mut response = String::new();
    stream.read_to_string(&mut response)?;
    Ok(response)
}

#[test]
fn browser_is_explicit_metadata_only_even_with_owner_bearer() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let engine = Engine::default();
    assert!(BrowserAccess::new("null", READER).is_err());
    assert!(BrowserAccess::new("http://example.org:80", READER).is_err());
    assert!(BrowserAccess::new(ORIGIN, "short").is_err());
    let session = Session::open(dir.path(), engine.clone())?;
    assert!(Server::bind(session, 0, OWNER, Some(BrowserAccess::new(ORIGIN, OWNER)?)).is_err());
    let session = Session::open(dir.path(), engine.clone())?;
    let server = Server::bind(session, 0, OWNER, Some(BrowserAccess::new(ORIGIN, READER)?))?;
    let addr = server.addr();
    let epoch = server.epoch();
    let owner = Client::new(addr, OWNER, epoch)?;
    owner.call(execute("once"))?;
    let job = wait(&owner, Status::Completed)?;
    assert_eq!(job.result, Some(json!("private-result")));
    let origin = format!("Origin: {ORIGIN}\r\n");
    let preflight = raw(
        addr,
        "OPTIONS",
        READER,
        &format!("{origin}Access-Control-Request-Method: POST\r\n"),
        "",
    )?;
    assert!(preflight.starts_with("HTTP/1.1 204"));
    assert!(preflight.contains("Access-Control-Allow-Headers: Authorization, Content-Type"));
    let observation = json!({"epoch":epoch,"op":"observe","id":"shared"}).to_string();
    for body in [
        &observation,
        &json!({"epoch":epoch,"op":"list"}).to_string(),
    ] {
        let response = raw(addr, "POST", READER, &origin, body)?;
        assert!(response.starts_with("HTTP/1.1 200"));
        assert!(response.contains("completed") && response.contains(ORIGIN));
        for private in ["private", "digest", OWNER, READER] {
            assert!(!response.contains(private));
        }
    }
    for (token,headers,body) in [
        (READER, "", observation.clone()), (OWNER, &origin, observation.clone()),
        (READER, "Origin: null\r\n", observation.clone()),
        (READER,&origin,json!({"epoch":epoch,"op":"cancel","id":"shared"}).to_string()),
        (READER,&origin,json!({"epoch":epoch,"op":"plan","input":0}).to_string()),
        (READER,&origin,json!({"epoch":epoch,"op":"execute","id":"new","input":0,"approval":"reviewed-private"}).to_string()),
        (OWNER,"Content-Length: 1\r\n",observation.clone()),
        (OWNER,"Transfer-Encoding: chunked\r\n",observation.clone()),
        (OWNER,"Host: example.org\r\n",observation.clone()),
        (OWNER,"",format!(r#"{{"epoch":{epoch},"op":"unknown"}}"#)),
    ] {
        let response = raw(addr,"POST",token,headers,&body)?;
        assert!(response.starts_with("HTTP/1.1 403"),"{response}");
        assert!(!response.contains(token));
    }
    assert_eq!(engine.0.load(Ordering::SeqCst), 1);
    server.shutdown()?;
    let restarted = Session::open(dir.path(), engine.clone())?;
    let replay = snapshot(restarted.call(execute("once"))?);
    assert_eq!(replay.summary, job.summary);
    assert_eq!(replay.result, None);
    assert_eq!(replay.progress, None);
    assert_eq!(engine.0.load(Ordering::SeqCst), 1);
    Ok(())
}

#[test]
fn rejection_and_oversize_never_admit_or_repeat_effects() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let engine = Engine::default();
    let server = Server::bind(Session::open(dir.path(), engine.clone())?, 0, OWNER, None)?;
    let owner = Client::new(server.addr(), OWNER, server.epoch())?;
    let mut oversized = TcpStream::connect(server.addr())?;
    oversized.set_read_timeout(Some(Duration::from_secs(2)))?;
    let head = format!(
        "POST /v1 HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {OWNER}\r\nContent-Type: application/json\r\nContent-Length: 524289\r\n\r\n",
        server.addr()
    );
    oversized.write_all(head.as_bytes())?;
    let mut answer = String::new();
    oversized.read_to_string(&mut answer)?;
    assert!(answer.starts_with("HTTP/1.1 403"));
    assert_eq!(owner.call(Request::List)?, Reply::List { jobs: vec![] });
    let rejected = Request::Execute {
        id: "shared".into(),
        input: json!("once"),
        approval: "unapproved".into(),
    };
    owner.call(rejected.clone())?;
    wait(&owner, Status::Failed)?;
    assert_eq!(
        snapshot(owner.call(rejected)?).summary.status,
        Status::Failed
    );
    assert!(owner.call(execute("once")).is_err());
    assert_eq!(engine.0.load(Ordering::SeqCst), 0);
    server.shutdown()
}

#[test]
fn owner_drop_cancels_worker_before_releasing_lock() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let engine = Engine::default();
    let session = Session::open(dir.path(), engine.clone())?;
    let server = Server::bind(session, 0, OWNER, None)?;
    let client = Client::new(server.addr(), OWNER, server.epoch())?;
    client.call(execute("watch"))?;
    wait(&client, Status::Running)?;
    drop(server);
    let session = Session::open(dir.path(), engine)?;
    assert_eq!(
        snapshot(session.call(observe())?).summary.status,
        Status::Cancelled
    );
    assert!(
        session
            .call(Request::Plan {
                input: json!("x".repeat(129 << 10))
            })
            .is_err()
    );
    Ok(())
}

#[test]
fn reservations_protect_workers_and_rotate_on_renewal() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let open = |limit| Session::with_workers(dir.path(), Engine::default(), limit);
    assert!(open(0).is_err() && open(9).is_err());
    let session = open(2)?;
    assert_eq!(session.epoch(), 1);
    let reserve = Request::Reserve { ttl_ms: 60_000 };
    for ttl_ms in [0, 60_001] {
        assert!(session.call(Request::Reserve { ttl_ms }).is_err());
    }
    let Reply::Reservation { lease: first } = session.call(reserve.clone())? else {
        panic!("missing lease")
    };
    let Reply::Reservation { lease } = session.call(Request::Renew {
        lease: first,
        ttl_ms: 60_000,
    })?
    else {
        panic!("missing renewal")
    };
    assert!(session.call(Request::Release { lease: first }).is_err());
    assert!(session.call(Request::Renew { lease, ttl_ms: 0 }).is_err());
    session.call(execute("watch"))?;
    assert!(session.call(reserve.clone()).is_err());
    assert!(matches!(
        session.call(Request::Inspect)?,
        Reply::Capacity {
            running: 1,
            reserved: 1,
            available: 0,
            ..
        }
    ));
    let submit = |id: &str| Request::ExecuteReserved {
        id: id.into(),
        lease,
        input: json!("watch"),
        approval: "reviewed-private".into(),
    };
    // Conflict preserves the hold. A successful claim consumes it exactly once.
    assert!(session.call(submit("shared")).is_err());
    session.call(submit("second"))?;
    assert!(session.call(submit("third")).is_err());
    assert!(session.call(Request::Release { lease }).is_err());
    assert!(matches!(
        session.call(Request::Inspect)?,
        Reply::Capacity {
            running: 2,
            reserved: 0,
            available: 0,
            ..
        }
    ));
    session.shutdown()?;
    let next = open(2)?;
    next.call(reserve.clone())?;
    next.call(reserve)?;
    assert!(next.call(Request::Release { lease }).is_err());
    assert!(matches!(
        next.call(Request::Inspect)?,
        Reply::Capacity {
            running: 0,
            reserved: 2,
            available: 0,
            ..
        }
    ));
    next.shutdown()
}
