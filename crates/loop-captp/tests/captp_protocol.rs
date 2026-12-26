//! End-to-end protocol & security tests for `loop-captp` (`LK-1`).

use std::sync::{Arc, Mutex};

use loop_captp::tables::{QuestionState, ResolvedQuestion, TableStats};
use loop_captp::vat::QuestionCallOutcome;
use loop_captp::{
    CallResult, CapRef, CapabilityHandler, CapabilityKey, DispatchContext, EndpointId,
    HandoffNonce, HandoffTicket, LoopbackFabric, MessageTarget, RpcError, Vat, WitCapabilityHandle,
};

struct DbCap {
    rows: Vec<u8>,
}

impl CapabilityHandler for DbCap {
    fn key(&self) -> CapabilityKey {
        CapabilityKey::new("loop:test/db", "0.1.0").unwrap()
    }

    fn call(
        &self,
        _ctx: &mut DispatchContext<'_>,
        method: &str,
        payload: &[u8],
        _cap_arg: Option<CapRef>,
    ) -> Result<CallResult, RpcError> {
        match method {
            "query" => {
                let mut out = self.rows.clone();
                out.extend_from_slice(b":");
                out.extend_from_slice(payload);
                Ok(CallResult::Bytes(out))
            }
            other => Err(RpcError::UnknownMethod(other.to_string())),
        }
    }
}

struct AuthCap {
    expected_token: Vec<u8>,
}

impl CapabilityHandler for AuthCap {
    fn key(&self) -> CapabilityKey {
        CapabilityKey::new("loop:test/auth", "0.1.0").unwrap()
    }

    fn call(
        &self,
        ctx: &mut DispatchContext<'_>,
        method: &str,
        payload: &[u8],
        _cap_arg: Option<CapRef>,
    ) -> Result<CallResult, RpcError> {
        match method {
            "login" => {
                if payload != self.expected_token.as_slice() {
                    return Err(RpcError::Denied);
                }
                let db_id = ctx.register_local(Arc::new(DbCap {
                    rows: b"rows[1,2,3]".to_vec(),
                }));
                Ok(CallResult::Capability(CapRef::Local(db_id)))
            }
            other => Err(RpcError::UnknownMethod(other.to_string())),
        }
    }
}

struct RecorderCap {
    log: Arc<Mutex<Vec<String>>>,
}

impl CapabilityHandler for RecorderCap {
    fn key(&self) -> CapabilityKey {
        CapabilityKey::new("loop:test/recorder", "0.1.0").unwrap()
    }

    fn call(
        &self,
        _ctx: &mut DispatchContext<'_>,
        method: &str,
        payload: &[u8],
        _cap_arg: Option<CapRef>,
    ) -> Result<CallResult, RpcError> {
        match method {
            "record" => {
                let entry = String::from_utf8_lossy(payload).into_owned();
                self.log.lock().unwrap().push(entry.clone());
                Ok(CallResult::Bytes(format!("ack:{entry}").into_bytes()))
            }
            other => Err(RpcError::UnknownMethod(other.to_string())),
        }
    }
}

struct BouncerCap;

impl CapabilityHandler for BouncerCap {
    fn key(&self) -> CapabilityKey {
        CapabilityKey::new("loop:test/bouncer", "0.1.0").unwrap()
    }

    fn call(
        &self,
        _ctx: &mut DispatchContext<'_>,
        method: &str,
        _payload: &[u8],
        cap_arg: Option<CapRef>,
    ) -> Result<CallResult, RpcError> {
        match method {
            "bounce" => match cap_arg {
                Some(cap) => Ok(CallResult::Capability(cap)),
                None => Err(RpcError::Denied),
            },
            other => Err(RpcError::UnknownMethod(other.to_string())),
        }
    }
}

struct ScopedFileCap {
    contents: Vec<u8>,
}

impl CapabilityHandler for ScopedFileCap {
    fn key(&self) -> CapabilityKey {
        CapabilityKey::new("loop:document-tool/documents", "0.1.0").unwrap()
    }

