//! Direct service discovery and CapTP calls across disposable loopback identities.
#![cfg(feature = "iroh-transport")]

#[path = "../examples/support/mod.rs"]
mod support;

use iroh::{
    Endpoint,
    endpoint::{Connection, RecvStream, SendStream, presets},
};
use loop_captp::{
    EndpointId, Frame, QuestionId, TableStats, Vat,
    directory::{Directory, Session},
    encode_frame,
    iroh_transport::{CAPTP_ALPN, read_frame, to_captp_endpoint_id as id, write_frame},
    tables::{QuestionState, ResolvedQuestion},
};
use std::{net::SocketAddr, time::Duration};

async fn endpoint() -> Endpoint {
    let ep = Endpoint::builder(presets::Minimal)
        .alpns(vec![CAPTP_ALPN.to_vec()])
        .bind_addr(SocketAddr::from(([127, 0, 0, 1], 0)))
        .unwrap()
        .bind()
        .await
        .unwrap();
    assert!(ep.addr().ip_addrs().any(|a| a.ip().is_loopback()));
    assert!(ep.addr().ip_addrs().all(|a| a.ip().is_loopback()));
    assert_eq!(ep.addr().relay_urls().count(), 0);
    ep
}

async fn connect(caller: &Endpoint, owner: &Endpoint) -> (Connection, Connection) {
    let (outgoing, incoming) = tokio::join!(caller.connect(owner.addr(), CAPTP_ALPN), async {
        owner.accept().await.unwrap().await.unwrap()
    });
    let outgoing = outgoing.unwrap();
    assert_eq!(outgoing.remote_id(), owner.id());
    assert_eq!(incoming.remote_id(), caller.id());
    (outgoing, incoming)
}

struct Stream {
    tx: SendStream,
    rx: RecvStream,
    sent: usize,
}

impl Stream {
    async fn send(&mut self, frame: Frame) {
        write_frame(&mut self.tx, &frame).await.unwrap();
        self.sent += 4 + encode_frame(&frame).unwrap().len();
    }

    async fn flush(&mut self, vat: &mut Vat, pin: EndpointId) {
        let [frame]: [Frame; 1] = vat.drain_outbound(pin).try_into().unwrap();
        self.send(frame).await;
    }

    async fn request(&mut self, vat: &mut Vat, pin: EndpointId, q: QuestionId) -> ResolvedQuestion {
        self.flush(vat, pin).await;
        vat.receive_frame(pin, read_frame(&mut self.rx).await.unwrap().unwrap());
        let Some(QuestionState::Resolved(value)) = vat.question_state(pin, q).cloned() else {
            panic!("expected service response")
        };
        vat.finish_question(pin, q, false).unwrap();
        self.flush(vat, pin).await;
        value
    }
}

async fn serve(server: &Connection, mut session: Session, release: bool) -> usize {
    let (tx, rx) = server.accept_bi().await.unwrap();
    let mut stream = Stream { tx, rx, sent: 0 };
    // Bootstrap, Finish, Call, Finish, then either Release or transport loss.
    for _ in 0..4 {
        let frame = read_frame(&mut stream.rx).await.unwrap().unwrap();
        if let Some(reply) = session.receive(frame, 1).unwrap() {
            stream.send(reply).await;
        }
    }
    assert_eq!(session.stats().exports, 1);
    if release {
        let frame = read_frame(&mut stream.rx).await.unwrap().unwrap();
        assert!(matches!(frame, Frame::Release { .. }));
        assert!(session.receive(frame, 1).unwrap().is_none());
    } else {
        server.close(0u32.into(), b"leaving");
        session.disconnect();
    }
    assert_eq!(session.stats(), TableStats::default());
    stream.sent
}

#[tokio::test]
async fn paired_direct() {
    tokio::time::timeout(Duration::from_secs(15), exercise())
        .await
        .unwrap();
}

async fn exercise() {
    let (owner, caller, other) = tokio::join!(endpoint(), endpoint(), endpoint());
    let pin = id(owner.id());
    let peer = id(caller.id());
    let mut dir = Directory::new(pin);
    dir.pair(peer, pin).unwrap();
    support::publish(&mut dir, 100);
    let listing = dir.discover(peer, 1).unwrap();
    assert_eq!((listing.owner, listing.peer), (pin, peer));
    assert_eq!(listing.services.len(), 2);

    // A different authenticated endpoint presents the paired caller's listing.
    let (rogue, incoming) = connect(&other, &owner).await;
    let observed = id(incoming.remote_id());
    assert!(dir.discover(observed, 1).is_err());
    assert!(
        dir.open(&listing, &listing.services[0], observed, 1)
            .is_err()
    );
    incoming.close(1u32.into(), b"unpaired");
    rogue.closed().await;

    let (client, server) = connect(&caller, &owner).await;
    assert_eq!(id(client.remote_id()), pin);
    let authenticated = id(server.remote_id());
    let mut sent = 0;
    let mut received = 0;
    let expected = [
        (
            "loop:node/execution-profile",
            b"wasm32-wasip2;slots=1".as_slice(),
        ),
        ("loop:node/clock", b"42".as_slice()),
    ];
    for (ad, (contract, value)) in listing.services.iter().zip(expected) {
        assert_eq!(ad.key.id(), contract);
        let session = dir.open(&listing, ad, authenticated, 1).unwrap();
        let release = contract == "loop:node/execution-profile";
        let consume = async {
            let mut vat = Vat::new(peer);
            let (tx, rx) = client.open_bi().await.unwrap();
            let mut stream = Stream { tx, rx, sent: 0 };
            let q = vat.bootstrap(pin);
            let ResolvedQuestion::RemoteCap {
                peer: from,
                key,
                import_id,
            } = stream.request(&mut vat, pin, q).await
            else {
                panic!("missing service")
            };
            assert_eq!((from, &key), (pin, &ad.key));
            let q = vat
                .call_import(pin, import_id, "read", vec![], None)
                .unwrap();
            assert_eq!(
                stream.request(&mut vat, pin, q).await,
                ResolvedQuestion::Bytes(value.to_vec())
            );
            assert_eq!(vat.peer_table_stats(pin).imports, 1);
            if release {
                vat.release_import(pin, import_id, 1).unwrap();
                stream.flush(&mut vat, pin).await;
                assert!(client.close_reason().is_none());
            } else {
                client.closed().await;
                vat.disconnect_peer(pin);
            }
            assert_eq!(vat.peer_table_stats(pin), TableStats::default());
            stream.sent
        };
        let (outbound, inbound) = tokio::join!(consume, serve(&server, session, release));
        sent += outbound;
        received += inbound;
        assert_eq!(dir.discover(peer, 2).unwrap().services.len(), 2);
    }
    println!(
        "direct CapTP incl. frame lengths: {} -> {} {sent} bytes, reverse {received} bytes",
        caller.id(),
        owner.id()
    );
    tokio::join!(caller.close(), owner.close(), other.close());
}
