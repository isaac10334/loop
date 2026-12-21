//! Local composition profiles. Parsing, verifying and linking never execute a
//! guest, issue a grant or evaluate project code. Artifacts are captured once.
use crate::composition::{Node, compose};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, fs::File, io::Read, path::Path};

/// A path is a portable filename in the directory of the profile, never a URL.
#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Artifact {
    pub file: String,
    pub sha256: String,
}

/// Exact import identities map to component IDs or an explicit `$host` port.
#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Selection {
    pub id: String,
    pub file: String,
    pub sha256: String,
    #[serde(default)]
    pub bindings: BTreeMap<String, String>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Profile {
    pub version: u32,
    pub root: String,
    pub component: Vec<Selection>,
    pub program: Option<Artifact>,
}

/// Captured content. A profile digest covers the selection *and* the artifact
/// digests. Neither this value nor the resulting Component carries authority.
pub struct Linked {
    profile: Profile,
    digest: String,
    bytes: Vec<u8>,
    program: Option<Vec<u8>>,
}

pub(crate) fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub(crate) fn read(path: &Path, max: u64) -> Result<Vec<u8>> {
    let metadata = path.symlink_metadata()?;
    ensure!(
        metadata.is_file() && metadata.len() <= max,
        "E_PROFILE_FILE: expected bounded regular file"
    );
    let file = File::open(path)?;
    ensure!(file.metadata()?.is_file(), "E_PROFILE_FILE: not regular");
    let mut bytes = Vec::new();
    file.take(max + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() as u64 <= max, "E_PROFILE_FILE: byte limit");
    Ok(bytes)
}

/// Validate a flat bundle member before joining it to a trusted directory.
pub fn check_filename(name: &str) -> Result<()> {
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    let device = matches!(stem.as_str(), "CON" | "NUL" | "PRN" | "AUX")
        || (stem.len() == 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.as_bytes()[3].is_ascii_digit());
    ensure!(
        !device
            && name.len() <= 160
            && name
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_alphanumeric)
            && name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
            && !name.ends_with('.'),
        "E_PROFILE_PATH: expected portable filename, got {name:?}"
    );
    Ok(())
}

fn asset(dir: &Path, name: &str, max: u64) -> Result<Vec<u8>> {
    check_filename(name)?;
    read(&dir.join(name), max).with_context(|| format!("E_PROFILE_FILE: {name}"))
}

impl loop_core::host_plan::native::NativeKit for Linked {
    fn selection(&self) -> loop_core::host_plan::native::Selection {
        use loop_core::host_plan::{VersionedId, native::Selection};
        Selection {
            kit: VersionedId {
                id: "loop:kit/component".into(),
                version: env!("CARGO_PKG_VERSION").into(),
            },
            profile: VersionedId {
                id: "loopkit:runtime/application".into(),
                version: "0.1.0".into(),
            },
            application: self.component_sha256(),
            config: self.sha256().into(),
            options: serde_json::json!({"root":self.profile.root,"program":self.profile.program.as_ref().map(|a|&a.sha256)}),
        }
    }
}

impl Linked {
    /// Verify pins and bind the exact import closure. Only the root is exported.
    pub fn load(path: impl AsRef<Path>) -> Result<Self> {
        let path = path.as_ref();
        let dir = path.parent().context("E_PROFILE_PATH: missing parent")?;
        let source = read(path, 256 * 1024)?;
        let profile: Profile = toml::from_str(std::str::from_utf8(&source)?)?;
        ensure!(profile.version == 1, "E_PROFILE_VERSION: require version 1");
        ensure!(
            (1..=32).contains(&profile.component.len()),
            "E_PROFILE_NODES: require 1..=32 Components"
        );
        let program = profile
            .program
            .as_ref()
            .map(|p| -> Result<_> {
                let bytes = asset(dir, &p.file, 8 << 20)?;
                ensure!(digest(&bytes) == p.sha256, "E_PROGRAM_PIN: {}", p.file);
                Ok(bytes)
            })
            .transpose()?;
        let mut nodes = Vec::new();
        let mut remaining = 64 << 20;
        for node in &profile.component {
            ensure!(
                !node.id.contains(':')
                    && node.id.trim() == node.id
                    && !node.id.chars().any(char::is_control),
                "E_PROFILE_ID: ambiguous importer name"
            );
            let bytes = asset(dir, &node.file, remaining.min(32 << 20))?;
            remaining -= bytes.len() as u64;
            nodes.push(Node {
                id: node.id.clone(),
                sha256: node.sha256.clone(),
                bytes,
                bindings: node.bindings.clone(),
            });
        }
        let bytes = compose(&profile.root, nodes)?;
        Ok(Self {
            profile,
            digest: digest(&source),
            bytes,
            program,
        })
    }

    pub fn profile(&self) -> &Profile {
        &self.profile
    }
    pub fn sha256(&self) -> &str {
        &self.digest
    }
    pub fn component(&self) -> &[u8] {
        &self.bytes
    }
    pub fn program(&self) -> Option<&[u8]> {
        self.program.as_deref()
    }
    pub fn component_sha256(&self) -> String {
        digest(&self.bytes)
    }

    /// The static linker rejects shared non-WASI outer ports. A grant is for
    /// this importer, never the root or every consumer of the same provider.
    pub fn importer(&self, interface: &str) -> Option<&str> {
        self.profile
            .component
            .iter()
            .find(|node| node.bindings.get(interface).is_some_and(|id| id == "$host"))
            .map(|node| node.id.as_str())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn filenames_cannot_select_another_directory() {
        for name in [
            "",
            "..",
            "../x",
            "a/b",
            "a\\b",
            "file:stream",
            "COM1.toml",
            "lpt5",
            "nul.wasm",
            "CON.txt.wasm",
            "x.",
            "X:\\app",
        ] {
            assert!(
                asset(Path::new("."), name, 1)
                    .unwrap_err()
                    .to_string()
                    .contains("E_PROFILE_PATH")
            );
        }
    }
    #[test]
    fn reject_duplicate_bindings_and_self_grants() {
        let base = "version = 1\nroot = 'x'\n[[component]]\nid='x'\nfile='x'\nsha256='x'\n";
        assert!(toml::from_str::<Profile>(base).is_ok());
        for extra in ["grant=true", "[component.bindings]\nx='a'\nx='b'"] {
            assert!(toml::from_str::<Profile>(&format!("{base}{extra}")).is_err());
        }
    }
}
