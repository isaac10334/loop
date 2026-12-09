//! Core CapTP Vat state machine (pure, `wasm32`-clean, transport-agnostic).

use std::collections::{BTreeMap, VecDeque};
use std::sync::Arc;

use sha2::{Digest, Sha256};

use crate::tables::{
    AnswerEntry, AnswerTarget, PeerTables, QuestionEntry, QuestionState, ResolvedQuestion,
    TableStats,
};
use crate::wire::{
    AnswerId, CapDescriptor, CapabilityKey, DisembargoContext, EmbargoId, EndpointId, ExportId,
    Frame, HandoffNonce, HandoffTicket, ImportId, LocalCapId, MessageTarget, PipelineStep,
    QuestionId, ReturnBody, RpcError, WireValue,
};
use crate::wit_bridge::WitCapabilityHandle;

/// Reference to either a local capability or a remote imported capability.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CapRef {
    Local(LocalCapId),
    Remote {
        peer: EndpointId,
        import_id: ImportId,
    },
}

/// Result returned by a [`CapabilityHandler::call`] invocation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CallResult {
    Empty,
    Bytes(Vec<u8>),
    Capability(CapRef),
}

/// Outcome of calling a `Question` handle that may be pending, remote,
/// locally short-circuited, or currently embargoed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum QuestionCallOutcome {
    /// Sent as a pipelined or remote `Call` under the returned `QuestionId`.
    RemoteQuestion(QuestionId),
    /// Short-circuited directly to the local object with 0 network frames.
    LocalImmediate(Result<CallResult, RpcError>),
    /// Queued behind an active E-order `Disembargo` barrier.
    EmbargoQueued {
        embargo_id: EmbargoId,
        call_index: usize,
    },
}

/// Context passed into [`CapabilityHandler::call`] so handlers can dynamically
/// register newly minted local capabilities (for example `auth.login()`
/// returning a fresh scoped `db` capability).
pub struct DispatchContext<'a> {
    local_caps: &'a mut BTreeMap<LocalCapId, LocalCapRecord>,
    next_local_cap_id: &'a mut u64,
}

impl<'a> DispatchContext<'a> {
    /// Register a new local capability and return its [`LocalCapId`].
    pub fn register_local(&mut self, handler: Arc<dyn CapabilityHandler>) -> LocalCapId {
        let id = LocalCapId(*self.next_local_cap_id);
        *self.next_local_cap_id += 1;
        self.local_caps.insert(
            id,
            LocalCapRecord {
                handler,
                revoked: false,
            },
        );
        id
    }
}

/// Trait implemented by local objects exported through a [`Vat`].
pub trait CapabilityHandler: Send + Sync {
    /// Nominal WIT interface identity of this capability.
    fn key(&self) -> CapabilityKey;

    /// Dispatch one method call with raw payload bytes and an optional
    /// capability argument.
    fn call(
        &self,
        ctx: &mut DispatchContext<'_>,
        method: &str,
        payload: &[u8],
        cap_arg: Option<CapRef>,
    ) -> Result<CallResult, RpcError>;
}

struct LocalCapRecord {
    handler: Arc<dyn CapabilityHandler>,
    revoked: bool,
}

struct QueuedEmbargoCall {
    method: String,
    payload: Vec<u8>,
    cap_arg: Option<CapRef>,
}

struct EmbargoEntry {
    question_id: QuestionId,
    local_id: LocalCapId,
    key: CapabilityKey,
    queued_calls: Vec<QueuedEmbargoCall>,
}

struct PendingHandoff {
    nonce: HandoffNonce,
    local_cap_id: LocalCapId,
    recipient: EndpointId,
    key: CapabilityKey,
}

struct PeerSession {
    tables: PeerTables,
    outbound: VecDeque<Frame>,
    embargoes: BTreeMap<EmbargoId, EmbargoEntry>,
    embargo_results: BTreeMap<EmbargoId, Vec<Result<CallResult, RpcError>>>,
    next_question_id: u32,
    next_export_id: u32,
    next_embargo_id: u32,
}

impl Default for PeerSession {
    fn default() -> Self {
        Self {
            tables: PeerTables::default(),
            outbound: VecDeque::new(),
            embargoes: BTreeMap::new(),
            embargo_results: BTreeMap::new(),
            next_question_id: 1,
            next_export_id: 1,
            next_embargo_id: 1,
        }
    }
}

/// A CapTP Vat owning local capabilities, per-peer 4-table routers, embargo
/// barriers, and one-time 3rd-party handoff tokens.
pub struct Vat {
    endpoint_id: EndpointId,
    local_caps: BTreeMap<LocalCapId, LocalCapRecord>,
    bootstrap_cap: Option<LocalCapId>,
    peers: BTreeMap<EndpointId, PeerSession>,
    handoffs: Vec<PendingHandoff>,
    next_local_cap_id: u64,
    nonce_counter: u64,
    nonce_salt: [u8; 32],
}

impl Vat {
    /// Create a new Vat bound to a public [`EndpointId`].
    ///
    /// Note: in production, `nonce_salt` is drawn from `polymorph:webcrypto`
    /// CSPRNG while the node's Ed25519 private key stays non-extractable inside
    /// `polymorph:iroh/endpoint`.
    pub fn new(endpoint_id: EndpointId) -> Self {
        let mut hasher = Sha256::new();
        hasher.update(b"loop-captp-nonce-seed-v1");
        hasher.update(endpoint_id.as_bytes());
        let mut nonce_salt = [0u8; 32];
        nonce_salt.copy_from_slice(&hasher.finalize());

        Self {
            endpoint_id,
            local_caps: BTreeMap::new(),
            bootstrap_cap: None,
            peers: BTreeMap::new(),
            handoffs: Vec::new(),
            next_local_cap_id: 1,
            nonce_counter: 1,
            nonce_salt,
        }
    }

