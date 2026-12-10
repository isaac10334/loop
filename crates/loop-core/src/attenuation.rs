//! Local capability attenuation, named provider substitution, and draft/promote checkpoints (`LK-23`).
//!
//! 100% I/O-free and `wasm32`-clean. Distinguishes owned state rollback from committed external I/O.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use thiserror::Error;

/// Errors raised when attenuation, substitution, or checkpoint promotion invariants fail closed.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum AttenuationError {
    #[error("E_GRANT_WIDENING: child scope requested right '{0}' not held by parent")]
    WideningDenied(String),
    #[error("E_GRANT_REVOKED: grant has been revoked")]
    Revoked,
    #[error("E_UNAUTHORIZED_PROMOTION: grant lacks required 'promote' right")]
    UnauthorizedPromotion,
    #[error(
        "E_STALE_GENERATION: draft base generation {base} does not match current generation {current}"
    )]
    StaleGeneration { base: u64, current: u64 },
    #[error("E_SCHEMA_MISMATCH: draft schema v{draft} does not match store schema v{store}")]
    SchemaMismatch { draft: u32, store: u32 },
    #[error("E_PROMOTION_ABORTED: {0}")]
    PromotionAborted(String),
}

/// Immutable, monotonically attenuatable capability grant.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AttenuatedGrant {
    pub scope_id: String,
    pub rights: BTreeSet<String>,
    pub revoked: bool,
}

impl AttenuatedGrant {
    pub fn root(
        scope_id: impl Into<String>,
        rights: impl IntoIterator<Item = impl Into<String>>,
    ) -> Self {
        Self {
            scope_id: scope_id.into(),
            rights: rights.into_iter().map(Into::into).collect(),
            revoked: false,
        }
    }

    /// Derive a child/fork grant. Fails closed if the child requests any right not held by `self`.
    pub fn attenuate(
        &self,
        child_scope_id: impl Into<String>,
        requested: impl IntoIterator<Item = impl Into<String>>,
    ) -> Result<Self, AttenuationError> {
        if self.revoked {
            return Err(AttenuationError::Revoked);
        }
        let mut child_rights = BTreeSet::new();
        for right in requested {
            let r = right.into();
            if !self.rights.contains(&r) {
                return Err(AttenuationError::WideningDenied(r));
            }
            child_rights.insert(r);
        }
        Ok(Self {
            scope_id: child_scope_id.into(),
            rights: child_rights,
            revoked: false,
        })
    }

    pub fn revoke(&mut self) {
        self.revoked = true;
    }

    pub fn has_right(&self, right: &str) -> bool {
        !self.revoked && self.rights.contains(right)
    }
}

/// Named provider substitution table separating live bindings from draft preview bindings.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProviderSubstitutionTable {
    live: BTreeMap<String, String>,
    draft_overrides: BTreeMap<String, String>,
}

impl ProviderSubstitutionTable {
    pub fn register_live(
        &mut self,
        capability_id: impl Into<String>,
        provider_id: impl Into<String>,
    ) {
        self.live.insert(capability_id.into(), provider_id.into());
    }

    pub fn substitute_for_draft(
        &mut self,
        capability_id: impl Into<String>,
        substitute_provider_id: impl Into<String>,
    ) {
        self.draft_overrides
            .insert(capability_id.into(), substitute_provider_id.into());
    }

    pub fn resolve_live(&self, capability_id: &str) -> Option<&str> {
        self.live.get(capability_id).map(String::as_str)
    }

    pub fn resolve_draft(&self, capability_id: &str) -> Option<&str> {
        self.draft_overrides
            .get(capability_id)
            .or_else(|| self.live.get(capability_id))
            .map(String::as_str)
    }

    pub fn clear_draft_substitutions(&mut self) {
        self.draft_overrides.clear();
    }
}

/// Isolated draft checkpoint bound to a specific base generation and schema version.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DraftCheckpoint<S> {
    pub base_generation: u64,
    pub schema_version: u32,
    pub candidate_state: S,
    pub committed_external_io: Vec<String>,
}

/// Versioned owned state store supporting isolated draft creation, fail-closed promotion,
/// and exact rollback to prior owned state (distinct from committed external I/O).
#[derive(Debug, Clone)]
pub struct CheckpointStore<S: Clone> {
    schema_version: u32,
    generation: u64,
    state: S,
    history: Vec<(u64, S)>,
}