    fn call(
        &self,
        _ctx: &mut DispatchContext<'_>,
        method: &str,
        _payload: &[u8],
        _cap_arg: Option<CapRef>,
    ) -> Result<CallResult, RpcError> {
        match method {
            "read" => Ok(CallResult::Bytes(self.contents.clone())),
            other => Err(RpcError::UnknownMethod(other.to_string())),
        }
    }
}

#[test]
fn questions_are_peer_local_and_rejected_pipelines_do_not_allocate() {
    use loop_captp::QuestionId;
    let mut vat = Vat::new(EndpointId::from_label("alice"));
    let bob = EndpointId::from_label("bob");
    let carol = EndpointId::from_label("carol");
    let first = vat.bootstrap(bob);
    assert_eq!(first, QuestionId(1));
    assert!(matches!(
        vat.call_pipeline(carol, first, vec![], "read", vec![], None),
        Err(RpcError::BrokenPromise(_))
    ));
    assert!(vat.drain_outbound(carol).is_empty());
    assert_eq!(vat.bootstrap(carol), first);
    let second = vat
        .call_pipeline(bob, first, vec![], "read", vec![], None)
        .unwrap();
    assert_eq!(second, QuestionId(2));
    assert_eq!(vat.peer_table_stats(bob).questions, 2);
    assert_eq!(vat.peer_table_stats(carol).questions, 1);
}

#[test]
fn four_table_routing_and_refcounted_gc() {
    let alice = EndpointId::from_label("alice");
    let server = EndpointId::from_label("server");

    let mut fabric = LoopbackFabric::new();
    fabric.add_vat(Vat::new(alice));

    let mut server_vat = Vat::new(server);
    let file_id = server_vat.register_local(Arc::new(ScopedFileCap {
        contents: b"hello-captp".to_vec(),
    }));
    server_vat.set_bootstrap(file_id);
    fabric.add_vat(server_vat);

    // Bootstrap allocates Question on Alice, Answer + Export on Server, Import on Alice.
    let q_boot = fabric.vat_mut(alice).bootstrap(server);
    fabric.pump_until_idle().unwrap();

    let import_id = match fabric.vat(alice).question_state(server, q_boot) {
        Some(QuestionState::Resolved(ResolvedQuestion::RemoteCap { import_id, .. })) => *import_id,
        other => panic!("expected RemoteCap, got {other:?}"),
    };

    assert_eq!(
        fabric.vat(alice).peer_table_stats(server),
        TableStats {
            questions: 1,
            answers: 0,
            imports: 1,
            exports: 0,
        }
    );
    assert_eq!(
        fabric.vat(server).peer_table_stats(alice),
        TableStats {
            questions: 0,
            answers: 1,
            imports: 0,
            exports: 1,
        }
    );

    // Invoke read() on the imported capability.
    let q_read = fabric
        .vat_mut(alice)
        .call_import(server, import_id, "read", vec![], None)
        .unwrap();
    fabric.pump_until_idle().unwrap();

    assert_eq!(
        fabric.vat(alice).question_state(server, q_read),
        Some(&QuestionState::Resolved(ResolvedQuestion::Bytes(
            b"hello-captp".to_vec()
        )))
    );

    // Finish questions and release the import; all 4 tables must drain to 0.
    fabric
        .vat_mut(alice)
        .finish_question(server, q_read, false)
        .unwrap();
    fabric
        .vat_mut(alice)
        .finish_question(server, q_boot, false)
        .unwrap();
    fabric
        .vat_mut(alice)
        .release_import(server, import_id, 1)
        .unwrap();
    fabric.pump_until_idle().unwrap();

    assert_eq!(
        fabric.vat(alice).peer_table_stats(server),
        TableStats::default()
    );
    assert_eq!(
        fabric.vat(server).peer_table_stats(alice),
        TableStats::default()
    );
}

