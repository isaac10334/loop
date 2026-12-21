use std::collections::{BTreeMap, BTreeSet};

use anyhow::{Context, Result, ensure};
use loop_core::json::decode_strict_json;
use serde::{Deserialize, Serialize};
use wasmparser::names::{ComponentName, ComponentNameKind};

/// Exact local package description. Provenance is recorded, not attested:
/// only the manifest bytes and individually named files are verified here.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Manifest {
    pub schema: u32,
    pub name: String,
    pub version: String,
    pub target: String,
    pub contract: String,
    pub source_sha256: String,
    pub lock_sha256: String,
    pub toolchain: String,
    pub providers: Vec<Provider>,
}

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Provider {
    pub id: String,
    pub kind: Kind,
    /// Portable relative paths, each owned by exactly one provider.
    pub files: BTreeMap<String, String>,
}

/// Classification only: no loader, build step or permission is implied.
#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum Kind {
    Cargo,
    Npm,
    Component,
    NativeExecutable,
    DevelopmentPlanner,
}

/// Provider IDs. Both complete manifests accompany the diff, including the
/// target and provenance (which can change without changing any provider).
#[derive(Debug, Default, Serialize)]
pub struct Changes {
    pub added: Vec<String>,
    pub modified: Vec<String>,
    pub removed: Vec<String>,
}

pub(super) fn pin(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn label(s: &str) -> bool {
    (1..=128).contains(&s.len())
        && s.as_bytes()[0].is_ascii_alphanumeric()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
}

fn portable(part: &str) -> bool {
    if part.is_empty()
        || part.ends_with('.')
        || !part
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.+@".contains(&b))
    {
        return false;
    }
    // Windows device names alias devices even with a file extension.
    let stem = part
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    !matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        && !(stem.len() == 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.as_bytes()[3].is_ascii_digit())
}

impl Manifest {
    pub(super) fn parse(bytes: &[u8]) -> Result<Self> {
        let value = decode_strict_json(bytes)?;
        // Serde also accepts positional arrays for structs. A reviewable kit
        // must spell out every metadata field and provider by name.
        ensure!(
            value["providers"]
                .as_array()
                .is_some_and(|providers| providers.iter().all(serde_json::Value::is_object)),
            "E_KIT_PROVIDERS"
        );
        let kit: Self = serde_json::from_value(value)?;
        ensure!(
            kit.schema == 1 && label(&kit.name) && label(&kit.target),
            "E_KIT_IDENTITY"
        );
        ensure!(
            kit.version.len() <= 128 && semver::Version::parse(&kit.version).is_ok(),
            "E_KIT_VERSION"
        );
        ensure!(
            kit.contract.len() <= 256
                && matches!(ComponentName::new(&kit.contract, 0)?.kind(), ComponentNameKind::Interface(i) if i.version(None)?.is_some()),
            "E_KIT_CONTRACT"
        );
        ensure!(
            pin(&kit.source_sha256)
                && pin(&kit.lock_sha256)
                && !kit.toolchain.trim().is_empty()
                && kit.toolchain.len() <= 512
                && !kit.toolchain.chars().any(char::is_control),
            "E_KIT_PROVENANCE"
        );
        ensure!((1..=32).contains(&kit.providers.len()), "E_KIT_PROVIDERS");
        let mut ids = BTreeSet::new();
        let mut paths = BTreeMap::new();
        let mut left = 512usize;
        for provider in &kit.providers {
            ensure!(
                label(&provider.id)
                    && ids.insert(provider.id.to_ascii_lowercase())
                    && !provider.files.is_empty(),
                "E_KIT_PROVIDER: {}",
                provider.id
            );
            left = left
                .checked_sub(provider.files.len())
                .context("E_KIT_FILE_COUNT")?;
            for (path, hash) in &provider.files {
                ensure!(pin(hash), "E_KIT_PIN: {path}");
                ensure!(
                    path.len() <= 240
                        && path.split('/').count() <= 16
                        && path.split('/').all(portable),
                    "E_KIT_PATH: {path}"
                );
                // Check directory spelling too: A/x and a/y must not result in
                // different trees on case-sensitive and insensitive systems.
                for end in path
                    .match_indices('/')
                    .map(|(idx, _)| idx)
                    .chain([path.len()])
                {
                    let prefix = &path[..end];
                    let directory = end != path.len();
                    if let Some(old) =
                        paths.insert(prefix.to_ascii_lowercase(), (prefix, directory))
                    {
                        ensure!(directory && old == (prefix, true), "E_KIT_ALIAS: {path}");
                    }
                }
            }
        }
        Ok(kit)
    }

    pub(super) fn changes(&self, active: Option<&Self>) -> Changes {
        let mut diff = Changes::default();
        let mut before: BTreeMap<_, _> = active
            .into_iter()
            .flat_map(|m| &m.providers)
            .map(|p| (&p.id, p))
            .collect();
        for provider in &self.providers {
            match before.remove(&provider.id) {
                None => diff.added.push(provider.id.clone()),
                Some(old) if old != provider => diff.modified.push(provider.id.clone()),
                _ => {}
            }
        }
        diff.removed = before.into_keys().cloned().collect();
        diff
    }
}
