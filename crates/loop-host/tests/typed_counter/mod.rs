//! A deliberately serial application protocol. Each connection owns a fresh
//! vat and one resource. There is no background writer or retry queue.
mod consumer;
mod server;

use super::{Control, LIMIT, signal, wait};
use consumer::Counter;
use iroh::{
    Endpoint, EndpointAddr,
    endpoint::{Connection, ConnectionError, RecvStream, SendStream, presets},
};
use loop_captp::{
    CapRef, CapabilityKey, EndpointId, Frame, ImportId, QuestionId, RpcError, TableStats, Vat,
    WitCapabilityHandle, encode_frame,
    iroh_transport::{CAPTP_ALPN, read_frame, to_captp_endpoint_id as id, write_frame},
    tables::{QuestionState, ResolvedQuestion},
};
use std::{process::Stdio, sync::Arc};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::Command,
    time::timeout,
};

fn key() -> CapabilityKey {
    CapabilityKey::new("loopkit:fixture/counters", "0.1.0").unwrap()
}

#[derive(Default)]
struct State {
    value: u32,
    writes: u32,
}
impl State {
    fn read(&self) -> u32 {
        self.value
    }
    fn add(&mut self, delta: u32) -> u32 {
        self.value = self.value.checked_add(delta).unwrap();
        self.writes += 1;
        self.value
    }
}
impl Counter for State {
    fn read(&mut self) -> u32 {
        State::read(self)
    }
    fn add(&mut self, delta: u32) -> Option<u32> {
        Some(State::add(self, delta))
    }
    fn release(&mut self) {}
}

async fn endpoint() -> Endpoint {
    let ep = Endpoint::builder(presets::Minimal)
        .alpns(vec![CAPTP_ALPN.to_vec()])
        .bind_addr(std::net::SocketAddr::from(([127, 0, 0, 1], 0)))
        .unwrap()
        .bind()
        .await
        .unwrap();
    assert!(ep.addr().ip_addrs().any(|ip| ip.ip().is_loopback()));
    assert!(ep.addr().ip_addrs().all(|ip| ip.ip().is_loopback()));
    ep
}

async fn closed(conn: &Connection, code: u32) {
    let reason = conn.closed().await;
    assert!(
        matches!(&reason, ConnectionError::ApplicationClosed(f) if f.error_code == code.into()),
        "{reason:?}"
    );
}

// Import indices can repeat across vats. Keep the connection identity with
// every handle, including any copies still held when the connection dies.
#[derive(Clone)]
struct Handle {
    session: Arc<()>,
    import: ImportId,
}
struct Session {
    conn: Connection,
    peer: EndpointId,
    tx: SendStream,
    rx: RecvStream,
    vat: Vat,
    active: Option<Arc<()>>,
    sent: usize,
    received: usize,
}

impl Session {
    async fn open(ep: &Endpoint, addr: &EndpointAddr) -> (Self, Handle) {
        let conn = ep.connect(addr.clone(), CAPTP_ALPN).await.unwrap();
        assert_eq!(conn.remote_id(), addr.id);
        let peer = id(conn.remote_id());
        let (tx, rx) = conn.open_bi().await.unwrap();
        let mut vat = Vat::new(id(ep.id()));
        let q = vat.bootstrap(peer);
        let session = Arc::new(());
        let mut s = Self {
            conn,
            peer,
            tx,
            rx,
            vat,
            active: Some(session.clone()),
            sent: 0,
            received: 0,
        };
        s.send().await;
        let ResolvedQuestion::RemoteCap {
            peer: from,
            import_id,
            key: contract,
        } = s.reply(q).await.unwrap()
        else {
            panic!("missing counter")
        };
        assert_eq!((from, contract), (peer, key()));
        (
            s,
            Handle {
                session,
                import: import_id,
            },
        )
    }

    async fn send(&mut self) {
        let frames = self.vat.drain_outbound(self.peer);
        assert_eq!(frames.len(), 1);
        let frame = &frames[0];
        self.sent += 4 + encode_frame(frame).unwrap().len();
        write_frame(&mut self.tx, frame).await.unwrap();
    }

    async fn reply(&mut self, q: QuestionId) -> Result<ResolvedQuestion, RpcError> {
        assert_eq!(self.vat.peer_table_stats(self.peer).questions, 1);
        let Ok(Some(frame)) = read_frame(&mut self.rx).await else {
            self.active = None;
            self.vat.disconnect_peer(self.peer);
            self.drained();
            return Err(RpcError::Disconnected);
        };
        assert!(matches!(&frame, Frame::Return { answer_id, .. } if answer_id.0 == q.0));
        self.received += 4 + encode_frame(&frame).unwrap().len();
        self.vat.receive_frame(self.peer, frame);
        let result = match self.vat.question_state(self.peer, q).unwrap() {
            QuestionState::Resolved(r) => Ok(r.clone()),
            QuestionState::Failed(e) => Err(e.clone()),
            _ => panic!("expected terminal reply"),
        };
        self.finish(q).await;
        result
    }

    async fn finish(&mut self, q: QuestionId) {
        self.vat.finish_question(self.peer, q, false).unwrap();
        self.send().await;
    }

