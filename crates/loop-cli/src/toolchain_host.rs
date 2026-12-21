//! CLI for the shared toolchain providers and operator approvals.
use anyhow::{Result, bail};
use clap::{Args, Subcommand};
use loop_core::toolchain::{ExecutionContext, ExecutionGrant, ExecutionMode};
use loop_host::toolchain_host::{
    HostExecutionContext, build_registry, load_approvals, load_manifest, save_approvals,
};
use std::{collections::BTreeMap, path::PathBuf};
/// CLI options for `loop toolchain`.
#[derive(Args)]
pub struct Options {
    #[command(subcommand)]
    pub command: ToolchainCommand,
}

#[derive(Subcommand)]
pub enum ToolchainCommand {
    /// Inspect pinned tools, approval status, and local cache hits without installing or running anything.
    Inspect {
        #[arg(long, default_value = ".loop/toolchains.json")]
        manifest: PathBuf,
        #[arg(long, default_value = ".loop/cache")]
        cache_dir: PathBuf,
        #[arg(long)]
        fixture_dir: Option<PathBuf>,
        #[arg(long)]
        proto_bin: Option<PathBuf>,
        #[arg(long)]
        proto_sha256: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Explicitly record host approval for an exact pinned tool digest.
    Approve {
        #[arg(long, default_value = ".loop/toolchains.json")]
        manifest: PathBuf,
        #[arg(long)]
        tool: String,
        #[arg(long, default_value = ".loop/cache")]
        cache_dir: PathBuf,
        #[arg(long, default_value = "local-operator")]
        approved_by: String,
        #[arg(long)]
        json: bool,
    },
    /// Verify and lease approved pinned tools (fail-closed on unapproved, missing offline, or digest mismatch).
    Check {
        #[arg(long, default_value = ".loop/toolchains.json")]
        manifest: PathBuf,
        #[arg(long, default_value = ".loop/cache")]
        cache_dir: PathBuf,
        #[arg(long)]
        fixture_dir: Option<PathBuf>,
        #[arg(long)]
        proto_bin: Option<PathBuf>,
        #[arg(long)]
        proto_sha256: Option<String>,
        /// Allow the reviewed Git installation directory for proto release discovery.
        #[arg(long, requires_all = ["git_sha256", "proto_bin", "proto_sha256"])]
        git_bin: Option<PathBuf>,
        #[arg(long, requires = "git_bin")]
        git_sha256: Option<String>,
        #[arg(long)]
        offline: bool,
        #[arg(long)]
        json: bool,
    },
}

/// Execute `loop toolchain ...` CLI subcommands.
pub fn execute(options: Options) -> Result<()> {
    match options.command {
        ToolchainCommand::Inspect {
            manifest,
            cache_dir,
            fixture_dir,
            proto_bin,
            proto_sha256,
            json,
        } => {
            let loaded = load_manifest(&manifest)?;
            let manifest_digest = loaded.manifest_digest()?;
            let approvals = load_approvals(&cache_dir)?;
            let registry = build_registry(
                &cache_dir,
                fixture_dir.as_deref(),
                proto_bin.as_deref(),
                proto_sha256.as_deref(),
                None,
            )?;

            let mut entries = BTreeMap::new();
            for (name, pin) in &loaded.tools {
                let pin_digest = pin.pin_digest()?;
                let approved = approvals.require_approved(pin).is_ok();
                let cached = registry.inspect_cached(pin).ok().flatten().is_some();
                entries.insert(
                    name.clone(),
                    serde_json::json!({
                        "toolId": pin.tool_id,
                        "version": pin.version,
                        "platform": pin.platform,
                        "providerId": pin.provider_id,
                        "pinDigest": pin_digest,
                        "approved": approved,
                        "cached": cached,
                    }),
                );
            }
            let out = serde_json::json!({
                "format": loaded.format,
                "manifestDigest": manifest_digest,
                "registeredProviders": registry.provider_ids(),
                "tools": entries,
            });
            if json {
                println!("{}", serde_json::to_string(&out)?);
            } else {
                println!("{}", serde_json::to_string_pretty(&out)?);
            }
            Ok(())
        }
        ToolchainCommand::Approve {
            manifest,
            tool,
            cache_dir,
            approved_by,
            json,
        } => {
            let loaded = load_manifest(&manifest)?;
            let Some(pin) = loaded.tools.get(&tool) else {
                bail!(
                    "E_TOOLCHAIN_INVALID_PIN: tool '{tool}' not found in {}",
                    manifest.display()
                );
            };
            let mut approvals = load_approvals(&cache_dir)?;
            let grant = approvals.approve_pin(pin, approved_by)?;
            let saved_path = save_approvals(&cache_dir, &approvals)?;
            let out = serde_json::json!({
                "approved": grant,
                "approvalsPath": saved_path,
            });
            if json {
                println!("{}", serde_json::to_string(&out)?);
            } else {
                println!("{}", serde_json::to_string_pretty(&out)?);
            }
            Ok(())
        }
        ToolchainCommand::Check {
            manifest,
            cache_dir,
            fixture_dir,
            proto_bin,
            proto_sha256,
            git_bin,
            git_sha256,
            offline,
            json,
        } => {
            let loaded = load_manifest(&manifest)?;
            let approvals = load_approvals(&cache_dir)?;
            let registry = build_registry(
                &cache_dir,
                fixture_dir.as_deref(),
                proto_bin.as_deref(),
                proto_sha256.as_deref(),
                git_bin.zip(git_sha256),
            )?;
            let ctx = HostExecutionContext::with_cancellation(
                registry,
                crate::dev::cancellation_requested,
            );
            let mode = if offline {
                ExecutionMode::Offline
            } else {
                ExecutionMode::Online
            };
            let grant = ExecutionGrant::for_approved_policy("cli-toolchain-check", mode);
            let mut leases = Vec::new();
            for pin in loaded.tools.values() {
                let lease = ctx.lease_tool(pin, &grant, &approvals)?;
                leases.push(lease);
            }
            let out = serde_json::json!({
                "mode": mode,
                "leases": leases,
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
