//! Portable Workspace Meta-Graph, Pluggable Append-Only Source of Truth,
//! Partial Derived Workspace Views, and Deterministic Reconciliation
//! (`loop-meta-graph-v1`, `loop-derived-view-v1`, `loop-reconcile-receipt-v1`).
//!
//! `wasm32`-clean: zero OS, filesystem, or Git dependencies. Git is modeled
//! as optional provenance. A derived edit never advances a Git ref.

use crate::toolchain::validate_identifier;
use crate::workspace::{content_digest, is_valid_digest, validate_source_path};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

pub const META_GRAPH_FORMAT: &str = "loop-meta-graph-v1";
pub const DERIVED_VIEW_FORMAT: &str = "loop-derived-view-v1";
pub const RECONCILE_RECEIPT_FORMAT: &str = "loop-reconcile-receipt-v1";

/// Distinguishable fail-closed errors for meta-graph, truth store, and derived views.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum MetaGraphError {
    #[error("E_GRAPH_INVALID: {0}")]
    Invalid(String),
    #[error("E_GRAPH_NODE_NOT_FOUND: {0}")]
    NodeNotFound(String),
    #[error("E_TRUTH_CHAIN_BROKEN: {0}")]
    ChainBroken(String),
    #[error("E_RECONCILE_CONFLICT: {0}")]
    ReconcileConflict(String),
}

/// Kind of entity node inside a portable `WorkspaceGraph`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum NodeKind {
    RootConfig,
    Contract,
    Crate,
    Package,
}

/// Optional provenance metadata when a snapshot was ingested from Git (ingress-only).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GitIngressRef {
    pub revision: String,
    pub branch: Option<String>,
}

/// One composable slice (crate, package, contract, or root config) in the workspace graph.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceNode {
    pub id: String,
    pub kind: NodeKind,
    pub deps: Vec<String>,
    /// Map of portable workspace-relative path -> content `sha256:<64 hex>` digest.
    pub files: BTreeMap<String, String>,
}

/// Portable workspace graph entity (`loop-meta-graph-v1`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceGraph {
    pub format: String,
    pub workspace_id: String,
    pub ingress: Option<GitIngressRef>,
    pub nodes: BTreeMap<String, WorkspaceNode>,
}

impl WorkspaceGraph {
    /// Validate all node IDs, dependency references, file paths, and digests.
    pub fn validate(&self) -> Result<(), MetaGraphError> {
        if self.format != META_GRAPH_FORMAT {
            return Err(MetaGraphError::Invalid(format!(
                "unsupported meta-graph format: {}",
                self.format
            )));
        }
        validate_identifier("workspace_id", &self.workspace_id)
            .map_err(|e| MetaGraphError::Invalid(e.to_string()))?;
        let mut paths = BTreeSet::new();
        for (key, node) in &self.nodes {
            if key != &node.id || node.id.is_empty() || node.id.len() > 128 {
                return Err(MetaGraphError::Invalid(format!(
                    "node key '{key}' does not match node id '{}'",
                    node.id
                )));
            }
            for dep in &node.deps {
                if !self.nodes.contains_key(dep) {
                    return Err(MetaGraphError::NodeNotFound(format!(
                        "node '{}' depends on missing node '{dep}'",
                        node.id
                    )));
                }
            }
            for (path, digest) in &node.files {
                validate_source_path(path)
                    .map_err(|e| MetaGraphError::Invalid(format!("invalid path '{path}': {e}")))?;
                if !paths.insert(path.to_ascii_lowercase()) {
                    return Err(MetaGraphError::Invalid("ambiguous file ownership".into()));
                }
                if !is_valid_digest(digest) {
                    return Err(MetaGraphError::Invalid(format!(
                        "invalid digest for '{path}': {digest}"
                    )));
                }
            }
        }
        // Check after collecting every file so node and path order cannot hide
        // a file that would also have to be a directory on a case-folding host.
        for path in &paths {
            if path
                .match_indices('/')
                .any(|(end, _)| paths.contains(&path[..end]))
            {
                return Err(MetaGraphError::Invalid("file shadows a directory".into()));
            }
        }
        Ok(())
    }

    /// Canonical SHA-256 digest of the workspace graph state.
    pub fn state_digest(&self) -> Result<String, MetaGraphError> {
        self.validate()?;
        let encoded = serde_json::to_string(self)
            .map_err(|e| MetaGraphError::Invalid(format!("serialize graph: {e}")))?;
        Ok(content_digest(&encoded))
    }

