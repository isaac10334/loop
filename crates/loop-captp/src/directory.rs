//! Owner-side, single-threaded directory for one disposable pair.
//! The host pins both endpoints out of band and supplies authenticated identities
//! and nondecreasing time. Never take either from a discovery response.
//! Use fresh endpoint keys for a new directory. All grants die with their owner.
use crate::{
    CallResult, CapRef, CapabilityHandler, CapabilityKey, DispatchContext, EndpointId, Frame,
    MessageTarget, QuestionId, RpcError, TableStats, Vat,
};
use serde::{Deserialize, Serialize};
use std::{
    rc::{Rc, Weak},
    sync::Arc,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Advertisement {
    pub key: CapabilityKey,
    pub generation: u32,
    pub expires_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Listing {
    pub owner: EndpointId,
    pub peer: EndpointId,
    pub services: Vec<Advertisement>,
}

// Give the provider no dispatch context to mint further exports.
type Read = dyn Fn() -> Result<Vec<u8>, RpcError> + Send + Sync;
struct Reader(CapabilityKey, std::sync::Weak<Read>);

impl CapabilityHandler for Reader {
    fn key(&self) -> CapabilityKey {
        self.0.clone()
    }

    fn call(
        &self,
        _: &mut DispatchContext<'_>,
        method: &str,
        payload: &[u8],
        arg: Option<CapRef>,
    ) -> Result<CallResult, RpcError> {
        if method != "read" || !payload.is_empty() || arg.is_some() {
            return Err(RpcError::Denied);
        }
        let read = self.1.upgrade().ok_or(RpcError::Revoked)?;
        read().map(CallResult::Bytes)
    }
}

struct Offer {
    ad: Advertisement,
    read: Arc<Read>,
    live: Rc<()>,
}

pub struct Directory {
    owner: EndpointId,
    peer: Option<EndpointId>,
    generation: u32,
    offers: Vec<Offer>,
}

impl Directory {
    pub fn new(owner: EndpointId) -> Self {
        Self {
            owner,
            peer: None,
            generation: 0,
            offers: vec![],
        }
    }

    /// Owner accepts a specific peer that independently pinned this owner.
    /// The trusted host must obtain consent on both sides before pairing.
    pub fn pair(&mut self, peer: EndpointId, confirmed_owner: EndpointId) -> Result<(), RpcError> {
        if self.peer.is_some() || peer == self.owner || confirmed_owner != self.owner {
            return Err(RpcError::Denied);
        }
        self.peer = Some(peer);
        Ok(())
    }

    pub fn unpair(&mut self) {
        self.peer = None;
        self.offers.clear();
    }

    /// Offer a read with no arguments to this peer. The host supplies a
    /// bounded read-only callback. Its result is visible to the caller.
    /// Replacing an offer invalidates every previous grant for that key.
    pub fn publish(
        &mut self,
        key: CapabilityKey,
        expires_at: u64,
        read: impl Fn() -> Result<Vec<u8>, RpcError> + Send + Sync + 'static,
    ) -> Result<(), RpcError> {
        self.peer.ok_or(RpcError::Denied)?;
        self.generation = self
            .generation
            .checked_add(1)
            .ok_or(RpcError::Unavailable)?;
        self.withdraw(&key);
        self.offers.push(Offer {
            ad: Advertisement {
                key,
                generation: self.generation,
                expires_at,
            },
            read: Arc::new(read),
            live: Rc::new(()),
        });
        Ok(())
    }

    pub fn withdraw(&mut self, key: &CapabilityKey) {
        self.offers.retain(|offer| offer.ad.key != *key);
    }

    /// Metadata only. For account lookup, independently authorize the account
    /// and map it to the paired peer before exposing this snapshot.
    pub fn discover(&self, peer: EndpointId, now: u64) -> Result<Listing, RpcError> {
        if self.peer != Some(peer) {
            return Err(RpcError::Denied);
        }
        Ok(Listing {
            owner: self.owner,
            peer,
            services: self
                .offers
                .iter()
                .filter(|o| now < o.ad.expires_at)
                .map(|o| o.ad.clone())
                .collect(),
        })
    }

    /// Explicit host grant on a fresh authenticated stream. The listing is
    /// untrusted. The host chooses whether to grant the selected service.
    pub fn open(
        &self,
        listing: &Listing,
        ad: &Advertisement,
        authenticated_peer: EndpointId,
        now: u64,
    ) -> Result<Session, RpcError> {
        if self.peer != Some(authenticated_peer)
            || listing.peer != authenticated_peer
            || listing.owner != self.owner
            || !listing.services.contains(ad)
        {
            return Err(RpcError::Denied);
        }
        let offer = self
            .offers
            .iter()
            .find(|o| o.ad == *ad && now < o.ad.expires_at)
            .ok_or(RpcError::Revoked)?;
        let mut vat = Vat::new(self.owner);
        let id = vat.register_local(Arc::new(Reader(
            ad.key.clone(),
            Arc::downgrade(&offer.read),
        )));
        vat.set_bootstrap(id);
        Ok(Session {
            vat,
            peer: authenticated_peer,
            live: Rc::downgrade(&offer.live),
            expires_at: ad.expires_at,
            pending: None,
        })
    }
}

/// One ordered stream, one export, one outstanding question. A revoked or
/// malformed stream drains on receive. Disconnect on transport loss.
pub struct Session {
    vat: Vat,
    peer: EndpointId,
    live: Weak<()>,
    expires_at: u64,
    pending: Option<QuestionId>,
}

impl Session {
    pub fn stats(&self) -> TableStats {
        self.vat.peer_table_stats(self.peer)
    }

    pub fn disconnect(&mut self) {
        self.live = Weak::new();
        self.vat.disconnect_peer(self.peer);
    }

    pub fn receive(&mut self, frame: Frame, now: u64) -> Result<Option<Frame>, RpcError> {
        if self.live.upgrade().is_none() || now >= self.expires_at {
            self.disconnect();
            return Err(RpcError::Revoked);
        }
        let stats = self.stats();
        match &frame {
            Frame::Bootstrap { question_id } if stats == TableStats::default() => {
                self.pending = Some(*question_id)
            }
            Frame::Call {
                question_id,
                target: MessageTarget::ImportedCap(_),
                method,
                payload,
                cap_arg: None,
            } if stats.answers == 0
                && stats.exports == 1
                && method == "read"
                && payload.is_empty() =>
            {
                self.pending = Some(*question_id)
            }
            Frame::Finish {
                question_id,
                release_result_caps: false,
            } if self.pending == Some(*question_id) => self.pending = None,
            Frame::Release {
                reference_count: 1, ..
            } if stats.answers == 0 && stats.exports == 1 => {}
            _ => {
                self.disconnect();
                return Err(RpcError::Denied);
            }
        }
        let release = matches!(frame, Frame::Release { .. });
        self.vat.receive_frame(self.peer, frame);
        let reply = self.vat.drain_outbound(self.peer).pop();
        if release || matches!(reply, Some(Frame::Abort(_))) {
            self.disconnect();
        }
        Ok(reply)
    }
}
