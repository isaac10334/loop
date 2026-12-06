//! Portable document profile budgets, rights, snapshots, and CAS policy.
//!
//! These primitives carry no Wasmtime, Tokio, or filesystem dependency.

use std::sync::Mutex;

/// Maximum UTF-8 byte size for a single document source payload.
pub const SOURCE_BYTE_BUDGET: usize = 1024 * 1024;

/// Aggregate pre-lift guest-to-host transfer cap, allowing revision/result
/// metadata beside a maximum-size document.
pub const HOSTCALL_BYTE_BUDGET: usize = 2 * (SOURCE_BYTE_BUDGET + 256);

/// Maximum UTF-8 byte size for a document revision token.
pub const REVISION_BYTE_BUDGET: usize = 128;

/// Canonical WIT interface identity for the document-tool documents contract.
pub const DOCUMENT_INTERFACE: &str = "loop:document-tool/documents@0.1.0";

/// Canonical WIT interface identity for the semantic UI surfaces contract.
pub const SURFACE_INTERFACE: &str = "loopkit:ui/surfaces@0.1.0";

/// Separate profiles: semantic UI is never silently added to the document world.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Profile {
    Document,
    Semantic,
}

/// Immutable document revision + source snapshot.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Snapshot {
    pub revision: String,
    pub source: String,
}

/// Portable document policy/storage failure variants.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum Failure {
    #[error("document operation denied")]
    Denied,
    #[error("document grant revoked")]
    Revoked,
    #[error("document revision conflict at revision {}", .0.revision)]
    Conflict(Snapshot),
    #[error("invalid document source: {0}")]
    InvalidSource(String),
    #[error("document operation cancelled")]
    Cancelled,
    #[error("document storage unavailable")]
    Unavailable,
}

/// Explicit read/write rights for a document grant.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DocumentRights {
    pub read: bool,
    pub write: bool,
}

impl DocumentRights {
    pub const VIEWER: Self = Self {
        read: true,
        write: false,
    };
    pub const EDITOR: Self = Self {
        read: true,
        write: true,
    };
}

/// Storage transaction port. Implementations must serialize the closure with
/// all other readers/writers and commit only its successful result.
pub trait DocumentStorage: Send + Sync {
    fn transact(
        &self,
        operation: &mut dyn FnMut(&mut Snapshot) -> Result<Snapshot, Failure>,
    ) -> Result<Snapshot, Failure>;
}

/// Reference in-memory transactional storage for portable/test hosts.
pub struct MemoryDocument(Mutex<Snapshot>);

impl MemoryDocument {
    pub fn new(source: String) -> Result<Self, Failure> {
        if source.len() > SOURCE_BYTE_BUDGET {
            return Err(Failure::InvalidSource("source budget".into()));
        }
        Ok(Self(Mutex::new(Snapshot {
            revision: "0".into(),
            source,
        })))
    }

    pub fn snapshot(&self) -> Snapshot {
        self.0.lock().unwrap().clone()
    }
}

impl DocumentStorage for MemoryDocument {
    fn transact(
        &self,
        op: &mut dyn FnMut(&mut Snapshot) -> Result<Snapshot, Failure>,
    ) -> Result<Snapshot, Failure> {
        let mut value = self.0.lock().unwrap();
        let mut staged = value.clone();
        let result = op(&mut staged)?;
        *value = staged;
        Ok(result)
    }
}

/// Validate write input budgets before entering storage.
pub fn validate_write_budget(expected_revision: &str, source: &str) -> Result<(), Failure> {
    if source.len() > SOURCE_BYTE_BUDGET || expected_revision.len() > REVISION_BYTE_BUDGET {
        return Err(Failure::InvalidSource("source/revision budget".into()));
    }
    Ok(())
}

/// Apply one read or compare-and-swap (CAS) write against a staged snapshot.
pub fn apply_document_cas(
    current: &mut Snapshot,
    write: Option<(&str, &str)>,
) -> Result<Snapshot, Failure> {
    if current.source.len() > SOURCE_BYTE_BUDGET || current.revision.len() > REVISION_BYTE_BUDGET {
        return Err(Failure::Unavailable);
    }
    if let Some((expected, source)) = write {
        validate_write_budget(expected, source)?;
        if current.revision != expected {
            return Err(Failure::Conflict(current.clone()));
        }
        let next = current
            .revision
            .parse::<u64>()
            .ok()
            .and_then(|n| n.checked_add(1))
            .ok_or(Failure::Unavailable)?;
        current.revision = next.to_string();
        current.source = source.to_owned();
    }
    Ok(current.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cas_advances_revision_and_reports_conflict_without_mutation() {
        let doc = MemoryDocument::new("hello".into()).unwrap();
        let updated = doc
            .transact(&mut |snap| apply_document_cas(snap, Some(("0", "world"))))
            .unwrap();
        assert_eq!(updated.revision, "1");
        assert_eq!(updated.source, "world");

        let err = doc
            .transact(&mut |snap| apply_document_cas(snap, Some(("0", "stale"))))
            .unwrap_err();
        assert_eq!(err, Failure::Conflict(updated.clone()));
        assert_eq!(doc.snapshot(), updated);
    }
}