    /// Resolve the transitive closure of `selected_nodes` + their declared dependencies.
    pub fn resolve_partial_closure(
        &self,
        selected_nodes: &[String],
    ) -> Result<Vec<String>, MetaGraphError> {
        self.validate()?;
        if selected_nodes.is_empty() {
            return Err(MetaGraphError::Invalid(
                "at least one target node must be selected for partial materialization".into(),
            ));
        }
        let mut resolved = BTreeSet::new();
        let mut stack: Vec<String> = selected_nodes.to_vec();
        while let Some(id) = stack.pop() {
            let Some(node) = self.nodes.get(&id) else {
                return Err(MetaGraphError::NodeNotFound(format!(
                    "unknown workspace node '{id}'"
                )));
            };
            if resolved.insert(id) {
                for dep in &node.deps {
                    if !resolved.contains(dep) {
                        stack.push(dep.clone());
                    }
                }
            }
        }
        Ok(resolved.into_iter().collect())
    }
}

/// Kind of file mutation recorded in an append-only truth event.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum FileChangeKind {
    Add,
    Modify,
    Delete,
}

/// Deterministic file change record inside a truth event and reconcile receipt.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GraphFileChange {
    pub path: String,
    pub kind: FileChangeKind,
    pub before_sha256: Option<String>,
    pub after_sha256: Option<String>,
}

/// Kind of append-only event in the primary Truth Store.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TruthEventKind {
    IngressSnapshot,
    PartialReconcile,
}

/// Hash-chained append-only Source of Truth event record.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TruthEvent {
    pub seq: u64,
    pub prev_digest: Option<String>,
    pub kind: TruthEventKind,
    pub actor: String,
    pub workspace_id: String,
    pub scope_nodes: Vec<String>,
    pub changes: Vec<GraphFileChange>,
    pub state_digest: String,
    pub event_digest: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TruthEventPayload<'a> {
    seq: u64,
    prev_digest: &'a Option<String>,
    kind: TruthEventKind,
    actor: &'a str,
    workspace_id: &'a str,
    scope_nodes: &'a [String],
    changes: &'a [GraphFileChange],
    state_digest: &'a str,
}

/// Construct a hash-chained `TruthEvent` linked to `prev_event` (or genesis if `None`).
pub fn create_truth_event(
    prev_event: Option<&TruthEvent>,
    kind: TruthEventKind,
    actor: impl Into<String>,
    graph: &WorkspaceGraph,
    scope_nodes: Vec<String>,
    mut changes: Vec<GraphFileChange>,
) -> Result<TruthEvent, MetaGraphError> {
    let state_digest = graph.state_digest()?;
    let actor = actor.into();
    if actor.trim().is_empty() {
        return Err(MetaGraphError::Invalid("actor must not be empty".into()));
    }
    changes.sort_by(|a, b| a.path.cmp(&b.path));
    let (seq, prev_digest) = match prev_event {
        Some(prev) => (prev.seq + 1, Some(prev.event_digest.clone())),
        None => (1, None),
    };
    let payload = TruthEventPayload {
        seq,
        prev_digest: &prev_digest,
        kind,
        actor: &actor,
        workspace_id: &graph.workspace_id,
        scope_nodes: &scope_nodes,
        changes: &changes,
        state_digest: &state_digest,
    };
    let encoded = serde_json::to_string(&payload)
        .map_err(|e| MetaGraphError::Invalid(format!("serialize truth event: {e}")))?;
    let event_digest = content_digest(&encoded);
    Ok(TruthEvent {
        seq,
        prev_digest,
        kind,
        actor,
        workspace_id: graph.workspace_id.clone(),
        scope_nodes,
        changes,
        state_digest,
        event_digest,
    })
}

