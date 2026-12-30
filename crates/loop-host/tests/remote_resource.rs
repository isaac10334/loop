//! Native, loopback-only conformance test. The test binary runs twice, each
//! process with its own Wasmtime store and iroh identity. Pipes synchronize
//! fixture actions; all guest reads and transfers go through the CapTP stream.
#![cfg(not(target_family = "wasm"))]

mod typed_counter;

use loop_captp::{
    CallResult, CapRef, CapabilityHandler, CapabilityKey, DispatchContext, EndpointId, ImportId,
    LocalCapId, QuestionId, RpcError, TableStats, WitCapabilityHandle,
    iroh_transport::IrohVatEndpoint, tables::ResolvedQuestion,
};
use std::{
    io::{BufRead, Write},
    process::Stdio,
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
    time::timeout,
};
use wasmtime::{
    Engine, Store,
    component::{Component, Linker, Resource, ResourceTable, ResourceType},
};

const OWNER: &str = "LOOP_TEST_COMPONENT_LEASE_OWNER";
const LIMIT: Duration = Duration::from_secs(30);
const VALUE: u32 = 42;
const ACCEPTED: u32 = 1;
const REVOKED: u32 = 2;
const DISCONNECTED: u32 = 3;

fn key() -> CapabilityKey {
    CapabilityKey::new("loop:test/lease", "0.1.0").unwrap()
}

// One connection, no reconnect or numerical ID reuse within this fixture.
struct Remote {
    vat: Arc<IrohVatEndpoint>,
    peer: EndpointId,
    import: ImportId,
}
impl Remote {
    async fn acquire(vat: &Arc<IrohVatEndpoint>, peer: EndpointId) -> Self {
        let q = vat.bootstrap(peer).await.unwrap();
        let ResolvedQuestion::RemoteCap {
            peer: from,
            import_id,
            key: contract,
        } = finish(vat, peer, q).await.unwrap()
        else {
            panic!("missing lease")
        };
        assert_eq!(from, peer);
        assert_eq!(contract, key());
        Self {
            vat: Arc::clone(vat),
            peer,
            import: import_id,
        }
    }

    async fn invoke(&self, transfer: bool) -> Result<u32, RpcError> {
        if self.vat.with_vat(|v| v.peer_table_stats(self.peer)).imports == 0 {
            return Err(RpcError::Disconnected);
        }
        let cap = CapRef::Remote {
            peer: self.peer,
            import_id: self.import,
        };
        let (method, arg) = if transfer {
            let owned = WitCapabilityHandle::owned(cap, key());
            owned.ensure_transferable()?;
            ("take", Some(owned.cap_ref()))
        } else {
            ("read", None)
        };
        let q = self
            .vat
            .call_import(self.peer, self.import, method, vec![], arg)
            .await?;
        match finish(&self.vat, self.peer, q).await? {
            ResolvedQuestion::Bytes(bytes) => Ok(u32::from_le_bytes(bytes.try_into().unwrap())),
            _ => Err(RpcError::Denied),
        }
    }

    async fn release(self) {
        let stats = self.vat.with_vat(|v| v.peer_table_stats(self.peer));
        if stats.imports != 0 {
            self.vat
                .with_vat(|v| v.release_import(self.peer, self.import, 1))
                .unwrap();
            self.vat.flush(self.peer).await.unwrap();
        }
    }
}

async fn finish(
    vat: &IrohVatEndpoint,
    peer: EndpointId,
    q: QuestionId,
) -> Result<ResolvedQuestion, RpcError> {
    let reply = vat.await_question(peer, q).await;
    vat.with_vat(|v| v.finish_question(peer, q, false))?;
    vat.flush(peer).await?;
    reply
}