#[test]
fn promise_pipelining_collapses_two_dependent_calls_into_one_rtt() {
    let client = EndpointId::from_label("client");
    let server = EndpointId::from_label("server");

    let mut fabric = LoopbackFabric::new();
    fabric.add_vat(Vat::new(client));

    let mut server_vat = Vat::new(server);
    let auth_id = server_vat.register_local(Arc::new(AuthCap {
        expected_token: b"secret-session".to_vec(),
    }));
    server_vat.set_bootstrap(auth_id);
    fabric.add_vat(server_vat);

    // Acquire auth capability first.
    let q_boot = fabric.vat_mut(client).bootstrap(server);
    fabric.pump_until_idle().unwrap();
    let auth_import = match fabric.vat(client).question_state(server, q_boot) {
        Some(QuestionState::Resolved(ResolvedQuestion::RemoteCap { import_id, .. })) => *import_id,
        other => panic!("expected auth import, got {other:?}"),
    };

    // --- Pipelined path: auth.login() -> db.query() in 1 RTT ---
    fabric.reset_metrics();

    let q_login = fabric
        .vat_mut(client)
        .call_import(
            server,
            auth_import,
            "login",
            b"secret-session".to_vec(),
            None,
        )
        .unwrap();
    let q_query = fabric
        .vat_mut(client)
        .call_pipeline(
            server,
            q_login,
            vec![],
            "query",
            b"SELECT * FROM notes".to_vec(),
            None,
        )
        .unwrap();

    fabric.pump_until_idle().unwrap();

    assert_eq!(
        fabric.measured_rtts(),
        1,
        "dependent auth.login() -> db.query() must collapse into 1 RTT (half_trips={})",
        fabric.half_trips()
    );
    assert_eq!(
        fabric.vat(client).question_state(server, q_query),
        Some(&QuestionState::Resolved(ResolvedQuestion::Bytes(
            b"rows[1,2,3]:SELECT * FROM notes".to_vec()
        )))
    );

    // --- Baseline non-pipelined path: requires 2 RTTs ---
    fabric.reset_metrics();

    let q_login_seq = fabric
        .vat_mut(client)
        .call_import(
            server,
            auth_import,
            "login",
            b"secret-session".to_vec(),
            None,
        )
        .unwrap();
    fabric.pump_until_idle().unwrap();
    let db_import = match fabric.vat(client).question_state(server, q_login_seq) {
        Some(QuestionState::Resolved(ResolvedQuestion::RemoteCap { import_id, .. })) => *import_id,
        other => panic!("expected db import, got {other:?}"),
    };

    let q_query_seq = fabric
        .vat_mut(client)
        .call_import(server, db_import, "query", b"SELECT 1".to_vec(), None)
        .unwrap();
    fabric.pump_until_idle().unwrap();

    assert_eq!(fabric.measured_rtts(), 2);
    assert_eq!(
        fabric.vat(client).question_state(server, q_query_seq),
        Some(&QuestionState::Resolved(ResolvedQuestion::Bytes(
            b"rows[1,2,3]:SELECT 1".to_vec()
        )))
    );
}

