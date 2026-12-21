//! Command-line projection of the public native workspace engine.
use anyhow::Result;
use clap::{Args, Subcommand};
use loop_core::{
    task_dag::{CancellationToken, DagReceipt, TaskPlan, WorkspaceContext},
    toolchain::{ExecutionGrant, ExecutionMode, ToolchainRegistry},
};
use loop_host::{
    dag_host::*,
    toolchain_host::{
        HermeticFixtureToolchainProvider, HostExecutionContext, ProtoCliToolchainProvider,
        load_approvals, load_manifest,
    },
};
use std::{fs, path::PathBuf};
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
        #[arg(long, default_value = ".")]
        workspace: PathBuf,
        #[arg(long)]
        json: bool,
    },
}

/// Execute `loop plan ...`.
pub fn execute_plan(options: PlanOptions) -> Result<()> {
    let workspace = options
        .workspace
        .canonicalize()
        .unwrap_or(options.workspace);
    let root_digest = compute_workspace_root_digest(&workspace)?;
    let ctx = WorkspaceContext {
        workspace_name: options.workspace_name,
        root_digest: root_digest.clone(),
        platform: current_platform().to_string(),
        js_runtime: options.js_runtime.clone(),
    };
    let (planner_sha256, plan) =
        load_and_plan(&options.planner, options.planner_sha256.as_deref(), &ctx)?;
    if let Some(out_path) = &options.out {
        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(out_path, serde_json::to_string_pretty(&plan)?)?;
    }
    let out = serde_json::json!({
        "plannerSha256": planner_sha256,
        "workspaceDigest": root_digest,
        "jsRuntime": options.js_runtime,
        "plan": plan,
    });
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
            if let Some(p_out) = &plan_out {
                if let Some(parent) = p_out.parent() {
                    fs::create_dir_all(parent)?;
                }
                fs::write(p_out, serde_json::to_string_pretty(&plan)?)?;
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

            let receipt = execute_dag_plan(
                &plan,
                &actual_planner_sha,
                &root_digest,
                &js_runtime,
                &workspace,
                &cache_dir,
                &loaded_manifest,
                &approvals,
                &grant,
                &exec_ctx,
                &cancel,
            )?;
            verify_dag_outputs(&receipt, &plan, &workspace)?;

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
            json,
        } => {
            let plan: TaskPlan = serde_json::from_str(&fs::read_to_string(&plan)?)?;
            let receipt: DagReceipt = serde_json::from_str(&fs::read_to_string(&receipt)?)?;
            verify_dag_outputs(&receipt, &plan, &workspace)?;
            let out = serde_json::json!({
                "verified": true,
                "graphDigest": receipt.graph_digest,
                "receiptDigest": receipt.receipt_digest,
                "tasks": receipt.tasks.len(),
            });
            if json {
                println!("{}", serde_json::to_string(&out)?);
            } else {
                println!("{}", serde_json::to_string_pretty(&out)?);
            }
            Ok(())
        }
    }
}