    pub fn endpoint_id(&self) -> EndpointId {
        self.endpoint_id
    }

    /// Register a local capability object on this Vat.
    pub fn register_local(&mut self, handler: Arc<dyn CapabilityHandler>) -> LocalCapId {
        let id = LocalCapId(self.next_local_cap_id);
        self.next_local_cap_id += 1;
        self.local_caps.insert(
            id,
            LocalCapRecord {
                handler,
                revoked: false,
            },
        );
        id
    }

    /// Set the scoped bootstrap capability exposed to authenticated peers.
    pub fn set_bootstrap(&mut self, local_id: LocalCapId) {
        self.bootstrap_cap = Some(local_id);
    }

    /// Revoke a local capability immediately. All subsequent direct calls,
    /// pipelined calls, and pending 3rd-party handoff redemptions fail closed
    /// with [`RpcError::Revoked`].
    pub fn revoke_local(&mut self, local_id: LocalCapId) -> Result<(), RpcError> {
        let Some(record) = self.local_caps.get_mut(&local_id) else {
            return Err(RpcError::Unavailable);
        };
        record.revoked = true;
        Ok(())
    }

    pub fn is_revoked(&self, local_id: LocalCapId) -> bool {
        self.local_caps
            .get(&local_id)
            .is_none_or(|record| record.revoked)
    }

    /// Inspect the 4-table entry counts for `peer` (returns zeros if no session).
    pub fn peer_table_stats(&self, peer: EndpointId) -> TableStats {
        self.peers
            .get(&peer)
            .map_or_else(TableStats::default, |session| session.tables.stats())
    }

    /// Inspect the current state of an outbound `Question`.
    pub fn question_state(
        &self,
        peer: EndpointId,
        question_id: QuestionId,
    ) -> Option<&QuestionState> {
        self.peers
            .get(&peer)
            .and_then(|session| session.tables.questions.get(&question_id))
            .map(|entry| &entry.state)
    }

    /// Inspect completed results drained from an embargo once it lifted.
    pub fn embargo_results(
        &self,
        peer: EndpointId,
        embargo_id: EmbargoId,
    ) -> Option<&[Result<CallResult, RpcError>]> {
        self.peers
            .get(&peer)
            .and_then(|session| session.embargo_results.get(&embargo_id))
            .map(Vec::as_slice)
    }

    /// Drain all queued outbound wire frames destined for `peer`.
    pub fn drain_outbound(&mut self, peer: EndpointId) -> Vec<Frame> {
        self.peers
            .get_mut(&peer)
            .map(|session| session.outbound.drain(..).collect())
            .unwrap_or_default()
    }

    /// List all peers currently having queued outbound frames.
    pub fn peers_with_outbound(&self) -> Vec<EndpointId> {
        self.peers
            .iter()
            .filter(|(_, session)| !session.outbound.is_empty())
            .map(|(peer, _)| *peer)
            .collect()
    }

    /// Send a `Bootstrap` request to `peer`.
    pub fn bootstrap(&mut self, peer: EndpointId) -> QuestionId {
        let session = self.peers.entry(peer).or_default();
        let question_id = QuestionId(session.next_question_id);
        session.next_question_id += 1;
        session.tables.questions.insert(
            question_id,
            QuestionEntry {
                state: QuestionState::Pending,
                pipelined_calls_sent: 0,
                finished: false,
                forward_return_to: None,
            },
        );
        session.outbound.push_back(Frame::Bootstrap { question_id });
        question_id
    }

    /// Invoke a method on a remote imported capability (`ImportId`).
    pub fn call_import(
        &mut self,
        peer: EndpointId,
        import_id: ImportId,
        method: impl Into<String>,
        payload: Vec<u8>,
        cap_arg: Option<CapRef>,
    ) -> Result<QuestionId, RpcError> {
        let cap_descriptor = self.encode_cap_arg(peer, cap_arg)?;
        let session = self.peers.entry(peer).or_default();
        let question_id = QuestionId(session.next_question_id);
        session.next_question_id += 1;
        session.tables.questions.insert(
            question_id,
            QuestionEntry {
                state: QuestionState::Pending,
                pipelined_calls_sent: 0,
                finished: false,
                forward_return_to: None,
            },
        );
        session.outbound.push_back(Frame::Call {
            question_id,
            target: MessageTarget::ImportedCap(import_id),
            method: method.into(),
            payload,
            cap_arg: cap_descriptor,
        });
        Ok(question_id)
    }

