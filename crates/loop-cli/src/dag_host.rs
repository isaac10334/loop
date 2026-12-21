//! Native code-defined Task DAG executor (`loop plan`, `loop dag run`, `loop dag verify`).
//!
//! Runs a sandboxed Wasm Component planner (`TaskPlannerComponent`), validates
//! and topologically orders the returned `TaskGraph` via `loop_core::task_dag`,
//! leases every tool through `HostExecutionContext` (exact pin + approval +
//! OCap grant + SHA-256 verification), reruns native checks even offline,
//! supports cancellation with joined cleanup, and emits/verifies `DagReceipt`s.

use crate::toolchain_host::{
    HermeticFixtureToolchainProvider, HostExecutionContext, ProtoCliToolchainProvider, file_sha256,
    load_approvals, load_manifest,
};
use anyhow::{Context, Result, bail, ensure};
use clap::{Args, Subcommand};
use loop_core::task_dag::{
    CancellationToken, DagReceipt, TaskPlan, TaskReceipt, WorkspaceContext, compute_task_cache_key,
    create_dag_receipt, plan_dag, verify_dag_receipt,
};
use loop_core::toolchain::{
    ApprovalPolicy, ExecRequest, ExecutionContext, ExecutionGrant, ExecutionMode,
    ToolchainManifest, ToolchainRegistry, bytes_digest,
};
use loop_host::task_dag::TaskPlannerComponent;
pub(crate) mod check;
mod snapshot;
pub(crate) use snapshot::hash_task_inputs;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

/// CLI options for `loop plan`.
#[derive(Args)]
pub struct PlanOptions {
    /// Path to compiled Wasm Component implementing `world task-planner`.
    #[arg(long)]
    pub planner: PathBuf,
    /// Optional expected `sha256:<64 hex>` digest of the planner Wasm Component.
    #[arg(long)]
    pub planner_sha256: Option<String>,
    /// Workspace root directory.
    #[arg(long, default_value = ".")]
    pub workspace: PathBuf,
    /// Workspace name passed into `WorkspaceContext`.
    #[arg(long, default_value = "loop")]
    pub workspace_name: String,
    /// Runtime/PM-agnostic JS profile (repo planner: `bun`, `node` or `node-pnpm`).
    #[arg(long, default_value = "bun")]
    pub js_runtime: String,
    /// Include a digest of the planner, graph, runtime, platform and declared input trees.
    #[arg(long)]
    pub inputs: bool,
    /// Require this workspace-relative file in the input snapshot. Repeat for each change.
    #[arg(long, requires = "inputs")]
    pub changed: Vec<String>,
    /// Optional output path to save the deterministic plan JSON.
    #[arg(long)]
    pub out: Option<PathBuf>,
    #[arg(long)]
    pub json: bool,
}

/// CLI options for `loop dag`.
#[derive(Args)]
pub struct DagOptions {
    #[command(subcommand)]
    pub command: DagCommand,
}

#[derive(Args)]
pub struct DagRunOptions {
    #[arg(long)]
    pub planner: PathBuf,
    #[arg(long)]
    pub planner_sha256: Option<String>,
    #[arg(long, default_value = ".loop/toolchains.json")]
    pub manifest: PathBuf,
    #[arg(long, default_value = ".")]
    pub workspace: PathBuf,
    #[arg(long, default_value = "loop")]
    pub workspace_name: String,
    #[arg(long, default_value = ".loop/cache")]
    pub cache_dir: PathBuf,
    #[arg(long)]
    pub fixture_dir: Option<PathBuf>,
    #[arg(long)]
    pub proto_bin: Option<PathBuf>,
    #[arg(long)]
    pub proto_sha256: Option<String>,
    #[arg(long, default_value = "bun")]
    pub js_runtime: String,
    #[arg(long)]
    pub offline: bool,
    /// Require the inputsDigest from `loop plan --inputs` before leasing tools.
    #[arg(long)]
    pub expect_inputs: Option<String>,
    /// Require each changed file in the reviewed input snapshot before leasing tools.
    #[arg(long, requires = "expect_inputs")]
    pub changed: Vec<String>,
    #[arg(long)]
    pub plan_out: Option<PathBuf>,
    #[arg(long)]
    pub receipt_out: Option<PathBuf>,
    #[arg(long)]
    pub json: bool,
}

#[derive(Subcommand)]
pub enum DagCommand {
    /// Execute a code-defined Wasm Component Task DAG via capability-leased toolchains.
    Run(Box<DagRunOptions>),
    /// Verify a `DagReceipt` against its `TaskPlan` and verify every emitted output file on disk.
    Verify {
        #[arg(long)]
        plan: PathBuf,
        #[arg(long)]
        receipt: PathBuf,
        /// Also require a receipt bound with --expect-inputs and unchanged declared inputs.
        #[arg(long)]
        current_inputs: bool,
        /// Require each changed file in the verified snapshot. Repeat for each change.
        #[arg(long, requires = "current_inputs")]
        changed: Vec<String>,
        #[arg(long, default_value = ".")]
        workspace: PathBuf,
        #[arg(long)]
        json: bool,
    },
}