#[test]
fn embargoed_local_short_circuit_preserves_e_order() {
    let alice = EndpointId::from_label("alice");
    let bob = EndpointId::from_label("bob");

    let execution_log = Arc::new(Mutex::new(Vec::<String>::new()));

    let mut fabric = LoopbackFabric::new();
    let mut alice_vat = Vat::new(alice);
    let local_recorder = alice_vat.register_local(Arc::new(RecorderCap {
        log: Arc::clone(&execution_log),
    }));
    fabric.add_vat(alice_vat);

    let mut bob_vat = Vat::new(bob);
    let bouncer_id = bob_vat.register_local(Arc::new(BouncerCap));
    bob_vat.set_bootstrap(bouncer_id);
    fabric.add_vat(bob_vat);

    // Alice bootstraps Bob's BouncerCap.
    let q_boot = fabric.vat_mut(alice).bootstrap(bob);
    fabric.pump_until_idle().unwrap();
    let bouncer_import = match fabric.vat(alice).question_state(bob, q_boot) {
        Some(QuestionState::Resolved(ResolvedQuestion::RemoteCap { import_id, .. })) => *import_id,
        other => panic!("expected bouncer import, got {other:?}"),
    };

    // Step 1: Alice sends bob.bounce(local_recorder).
    let q_bounce = fabric
        .vat_mut(alice)
        .call_import(
            bob,
            bouncer_import,
            "bounce",
            vec![],
            Some(CapRef::Local(local_recorder)),
        )
        .unwrap();

    // Wave 1: Bob receives bounce(X) and queues Return(ReceiverHosted(X)) to Alice.
    fabric.pump_wave().unwrap();

    // Step 2: Before Return(ReceiverHosted(X)) arrives at Alice, Alice pipelines
    // call #1 ("first") onto q_bounce.
    let q_first = fabric
        .vat_mut(alice)
        .call_pipeline(bob, q_bounce, vec![], "record", b"first".to_vec(), None)
        .unwrap();

    // Wave 2 delivers BOTH in-flight streams concurrently:
    // - Return(ReceiverHosted(X)) arrives at Alice -> Alice installs Embargo and sends Disembargo(SenderLoopback).
    // - Call("first") arrives at Bob -> Bob forwards Call("first") back to Alice.
    fabric.pump_wave().unwrap();

    let embargo_id = match fabric.vat(alice).question_state(bob, q_bounce) {
        Some(QuestionState::Embargoed { embargo_id, .. }) => *embargo_id,
        other => panic!("expected q_bounce to be Embargoed, got {other:?}"),
    };

    // Step 3: Alice now invokes call #2 ("second") on the resolved handle q_bounce.
    // Without an embargo, "second" would short-circuit immediately and run BEFORE "first"!
    let outcome_second = fabric
        .vat_mut(alice)
        .call_question(bob, q_bounce, "record", b"second".to_vec(), None)
        .unwrap();
    assert_eq!(
        outcome_second,
        QuestionCallOutcome::EmbargoQueued {
            embargo_id,
            call_index: 0,
        }
    );
    assert!(
        execution_log.lock().unwrap().is_empty(),
        "embargoed local call must NOT overtake in-flight pipelined call"
    );

    // Drain remaining waves: Bob's forwarded "first" executes first, then
    // Disembargo(ReceiverLoopback) lifts the embargo and drains "second".
    fabric.pump_until_idle().unwrap();

    assert_eq!(
        fabric.vat(alice).question_state(bob, q_first),
        Some(&QuestionState::Resolved(ResolvedQuestion::Bytes(
            b"ack:first".to_vec()
        )))
    );
    assert_eq!(
        fabric.vat(alice).embargo_results(bob, embargo_id),
        Some([Ok(CallResult::Bytes(b"ack:second".to_vec()))].as_slice())
    );
    assert_eq!(
        *execution_log.lock().unwrap(),
        vec!["first".to_string(), "second".to_string()],
        "E-order violated: in-flight call 'first' must execute strictly before local 'second'"
    );

    // Step 4: After disembargo, calls short-circuit locally with 0 network frames.
    fabric.reset_metrics();
    let outcome_third = fabric
        .vat_mut(alice)
        .call_question(bob, q_bounce, "record", b"third".to_vec(), None)
        .unwrap();
    assert_eq!(
        outcome_third,
        QuestionCallOutcome::LocalImmediate(Ok(CallResult::Bytes(b"ack:third".to_vec())))
    );
    assert_eq!(fabric.total_frames_touching(alice), 0);
    assert_eq!(
        *execution_log.lock().unwrap(),
        vec![
            "first".to_string(),
            "second".to_string(),
            "third".to_string()
        ]
    );
}