    /// Pipeline a method call directly onto an unresolved `QuestionId` without
    /// waiting for a network round-trip.
    pub fn call_pipeline(
        &mut self,
        peer: EndpointId,
        target_question: QuestionId,
        transform: Vec<PipelineStep>,
        method: impl Into<String>,
        payload: Vec<u8>,
        cap_arg: Option<CapRef>,
    ) -> Result<QuestionId, RpcError> {
        let cap_descriptor = self.encode_cap_arg(peer, cap_arg)?;
        let session = self.peers.entry(peer).or_default();
        let Some(target_entry) = session.tables.questions.get_mut(&target_question) else {
            return Err(RpcError::BrokenPromise(format!(
                "unknown question {target_question:?}"
            )));
        };
        target_entry.pipelined_calls_sent = target_entry.pipelined_calls_sent.saturating_add(1);

        let question_id = QuestionId(session.next_question_id);
        session.next_question_id += 1;
        session.tables.questions.insert(
            question_id,
            QuestionEntry {
                state: QuestionState::Pending,
                pipelined_calls_sent: 0,
                finished: false,
                forward_return_to: None,
            },
        );
        session.outbound.push_back(Frame::Call {
            question_id,
            target: MessageTarget::PromisedAnswer {
                question_id: AnswerId(target_question.0),
                transform,
            },
            method: method.into(),
            payload,
            cap_arg: cap_descriptor,
        });
        Ok(question_id)
    }

    /// Invoke a method on a `Question` handle regardless of whether it is still
    /// pending (pipelines over the wire), resolved to a remote import, resolved
    /// to a short-circuited local capability (0 network hops), or currently
    /// embargoed (queues behind `Disembargo` to preserve E-order).
    pub fn call_question(
        &mut self,
        peer: EndpointId,
        target_question: QuestionId,
        method: impl Into<String>,
        payload: Vec<u8>,
        cap_arg: Option<CapRef>,
    ) -> Result<QuestionCallOutcome, RpcError> {
        let state = self
            .peers
            .get(&peer)
            .and_then(|session| session.tables.questions.get(&target_question))
            .map(|entry| entry.state.clone())
            .ok_or_else(|| {
                RpcError::BrokenPromise(format!("unknown question {target_question:?}"))
            })?;

        match state {
            QuestionState::Pending => {
                let q =
                    self.call_pipeline(peer, target_question, vec![], method, payload, cap_arg)?;
                Ok(QuestionCallOutcome::RemoteQuestion(q))
            }
            QuestionState::Resolved(ResolvedQuestion::RemoteCap {
                peer: target_peer,
                import_id,
                ..
            }) => {
                let q = self.call_import(target_peer, import_id, method, payload, cap_arg)?;
                Ok(QuestionCallOutcome::RemoteQuestion(q))
            }
            QuestionState::Resolved(ResolvedQuestion::LocalCap { local_id, .. }) => {
                let result = self.invoke_local(local_id, &method.into(), &payload, cap_arg);
                Ok(QuestionCallOutcome::LocalImmediate(result))
            }
            QuestionState::Embargoed { embargo_id, .. } => {
                let session = self.peers.entry(peer).or_default();
                let Some(embargo) = session.embargoes.get_mut(&embargo_id) else {
                    return Err(RpcError::ProtocolViolation(format!(
                        "missing embargo {embargo_id:?}"
                    )));
                };
                let call_index = embargo.queued_calls.len();
                embargo.queued_calls.push(QueuedEmbargoCall {
                    method: method.into(),
                    payload,
                    cap_arg,
                });
                Ok(QuestionCallOutcome::EmbargoQueued {
                    embargo_id,
                    call_index,
                })
            }
            QuestionState::Failed(err) => Err(err),
            QuestionState::Resolved(_) => Err(RpcError::BrokenPromise(
                "question did not resolve to a callable capability".to_string(),
            )),
        }
    }

    /// Ask `peer` (Carol) to mint a one-time 3rd-party handoff ticket for
    /// `target`, bound specifically to `recipient` (Bob's `EndpointId`).
    pub fn provide_handoff(
        &mut self,
        peer: EndpointId,
        target: MessageTarget,
        recipient: EndpointId,
    ) -> QuestionId {
        let session = self.peers.entry(peer).or_default();
        let question_id = QuestionId(session.next_question_id);
        session.next_question_id += 1;
        session.tables.questions.insert(
            question_id,
            QuestionEntry {
                state: QuestionState::Pending,
                pipelined_calls_sent: 0,
                finished: false,
                forward_return_to: None,
            },
        );
        session.outbound.push_back(Frame::Provide {
            question_id,
            target,
            recipient,
        });
        question_id
    }

    /// Request a 3rd-party handoff from a WIT resource handle, enforcing that
    /// `borrow<T>` handles cannot be transferred or handed off.
    pub fn provide_wit_handoff(
        &mut self,
        handle: &WitCapabilityHandle,
        recipient: EndpointId,
    ) -> Result<QuestionId, RpcError> {
        handle.ensure_transferable()?;
        match handle.cap_ref() {
            CapRef::Remote { peer, import_id } => {
                Ok(self.provide_handoff(peer, MessageTarget::ImportedCap(import_id), recipient))
            }
            CapRef::Local(_) => Err(RpcError::Denied),
        }
    }

    /// Redeem a 3rd-party handoff nonce directly with `target_peer` (Carol).
    pub fn accept_handoff(&mut self, target_peer: EndpointId, nonce: HandoffNonce) -> QuestionId {
        let session = self.peers.entry(target_peer).or_default();
        let question_id = QuestionId(session.next_question_id);
        session.next_question_id += 1;
        session.tables.questions.insert(
            question_id,
            QuestionEntry {
                state: QuestionState::Pending,
                pipelined_calls_sent: 0,
                finished: false,
                forward_return_to: None,
            },
        );
        session
            .outbound
            .push_back(Frame::Accept { question_id, nonce });
        question_id
    }

