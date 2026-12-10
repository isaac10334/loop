//! Live `iroh` QUIC/relay transport adapter for `loop-captp`.
//!
//! Bridges the `wasm32`-clean [`Vat`] state machine to real [`iroh::Endpoint`]
//! bidirectional QUIC streams using ALPN [`CAPTP_ALPN`] (`b"loop/captp/1"`).
//! Frames are serialized as 4-byte big-endian length-prefixed JSON using
//! [`encode_frame`] and [`decode_frame`].

#![cfg(feature = "iroh-transport")]

use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::sync::{Arc, Mutex as StdMutex};

use tokio::io::AsyncWriteExt;
use tokio::sync::{Mutex as AsyncMutex, Notify, mpsc};
use tokio::task::JoinHandle;

use crate::tables::{QuestionState, ResolvedQuestion};
use crate::transport::LinkStats;
use crate::vat::{CapRef, CapabilityHandler, Vat};
use crate::wire::{
    EndpointId, Frame, HandoffNonce, ImportId, LocalCapId, MessageTarget, PipelineStep, QuestionId,
    RpcError, decode_frame, encode_frame,
};

/// ALPN protocol identifier for Loop CapTP over `iroh` QUIC streams.
pub const CAPTP_ALPN: &[u8] = b"loop/captp/1";

/// Maximum encoded frame size accepted on a QUIC stream (16 MiB).
pub const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;

/// Convert an `iroh::EndpointId` (32-byte Ed25519 public key) into a
/// `loop_captp::EndpointId`.
pub fn to_captp_endpoint_id(id: iroh::EndpointId) -> EndpointId {
    EndpointId(*id.as_bytes())
}

/// Convert a `loop_captp::EndpointId` into an `iroh::EndpointId`.
pub fn to_iroh_endpoint_id(id: EndpointId) -> Result<iroh::EndpointId, RpcError> {
    iroh::EndpointId::from_bytes(&id.0)
        .map_err(|err| RpcError::ProtocolViolation(format!("invalid iroh endpoint id: {err}")))
}

/// Write one length-prefixed JSON [`Frame`] onto a QUIC [`iroh::endpoint::SendStream`].
pub async fn write_frame(
    send: &mut iroh::endpoint::SendStream,
    frame: &Frame,
) -> Result<(), RpcError> {
    let bytes = encode_frame(frame)?;
    if bytes.len() > MAX_FRAME_BYTES {
        return Err(RpcError::ProtocolViolation(format!(
            "outbound frame size {} exceeds max {MAX_FRAME_BYTES}",
            bytes.len()
        )));
    }
    let len_bytes = (bytes.len() as u32).to_be_bytes();
    send.write_all(&len_bytes)
        .await
        .map_err(|_| RpcError::Disconnected)?;
    send.write_all(&bytes)
        .await
        .map_err(|_| RpcError::Disconnected)?;
    send.flush().await.map_err(|_| RpcError::Disconnected)?;
    Ok(())
}

/// Read one length-prefixed JSON [`Frame`] from a QUIC [`iroh::endpoint::RecvStream`].
///
/// Returns `Ok(None)` on clean EOF.
pub async fn read_frame(recv: &mut iroh::endpoint::RecvStream) -> Result<Option<Frame>, RpcError> {
    let mut len_buf = [0u8; 4];
    match recv.read_exact(&mut len_buf).await {
        Ok(_) => {}
        Err(iroh::endpoint::ReadExactError::FinishedEarly(_)) => return Ok(None),
        Err(_) => return Err(RpcError::Disconnected),
    }
    let len = u32::from_be_bytes(len_buf) as usize;
    if len > MAX_FRAME_BYTES {
        return Err(RpcError::ProtocolViolation(format!(
            "inbound frame size {len} exceeds max {MAX_FRAME_BYTES}"
        )));
    }
    let mut buf = vec![0u8; len];
    recv.read_exact(&mut buf)
        .await
        .map_err(|_| RpcError::Disconnected)?;
    decode_frame(&buf).map(Some)
}

#[derive(Clone)]
struct PeerChannel {
    tx: mpsc::UnboundedSender<Frame>,
}

struct EndpointState {
    vat: StdMutex<Vat>,
    notify: Notify,
    peers: AsyncMutex<HashMap<EndpointId, PeerChannel>>,
    outbound_stats: StdMutex<HashMap<EndpointId, LinkStats>>,
    inbound_stats: StdMutex<HashMap<EndpointId, LinkStats>>,
    tasks: AsyncMutex<Vec<JoinHandle<()>>>,
}