    async fn begin(&mut self, h: &Handle, delta: Option<u32>) -> Result<QuestionId, RpcError> {
        if !self
            .active
            .as_ref()
            .is_some_and(|s| Arc::ptr_eq(s, &h.session))
        {
            return Err(RpcError::Disconnected);
        }
        if self.vat.peer_table_stats(self.peer).questions != 0 {
            return Err(RpcError::Denied);
        }
        let (method, bytes) = match delta {
            Some(n) => ("add", n.to_le_bytes().to_vec()),
            None => ("read", Vec::new()),
        };
        let q = self
            .vat
            .call_import(self.peer, h.import, method, bytes, None)?;
        let borrow = WitCapabilityHandle::borrowed(
            CapRef::Remote {
                peer: self.peer,
                import_id: h.import,
            },
            key(),
            q.0.into(),
        );
        assert_eq!(
            self.vat
                .provide_wit_handoff(&borrow, self.vat.endpoint_id()),
            Err(RpcError::Denied)
        );
        self.send().await;
        Ok(q)
    }

    async fn call(&mut self, h: &Handle, delta: Option<u32>) -> Result<u32, RpcError> {
        let q = self.begin(h, delta).await?;
        let ResolvedQuestion::Bytes(bytes) = self.reply(q).await? else {
            panic!("unexpected counter response")
        };
        Ok(u32::from_le_bytes(bytes.try_into().unwrap()))
    }

    fn drained(&self) {
        assert_eq!(self.vat.peer_table_stats(self.peer), TableStats::default());
        assert!(self.vat.peers_with_outbound().is_empty());
        println!(
            "counter consumer -> owner {} bytes, owner -> consumer {} bytes (CapTP frames)",
            self.sent, self.received
        );
    }

    async fn release(&mut self, h: &Handle) {
        assert!(Arc::ptr_eq(&self.active.take().unwrap(), &h.session));
        self.vat.release_import(self.peer, h.import, 1).unwrap();
        self.send().await;
        self.drained();
        closed(&self.conn, 0).await;
    }
}

struct Proxy(Session, Handle);
impl Counter for Proxy {
    fn read(&mut self) -> u32 {
        wait(self.0.call(&self.1, None)).unwrap()
    }
    fn add(&mut self, delta: u32) -> Option<u32> {
        match wait(self.0.call(&self.1, Some(delta))) {
            Ok(value) => Some(value),
            Err(RpcError::Denied) => None,
            Err(e) => panic!("unexpected write failure: {e}"),
        }
    }
    fn release(&mut self) {
        wait(self.0.release(&self.1));
    }
}

const OWNER: &str = "LOOP_TEST_COUNTER_OWNER";

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn typed_service() {
    let ep = endpoint().await;
    if std::env::var_os(OWNER).is_some() {
        signal(&serde_json::to_string(&ep.addr()).unwrap());
        let mut line = String::new();
        std::io::stdin().read_line(&mut line).unwrap();
        server::serve(&ep, serde_json::from_str(&line).unwrap()).await;
    } else {
        timeout(LIMIT, client(&ep)).await.expect("counter deadline");
    }
    ep.close().await;
}

async fn client(ep: &Endpoint) {
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "typed_counter::typed_service", "--nocapture"])
        .env(OWNER, "1")
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    assert_ne!(child.id().unwrap(), std::process::id());
    let mut control = Control {
        tx: child.stdin.take().unwrap(),
        rx: BufReader::new(child.stdout.take().unwrap()).lines(),
    };
    let addr: EndpointAddr = serde_json::from_str(&control.receive().await).unwrap();
    control
        .send(&serde_json::to_string(&id(ep.id())).unwrap())
        .await;

    let stranger = endpoint().await;
    assert_ne!(stranger.id(), ep.id());
    let denied = stranger.connect(addr.clone(), CAPTP_ALPN).await.unwrap();
    closed(&denied, 1).await;
    stranger.close().await;

    let local = consumer::run(State::default());
    assert_eq!(local, (0, Some(5), 5));
    let (s, h) = Session::open(ep, &addr).await;
    assert_eq!(consumer::run(Proxy(s, h)), local);
    let (s, h) = Session::open(ep, &addr).await;
    assert_eq!(consumer::run(Proxy(s, h)), (5, None, 5));

    // Bypass the consumer to exercise the owner's independent refusal of
    // a capability argument, even when it names a real export.
    let (mut s, h) = Session::open(ep, &addr).await;
    let cap = CapRef::Remote {
        peer: s.peer,
        import_id: h.import,
    };
    let q = s
        .vat
        .call_import(s.peer, h.import, "read", vec![], Some(cap))
        .unwrap();
    s.send().await;
    assert_eq!(s.reply(q).await, Err(RpcError::Disconnected));
    closed(&s.conn, 3).await;

    let (mut s, h) = Session::open(ep, &addr).await;
    for _ in 0..3 {
        assert_eq!(s.call(&h, None).await, Ok(5));
    }
    assert_eq!(s.call(&h, None).await, Err(RpcError::Denied));
    s.release(&h).await;

    let (mut s, h) = Session::open(ep, &addr).await;
    let pending = s.begin(&h, Some(7)).await.unwrap();
    assert_eq!(s.begin(&h, None).await, Err(RpcError::Denied));
    s.finish(pending).await;
    assert_eq!(s.call(&h, None).await, Ok(5));
    s.release(&h).await;

    // Lost reply after commit. Never resubmit the delta. Reconcile on a
    // new grant even when the new vat reuses the same numerical index.
    let (mut s, old) = Session::open(ep, &addr).await;
    assert_eq!(s.call(&old, Some(5)).await, Err(RpcError::Disconnected));
    closed(&s.conn, 2).await;
    let (mut fresh, h) = Session::open(ep, &addr).await;
    assert_eq!(h.import, old.import);
    assert_eq!(fresh.call(&old, None).await, Err(RpcError::Disconnected));
    assert_eq!(fresh.call(&h, None).await, Ok(10));
    fresh.release(&h).await;
    assert!(child.wait().await.unwrap().success());
}