#[test]
fn zero_trust_third_party_handoff_without_alice_proxying() {
    let alice = EndpointId::from_label("alice");
    let bob = EndpointId::from_label("bob");
    let carol = EndpointId::from_label("carol");

    let mut fabric = LoopbackFabric::new();
    fabric.add_vat(Vat::new(alice));
    fabric.add_vat(Vat::new(bob));

    let mut carol_vat = Vat::new(carol);
    let secret_file = carol_vat.register_local(Arc::new(ScopedFileCap {
        contents: b"carol-scoped-secret-payload".to_vec(),
    }));
    carol_vat.set_bootstrap(secret_file);
    fabric.add_vat(carol_vat);

    // 1. Alice holds a remote reference to Carol's scoped file capability.
    let q_boot = fabric.vat_mut(alice).bootstrap(carol);
    fabric.pump_until_idle().unwrap();
    let carol_file_import = match fabric.vat(alice).question_state(carol, q_boot) {
        Some(QuestionState::Resolved(ResolvedQuestion::RemoteCap { import_id, .. })) => *import_id,
        other => panic!("expected Carol file import, got {other:?}"),
    };

    // 2. Alice asks Carol to mint a one-time handoff ticket bound to Bob's EndpointId.
    let q_provide = fabric.vat_mut(alice).provide_handoff(
        carol,
        MessageTarget::ImportedCap(carol_file_import),
        bob,
    );
    fabric.pump_until_idle().unwrap();

    let ticket: HandoffTicket = match fabric.vat(alice).question_state(carol, q_provide) {
        Some(QuestionState::Resolved(ResolvedQuestion::ThirdParty(ticket))) => ticket.clone(),
        other => panic!("expected ThirdParty HandoffTicket, got {other:?}"),
    };
    assert_eq!(ticket.target_endpoint, carol);

    // 3. Alice hands (CarolEndpointId, nonce) to Bob; now reset metrics to
    //    prove Alice proxies ZERO frames/bytes of Bob <-> Carol traffic!
    fabric.reset_metrics();

    // 4. Bob dials Carol directly and redeems the one-time nonce, then pipelines read().
    let q_accept = fabric
        .vat_mut(bob)
        .accept_handoff(ticket.target_endpoint, ticket.nonce);
    let q_read = fabric
        .vat_mut(bob)
        .call_pipeline(
            ticket.target_endpoint,
            q_accept,
            vec![],
            "read",
            vec![],
            None,
        )
        .unwrap();
    fabric.pump_until_idle().unwrap();

    assert_eq!(
        fabric.vat(bob).question_state(carol, q_read),
        Some(&QuestionState::Resolved(ResolvedQuestion::Bytes(
            b"carol-scoped-secret-payload".to_vec()
        )))
    );
    assert_eq!(
        fabric.measured_rtts(),
        1,
        "Bob's Accept + pipelined read() should complete in 1 RTT directly with Carol"
    );
    assert_eq!(
        fabric.total_frames_touching(alice),
        0,
        "Alice must proxy 0 frames after 3rd-party handoff"
    );
    assert!(fabric.link_stats(bob, carol).frames >= 2);
}