    /// Finish an outbound `Question`, releasing the local `Questions` slot and
    /// notifying the peer to drop its corresponding `Answers` slot.
    pub fn finish_question(
        &mut self,
        peer: EndpointId,
        question_id: QuestionId,
        release_result_caps: bool,
    ) -> Result<(), RpcError> {
        let Some(session) = self.peers.get_mut(&peer) else {
            return Err(RpcError::Disconnected);
        };
        let Some(entry) = session.tables.questions.remove(&question_id) else {
            return Err(RpcError::ProtocolViolation(format!(
                "finish unknown question {question_id:?}"
            )));
        };
        if release_result_caps
            && let QuestionState::Resolved(ResolvedQuestion::RemoteCap { import_id, .. }) =
                entry.state
        {
            let _ = session.tables.release_import(import_id, 1);
        }
        session.outbound.push_back(Frame::Finish {
            question_id,
            release_result_caps,
        });
        Ok(())
    }

    /// Release `count` local references to `import_id` and emit a `Release`
    /// frame to `peer` so its `Exports` table decrements synchronously.
    pub fn release_import(
        &mut self,
        peer: EndpointId,
        import_id: ImportId,
        count: u32,
    ) -> Result<(), RpcError> {
        let Some(session) = self.peers.get_mut(&peer) else {
            return Err(RpcError::Disconnected);
        };
        session.tables.release_import(import_id, count)?;
        session.outbound.push_back(Frame::Release {
            export_id: ExportId(import_id.0),
            reference_count: count,
        });
        Ok(())
    }

    /// Deterministically clean up all 4 tables, pending embargoes, and queued
    /// frames when a peer disconnects or aborts.
    pub fn disconnect_peer(&mut self, peer: EndpointId) {
        if let Some(mut session) = self.peers.remove(&peer) {
            for entry in session.tables.questions.values_mut() {
                if matches!(
                    entry.state,
                    QuestionState::Pending | QuestionState::Embargoed { .. }
                ) {
                    entry.state = QuestionState::Failed(RpcError::Disconnected);
                }
            }
            session.tables.questions.clear();
            session.tables.answers.clear();
            session.tables.imports.clear();
            session.tables.exports.clear();
            session.tables.local_to_export.clear();
            session.embargoes.clear();
            session.outbound.clear();
        }
    }

    /// Process one inbound wire [`Frame`] received from authenticated `from_peer`.
    pub fn receive_frame(&mut self, from_peer: EndpointId, frame: Frame) {
        match frame {
            Frame::Bootstrap { question_id } => self.handle_bootstrap(from_peer, question_id),
            Frame::Call {
                question_id,
                target,
                method,
                payload,
                cap_arg,
            } => self.handle_call(from_peer, question_id, target, method, payload, cap_arg),
            Frame::Return { answer_id, body } => self.handle_return(from_peer, answer_id, body),
            Frame::Finish {
                question_id,
                release_result_caps,
            } => self.handle_finish(from_peer, question_id, release_result_caps),
            Frame::Release {
                export_id,
                reference_count,
            } => self.handle_release(from_peer, export_id, reference_count),
            Frame::Disembargo { target, context } => {
                self.handle_disembargo(from_peer, target, context)
            }
            Frame::Provide {
                question_id,
                target,
                recipient,
            } => self.handle_provide(from_peer, question_id, target, recipient),
            Frame::Accept { question_id, nonce } => {
                self.handle_accept(from_peer, question_id, nonce)
            }
            Frame::Abort(_) => self.disconnect_peer(from_peer),
        }
    }

    fn encode_cap_arg(
        &mut self,
        peer: EndpointId,
        cap_arg: Option<CapRef>,
    ) -> Result<Option<CapDescriptor>, RpcError> {
        let Some(cap) = cap_arg else {
            return Ok(None);
        };
        match cap {
            CapRef::Local(local_id) => {
                let record = self
                    .local_caps
                    .get(&local_id)
                    .ok_or(RpcError::Unavailable)?;
                if record.revoked {
                    return Err(RpcError::Revoked);
                }
                let key = record.handler.key();
                let session = self.peers.entry(peer).or_default();
                let export_id = session.tables.record_export(
                    local_id,
                    key.clone(),
                    &mut session.next_export_id,
                );
                Ok(Some(CapDescriptor::SenderHosted { export_id, key }))
            }
            CapRef::Remote {
                peer: cap_peer,
                import_id,
            } => {
                if cap_peer == peer {
                    Ok(Some(CapDescriptor::ReceiverHosted { import_id }))
                } else {
                    // Cross-peer capability transfer must use 3rd-party handoff
                    // (`Provide` / `Accept`) rather than implicit proxying.
                    Err(RpcError::Denied)
                }
            }
        }
    }

    fn decode_cap_arg(
        &mut self,
        from_peer: EndpointId,
        cap_arg: Option<CapDescriptor>,
    ) -> Result<Option<CapRef>, RpcError> {
        let Some(desc) = cap_arg else {
            return Ok(None);
        };
        match desc {
            CapDescriptor::SenderHosted { export_id, key } => {
                let import_id = ImportId(export_id.0);
                let session = self.peers.entry(from_peer).or_default();
                session.tables.record_import(import_id, key);
                Ok(Some(CapRef::Remote {
                    peer: from_peer,
                    import_id,
                }))
            }
            CapDescriptor::ReceiverHosted { import_id } => {
                let session = self.peers.entry(from_peer).or_default();
                let export_id = ExportId(import_id.0);
                let Some(entry) = session.tables.exports.get(&export_id) else {
                    return Err(RpcError::ProtocolViolation(format!(
                        "unknown ReceiverHosted export {export_id:?}"
                    )));
                };
                Ok(Some(CapRef::Local(entry.local_id)))
            }
            CapDescriptor::ThirdPartyHosted(_) => Err(RpcError::Denied),
        }
    }

