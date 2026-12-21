//! Deterministic transport of one exact kit. Only the existing checked manifest
//! supplies paths. Downloads have no archive permissions, links or entry points.
use super::{Manifest, digest, files, manifest};
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs,
    io::Write,
    path::{Path, PathBuf, absolute},
};

pub const MAX_PACKAGE_BYTES: usize = 16 << 20;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Package {
    schema: u8,
    manifest: String,
    blobs: BTreeMap<String, String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    pub manifest_sha256: String,
    pub package_sha256: String,
    pub size_bytes: usize,
}

fn receipt(package: &[u8], manifest: &[u8]) -> Receipt {
    Receipt {
        manifest_sha256: digest(manifest),
        package_sha256: digest(package),
        size_bytes: package.len(),
    }
}

fn parse(bytes: &[u8]) -> Result<Manifest> {
    ensure!(bytes.len() as u64 <= files::MANIFEST_LIMIT, "E_KIT_SIZE");
    let kit = Manifest::parse(bytes)?;
    for path in kit.providers.iter().flat_map(|p| p.files.keys()) {
        ensure!(
            !path
                .split('/')
                .next()
                .unwrap_or_default()
                .eq_ignore_ascii_case("kit.json"),
            "E_KIT_PATH: kit.json reserved"
        );
    }
    Ok(kit)
}

/// Capture named files once. Never enumerate or include adjacent unlisted files.
pub fn pack(manifest: &Path) -> Result<(Receipt, Vec<u8>)> {
    let path = absolute(manifest)?;
    let bytes = files::document(&path)?;
    let kit = parse(&bytes)?;
    let mut package = Package {
        schema: 1,
        manifest: STANDARD.encode(&bytes),
        blobs: BTreeMap::new(),
    };
    files::capture(
        &kit,
        path.parent().context("E_KIT_PATH")?,
        MAX_PACKAGE_BYTES as u64,
        |_, hash, data| {
            package
                .blobs
                .entry(hash.to_owned())
                .or_insert_with(|| STANDARD.encode(data));
            Ok(())
        },
    )?;
    let payload = serde_json::to_vec(&package)?;
    ensure!(payload.len() <= MAX_PACKAGE_BYTES, "E_KIT_SIZE");
    Ok((receipt(&payload, &bytes), payload))
}

/// Save a new transport file without replacing a previous result.
pub fn pack_to(manifest: &Path, output: &Path) -> Result<Receipt> {
    let output = absolute(output)?;
    ensure!(!files::exists(&output)?, "E_KIT_EXISTS");
    let (receipt, bytes) = pack(manifest)?;
    let mut temp = tempfile::NamedTempFile::new_in(output.parent().context("E_KIT_PATH")?)?;
    temp.write_all(&bytes)?;
    temp.persist_noclobber(output)?;
    Ok(receipt)
}

struct Checked {
    kit: Manifest,
    manifest: Vec<u8>,
    blobs: BTreeMap<String, Vec<u8>>,
}

fn check(bytes: &[u8]) -> Result<Checked> {
    // Canonical base64 and hex contain no colons. Reject oversized maps before
    // allocating their entries; exact re-encoding also excludes duplicate keys.
    ensure!(
        bytes.len() <= MAX_PACKAGE_BYTES && bytes.iter().filter(|&&b| b == b':').count() <= 515,
        "E_KIT_SIZE"
    );
    let package: Package = serde_json::from_slice(bytes)?;
    ensure!(
        package.schema == 1 && serde_json::to_vec(&package)? == bytes,
        "E_KIT_ENCODING"
    );
    let manifest = STANDARD.decode(package.manifest)?;
    let kit = parse(&manifest)?;
    let mut blobs = BTreeMap::new();
    let mut left = MAX_PACKAGE_BYTES;
    for pin in kit.providers.iter().flat_map(|p| p.files.values()) {
        if !blobs.contains_key(pin) {
            let data = STANDARD.decode(package.blobs.get(pin).context("E_KIT_MISSING_BLOB")?)?;
            ensure!(digest(&data) == *pin, "E_KIT_PIN: file");
            blobs.insert(pin.clone(), data);
        }
        left = left.checked_sub(blobs[pin].len()).context("E_KIT_SIZE")?;
    }
    ensure!(blobs.len() == package.blobs.len(), "E_KIT_EXTRA_BLOB");
    Ok(Checked {
        kit,
        manifest,
        blobs,
    })
}

/// Validate all bytes without filesystem access, staging or execution.
pub fn inspect(bytes: &[u8]) -> Result<(Receipt, Manifest)> {
    let checked = check(bytes)?;
    Ok((receipt(bytes, &checked.manifest), checked.kit))
}

/// Extract only after matching the independently supplied manifest pin. Use a
/// fresh directory under an existing private parent, never a project or slot.
pub fn unpack(bytes: &[u8], expected: &str, parent: &Path) -> Result<PathBuf> {
    ensure!(manifest::pin(expected), "E_KIT_PIN: manifest");
    let checked = check(bytes)?;
    ensure!(digest(&checked.manifest) == expected, "E_KIT_PIN: manifest");
    let parent = absolute(parent)?;
    ensure!(
        files::exists(&parent)? && parent.is_dir(),
        "E_KIT_DIRECTORY"
    );
    let temp = tempfile::Builder::new().prefix("kit-").tempdir_in(parent)?;
    for (name, hash) in checked.kit.providers.iter().flat_map(|p| &p.files) {
        let dest = temp.path().join(name);
        fs::create_dir_all(dest.parent().context("E_KIT_PATH")?)?;
        files::write(&dest, &checked.blobs[hash])?;
    }
    files::write(&temp.path().join("kit.json"), &checked.manifest)?;
    Ok(temp.keep().join("kit.json"))
}

pub fn unpack_file(package: &Path, expected: &str, parent: &Path) -> Result<PathBuf> {
    unpack(
        &files::bounded(&absolute(package)?, MAX_PACKAGE_BYTES as u64)?,
        expected,
        parent,
    )
}