// Only the test's sync Component callbacks block. The iroh reader and writer
// use other runtime threads. No blocking callback runs inside the remote vat.
fn wait<T>(future: impl Future<Output = T>) -> T {
    tokio::task::block_in_place(|| {
        tokio::runtime::Handle::current().block_on(async {
            timeout(Duration::from_secs(5), future)
                .await
                .expect("QUIC call deadline")
        })
    })
}

enum Lease {
    Local,
    Proxy(Remote),
}
struct Guest {
    store: Store<ResourceTable>,
    instance: wasmtime::component::Instance,
    rep: u32,
    transfers: Arc<std::sync::atomic::AtomicUsize>,
}
impl Guest {
    fn new(lease: Lease) -> Self {
        let engine = Engine::default();
        let component = Component::new(&engine, include_str!("remote/lease.wat")).unwrap();
        let mut linker = Linker::<ResourceTable>::new(&engine);
        linker
            .root()
            .resource("lease", ResourceType::host::<Lease>(), |mut s, rep| {
                if let Lease::Proxy(proxy) = s.data_mut().delete(Resource::<Lease>::new_own(rep))? {
                    wait(proxy.release());
                }
                Ok(())
            })
            .unwrap();
        linker
            .root()
            .func_wrap("read", |s, (r,): (Resource<Lease>,)| {
                assert!(!r.owned());
                let value = match s.data().get(&r)? {
                    Lease::Local => VALUE,
                    Lease::Proxy(proxy) => match wait(proxy.invoke(false)) {
                        Ok(n) => n,
                        Err(RpcError::Revoked) => REVOKED,
                        Err(RpcError::Disconnected) => DISCONNECTED,
                        other => panic!("unexpected read: {other:?}"),
                    },
                };
                Ok((value,))
            })
            .unwrap();
        let transfers = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let entries = Arc::clone(&transfers);
        linker
            .root()
            .func_wrap("return-to-owner", move |mut s, (r,): (Resource<Lease>,)| {
                entries.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                assert!(r.owned());
                let Lease::Proxy(proxy) = s.data_mut().delete(r)? else {
                    panic!("no remote owner")
                };
                let reply = wait(proxy.invoke(true));
                wait(proxy.release());
                Ok((reply.unwrap(),))
            })
            .unwrap();
        let mut store = Store::new(&engine, ResourceTable::new());
        let rep = store.data_mut().push(lease).unwrap().rep();
        let instance = linker.instantiate(&mut store, &component).unwrap();
        Self {
            store,
            instance,
            rep,
            transfers,
        }
    }

    fn transfer_count(&self) -> usize {
        self.transfers.load(std::sync::atomic::Ordering::Relaxed)
    }

    fn take_proxy(mut self) -> Remote {
        let Lease::Proxy(proxy) = self
            .store
            .data_mut()
            .delete(Resource::<Lease>::new_own(self.rep))
            .unwrap()
        else {
            unreachable!()
        };
        proxy
    }

    fn call(&mut self, op: &str) -> wasmtime::Result<u32> {
        let r = if op == "give" {
            Resource::<Lease>::new_own(self.rep)
        } else {
            Resource::new_borrow(self.rep)
        };
        let func = self
            .instance
            .get_typed_func::<(Resource<Lease>,), (u32,)>(&mut self.store, op)
            .unwrap();
        Ok(func.call(&mut self.store, (r,))?.0)
    }
    fn dispose(&mut self) {
        let func = self
            .instance
            .get_typed_func::<(Resource<Lease>,), ()>(&mut self.store, "dispose")
            .unwrap();
        func.call(&mut self.store, (Resource::new_own(self.rep),))
            .unwrap();
        assert!(self.store.data().is_empty());
    }
    fn replay_denied(&mut self) {
        let func = self
            .instance
            .get_typed_func::<(), (u32,)>(&mut self.store, "replay")
            .unwrap();
        let trap = func.call(&mut self.store, ()).unwrap_err();
        assert!(
            format!("{trap:#}").contains("unknown handle index"),
            "{trap:#}"
        );
        eprintln!("guest replay refused: {trap:#}");
    }
}

