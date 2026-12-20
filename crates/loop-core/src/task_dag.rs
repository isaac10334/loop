//! Portable code-defined task DAG planning, content-addressed cache keys,
//! cancellation tokens, and provenance receipt verification
//! (`loop-task-dag-v1`, `loop-dag-receipt-v1`).
//!
//! `wasm32`-clean: zero OS, process, filesystem, or ambient `PATH` dependencies.

use crate::toolchain::{bytes_digest, validate_identifier};
use crate::workspace::{content_digest, is_valid_digest, validate_source_path};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

/// Canonical format string for a code-defined task DAG.
pub const TASK_DAG_FORMAT: &str = "loop-task-dag-v1";
/// Canonical format string for a verifiable DAG execution receipt.
pub const DAG_RECEIPT_FORMAT: &str = "loop-dag-receipt-v1";
/// Maximum task nodes allowed in a single DAG.
pub const MAX_DAG_TASKS: usize = 128;

/// Distinguishable fail-closed errors for DAG planning and receipt verification.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum DagError {
    #[error("E_DAG_INVALID: {0}")]
    Invalid(String),
    #[error("E_DAG_CYCLE: {0}")]
    Cycle(String),
    #[error("E_DAG_MISSING_DEP: {0}")]
    MissingDependency(String),
    #[error("E_DAG_RECEIPT_MISMATCH: {0}")]
    ReceiptMismatch(String),
    #[error("E_DAG_CANCELLED: {0}")]
    Cancelled(String),
}

/// Cooperative cancellation token shared across DAG execution and cleanup.
#[derive(Clone, Debug, Default)]
pub struct CancellationToken {
    cancelled: Arc<AtomicBool>,
}

impl CancellationToken {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }
}

/// Read-only context supplied to a sandboxed Wasm Component task planner.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceContext {
    pub workspace_name: String,
    pub root_digest: String,
    pub platform: String,
    /// Runtime/PM-agnostic profile selector (e.g. `"bun"` or `"node-pnpm"`).
    pub js_runtime: String,
}

/// One deterministic, shell-free node in a code-defined task DAG.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TaskNode {
    pub id: String,
    pub description: String,
    pub tool_id: String,
    pub args: Vec<String>,
    pub working_dir: String,
    pub deps: Vec<String>,
    pub inputs: Vec<String>,
    pub outputs: Vec<String>,
    pub network_allowed: bool,
}

/// Complete code-defined task graph emitted by a planner Wasm Component.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TaskGraph {
    pub format: String,
    pub graph_id: String,
    pub tasks: Vec<TaskNode>,
}

/// Deterministic, topologically ordered execution plan derived from a `TaskGraph`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskPlan {
    pub format: String,
    pub graph_id: String,
    pub graph_digest: String,
    pub order: Vec<String>,
    pub required_tools: Vec<String>,
    pub tasks: BTreeMap<String, TaskNode>,
}

fn validate_working_dir(dir: &str) -> Result<(), DagError> {
    if dir == "." {
        return Ok(());
    }
    validate_source_path(dir).map_err(|e| DagError::Invalid(format!("invalid workingDir: {e}")))?;
    Ok(())
}

