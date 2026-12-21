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
    /// Inspect an exact local candidate and the changes from the current generation.
    Preview { manifest: PathBuf },
    /// Verify and stage reviewed bytes only. No package manager or code execution.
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
        let store = self.store.ok_or_else(|| {
            anyhow::anyhow!("E_ASSEMBLY_STORE: specify an operator-owned --store DIR")
        })?;
        let value = match self.action {
            Action::Preview { manifest } => to_value(assembly::preview(&store, &manifest)?)?,
            Action::Install { manifest, approve } => {
                to_value(assembly::install(&store, &manifest, &approve)?)?
            }
            Action::Active => to_value(assembly::resolve(&store)?)?,
            Action::PreviewRollback => to_value(assembly::preview_rollback(&store)?)?,
            Action::Rollback { approve } => to_value(assembly::rollback(&store, &approve)?)?,
            Action::Revoke { generation } => {
                assembly::revoke(&store, generation)?;
                json!({"revokedGeneration":generation})
            }
        };
        println!("{value}");
        Ok(())
    }
}