struct Owner {
    id: OnceLock<LocalCapId>,
    guest: Mutex<Guest>,
}
impl CapabilityHandler for Owner {
    fn key(&self) -> CapabilityKey {
        key()
    }
    fn call(
        &self,
        _: &mut DispatchContext<'_>,
        method: &str,
        payload: &[u8],
        arg: Option<CapRef>,
    ) -> Result<CallResult, RpcError> {
        let mut guest = self.guest.lock().unwrap();
        if !payload.is_empty() || guest.store.data().is_empty() {
            return Err(RpcError::Denied);
        }
        let value = match (method, arg) {
            ("read", None) => guest.call("peek").unwrap(),
            // ReceiverHosted must resolve back to this exact local grant.
            ("take", Some(CapRef::Local(id))) if Some(&id) == self.id.get() => {
                guest.dispose();
                ACCEPTED
            }
            _ => return Err(RpcError::Denied),
        };
        Ok(CallResult::Bytes(value.to_le_bytes().to_vec()))
    }
}

fn issue(vat: &IrohVatEndpoint) -> Arc<Owner> {
    let owner = Arc::new(Owner {
        id: OnceLock::new(),
        guest: Mutex::new(Guest::new(Lease::Local)),
    });
    let id = vat.register_local(owner.clone());
    owner.id.set(id).unwrap();
    vat.set_bootstrap(id);
    owner
}

fn signal(message: &str) {
    println!("\nfixture:{message}");
    std::io::stdout().flush().unwrap();
}

async fn owner_process() {
    let vat = IrohVatEndpoint::bind_local().await.unwrap();
    let mut owner = issue(&vat);
    let addr = vat.addr();
    assert!(addr.ip_addrs().any(|ip| ip.ip().is_loopback()));
    assert!(addr.ip_addrs().all(|ip| ip.ip().is_loopback()));
    signal(&serde_json::to_string(&addr).unwrap());
    let mut input = std::io::stdin().lock().lines();
    let peer: EndpointId = serde_json::from_str(&input.next().unwrap().unwrap()).unwrap();
    for line in input {
        match line.unwrap().as_str() {
            "revoke" => vat.revoke_local(*owner.id.get().unwrap()).unwrap(),
            "close" => {
                assert_eq!(vat.with_vat(|v| v.peer_table_stats(peer)).exports, 1);
                vat.shutdown().await;
                return;
            }
            action @ ("released" | "consumed") => {
                timeout(Duration::from_secs(5), async {
                    while vat.with_vat(|v| v.peer_table_stats(peer)) != TableStats::default() {
                        tokio::time::sleep(Duration::from_millis(5)).await;
                    }
                })
                .await
                .expect("remote tables not drained");
                assert_eq!(
                    owner.guest.lock().unwrap().store.data().is_empty(),
                    action == "consumed"
                );
                vat.revoke_local(*owner.id.get().unwrap()).unwrap();
                owner = issue(&vat);
            }
            _ => panic!("unknown control"),
        }
        signal("ack");
    }
    panic!("control channel closed early");
}

struct Control {
    tx: tokio::process::ChildStdin,
    rx: tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
}
impl Control {
    async fn receive(&mut self) -> String {
        while let Some(line) = self.rx.next_line().await.unwrap() {
            if let Some(value) = line.strip_prefix("fixture:") {
                return value.to_owned();
            }
        }
        panic!("owner exited early");
    }
    async fn send(&mut self, msg: &str) {
        self.tx
            .write_all(format!("{msg}\n").as_bytes())
            .await
            .unwrap();
    }
    async fn barrier(&mut self, action: &str) {
        self.send(action).await;
        assert_eq!(self.receive().await, "ack");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn two_process_resource() {
    if std::env::var_os(OWNER).is_some() {
        owner_process().await;
        return;
    }
    timeout(LIMIT, client_process())
        .await
        .expect("two-host deadline");
}

async fn client_process() {
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "two_process_resource", "--nocapture"])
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
    let vat = Arc::new(IrohVatEndpoint::bind_local().await.unwrap());
    let addr = serde_json::from_str(&control.receive().await).unwrap();
    let peer = vat.connect(addr).await.unwrap();
    assert_ne!(peer, vat.endpoint_id());
    control
        .send(&serde_json::to_string(&vat.endpoint_id()).unwrap())
        .await;
    let stats = || vat.with_vat(|v| v.peer_table_stats(peer));