    fn invoke_local(
        &mut self,
        local_id: LocalCapId,
        method: &str,
        payload: &[u8],
        cap_arg: Option<CapRef>,
    ) -> Result<CallResult, RpcError> {
        let Some(record) = self.local_caps.get(&local_id) else {
            return Err(RpcError::Unavailable);
        };
        if record.revoked {
            return Err(RpcError::Revoked);
        }
        let handler = Arc::clone(&record.handler);
        let mut ctx = DispatchContext {
            local_caps: &mut self.local_caps,
            next_local_cap_id: &mut self.next_local_cap_id,
        };
        handler.call(&mut ctx, method, payload, cap_arg)
    }

    fn handle_bootstrap(&mut self, from_peer: EndpointId, question_id: QuestionId) {
        let answer_id = AnswerId(question_id.0);
        let Some(local_id) = self.bootstrap_cap else {
            self.send_answer_exception(from_peer, answer_id, RpcError::Denied);
            return;
        };
        let Some(record) = self.local_caps.get(&local_id) else {
            self.send_answer_exception(from_peer, answer_id, RpcError::Unavailable);
            return;
        };
        if record.revoked {
            self.send_answer_exception(from_peer, answer_id, RpcError::Revoked);
            return;
        }
        let key = record.handler.key();
        let session = self.peers.entry(from_peer).or_default();
        let export_id =
            session
                .tables
                .record_export(local_id, key.clone(), &mut session.next_export_id);
        session.tables.answers.insert(
            answer_id,
            AnswerEntry {
                target: AnswerTarget::LocalCap {
                    local_id,
                    key: key.clone(),
                },
                result_exports: vec![export_id],
            },
        );
        session.outbound.push_back(Frame::Return {
            answer_id,
            body: ReturnBody::Results(WireValue::Capability(CapDescriptor::SenderHosted {
                export_id,
                key,
            })),
        });
    }

    fn handle_call(
        &mut self,
        from_peer: EndpointId,
        question_id: QuestionId,
        target: MessageTarget,
        method: String,
        payload: Vec<u8>,
        cap_arg: Option<CapDescriptor>,
    ) {
        let answer_id = AnswerId(question_id.0);
        let decoded_arg = match self.decode_cap_arg(from_peer, cap_arg) {
            Ok(arg) => arg,
            Err(err) => {
                self.send_answer_exception(from_peer, answer_id, err);
                return;
            }
        };

        let resolved_target = self.resolve_inbound_target(from_peer, &target);
        match resolved_target {
            Ok(ResolvedInboundTarget::Local(local_id)) => {
                let call_result = self.invoke_local(local_id, &method, &payload, decoded_arg);
                self.complete_answer_with_result(from_peer, answer_id, call_result);
            }
            Ok(ResolvedInboundTarget::Remote {
                peer: target_peer,
                import_id,
            }) => {
                // Forward the call to `target_peer` and bridge the `Return` back
                // to `(from_peer, answer_id)`.
                let encoded_fwd_arg = match self.encode_cap_arg(target_peer, decoded_arg) {
                    Ok(arg) => arg,
                    Err(err) => {
                        self.send_answer_exception(from_peer, answer_id, err);
                        return;
                    }
                };
                let fwd_session = self.peers.entry(target_peer).or_default();
                let fwd_question_id = QuestionId(fwd_session.next_question_id);
                fwd_session.next_question_id += 1;
                fwd_session.tables.questions.insert(
                    fwd_question_id,
                    QuestionEntry {
                        state: QuestionState::Pending,
                        pipelined_calls_sent: 0,
                        finished: false,
                        forward_return_to: Some((from_peer, answer_id)),
                    },
                );
                fwd_session.outbound.push_back(Frame::Call {
                    question_id: fwd_question_id,
                    target: MessageTarget::ImportedCap(import_id),
                    method,
                    payload,
                    cap_arg: encoded_fwd_arg,
                });
            }
            Err(err) => {
                self.send_answer_exception(from_peer, answer_id, err);
            }
        }
    }

    fn resolve_inbound_target(
        &self,
        from_peer: EndpointId,
        target: &MessageTarget,
    ) -> Result<ResolvedInboundTarget, RpcError> {
        let Some(session) = self.peers.get(&from_peer) else {
            return Err(RpcError::Disconnected);
        };
        match target {
            MessageTarget::ImportedCap(import_id) => {
                let export_id = ExportId(import_id.0);
                let Some(entry) = session.tables.exports.get(&export_id) else {
                    return Err(RpcError::Unavailable);
                };
                if self.is_revoked(entry.local_id) {
                    return Err(RpcError::Revoked);
                }
                Ok(ResolvedInboundTarget::Local(entry.local_id))
            }
            MessageTarget::PromisedAnswer {
                question_id: ans_id,
                transform: _,
            } => {
                let Some(answer) = session.tables.answers.get(ans_id) else {
                    return Err(RpcError::BrokenPromise(format!(
                        "unknown promised answer {ans_id:?}"
                    )));
                };
                match &answer.target {
                    AnswerTarget::LocalCap { local_id, .. } => {
                        if self.is_revoked(*local_id) {
                            return Err(RpcError::Revoked);
                        }
                        Ok(ResolvedInboundTarget::Local(*local_id))
                    }
                    AnswerTarget::RemoteCap {
                        peer, import_id, ..
                    } => Ok(ResolvedInboundTarget::Remote {
                        peer: *peer,
                        import_id: *import_id,
                    }),
                    AnswerTarget::Failed(err) => Err(RpcError::BrokenPromise(err.to_string())),
                    AnswerTarget::Empty | AnswerTarget::Bytes(_) => Err(RpcError::BrokenPromise(
                        "promised answer did not resolve to a capability".to_string(),
                    )),
                }
            }
        }
    }

