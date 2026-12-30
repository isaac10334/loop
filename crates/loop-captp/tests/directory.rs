#[path = "../examples/support/mod.rs"]
mod support;

use loop_captp::{
    EndpointId, Frame, ImportId, MessageTarget, QuestionId, RpcError, TableStats,
    directory::Directory,
};

fn bootstrap() -> Frame {
    Frame::Bootstrap {
        question_id: QuestionId(0),
    }
}

#[test]
fn withdrawal_drops_callback_even_with_retained_session() {
    use std::sync::Arc;
    let owner = EndpointId::from_label("owner");
    let peer = EndpointId::from_label("peer");
    let mut dir = Directory::new(owner);
    dir.pair(peer, owner).unwrap();
    let value = Arc::new(vec![42]);
    let weak = Arc::downgrade(&value);
    let key = loop_captp::CapabilityKey::new("loop:node/clock", "1.0.0").unwrap();
    dir.publish(key.clone(), 10, move || Ok((*value).clone()))
        .unwrap();
    let listing = dir.discover(peer, 1).unwrap();
    let mut session = dir.open(&listing, &listing.services[0], peer, 1).unwrap();
    session.receive(bootstrap(), 1).unwrap();
    dir.withdraw(&key);
    assert!(weak.upgrade().is_none());
    session.disconnect();
    assert_eq!(session.stats(), TableStats::default());
}

#[test]
fn consent_expiry_replacement_and_unpair_fence_old_grants() {
    let owner = EndpointId::from_label("owner");
    let peer = EndpointId::from_label("peer");
    let other = EndpointId::from_label("other");
    let mut dir = Directory::new(owner);
    assert!(dir.discover(peer, 0).is_err());
    assert!(dir.pair(peer, other).is_err());
    dir.pair(peer, owner).unwrap();
    assert!(dir.pair(other, owner).is_err());
    support::publish(&mut dir, 10);
    let snapshot = dir.discover(peer, 0).unwrap();
    let ad = &snapshot.services[0];
    let mut forged = snapshot.clone();
    forged.owner = other;
    assert!(dir.open(&forged, ad, peer, 0).is_err());
    forged.owner = owner;
    forged.services[0].expires_at += 1;
    assert!(dir.open(&forged, &forged.services[0], peer, 0).is_err());
    let mut expired = dir.open(&snapshot, ad, peer, 9).unwrap();
    assert!(dir.discover(peer, 10).unwrap().services.is_empty());
    assert!(dir.open(&snapshot, ad, peer, 10).is_err());
    assert_eq!(expired.receive(bootstrap(), 10), Err(RpcError::Revoked));
    support::publish(&mut dir, 20);
    for unpair in [false, true] {
        let current = dir.discover(peer, 10).unwrap();
        let ad = &current.services[0];
        let mut live = dir.open(&current, ad, peer, 10).unwrap();
        live.receive(bootstrap(), 10).unwrap();
        assert_eq!(live.stats().exports, 1);
        if unpair {
            dir.unpair();
            assert!(dir.discover(peer, 11).is_err());
            dir.pair(peer, owner).unwrap();
        }
        support::publish(&mut dir, 20);
        assert!(dir.open(&current, ad, peer, 11).is_err());
        assert_eq!(live.receive(bootstrap(), 11), Err(RpcError::Revoked));
        assert_eq!(live.stats(), TableStats::default());
    }
}

#[test]
fn no_commands_arguments_or_introductions() {
    let owner = EndpointId::from_label("owner");
    let peer = EndpointId::from_label("peer");
    let mut dir = Directory::new(owner);
    dir.pair(peer, owner).unwrap();
    support::publish(&mut dir, 10);
    let listing = dir.discover(peer, 0).unwrap();
    for frame in [
        Frame::Call {
            question_id: QuestionId(1),
            target: MessageTarget::ImportedCap(ImportId(0)),
            method: "run".into(),
            payload: vec![],
            cap_arg: None,
        },
        Frame::Call {
            question_id: QuestionId(1),
            target: MessageTarget::ImportedCap(ImportId(0)),
            method: "read".into(),
            payload: vec![1],
            cap_arg: None,
        },
        Frame::Provide {
            question_id: QuestionId(1),
            target: MessageTarget::ImportedCap(ImportId(0)),
            recipient: owner,
        },
    ] {
        let mut session = dir.open(&listing, &listing.services[0], peer, 0).unwrap();
        session.receive(bootstrap(), 0).unwrap();
        session
            .receive(
                Frame::Finish {
                    question_id: QuestionId(0),
                    release_result_caps: false,
                },
                0,
            )
            .unwrap();
        assert_eq!(session.receive(frame, 1), Err(RpcError::Denied));
        assert_eq!(session.stats(), TableStats::default());
    }
}
