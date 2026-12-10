//! Wire types, identifiers, and framing for Loop's WIT-first CapTP protocol.

use std::fmt;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;

/// 32-byte Ed25519 public node identity from `polymorph:iroh/endpoint`.
///
/// The corresponding private signing key stays non-extractable in
/// `polymorph:webcrypto` / host key storage and is never represented here.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct EndpointId(pub [u8; 32]);

impl EndpointId {
    /// Construct a deterministic test/fixture endpoint identity from a label.
    pub fn from_label(label: &str) -> Self {
        let digest = Sha256::digest(label.as_bytes());
        let mut bytes = [0u8; 32];
        bytes.copy_from_slice(&digest);
        Self(bytes)
    }

    pub fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }
}

impl fmt::Debug for EndpointId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "EndpointId(")?;
        for byte in &self.0[..4] {
            write!(f, "{byte:02x}")?;
        }
        write!(f, "...)")
    }
}

impl fmt::Display for EndpointId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        for byte in &self.0[..8] {
            write!(f, "{byte:02x}")?;
        }
        Ok(())
    }
}

/// 256-bit one-time secret nonce bound to a 3rd-party handoff capability.
#[derive(Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct HandoffNonce(pub [u8; 32]);

impl HandoffNonce {
    /// Constant-time equality comparison to avoid timing side channels during
    /// nonce validation.
    pub fn ct_eq(&self, other: &Self) -> bool {
        let mut diff = 0u8;
        for (a, b) in self.0.iter().zip(other.0.iter()) {
            diff |= a ^ b;
        }
        diff == 0
    }
}

impl fmt::Debug for HandoffNonce {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "HandoffNonce([redacted])")
    }
}

/// Exact nominal WIT capability contract identity (`namespace:package/interface`
/// + non-blank version). Matches `loop-core`'s `CapabilityKey` rules.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct CapabilityKey {
    id: String,
    version: String,
}

impl CapabilityKey {
    pub fn new(id: impl Into<String>, version: impl Into<String>) -> Result<Self, RpcError> {
        let id = id.into();
        let version = version.into();
        if !is_valid_capability_id(&id) {
            return Err(RpcError::InvalidCapabilityKey(format!(
                "invalid nominal capability id: {id}"
            )));
        }
        if version.trim().is_empty() {
            return Err(RpcError::InvalidCapabilityKey(
                "capability version must be non-empty".to_string(),
            ));
        }
        Ok(Self { id, version })
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    pub fn version(&self) -> &str {
        &self.version
    }
}

fn is_valid_segment(segment: &str) -> bool {
    let mut bytes = segment.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    first.is_ascii_lowercase()
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn is_valid_capability_id(id: &str) -> bool {
    let Some((namespace, rest)) = id.split_once(':') else {
        return false;
    };
    if !is_valid_segment(namespace) {
        return false;
    }
    let mut parts = rest.split('/');
    let Some(package) = parts.next() else {
        return false;
    };
    if !is_valid_segment(package) {
        return false;
    }
    let mut interface_count = 0usize;
    for part in parts {
        if !is_valid_segment(part) {
            return false;
        }
        interface_count += 1;
    }
    interface_count >= 1
}

/// Zero-trust 3rd-party handoff token ("wormhole sturdy-ref").
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct HandoffTicket {
    pub target_endpoint: EndpointId,
    pub nonce: HandoffNonce,
    pub capability: CapabilityKey,
}

/// Outbound call identifier in the caller's `Questions` table.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct QuestionId(pub u32);

/// Inbound call identifier in the callee's `Answers` table (matches caller's `QuestionId`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct AnswerId(pub u32);

/// Remote capability handle in the local peer's `Imports` table (matches remote's `ExportId`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct ImportId(pub u32);

/// Local capability handle in the local peer's `Exports` table.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct ExportId(pub u32);

/// Identifier for an active E-order `Disembargo` barrier.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct EmbargoId(pub u32);

/// Vat-local handle for a registered capability object.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct LocalCapId(pub u64);

/// Projection step into a promised answer for promise pipelining.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum PipelineStep {
    Field(String),
    Index(u32),
}

/// Target of an inbound `Call`, `Disembargo`, or `Provide`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum MessageTarget {
    /// Target an exported capability on the receiving vat.
    ImportedCap(ImportId),
    /// Target the eventual result of an earlier `Question` (promise pipelining).
    PromisedAnswer {
        question_id: AnswerId,
        transform: Vec<PipelineStep>,
    },
}

