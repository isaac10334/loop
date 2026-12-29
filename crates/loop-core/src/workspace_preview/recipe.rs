//! A recipe selects the output of an authored planner. It cannot name a host
//! executable or add a tool grant. The operator supplies both independently.
use super::{DAG_CHECK, MAX_DOCUMENT, Refusal};
use crate::task_dag::{DagError, TaskGraph, TaskPlan, plan_dag};
use crate::toolchain::validate_identifier;
use crate::workspace::{is_valid_digest, validate_source_path};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

/// A shareable declaration for one planner profile. The exact graph binds the
/// per-node input assignment. The separate input inventory is reviewable before
/// loading the planner and must match the union of all declared roots.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Recipe {
    pub planner_sha256: String,
    pub graph_digest: String,
    pub runtime: String,
    pub inputs: Vec<String>,
}

impl Recipe {
    pub(super) fn validate(&self) -> Result<(), String> {
        let mut paths = BTreeSet::new();
        if !is_valid_digest(&self.planner_sha256)
            || !is_valid_digest(&self.graph_digest)
            || validate_identifier("runtime", &self.runtime).is_err()
            || !(1..=512).contains(&self.inputs.len())
            || self.inputs.iter().any(|input| {
                validate_source_path(input).is_err() || !paths.insert(input.to_ascii_lowercase())
            })
        {
            return Err("E_TASK_RECIPE: expected exact digests, runtime and 1..512 distinct portable inputs".into());
        }
        Ok(())
    }

    /// Check the operator's independent selection before loading any planner.
    pub fn check_request(&self, planner_sha256: &str, runtime: &str) -> Result<(), String> {
        self.validate()?;
        if planner_sha256 != self.planner_sha256 || runtime != self.runtime {
            return Err("E_TASK_RECIPE: planner or runtime differs from the catalog".into());
        }
        Ok(())
    }
}

/// The graph envelope is bounded identically in capture and native review.
/// This includes JSON escaping and the optional runtime selector.
pub fn encode_check_graph(
    graph: &TaskGraph,
    planner_sha256: &str,
    runtime: Option<&str>,
) -> Result<String, Refusal> {
    let mut envelope = serde_json::json!({
        "provider": DAG_CHECK, "planner": planner_sha256, "graph": graph,
    });
    if let Some(runtime) = runtime {
        envelope["runtime"] = runtime.into();
    }
    let document = envelope.to_string();
    if document.len() > MAX_DOCUMENT {
        return Err(Refusal::Limit);
    }
    Ok(document)
}

/// Shared by the workspace Component and the execution host. Check the raw
/// declarations before DAG normalization and before any declared input I/O.
pub fn plan_check_graph(
    graph: TaskGraph,
    planner_sha256: &str,
    runtime: Option<&str>,
    recipe: Option<&Recipe>,
) -> Result<TaskPlan, Refusal> {
    if !is_valid_digest(planner_sha256)
        || graph
            .tasks
            .iter()
            .any(|task| task.inputs.iter().collect::<BTreeSet<_>>().len() != task.inputs.len())
    {
        return Err(Refusal::InvalidGraph);
    }
    if let Some(pin) = recipe {
        pin.check_request(planner_sha256, runtime.ok_or(Refusal::WrongProvider)?)
            .map_err(|_| Refusal::WrongProvider)?;
        encode_check_graph(&graph, planner_sha256, runtime)?;
    }
    let plan = plan_dag(graph).map_err(|err| match err {
        DagError::Cycle(_) => Refusal::Cycle,
        _ => Refusal::InvalidGraph,
    })?;
    if plan.tasks.values().any(|task| task.network_allowed) {
        return Err(Refusal::MissingCapability);
    }
    if let Some(pin) = recipe {
        let observed: BTreeSet<_> = plan.tasks.values().flat_map(|t| &t.inputs).collect();
        if observed != pin.inputs.iter().collect() {
            return Err(Refusal::IncompleteSelection);
        }
        if plan.graph_digest != pin.graph_digest {
            return Err(Refusal::StaleRevision);
        }
    }
    Ok(plan)
}