/// Detect canonical platform string for `WorkspaceContext`.
pub fn current_platform() -> &'static str {
    if cfg!(windows) {
        "windows-x86_64"
    } else if cfg!(target_os = "macos") {
        "macos-aarch64"
    } else {
        "linux-x86_64"
    }
}

/// Compute a deterministic workspace root digest from `workspace_name` + optional
/// root files (`Cargo.toml`, `package.json`, or sorted top-level entries).
pub fn compute_workspace_root_digest(workspace: &Path) -> Result<String> {
    let mut summary = BTreeMap::new();
    for probe in ["Cargo.toml", "Cargo.lock", "package.json"] {
        let p = workspace.join(probe);
        if p.is_file() {
            let bytes = fs::read(&p)?;
            summary.insert(probe.to_string(), bytes_digest(&bytes));
        }
    }
    let encoded = serde_json::to_string(&summary)?;
    Ok(bytes_digest(encoded.as_bytes()))
}

/// Compile (and optionally SHA-256 verify) a planner Wasm Component and run
/// `plan(ctx)` + `loop_core::task_dag::plan_dag`.
pub fn load_and_plan(
    planner_path: &Path,
    expected_sha256: Option<&str>,
    ctx: &WorkspaceContext,
) -> Result<(String, TaskPlan)> {
    let bytes = fs::read(planner_path).with_context(|| {
        format!(
            "failed to read planner component {}",
            planner_path.display()
        )
    })?;
    let component = match expected_sha256 {
        Some(expected) => TaskPlannerComponent::compile_verified(&bytes, expected)?,
        None => TaskPlannerComponent::compile(&bytes)?,
    };
    let planner_sha256 = component.sha256().to_string();
    let graph = component.plan(ctx)?;
    let plan = plan_dag(graph)?;
    Ok((planner_sha256, plan))
}

type Inputs<'a> = BTreeMap<&'a String, BTreeMap<String, String>>;

fn snapshot_inputs<'a>(workspace: &Path, plan: &'a TaskPlan) -> Result<Inputs<'a>> {
    plan.tasks
        .iter()
        .map(|(id, node)| Ok((id, hash_task_inputs(workspace, &node.inputs)?)))
        .collect()
}