    let lease = Remote::acquire(&vat, peer).await;
    let old = lease.import;
    let mut g = Guest::new(Lease::Proxy(lease));
    assert_eq!(g.call("peek").unwrap(), VALUE);
    assert_eq!(g.call("peek").unwrap(), VALUE);
    assert_eq!(
        stats(),
        TableStats {
            imports: 1,
            ..Default::default()
        }
    );
    g.dispose();
    assert_eq!(stats(), TableStats::default());
    g.replay_denied();
    drop(g);
    control.barrier("released").await;

    let lease = Remote::acquire(&vat, peer).await;
    assert_ne!(old, lease.import);
    let stale = vat
        .call_import(peer, old, "read", vec![], None)
        .await
        .unwrap();
    assert_eq!(finish(&vat, peer, stale).await, Err(RpcError::Unavailable));
    let alias = Remote::acquire(&vat, peer).await;
    assert_eq!(alias.import, lease.import);
    let mut g = Guest::new(Lease::Proxy(lease));
    assert_eq!(g.call("give").unwrap(), ACCEPTED);
    assert_eq!(g.transfer_count(), 1);
    assert!(g.store.data().is_empty());
    g.replay_denied();
    drop(g);
    // Even a second transport reference cannot consume the same lease twice.
    assert_eq!(alias.invoke(true).await, Err(RpcError::Denied));
    alias.release().await;
    assert_eq!(stats(), TableStats::default());
    control.barrier("consumed").await;

    let mut g = Guest::new(Lease::Proxy(Remote::acquire(&vat, peer).await));
    assert_eq!(g.call("peek").unwrap(), VALUE);
    control.barrier("revoke").await;
    assert_eq!(g.call("peek").unwrap(), REVOKED);
    g.dispose();
    drop(g);
    control.barrier("released").await;

    let mut g = Guest::new(Lease::Proxy(Remote::acquire(&vat, peer).await));
    assert_eq!(g.call("peek").unwrap(), VALUE);
    // Replay a saved borrow while its backing resource is still live.
    g.replay_denied();
    let mut g = Guest::new(Lease::Proxy(g.take_proxy()));
    let trap = g.call("lend-as-own").unwrap_err();
    assert!(
        format!("{trap:#}").contains("cannot lift own resource from a borrow"),
        "{trap:#}"
    );
    eprintln!("borrow transfer refused: {trap:#}");
    // Count synchronous callback entries, not asynchronous writer frames.
    assert_eq!(g.transfer_count(), 0);
    // A trap poisons this guest. Recover its still-owned handle explicitly.
    let mut fresh = Guest::new(Lease::Proxy(g.take_proxy()));
    assert_eq!(fresh.call("peek").unwrap(), VALUE);
    control.send("close").await;
    assert!(child.wait().await.unwrap().success());
    while stats() != TableStats::default() {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert_eq!(fresh.call("peek").unwrap(), DISCONNECTED);
    fresh.dispose();
    drop(fresh);
    assert_eq!(stats(), TableStats::default());
    eprintln!(
        "direct=ok outbound={} inbound={} forced-relay=unsupported browser=unsupported",
        vat.outbound_stats(peer).frames,
        vat.inbound_stats(peer).frames
    );
    Arc::into_inner(vat).unwrap().shutdown().await;
}