/// Validate a `TaskGraph`, reject cycles/missing deps/path conflicts, and compute
/// a 100% deterministic topological execution order + canonical SHA-256 digest.
pub fn plan_dag(graph: TaskGraph) -> Result<TaskPlan, DagError> {
    if graph.format != TASK_DAG_FORMAT {
        return Err(DagError::Invalid(format!(
            "unsupported task graph format: {}",
            graph.format
        )));
    }
    validate_identifier("graph_id", &graph.graph_id)
        .map_err(|e| DagError::Invalid(e.to_string()))?;
    if graph.tasks.is_empty() || graph.tasks.len() > MAX_DAG_TASKS {
        return Err(DagError::Invalid(format!(
            "task graph must contain 1..={MAX_DAG_TASKS} tasks, got {}",
            graph.tasks.len()
        )));
    }

    let mut tasks: BTreeMap<String, TaskNode> = BTreeMap::new();
    let mut required_tools_set = BTreeSet::new();
    let mut global_outputs = BTreeSet::new();

    for mut node in graph.tasks {
        validate_identifier("task_id", &node.id).map_err(|e| DagError::Invalid(e.to_string()))?;
        validate_identifier("tool_id", &node.tool_id)
            .map_err(|e| DagError::Invalid(e.to_string()))?;
        validate_working_dir(&node.working_dir)?;

        // Canonicalize deps, inputs, outputs deterministically.
        let mut dep_set = BTreeSet::new();
        for dep in &node.deps {
            validate_identifier("dep_id", dep).map_err(|e| DagError::Invalid(e.to_string()))?;
            if dep == &node.id {
                return Err(DagError::Cycle(format!(
                    "task '{}' cannot depend on itself",
                    node.id
                )));
            }
            dep_set.insert(dep.clone());
        }
        node.deps = dep_set.into_iter().collect();

        let mut input_set = BTreeSet::new();
        for inp in &node.inputs {
            validate_source_path(inp).map_err(|e| {
                DagError::Invalid(format!("invalid input path in {}: {e}", node.id))
            })?;
            input_set.insert(inp.clone());
        }
        node.inputs = input_set.into_iter().collect();

        let mut output_set = BTreeSet::new();
        for out in &node.outputs {
            validate_source_path(out).map_err(|e| {
                DagError::Invalid(format!("invalid output path in {}: {e}", node.id))
            })?;
            let folded = out.to_ascii_lowercase();
            if !global_outputs.insert(folded) {
                return Err(DagError::Invalid(format!(
                    "duplicate or conflicting declared output path '{out}' across tasks"
                )));
            }
            output_set.insert(out.clone());
        }
        node.outputs = output_set.into_iter().collect();

        required_tools_set.insert(node.tool_id.clone());
        if tasks.insert(node.id.clone(), node).is_some() {
            return Err(DagError::Invalid("duplicate task id in task graph".into()));
        }
    }

    // Build adjacency and in-degree maps for deterministic Kahn's topological sort.
    let mut in_degree: BTreeMap<String, usize> = BTreeMap::new();
    let mut dependents: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for id in tasks.keys() {
        in_degree.insert(id.clone(), 0);
        dependents.insert(id.clone(), Vec::new());
    }
    for (id, node) in &tasks {
        for dep in &node.deps {
            if !tasks.contains_key(dep) {
                return Err(DagError::MissingDependency(format!(
                    "task '{id}' depends on unknown task '{dep}'"
                )));
            }
            *in_degree.get_mut(id).unwrap() += 1;
            dependents.get_mut(dep).unwrap().push(id.clone());
        }
    }

    let mut ready: BTreeSet<String> = in_degree
        .iter()
        .filter_map(|(id, &deg)| if deg == 0 { Some(id.clone()) } else { None })
        .collect();
    let mut order = Vec::with_capacity(tasks.len());

    while let Some(next) = ready.pop_first() {
        order.push(next.clone());
        if let Some(children) = dependents.get(&next) {
            for child in children {
                let deg = in_degree.get_mut(child).unwrap();
                *deg -= 1;
                if *deg == 0 {
                    ready.insert(child.clone());
                }
            }
        }
    }

    if order.len() != tasks.len() {
        return Err(DagError::Cycle(
            "task graph contains a dependency cycle".into(),
        ));
    }

    #[derive(Serialize)]
    struct CanonicalGraph<'a> {
        format: &'static str,
        graph_id: &'a str,
        order: &'a [String],
        tasks: &'a BTreeMap<String, TaskNode>,
    }
    let encoded = serde_json::to_string(&CanonicalGraph {
        format: TASK_DAG_FORMAT,
        graph_id: &graph.graph_id,
        order: &order,
        tasks: &tasks,
    })
    .map_err(|e| DagError::Invalid(format!("serialize canonical graph: {e}")))?;
    let graph_digest = content_digest(&encoded);

    Ok(TaskPlan {
        format: TASK_DAG_FORMAT.to_string(),
        graph_id: graph.graph_id,
        graph_digest,
        order,
        required_tools: required_tools_set.into_iter().collect(),
        tasks,
    })
}

