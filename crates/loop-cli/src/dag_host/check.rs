//! An operator supplies the planner pin and private cache, never the catalog.
//! Retain the exact graph and manifest used for review through dispatch.
use super::*;
use anyhow::{Context, ensure};
use clap::Parser;
use loop_core::{task_dag::DagReceipt, toolchain::ToolchainManifest};
use std::path::Path;

#[derive(Parser)]
#[command(disable_help_flag = true)]
struct Options {
    #[arg(long)]
    planner: PathBuf,
    #[arg(long)]
    planner_sha256: String,
    #[arg(long)]
    manifest: PathBuf,
    #[arg(long)]
    cache_dir: PathBuf,
    #[arg(long)]
    js_runtime: String,
    #[arg(long, default_value = "loop")]
    workspace_name: String,
    #[arg(long, required = true)]
    changed: Vec<String>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Check {
    #[serde(flatten)]
    preview: Preview,
    resolved_cache: PathBuf,
    #[serde(skip)]
    cache_dir: PathBuf,
    tools: ToolchainManifest,
    #[serde(skip)]
    workspace: PathBuf,
}

impl Check {
    pub(crate) fn prepare(
        workspace: &Path,
        args: &[String],
        recipe: Option<&Recipe>,
    ) -> Result<Self> {
        let opts = Options::try_parse_from(std::iter::once("check").chain(args.iter().map(String::as_str)))
            .context("E_TASK_ARGS: supply --planner, --planner-sha256, --manifest, --cache-dir, --js-runtime and --changed")?;
        ensure!(
            opts.cache_dir.is_absolute(),
            "E_TASK_CACHE: use an absolute private cache directory"
        );
        let cache_dir = opts
            .cache_dir
            .canonicalize()
            .context("E_TASK_CACHE: missing private cache")?;
        ensure!(
            cache_dir.is_dir() && !cache_dir.starts_with(workspace),
            "E_TASK_CACHE: select a private cache outside the workspace"
        );
        let preview = preview(
            &PlanOptions {
                planner: opts.planner,
                planner_sha256: Some(opts.planner_sha256),
                workspace: workspace.to_owned(),
                workspace_name: opts.workspace_name,
                js_runtime: opts.js_runtime,
                inputs: true,
                changed: opts.changed,
                out: None,
                json: true,
            },
            recipe,
        )?;
        ensure!(
            preview
                .plan
                .tasks
                .values()
                .all(|node| !node.network_allowed),
            "E_TASK_NETWORK: only offline checks are supported"
        );
        let mut tools = load_manifest(&opts.manifest)?;
        tools
            .tools
            .retain(|id, _| preview.plan.required_tools.contains(id));
        for id in &preview.plan.required_tools {
            let pin = tools
                .tools
                .get(id)
                .context("E_TOOLCHAIN_INVALID_PIN: required tool missing")?;
            ensure!(
                pin.provider_id == "local-fixture" && pin.platform == current_platform(),
                "E_TOOLCHAIN_INVALID_PIN: expected cached local tool for this platform: {id}"
            );
        }
        Ok(Self {
            preview,
            tools,
            // The resolved identity is reviewed, but the literal absolute path
            // must match dag run's PATH (canonicalize adds a Windows prefix).
            resolved_cache: cache_dir,
            cache_dir: opts.cache_dir,
            workspace: workspace.to_owned(),
        })
    }

    pub(crate) fn run(self) -> Result<DagReceipt> {
        ensure!(
            self.cache_dir.canonicalize()? == self.resolved_cache,
            "E_TASK_CACHE: private cache moved"
        );
        let approvals = load_approvals(&self.cache_dir)?;
        for pin in self.tools.tools.values() {
            approvals.require_approved(pin)?;
        }
        let mut registry = ToolchainRegistry::new();
        registry.register(Box::new(HermeticFixtureToolchainProvider::new(
            self.cache_dir.clone(),
            self.cache_dir.join("_offline_no_fixture"),
        )))?;
        let grant = ExecutionGrant::for_approved_policy("cli-dag-run", ExecutionMode::Offline);
        let p = self.preview;
        let digest = p
            .inputs_digest
            .context("E_TASK_PIN: missing input review")?;
        let changed: Vec<_> = p.declared_by.into_keys().collect();
        let receipt = execute_with_review(
            &p.plan,
            &p.planner_sha256,
            &p.workspace_digest,
            &p.js_runtime,
            &self.workspace,
            Some((&digest, &changed)),
            &self.tools,
            &approvals,
            &grant,
            &HostExecutionContext::with_cancellation(registry, crate::dev::cancellation_requested),
            &CancellationToken::new(),
        )?;
        verify_dag_outputs(&receipt, &p.plan, &self.workspace)?;
        Ok(receipt)
    }
}