/// Type alias matching the transport adapter naming convention.
pub type IrohTransport = IrohVatEndpoint;

/// Live CapTP Vat bound to an [`iroh::Endpoint`] over bidirectional QUIC streams.
pub struct IrohVatEndpoint {
    endpoint: iroh::Endpoint,
    endpoint_id: EndpointId,
    state: Arc<EndpointState>,
    accept_task: JoinHandle<()>,
}

impl IrohVatEndpoint {
    /// Bind a new local loopback QUIC [`iroh::Endpoint`] using
    /// `iroh::endpoint::presets::Minimal` (no external relay or DNS discovery)
    /// and ALPN [`CAPTP_ALPN`].
    pub async fn bind_local() -> Result<Self, RpcError> {
        let addr = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 0));
        let builder = iroh::Endpoint::builder(iroh::endpoint::presets::Minimal)
            .alpns(vec![CAPTP_ALPN.to_vec()])
            .bind_addr(addr)
            .map_err(|err| RpcError::ProtocolViolation(format!("bind_addr failed: {err}")))?;
        Self::from_builder(builder).await
    }

    /// Bind a new [`IrohVatEndpoint`] from a caller-configured
    /// [`iroh::endpoint::Builder`].
    pub async fn from_builder(builder: iroh::endpoint::Builder) -> Result<Self, RpcError> {
        let endpoint = builder
            .bind()
            .await
            .map_err(|err| RpcError::ProtocolViolation(format!("iroh bind failed: {err}")))?;
        let endpoint_id = to_captp_endpoint_id(endpoint.id());
        let state = Arc::new(EndpointState {
            vat: StdMutex::new(Vat::new(endpoint_id)),
            notify: Notify::new(),
            peers: AsyncMutex::new(HashMap::new()),
            outbound_stats: StdMutex::new(HashMap::new()),
            inbound_stats: StdMutex::new(HashMap::new()),
            tasks: AsyncMutex::new(Vec::new()),
        });

        let accept_task = tokio::spawn(run_accept_loop(endpoint.clone(), Arc::clone(&state)));

        Ok(Self {
            endpoint,
            endpoint_id,
            state,
            accept_task,
        })
    }

    /// Underlying `iroh::Endpoint`.
    pub fn endpoint(&self) -> &iroh::Endpoint {
        &self.endpoint
    }

    /// CapTP [`EndpointId`] derived from this endpoint's Ed25519 public key.
    pub fn endpoint_id(&self) -> EndpointId {
        self.endpoint_id
    }

    /// Direct [`iroh::EndpointAddr`] (node ID + socket addresses) for dialing
    /// this endpoint.
    pub fn addr(&self) -> iroh::EndpointAddr {
        self.endpoint.addr()
    }

    /// Execute a synchronous closure with exclusive access to the underlying [`Vat`].
    pub fn with_vat<R>(&self, f: impl FnOnce(&mut Vat) -> R) -> R {
        let mut vat = self.state.vat.lock().expect("vat mutex poisoned");
        f(&mut vat)
    }

    /// Register a local capability handler on this Vat.
    pub fn register_local(&self, handler: Arc<dyn CapabilityHandler>) -> LocalCapId {
        self.with_vat(|vat| vat.register_local(handler))
    }

    /// Set the scoped bootstrap capability exposed to authenticated peers.
    pub fn set_bootstrap(&self, local_id: LocalCapId) {
        self.with_vat(|vat| vat.set_bootstrap(local_id));
    }

    /// Revoke a local capability immediately (fail-closed for direct, pipelined,
    /// and 3rd-party handoff calls).
    pub fn revoke_local(&self, local_id: LocalCapId) -> Result<(), RpcError> {
        self.with_vat(|vat| vat.revoke_local(local_id))
    }

    /// Outbound `(frames, bytes)` statistics sent to `peer`.
    pub fn outbound_stats(&self, peer: EndpointId) -> LinkStats {
        self.state
            .outbound_stats
            .lock()
            .expect("stats mutex poisoned")
            .get(&peer)
            .copied()
            .unwrap_or_default()
    }

    /// Inbound `(frames, bytes)` statistics received from `peer`.
    pub fn inbound_stats(&self, peer: EndpointId) -> LinkStats {
        self.state
            .inbound_stats
            .lock()
            .expect("stats mutex poisoned")
            .get(&peer)
            .copied()
            .unwrap_or_default()
    }

    /// Dial `addr` over QUIC with ALPN [`CAPTP_ALPN`] and open a bidirectional
    /// CapTP stream. Reuses an existing active stream if already connected.
    pub async fn connect(&self, addr: iroh::EndpointAddr) -> Result<EndpointId, RpcError> {
        let peer_id = to_captp_endpoint_id(addr.id);
        {
            let peers = self.state.peers.lock().await;
            if peers.contains_key(&peer_id) {
                return Ok(peer_id);
            }
        }

        let conn = self
            .endpoint
            .connect(addr, CAPTP_ALPN)
            .await
            .map_err(|_| RpcError::Disconnected)?;
        let remote_id = to_captp_endpoint_id(conn.remote_id());
        let (send, recv) = conn.open_bi().await.map_err(|_| RpcError::Disconnected)?;
        spawn_peer_stream(Arc::clone(&self.state), remote_id, send, recv).await;
        Ok(remote_id)
    }

    /// Flush all queued outbound frames for `peer` onto its live QUIC stream in
    /// order. Calling multiple `Vat` operations (e.g. `bootstrap` +
    /// `call_pipeline`) before a single `flush` batches them into 1 RTT.
    pub async fn flush(&self, peer: EndpointId) -> Result<(), RpcError> {
        let frames = self.with_vat(|vat| vat.drain_outbound(peer));
        if frames.is_empty() {
            return Ok(());
        }
        let channel = {
            let peers = self.state.peers.lock().await;
            peers.get(&peer).cloned()
        }
        .ok_or(RpcError::Disconnected)?;

        for frame in frames {
            channel.tx.send(frame).map_err(|_| RpcError::Disconnected)?;
        }
        Ok(())
    }

    /// Enqueue a `Bootstrap` request for `peer` and flush it immediately.
    pub async fn bootstrap(&self, peer: EndpointId) -> Result<QuestionId, RpcError> {
        let qid = self.with_vat(|vat| vat.bootstrap(peer));
        self.flush(peer).await?;
        Ok(qid)
    }

    /// Enqueue a `Call` on an imported capability and flush it immediately.
    pub async fn call_import(
        &self,
        peer: EndpointId,
        import_id: ImportId,
        method: impl Into<String>,
        payload: Vec<u8>,
        cap_arg: Option<CapRef>,
    ) -> Result<QuestionId, RpcError> {
        let qid =
            self.with_vat(|vat| vat.call_import(peer, import_id, method, payload, cap_arg))?;
        self.flush(peer).await?;
        Ok(qid)
    }

    /// Enqueue a pipelined `Call` onto a pending `QuestionId` and flush it
    /// immediately.
    pub async fn call_pipeline(
        &self,
        peer: EndpointId,
        target_question: QuestionId,
        transform: Vec<PipelineStep>,
        method: impl Into<String>,
        payload: Vec<u8>,
        cap_arg: Option<CapRef>,
    ) -> Result<QuestionId, RpcError> {
        let qid = self.with_vat(|vat| {
            vat.call_pipeline(peer, target_question, transform, method, payload, cap_arg)
        })?;
        self.flush(peer).await?;
        Ok(qid)
    }

    /// Enqueue a `Provide` request for a 3rd-party handoff and flush it.
    pub async fn provide_handoff(
        &self,
        peer: EndpointId,
        target: MessageTarget,
        recipient: EndpointId,
    ) -> Result<QuestionId, RpcError> {
        let qid = self.with_vat(|vat| vat.provide_handoff(peer, target, recipient));
        self.flush(peer).await?;
        Ok(qid)
    }

    /// Enqueue an `Accept` request to redeem a 3rd-party handoff nonce with
    /// `target_peer` and flush it.
    pub async fn accept_handoff(
        &self,
        target_peer: EndpointId,
        nonce: HandoffNonce,
    ) -> Result<QuestionId, RpcError> {
        let qid = self.with_vat(|vat| vat.accept_handoff(target_peer, nonce));
        self.flush(target_peer).await?;
        Ok(qid)
    }

    /// Await resolution (or failure) of `question_id` on `peer`.
    pub async fn await_question(
        &self,
        peer: EndpointId,
        question_id: QuestionId,
    ) -> Result<ResolvedQuestion, RpcError> {
        loop {
            let notified = self.state.notify.notified();
            let outcome = {
                let vat = self.state.vat.lock().expect("vat mutex poisoned");
                match vat.question_state(peer, question_id) {
                    Some(QuestionState::Resolved(res)) => Some(Ok(res.clone())),
                    Some(QuestionState::Failed(err)) => Some(Err(err.clone())),
                    Some(QuestionState::Pending | QuestionState::Embargoed { .. }) => None,
                    None => Some(Err(RpcError::BrokenPromise(format!(
                        "unknown question {question_id:?}"
                    )))),
                }
            };
            if let Some(res) = outcome {
                return res;
            }
            notified.await;
        }
    }

    /// Shut down background tasks and close the underlying `iroh::Endpoint`.
    pub async fn shutdown(self) {
        self.accept_task.abort();
        let mut tasks = self.state.tasks.lock().await;
        for handle in tasks.drain(..) {
            handle.abort();
        }
        drop(tasks);
        self.state.peers.lock().await.clear();
        self.endpoint.close().await;
    }
}