/// Compute a content-addressed cache key for one task execution from its
/// canonical node definition, pinned tool digest, hashed input files, and
/// dependency output digests.
pub fn compute_task_cache_key(
    node: &TaskNode,
    tool_pin_digest: &str,
    input_digests: &BTreeMap<String, String>,
    dep_output_digests: &BTreeMap<String, BTreeMap<String, String>>,
) -> Result<String, DagError> {
    if !is_valid_digest(tool_pin_digest) {
        return Err(DagError::Invalid(format!(
            "invalid tool pin digest: {tool_pin_digest}"
        )));
    }
    #[derive(Serialize)]
    struct CacheKeyPayload<'a> {
        node: &'a TaskNode,
        tool_pin_digest: &'a str,
        inputs: &'a BTreeMap<String, String>,
        dep_outputs: &'a BTreeMap<String, BTreeMap<String, String>>,
    }
    let encoded = serde_json::to_string(&CacheKeyPayload {
        node,
        tool_pin_digest,
        inputs: input_digests,
        dep_outputs: dep_output_digests,
    })
    .map_err(|e| DagError::Invalid(format!("serialize cache key: {e}")))?;
    Ok(bytes_digest(encoded.as_bytes()))
}

/// Verifiable execution receipt for one task node.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TaskReceipt {
    pub task_id: String,
    pub tool_id: String,
    pub tool_pin_digest: String,
    pub cache_key: String,
    pub cache_hit: bool,
    pub exit_code: i32,
    pub stdout_sha256: String,
    pub stderr_sha256: String,
    pub outputs: BTreeMap<String, String>,
    pub cancelled: bool,
}

/// Verifiable provenance receipt for a complete DAG execution.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DagReceipt {
    pub format: String,
    pub graph_id: String,
    pub graph_digest: String,
    pub planner_sha256: String,
    pub workspace_digest: String,
    pub js_runtime: String,
    pub tasks: Vec<TaskReceipt>,
    pub receipt_digest: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DagReceiptPayload<'a> {
    format: &'static str,
    graph_id: &'a str,
    graph_digest: &'a str,
    planner_sha256: &'a str,
    workspace_digest: &'a str,
    js_runtime: &'a str,
    tasks: &'a [TaskReceipt],
}

/// Construct and sign (content-hash) a `DagReceipt`.
pub fn create_dag_receipt(
    plan: &TaskPlan,
    planner_sha256: String,
    workspace_digest: String,
    js_runtime: String,
    tasks: Vec<TaskReceipt>,
) -> Result<DagReceipt, DagError> {
    if !is_valid_digest(&planner_sha256) || !is_valid_digest(&workspace_digest) {
        return Err(DagError::ReceiptMismatch(
            "planner_sha256 and workspace_digest must be valid sha256 digests".into(),
        ));
    }
    let payload = DagReceiptPayload {
        format: DAG_RECEIPT_FORMAT,
        graph_id: &plan.graph_id,
        graph_digest: &plan.graph_digest,
        planner_sha256: &planner_sha256,
        workspace_digest: &workspace_digest,
        js_runtime: &js_runtime,
        tasks: &tasks,
    };
    let encoded = serde_json::to_string(&payload)
        .map_err(|e| DagError::ReceiptMismatch(format!("serialize receipt: {e}")))?;
    let receipt_digest = content_digest(&encoded);
    let receipt = DagReceipt {
        format: DAG_RECEIPT_FORMAT.to_string(),
        graph_id: plan.graph_id.clone(),
        graph_digest: plan.graph_digest.clone(),
        planner_sha256,
        workspace_digest,
        js_runtime,
        tasks,
        receipt_digest,
    };
    verify_dag_receipt(&receipt, plan)?;
    Ok(receipt)
}

