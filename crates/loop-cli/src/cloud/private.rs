//! Explicit desk pairing for each transfer. The cache holds original bytes only;
//! neither a cached release nor its receipt grants online access or execution.
use super::{featured::lower_hex, pair};
use anyhow::{Context, Result, anyhow, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use clap::{Args, Subcommand};
use loop_cloud::{blob::sha256_hex, executor::validate_wit_world};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
};

const MAX_WASM: usize = 512 * 1024;
const MAX_BASE64: usize = MAX_WASM.div_ceil(3) * 4;

#[derive(Subcommand)]
pub enum Command {
    /// Approve the exact local Wasm bytes (at most 512 KiB) in the browser.
    Publish {
        #[command(flatten)]
        desk: Desk,
        #[arg(long)]
        wasm: PathBuf,
        #[arg(long)]
        name: String,
        #[arg(long)]
        version: String,
        #[arg(long)]
        world: String,
        #[arg(long, requires = "parent_digest")]
        parent_release_id: Option<String>,
        #[arg(long, requires = "parent_release_id")]
        parent_digest: Option<String>,
    },
    /// Approve a pinned fetch in the browser and cache the verified original.
    Fetch(Retrieve),
    /// Verify a previously fetched original using all the receipt pins. Never connects.
    Offline {
        #[command(flatten)]
        retrieve: Retrieve,
        #[command(flatten)]
        registry: Registry,
    },
}

// Building every nested clap parser on the root parser's stack overflows the
// Windows debug binary. Populate this branch only when `private` is selected.
impl Args for Command {
    fn augment_args(cmd: clap::Command) -> clap::Command {
        cmd.subcommand_required(true)
            .arg_required_else_help(true)
            .defer(Self::augment_subcommands)
    }

    fn augment_args_for_update(cmd: clap::Command) -> clap::Command {
        cmd.defer(Self::augment_subcommands_for_update)
    }
}

#[derive(Args)]
pub struct Desk {
    /// Trusted HTTPS origin or http://localhost:8791 for the local desk.
    #[arg(long)]
    origin: String,
    /// Desk organization UUID, not the registry ID.
    #[arg(long)]
    org_id: String,
    /// Desk project UUID, not the registry ID.
    #[arg(long)]
    project_id: String,
}

#[derive(Args, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Registry {
    #[arg(long)]
    registry_org_id: String,
    #[arg(long)]
    registry_project_id: String,
}

#[derive(Args, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct ReleasePin {
    /// Exact release ID (32 lowercase hex digits).
    #[arg(long)]
    release_id: String,
    /// SHA-256 of the original (64 lowercase hex digits).
    #[arg(long)]
    digest: String,
}

impl ReleasePin {
    fn check(&self) -> Result<()> {
        ensure!(
            lower_hex(&self.release_id, 32) && lower_hex(&self.digest, 64),
            "invalid release pin"
        );
        Ok(())
    }
}

#[derive(Args)]
pub struct Retrieve {
    #[command(flatten)]
    desk: Desk,
    #[command(flatten)]
    pin: ReleasePin,
    /// Private local directory for verified Wasm originals.
    #[arg(long)]
    cache: PathBuf,
    /// New file; never replaces existing output.
    #[arg(long)]
    out: PathBuf,
}

#[derive(Deserialize)]
struct Release {
    #[serde(flatten)]
    pin: ReleasePin,
    name: String,
    version: String,
    world: String,
    parent: Option<ReleasePin>,
    capabilities: Vec<String>,
}

#[derive(Deserialize)]
struct Receipt {
    #[serde(flatten)]
    registry: Registry,
    release: Release,
    #[serde(rename = "wasmBase64")]
    wasm: Option<String>,
}

fn uuid(s: &str) -> bool {
    s.len() == 36
        && s.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_hexdigit() && !b.is_ascii_uppercase(),
        })
}

impl Desk {
    fn root(&self) -> Result<reqwest::Url> {
        ensure!(
            uuid(&self.org_id) && uuid(&self.project_id),
            "expected desk organization and project UUIDs"
        );
        pair::desk_origin(&self.origin)
    }

    async fn execute(&self, intent: Value, payload: Value) -> Result<Receipt> {
        let start = json!({"intent":intent, "orgId":self.org_id, "projectId":self.project_id});
        let value = pair::registry(self.root()?, start, payload, MAX_BASE64 + 16 * 1024).await?;
        let receipt: Receipt =
            serde_json::from_value(value).map_err(|_| anyhow!("invalid registry receipt"))?;
        receipt.release.pin.check()?;
        if let Some(parent) = &receipt.release.parent {
            parent.check()?;
        }
        Ok(receipt)
    }

    // Select only the public pin fields. Never persist or display raw server JSON.
    fn pins(&self, registry: &Registry, pin: &ReleasePin) -> Result<Value> {
        ensure!(
            registry
                .registry_org_id
                .strip_prefix("org_")
                .is_some_and(|s| lower_hex(s, 16))
                && registry
                    .registry_project_id
                    .strip_prefix("prj_")
                    .is_some_and(|s| lower_hex(s, 16)),
            "invalid registry organization or project ID"
        );
        Ok(json!({
            "origin":self.root()?.origin().ascii_serialization(),
            "orgId":self.org_id, "projectId":self.project_id,
            "registryOrgId":registry.registry_org_id, "registryProjectId":registry.registry_project_id,
            "releaseId":pin.release_id, "digest":pin.digest
        }))
    }
}

