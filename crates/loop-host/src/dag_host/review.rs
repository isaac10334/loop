//! Review declared files without granting permission to run a task.
use super::*;
// Keep the planner context independent of its output. Only an explicitly
// pinned run uses this stronger identity in the receipt's workspaceDigest.
pub(super) fn inputs_digest(
    plan: &TaskPlan,
    planner: &str,
    runtime: &str,
    root: &str,
    inputs: &Snapshots,
) -> Result<String> {
    Ok(bytes_digest(&serde_json::to_vec(&(
        "loop-declared-inputs-v1",
        current_platform(),
        runtime,
        planner,
        &plan.graph_digest,
        root,
        inputs,
    ))?))
}

pub type Coverage = BTreeMap<String, Vec<String>>;

// Match observed files, not directory prefixes. A deleted path or an empty
// directory cannot silently pass as a covered source file.
pub(super) fn coverage(inputs: &Snapshots, changed: &[String]) -> Result<Coverage> {
    ensure!(
        changed.len() <= 128,
        "E_DAG_SCOPE: expected at most 128 files"
    );
    let mut result = Coverage::new();
    for path in changed {
        ensure!(
            loop_core::workspace::validate_source_path(path).is_ok(),
            "E_DAG_SCOPE: expected a portable relative file path"
        );
        let direct = inputs
            .iter()
            .filter(|(_, files)| files.get(path).is_some_and(|hash| hash != "directory"))
            .map(|(id, _)| id.clone())
            .collect();
        ensure!(
            result.insert(path.clone(), direct).is_none(),
            "E_DAG_SCOPE: duplicate file {path}"
        );
    }
    let missing: Vec<_> = result
        .iter()
        .filter(|(_, ids)| ids.is_empty())
        .map(|(path, _)| path.as_str())
        .collect();
    ensure!(
        missing.is_empty(),
        "E_DAG_UNCOVERED: not in declared input files: {}; widen the checks",
        missing.join(", ")
    );
    Ok(result)
}

pub(super) fn check_current_inputs(
    receipt: &DagReceipt,
    plan: &TaskPlan,
    workspace: &Path,
    changed: &[String],
) -> Result<Coverage> {
    // Validate all paths via the canonical plan before reading any of them.
    verify_dag_outputs(receipt, plan, workspace)?;
    let inputs = snapshot_plan(workspace, plan)?;
    let digest = inputs_digest(
        plan,
        &receipt.planner_sha256,
        &receipt.js_runtime,
        &compute_workspace_root_digest(workspace)?,
        &inputs,
    )?;
    ensure!(
        digest == receipt.workspace_digest,
        "E_DAG_STALE_INPUT: declared inputs changed or receipt lacks --expect-inputs"
    );
    coverage(&inputs, changed)
}

/// Shared by the explicit DAG verifier and the read-only task browser.
pub fn verify_records(
    plan: &[u8],
    receipt: &[u8],
    workspace: &Path,
    current_inputs: bool,
    changed: &[String],
) -> Result<serde_json::Value> {
    let plan: TaskPlan = serde_json::from_slice(plan).context("E_DAG_PLAN: invalid plan")?;
    let receipt: DagReceipt =
        serde_json::from_slice(receipt).context("E_DAG_RECEIPT: invalid receipt")?;
    let covered = if current_inputs {
        check_current_inputs(&receipt, &plan, workspace, changed)?
    } else {
        ensure!(changed.is_empty(), "E_DAG_SCOPE: require --current-inputs");
        verify_dag_outputs(&receipt, &plan, workspace)?;
        Coverage::new()
    };
    let mut out = serde_json::json!({
        "verified": true,
        "graphDigest": receipt.graph_digest,
        "receiptDigest": receipt.receipt_digest,
        "tasks": receipt.tasks.len(),
    });
    if current_inputs {
        out["inputsDigest"] = receipt.workspace_digest.into();
    }
    if !covered.is_empty() {
        out["declaredBy"] = serde_json::to_value(covered)?;
    }
    Ok(out)
}

/// Compute the exact declared-input identity and changed-file owners for review.
pub fn review_inputs(
    workspace: &Path,
    plan: &TaskPlan,
    planner: &str,
    runtime: &str,
    root: &str,
    changed: &[String],
) -> Result<(String, Coverage)> {
    let inputs = snapshot_plan(workspace, plan)?;
    Ok((
        inputs_digest(plan, planner, runtime, root, &inputs)?,
        coverage(&inputs, changed)?,
    ))
}

/// Run the reviewed graph only if its declared files and workspace still match.
/// The established executor checks the same snapshot again around every task.
#[allow(clippy::too_many_arguments)]
pub fn execute_with_review(
    plan: &TaskPlan,
    planner_sha256: &str,
    workspace_digest: &str,
    js_runtime: &str,
    workspace: &Path,
    review: Option<(&str, &[String])>,
    manifest: &ToolchainManifest,
    approvals: &ApprovalPolicy,
    grant: &ExecutionGrant,
    exec_ctx: &dyn ExecutionContext,
    cancel: &CancellationToken,
) -> Result<DagReceipt> {
    let Some((expected, changed)) = review else {
        return execute_checked(
            plan,
            planner_sha256,
            workspace_digest,
            js_runtime,
            workspace,
            manifest,
            approvals,
            grant,
            exec_ctx,
            cancel,
            None,
        );
    };
    let initial = snapshot_plan(workspace, plan)?;
    coverage(&initial, changed)?;
    ensure!(
        inputs_digest(plan, planner_sha256, js_runtime, workspace_digest, &initial)? == expected
            && compute_workspace_root_digest(workspace)? == workspace_digest,
        "E_DAG_STALE_INPUT: reviewed inputs changed; plan again"
    );

    let receipt = execute_checked(
        plan,
        planner_sha256,
        expected,
        js_runtime,
        workspace,
        manifest,
        approvals,
        grant,
        exec_ctx,
        cancel,
        Some(&initial),
    )?;
    ensure!(
        compute_workspace_root_digest(workspace)? == workspace_digest,
        "E_DAG_STALE_INPUT: workspace root changed during execution"
    );
    Ok(receipt)
}