/// Verify an entire append-only hash chain from genesis (`seq = 1`) to head.
pub fn verify_truth_chain(events: &[TruthEvent]) -> Result<(), MetaGraphError> {
    let mut prev: Option<&TruthEvent> = None;
    for event in events {
        let expected_seq = prev.map_or(1, |p| p.seq + 1);
        let expected_prev = prev.map(|p| p.event_digest.clone());
        if event.seq != expected_seq || event.prev_digest != expected_prev {
            return Err(MetaGraphError::ChainBroken(format!(
                "broken truth chain at seq {} (expected seq {}, prev {:?})",
                event.seq, expected_seq, expected_prev
            )));
        }
        let payload = TruthEventPayload {
            seq: event.seq,
            prev_digest: &event.prev_digest,
            kind: event.kind,
            actor: &event.actor,
            workspace_id: &event.workspace_id,
            scope_nodes: &event.scope_nodes,
            changes: &event.changes,
            state_digest: &event.state_digest,
        };
        let encoded = serde_json::to_string(&payload)
            .map_err(|e| MetaGraphError::ChainBroken(format!("serialize event: {e}")))?;
        let expected_digest = content_digest(&encoded);
        if expected_digest != event.event_digest {
            return Err(MetaGraphError::ChainBroken(format!(
                "event digest tampered at seq {}: expected {expected_digest}, got {}",
                event.seq, event.event_digest
            )));
        }
        prev = Some(event);
    }
    Ok(())
}

/// Pluggable primary Source of Truth store contract (implemented in-memory for
/// Wasm/browser and on local disk / remote sync for native hosts).
pub trait TruthStore {
    fn head(&self) -> Result<Option<TruthEvent>, MetaGraphError>;
    fn append(&mut self, event: TruthEvent) -> Result<(), MetaGraphError>;
    fn events(&self) -> Result<Vec<TruthEvent>, MetaGraphError>;
}

/// In-memory `TruthStore` for portable Wasm/browser hosts and unit tests.
#[derive(Clone, Debug, Default)]
pub struct MemoryTruthStore {
    events: Vec<TruthEvent>,
}

impl TruthStore for MemoryTruthStore {
    fn head(&self) -> Result<Option<TruthEvent>, MetaGraphError> {
        Ok(self.events.last().cloned())
    }

    fn append(&mut self, event: TruthEvent) -> Result<(), MetaGraphError> {
        let mut next = self.events.clone();
        next.push(event);
        verify_truth_chain(&next)?;
        self.events = next;
        Ok(())
    }

    fn events(&self) -> Result<Vec<TruthEvent>, MetaGraphError> {
        Ok(self.events.clone())
    }
}

/// Manifest written into a materialized partial derived workspace directory.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DerivedViewManifest {
    pub format: String,
    pub workspace_id: String,
    pub base_event_digest: String,
    pub selected_nodes: Vec<String>,
    pub resolved_nodes: Vec<String>,
    /// Map of materialized relative path -> base content SHA-256 digest.
    pub files: BTreeMap<String, String>,
    pub view_digest: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DerivedViewPayload<'a> {
    format: &'static str,
    workspace_id: &'a str,
    base_event_digest: &'a str,
    selected_nodes: &'a [String],
    resolved_nodes: &'a [String],
    files: &'a BTreeMap<String, String>,
}

/// Compute a partial `DerivedViewManifest` for `selected_nodes` + their declared
/// dependencies without materializing unrelated workspace nodes.
pub fn plan_derived_view(
    graph: &WorkspaceGraph,
    base_event: &TruthEvent,
    selected_nodes: Vec<String>,
) -> Result<DerivedViewManifest, MetaGraphError> {
    if graph.workspace_id != base_event.workspace_id
        || graph.state_digest()? != base_event.state_digest
    {
        return Err(MetaGraphError::ReconcileConflict(
            "graph does not match truth head".into(),
        ));
    }
    let resolved_nodes = graph.resolve_partial_closure(&selected_nodes)?;
    let mut files = BTreeMap::new();
    for node_id in &resolved_nodes {
        let node = &graph.nodes[node_id];
        for (path, digest) in &node.files {
            files.insert(path.clone(), digest.clone());
        }
    }
    let payload = DerivedViewPayload {
        format: DERIVED_VIEW_FORMAT,
        workspace_id: &graph.workspace_id,
        base_event_digest: &base_event.event_digest,
        selected_nodes: &selected_nodes,
        resolved_nodes: &resolved_nodes,
        files: &files,
    };
    let encoded = serde_json::to_string(&payload)
        .map_err(|e| MetaGraphError::Invalid(format!("serialize derived view: {e}")))?;
    let view_digest = content_digest(&encoded);
    Ok(DerivedViewManifest {
        format: DERIVED_VIEW_FORMAT.to_string(),
        workspace_id: graph.workspace_id.clone(),
        base_event_digest: base_event.event_digest.clone(),
        selected_nodes,
        resolved_nodes,
        files,
        view_digest,
    })
}

