//! Live `iroh` QUIC integration tests for `loop-captp` (`LK-68`).
#![cfg(feature = "iroh-transport")]

use std::sync::Arc;
use std::time::Duration;

use loop_captp::iroh_transport::IrohVatEndpoint;
use loop_captp::tables::ResolvedQuestion;
use loop_captp::{
    CallResult, CapRef, CapabilityHandler, CapabilityKey, DispatchContext, HandoffNonce,
    MessageTarget, RpcError,
};

const TEST_TIMEOUT: Duration = Duration::from_secs(10);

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

#[tokio::test]
async fn live_iroh_one_rtt_promise_pipelining() {
    tokio::time::timeout(TEST_TIMEOUT, async {
        let alice = IrohVatEndpoint::bind_local().await.unwrap();
        let bob = IrohVatEndpoint::bind_local().await.unwrap();

        let auth_id = bob.register_local(Arc::new(AuthCap {
            expected_token: b"secret-token".to_vec(),
        }));
        bob.set_bootstrap(auth_id);

        let bob_id = alice.connect(bob.addr()).await.unwrap();
        assert_eq!(bob_id, bob.endpoint_id());

        // Batch Bootstrap -> login -> query onto one QUIC bi-stream before awaiting.
        let (q_auth, q_login, q_query) = alice
            .with_vat(|vat| {
                let q_auth = vat.bootstrap(bob_id);
                let q_login = vat.call_pipeline(
                    bob_id,
                    q_auth,
                    vec![],
                    "login",
                    b"secret-token".to_vec(),
                    None,
                )?;
                let q_query = vat.call_pipeline(
                    bob_id,
                    q_login,
                    vec![],
                    "query",
                    b"SELECT 42".to_vec(),
                    None,
                )?;
                Ok::<_, RpcError>((q_auth, q_login, q_query))
            })
            .unwrap();

        alice.flush(bob_id).await.unwrap();

        let res = alice.await_question(bob_id, q_query).await.unwrap();
        assert_eq!(
            res,
            ResolvedQuestion::Bytes(b"rows[1,2,3]:SELECT 42".to_vec())
        );

        let auth_res = alice.await_question(bob_id, q_auth).await.unwrap();
        assert!(matches!(auth_res, ResolvedQuestion::RemoteCap { .. }));
        let login_res = alice.await_question(bob_id, q_login).await.unwrap();
        assert!(matches!(login_res, ResolvedQuestion::RemoteCap { .. }));

        assert_eq!(alice.outbound_stats(bob_id).frames, 3);
        assert_eq!(alice.inbound_stats(bob_id).frames, 3);

        alice.shutdown().await;
        bob.shutdown().await;
    })
    .await
    .expect("test timed out");
}

#[tokio::test]
async fn live_iroh_zero_trust_third_party_handoff_without_alice_proxying() {
    tokio::time::timeout(TEST_TIMEOUT, async {
        let alice = IrohVatEndpoint::bind_local().await.unwrap();
        let bob = IrohVatEndpoint::bind_local().await.unwrap();
        let carol = IrohVatEndpoint::bind_local().await.unwrap();

        let db_id = carol.register_local(Arc::new(DbCap {
            rows: b"rows[1,2,3]".to_vec(),
        }));
        carol.set_bootstrap(db_id);

        let alice_id = alice.endpoint_id();
        let bob_id = bob.endpoint_id();
        let carol_id = alice.connect(carol.addr()).await.unwrap();
        assert_eq!(carol_id, carol.endpoint_id());

        // 1. Alice bootstraps Carol's DbCap.
        let q_boot = alice.bootstrap(carol_id).await.unwrap();
        let carol_import = match alice.await_question(carol_id, q_boot).await.unwrap() {
            ResolvedQuestion::RemoteCap { import_id, .. } => import_id,
            other => panic!("expected RemoteCap, got {other:?}"),
        };

        // 2. Alice asks Carol to mint a 3rd-party handoff ticket bound to Bob.
        let q_provide = alice
            .provide_handoff(carol_id, MessageTarget::ImportedCap(carol_import), bob_id)
            .await
            .unwrap();
        let ticket = match alice.await_question(carol_id, q_provide).await.unwrap() {
            ResolvedQuestion::ThirdParty(ticket) => ticket,
            other => panic!("expected ThirdParty ticket, got {other:?}"),
        };
        assert_eq!(ticket.target_endpoint, carol_id);

        // Snapshot Alice<->Carol traffic before Bob dials Carol directly.
        let alice_out_before = alice.outbound_stats(carol_id).frames;
        let carol_in_from_alice_before = carol.inbound_stats(alice_id).frames;

        // 3. Bob dials Carol directly over QUIC and redeems the nonce.
        let bob_carol_id = bob.connect(carol.addr()).await.unwrap();
        assert_eq!(bob_carol_id, carol_id);

        let q_accept = bob.accept_handoff(carol_id, ticket.nonce).await.unwrap();
        let direct_import = match bob.await_question(carol_id, q_accept).await.unwrap() {
            ResolvedQuestion::RemoteCap { import_id, .. } => import_id,
            other => panic!("expected RemoteCap, got {other:?}"),
        };

        // 4. Bob invokes DbCap directly over QUIC without Alice proxying.
        let q_call = bob
            .call_import(
                carol_id,
                direct_import,
                "query",
                b"direct-over-quic".to_vec(),
                None,
            )
            .await
            .unwrap();
        let call_res = bob.await_question(carol_id, q_call).await.unwrap();
        assert_eq!(
            call_res,
            ResolvedQuestion::Bytes(b"rows[1,2,3]:direct-over-quic".to_vec())
        );

        // Verify zero Alice<->Carol frames occurred during Bob's direct handoff & call.
        assert_eq!(alice.outbound_stats(carol_id).frames, alice_out_before);
        assert_eq!(
            carol.inbound_stats(alice_id).frames,
            carol_in_from_alice_before
        );

        // 5. Replaying the same single-use nonce fails closed.
        let q_replay = bob.accept_handoff(carol_id, ticket.nonce).await.unwrap();
        let replay_err = bob.await_question(carol_id, q_replay).await.unwrap_err();
        assert_eq!(replay_err, RpcError::InvalidHandoff);

        alice.shutdown().await;
        bob.shutdown().await;
        carol.shutdown().await;
    })
    .await
    .expect("test timed out");
}