impl<S: Clone> CheckpointStore<S> {
    pub fn new(schema_version: u32, initial_state: S) -> Self {
        Self {
            schema_version,
            generation: 1,
            state: initial_state,
            history: Vec::new(),
        }
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn schema_version(&self) -> u32 {
        self.schema_version
    }

    pub fn state(&self) -> &S {
        &self.state
    }

    pub fn begin_draft(&self) -> DraftCheckpoint<S> {
        DraftCheckpoint {
            base_generation: self.generation,
            schema_version: self.schema_version,
            candidate_state: self.state.clone(),
            committed_external_io: Vec::new(),
        }
    }

    /// Promote an isolated draft into live owned state.
    ///
    /// Fails closed WITHOUT mutating live state if:
    /// - `grant` is revoked or lacks `"promote"`,
    /// - `draft.base_generation != self.generation`,
    /// - `draft.schema_version != self.schema_version`, or
    /// - `validate_commit` returns `Err(...)` (resuming prior owned state intact).
    pub fn promote<F>(
        &mut self,
        draft: DraftCheckpoint<S>,
        grant: &AttenuatedGrant,
        validate_commit: F,
    ) -> Result<u64, AttenuationError>
    where
        F: FnOnce(&S) -> Result<(), String>,
    {
        if grant.revoked {
            return Err(AttenuationError::Revoked);
        }
        if !grant.has_right("promote") {
            return Err(AttenuationError::UnauthorizedPromotion);
        }
        if draft.schema_version != self.schema_version {
            return Err(AttenuationError::SchemaMismatch {
                draft: draft.schema_version,
                store: self.schema_version,
            });
        }
        if draft.base_generation != self.generation {
            return Err(AttenuationError::StaleGeneration {
                base: draft.base_generation,
                current: self.generation,
            });
        }
        if let Err(reason) = validate_commit(&draft.candidate_state) {
            // Prior owned state remains completely untouched.
            return Err(AttenuationError::PromotionAborted(reason));
        }
        self.history.push((self.generation, self.state.clone()));
        self.state = draft.candidate_state;
        self.generation += 1;
        Ok(self.generation)
    }

    /// Roll back owned state to the previous committed generation without rebuilding.
    pub fn rollback(&mut self) -> Option<u64> {
        let (prev_gen, prev_state) = self.history.pop()?;
        self.state = prev_state;
        self.generation = prev_gen;
        Some(prev_gen)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn child_scope_cannot_widen_grants() {
        let parent = AttenuatedGrant::root("parent", ["read", "preview"]);
        let child = parent.attenuate("child", ["read"]).unwrap();
        assert!(child.has_right("read"));
        assert!(!child.has_right("preview"));
        assert_eq!(
            parent.attenuate("evil-child", ["read", "promote"]),
            Err(AttenuationError::WideningDenied("promote".into()))
        );
    }

    #[test]
    fn provider_substitution_isolates_draft_from_live() {
        let mut table = ProviderSubstitutionTable::default();
        table.register_live("loop:storage/kv@0.1.0", "prod-sqlite");
        table.substitute_for_draft("loop:storage/kv@0.1.0", "ephemeral-memory-sub");
        assert_eq!(
            table.resolve_live("loop:storage/kv@0.1.0"),
            Some("prod-sqlite")
        );
        assert_eq!(
            table.resolve_draft("loop:storage/kv@0.1.0"),
            Some("ephemeral-memory-sub")
        );
    }

    #[test]
    fn stale_generation_unauthorized_and_failed_promotion_preserve_owned_state() {
        let root_grant = AttenuatedGrant::root("root", ["read", "preview", "promote"]);
        let readonly_grant = root_grant
            .attenuate("readonly", ["read", "preview"])
            .unwrap();

        let mut store = CheckpointStore::new(1, "v1-owned".to_string());
        let mut draft1 = store.begin_draft();
        let mut draft2 = store.begin_draft();
        draft1.candidate_state = "v2-owned".to_string();
        draft2.candidate_state = "v2-stale".to_string();

        // Unauthorized promotion fails closed without mutation.
        assert_eq!(
            store.promote(draft1.clone(), &readonly_grant, |_| Ok(())),
            Err(AttenuationError::UnauthorizedPromotion)
        );
        assert_eq!(store.state(), "v1-owned");
        assert_eq!(store.generation(), 1);

        // Failed validation resumes prior owned state intact.
        assert_eq!(
            store.promote(draft1.clone(), &root_grant, |_| Err("oracle failed".into())),
            Err(AttenuationError::PromotionAborted("oracle failed".into()))
        );
        assert_eq!(store.state(), "v1-owned");
        assert_eq!(store.generation(), 1);

        // Authorized promotion succeeds.
        assert_eq!(store.promote(draft1, &root_grant, |_| Ok(())), Ok(2));
        assert_eq!(store.state(), "v2-owned");

        // Stale generation fails closed without mutation.
        assert_eq!(
            store.promote(draft2, &root_grant, |_| Ok(())),
            Err(AttenuationError::StaleGeneration {
                base: 1,
                current: 2
            })
        );
        assert_eq!(store.state(), "v2-owned");

        // Rollback restores prior owned state.
        assert_eq!(store.rollback(), Some(1));
        assert_eq!(store.state(), "v1-owned");
    }
}