/// Verifiable provenance receipt produced when reconciling derived-view edits
/// back into the append-only Source of Truth store.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReconcileReceipt {
    pub format: String,
    pub workspace_id: String,
    pub view_digest: String,
    pub base_event_digest: String,
    pub new_event_digest: String,
    pub changes: Vec<GraphFileChange>,
    pub receipt_digest: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ReconcileReceiptPayload<'a> {
    format: &'static str,
    workspace_id: &'a str,
    view_digest: &'a str,
    base_event_digest: &'a str,
    new_event_digest: &'a str,
    changes: &'a [GraphFileChange],
}

// Only the repository adapter's explicit crate and package namespaces support
// additions. A dependency or a split directory cannot implicitly acquire files.
fn addition_owner<'a>(
    graph: &'a WorkspaceGraph,
    manifest: &DerivedViewManifest,
    path: &str,
) -> Result<&'a WorkspaceNode, MetaGraphError> {
    let refusal = || MetaGraphError::ReconcileConflict("unmapped or ambiguous addition".into());
    let mut parts = path.splitn(3, '/');
    let (prefix, kind) = match parts.next() {
        Some("crates") => ("crate", NodeKind::Crate),
        Some("packages") => ("package", NodeKind::Package),
        _ => return Err(refusal()),
    };
    let name = parts.next().ok_or_else(refusal)?;
    let tail = parts.next().ok_or_else(refusal)?;
    let directory = &path[..path.len() - tail.len()];
    let directory_lower = directory.to_ascii_lowercase();
    let id = format!("{prefix}:{name}");
    let owner = graph.nodes.get(&id).ok_or_else(refusal)?;
    if owner.kind != kind
        || !manifest.selected_nodes.contains(&id)
        || !owner.files.keys().any(|file| file.starts_with(directory))
        || graph.nodes.values().any(|node| {
            node.id != id
                && node
                    .files
                    .keys()
                    .any(|file| file.to_ascii_lowercase().starts_with(&directory_lower))
        })
    {
        return Err(refusal());
    }
    Ok(owner)
}