async fn run_accept_loop(endpoint: iroh::Endpoint, state: Arc<EndpointState>) {
    while let Some(incoming) = endpoint.accept().await {
        let task_state = Arc::clone(&state);
        let handle = tokio::spawn(async move {
            let Ok(conn) = incoming.await else {
                return;
            };
            let remote_id = to_captp_endpoint_id(conn.remote_id());
            while let Ok((send, recv)) = conn.accept_bi().await {
                spawn_peer_stream(Arc::clone(&task_state), remote_id, send, recv).await;
            }
        });
        state.tasks.lock().await.push(handle);
    }
}

async fn spawn_peer_stream(
    state: Arc<EndpointState>,
    remote_id: EndpointId,
    mut send: iroh::endpoint::SendStream,
    mut recv: iroh::endpoint::RecvStream,
) {
    let (tx, mut rx) = mpsc::unbounded_channel::<Frame>();
    {
        let mut peers = state.peers.lock().await;
        peers.insert(remote_id, PeerChannel { tx });
    }

    let writer_state = Arc::clone(&state);
    let writer_handle = tokio::spawn(async move {
        while let Some(frame) = rx.recv().await {
            if let Ok(encoded) = encode_frame(&frame) {
                let mut stats = writer_state
                    .outbound_stats
                    .lock()
                    .expect("stats mutex poisoned");
                let entry = stats.entry(remote_id).or_default();
                entry.frames += 1;
                entry.bytes += encoded.len();
            }
            if write_frame(&mut send, &frame).await.is_err() {
                break;
            }
        }
        let _ = send.finish();
    });

    let reader_state = Arc::clone(&state);
    let reader_handle = tokio::spawn(async move {
        loop {
            match read_frame(&mut recv).await {
                Ok(Some(frame)) => {
                    if let Ok(encoded) = encode_frame(&frame) {
                        let mut stats = reader_state
                            .inbound_stats
                            .lock()
                            .expect("stats mutex poisoned");
                        let entry = stats.entry(remote_id).or_default();
                        entry.frames += 1;
                        entry.bytes += encoded.len();
                    }

                    let outbound_batches: Vec<(EndpointId, Vec<Frame>)> = {
                        let mut vat = reader_state.vat.lock().expect("vat mutex poisoned");
                        vat.receive_frame(remote_id, frame);
                        let peers = vat.peers_with_outbound();
                        peers
                            .into_iter()
                            .map(|p| {
                                let frames = vat.drain_outbound(p);
                                (p, frames)
                            })
                            .collect()
                    };
                    reader_state.notify.notify_waiters();

                    if !outbound_batches.is_empty() {
                        let peers = reader_state.peers.lock().await;
                        for (target_peer, frames) in outbound_batches {
                            if let Some(ch) = peers.get(&target_peer) {
                                for f in frames {
                                    let _ = ch.tx.send(f);
                                }
                            }
                        }
                    }
                }
                Ok(None) | Err(_) => {
                    {
                        let mut vat = reader_state.vat.lock().expect("vat mutex poisoned");
                        vat.disconnect_peer(remote_id);
                    }
                    reader_state.notify.notify_waiters();
                    reader_state.peers.lock().await.remove(&remote_id);
                    break;
                }
            }
        }
        writer_handle.abort();
    });

    state.tasks.lock().await.push(reader_handle);
}
