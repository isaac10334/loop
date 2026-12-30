//! Portable, `wasm32`-clean WIT-first CapTP / Level-3 Capability-RPC prototype.
//!
//! This crate implements the core 4-table capability router (`Questions`,
//! `Answers`, `Imports`, `Exports`), promise pipelining, E-order `Disembargo`
//! barriers, zero-trust 3rd-party handoffs (`Provide` / `Accept`), and WIT
//! `own<T>` / `borrow<T>` resource handle mapping specified in
//! `specs/runtime/captp-iroh.md`.
//!
//! Transport concerns (`polymorph:iroh/endpoint` QUIC/WebRTC streams or
//! deterministic in-memory loopback) are isolated behind [`transport::Transport`]
//! so the protocol state machine compiles cleanly for `wasm32`.

pub mod directory;
#[cfg(feature = "iroh-transport")]
pub mod iroh_transport;
pub mod tables;
pub mod transport;
pub mod vat;
pub mod wire;
pub mod wit_bridge;

pub use tables::{PeerTables, TableStats};
pub use transport::{LinkStats, LoopbackFabric, PeerTransport, Transport};
pub use vat::{CallResult, CapRef, CapabilityHandler, DispatchContext, Vat};
pub use wire::{
    AnswerId, CapDescriptor, CapabilityKey, DisembargoContext, EmbargoId, EndpointId, ExportId,
    Frame, HandoffNonce, HandoffTicket, ImportId, LocalCapId, MessageTarget, PipelineStep,
    QuestionId, ReturnBody, RpcError, WireValue, decode_frame, encode_frame,
};
pub use wit_bridge::{WitCapabilityHandle, WitResourceKind};