/// Diff `observed_files` (path -> SHA-256) in a derived view against `manifest`,
/// update `graph` in place for changed files within the materialized slice, and
/// produce a new hash-chained `TruthEvent` + verifiable `ReconcileReceipt`.
/// Missing observations and unmapped additions fail without mutating the graph.
pub fn reconcile_derived_view(
    graph: &mut WorkspaceGraph,
    head_event: &TruthEvent,
    manifest: &DerivedViewManifest,
    observed_files: &BTreeMap<String, String>,
    actor: impl Into<String>,
) -> Result<(TruthEvent, ReconcileReceipt), MetaGraphError> {
    if manifest.format != DERIVED_VIEW_FORMAT {
        return Err(MetaGraphError::Invalid(format!(
            "unsupported derived view format: {}",
            manifest.format
        )));
    }
    if head_event.event_digest != manifest.base_event_digest {
        return Err(MetaGraphError::ReconcileConflict(format!(
            "truth store head {} diverged from derived view base {}",
            head_event.event_digest, manifest.base_event_digest
        )));
    }

    if plan_derived_view(graph, head_event, manifest.selected_nodes.clone())? != *manifest {
        return Err(MetaGraphError::ReconcileConflict(
            "derived manifest does not match its source".into(),
        ));
    }
    if manifest
        .files
        .keys()
        .any(|path| !observed_files.contains_key(path))
    {
        return Err(MetaGraphError::ReconcileConflict(
            "incomplete file coverage".into(),
        ));
    }
    // Stage changes until the entire observation and resulting event validate.
    let mut candidate = graph.clone();
    let mut changes = Vec::new();
    for (path, digest) in observed_files {
        let before = manifest.files.get(path);
        if before == Some(digest) {
            continue;
        }
        let (kind, owner) = if before.is_some() {
            (
                FileChangeKind::Modify,
                graph
                    .nodes
                    .values()
                    .find(|node| node.files.contains_key(path))
                    .unwrap(),
            )
        } else {
            validate_source_path(path).map_err(|e| MetaGraphError::Invalid(e.to_string()))?;
            (FileChangeKind::Add, addition_owner(graph, manifest, path)?)
        };
        candidate
            .nodes
            .get_mut(&owner.id)
            .unwrap()
            .files
            .insert(path.clone(), digest.clone());
        changes.push(GraphFileChange {
            path: path.clone(),
            kind,
            before_sha256: before.cloned(),
            after_sha256: Some(digest.clone()),
        });
    }
    if changes.is_empty() {
        return Err(MetaGraphError::ReconcileConflict(
            "derived view has no changes to reconcile".into(),
        ));
    }

    let event = create_truth_event(
        Some(head_event),
        TruthEventKind::PartialReconcile,
        actor,
        &candidate,
        manifest.resolved_nodes.clone(),
        changes.clone(),
    )?;

    let payload = ReconcileReceiptPayload {
        format: RECONCILE_RECEIPT_FORMAT,
        workspace_id: &graph.workspace_id,
        view_digest: &manifest.view_digest,
        base_event_digest: &manifest.base_event_digest,
        new_event_digest: &event.event_digest,
        changes: &changes,
    };
    let encoded = serde_json::to_string(&payload)
        .map_err(|e| MetaGraphError::Invalid(format!("serialize reconcile receipt: {e}")))?;
    let receipt_digest = content_digest(&encoded);

    let receipt = ReconcileReceipt {
        format: RECONCILE_RECEIPT_FORMAT.to_string(),
        workspace_id: graph.workspace_id.clone(),
        view_digest: manifest.view_digest.clone(),
        base_event_digest: manifest.base_event_digest.clone(),
        new_event_digest: event.event_digest.clone(),
        changes,
        receipt_digest,
    };
    *graph = candidate;
    Ok((event, receipt))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::toolchain::bytes_digest;

    fn sample_graph() -> WorkspaceGraph {
        let mut nodes = BTreeMap::new();
        nodes.insert(
            "root-config".into(),
            WorkspaceNode {
                id: "root-config".into(),
                kind: NodeKind::RootConfig,
                deps: vec![],
                files: BTreeMap::from([("Cargo.toml".into(), bytes_digest(b"cargo-toml"))]),
            },
        );
        nodes.insert(
            "crate:loop-core".into(),
            WorkspaceNode {
                id: "crate:loop-core".into(),
                kind: NodeKind::Crate,
                deps: vec!["root-config".into()],
                files: BTreeMap::from([(
                    "crates/loop-core/src/lib.rs".into(),
                    bytes_digest(b"v1-lib"),
                )]),
            },
        );
        nodes.insert(
            "package:unrelated".into(),
            WorkspaceNode {
                id: "package:unrelated".into(),
                kind: NodeKind::Package,
                deps: vec![],
                files: BTreeMap::from([(
                    "packages/unrelated/index.ts".into(),
                    bytes_digest(b"unrelated"),
                )]),
            },
        );
        WorkspaceGraph {
            format: META_GRAPH_FORMAT.into(),
            workspace_id: "loop".into(),
            ingress: Some(GitIngressRef {
                revision: "abc123".into(),
                branch: Some("main".into()),
            }),
            nodes,
        }
    }

    #[test]
    fn added_file_reopens_under_its_package_in_either_order() {
        for first in [0, 1] {
            let mut graph = sample_graph();
            let package = "package:workspace";
            graph.nodes.insert(
                package.into(),
                WorkspaceNode {
                    id: package.into(),
                    kind: NodeKind::Package,
                    deps: vec![],
                    files: BTreeMap::from([(
                        "packages/workspace/index.ts".into(),
                        bytes_digest(b"index"),
                    )]),
                },
            );
            let base = create_truth_event(
                None,
                TruthEventKind::IngressSnapshot,
                "author",
                &graph,
                graph.nodes.keys().cloned().collect(),
                vec![],
            )
            .unwrap();
            let mut roots = vec!["crate:loop-core".into(), package.into()];
            roots.swap(0, first);
            let view = plan_derived_view(&graph, &base, roots).unwrap();
            let path = "packages/workspace/new.ts";
            let mut observed = view.files.clone();
            observed.insert(path.into(), bytes_digest(b"new"));
            let (next, _) =
                reconcile_derived_view(&mut graph, &base, &view, &observed, "author").unwrap();
            let reopened = plan_derived_view(&graph, &next, vec![package.into()]).unwrap();
            assert_eq!(reopened.files[path], bytes_digest(b"new"));
            assert!(!graph.nodes["crate:loop-core"].files.contains_key(path));
        }
    }

    #[test]
    fn additions_cannot_shadow_a_directory_or_descend_through_a_file() {
        let mut graph = sample_graph();
        let base = create_truth_event(
            None,
            TruthEventKind::IngressSnapshot,
            "author",
            &graph,
            graph.nodes.keys().cloned().collect(),
            vec![],
        )
        .unwrap();
        let view = plan_derived_view(&graph, &base, vec!["crate:loop-core".into()]).unwrap();
        for path in ["crates/loop-core/SRC", "crates/loop-core/src/lib.rs/new.rs"] {
            let mut observed = view.files.clone();
            observed.insert(path.into(), bytes_digest(b"new"));
            assert!(reconcile_derived_view(&mut graph, &base, &view, &observed, "author").is_err());
            assert_eq!(graph.state_digest().unwrap(), base.state_digest);
        }
    }

    #[test]
    fn missing_or_unowned_files_refuse_the_whole_edit() {
        let mut graph = sample_graph();
        graph
            .nodes
            .get_mut("package:unrelated")
            .unwrap()
            .files
            .insert("crates/loop-core/shared.rs".into(), bytes_digest(b"shared"));
        let base = create_truth_event(
            None,
            TruthEventKind::IngressSnapshot,
            "author",
            &graph,
            graph.nodes.keys().cloned().collect(),
            vec![],
        )
        .unwrap();
        let view = plan_derived_view(&graph, &base, vec!["crate:loop-core".into()]).unwrap();
        for path in [
            None,
            Some("../outside"),
            Some("other.rs"),
            Some("packages/unrelated/new.ts"),
            Some("crates/loop-core/new.rs"),
            Some("crates/loop-core/shared.rs"),
        ] {
            let mut observed = view.files.clone();
            observed.insert("Cargo.toml".into(), bytes_digest(b"changed"));
            if let Some(path) = path {
                observed.insert(path.into(), bytes_digest(b"new"));
            } else {
                observed.remove("crates/loop-core/src/lib.rs");
            }
            assert!(reconcile_derived_view(&mut graph, &base, &view, &observed, "author").is_err());
            assert_eq!(graph.state_digest().unwrap(), base.state_digest);
        }
    }

    #[test]
    fn partial_slice_excludes_unrelated_nodes_and_reconciles_append_only() {
        let mut graph = sample_graph();
        let mut store = MemoryTruthStore::default();
        let genesis = create_truth_event(
            None,
            TruthEventKind::IngressSnapshot,
            "git-ingress",
            &graph,
            graph.nodes.keys().cloned().collect(),
            vec![],
        )
        .unwrap();
        store.append(genesis.clone()).unwrap();

        // Materialize ONLY `crate:loop-core` (+ declared dep `root-config`).
        let view = plan_derived_view(&graph, &genesis, vec!["crate:loop-core".into()]).unwrap();
        assert_eq!(view.resolved_nodes, vec!["crate:loop-core", "root-config"]);
        assert!(view.files.contains_key("crates/loop-core/src/lib.rs"));
        assert!(view.files.contains_key("Cargo.toml"));
        assert!(!view.files.contains_key("packages/unrelated/index.ts"));

        let mut altered = view.clone();
        altered.files.clear();
        assert!(
            reconcile_derived_view(&mut graph, &genesis, &altered, &view.files, "developer")
                .is_err()
        );
        assert_eq!(graph.state_digest().unwrap(), genesis.state_digest);

        // Edit one file in derived view and reconcile back as append-only truth event.
        let mut observed = view.files.clone();
        observed.insert(
            "crates/loop-core/src/lib.rs".into(),
            bytes_digest(b"v2-lib-edited"),
        );
        let (ev2, receipt) =
            reconcile_derived_view(&mut graph, &genesis, &view, &observed, "developer").unwrap();
        store.append(ev2.clone()).unwrap();

        assert_eq!(ev2.seq, 2);
        assert_eq!(
            ev2.prev_digest.as_deref(),
            Some(genesis.event_digest.as_str())
        );
        assert_eq!(receipt.changes.len(), 1);
        assert_eq!(receipt.changes[0].kind, FileChangeKind::Modify);
        assert_eq!(receipt.changes[0].path, "crates/loop-core/src/lib.rs");

        // Verify full chain and detect tampering.
        let mut events = store.events().unwrap();
        verify_truth_chain(&events).unwrap();
        events[1].actor = "tampered".into();
        assert!(matches!(
            verify_truth_chain(&events),
            Err(MetaGraphError::ChainBroken(_))
        ));
    }
}
