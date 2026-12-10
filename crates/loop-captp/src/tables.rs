//! Four-table import/export state machine per authenticated peer connection.
//!
//! Each peer connection maintains four integer-indexed tables:
//! - `questions`: outbound calls awaiting `Return` and serving as pipeline targets
//! - `answers`: inbound calls being processed or awaiting `Finish`
//! - `imports`: remote capabilities held by this vat (with refcounts)
//! - `exports`: local capabilities handed out to this peer (with refcounts)

use std::collections::BTreeMap;

use crate::wire::{
    AnswerId, CapabilityKey, EmbargoId, EndpointId, ExportId, HandoffTicket, ImportId, LocalCapId,
    QuestionId, RpcError,
};

/// Snapshot of live table entry counts for GC and disconnect verification.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct TableStats {
    pub questions: usize,
    pub answers: usize,
    pub imports: usize,
    pub exports: usize,
}

/// Resolved value of an outbound `Question`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ResolvedQuestion {
    Empty,
    Bytes(Vec<u8>),
    RemoteCap {
        peer: EndpointId,
        import_id: ImportId,
        key: CapabilityKey,
    },
    LocalCap {
        local_id: LocalCapId,
        key: CapabilityKey,
    },
    ThirdParty(HandoffTicket),
}

/// Lifecycle state of an outbound `Question`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum QuestionState {
    Pending,
    Resolved(ResolvedQuestion),
    /// Capability short-circuited back to this vat while pipelined calls were
    /// in flight; local calls are queued until `Disembargo(ReceiverLoopback)`.
    Embargoed {
        embargo_id: EmbargoId,
        local_id: LocalCapId,
        key: CapabilityKey,
    },
    Failed(RpcError),
}

/// Entry in the `Questions` table.
#[derive(Clone, Debug)]
pub struct QuestionEntry {
    pub state: QuestionState,
    pub pipelined_calls_sent: u32,
    pub finished: bool,
    /// When this question was created by forwarding an inbound call from another
    /// peer/answer, records the upstream `(peer, answer_id)` to forward the `Return`.
    pub forward_return_to: Option<(EndpointId, AnswerId)>,
}

/// Resolved target held in the callee's `Answers` table for pipelined calls.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AnswerTarget {
    Empty,
    Bytes(Vec<u8>),
    LocalCap {
        local_id: LocalCapId,
        key: CapabilityKey,
    },
    RemoteCap {
        peer: EndpointId,
        import_id: ImportId,
        key: CapabilityKey,
    },
    Failed(RpcError),
}

/// Entry in the `Answers` table.
#[derive(Clone, Debug)]
pub struct AnswerEntry {
    pub target: AnswerTarget,
    /// Export IDs minted in this answer's `Return` frame, released automatically
    /// if the peer sends `Finish { release_result_caps: true }`.
    pub result_exports: Vec<ExportId>,
}

/// Entry in the `Imports` table (remote capability held locally).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ImportEntry {
    pub key: CapabilityKey,
    pub ref_count: u32,
}

/// Entry in the `Exports` table (local capability handed to remote peer).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExportEntry {
    pub local_id: LocalCapId,
    pub key: CapabilityKey,
    pub ref_count: u32,
}

/// Per-peer four-table CapTP state.
#[derive(Debug, Default)]
pub struct PeerTables {
    pub questions: BTreeMap<QuestionId, QuestionEntry>,
    pub answers: BTreeMap<AnswerId, AnswerEntry>,
    pub imports: BTreeMap<ImportId, ImportEntry>,
    pub exports: BTreeMap<ExportId, ExportEntry>,
    pub local_to_export: BTreeMap<LocalCapId, ExportId>,
}

impl PeerTables {
    pub fn stats(&self) -> TableStats {
        TableStats {
            questions: self.questions.len(),
            answers: self.answers.len(),
            imports: self.imports.len(),
            exports: self.exports.len(),
        }
    }

    /// Increment or insert an `ImportEntry` when receiving `SenderHosted`.
    pub fn record_import(&mut self, import_id: ImportId, key: CapabilityKey) {
        self.imports
            .entry(import_id)
            .and_modify(|entry| entry.ref_count = entry.ref_count.saturating_add(1))
            .or_insert(ImportEntry { key, ref_count: 1 });
    }

    /// Decrement an `ImportEntry` refcount. Returns `Some(released_count)` if
    /// the entry reached zero and was removed, signaling a `Release` frame.
    pub fn release_import(&mut self, import_id: ImportId, count: u32) -> Result<bool, RpcError> {
        if count == 0 {
            return Err(RpcError::ProtocolViolation(
                "release count must be positive".to_string(),
            ));
        }
        let Some(entry) = self.imports.get_mut(&import_id) else {
            return Err(RpcError::ProtocolViolation(format!(
                "release unknown import {import_id:?}"
            )));
        };
        if count > entry.ref_count {
            return Err(RpcError::ProtocolViolation(format!(
                "import {import_id:?} refcount underflow: {} > {}",
                count, entry.ref_count
            )));
        }
        entry.ref_count -= count;
        if entry.ref_count == 0 {
            self.imports.remove(&import_id);
            Ok(true)
        } else {
            Ok(false)
        }
    }

    /// Export a local capability, reusing an existing `ExportId` and
    /// incrementing its reference count if already exported to this peer.
    pub fn record_export(
        &mut self,
        local_id: LocalCapId,
        key: CapabilityKey,
        next_export_id: &mut u32,
    ) -> ExportId {
        if let Some(&export_id) = self.local_to_export.get(&local_id)
            && let Some(entry) = self.exports.get_mut(&export_id)
        {
            entry.ref_count = entry.ref_count.saturating_add(1);
            return export_id;
        }
        let export_id = ExportId(*next_export_id);
        *next_export_id += 1;
        self.exports.insert(
            export_id,
            ExportEntry {
                local_id,
                key,
                ref_count: 1,
            },
        );
        self.local_to_export.insert(local_id, export_id);
        export_id
    }

    /// Apply an inbound `Release(export_id, reference_count)` frame.
    pub fn release_export(&mut self, export_id: ExportId, count: u32) -> Result<bool, RpcError> {
        if count == 0 {
            return Err(RpcError::ProtocolViolation(
                "release reference_count must be >= 1".to_string(),
            ));
        }
        let Some(entry) = self.exports.get_mut(&export_id) else {
            return Err(RpcError::ProtocolViolation(format!(
                "release unknown export {export_id:?}"
            )));
        };
        if count > entry.ref_count {
            return Err(RpcError::ProtocolViolation(format!(
                "export {export_id:?} refcount underflow: {} > {}",
                count, entry.ref_count
            )));
        }
        entry.ref_count -= count;
        if entry.ref_count == 0 {
            let removed = self.exports.remove(&export_id);
            if let Some(removed) = removed {
                self.local_to_export.remove(&removed.local_id);
            }
            Ok(true)
        } else {
            Ok(false)
        }
    }
}