    fn complete_answer_with_result(
        &mut self,
        from_peer: EndpointId,
        answer_id: AnswerId,
        result: Result<CallResult, RpcError>,
    ) {
        match result {
            Ok(CallResult::Empty) => {
                let session = self.peers.entry(from_peer).or_default();
                session.tables.answers.insert(
                    answer_id,
                    AnswerEntry {
                        target: AnswerTarget::Empty,
                        result_exports: vec![],
                    },
                );
                session.outbound.push_back(Frame::Return {
                    answer_id,
                    body: ReturnBody::Results(WireValue::Empty),
                });
            }
            Ok(CallResult::Bytes(bytes)) => {
                let session = self.peers.entry(from_peer).or_default();
                session.tables.answers.insert(
                    answer_id,
                    AnswerEntry {
                        target: AnswerTarget::Bytes(bytes.clone()),
                        result_exports: vec![],
                    },
                );
                session.outbound.push_back(Frame::Return {
                    answer_id,
                    body: ReturnBody::Results(WireValue::Bytes(bytes)),
                });
            }
            Ok(CallResult::Capability(CapRef::Local(local_id))) => {
                let Some(record) = self.local_caps.get(&local_id) else {
                    self.send_answer_exception(from_peer, answer_id, RpcError::Unavailable);
                    return;
                };
                if record.revoked {
                    self.send_answer_exception(from_peer, answer_id, RpcError::Revoked);
                    return;
                }
                let key = record.handler.key();
                let session = self.peers.entry(from_peer).or_default();
                let export_id = session.tables.record_export(
                    local_id,
                    key.clone(),
                    &mut session.next_export_id,
                );
                session.tables.answers.insert(
                    answer_id,
                    AnswerEntry {
                        target: AnswerTarget::LocalCap {
                            local_id,
                            key: key.clone(),
                        },
                        result_exports: vec![export_id],
                    },
                );
                session.outbound.push_back(Frame::Return {
                    answer_id,
                    body: ReturnBody::Results(WireValue::Capability(CapDescriptor::SenderHosted {
                        export_id,
                        key,
                    })),
                });
            }
            Ok(CallResult::Capability(CapRef::Remote {
                peer: cap_peer,
                import_id,
            })) => {
                if cap_peer == from_peer {
                    // Capability is hosted by the caller itself! Return
                    // `ReceiverHosted` so the caller can short-circuit (with an
                    // embargo if pipelined calls were already in flight).
                    let key = self
                        .peers
                        .get(&cap_peer)
                        .and_then(|s| s.tables.imports.get(&import_id))
                        .map(|entry| entry.key.clone());
                    let Some(key) = key else {
                        self.send_answer_exception(from_peer, answer_id, RpcError::Unavailable);
                        return;
                    };
                    let session = self.peers.entry(from_peer).or_default();
                    session.tables.answers.insert(
                        answer_id,
                        AnswerEntry {
                            target: AnswerTarget::RemoteCap {
                                peer: cap_peer,
                                import_id,
                                key,
                            },
                            result_exports: vec![],
                        },
                    );
                    session.outbound.push_back(Frame::Return {
                        answer_id,
                        body: ReturnBody::Results(WireValue::Capability(
                            CapDescriptor::ReceiverHosted { import_id },
                        )),
                    });
                } else {
                    self.send_answer_exception(from_peer, answer_id, RpcError::Denied);
                }
            }
            Err(err) => self.send_answer_exception(from_peer, answer_id, err),
        }
    }

    fn send_answer_exception(&mut self, from_peer: EndpointId, answer_id: AnswerId, err: RpcError) {
        let session = self.peers.entry(from_peer).or_default();
        session.tables.answers.insert(
            answer_id,
            AnswerEntry {
                target: AnswerTarget::Failed(err.clone()),
                result_exports: vec![],
            },
        );
        session.outbound.push_back(Frame::Return {
            answer_id,
            body: ReturnBody::Exception(err),
        });
    }

