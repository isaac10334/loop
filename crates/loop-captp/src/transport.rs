//! Transport abstraction isolating `polymorph:iroh/endpoint` (native QUIC /
//! browser WebRTC+relay) from the `wasm32`-clean CapTP state machine, plus a
//! deterministic in-memory [`LoopbackFabric`] for protocol verification.

use std::collections::BTreeMap;

use crate::vat::Vat;
use crate::wire::{EndpointId, RpcError, decode_frame, encode_frame};

/// Bidirectional framed stream to one authenticated remote peer.
///
/// Maps 1:1 to `loop:captp/transport.peer-stream` in `contracts/captp/wit/captp.wit`.
pub trait PeerTransport {
    fn remote_endpoint(&self) -> EndpointId;
    fn send_frame_bytes(&mut self, frame: &[u8]) -> Result<(), RpcError>;
    fn recv_frame_bytes(&mut self) -> Result<Option<Vec<u8>>, RpcError>;
    fn close(&mut self);
}

/// Node-level endpoint adapter implemented by `polymorph:iroh/endpoint` on
/// native/browser hosts or by in-memory loopback in tests.
pub trait Transport {
    type Stream: PeerTransport;

    fn local_endpoint(&self) -> EndpointId;
    fn connect(&mut self, peer: EndpointId) -> Result<Self::Stream, RpcError>;
    fn accept(&mut self) -> Result<Option<Self::Stream>, RpcError>;
}

/// Wire traffic statistics recorded per directed `(sender, receiver)` link.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct LinkStats {
    pub frames: usize,
    pub bytes: usize,
}

/// Deterministic in-memory multi-vat network fabric that serializes every frame
/// through [`encode_frame`] / [`decode_frame`] and tracks exact half-trips,
/// round-trips, and per-link frame/byte counts.
#[derive(Default)]
pub struct LoopbackFabric {
    vats: BTreeMap<EndpointId, Vat>,
    link_stats: BTreeMap<(EndpointId, EndpointId), LinkStats>,
    /// Number of half-trip network waves delivered (`1 RTT = 2 half-trips`:
    /// outbound request batch + inbound response batch).
    half_trips: usize,
}

impl LoopbackFabric {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn add_vat(&mut self, vat: Vat) {
        self.vats.insert(vat.endpoint_id(), vat);
    }

    pub fn vat(&self, id: EndpointId) -> &Vat {
        self.vats
            .get(&id)
            .expect("endpoint must be registered in LoopbackFabric")
    }

    pub fn vat_mut(&mut self, id: EndpointId) -> &mut Vat {
        self.vats
            .get_mut(&id)
            .expect("endpoint must be registered in LoopbackFabric")
    }

    /// Reset link traffic and round-trip counters (useful for isolating a
    /// specific phase such as post-handoff direct Bob<->Carol traffic).
    pub fn reset_metrics(&mut self) {
        self.link_stats.clear();
        self.half_trips = 0;
    }

    /// Total frames and bytes observed on the directed link `from -> to`.
    pub fn link_stats(&self, from: EndpointId, to: EndpointId) -> LinkStats {
        self.link_stats
            .get(&(from, to))
            .copied()
            .unwrap_or_default()
    }

    /// Total bidirectional frames involving `node` (either as sender or receiver).
    pub fn total_frames_touching(&self, node: EndpointId) -> usize {
        self.link_stats
            .iter()
            .filter(|((from, to), _)| *from == node || *to == node)
            .map(|(_, stats)| stats.frames)
            .sum()
    }

    /// Total half-trip waves delivered since creation or last `reset_metrics()`.
    pub fn half_trips(&self) -> usize {
        self.half_trips
    }

    /// Measured round-trips (`half_trips / 2`, rounding up when an odd wave ran).
    pub fn measured_rtts(&self) -> usize {
        self.half_trips.div_ceil(2)
    }

    /// Deliver one synchronized wave of currently queued outbound frames across
    /// all vats (1 half-trip). Returns the number of frames delivered in this wave.
    pub fn pump_wave(&mut self) -> Result<usize, RpcError> {
        let mut batch: Vec<(EndpointId, EndpointId, Vec<u8>)> = Vec::new();
        let vat_ids: Vec<EndpointId> = self.vats.keys().copied().collect();

        for sender in vat_ids {
            let recipients = self.vat(sender).peers_with_outbound();
            for receiver in recipients {
                let frames = self.vat_mut(sender).drain_outbound(receiver);
                for frame in frames {
                    let bytes = encode_frame(&frame)?;
                    let stats = self.link_stats.entry((sender, receiver)).or_default();
                    stats.frames += 1;
                    stats.bytes += bytes.len();
                    batch.push((sender, receiver, bytes));
                }
            }
        }

        if batch.is_empty() {
            return Ok(0);
        }

        self.half_trips += 1;
        let delivered = batch.len();
        for (sender, receiver, bytes) in batch {
            let frame = decode_frame(&bytes)?;
            if let Some(target_vat) = self.vats.get_mut(&receiver) {
                target_vat.receive_frame(sender, frame);
            }
        }
        Ok(delivered)
    }

    /// Pump network waves until quiescent (all outbound queues are empty),
    /// returning the number of waves executed.
    pub fn pump_until_idle(&mut self) -> Result<usize, RpcError> {
        let mut waves = 0usize;
        while self.pump_wave()? > 0 {
            waves += 1;
            if waves > 64 {
                return Err(RpcError::ProtocolViolation(
                    "loopback pump exceeded 64 waves (possible cycle)".to_string(),
                ));
            }
        }
        Ok(waves)
    }

    /// Simulate an abrupt transport drop between `a` and `b`.
    pub fn drop_connection(&mut self, a: EndpointId, b: EndpointId) {
        if let Some(vat_a) = self.vats.get_mut(&a) {
            vat_a.disconnect_peer(b);
        }
        if let Some(vat_b) = self.vats.get_mut(&b) {
            vat_b.disconnect_peer(a);
        }
    }
}