// Keep the planner context independent of its output. Only an explicitly
// pinned run uses this stronger identity in the receipt's workspaceDigest.
fn inputs_digest(
    plan: &TaskPlan,
    planner: &str,
    runtime: &str,
    root: &str,
    inputs: &Inputs<'_>,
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

type Coverage = BTreeMap<String, Vec<String>>;

// Match observed files, not directory prefixes. A deleted path or an empty
// directory cannot silently pass as a covered source file.
fn coverage(inputs: &Inputs<'_>, changed: &[String]) -> Result<Coverage> {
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
            .map(|(id, _)| (*id).clone())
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

fn check_current_inputs(
    receipt: &DagReceipt,
    plan: &TaskPlan,
    workspace: &Path,
    changed: &[String],
) -> Result<Coverage> {
    // Validate all paths via the canonical plan before reading any of them.
    verify_dag_outputs(receipt, plan, workspace)?;
    let inputs = snapshot_inputs(workspace, plan)?;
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
pub(crate) fn verify_records(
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

/// Core DAG runner taking an explicit `ExecutionContext`, `ExecutionGrant`,
/// `ApprovalPolicy`, and `CancellationToken` (reused by CLI, tests, and PR 3
/// derived workspace views).
#[allow(clippy::too_many_arguments)]
pub fn execute_dag_plan(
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
    let mut task_receipts = Vec::with_capacity(plan.order.len());
    let mut outputs_by_task: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();

    // Freeze all declared inputs before the first action. An earlier node
    // must not replace a later node's inputs after the user inspected them.
    let initial = if cancel.is_cancelled() {
        BTreeMap::new()
    } else {
        snapshot_inputs(workspace, plan)?
    };
    let expect_inputs = review.map(|(digest, _)| digest);
    if let Some((expected, changed)) = review {
        coverage(&initial, changed)?;
        ensure!(
            inputs_digest(plan, planner_sha256, js_runtime, workspace_digest, &initial)?
                == expected
                && compute_workspace_root_digest(workspace)? == workspace_digest,
            "E_DAG_STALE_INPUT: reviewed inputs changed; plan again"
        );
    }
    for task_id in &plan.order {
        let node = &plan.tasks[task_id];
        let Some(pin) = manifest.tools.get(&node.tool_id) else {
            bail!(
                "E_TOOLCHAIN_INVALID_PIN: task '{}' requires tool '{}' which is not pinned in toolchain manifest",
                task_id,
                node.tool_id
            );
        };
        let pin_digest = pin.pin_digest()?;

        // Cooperative cancellation with joined cleanup: stop before starting next task.
        if cancel.is_cancelled() {
            let empty_sha = bytes_digest(b"");
            task_receipts.push(TaskReceipt {
                task_id: task_id.clone(),
                tool_id: node.tool_id.clone(),
                tool_pin_digest: pin_digest,
                cache_key: bytes_digest(format!("cancelled:{task_id}").as_bytes()),
                cache_hit: false,
                exit_code: -1,
                stdout_sha256: empty_sha.clone(),
                stderr_sha256: empty_sha,
                outputs: BTreeMap::new(),
                cancelled: true,
            });
            continue;
        }

        // 1. Lease tool via ExecutionContext (enforces approval, grant, offline, SHA-256).
        let lease = exec_ctx.lease_tool(pin, grant, approvals)?;

        // 2. Hash declared inputs + dependency outputs to compute content-addressed cache key.
        let input_digests = &initial[task_id];
        ensure!(
            &hash_task_inputs(workspace, &node.inputs)? == input_digests,
            "E_DAG_STALE_INPUT: inputs changed before task '{task_id}'; run again"
        );
        let mut dep_outputs = BTreeMap::new();
        for dep in &node.deps {
            if let Some(outs) = outputs_by_task.get(dep) {
                dep_outputs.insert(dep.clone(), outs.clone());
            }
        }
        // Native execution is not hermetic. A prior receipt proves neither a
        // complete read set nor a fresh test run. Reuse tools, not outcomes.
        // 4. Execute leased tool directly (no shell, no ambient PATH).
        let task_work_dir = if node.working_dir == "." {
            workspace.to_path_buf()
        } else {
            workspace.join(&node.working_dir)
        };
        let mut env = BTreeMap::new();
        // Forward essential Cargo/Rustup/Home vars when running native build tools
        // while keeping PATH strictly absent unless explicitly scoped to tool dir.
        for key in [
            "CARGO_HOME",
            "RUSTUP_HOME",
            "HOME",
            "USERPROFILE",
            "LOCALAPPDATA",
        ] {
            if let Some(val) = std::env::var_os(key) {
                env.insert(key.to_string(), val.to_string_lossy().into_owned());
            }
        }
        if let Some(parent) = Path::new(&lease.location).parent() {
            env.insert("PATH".to_string(), parent.to_string_lossy().into_owned());
        }

        if node.tool_id == "cargo" {
            if !node.network_allowed || grant.mode() == ExecutionMode::Offline {
                env.insert("CARGO_NET_OFFLINE".into(), "true".into());
            }
            // rustc locates the installed MSVC linker for host build scripts via
            // Visual Studio setup, not the user's PATH. This is a host prerequisite.
            #[cfg(windows)]
            for key in ["ProgramData", "ProgramFiles(x86)", "ProgramFiles"] {
                if let Ok(value) = std::env::var(key) {
                    env.insert(key.into(), value);
                }
            }
        }
        let action = compute_task_cache_key(node, &lease.pin_digest, input_digests, &dep_outputs)?;
        let cache_key = bytes_digest(&serde_json::to_vec(&(
            "native-check-v2",
            planner_sha256,
            current_platform(),
            &env,
            action,
        ))?);
        // Only out/<task>.json is a host-owned check receipt. Other outputs
        // must be produced into a vacant path by the declared action.
        for rel in &node.outputs {
            let path = snapshot::checked_output(workspace, rel)?;
            if path.exists() {
                ensure!(
                    rel == &format!("out/{task_id}.json") && is_check_receipt(&path, task_id)?,
                    "E_DAG_OUTPUT_OCCUPIED: {rel}; preserve it and use a fresh output root"
                );
            }
        }
        let exec_res = exec_ctx.execute(
            &lease,
            grant,
            &ExecRequest {
                tool_id: node.tool_id.clone(),
                args: node.args.clone(),
                working_dir: task_work_dir.to_string_lossy().into_owned(),
                env,
                timeout_ms: 300_000,
                network_allowed: node.network_allowed,
            },
        )?;

        if exec_res.exit_code != 0 {
            bail!(
                "E_DAG_TASK_FAILED: task '{}' (tool '{}') exited with {}: {}",
                task_id,
                node.tool_id,
                exec_res.exit_code,
                exec_res.stderr.trim()
            );
        }

        ensure!(
            &hash_task_inputs(workspace, &node.inputs)? == input_digests,
            "E_DAG_STALE_INPUT: inputs changed during task '{task_id}'; run again"
        );
        // 5. Materialize/verify declared output artifacts and compute exact SHA-256 digests.
        let mut output_digests = BTreeMap::new();
        for rel_out in &node.outputs {
            let out_path = snapshot::checked_output(workspace, rel_out)?;
            if rel_out == &format!("out/{task_id}.json") {
                ensure!(
                    !out_path.exists() || is_check_receipt(&out_path, task_id)?,
                    "E_DAG_OUTPUT_OCCUPIED: {rel_out}"
                );
                if let Some(parent) = out_path.parent() {
                    fs::create_dir_all(parent)?;
                }
                let artifact = serde_json::json!({
                    "format": "loop-task-artifact-v1",
                    "taskId": task_id,
                    "toolId": node.tool_id,
                    "toolPinDigest": lease.pin_digest,
                    "cacheKey": cache_key,
                    "exitCode": exec_res.exit_code,
                    "stdoutSha256": exec_res.stdout_sha256,
                    "stderrSha256": exec_res.stderr_sha256,
                });
                let temp = tempfile::NamedTempFile::new_in(
                    out_path.parent().context("missing output parent")?,
                )?;
                serde_json::to_writer_pretty(temp.as_file(), &artifact)?;
                temp.persist(&out_path)?;
            }
            ensure!(out_path.is_file(), "E_DAG_OUTPUT_MISSING: {rel_out}");
            let sha = file_sha256(&out_path)?;
            output_digests.insert(rel_out.clone(), sha);
        }

        let task_receipt = TaskReceipt {
            task_id: task_id.clone(),
            tool_id: node.tool_id.clone(),
            tool_pin_digest: lease.pin_digest,
            cache_key,
            cache_hit: false,
            exit_code: exec_res.exit_code,
            stdout_sha256: exec_res.stdout_sha256,
            stderr_sha256: exec_res.stderr_sha256,
            outputs: output_digests.clone(),
            cancelled: false,
        };
        outputs_by_task.insert(task_id.clone(), output_digests);
        task_receipts.push(task_receipt);
    }

    for (id, snapshot) in initial {
        ensure!(
            hash_task_inputs(workspace, &plan.tasks[id].inputs)? == snapshot,
            "E_DAG_STALE_INPUT: inputs changed after task '{id}'; run again"
        );
    }
    if expect_inputs.is_some() {
        ensure!(
            compute_workspace_root_digest(workspace)? == workspace_digest,
            "E_DAG_STALE_INPUT: workspace root changed during execution"
        );
    }
    let receipt = create_dag_receipt(
        plan,
        planner_sha256.to_string(),
        expect_inputs.unwrap_or(workspace_digest).to_string(),
        js_runtime.to_string(),
        task_receipts,
    )?;
    Ok(receipt)
}

fn is_check_receipt(path: &Path, id: &str) -> Result<bool> {
    Ok(path.is_file()
        && path.metadata()?.len() < 4096
        && serde_json::from_slice::<serde_json::Value>(&fs::read(path)?).is_ok_and(|v| {
            v.as_object().is_some_and(|fields| fields.len() == 8)
                && v["format"] == "loop-task-artifact-v1"
                && v["taskId"] == id
                && v["toolId"].is_string()
                && v["exitCode"] == 0
                && ["cacheKey", "toolPinDigest", "stdoutSha256", "stderrSha256"]
                    .iter()
                    .all(|key| {
                        v[*key]
                            .as_str()
                            .is_some_and(loop_core::workspace::is_valid_digest)
                    })
        }))
}

/// Verify a `DagReceipt` against its `TaskPlan` AND verify that every emitted
/// artifact file on disk matches its recorded SHA-256 digest byte-for-byte.
pub fn verify_dag_outputs(receipt: &DagReceipt, plan: &TaskPlan, workspace: &Path) -> Result<()> {
    verify_dag_receipt(receipt, plan)?;
    for task in &receipt.tasks {
        ensure!(
            !task.cancelled && task.exit_code == 0,
            "E_DAG_INCOMPLETE: {}",
            task.task_id
        );
        for (rel_out, expected_sha) in &task.outputs {
            let path = snapshot::checked_output(workspace, rel_out)?;
            ensure!(
                path.is_file(),
                "E_DAG_OUTPUT_MISSING: declared artifact '{}' missing at {}",
                rel_out,
                path.display()
            );
            let actual_sha = file_sha256(&path)?;
            ensure!(
                &actual_sha == expected_sha,
                "E_DAG_OUTPUT_TAMPERED: artifact '{}' SHA-256 mismatch (expected {}, got {})",
                rel_out,
                expected_sha,
                actual_sha
            );
        }
    }
    Ok(())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Preview {
    planner_sha256: String,
    workspace_digest: String,
    js_runtime: String,
    plan: TaskPlan,
    #[serde(skip_serializing_if = "Option::is_none")]
    inputs_digest: Option<String>,
    #[serde(skip_serializing_if = "Coverage::is_empty")]
    declared_by: Coverage,
}

fn preview(options: &PlanOptions) -> Result<Preview> {
    let workspace = options
        .workspace
        .canonicalize()
        .unwrap_or_else(|_| options.workspace.clone());
    let root_digest = compute_workspace_root_digest(&workspace)?;
    let ctx = WorkspaceContext {
        workspace_name: options.workspace_name.clone(),
        root_digest: root_digest.clone(),
        platform: current_platform().to_string(),
        js_runtime: options.js_runtime.clone(),
    };
    let (planner_sha256, plan) =
        load_and_plan(&options.planner, options.planner_sha256.as_deref(), &ctx)?;
    let (inputs_digest, declared_by) = if options.inputs {
        let inputs = snapshot_inputs(&workspace, &plan)?;
        (
            Some(inputs_digest(
                &plan,
                &planner_sha256,
                &options.js_runtime,
                &root_digest,
                &inputs,
            )?),
            coverage(&inputs, &options.changed)?,
        )
    } else {
        (None, Coverage::new())
    };
    Ok(Preview {
        planner_sha256,
        workspace_digest: root_digest,
        js_runtime: options.js_runtime.clone(),
        plan,
        inputs_digest,
        declared_by,
    })
}

/// Execute `loop plan ...`.
pub fn execute_plan(options: PlanOptions) -> Result<()> {
    let out = preview(&options)?;
    if let Some(out_path) = &options.out {
        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(out_path, serde_json::to_string_pretty(&out.plan)?)?;
    }
    if options.json {
        println!("{}", serde_json::to_string(&out)?);
    } else {
        println!("{}", serde_json::to_string_pretty(&out)?);
    }
    Ok(())
}

/// Execute `loop dag ...`.
pub fn execute_dag(options: DagOptions) -> Result<()> {
    match options.command {
        DagCommand::Run(run) => {
            let DagRunOptions {
                planner,
                planner_sha256,
                manifest,
                workspace,
                workspace_name,
                cache_dir,
                fixture_dir,
                proto_bin,
                proto_sha256,
                js_runtime,
                offline,
                expect_inputs,
                changed,
                plan_out,
                receipt_out,
                json,
            } = *run;
            let workspace = workspace.canonicalize().unwrap_or(workspace);
            let root_digest = compute_workspace_root_digest(&workspace)?;
            let ctx = WorkspaceContext {
                workspace_name,
                root_digest: root_digest.clone(),
                platform: current_platform().to_string(),
                js_runtime: js_runtime.clone(),
            };
            let (actual_planner_sha, plan) =
                load_and_plan(&planner, planner_sha256.as_deref(), &ctx)?;
            // Preserve the old diagnostic plan on unpinned failures. A stale
            // pinned attempt must not overwrite the independently reviewed plan.
            let save_plan = || -> Result<()> {
                if let Some(p_out) = &plan_out {
                    if let Some(parent) = p_out.parent() {
                        fs::create_dir_all(parent)?;
                    }
                    fs::write(p_out, serde_json::to_string_pretty(&plan)?)?;
                }
                Ok(())
            };
            if expect_inputs.is_none() {
                save_plan()?;
            }
            let loaded_manifest = load_manifest(&manifest)?;
            let approvals = load_approvals(&cache_dir)?;

            let mut registry = ToolchainRegistry::new();
            registry.register(Box::new(HermeticFixtureToolchainProvider::new(
                cache_dir.clone(),
                fixture_dir.unwrap_or_else(|| cache_dir.join("_offline_no_fixture")),
            )))?;
            if let (Some(bin), Some(sha)) = (proto_bin, proto_sha256) {
                registry.register(Box::new(ProtoCliToolchainProvider::new(
                    cache_dir.clone(),
                    bin,
                    sha,
                )))?;
            }
            let exec_ctx = HostExecutionContext::new(registry);
            let mode = if offline {
                ExecutionMode::Offline
            } else {
                ExecutionMode::Online
            };
            let grant = ExecutionGrant::for_approved_policy("cli-dag-run", mode);
            let cancel = CancellationToken::new();

            let receipt = execute_dag_plan(
                &plan,
                &actual_planner_sha,
                &root_digest,
                &js_runtime,
                &workspace,
                expect_inputs
                    .as_deref()
                    .map(|pin| (pin, changed.as_slice())),
                &loaded_manifest,
                &approvals,
                &grant,
                &exec_ctx,
                &cancel,
            )?;
            verify_dag_outputs(&receipt, &plan, &workspace)?;
            if expect_inputs.is_some() {
                save_plan()?;
            }

            if let Some(r_out) = &receipt_out {
                if let Some(parent) = r_out.parent() {
                    fs::create_dir_all(parent)?;
                }
                fs::write(r_out, serde_json::to_string_pretty(&receipt)?)?;
            }

            if json {
                println!("{}", serde_json::to_string(&receipt)?);
            } else {
                println!("{}", serde_json::to_string_pretty(&receipt)?);
            }
            Ok(())
        }
        DagCommand::Verify {
            plan,
            receipt,
            workspace,
            current_inputs,
            changed,
            json,
        } => {
            let out = verify_records(
                &fs::read(plan)?,
                &fs::read(receipt)?,
                &workspace,
                current_inputs,
                &changed,
            )?;
            if json {
                println!("{}", serde_json::to_string(&out)?);
            } else {
                println!("{}", serde_json::to_string_pretty(&out)?);
            }
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use loop_core::toolchain::{TOOLCHAIN_MANIFEST_FORMAT, ToolPin};
    use tempfile::TempDir;

    #[test]
    fn scope_requires_observed_files_and_preserves_all_direct_owners() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        fs::create_dir(root.join("src")).unwrap();
        fs::write(root.join("src/ui.ts"), "").unwrap();
        let (a, b) = (String::from("a"), String::from("b"));
        let snapshot = Inputs::from([
            (&a, hash_task_inputs(root, &["src".into()]).unwrap()),
            (&b, hash_task_inputs(root, &["src/ui.ts".into()]).unwrap()),
        ]);
        assert_eq!(
            coverage(&snapshot, &["src/ui.ts".into()]).unwrap()["src/ui.ts"],
            ["a", "b"]
        );
        assert!(coverage(&snapshot, &[]).unwrap().is_empty());
        for file in ["src", "src/absent.ts", "src2/ui.ts", "src/UI.ts"] {
            let err = coverage(&snapshot, &["src/ui.ts".into(), file.into()]).unwrap_err();
            assert!(err.to_string().contains("E_DAG_UNCOVERED"));
        }
        for file in ["src/ui.ts", "src/../ui.ts", "", "/src/ui.ts", "src\\ui.ts"] {
            assert!(
                coverage(&snapshot, &["src/ui.ts".into(), file.into()])
                    .unwrap_err()
                    .to_string()
                    .contains("E_DAG_SCOPE")
            );
        }
        assert!(coverage(&snapshot, &vec!["src/ui.ts".into(); 129]).is_err());
    }

    fn write_fixture_tool(dir: &Path, tool_id: &str, body: &str) -> (String, String) {
        fs::create_dir_all(dir).unwrap();
        let archive_bytes = format!("archive-{tool_id}").into_bytes();
        fs::write(dir.join("archive.bin"), &archive_bytes).unwrap();
        let archive_sha = bytes_digest(&archive_bytes);
        let bin_path = if cfg!(windows) {
            dir.join(format!("{tool_id}.cmd"))
        } else {
            dir.join(tool_id)
        };
        fs::write(&bin_path, body.as_bytes()).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&bin_path, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let bin_sha = file_sha256(&bin_path).unwrap();
        (archive_sha, bin_sha)
    }

    #[test]
    fn incomplete_prior_check_is_not_replaceable() {
        let root = TempDir::new().unwrap();
        let path = root.path().join("receipt.json");
        fs::write(
            &path,
            r#"{"format":"loop-task-artifact-v1","taskId":"a","cacheKey":"stale"}"#,
        )
        .unwrap();
        assert!(!is_check_receipt(&path, "a").unwrap());
    }

    #[test]
    fn wasm_component_planner_dag_execution_cache_invalidation_cancellation_and_tamper() {
        // Locate compiled real Rust Wasm Component planner from repo.
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let repo_root = manifest_dir.parent().unwrap().parent().unwrap();
        let planner_wasm = repo_root.join(
            "contracts/workspace-dag/repo-dag-planner/target/wasm32-wasip2/release/loop_repo_dag_planner.wasm",
        );
        if !planner_wasm.is_file() {
            // Skip only if planner wasm wasn't built yet in an isolated test run.
            eprintln!(
                "SKIP: build repo-dag-planner wasm first at {}",
                planner_wasm.display()
            );
            return;
        }

        let tmp = TempDir::new().unwrap();
        let workspace = tmp.path().join("ws");
        let cache_dir = tmp.path().join("cache");
        let fixture_dir = tmp.path().join("fixtures");

        // Populate minimal declared input files in workspace.
        for rel in [
            "Cargo.toml",
            "Cargo.lock",
            "crates/loop-core/Cargo.toml",
            "crates/loop-core/src/lib.rs",
            "crates/loop-core/src/toolchain.rs",
            "crates/loop-core/src/task_dag.rs",
            "package.json",
            "packages/workspace/package.json",
            "packages/workspace/src/index.ts",
            "packages/workspace/src/build-recipe.ts",
        ] {
            let p = workspace.join(rel);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(&p, format!("content-of-{rel}")).unwrap();
        }

        let platform = current_platform();
        let root_digest = compute_workspace_root_digest(&workspace).unwrap();

        // 1. Prove runtime/PM-agnostic planning across `bun` and `node-pnpm` via Wasm Component!
        let ctx_bun = WorkspaceContext {
            workspace_name: "loop".into(),
            root_digest: root_digest.clone(),
            platform: platform.into(),
            js_runtime: "bun".into(),
        };
        let (planner_sha, plan_bun) = load_and_plan(&planner_wasm, None, &ctx_bun).unwrap();
        assert_eq!(
            plan_bun.order,
            vec!["rust-core-wasm-check", "ts-workspace-conformance"]
        );
        assert_eq!(plan_bun.tasks["ts-workspace-conformance"].tool_id, "bun");

        let ctx_pnpm = WorkspaceContext {
            js_runtime: "node-pnpm".into(),
            ..ctx_bun.clone()
        };
        let (_sha2, plan_pnpm) =
            load_and_plan(&planner_wasm, Some(&planner_sha), &ctx_pnpm).unwrap();
        assert_eq!(plan_pnpm.tasks["ts-workspace-conformance"].tool_id, "pnpm");
        assert_ne!(plan_bun.graph_digest, plan_pnpm.graph_digest);

        // 2. Prepare hermetic pinned tools (`cargo` + `bun`) behind local-fixture provider.
        let cargo_body = if cfg!(windows) {
            "@echo off\r\necho cargo-check-ok\r\n"
        } else {
            "#!/bin/sh\necho cargo-check-ok\n"
        };
        let bun_body = if cfg!(windows) {
            "@echo off\r\necho bun-test-ok\r\n"
        } else {
            "#!/bin/sh\necho bun-test-ok\n"
        };
        let (cargo_arc, cargo_bin) = write_fixture_tool(
            &fixture_dir.join(format!("cargo-1.98.0-{platform}")),
            "cargo",
            cargo_body,
        );
        let (bun_arc, bun_bin) = write_fixture_tool(
            &fixture_dir.join(format!("bun-1.3.14-{platform}")),
            "bun",
            bun_body,
        );

        let mut tools = BTreeMap::new();
        tools.insert(
            "cargo".into(),
            ToolPin {
                tool_id: "cargo".into(),
                version: "1.98.0".into(),
                platform: platform.into(),
                provider_id: "local-fixture".into(),
                archive_sha256: cargo_arc,
                binary_sha256: cargo_bin,
                source_uri: None,
            },
        );
        tools.insert(
            "bun".into(),
            ToolPin {
                tool_id: "bun".into(),
                version: "1.3.14".into(),
                platform: platform.into(),
                provider_id: "local-fixture".into(),
                archive_sha256: bun_arc,
                binary_sha256: bun_bin,
                source_uri: None,
            },
        );
        let manifest = ToolchainManifest {
            format: TOOLCHAIN_MANIFEST_FORMAT.into(),
            tools,
        };
        let mut approvals = ApprovalPolicy::default();
        for pin in manifest.tools.values() {
            approvals.approve_pin(pin, "test-operator").unwrap();
        }

        let mut registry = ToolchainRegistry::new();
        registry
            .register(Box::new(HermeticFixtureToolchainProvider::new(
                cache_dir.clone(),
                fixture_dir.clone(),
            )))
            .unwrap();
        let exec_ctx = HostExecutionContext::new(registry);

        // 3. Cold run executes both targets and produces verifiable receipt + outputs.
        let online_grant = ExecutionGrant::for_approved_policy("g-on", ExecutionMode::Online);
        let cancel = CancellationToken::new();
        let rcpt1 = execute_dag_plan(
            &plan_bun,
            &planner_sha,
            &root_digest,
            "bun",
            &workspace,
            None,
            &manifest,
            &approvals,
            &online_grant,
            &exec_ctx,
            &cancel,
        )
        .unwrap();
        assert!(!rcpt1.tasks[0].cache_hit);
        assert!(!rcpt1.tasks[1].cache_hit);
        verify_dag_outputs(&rcpt1, &plan_bun, &workspace).unwrap();

        // 4. Offline uses cached tools but must rerun both checks.
        fs::remove_dir_all(&fixture_dir).unwrap();
        let offline_grant = ExecutionGrant::for_approved_policy("g-off", ExecutionMode::Offline);
        assert!(check_current_inputs(&rcpt1, &plan_bun, &workspace, &[]).is_err());
        let reviewed = inputs_digest(
            &plan_bun,
            &planner_sha,
            "bun",
            &root_digest,
            &snapshot_inputs(&workspace, &plan_bun).unwrap(),
        )
        .unwrap();
        let rcpt2 = execute_dag_plan(
            &plan_bun,
            &planner_sha,
            &root_digest,
            "bun",
            &workspace,
            Some((&reviewed, &[])),
            &manifest,
            &approvals,
            &offline_grant,
            &exec_ctx,
            &cancel,
        )
        .unwrap();
        assert!(!rcpt2.tasks[0].cache_hit);
        assert!(!rcpt2.tasks[1].cache_hit);
        check_current_inputs(&rcpt2, &plan_bun, &workspace, &[]).unwrap();

        // Named checks must not change the tool PATH (and hence the action
        // key) by normalizing the caller's absolute cache path on Windows.
        let pins = tmp.path().join("tools.json");
        fs::write(&pins, serde_json::to_vec(&manifest).unwrap()).unwrap();
        let args = [
            "--planner",
            planner_wasm.to_str().unwrap(),
            "--planner-sha256",
            &planner_sha,
            "--manifest",
            pins.to_str().unwrap(),
            "--cache-dir",
            cache_dir.to_str().unwrap(),
            "--js-runtime",
            "bun",
            "--changed",
            "packages/workspace/src/index.ts",
        ]
        .map(String::from);
        let prepare = || check::Check::prepare(&workspace.canonicalize().unwrap(), &args).unwrap();
        assert!(
            prepare()
                .run()
                .unwrap_err()
                .to_string()
                .contains("E_TOOLCHAIN_UNAPPROVED")
        );
        crate::toolchain_host::save_approvals(&cache_dir, &approvals).unwrap();
        let named = prepare().run().unwrap();
        assert_eq!(named.workspace_digest, rcpt2.workspace_digest);
        assert_eq!(named.tasks, rcpt2.tasks);

        let added = workspace.join("packages/workspace/added.test.ts");
        fs::write(&added, "throw new Error('new test')").unwrap();
        verify_dag_outputs(&rcpt2, &plan_bun, &workspace).unwrap();
        assert!(check_current_inputs(&rcpt2, &plan_bun, &workspace, &[]).is_err());
        let refusal = execute_dag_plan(
            &plan_bun,
            &planner_sha,
            &root_digest,
            "bun",
            &workspace,
            Some((&reviewed, &[])),
            &manifest,
            &approvals,
            &offline_grant,
            &exec_ctx,
            &cancel,
        )
        .unwrap_err();
        assert!(refusal.to_string().contains("E_DAG_STALE_INPUT"));
        fs::remove_file(added).unwrap();
        check_current_inputs(&rcpt2, &plan_bun, &workspace, &[]).unwrap();

        // 5. Mutating a declared input invalidates cache key & forces re-execution!
        fs::write(
            workspace.join("crates/loop-core/src/lib.rs"),
            "mutated-source",
        )
        .unwrap();
        let rcpt3 = execute_dag_plan(
            &plan_bun,
            &planner_sha,
            &root_digest,
            "bun",
            &workspace,
            None,
            &manifest,
            &approvals,
            &offline_grant,
            &exec_ctx,
            &cancel,
        )
        .unwrap();
        assert!(!rcpt3.tasks[0].cache_hit);
        assert_ne!(rcpt3.tasks[0].outputs, rcpt1.tasks[0].outputs);
        assert!(
            !rcpt3.tasks[1].cache_hit,
            "downstream task used obsolete upstream output"
        );
        assert_ne!(rcpt3.tasks[0].cache_key, rcpt1.tasks[0].cache_key);
        assert_ne!(rcpt3.receipt_digest, rcpt1.receipt_digest);

        // 6. Tampering with an emitted artifact on disk fails verification closed!
        fs::write(workspace.join("out/rust-core-wasm-check.json"), "tampered").unwrap();
        assert!(verify_dag_outputs(&rcpt3, &plan_bun, &workspace).is_err());

        // 7. Cancellation stops tasks cleanly and marks them cancelled!
        let cancelled_token = CancellationToken::new();
        cancelled_token.cancel();
        let rcpt_cancel = execute_dag_plan(
            &plan_bun,
            &planner_sha,
            &root_digest,
            "bun",
            &workspace,
            None,
            &manifest,
            &approvals,
            &offline_grant,
            &exec_ctx,
            &cancelled_token,
        )
        .unwrap();
        assert!(rcpt_cancel.tasks.iter().all(|t| t.cancelled));
        assert!(verify_dag_outputs(&rcpt_cancel, &plan_bun, &workspace).is_err());
        let collision = execute_dag_plan(
            &plan_bun,
            &planner_sha,
            &root_digest,
            "bun",
            &workspace,
            None,
            &manifest,
            &approvals,
            &offline_grant,
            &exec_ctx,
            &CancellationToken::new(),
        )
        .unwrap_err();
        assert!(collision.to_string().contains("E_DAG_OUTPUT_OCCUPIED"));
        assert_eq!(
            fs::read(workspace.join("out/rust-core-wasm-check.json")).unwrap(),
            b"tampered"
        );
    }
}
