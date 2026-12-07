//! Explicitly selected, import-free CLI Components. Host-kit plugins are a different trust class.
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use clap::{Args, Subcommand};
use loop_host::pure_component::{INVOKE_V1_MAX_IO, PureComponent};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
};

const MAX_ARTIFACT: usize = 4 * 1024 * 1024;
const MAX_IO: usize = INVOKE_V1_MAX_IO;
const REGISTRY_FILE: &str = "plugins.json";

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
    /// Verify and copy local Component bytes; does not instantiate or activate by default.
    Install {
        component: PathBuf,
        #[arg(long)]
        sha256: String,
        /// Optional unique local alias for this pinned Component.
        #[arg(long)]
        name: Option<String>,
        /// Explicitly activate the plugin immediately after verified install.
        #[arg(long)]
        enable: bool,
    },
    /// List installed pinned Components and their activation state.
    List,
    /// Inspect an installed Component's metadata, activation state, and ABI without running it.
    Inspect {
        /// Exact 64-char SHA-256 hex digest or unique installed plugin name.
        target: String,
    },
    /// Verify an installed artifact and its ABI without running it.
    Verify {
        /// Exact 64-char SHA-256 hex digest or unique installed plugin name.
        target: String,
    },
    /// Explicitly activate an installed Component after verifying its bytes and ABI.
    Enable {
        /// Exact 64-char SHA-256 hex digest or unique installed plugin name.
        target: String,
    },
    /// Deactivate an installed Component without deleting its artifact.
    Disable {
        /// Exact 64-char SHA-256 hex digest or unique installed plugin name.
        target: String,
    },
    /// Remove an installed Component artifact and its registry entry.
    Remove {
        /// Exact 64-char SHA-256 hex digest or unique installed plugin name.
        target: String,
    },
    /// Invoke a pinned artifact once with UTF-8 input; return JSON with base64 output.
    Run {
        /// Exact 64-char SHA-256 hex digest or enabled plugin name.
        target: String,
        #[arg(long, default_value = "")]
        input: String,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum ActivationState {
    Installed,
    Enabled,
    Disabled,
}

impl ActivationState {
    fn is_enabled(self) -> bool {
        matches!(self, Self::Enabled)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PluginRecord {
    sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    profile: String,
    bytes: usize,
    activation: ActivationState,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PluginRegistry {
    schema_version: u32,
    plugins: BTreeMap<String, PluginRecord>,
}

impl Default for PluginRegistry {
    fn default() -> Self {
        Self {
            schema_version: 1,
            plugins: BTreeMap::new(),
        }
    }
}

pub fn execute(options: Options) -> Result<()> {
    let report = match options.command {
        PluginCommand::Install {
            component,
            sha256,
            name,
            enable,
        } => {
            let record = install(&options.store, &component, &sha256, name.as_deref(), enable)?;
            json!({
                "schemaVersion": 1,
                "operation": "install",
                "sha256": record.sha256,
                "name": record.name,
                "profile": record.profile,
                "bytes": record.bytes,
                "activation": record.activation,
                "enabled": record.activation.is_enabled(),
                "status": "ok"
            })
        }
        PluginCommand::List => {
            let items = list(&options.store)?;
            json!({
                "schemaVersion": 1,
                "operation": "list",
                "plugins": items,
                "status": "ok"
            })
        }
        PluginCommand::Inspect { target } => {
            let (record, _) = resolve_and_verify(&options.store, &target)?;
            json!({
                "schemaVersion": 1,
                "operation": "inspect",
                "sha256": record.sha256,
                "name": record.name,
                "profile": record.profile,
                "bytes": record.bytes,
                "activation": record.activation,
                "enabled": record.activation.is_enabled(),
                "verified": true,
                "status": "ok"
            })
        }
        PluginCommand::Verify { target } => {
            let (record, _) = resolve_and_verify(&options.store, &target)?;
            json!({
                "schemaVersion": 1,
                "operation": "verify",
                "sha256": record.sha256,
                "name": record.name,
                "profile": record.profile,
                "activation": record.activation,
                "enabled": record.activation.is_enabled(),
                "status": "ok"
            })
        }
        PluginCommand::Enable { target } => {
            let record = set_activation(&options.store, &target, ActivationState::Enabled)?;
            json!({
                "schemaVersion": 1,
                "operation": "enable",
                "sha256": record.sha256,
                "name": record.name,
                "profile": record.profile,
                "activation": record.activation,
                "enabled": true,
                "status": "ok"
            })
        }
        PluginCommand::Disable { target } => {
            let record = set_activation(&options.store, &target, ActivationState::Disabled)?;
            json!({
                "schemaVersion": 1,
                "operation": "disable",
                "sha256": record.sha256,
                "name": record.name,
                "profile": record.profile,
                "activation": record.activation,
                "enabled": false,
                "status": "ok"
            })
        }
        PluginCommand::Remove { target } => {
            let record = remove(&options.store, &target)?;
            json!({
                "schemaVersion": 1,
                "operation": "remove",
                "sha256": record.sha256,
                "name": record.name,
                "profile": record.profile,
                "status": "ok"
            })
        }
        PluginCommand::Run { target, input } => {
            ensure!(
                input.len() <= MAX_IO,
                "E_PLUGIN_INPUT: input exceeds {MAX_IO} bytes"
            );
            let by_digest = is_hex64(&target);
            let (record, component) = resolve_and_verify(&options.store, &target)?;
            if by_digest {
                ensure!(
                    record.activation != ActivationState::Disabled,
                    "E_PLUGIN_DISABLED: plugin {} is disabled; run `loop plugin --store <dir> enable {}` first",
                    record.sha256,
                    record.sha256
                );
            } else {
                ensure!(
                    record.activation == ActivationState::Enabled,
                    "E_PLUGIN_DISABLED: named plugin `{target}` is not activated (state: {:?}); run `loop plugin --store <dir> enable {target}` first",
                    record.activation
                );
            }
            let output = component
                .invoke(input.as_bytes())
                .context("E_PLUGIN_RUN: invocation failed")?;
            json!({
                "schemaVersion": 1,
                "operation": "run",
                "sha256": record.sha256,
                "name": record.name,
                "profile": record.profile,
                "outputBase64": STANDARD.encode(output),
                "status": "ok"
            })
        }
    };
    println!("{report}");
    Ok(())
}

fn is_hex64(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn validate_plugin_name(name: &str) -> Result<()> {
    let mut bytes = name.bytes();
    let Some(first) = bytes.next() else {
        bail!("E_PLUGIN_NAME: plugin name must not be empty");
    };
    ensure!(
        name.len() <= 64
            && first.is_ascii_lowercase()
            && bytes
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'-'))
            && name != "."
            && name != ".."
            && !is_hex64(name),
        "E_PLUGIN_NAME: expected lowercase alias matching [a-z][a-z0-9.-]* (not a 64-char hex digest)"
    );
    Ok(())
}

fn artifact_path(store: &Path, digest: &str) -> Result<PathBuf> {
    ensure!(
        is_hex64(digest),
        "E_PLUGIN_DIGEST: expected 64 lowercase SHA-256 hex digits"
    );
    Ok(store.join(format!("{digest}.wasm")))
}

fn registry_path(store: &Path) -> PathBuf {
    store.join(REGISTRY_FILE)
}

fn load_registry(store: &Path) -> Result<PluginRegistry> {
    let path = registry_path(store);
    let mut registry = match fs::symlink_metadata(&path) {
        Ok(meta) => {
            ensure!(
                regular_file(&meta),
                "E_PLUGIN_STORE: registry file must be a regular file"
            );
            let bytes = fs::read(&path).context("E_PLUGIN_STORE: cannot read registry")?;
            let parsed: PluginRegistry =
                serde_json::from_slice(&bytes).context("E_PLUGIN_STORE: invalid registry JSON")?;
            ensure!(
                parsed.schema_version == 1,
                "E_PLUGIN_STORE: unsupported registry schemaVersion"
            );
            parsed
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => PluginRegistry::default(),
        Err(error) => return Err(error).context("E_PLUGIN_STORE: cannot inspect registry"),
    };
    // Include any pre-existing content-addressed `.wasm` files in the store that predate plugins.json.
    if let Ok(entries) = fs::read_dir(store) {
        for entry in entries.flatten() {
            let file_name = entry.file_name();
            let Some(name) = file_name.to_str() else {
                continue;
            };
            let Some(digest) = name.strip_suffix(".wasm") else {
                continue;
            };
            if is_hex64(digest) && !registry.plugins.contains_key(digest) {
                let bytes = entry.metadata().map(|m| m.len() as usize).unwrap_or(0);
                registry.plugins.insert(
                    digest.to_owned(),
                    PluginRecord {
                        sha256: digest.to_owned(),
                        name: None,
                        profile: "invoke-v1".into(),
                        bytes,
                        activation: ActivationState::Installed,
                    },
                );
            }
        }
    }
    Ok(registry)
}

fn save_registry(store: &Path, registry: &PluginRegistry) -> Result<()> {
    fs::create_dir_all(store)?;
    let path = registry_path(store);
    let mut staging = tempfile::NamedTempFile::new_in(store)?;
    staging.write_all(&serde_json::to_vec_pretty(registry)?)?;
    staging.as_file().sync_all()?;
    staging
        .persist(&path)
        .map_err(|error| error.error)
        .context("E_PLUGIN_STORE: cannot write registry")?;
    Ok(())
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

fn resolve_record<'a>(registry: &'a PluginRegistry, target: &str) -> Result<&'a PluginRecord> {
    if is_hex64(target) {
        return registry.plugins.get(target).ok_or_else(|| {
            anyhow::anyhow!("E_PLUGIN_NOT_FOUND: plugin {target} is not installed")
        });
    }
    let matches: Vec<&PluginRecord> = registry
        .plugins
        .values()
        .filter(|r| r.name.as_deref() == Some(target))
        .collect();
    match matches.len() {
        0 => bail!("E_PLUGIN_NOT_FOUND: plugin `{target}` is not installed"),
        1 => Ok(matches[0]),
        _ => bail!("E_PLUGIN_AMBIGUOUS: multiple plugins match `{target}`"),
    }
}

fn install(
    store: &Path,
    source: &Path,
    digest: &str,
    name: Option<&str>,
    enable: bool,
) -> Result<PluginRecord> {
    let path = artifact_path(store, digest)?;
    if let Some(alias) = name {
        validate_plugin_name(alias)?;
    }
    let bytes = pinned_bytes(source, digest)?;
    PureComponent::compile(&bytes)?;
    let mut registry = load_registry(store)?;
    if let Some(alias) = name
        && registry
            .plugins
            .values()
            .any(|existing| existing.sha256 != digest && existing.name.as_deref() == Some(alias))
    {
        bail!("E_PLUGIN_CONFLICT: plugin name `{alias}` is already assigned to a different digest");
    }
    fs::create_dir_all(store)?;
    let mut staging = tempfile::NamedTempFile::new_in(store)?;
    staging.write_all(&bytes)?;
    staging.as_file().sync_all()?;
    match staging.persist_noclobber(&path) {
        Ok(_) => {}
        Err(error) if error.error.kind() == std::io::ErrorKind::AlreadyExists => {
            pinned_bytes(&path, digest)?;
        }
        Err(error) => return Err(error.error).context("E_PLUGIN_STORE: cannot publish artifact"),
    }
    let existing = registry.plugins.get(digest).cloned();
    let activation = if enable {
        ActivationState::Enabled
    } else {
        existing
            .as_ref()
            .map(|r| r.activation)
            .unwrap_or(ActivationState::Installed)
    };
    let final_name = name
        .map(str::to_owned)
        .or_else(|| existing.and_then(|r| r.name));
    let record = PluginRecord {
        sha256: digest.to_owned(),
        name: final_name,
        profile: "invoke-v1".into(),
        bytes: bytes.len(),
        activation,
    };
    registry.plugins.insert(digest.to_owned(), record.clone());
    save_registry(store, &registry)?;
    Ok(record)
}

fn list(store: &Path) -> Result<Vec<Value>> {
    let registry = load_registry(store)?;
    let mut items = Vec::with_capacity(registry.plugins.len());
    for record in registry.plugins.values() {
        let intact = artifact_path(store, &record.sha256)
            .and_then(|p| pinned_bytes(&p, &record.sha256))
            .is_ok();
        items.push(json!({
            "sha256": record.sha256,
            "name": record.name,
            "profile": record.profile,
            "bytes": record.bytes,
            "activation": record.activation,
            "enabled": record.activation.is_enabled(),
            "intact": intact,
        }));
    }
    Ok(items)
}

fn resolve_and_verify(store: &Path, target: &str) -> Result<(PluginRecord, PureComponent)> {
    let registry = load_registry(store)?;
    let record = resolve_record(&registry, target)?.clone();
    let component = installed(store, &record.sha256)?;
    Ok((record, component))
}

fn set_activation(store: &Path, target: &str, activation: ActivationState) -> Result<PluginRecord> {
    let mut registry = load_registry(store)?;
    let digest = resolve_record(&registry, target)?.sha256.clone();
    if activation == ActivationState::Enabled {
        installed(store, &digest)?;
    }
    let record = registry
        .plugins
        .get_mut(&digest)
        .expect("resolved plugin present");
    record.activation = activation;
    let updated = record.clone();
    save_registry(store, &registry)?;
    Ok(updated)
}

fn remove(store: &Path, target: &str) -> Result<PluginRecord> {
    let mut registry = load_registry(store)?;
    let digest = resolve_record(&registry, target)?.sha256.clone();
    let record = registry
        .plugins
        .remove(&digest)
        .expect("resolved plugin present");
    let path = artifact_path(store, &digest)?;
    match fs::remove_file(&path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error).context("E_PLUGIN_STORE: cannot remove artifact"),
    }
    save_registry(store, &registry)?;
    Ok(record)
}

fn installed(store: &Path, digest: &str) -> Result<PureComponent> {
    PureComponent::compile(&pinned_bytes(&artifact_path(store, digest)?, digest)?)
}
