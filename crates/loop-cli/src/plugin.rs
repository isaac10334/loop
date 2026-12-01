//! Explicitly selected, import-free CLI Components. Host-kit plugins are a different trust class.
use anyhow::{Context, Result, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use clap::{Args, Subcommand};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
};
use wasmtime::component::{
    Component, Linker,
    types::{ComponentItem, Type},
};
use wasmtime::{Config, Engine, Store, StoreLimitsBuilder};

const EXPORT: &str = "invoke-v1";
const MAX_ARTIFACT: usize = 4 * 1024 * 1024;
const MAX_IO: usize = 16 * 1024;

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
            let (engine, component) = installed(&options.store, &sha256)?;
            let output = invoke(&engine, &component, input.as_bytes())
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
    compile(&bytes)?;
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

fn installed(store: &Path, digest: &str) -> Result<(Engine, Component)> {
    compile(&pinned_bytes(&artifact_path(store, digest)?, digest)?)
}

fn byte_list(ty: Type) -> bool {
    matches!(ty, Type::List(list) if matches!(list.ty(), Type::U8))
}

fn compile(bytes: &[u8]) -> Result<(Engine, Component)> {
    let mut config = Config::new();
    config
        .consume_fuel(true)
        .wasm_component_model_async(false)
        .cranelift_opt_level(wasmtime::OptLevel::None);
    let engine = Engine::new(&config)?;
    // Do not accept textual WAT or serialized native Wasmtime artifacts here.
    let component = wasmtime::error::Context::context(
        Component::from_binary(&engine, bytes),
        "E_PLUGIN_COMPONENT: expected a valid binary Component",
    )?;
    validate_abi(&engine, &component)?;
    Ok((engine, component))
}

fn validate_abi(engine: &Engine, component: &Component) -> Result<()> {
    let ty = component.component_type();
    ensure!(
        ty.imports(engine).next().is_none(),
        "E_PLUGIN_IMPORTS: CLI Components must not declare any imports"
    );
    let mut exports = ty.exports(engine);
    let Some((name, export)) = exports.next() else {
        anyhow::bail!("E_PLUGIN_ABI: missing {EXPORT}");
    };
    ensure!(
        name == EXPORT && exports.next().is_none(),
        "E_PLUGIN_ABI: expected only the {EXPORT} export"
    );
    let ComponentItem::ComponentFunc(func) = export.ty else {
        anyhow::bail!("E_PLUGIN_ABI: {EXPORT} must be a function");
    };
    ensure!(
        func.params().len() == 1
            && func.params().all(|(_, ty)| byte_list(ty))
            && func.results().len() == 1
            && func.results().all(byte_list),
        "E_PLUGIN_ABI: {EXPORT} must take and return list<u8>"
    );
    Ok(())
}

fn invoke(engine: &Engine, component: &Component, input: &[u8]) -> Result<Vec<u8>> {
    // No WASI, inherited handles, provider registrations or host calls. Each call gets a new store.
    let limits = StoreLimitsBuilder::new()
        .memory_size(16 * 1024 * 1024)
        .memories(2)
        .instances(8)
        .tables(4)
        .table_elements(4096)
        .build();
    let mut store = Store::new(engine, limits);
    store.limiter(|state| state);
    store.set_fuel(5_000_000)?;
    store.set_hostcall_fuel(128 * 1024);
    let instance = Linker::new(engine).instantiate(&mut store, component)?;
    // Lift into an owned buffer before the Component's post-return can change its memory.
    let func = instance.get_typed_func::<(&[u8],), (Vec<u8>,)>(&mut store, EXPORT)?;
    let (output,) = func.call(&mut store, (input,))?;
    ensure!(output.len() <= MAX_IO, "output exceeds {MAX_IO} bytes");
    Ok(output)
}
