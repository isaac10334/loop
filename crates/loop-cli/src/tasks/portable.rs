//! Host observations in, read-only Component receipts out. These commands do
//! not prepare a tool lease or issue the approval accepted by `task run`.
use super::{DAG_CHECK, discover_catalog, literal};
use anyhow::{Context, Result, ensure};
use clap::Args;
use loop_core::{
    json::decode_strict_json,
    task_dag::WorkspaceContext,
    workspace::content_digest,
    workspace_preview::{MAX_DOCUMENT, Refusal, Reply, Request, encode_check_graph},
};
use loop_host::{
    dag_host::{compute_workspace_root_digest, current_platform},
    task_dag::TaskPlannerComponent,
    workspace_preview::WorkspaceEngine,
};
use std::{
    fs::File,
    io::{Read, stdin},
    path::{Path, PathBuf},
};

#[derive(Args)]
pub struct Capture {
    id: String,
    #[arg(long, default_value = ".")]
    root: PathBuf,
    #[arg(long)]
    planner: PathBuf,
    #[arg(long)]
    planner_sha256: String,
    #[arg(long)]
    js_runtime: String,
    #[arg(long, default_value = "loop")]
    workspace_name: String,
    /// Available tool ID. Repeat to describe several capabilities.
    #[arg(long)]
    profile: Vec<String>,
}

#[derive(Args)]
pub struct Preview {
    #[arg(long, default_value = ".")]
    root: PathBuf,
    #[arg(long)]
    engine: PathBuf,
    #[arg(long)]
    sha256: String,
}

fn bounded(input: impl Read, limit: usize) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    input.take(limit as u64 + 1).read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() <= limit,
        "E_TASK_INPUT: input exceeds {limit} bytes"
    );
    Ok(bytes)
}

fn catalog(root: &Path) -> Result<String> {
    let bytes =
        literal(root, "loop.tasks.json")?.context("E_TASK_INPUT: missing loop.tasks.json")?;
    Ok(String::from_utf8(bytes)?)
}

pub(super) fn capture(options: Capture) -> Result<()> {
    let selection = String::from_utf8(bounded(stdin().lock(), MAX_DOCUMENT)?)?;
    let catalog = catalog(&options.root)?;
    let binding = discover_catalog(&catalog)
        .map_err(anyhow::Error::msg)?
        .into_iter()
        .find(|binding| binding.id == options.id)
        .context("E_TASK_MISSING: unknown capture task")?;
    ensure!(
        binding.provider == DAG_CHECK,
        "E_TASK_PROVIDER: capture requires a DAG check"
    );
    if let Some(recipe) = &binding.recipe {
        recipe
            .check_request(&options.planner_sha256, &options.js_runtime)
            .map_err(anyhow::Error::msg)?;
    }
    let planner = if binding.recipe.is_some() {
        TaskPlannerComponent::open_verified(&options.planner, &options.planner_sha256)?
    } else {
        // Keep following an operator-selected symlink for original v1 captures.
        let bytes = bounded(File::open(&options.planner)?, 8 * MAX_DOCUMENT)?;
        TaskPlannerComponent::compile_verified(&bytes, &options.planner_sha256)?
    };
    let graph = planner.plan(&WorkspaceContext {
        workspace_name: options.workspace_name,
        root_digest: compute_workspace_root_digest(&options.root)?,
        platform: current_platform().into(),
        js_runtime: options.js_runtime.clone(),
    })?;
    let runtime = binding.recipe.as_ref().map(|_| options.js_runtime.as_str());
    let graph = encode_check_graph(&graph, planner.sha256(), runtime)
        .map_err(|reason| anyhow::anyhow!("E_TASK_INPUT: preview graph refused ({reason:?})"))?;
    let request = Request {
        revision: content_digest(&selection),
        selection,
        catalog_revision: content_digest(&catalog),
        catalog,
        task: options.id,
        profiles: options.profile,
        graph_revision: content_digest(&graph),
        graph,
    };
    ensure!(
        request.validate_size().is_ok(),
        "E_TASK_INPUT: preview limit"
    );
    println!("{}", serde_json::to_string(&request)?);
    Ok(())
}

pub(super) fn preview(options: Preview) -> Result<()> {
    // JSON escaping can expand a document by up to six bytes per character.
    let bytes = bounded(stdin().lock(), 16 * MAX_DOCUMENT)?;
    let value = decode_strict_json(&bytes)?;
    ensure!(value.is_object(), "E_TASK_INPUT: expected a query object");
    let request: Request = serde_json::from_value(value)?;
    // The local catalog and the captured bytes must agree. Replacing a
    // tampered payload with fresh local data would conceal transport drift.
    let current = catalog(&options.root)?;
    let engine = WorkspaceEngine::compile_verified(
        &bounded(File::open(options.engine)?, 8 * MAX_DOCUMENT)?,
        &options.sha256,
    )?;
    let reply = if request.catalog == current {
        engine.preview(&request)?
    } else {
        Reply::Refused(Refusal::StaleRevision)
    };
    println!("{}", serde_json::to_string(&reply)?);
    ensure!(
        matches!(reply, Reply::Planned(_)),
        "E_TASK_REFUSED: see preview reply"
    );
    Ok(())
}
