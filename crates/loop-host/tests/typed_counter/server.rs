use super::{State, key};
use loop_captp::{
    CallResult, CapRef, CapabilityHandler, CapabilityKey, DispatchContext, EndpointId, Frame,
    MessageTarget, QuestionId, RpcError, TableStats, Vat,
    iroh_transport::{read_frame, to_captp_endpoint_id, write_frame},
};
use std::sync::{Arc, Mutex};

// Only the counter survives reconnect. Each authenticated connection gets a
// separate grant, budget, vat, and stream. Nothing in a Call selects its rights.
struct Grant {
    state: Arc<Mutex<State>>,
    writable: bool,
    remaining: Mutex<u8>,
}

impl CapabilityHandler for Grant {
    fn key(&self) -> CapabilityKey {
        key()
    }

    fn call(
        &self,
        _: &mut DispatchContext<'_>,
        method: &str,
        payload: &[u8],
        _: Option<CapRef>,
    ) -> Result<CallResult, RpcError> {
        let mut budget = self.remaining.lock().unwrap();
        *budget = budget.checked_sub(1).ok_or(RpcError::Denied)?;
        let mut state = self.state.lock().unwrap();
        let value = match method {
            "read" if payload.is_empty() => state.read(),
            "add" if self.writable => state.add(u32::from_le_bytes(
                payload.try_into().map_err(|_| RpcError::Denied)?,
            )),
            _ => return Err(RpcError::Denied),
        };
        Ok(CallResult::Bytes(value.to_le_bytes().to_vec()))
    }
}

// Refuse a second outstanding request before the vat can allocate an answer.
// No capability arguments, pipelining, or third-party introductions.
fn admit(stats: TableStats, frame: &Frame) -> Result<QuestionId, RpcError> {
    match frame {
        Frame::Bootstrap { question_id } if stats == TableStats::default() => Ok(*question_id),
        Frame::Call {
            question_id,
            target: MessageTarget::ImportedCap(_),
            cap_arg: None,
            ..
        } if stats.answers == 0 && stats.exports == 1 => Ok(*question_id),
        _ => Err(RpcError::Denied),
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Scenario {
    Writable,
    ReadOnly,
    Transfer,
    Exhaust,
    Cancel,
    LostReply,
    Reconcile,
}

pub(super) async fn serve(endpoint: &iroh::Endpoint, allowed: EndpointId) {
    use Scenario::*;
    let state = Arc::new(Mutex::new(State::default()));
    for scenario in [
        Writable, ReadOnly, Transfer, Exhaust, Cancel, LostReply, Reconcile,
    ] {
        let conn = loop {
            let conn = endpoint.accept().await.unwrap().await.unwrap();
            if to_captp_endpoint_id(conn.remote_id()) == allowed {
                break conn;
            }
            conn.close(1u32.into(), b"denied");
        };
        let (mut send, mut recv) = conn.accept_bi().await.unwrap();
        let mut vat = Vat::new(to_captp_endpoint_id(endpoint.id()));
        let counter = vat.register_local(Arc::new(Grant {
            state: state.clone(),
            writable: !matches!(scenario, ReadOnly | Reconcile),
            remaining: Mutex::new(3),
        }));
        vat.set_bootstrap(counter);
        let mut canceled = false;
        loop {
            let frame = read_frame(&mut recv).await.unwrap().unwrap();
            let stats = vat.peer_table_stats(allowed);
            if matches!(
                frame,
                Frame::Release {
                    reference_count: 1,
                    ..
                }
            ) {
                assert_eq!(stats.exports, 1);
                vat.receive_frame(allowed, frame);
                assert_eq!(vat.peer_table_stats(allowed), TableStats::default());
                assert_eq!(canceled, scenario == Cancel);
                conn.close(0u32.into(), b"released");
                break;
            }
            let Ok(q) = admit(stats, &frame) else {
                assert!(
                    scenario == Transfer
                        && matches!(
                            frame,
                            Frame::Call {
                                cap_arg: Some(_),
                                ..
                            }
                        )
                );
                conn.close(3u32.into(), b"transfer denied");
                vat.disconnect_peer(allowed);
                break;
            };
            let write = matches!(&frame, Frame::Call { method, .. } if method == "add");
            if write && scenario == Cancel && !canceled {
                // Hold this one request before dispatch. Only its matching
                // Finish can withdraw it. The next read observes no effect.
                assert!(matches!(
                    read_frame(&mut recv).await.unwrap(),
                    Some(Frame::Finish { question_id, .. }) if question_id == q
                ));
                canceled = true;
                continue;
            }
            vat.receive_frame(allowed, frame);
            assert_eq!(
                vat.peer_table_stats(allowed),
                TableStats {
                    exports: 1,
                    answers: 1,
                    ..Default::default()
                }
            );
            if write && scenario == LostReply {
                assert_eq!(state.lock().unwrap().writes, 2);
                conn.close(2u32.into(), b"lost reply");
                vat.disconnect_peer(allowed);
                break;
            }
            let [reply]: [Frame; 1] = vat.drain_outbound(allowed).try_into().unwrap();
            write_frame(&mut send, &reply).await.unwrap();
            let finish = read_frame(&mut recv).await.unwrap().unwrap();
            assert!(
                matches!(finish, Frame::Finish { question_id, release_result_caps: false } if question_id == q)
            );
            vat.receive_frame(allowed, finish);
            assert_eq!(vat.peer_table_stats(allowed).answers, 0);
        }
        assert_eq!(vat.peer_table_stats(allowed), TableStats::default());
        assert!(vat.peers_with_outbound().is_empty());
    }
    let state = state.lock().unwrap();
    assert_eq!((state.value, state.writes), (10, 2));
}

#[test]
fn reject_overflow_and_transfer_before_dispatch() {
    use loop_captp::{CapDescriptor, ImportId};
    let stats = TableStats {
        exports: 1,
        ..Default::default()
    };
    let read = |cap_arg| Frame::Call {
        question_id: QuestionId(2),
        target: MessageTarget::ImportedCap(ImportId(1)),
        method: "read".into(),
        payload: vec![],
        cap_arg,
    };
    assert_eq!(admit(stats, &read(None)), Ok(QuestionId(2)));
    assert_eq!(
        admit(
            TableStats {
                answers: 1,
                ..stats
            },
            &read(None)
        ),
        Err(RpcError::Denied)
    );
    assert_eq!(
        admit(
            stats,
            &Frame::Bootstrap {
                question_id: QuestionId(3)
            }
        ),
        Err(RpcError::Denied)
    );
    let transfer = CapDescriptor::ReceiverHosted {
        import_id: ImportId(1),
    };
    assert_eq!(admit(stats, &read(Some(transfer))), Err(RpcError::Denied));
}