    fn handle_return(&mut self, from_peer: EndpointId, answer_id: AnswerId, body: ReturnBody) {
        let question_id = QuestionId(answer_id.0);
        let forward_to = self
            .peers
            .get(&from_peer)
            .and_then(|s| s.tables.questions.get(&question_id))
            .and_then(|q| q.forward_return_to);

        if let Some((orig_peer, orig_answer_id)) = forward_to {
            if let Some(session) = self.peers.get_mut(&from_peer) {
                session.tables.questions.remove(&question_id);
                session.outbound.push_back(Frame::Finish {
                    question_id,
                    release_result_caps: false,
                });
            }
            let orig_session = self.peers.entry(orig_peer).or_default();
            orig_session.outbound.push_back(Frame::Return {
                answer_id: orig_answer_id,
                body,
            });
            return;
        }

        let Some(session) = self.peers.get_mut(&from_peer) else {
            return;
        };
        let Some(pipelined_calls_sent) = session
            .tables
            .questions
            .get(&question_id)
            .map(|entry| entry.pipelined_calls_sent)
        else {
            return;
        };

        match body {
            ReturnBody::Results(WireValue::Empty) => {
                if let Some(entry) = session.tables.questions.get_mut(&question_id) {
                    entry.state = QuestionState::Resolved(ResolvedQuestion::Empty);
                }
            }
            ReturnBody::Results(WireValue::Bytes(bytes)) => {
                if let Some(entry) = session.tables.questions.get_mut(&question_id) {
                    entry.state = QuestionState::Resolved(ResolvedQuestion::Bytes(bytes));
                }
            }
            ReturnBody::Results(WireValue::Capability(CapDescriptor::SenderHosted {
                export_id,
                key,
            })) => {
                let import_id = ImportId(export_id.0);
                session.tables.record_import(import_id, key.clone());
                if let Some(entry) = session.tables.questions.get_mut(&question_id) {
                    entry.state = QuestionState::Resolved(ResolvedQuestion::RemoteCap {
                        peer: from_peer,
                        import_id,
                        key,
                    });
                }
            }
            ReturnBody::Results(WireValue::Capability(CapDescriptor::ReceiverHosted {
                import_id,
            })) => {
                let export_id = ExportId(import_id.0);
                let Some((local_id, key)) = session
                    .tables
                    .exports
                    .get(&export_id)
                    .map(|e| (e.local_id, e.key.clone()))
                else {
                    if let Some(entry) = session.tables.questions.get_mut(&question_id) {
                        entry.state = QuestionState::Failed(RpcError::ProtocolViolation(format!(
                            "ReceiverHosted returned unknown export {export_id:?}"
                        )));
                    }
                    return;
                };

                if pipelined_calls_sent > 0 {
                    // At least one pipelined call is already in flight over the
                    // wire to `from_peer`. Install an E-order embargo and send
                    // `Disembargo(SenderLoopback)` so local short-circuit calls
                    // cannot overtake in-flight calls!
                    let embargo_id = EmbargoId(session.next_embargo_id);
                    session.next_embargo_id += 1;
                    session.embargoes.insert(
                        embargo_id,
                        EmbargoEntry {
                            question_id,
                            local_id,
                            key: key.clone(),
                            queued_calls: Vec::new(),
                        },
                    );
                    if let Some(entry) = session.tables.questions.get_mut(&question_id) {
                        entry.state = QuestionState::Embargoed {
                            embargo_id,
                            local_id,
                            key,
                        };
                    }
                    session.outbound.push_back(Frame::Disembargo {
                        target: MessageTarget::PromisedAnswer {
                            question_id: answer_id,
                            transform: vec![],
                        },
                        context: DisembargoContext::SenderLoopback(embargo_id),
                    });
                } else if let Some(entry) = session.tables.questions.get_mut(&question_id) {
                    entry.state =
                        QuestionState::Resolved(ResolvedQuestion::LocalCap { local_id, key });
                }
            }
            ReturnBody::Results(WireValue::Capability(CapDescriptor::ThirdPartyHosted(ticket))) => {
                if let Some(entry) = session.tables.questions.get_mut(&question_id) {
                    entry.state = QuestionState::Resolved(ResolvedQuestion::ThirdParty(ticket));
                }
            }
            ReturnBody::Exception(err) => {
                if let Some(entry) = session.tables.questions.get_mut(&question_id) {
                    entry.state = QuestionState::Failed(err);
                }
            }
            ReturnBody::Canceled => {
                if let Some(entry) = session.tables.questions.get_mut(&question_id) {
                    entry.state =
                        QuestionState::Failed(RpcError::BrokenPromise("call canceled".to_string()));
                }
            }
        }
    }

    fn handle_finish(
        &mut self,
        from_peer: EndpointId,
        question_id: QuestionId,
        release_result_caps: bool,
    ) {
        let answer_id = AnswerId(question_id.0);
        let Some(session) = self.peers.get_mut(&from_peer) else {
            return;
        };
        if let Some(answer) = session.tables.answers.remove(&answer_id)
            && release_result_caps
        {
            for export_id in answer.result_exports {
                let _ = session.tables.release_export(export_id, 1);
            }
        }
    }

    fn handle_release(&mut self, from_peer: EndpointId, export_id: ExportId, reference_count: u32) {
        let result = self
            .peers
            .get_mut(&from_peer)
            .ok_or(RpcError::Disconnected)
            .and_then(|session| session.tables.release_export(export_id, reference_count));
        if let Err(err) = result
            && let Some(session) = self.peers.get_mut(&from_peer)
        {
            session.outbound.push_back(Frame::Abort(err));
        }
    }

