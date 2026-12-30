//! Trusted stdin driver for scripts/test-paired-browser.mjs. The outer command
//! comes from the fixture. Only Request crosses the authenticated relay.
mod support;
use loop_captp::{
    EndpointId, Frame, RpcError, TableStats,
    directory::{Directory, Listing, Session},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    io::{self, BufRead},
    time::{SystemTime, UNIX_EPOCH},
};

#[derive(Deserialize)]
enum Request {
    Open { listing: Listing, index: usize },
    Send { stream: u32, frame: Frame },
}

struct Owner {
    dir: Directory,
    peer: EndpointId,
    stream: u32,
    session: Option<Session>,
}

impl Owner {
    fn dispatch(&mut self, request: Request, now: u64) -> Result<Value, RpcError> {
        match request {
            Request::Open { listing, index } => {
                if self.session.is_some() {
                    return Err(RpcError::Denied);
                }
                let ad = listing.services.get(index).ok_or(RpcError::Denied)?;
                // Host opts in to either of its two public reads for this pair.
                self.stream = self.stream.checked_add(1).ok_or(RpcError::Unavailable)?;
                self.session = Some(self.dir.open(&listing, ad, self.peer, now)?);
                Ok(json!(self.stream))
            }
            Request::Send { stream, frame } => {
                if stream != self.stream {
                    return Err(RpcError::Denied);
                }
                let session = self.session.as_mut().ok_or(RpcError::Denied)?;
                let result = session.receive(frame, now);
                if session.stats() == TableStats::default() {
                    self.session = None;
                }
                result.map(|reply| json!(reply))
            }
        }
    }
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

fn main() {
    let mut lines = io::stdin().lock().lines();
    let [owner, peer, confirmed]: [EndpointId; 3] =
        serde_json::from_str(&lines.next().unwrap().unwrap()).unwrap();
    let mut dir = Directory::new(owner);
    dir.pair(peer, confirmed).unwrap();
    support::publish(&mut dir, now() + 60_000);
    let listing = dir.discover(peer, now()).unwrap();
    println!("{}", json!(listing));
    let mut host = Owner {
        dir,
        peer,
        stream: 0,
        session: None,
    };
    for line in lines {
        let command: Value = serde_json::from_str(&line.unwrap()).unwrap();
        let reply = match command.as_str() {
            Some("withdraw") => {
                host.dir.withdraw(&listing.services[1].key);
                json!(host.dir.discover(peer, now()).unwrap())
            }
            Some("disconnect") => {
                let mut session = host.session.take().unwrap();
                assert_eq!(session.stats().exports, 1);
                session.disconnect();
                assert_eq!(session.stats(), TableStats::default());
                json!(host.dir.discover(peer, now()).unwrap())
            }
            Some("stop") => {
                assert!(host.session.is_none());
                break;
            }
            _ => json!(
                serde_json::from_value::<Request>(command["request"].clone())
                    .map_err(|_| RpcError::Denied)
                    .and_then(|r| host.dispatch(r, now()))
            ),
        };
        println!("{reply}");
    }
}
