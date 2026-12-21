//! Pure previews for a closed graph of named UTF-8 objects. This provider only
//! replaces payloads; it cannot edit bindings, contracts, grants or policy. A
//! host must establish those independently and verify the affected consumers.
//! Digest equality is never authority to read, write, execute or publish.
use crate::{json::decode_strict_json, toolchain::bytes_digest, workspace::is_valid_digest};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap as Map, BTreeSet as Set};

pub const MAX_INPUT: usize = 2 * 1024 * 1024;
mod comparison;
mod pick;
pub use comparison::compare_snapshots;
#[cfg(test)]
mod tests;

/// Schema and hash domain for this provider.
pub const FORMAT: &str = "loop-object-selection-v1";

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Object {
    parent: Option<String>,
    contract: String,
    /// Consumer requirement by stable object key, not a file or display label.
    requires: Map<String, String>,
    source: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Snapshot {
    authority: String,
    policy: String,
    byte_limit: u32,
    objects: Map<String, Object>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Proposal {
    id: String,
    base: String,
    object: String,
    source: String,
    // Keep plain v1 proposals byte-compatible. Only one level of conflict is supported.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    resolves: Vec<Alternative>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Alternative {
    id: String,
    base: String,
    object: String,
    source: String,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
enum Operation {
    Pick(Box<pick::Input>),
    Compare {
        original: Snapshot,
    },
    Propose {
        object: String,
        source: String,
    },
    Resolve {
        conflicts: Vec<Alternative>,
        source: String,
    },
    Preview {
        proposals: Vec<Proposal>,
    },
    /// Recompute on a new snapshot. Never transfer approval or validation evidence.
    Recheck {
        original: Snapshot,
        proposals: Vec<Proposal>,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    format: String,
    snapshot: Snapshot,
    operation: Operation,
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
enum Outcome {
    Comparison(comparison::Report),
    Proposed {
        proposal: Proposal,
    },
    Unchanged {
        generation: String,
        pick: Box<pick::Scope>,
    },
    Preview {
        #[serde(skip_serializing_if = "Option::is_none")]
        pick: Option<Box<pick::Scope>>,
        selection: String,
        generation: String,
        changes: Set<String>,
        affected: Set<String>,
        bytes: u64,
        candidate: Snapshot,
    },
}

#[derive(Debug, Serialize, thiserror::Error)]
#[serde(tag = "reason", rename_all = "snake_case")]
pub enum Refusal {
    #[error("invalid or oversized object request")]
    Invalid,
    #[error("unknown object {object}")]
    Missing { object: String },
    #[error("{consumer} requires {object} at {expected}, observed {observed}")]
    Contract {
        consumer: String,
        object: String,
        expected: String,
        observed: String,
    },
    #[error("review {object} again: {field} changed")]
    Changed { object: String, field: &'static str },
    #[error("resolve exactly two distinct replacements of the same object on the current base")]
    NotConflict,
    #[error("proposal digest mismatch")]
    Tampered,
    #[error("proposal {change} requires base {expected}, observed {observed}; review again")]
    Stale {
        change: String,
        expected: String,
        observed: String,
    },
    #[error("competing writes to {object}: {first} and {second}")]
    Collision {
        object: String,
        first: String,
        second: String,
    },
    #[error("{writer} changes {object} read by {reader}")]
    Hazard {
        writer: String,
        object: String,
        reader: String,
    },
    #[error("selection requires {bytes} bytes, limit {limit}")]
    Budget { bytes: u64, limit: u32 },
}

type Result<T> = std::result::Result<T, Refusal>;

fn digest(kind: &str, value: impl Serialize) -> Result<String> {
    let bytes = serde_json::to_vec(&(FORMAT, kind, value)).map_err(|_| Refusal::Invalid)?;
    Ok(bytes_digest(&bytes))
}

fn key(s: &str) -> bool {
    (1..=96).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
}

impl Snapshot {
    fn bytes(&self) -> Result<u64> {
        let bytes = self.objects.values().map(|o| o.source.len() as u64).sum();
        if bytes > u64::from(self.byte_limit) {
            return Err(Refusal::Budget {
                bytes,
                limit: self.byte_limit,
            });
        }
        Ok(bytes)
    }

    fn generation(&self) -> Result<String> {
        let mut revisions = Map::new();
        for (key, object) in &self.objects {
            revisions.insert(key, digest("revision", (&self.authority, key, object))?);
        }
        digest(
            "generation",
            (&self.authority, &self.policy, self.byte_limit, revisions),
        )
    }

    fn reverse_edges(&self) -> Result<Map<String, Set<String>>> {
        if !key(&self.authority)
            || !is_valid_digest(&self.policy)
            || !(1..=256).contains(&self.objects.len())
        {
            return Err(Refusal::Invalid);
        }
        let mut reverse = Map::<String, Set<String>>::new();
        for (name, o) in &self.objects {
            if !key(name)
                || !is_valid_digest(&o.contract)
                || o.parent.as_ref().is_some_and(|d| !is_valid_digest(d))
                || o.requires.len() > 64
            {
                return Err(Refusal::Invalid);
            }
            for (dep, required) in &o.requires {
                let actual = &self.lookup(dep)?.contract;
                if actual != required {
                    return Err(Refusal::Contract {
                        consumer: name.clone(),
                        object: dep.clone(),
                        expected: required.clone(),
                        observed: actual.clone(),
                    });
                }
                reverse.entry(dep.clone()).or_default().insert(name.clone());
            }
        }
        self.bytes()?;
        Ok(reverse)
    }

    // No provider code runs here. A recheck permits payload drift only outside
    // the replacement's read set. Pin the whole topology, including new edges.
    fn recheck(&self, original: &Self, proposals: &[Proposal]) -> Result<()> {
        original.reverse_edges()?;
        if self.authority != original.authority
            || self.policy != original.policy
            || self.byte_limit != original.byte_limit
        {
            return Err(Refusal::Changed {
                object: self.authority.clone(),
                field: "authority or policy",
            });
        }
        let mut forward = Map::new();
        for (key, old) in &original.objects {
            let current = self.lookup(key)?;
            if old.contract != current.contract || old.requires != current.requires {
                return Err(Refusal::Changed {
                    object: key.clone(),
                    field: "contract or dependencies",
                });
            }
            forward.insert(key.clone(), old.requires.keys().cloned().collect());
        }
        if let Some(added) = self
            .objects
            .keys()
            .find(|key| !original.objects.contains_key(*key))
        {
            return Err(Refusal::Changed {
                object: added.clone(),
                field: "membership",
            });
        }
        let mut reads = Set::new();
        for p in proposals {
            reads.extend(closure(&p.object, &forward));
        }
        for key in reads {
            let (old, current) = (original.lookup(&key)?, self.lookup(&key)?);
            if old.parent != current.parent || old.source != current.source {
                return Err(Refusal::Changed {
                    object: key,
                    field: "observed revision",
                });
            }
        }
        Ok(())
    }

    fn lookup(&self, name: &str) -> Result<&Object> {
        self.objects.get(name).ok_or_else(|| Refusal::Missing {
            object: name.to_owned(),
        })
    }
}

fn replacement(base: &str, object: &str, source: &str) -> Result<String> {
    digest("replace", (base, object, source))
}

impl Proposal {
    fn identity(&self) -> Result<String> {
        if self.resolves.is_empty() {
            return replacement(&self.base, &self.object, &self.source);
        }
        let [a, b] = self.resolves.as_slice() else {
            return Err(Refusal::NotConflict);
        };
        if a.id >= b.id {
            return Err(Refusal::NotConflict);
        }
        for p in [a, b] {
            if replacement(&p.base, &p.object, &p.source)? != p.id {
                return Err(Refusal::Tampered);
            }
            if p.object != self.object {
                return Err(Refusal::NotConflict);
            }
            if p.base != self.base {
                return Err(Refusal::Stale {
                    change: p.id.clone(),
                    expected: p.base.clone(),
                    observed: self.base.clone(),
                });
            }
        }
        digest(
            "resolve",
            (&self.base, &self.object, &self.source, &a.id, &b.id),
        )
    }

    fn proposed(mut self) -> Result<Outcome> {
        self.id = self.identity()?;
        Ok(Outcome::Proposed { proposal: self })
    }
}

fn closure(root: &str, reverse: &Map<String, Set<String>>) -> Set<String> {
    let mut todo = vec![root.to_owned()];
    let mut seen = Set::new();
    while let Some(name) = todo.pop() {
        if seen.insert(name.clone())
            && let Some(edges) = reverse.get(&name)
        {
            todo.extend(edges.iter().cloned());
        }
    }
    seen
}

impl Request {
    fn evaluate(self) -> Result<Outcome> {
        if self.format != FORMAT {
            return Err(Refusal::Invalid);
        }
        let mut snapshot = self.snapshot;
        let reverse = snapshot.reverse_edges()?;
        let base = snapshot.generation()?;
        let mut pick = None;
        let (proposals, original) = match self.operation {
            Operation::Pick(input) => {
                let (scope, replacement) = input.prepare(&snapshot, &base)?;
                let Some(proposal) = replacement else {
                    return Ok(Outcome::Unchanged {
                        generation: base,
                        pick: scope,
                    });
                };
                pick = Some(scope);
                (vec![proposal], None)
            }
            Operation::Compare { original } => {
                return comparison::compare(&original, &snapshot, &reverse, base);
            }
            Operation::Propose { object, source } => {
                snapshot.lookup(&object)?;
                return Proposal {
                    id: String::new(),
                    base,
                    object,
                    source,
                    resolves: vec![],
                }
                .proposed();
            }
            Operation::Resolve {
                mut conflicts,
                source,
            } => {
                if conflicts.len() != 2 {
                    return Err(Refusal::NotConflict);
                }
                conflicts.sort_by(|a, b| a.id.cmp(&b.id));
                let object = conflicts[0].object.clone();
                snapshot.lookup(&object)?;
                return Proposal {
                    id: String::new(),
                    base,
                    object,
                    source,
                    resolves: conflicts,
                }
                .proposed();
            }
            Operation::Preview { proposals } => (proposals, None),
            Operation::Recheck {
                original,
                proposals,
            } => (proposals, Some(original)),
        };
        if !(1..=64).contains(&proposals.len()) {
            return Err(Refusal::Invalid);
        }
        let proposed_on = if let Some(original) = original {
            snapshot.recheck(&original, &proposals)?;
            original.generation()?
        } else {
            base.clone()
        };
        // Validate before deduplication. Never let a forged duplicate hide behind a real ID.
        let mut unique = Map::new();
        for proposal in proposals {
            if proposal.identity()? != proposal.id {
                return Err(Refusal::Tampered);
            }
            unique.insert(proposal.id.clone(), proposal);
        }
        let mut writers = Map::new();
        for (id, proposal) in &unique {
            if !proposal.resolves.is_empty() && proposal.base != base {
                return Err(Refusal::Stale {
                    change: id.clone(),
                    expected: proposal.base.clone(),
                    observed: base,
                });
            }
            if proposal.base != proposed_on {
                return Err(Refusal::Stale {
                    change: id.clone(),
                    expected: proposal.base.clone(),
                    observed: proposed_on,
                });
            }
            snapshot.lookup(&proposal.object)?;
            if let Some(first) = writers.insert(proposal.object.clone(), id.clone()) {
                return Err(Refusal::Collision {
                    object: proposal.object.clone(),
                    first,
                    second: id.clone(),
                });
            }
        }
        // The provider has no query language or executable callbacks: reads are
        // exactly the transitive requirements. Bindings cannot change in a replacement.
        let mut affected = Set::new();
        for (object, writer) in &writers {
            for dependent in closure(object, &reverse) {
                if dependent != *object
                    && let Some(reader) = writers.get(&dependent)
                {
                    return Err(Refusal::Hazard {
                        writer: writer.clone(),
                        object: object.clone(),
                        reader: reader.clone(),
                    });
                }
                affected.insert(dependent);
            }
        }
        let changes = unique.keys().cloned().collect::<Set<_>>();
        for proposal in unique.into_values() {
            let object = snapshot
                .objects
                .get_mut(&proposal.object)
                .ok_or(Refusal::Invalid)?;
            object.parent = Some(digest(
                "revision",
                (&snapshot.authority, &proposal.object, &*object),
            )?);
            object.source = proposal.source;
        }
        let bytes = snapshot.bytes()?;
        // Canonical serialization adds parent fields, and future heads must
        // remain readable under the standalone snapshot budget.
        if serde_json::to_vec(&snapshot)
            .map_err(|_| Refusal::Invalid)?
            .len()
            > MAX_INPUT
        {
            return Err(Refusal::Invalid);
        }
        let selection = digest("selection", (&base, &changes, &affected))?;
        let selection = match &pick {
            Some(scope) => digest("picked-selection", (&selection, scope))?,
            None => selection,
        };
        Ok(Outcome::Preview {
            pick,
            selection,
            generation: snapshot.generation()?,
            changes,
            affected,
            bytes,
            candidate: snapshot,
        })
    }
}

/// Validate a standalone snapshot and identify it exactly as the proposal engine
/// would. This verifies structure and budgets, not history or authority.
pub fn snapshot_generation(input: &[u8]) -> Result<String> {
    let snapshot: Snapshot = decode(input)?;
    snapshot.reverse_edges()?;
    snapshot.generation()
}

/// Evaluate a separately stored snapshot and operation. Each has its own
/// strict input bound; no serialized envelope consumes the snapshot budget.
pub fn evaluate_stored(snapshot: &[u8], operation: &[u8]) -> Result<Vec<u8>> {
    let request = Request {
        format: FORMAT.into(),
        snapshot: decode(snapshot)?,
        operation: decode(operation)?,
    };
    serde_json::to_vec(&request.evaluate()?).map_err(|_| Refusal::Invalid)
}

/// Evaluate one bounded strict JSON request without accessing any host state.
/// The supplied snapshot is an input, not proof of an accepted generation.
/// Returns no candidate on refusal. Host adapters must authenticate, validate
/// source semantics and check policy before treating any result as actionable.
pub fn evaluate(input: &[u8]) -> Result<Vec<u8>> {
    serde_json::to_vec(&decode::<Request>(input)?.evaluate()?).map_err(|_| Refusal::Invalid)
}

fn decode<T: serde::de::DeserializeOwned>(input: &[u8]) -> Result<T> {
    if input.len() > MAX_INPUT {
        return Err(Refusal::Invalid);
    }
    let value = decode_strict_json(input).map_err(|_| Refusal::Invalid)?;
    serde_json::from_value(value).map_err(|_| Refusal::Invalid)
}