    fn handle_disembargo(
        &mut self,
        from_peer: EndpointId,
        target: MessageTarget,
        context: DisembargoContext,
    ) {
        match context {
            DisembargoContext::SenderLoopback(embargo_id) => {
                // Echo `ReceiverLoopback` strictly behind all forwarded calls
                // on the ordered stream back to `from_peer`.
                let resolved_import =
                    self.peers
                        .get(&from_peer)
                        .and_then(|session| match &target {
                            MessageTarget::PromisedAnswer { question_id, .. } => {
                                session.tables.answers.get(question_id).and_then(|answer| {
                                    match answer.target {
                                        AnswerTarget::RemoteCap {
                                            peer, import_id, ..
                                        } if peer == from_peer => Some(import_id),
                                        _ => None,
                                    }
                                })
                            }
                            MessageTarget::ImportedCap(import_id) => Some(*import_id),
                        });
                if let Some(import_id) = resolved_import {
                    let session = self.peers.entry(from_peer).or_default();
                    session.outbound.push_back(Frame::Disembargo {
                        target: MessageTarget::ImportedCap(import_id),
                        context: DisembargoContext::ReceiverLoopback(embargo_id),
                    });
                }
            }
            DisembargoContext::ReceiverLoopback(embargo_id) => {
                // Lift the embargo and drain queued local calls in FIFO order.
                let embargo = self
                    .peers
                    .get_mut(&from_peer)
                    .and_then(|session| session.embargoes.remove(&embargo_id));
                let Some(embargo) = embargo else {
                    return;
                };
                if let Some(session) = self.peers.get_mut(&from_peer)
                    && let Some(entry) = session.tables.questions.get_mut(&embargo.question_id)
                {
                    entry.state = QuestionState::Resolved(ResolvedQuestion::LocalCap {
                        local_id: embargo.local_id,
                        key: embargo.key,
                    });
                }
                let mut results = Vec::with_capacity(embargo.queued_calls.len());
                for queued in embargo.queued_calls {
                    let res = self.invoke_local(
                        embargo.local_id,
                        &queued.method,
                        &queued.payload,
                        queued.cap_arg,
                    );
                    results.push(res);
                }
                if let Some(session) = self.peers.get_mut(&from_peer) {
                    session.embargo_results.insert(embargo_id, results);
                }
            }
        }
    }

    fn handle_provide(
        &mut self,
        from_peer: EndpointId,
        question_id: QuestionId,
        target: MessageTarget,
        recipient: EndpointId,
    ) {
        let answer_id = AnswerId(question_id.0);
        let local_id = match self.resolve_inbound_target(from_peer, &target) {
            Ok(ResolvedInboundTarget::Local(id)) => id,
            Ok(ResolvedInboundTarget::Remote { .. }) => {
                self.send_answer_exception(from_peer, answer_id, RpcError::Denied);
                return;
            }
            Err(err) => {
                self.send_answer_exception(from_peer, answer_id, err);
                return;
            }
        };
        let Some(record) = self.local_caps.get(&local_id) else {
            self.send_answer_exception(from_peer, answer_id, RpcError::Unavailable);
            return;
        };
        if record.revoked {
            self.send_answer_exception(from_peer, answer_id, RpcError::Revoked);
            return;
        }
        let key = record.handler.key();
        let nonce = self.mint_handoff_nonce(local_id, recipient);
        self.handoffs.push(PendingHandoff {
            nonce,
            local_cap_id: local_id,
            recipient,
            key: key.clone(),
        });
        let ticket = HandoffTicket {
            target_endpoint: self.endpoint_id,
            nonce,
            capability: key,
        };
        let session = self.peers.entry(from_peer).or_default();
        session.tables.answers.insert(
            answer_id,
            AnswerEntry {
                target: AnswerTarget::Empty,
                result_exports: vec![],
            },
        );
        session.outbound.push_back(Frame::Return {
            answer_id,
            body: ReturnBody::Results(WireValue::Capability(CapDescriptor::ThirdPartyHosted(
                ticket,
            ))),
        });
    }

    fn handle_accept(
        &mut self,
        from_peer: EndpointId,
        question_id: QuestionId,
        nonce: HandoffNonce,
    ) {
        let answer_id = AnswerId(question_id.0);
        // Constant-time scan over pending handoffs matching both nonce and
        // authenticated `from_peer` EndpointId.
        let mut matched_idx = None;
        for (idx, pending) in self.handoffs.iter().enumerate() {
            if pending.nonce.ct_eq(&nonce) && pending.recipient == from_peer {
                matched_idx = Some(idx);
            }
        }
        let Some(idx) = matched_idx else {
            self.send_answer_exception(from_peer, answer_id, RpcError::InvalidHandoff);
            return;
        };
        // Consume atomically (single-use; replay always fails closed).
        let pending = self.handoffs.swap_remove(idx);
        if self.is_revoked(pending.local_cap_id) {
            self.send_answer_exception(from_peer, answer_id, RpcError::Revoked);
            return;
        }
        let session = self.peers.entry(from_peer).or_default();
        let export_id = session.tables.record_export(
            pending.local_cap_id,
            pending.key.clone(),
            &mut session.next_export_id,
        );
        session.tables.answers.insert(
            answer_id,
            AnswerEntry {
                target: AnswerTarget::LocalCap {
                    local_id: pending.local_cap_id,
                    key: pending.key.clone(),
                },
                result_exports: vec![export_id],
            },
        );
        session.outbound.push_back(Frame::Return {
            answer_id,
            body: ReturnBody::Results(WireValue::Capability(CapDescriptor::SenderHosted {
                export_id,
                key: pending.key,
            })),
        });
    }

    fn mint_handoff_nonce(&mut self, local_id: LocalCapId, recipient: EndpointId) -> HandoffNonce {
        let counter = self.nonce_counter;
        self.nonce_counter = self.nonce_counter.wrapping_add(1);
        let mut hasher = Sha256::new();
        hasher.update(self.nonce_salt);
        hasher.update(counter.to_le_bytes());
        hasher.update(local_id.0.to_le_bytes());
        hasher.update(recipient.as_bytes());
        let mut out = [0u8; 32];
        out.copy_from_slice(&hasher.finalize());
        HandoffNonce(out)
    }
}

enum ResolvedInboundTarget {
    Local(LocalCapId),
    Remote {
        peer: EndpointId,
        import_id: ImportId,
    },
}