#[test]
fn forged_wrong_recipient_and_replayed_handoff_nonces_fail_closed() {
    let alice = EndpointId::from_label("alice");
    let bob = EndpointId::from_label("bob");
    let mallory = EndpointId::from_label("mallory");
    let carol = EndpointId::from_label("carol");

    let mut fabric = LoopbackFabric::new();
    fabric.add_vat(Vat::new(alice));
    fabric.add_vat(Vat::new(bob));
    fabric.add_vat(Vat::new(mallory));

    let mut carol_vat = Vat::new(carol);
    let file_id = carol_vat.register_local(Arc::new(ScopedFileCap {
        contents: b"top-secret".to_vec(),
    }));
    carol_vat.set_bootstrap(file_id);
    fabric.add_vat(carol_vat);

    // Alice mints a handoff ticket for Bob.
    let q_boot = fabric.vat_mut(alice).bootstrap(carol);
    fabric.pump_until_idle().unwrap();
    let import_id = match fabric.vat(alice).question_state(carol, q_boot) {
        Some(QuestionState::Resolved(ResolvedQuestion::RemoteCap { import_id, .. })) => *import_id,
        other => panic!("expected import, got {other:?}"),
    };
    let q_provide =
        fabric
            .vat_mut(alice)
            .provide_handoff(carol, MessageTarget::ImportedCap(import_id), bob);
    fabric.pump_until_idle().unwrap();
    let ticket = match fabric.vat(alice).question_state(carol, q_provide) {
        Some(QuestionState::Resolved(ResolvedQuestion::ThirdParty(t))) => t.clone(),
        other => panic!("expected ticket, got {other:?}"),
    };

    // 1. Forged nonce from Bob fails closed.
    let forged = HandoffNonce([0xAB; 32]);
    let q_forged = fabric.vat_mut(bob).accept_handoff(carol, forged);
    fabric.pump_until_idle().unwrap();
    assert_eq!(
        fabric.vat(bob).question_state(carol, q_forged),
        Some(&QuestionState::Failed(RpcError::InvalidHandoff))
    );

    // 2. Mallory presenting Bob's real nonce fails closed (recipient-bound) and
    //    does not mint any export for Mallory.
    let q_mallory = fabric.vat_mut(mallory).accept_handoff(carol, ticket.nonce);
    fabric.pump_until_idle().unwrap();
    assert_eq!(
        fabric.vat(mallory).question_state(carol, q_mallory),
        Some(&QuestionState::Failed(RpcError::InvalidHandoff))
    );
    assert_eq!(fabric.vat(carol).peer_table_stats(mallory).exports, 0);

    // 3. Bob redeems the valid nonce once -> succeeds.
    let q_bob_ok = fabric.vat_mut(bob).accept_handoff(carol, ticket.nonce);
    fabric.pump_until_idle().unwrap();
    assert!(matches!(
        fabric.vat(bob).question_state(carol, q_bob_ok),
        Some(QuestionState::Resolved(ResolvedQuestion::RemoteCap { .. }))
    ));

    // 4. Bob replays the exact same nonce -> fails closed (one-time consumption).
    let q_bob_replay = fabric.vat_mut(bob).accept_handoff(carol, ticket.nonce);
    fabric.pump_until_idle().unwrap();
    assert_eq!(
        fabric.vat(bob).question_state(carol, q_bob_replay),
        Some(&QuestionState::Failed(RpcError::InvalidHandoff))
    );
}

#[test]
fn revoked_export_rejects_direct_pipelined_and_handoff_calls() {
    let client = EndpointId::from_label("client");
    let bob = EndpointId::from_label("bob");
    let server = EndpointId::from_label("server");

    let mut fabric = LoopbackFabric::new();
    fabric.add_vat(Vat::new(client));
    fabric.add_vat(Vat::new(bob));

    let mut server_vat = Vat::new(server);
    let file_id = server_vat.register_local(Arc::new(ScopedFileCap {
        contents: b"live-data".to_vec(),
    }));
    server_vat.set_bootstrap(file_id);
    fabric.add_vat(server_vat);

    // Client bootstraps file_id and also mints a handoff ticket for Bob before revocation.
    let q_boot = fabric.vat_mut(client).bootstrap(server);
    fabric.pump_until_idle().unwrap();
    let file_import = match fabric.vat(client).question_state(server, q_boot) {
        Some(QuestionState::Resolved(ResolvedQuestion::RemoteCap { import_id, .. })) => *import_id,
        other => panic!("expected import, got {other:?}"),
    };
    let q_provide = fabric.vat_mut(client).provide_handoff(
        server,
        MessageTarget::ImportedCap(file_import),
        bob,
    );
    fabric.pump_until_idle().unwrap();
    let ticket = match fabric.vat(client).question_state(server, q_provide) {
        Some(QuestionState::Resolved(ResolvedQuestion::ThirdParty(t))) => t.clone(),
        other => panic!("expected ticket, got {other:?}"),
    };

    // Server revokes file_id!
    fabric.vat_mut(server).revoke_local(file_id).unwrap();

    // 1. Direct call on revoked export fails closed with Revoked.
    let q_direct = fabric
        .vat_mut(client)
        .call_import(server, file_import, "read", vec![], None)
        .unwrap();
    // 2. Pipelined call targeting the original bootstrap answer also fails closed with Revoked.
    let q_pipe = fabric
        .vat_mut(client)
        .call_pipeline(server, q_boot, vec![], "read", vec![], None)
        .unwrap();
    // 3. Pending handoff ticket redeemed after revocation fails closed with Revoked.
    let q_accept = fabric.vat_mut(bob).accept_handoff(server, ticket.nonce);

    fabric.pump_until_idle().unwrap();

    assert_eq!(
        fabric.vat(client).question_state(server, q_direct),
        Some(&QuestionState::Failed(RpcError::Revoked))
    );
    assert_eq!(
        fabric.vat(client).question_state(server, q_pipe),
        Some(&QuestionState::Failed(RpcError::Revoked))
    );
    assert_eq!(
        fabric.vat(bob).question_state(server, q_accept),
        Some(&QuestionState::Failed(RpcError::Revoked))
    );
}

