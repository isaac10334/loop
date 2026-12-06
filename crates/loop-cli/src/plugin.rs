//! Explicitly selected, import-free CLI Components. Host-kit plugins are a different trust class.
use anyhow::{Context, Result, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use clap::{Args, Subcommand};
use loop_host::pure_component::{INVOKE_V1_MAX_IO, PureComponent};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
};

const MAX_ARTIFACT: usize = 4 * 1024 * 1024;
const MAX_IO: usize = INVOKE_V1_MAX_IO;

#[derive(Args)]
pub struct Options {
    /// Explicit, trusted local directory for content-addressed artifacts.
    #[arg(long)]
    store: PathBuf,
    #[command(subcommand)]
    command: PluginCommand,
}

#[derive(Subcommand)]
enum PluginCommand {
    /// Verify and copy local Component bytes; do not instantiate them.
    Install {
        component: PathBuf,
        #[arg(long)]
        sha256: String,
    },
    /// Verify an installed artifact and its ABI without running it.
    Verify { sha256: String },
    /// Invoke the pinned artifact once with UTF-8 input; return JSON with base64 output.
    Run {
        sha256: String,
        #[arg(long, default_value = "")]
        input: String,
    },
}

pub fn execute(options: Options) -> Result<()> {
    let (operation, digest, output) = match options.command {
        PluginCommand::Install { component, sha256 } => {
            install(&options.store, &component, &sha256)?;
            ("install", sha256, None)
        }
        PluginCommand::Verify { sha256 } => {
            installed(&options.store, &sha256)?;
            ("verify", sha256, None)
        }
        PluginCommand::Run { sha256, input } => {
            ensure!(
                input.len() <= MAX_IO,
                "E_PLUGIN_INPUT: input exceeds {MAX_IO} bytes"
            );
            let component = installed(&options.store, &sha256)?;
            let output = component
                .invoke(input.as_bytes())
                .context("E_PLUGIN_RUN: invocation failed")?;
            ("run", sha256, Some(STANDARD.encode(output)))
        }
    };
    let mut report = json!({"schemaVersion":1,"operation":operation,"sha256":digest,"profile":"invoke-v1","status":"ok"});
    if let Some(output) = output {
        report["outputBase64"] = json!(output);
    }
    println!("{report}");
    Ok(())
}

fn artifact_path(store: &Path, digest: &str) -> Result<PathBuf> {
    ensure!(
        digest.len() == 64
            && digest
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
        "E_PLUGIN_DIGEST: expected 64 lowercase SHA-256 hex digits"
    );
    Ok(store.join(format!("{digest}.wasm")))
}

fn open_artifact(path: &Path) -> Result<File> {
    // Inspection of the opened handle below is authoritative. The preliminary check
    // avoids opening devices and other visibly special files, particularly on Windows.
    let ordinary =
        fs::symlink_metadata(path).context("E_PLUGIN_ARTIFACT: cannot inspect artifact")?;
    ensure!(
        regular_file(&ordinary),
        "E_PLUGIN_ARTIFACT: expected a regular file"
    );
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    options
        .open(path)
        .context("E_PLUGIN_ARTIFACT: cannot open artifact")
}

fn regular_file(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return false;
        }
    }
    metadata.is_file()
}

fn pinned_bytes(path: &Path, digest: &str) -> Result<Vec<u8>> {
    let artifact = open_artifact(path)?;
    let metadata = artifact
        .metadata()
        .context("E_PLUGIN_ARTIFACT: cannot inspect opened artifact")?;
    ensure!(
        regular_file(&metadata),
        "E_PLUGIN_ARTIFACT: expected a regular file"
    );
    ensure!(
        metadata.len() <= MAX_ARTIFACT as u64,
        "E_PLUGIN_ARTIFACT: artifact exceeds {MAX_ARTIFACT} bytes"
    );
    let mut bytes = Vec::new();
    artifact
        .take(MAX_ARTIFACT as u64 + 1)
        .read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() <= MAX_ARTIFACT,
        "E_PLUGIN_ARTIFACT: artifact exceeds {MAX_ARTIFACT} bytes"
    );
    ensure!(
        format!("{:x}", Sha256::digest(&bytes)) == digest,
        "E_PLUGIN_DIGEST: artifact SHA-256 does not match the pin"
    );
    Ok(bytes)
}

fn install(store: &Path, source: &Path, digest: &str) -> Result<()> {
    let path = artifact_path(store, digest)?;
    let bytes = pinned_bytes(source, digest)?;
    PureComponent::compile(&bytes)?;
    fs::create_dir_all(store)?;
    let mut staging = tempfile::NamedTempFile::new_in(store)?;
    staging.write_all(&bytes)?;
    staging.as_file().sync_all()?;
    match staging.persist_noclobber(&path) {
        Ok(_) => Ok(()),
        Err(error) if error.error.kind() == std::io::ErrorKind::AlreadyExists => {
            pinned_bytes(&path, digest)?;
            Ok(())
        }
        Err(error) => Err(error.error).context("E_PLUGIN_STORE: cannot publish artifact"),
    }
}

fn installed(store: &Path, digest: &str) -> Result<PureComponent> {
    PureComponent::compile(&pinned_bytes(&artifact_path(store, digest)?, digest)?)
}