/// Verify a `DagReceipt` against its `TaskPlan` (checks format, digests,
/// task ordering, declared output completeness, and canonical `receipt_digest`).
pub fn verify_dag_receipt(receipt: &DagReceipt, plan: &TaskPlan) -> Result<(), DagError> {
    // Plan JSON is also external input. Never trust order, paths, map keys or
    // a caller-supplied graphDigest without rebuilding the canonical plan.
    let canonical = plan_dag(TaskGraph {
        format: plan.format.clone(),
        graph_id: plan.graph_id.clone(),
        tasks: plan.tasks.values().cloned().collect(),
    })?;
    if &canonical != plan {
        return Err(DagError::ReceiptMismatch("noncanonical plan".into()));
    }
    if receipt.format != DAG_RECEIPT_FORMAT {
        return Err(DagError::ReceiptMismatch(format!(
            "unsupported receipt format: {}",
            receipt.format
        )));
    }
    if receipt.graph_id != plan.graph_id || receipt.graph_digest != plan.graph_digest {
        return Err(DagError::ReceiptMismatch(
            "receipt graph identity or digest does not match plan".into(),
        ));
    }
    if !is_valid_digest(&receipt.planner_sha256) || !is_valid_digest(&receipt.workspace_digest) {
        return Err(DagError::ReceiptMismatch(
            "invalid planner or workspace digest in receipt".into(),
        ));
    }
    let payload = DagReceiptPayload {
        format: DAG_RECEIPT_FORMAT,
        graph_id: &receipt.graph_id,
        graph_digest: &receipt.graph_digest,
        planner_sha256: &receipt.planner_sha256,
        workspace_digest: &receipt.workspace_digest,
        js_runtime: &receipt.js_runtime,
        tasks: &receipt.tasks,
    };
    let encoded = serde_json::to_string(&payload)
        .map_err(|e| DagError::ReceiptMismatch(format!("serialize receipt: {e}")))?;
    let expected = content_digest(&encoded);
    if expected != receipt.receipt_digest {
        return Err(DagError::ReceiptMismatch(format!(
            "receipt digest mismatch: expected {expected}, got {}",
            receipt.receipt_digest
        )));
    }
    if receipt.tasks.len() != plan.order.len() {
        return Err(DagError::ReceiptMismatch(format!(
            "receipt task count {} does not match plan {}",
            receipt.tasks.len(),
            plan.order.len()
        )));
    }
    for (task_rcpt, expected_id) in receipt.tasks.iter().zip(plan.order.iter()) {
        if &task_rcpt.task_id != expected_id {
            return Err(DagError::ReceiptMismatch(format!(
                "receipt task '{}' out of plan order (expected '{expected_id}')",
                task_rcpt.task_id
            )));
        }
        let node = &plan.tasks[expected_id];
        if task_rcpt.tool_id != node.tool_id {
            return Err(DagError::ReceiptMismatch(format!(
                "receipt tool '{}' does not match plan tool '{}'",
                task_rcpt.tool_id, node.tool_id
            )));
        }
        if !is_valid_digest(&task_rcpt.tool_pin_digest)
            || !is_valid_digest(&task_rcpt.cache_key)
            || !is_valid_digest(&task_rcpt.stdout_sha256)
            || !is_valid_digest(&task_rcpt.stderr_sha256)
        {
            return Err(DagError::ReceiptMismatch(format!(
                "invalid SHA-256 digest in task receipt '{}'",
                task_rcpt.task_id
            )));
        }
        if task_rcpt.cancelled || task_rcpt.exit_code != 0 {
            if !task_rcpt.outputs.is_empty() {
                return Err(DagError::ReceiptMismatch(
                    "unsuccessful task claims outputs".into(),
                ));
            }
        } else {
            if task_rcpt.outputs.len() != node.outputs.len() {
                return Err(DagError::ReceiptMismatch(format!(
                    "task '{}' output count mismatch",
                    task_rcpt.task_id
                )));
            }
            for declared in &node.outputs {
                let Some(digest) = task_rcpt.outputs.get(declared) else {
                    return Err(DagError::ReceiptMismatch(format!(
                        "task '{}' missing declared output '{declared}'",
                        task_rcpt.task_id
                    )));
                };
                if !is_valid_digest(digest) {
                    return Err(DagError::ReceiptMismatch(format!(
                        "task '{}' output '{declared}' has invalid digest",
                        task_rcpt.task_id
                    )));
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node(id: &str, deps: &[&str], outputs: &[&str]) -> TaskNode {
        TaskNode {
            id: id.into(),
            description: format!("task {id}"),
            tool_id: "cargo".into(),
            args: vec!["--version".into()],
            working_dir: ".".into(),
            deps: deps.iter().map(|s| (*s).into()).collect(),
            inputs: vec!["Cargo.toml".into()],
            outputs: outputs.iter().map(|s| (*s).into()).collect(),
            network_allowed: false,
        }
    }

    #[test]
    fn deterministic_topological_order_and_cycle_rejection() {
        let g1 = TaskGraph {
            format: TASK_DAG_FORMAT.into(),
            graph_id: "repo-dogfood".into(),
            tasks: vec![
                node("ts-check", &["rust-core"], &["out/ts.json"]),
                node("rust-core", &[], &["out/rust.json"]),
            ],
        };
        let g2 = TaskGraph {
            format: TASK_DAG_FORMAT.into(),
            graph_id: "repo-dogfood".into(),
            tasks: vec![
                node("rust-core", &[], &["out/rust.json"]),
                node("ts-check", &["rust-core"], &["out/ts.json"]),
            ],
        };
        let p1 = plan_dag(g1).unwrap();
        let p2 = plan_dag(g2).unwrap();
        assert_eq!(p1.order, vec!["rust-core", "ts-check"]);
        assert_eq!(p1.graph_digest, p2.graph_digest);

        let cyclic = TaskGraph {
            format: TASK_DAG_FORMAT.into(),
            graph_id: "cyclic".into(),
            tasks: vec![node("a", &["b"], &["out/a"]), node("b", &["a"], &["out/b"])],
        };
        assert!(matches!(plan_dag(cyclic), Err(DagError::Cycle(_))));
    }

    #[test]
    fn cache_key_changes_when_input_digest_mutates() {
        let n = node("rust-core", &[], &["out/rust.json"]);
        let pin = bytes_digest(b"pin");
        let mut inputs1 = BTreeMap::new();
        inputs1.insert("Cargo.toml".into(), bytes_digest(b"v1"));
        let mut inputs2 = BTreeMap::new();
        inputs2.insert("Cargo.toml".into(), bytes_digest(b"v2"));
        let k1 = compute_task_cache_key(&n, &pin, &inputs1, &BTreeMap::new()).unwrap();
        let k2 = compute_task_cache_key(&n, &pin, &inputs2, &BTreeMap::new()).unwrap();
        assert_ne!(k1, k2);
        let mut altered = n.clone();
        altered.outputs.push("out/extra.json".into());
        assert_ne!(
            k1,
            compute_task_cache_key(&altered, &pin, &inputs1, &BTreeMap::new()).unwrap()
        );
        let mut altered = n;
        altered.network_allowed = !altered.network_allowed;
        assert_ne!(
            k1,
            compute_task_cache_key(&altered, &pin, &inputs1, &BTreeMap::new()).unwrap()
        );
    }

    #[test]
    fn receipt_verification_detects_tampering() {
        let plan = plan_dag(TaskGraph {
            format: TASK_DAG_FORMAT.into(),
            graph_id: "g1".into(),
            tasks: vec![node("rust-core", &[], &["out/rust.json"])],
        })
        .unwrap();
        let mut outputs = BTreeMap::new();
        outputs.insert("out/rust.json".into(), bytes_digest(b"artifact"));
        let mut rcpt = create_dag_receipt(
            &plan,
            bytes_digest(b"planner"),
            bytes_digest(b"workspace"),
            "bun".into(),
            vec![TaskReceipt {
                task_id: "rust-core".into(),
                tool_id: "cargo".into(),
                tool_pin_digest: bytes_digest(b"pin"),
                cache_key: bytes_digest(b"ck"),
                cache_hit: false,
                exit_code: 0,
                stdout_sha256: bytes_digest(b"out"),
                stderr_sha256: bytes_digest(b""),
                outputs,
                cancelled: false,
            }],
        )
        .unwrap();
        verify_dag_receipt(&rcpt, &plan).unwrap();

        let mut changed_plan = plan.clone();
        changed_plan
            .tasks
            .get_mut("rust-core")
            .unwrap()
            .args
            .push("--changed".into());
        assert!(verify_dag_receipt(&rcpt, &changed_plan).is_err());
        changed_plan.tasks.clear();
        assert!(verify_dag_receipt(&rcpt, &changed_plan).is_err());

        // Tamper with output digest -> fails closed.
        rcpt.tasks[0]
            .outputs
            .insert("out/rust.json".into(), bytes_digest(b"tampered"));
        assert!(matches!(
            verify_dag_receipt(&rcpt, &plan),
            Err(DagError::ReceiptMismatch(_))
        ));
    }
}