#[test]
fn wit_borrow_handle_cannot_mint_third_party_handoff() {
    let alice = EndpointId::from_label("alice");
    let bob = EndpointId::from_label("bob");
    let carol = EndpointId::from_label("carol");
    let key = CapabilityKey::new("loop:document-tool/documents", "0.1.0").unwrap();

    let mut alice_vat = Vat::new(alice);
    let cap_ref = CapRef::Remote {
        peer: carol,
        import_id: loop_captp::ImportId(1),
    };

    let borrowed = WitCapabilityHandle::borrowed(cap_ref, key.clone(), 42);
    assert_eq!(
        alice_vat.provide_wit_handoff(&borrowed, bob),
        Err(RpcError::Denied),
        "WIT borrow<T> handle must not be transferable via 3rd-party handoff"
    );

    let owned = WitCapabilityHandle::owned(cap_ref, key);
    assert!(alice_vat.provide_wit_handoff(&owned, bob).is_ok());
}

#[test]
fn dropped_peer_cleans_up_all_four_tables_deterministically() {
    let alice = EndpointId::from_label("alice");
    let bob = EndpointId::from_label("bob");

    let mut fabric = LoopbackFabric::new();
    fabric.add_vat(Vat::new(alice));

    let mut bob_vat = Vat::new(bob);
    let auth_id = bob_vat.register_local(Arc::new(AuthCap {
        expected_token: b"ok".to_vec(),
    }));
    bob_vat.set_bootstrap(auth_id);
    fabric.add_vat(bob_vat);

    let q_boot = fabric.vat_mut(alice).bootstrap(bob);
    fabric.pump_until_idle().unwrap();
    let auth_import = match fabric.vat(alice).question_state(bob, q_boot) {
        Some(QuestionState::Resolved(ResolvedQuestion::RemoteCap { import_id, .. })) => *import_id,
        other => panic!("expected import, got {other:?}"),
    };

    // Queue an in-flight call so Alice has both Questions and Imports, and Bob
    // has Answers and Exports.
    let _q_inflight = fabric
        .vat_mut(alice)
        .call_import(bob, auth_import, "login", b"ok".to_vec(), None)
        .unwrap();

    assert!(fabric.vat(alice).peer_table_stats(bob).questions > 0);
    assert!(fabric.vat(alice).peer_table_stats(bob).imports > 0);
    assert!(fabric.vat(bob).peer_table_stats(alice).answers > 0);
    assert!(fabric.vat(bob).peer_table_stats(alice).exports > 0);

    // Simulate abrupt peer disconnect.
    fabric.drop_connection(alice, bob);

    assert_eq!(
        fabric.vat(alice).peer_table_stats(bob),
        TableStats::default()
    );
    assert_eq!(
        fabric.vat(bob).peer_table_stats(alice),
        TableStats::default()
    );
}