fn check_component(bytes: &[u8]) -> Result<()> {
    ensure!(bytes.len() <= MAX_WASM, "private Wasm exceeds 512 KiB");
    ensure!(
        bytes.starts_with(b"\0asm\x0d\0\x01\0"),
        "expected a Wasm Component header"
    );
    Ok(())
}

fn read_wasm(path: &Path) -> Result<Vec<u8>> {
    ensure!(
        fs::symlink_metadata(path)?.is_file(),
        "expected a regular Wasm file"
    );
    let mut bytes = Vec::new();
    fs::File::open(path)?
        .take(MAX_WASM as u64 + 1)
        .read_to_end(&mut bytes)?;
    check_component(&bytes)?;
    Ok(bytes)
}

fn create(path: &Path, bytes: &[u8]) -> Result<()> {
    let dir = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let mut staged = tempfile::NamedTempFile::new_in(dir)?;
    staged.write_all(bytes)?;
    staged.as_file().sync_all()?;
    staged
        .persist_noclobber(path)
        .context("could not create new private file")?;
    Ok(())
}

impl Retrieve {
    async fn run(self, offline: Option<Registry>) -> Result<Value> {
        self.pin.check()?;
        ensure!(!self.out.try_exists()?, "output already exists");
        let (registry, fetched) = if let Some(registry) = offline {
            (registry, None)
        } else {
            let intent = json!({"action":"fetch", "releaseId":self.pin.release_id, "digest":self.pin.digest});
            let receipt = self.desk.execute(intent, json!({})).await?;
            ensure!(
                receipt.release.pin == self.pin,
                "unexpected fetched release"
            );
            let encoded = receipt.wasm.context("missing private Wasm")?;
            ensure!(encoded.len() <= MAX_BASE64, "private Wasm too large");
            let bytes = BASE64
                .decode(encoded)
                .map_err(|_| anyhow!("invalid private Wasm encoding"))?;
            check_component(&bytes)?;
            (receipt.registry, Some(bytes))
        };
        let pins = self.desk.pins(&registry, &self.pin)?;
        // Hash the structured tuple, never a remote filename or a digest alone.
        let key = sha256_hex(&serde_json::to_vec(&[
            &pins["origin"],
            &pins["orgId"],
            &pins["projectId"],
            &pins["registryOrgId"],
            &pins["registryProjectId"],
            &pins["releaseId"],
            &pins["digest"],
        ])?);
        let cached = self.cache.join(format!("{key}.wasm"));
        let online = fetched.is_some();
        let bytes = match fetched {
            Some(bytes) => bytes,
            None => read_wasm(&cached).context("cannot read pinned offline original")?,
        };
        ensure!(
            sha256_hex(&bytes) == self.pin.digest,
            "private Wasm digest mismatch"
        );
        if online {
            fs::create_dir_all(&self.cache)?;
            if cached.try_exists()? {
                ensure!(read_wasm(&cached)? == bytes, "cached original mismatch");
            } else {
                create(&cached, &bytes)?;
            }
        }
        create(&self.out, &bytes)?;
        Ok(pins)
    }
}

pub(super) async fn run(command: Command) -> Result<()> {
    let pins = match command {
        Command::Publish {
            desk,
            wasm,
            name,
            version,
            world,
            parent_release_id,
            parent_digest,
        } => {
            ensure!(
                [&name, &version].iter().all(|s| {
                    (1..=64).contains(&s.len())
                        && s.as_bytes()[0].is_ascii_alphanumeric()
                        && s.bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
                }),
                "invalid private release name or version"
            );
            ensure!(
                world.trim() == world && validate_wit_world(&world).is_ok(),
                "invalid private release world"
            );
            let parent = parent_release_id
                .zip(parent_digest)
                .map(|(release_id, digest)| ReleasePin { release_id, digest });
            let bytes = read_wasm(&wasm)?;
            let digest = sha256_hex(&bytes);
            let mut intent = json!({"action":"publish", "name":name, "version":version, "world":world, "digest":digest});
            if let Some(pin) = &parent {
                pin.check()?;
                intent["parent"] = json!(pin);
            }
            let receipt = desk
                .execute(intent, json!({"wasmBase64":BASE64.encode(bytes)}))
                .await?;
            let release = receipt.release;
            ensure!(
                release.pin.digest == digest
                    && release.name == name
                    && release.version == version
                    && release.world == world
                    && release.parent == parent
                    && release.capabilities.is_empty(),
                "unexpected published release"
            );
            desk.pins(&receipt.registry, &release.pin)?
        }
        Command::Fetch(retrieve) => retrieve.run(None).await?,
        Command::Offline { retrieve, registry } => retrieve.run(Some(registry)).await?,
    };
    println!("{pins}");
    Ok(())
}
