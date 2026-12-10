//! Mapping WIT `own<T>` and `borrow<T>` resource handles onto CapTP capabilities.
//!
//! Guest Components never see `EndpointId`, `ImportId`, or wire frames. The
//! middle-layer Vat Component wraps CapTP references in `WitCapabilityHandle`
//! values that enforce WIT ownership semantics:
//! - `own<T>` holds an owned CapTP reference (droppable -> emits `Release`,
//!   eligible for transfer and 3rd-party `Provide` handoff).
//! - `borrow<T>` is scoped to a single call frame and is **non-transferable**:
//!   attempting to mint a 3rd-party handoff or re-export a borrowed handle
//!   fails closed with `RpcError::Denied`.

use crate::vat::CapRef;
use crate::wire::{CapabilityKey, RpcError};

/// Ownership mode matching WIT `own<T>` vs `borrow<T>`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WitResourceKind {
    /// `own<T>`: caller owns the handle lifetime and may transfer or hand off.
    Owned,
    /// `borrow<T>`: scoped strictly to one active call frame; cannot be
    /// transferred or minted into a 3rd-party handoff ticket.
    Borrowed { call_scope_id: u64 },
}

/// Transport-agnostic WIT resource handle backed by a CapTP capability reference.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WitCapabilityHandle {
    cap_ref: CapRef,
    key: CapabilityKey,
    kind: WitResourceKind,
}

impl WitCapabilityHandle {
    pub fn owned(cap_ref: CapRef, key: CapabilityKey) -> Self {
        Self {
            cap_ref,
            key,
            kind: WitResourceKind::Owned,
        }
    }

    pub fn borrowed(cap_ref: CapRef, key: CapabilityKey, call_scope_id: u64) -> Self {
        Self {
            cap_ref,
            key,
            kind: WitResourceKind::Borrowed { call_scope_id },
        }
    }

    pub fn cap_ref(&self) -> CapRef {
        self.cap_ref
    }

    pub fn key(&self) -> &CapabilityKey {
        &self.key
    }

    pub fn kind(&self) -> WitResourceKind {
        self.kind
    }

    /// Enforce nominal WIT interface matching before dispatching a method.
    pub fn ensure_contract(&self, expected: &CapabilityKey) -> Result<(), RpcError> {
        if &self.key != expected {
            return Err(RpcError::Denied);
        }
        Ok(())
    }

    /// Enforce that `borrow<T>` handles cannot be transferred or minted into
    /// 3rd-party handoff tickets.
    pub fn ensure_transferable(&self) -> Result<(), RpcError> {
        match self.kind {
            WitResourceKind::Owned => Ok(()),
            WitResourceKind::Borrowed { .. } => Err(RpcError::Denied),
        }
    }
}