#[tokio::test]
async fn live_iroh_forged_nonce_and_revoked_cap_fail_closed() {
    tokio::time::timeout(TEST_TIMEOUT, async {
        let alice = IrohVatEndpoint::bind_local().await.unwrap();
        let bob = IrohVatEndpoint::bind_local().await.unwrap();
        let carol = IrohVatEndpoint::bind_local().await.unwrap();
        let eve = IrohVatEndpoint::bind_local().await.unwrap();

        let db_id = carol.register_local(Arc::new(DbCap {
            rows: b"rows[secret]".to_vec(),
        }));
        carol.set_bootstrap(db_id);

        let carol_id = carol.endpoint_id();
        let bob_id = bob.endpoint_id();

        // 1. Forged nonce over live QUIC fails closed with InvalidHandoff.
        eve.connect(carol.addr()).await.unwrap();
        let q_forged = eve
            .accept_handoff(carol_id, HandoffNonce([0xAA; 32]))
            .await
            .unwrap();
        let forged_err = eve.await_question(carol_id, q_forged).await.unwrap_err();
        assert_eq!(forged_err, RpcError::InvalidHandoff);

        // 2. Alice obtains two handoff tickets for Bob.
        alice.connect(carol.addr()).await.unwrap();
        let q_boot = alice.bootstrap(carol_id).await.unwrap();
        let carol_import = match alice.await_question(carol_id, q_boot).await.unwrap() {
            ResolvedQuestion::RemoteCap { import_id, .. } => import_id,
            other => panic!("expected RemoteCap, got {other:?}"),
        };

        let q_p1 = alice
            .provide_handoff(carol_id, MessageTarget::ImportedCap(carol_import), bob_id)
            .await
            .unwrap();
        let ticket_for_wrong_peer = match alice.await_question(carol_id, q_p1).await.unwrap() {
            ResolvedQuestion::ThirdParty(t) => t,
            other => panic!("expected ThirdParty, got {other:?}"),
        };

        // Eve attempting to redeem Bob's ticket over live QUIC fails closed.
        let q_wrong = eve
            .accept_handoff(carol_id, ticket_for_wrong_peer.nonce)
            .await
            .unwrap();
        let wrong_err = eve.await_question(carol_id, q_wrong).await.unwrap_err();
        assert_eq!(wrong_err, RpcError::InvalidHandoff);

        // 3. Bob redeems his valid ticket, then Carol revokes the capability.
        bob.connect(carol.addr()).await.unwrap();
        let q_bob_accept = bob
            .accept_handoff(carol_id, ticket_for_wrong_peer.nonce)
            .await
            .unwrap();
        let bob_import = match bob.await_question(carol_id, q_bob_accept).await.unwrap() {
            ResolvedQuestion::RemoteCap { import_id, .. } => import_id,
            other => panic!("expected RemoteCap, got {other:?}"),
        };

        // Mint a second ticket for Bob, then revoke before Bob redeems it.
        let q_p2 = alice
            .provide_handoff(carol_id, MessageTarget::ImportedCap(carol_import), bob_id)
            .await
            .unwrap();
        let ticket_pre_revoke = match alice.await_question(carol_id, q_p2).await.unwrap() {
            ResolvedQuestion::ThirdParty(t) => t,
            other => panic!("expected ThirdParty, got {other:?}"),
        };

        // Carol revokes db_id!
        carol.revoke_local(db_id).unwrap();

        // Bob's subsequent call on his already-redeemed import fails closed with Revoked.
        let q_revoked_call = bob
            .call_import(
                carol_id,
                bob_import,
                "query",
                b"after-revoke".to_vec(),
                None,
            )
            .await
            .unwrap();
        let call_err = bob
            .await_question(carol_id, q_revoked_call)
            .await
            .unwrap_err();
        assert_eq!(call_err, RpcError::Revoked);

        // Bob's redemption of the second ticket fails closed with Revoked.
        let q_revoked_accept = bob
            .accept_handoff(carol_id, ticket_pre_revoke.nonce)
            .await
            .unwrap();
        let accept_err = bob
            .await_question(carol_id, q_revoked_accept)
            .await
            .unwrap_err();
        assert_eq!(accept_err, RpcError::Revoked);

        alice.shutdown().await;
        bob.shutdown().await;
        carol.shutdown().await;
        eve.shutdown().await;
    })
    .await
    .expect("test timed out");
}
