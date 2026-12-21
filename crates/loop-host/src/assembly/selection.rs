//! Offline selection against recipient pins. Candidate paths are supplied by
//! the host, never by a manifest. No registry lookup or dependency execution.
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf, absolute},
};

use anyhow::{Context, Result, ensure};
use loop_core::json::decode_strict_json;
use serde::{Deserialize, Serialize};

use super::{Action, Kind, Manifest, Preview, State, digest, files, manifest};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Requirements {
    schema: u32,
    manifest_sha256: String,
    contract: String,
    target: String,
    providers: BTreeMap<String, Kind>,
    locks: Vec<String>,
}

impl Requirements {
    fn verify(&self, kit: &Manifest) -> Result<()> {
        ensure!(self.contract == kit.contract, "E_KIT_CONTRACT");
        ensure!(self.target == kit.target, "E_KIT_TARGET");
        ensure!(
            self.providers.len() == kit.providers.len()
                && kit
                    .providers
                    .iter()
                    .all(|p| self.providers.get(&p.id) == Some(&p.kind)),
            "E_KIT_PROVIDERS"
        );
        // The workshop's two disjoint path-to-digest maps cover every file.
        // The recipient, not a filename heuristic, identifies dependency locks.
        let mut source: BTreeMap<_, _> = kit.providers.iter().flat_map(|p| &p.files).collect();
        let mut locks = BTreeMap::new();
        for name in &self.locks {
            locks.insert(name, source.remove(name).context("E_KIT_LOCK_PATH")?);
        }
        ensure!(
            !source.is_empty() && digest(&serde_json::to_vec(&source)?) == kit.source_sha256,
            "E_KIT_SOURCE_DIGEST"
        );
        ensure!(
            digest(&serde_json::to_vec(&locks)?) == kit.lock_sha256,
            "E_KIT_LOCK_DIGEST"
        );
        Ok(())
    }
}

/// A local path and a copy-only review. Stage rechecks the exact bytes, not
/// the path identity. The locator is not trusted for later execution.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Selection {
    pub manifest_path: PathBuf,
    #[serde(flatten)]
    pub review: Preview,
}

/// Locate one exact manifest and verify its declared target, provider set,
/// source and lock maps, then check each file before offering a stage review.
/// The caller must independently trust the requirements. This checks neither
/// toolchain provenance, package-manager semantics nor actual WIT linkage.
pub fn resolve_candidate(
    registry: &Path,
    requirements: &Path,
    candidates: &[PathBuf],
) -> Result<Selection> {
    ensure!((1..=32).contains(&candidates.len()), "E_KIT_CANDIDATES");
    let value = decode_strict_json(&files::document(&absolute(requirements)?)?)?;
    ensure!(value.is_object(), "E_KIT_REQUIREMENTS");
    let request: Requirements = serde_json::from_value(value)?;
    ensure!(
        request.schema == 1
            && manifest::pin(&request.manifest_sha256)
            && request.locks.len() <= 512,
        "E_KIT_REQUIREMENTS"
    );
    let mut found = None;
    for candidate in candidates {
        let path = absolute(candidate)?;
        let bytes = files::document(&path)?;
        if digest(&bytes) == request.manifest_sha256 {
            ensure!(found.is_none(), "E_KIT_AMBIGUOUS");
            found = Some((path, Manifest::parse(&bytes)?));
        }
    }
    let (manifest_path, kit) = found.context("E_KIT_NO_MATCH")?;
    request.verify(&kit)?;
    files::verify(&kit, manifest_path.parent().context("E_KIT_PATH")?, None)?;
    let store = absolute(registry)?;
    let review =
        State::load(&store)?.preview(&store, Action::Stage, request.manifest_sha256, kit)?;
    Ok(Selection {
        manifest_path,
        review,
    })
}