/// Wire descriptor for a capability passed inside a `Call` argument or `Return` result.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum CapDescriptor {
    /// Sender hosts this capability and exported it under `export_id`.
    SenderHosted {
        export_id: ExportId,
        key: CapabilityKey,
    },
    /// Receiver already hosts this capability (sender held it as `import_id` = receiver's `ExportId`).
    ReceiverHosted { import_id: ImportId },
    /// Third-party hosted capability redeemable directly via wormhole handoff.
    ThirdPartyHosted(HandoffTicket),
}

/// Context for E-order `Disembargo` messages.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum DisembargoContext {
    /// Sent by the vat embargoing a short-circuited local capability.
    SenderLoopback(EmbargoId),
    /// Echoed back by the peer once all prior pipelined calls have been forwarded.
    ReceiverLoopback(EmbargoId),
}

/// Structured fail-closed error taxonomy for CapTP operations.
#[derive(Clone, Debug, PartialEq, Eq, Error, Serialize, Deserialize)]
pub enum RpcError {
    #[error("capability operation denied")]
    Denied,
    #[error("capability has been revoked")]
    Revoked,
    #[error("broken promise: {0}")]
    BrokenPromise(String),
    #[error("peer disconnected")]
    Disconnected,
    #[error("invalid or expired 3rd-party handoff nonce")]
    InvalidHandoff,
    #[error("protocol violation: {0}")]
    ProtocolViolation(String),
    #[error("capability unavailable")]
    Unavailable,
    #[error("unknown method: {0}")]
    UnknownMethod(String),
    #[error("invalid capability key: {0}")]
    InvalidCapabilityKey(String),
}

/// Value carried inside a `Return` result.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum WireValue {
    Empty,
    Bytes(Vec<u8>),
    Capability(CapDescriptor),
}

/// Completion body of a `Return` frame.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum ReturnBody {
    Results(WireValue),
    Exception(RpcError),
    Canceled,
}

/// CapTP wire frame transmitted over a single ordered bidirectional peer stream.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Frame {
    Bootstrap {
        question_id: QuestionId,
    },
    Call {
        question_id: QuestionId,
        target: MessageTarget,
        method: String,
        payload: Vec<u8>,
        cap_arg: Option<CapDescriptor>,
    },
    Return {
        answer_id: AnswerId,
        body: ReturnBody,
    },
    Finish {
        question_id: QuestionId,
        release_result_caps: bool,
    },
    Release {
        export_id: ExportId,
        reference_count: u32,
    },
    Disembargo {
        target: MessageTarget,
        context: DisembargoContext,
    },
    Provide {
        question_id: QuestionId,
        target: MessageTarget,
        recipient: EndpointId,
    },
    Accept {
        question_id: QuestionId,
        nonce: HandoffNonce,
    },
    Abort(RpcError),
}

/// Encode a wire frame to bytes for transport transmission.
pub fn encode_frame(frame: &Frame) -> Result<Vec<u8>, RpcError> {
    serde_json::to_vec(frame)
        .map_err(|err| RpcError::ProtocolViolation(format!("encode failed: {err}")))
}

/// Decode a wire frame from transport bytes.
pub fn decode_frame(bytes: &[u8]) -> Result<Frame, RpcError> {
    serde_json::from_slice(bytes)
        .map_err(|err| RpcError::ProtocolViolation(format!("decode failed: {err}")))
}
