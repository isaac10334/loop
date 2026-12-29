//! Command-line projection of the public native workspace engine.
use anyhow::{Context, Result};
use clap::{Args, Subcommand};
use loop_core::{
    task_dag::{CancellationToken, TaskPlan, WorkspaceContext},
    toolchain::{ExecutionGrant, ExecutionMode, ToolchainRegistry},
    workspace_preview::Recipe,
};
use loop_host::{
    dag_host::*,
    toolchain_host::{
        HermeticFixtureToolchainProvider, HostExecutionContext, ProtoCliToolchainProvider,
        load_approvals, load_manifest,
    },
};
use std::{fs, path::PathBuf};
pub(crate) mod check;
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

fn preview(options: &PlanOptions, recipe: Option<&Recipe>) -> Result<Preview> {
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
    let pin = options.planner_sha256.as_deref();
    let (planner_sha256, plan) = match recipe {
        Some(recipe) => load_and_plan_recipe(
            &options.planner,
            pin.context("E_TASK_RECIPE: supply --planner-sha256")?,
            &ctx,
            recipe,
        )?,
        None => load_and_plan(&options.planner, pin, &ctx)?,
    };
    let (inputs_digest, declared_by) = if options.inputs {
        let (digest, covered) = review_inputs(
            &workspace,
            &plan,
            &planner_sha256,
            &options.js_runtime,
            &root_digest,
            &options.changed,
        )?;
        (Some(digest), covered)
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
    let out = preview(&options, None)?;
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
            let exec_ctx = HostExecutionContext::with_cancellation(
                registry,
                crate::dev::cancellation_requested,
            );
            let mode = if offline {
                ExecutionMode::Offline
            } else {
                ExecutionMode::Online
            };
            let grant = ExecutionGrant::for_approved_policy("cli-dag-run", mode);
            let cancel = CancellationToken::new();

            let receipt = execute_with_review(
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
