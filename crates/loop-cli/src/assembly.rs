//! Explicit operator selection. No implicit project-local cache or executable recipe.
use anyhow::Result;
use loop_host::assembly;
use serde_json::{json, to_value};
use std::path::PathBuf;

#[derive(clap::Args)]
pub struct Assembly {
    /// Operator-owned local installation slot, not a directory selected by a package.
    #[arg(long, global = true)]
    store: Option<PathBuf>,
    #[command(subcommand)]
    action: Action,
}
#[derive(clap::Subcommand)]
enum Action {
    /// Explain a pinned provider graph on stdin without loading a provider or touching a store.
    Bindings,
    /// Capture only the manifest and its verified files into a new transport file.
    Pack { manifest: PathBuf, output: PathBuf },
    /// Verify and extract under a private directory without staging or selecting.
    Unpack {
        package: PathBuf,
        parent: PathBuf,
        #[arg(long)]
        manifest_sha256: String,
    },
    /// Resolve recipient pins among local kits and review staging without writing.
    Resolve {
        requirements: PathBuf,
        #[arg(required = true)]
        manifests: Vec<PathBuf>,
    },
    /// Review copying a package without changing the selection.
    PreviewStage { manifest: PathBuf },
    /// Store verified bytes only. Requires a preview-stage approval.
    Stage {
        manifest: PathBuf,
        #[arg(long)]
        approve: String,
    },
    /// Verify a stored snapshot and review its selection changes offline.
    PreviewActivation { manifest_sha256: String },
    /// Select stored bytes for future resolutions. No execution or grant.
    Activate {
        manifest_sha256: String,
        #[arg(long)]
        approve: String,
    },
    /// Review a combined copy and selection of a local package.
    Preview { manifest: PathBuf },
    /// Copy AND select reviewed bytes in one operation. Does not execute code.
    Install {
        manifest: PathBuf,
        #[arg(long)]
        approve: String,
    },
    /// Verify the installed content without reopening editable sources.
    Active,
    /// Inspect the rollback target and new approval digest.
    PreviewRollback,
    /// Select the previous verified generation.
    Rollback {
        #[arg(long)]
        approve: String,
    },
    /// Disable subsequent resolution. Running programs are not forcibly stopped.
    Revoke {
        #[arg(long)]
        generation: u64,
    },
}
impl Assembly {
    pub fn run(self) -> Result<()> {
        let store = || {
            self.store.as_deref().ok_or_else(|| {
                anyhow::anyhow!("E_ASSEMBLY_STORE: specify an operator-owned --store DIR")
            })
        };
        let value = match self.action {
            Action::Bindings => {
                use std::io::Read;
                let mut input = Vec::new();
                std::io::stdin()
                    .lock()
                    .take(1_048_577)
                    .read_to_end(&mut input)?;
                anyhow::ensure!(
                    input.len() <= 1_048_576,
                    "E_BINDING_LIMIT: input exceeds 1 MiB"
                );
                let request = loop_core::json::decode_strict_json(&input)?;
                loop_core::host_plan::bindings::preview(&request)?
            }
            Action::Pack { manifest, output } => {
                to_value(assembly::transport::pack_to(&manifest, &output)?)?
            }
            Action::Unpack {
                package,
                parent,
                manifest_sha256,
            } => {
                let path = assembly::transport::unpack_file(&package, &manifest_sha256, &parent)?;
                json!({"manifestPath":path,"manifestSha256":manifest_sha256})
            }
            Action::Resolve {
                requirements,
                manifests,
            } => to_value(assembly::resolve_candidate(
                store()?,
                &requirements,
                &manifests,
            )?)?,
            Action::PreviewStage { manifest } => {
                to_value(assembly::preview_stage(store()?, &manifest)?)?
            }
            Action::Stage { manifest, approve } => {
                to_value(assembly::stage(store()?, &manifest, &approve)?)?
            }
            Action::PreviewActivation { manifest_sha256 } => {
                to_value(assembly::preview_activation(store()?, &manifest_sha256)?)?
            }
            Action::Activate {
                manifest_sha256,
                approve,
            } => to_value(assembly::activate(store()?, &manifest_sha256, &approve)?)?,
            Action::Preview { manifest } => to_value(assembly::preview(store()?, &manifest)?)?,
            Action::Install { manifest, approve } => {
                to_value(assembly::install(store()?, &manifest, &approve)?)?
            }
            Action::Active => to_value(assembly::resolve(store()?)?)?,
            Action::PreviewRollback => to_value(assembly::preview_rollback(store()?)?)?,
            Action::Rollback { approve } => to_value(assembly::rollback(store()?, &approve)?)?,
            Action::Revoke { generation } => {
                assembly::revoke(store()?, generation)?;
                json!({"revokedGeneration":generation})
            }
        };
        println!("{value}");
        Ok(())
    }
}
