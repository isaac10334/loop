//! One local, host-selected kit slot. No fetch, install hooks, builds or execution.
//!
//! Supply a private store outside project control, on a local filesystem with
//! locking and atomic rename. Objects are write-once by this API; every resolve
//! verifies the stored manifest and exact tree. This is not protection against a
//! native process able to replace the registry itself or race use of a returned
//! path. Keep package-manager caches and build outputs outside the installation.
//! Approval is a compare-and-swap token for a trusted caller, **not** a signature,
//! authorization from package data, or proof of the claimed build provenance.

mod files;
mod manifest;

use std::{
    io::Write,
    path::{Path, PathBuf, absolute},
};

use anyhow::{Context, Result, ensure};
use loop_core::json::decode_strict_json;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub use manifest::{Changes, Kind, Manifest, Provider};

#[derive(Debug, Serialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    Install,
    Rollback,
}

/// Full before/after descriptions plus a provider-level diff for review.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    pub action: Action,
    pub generation: u64,
    pub active_sha256: Option<String>,
    pub active: Option<Manifest>,
    pub manifest_sha256: String,
    pub manifest: Manifest,
    pub changes: Changes,
    pub approval: String,
}

/// Snapshot verified at the time of resolution. A later activation or revoke
/// changes future resolutions only; dispose any consumers separately.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Resolved {
    pub generation: u64,
    pub manifest_sha256: String,
    pub manifest: Manifest,
    pub directory: PathBuf,
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct State {
    generation: u64,
    active: Option<String>,
    previous: Option<String>,
}

impl State {
    fn load(store: &Path) -> Result<Self> {
        let path = store.join("selection.json");
        if !files::exists(&path)? {
            return Ok(Self::default());
        }
        let state: Self = serde_json::from_value(decode_strict_json(&files::document(&path)?)?)?;
        ensure!(
            state.generation > 0
                && state
                    .active
                    .iter()
                    .chain(&state.previous)
                    .all(|p| manifest::pin(p))
                && (state.previous.is_none()
                    || (state.active.is_some() && state.previous != state.active)),
            "E_KIT_STATE"
        );
        Ok(state)
    }

    fn approval(&self, store: &Path, action: Action, hash: &str) -> Result<String> {
        Ok(digest(&serde_json::to_vec(&(
            "loop-kit-v1",
            store,
            action,
            self,
            hash,
        ))?))
    }

    fn current(&self, store: &Path) -> Result<Option<Manifest>> {
        self.active
            .as_ref()
            .map(|hash| snapshot(store, hash))
            .transpose()
    }

    fn preview(
        self,
        store: &Path,
        action: Action,
        hash: String,
        manifest: Manifest,
    ) -> Result<Preview> {
        ensure!(self.active.as_ref() != Some(&hash), "E_KIT_ALREADY_ACTIVE");
        let approval = self.approval(store, action, &hash)?;
        let active = self.current(store)?;
        let changes = manifest.changes(active.as_ref());
        Ok(Preview {
            action,
            generation: self.generation,
            active_sha256: self.active,
            active,
            manifest_sha256: hash,
            manifest,
            changes,
            approval,
        })
    }

    // The only visibility point is a single same-directory atomic replacement.
    // A failed write may leave an unselected object, never a partial selection.
    fn commit(self, store: &Path, next: Option<&str>) -> Result<u64> {
        let state = Self {
            generation: self.generation.checked_add(1).context("E_KIT_GENERATION")?,
            previous: if next.is_some() { self.active } else { None },
            active: next.map(str::to_owned),
        };
        let mut temp = tempfile::NamedTempFile::new_in(store)?;
        temp.write_all(&serde_json::to_vec(&state)?)?;
        temp.as_file().sync_all()?;
        temp.persist(store.join("selection.json"))?;
        Ok(state.generation)
    }
}

fn snapshot(store: &Path, hash: &str) -> Result<Manifest> {
    let object = files::object(store, hash);
    let bytes = files::document(&object.join("manifest.json"))?;
    ensure!(digest(&bytes) == hash, "E_KIT_PIN: stored manifest");
    let manifest = Manifest::parse(&bytes)?;
    files::exact_tree(&manifest, &object)?;
    files::verify(&manifest, &object.join("files"), None)?;
    Ok(manifest)
}

fn resolved(store: &Path, hash: String, manifest: Manifest, generation: u64) -> Resolved {
    Resolved {
        directory: files::object(store, &hash).join("files"),
        generation,
        manifest_sha256: hash,
        manifest,
    }
}

/// Read-only review of a strict JSON manifest and its adjacent pinned files.
pub fn preview(registry: &Path, manifest: &Path) -> Result<Preview> {
    let store = absolute(registry)?;
    let path = absolute(manifest)?;
    let bytes = files::document(&path)?;
    let kit = Manifest::parse(&bytes)?;
    files::verify(&kit, path.parent().context("E_KIT_PATH")?, None)?;
    State::load(&store)?.preview(&store, Action::Install, digest(&bytes), kit)
}

/// Recheck the exact preview under an OS writer lock and publish verified copies.
pub fn install(registry: &Path, manifest: &Path, approval: &str) -> Result<Resolved> {
    let store = absolute(registry)?;
    let path = absolute(manifest)?;
    let bytes = files::document(&path)?;
    let hash = digest(&bytes);
    // A rejected initial install must not initialize a directory. Recheck
    // under the writer lock even if the store didn't exist at review time.
    if !files::exists(&store)? {
        ensure!(
            State::default().approval(&store, Action::Install, &hash)? == approval,
            "E_KIT_APPROVAL"
        );
    }
    let _lock = files::lock(&store)?;
    let state = State::load(&store)?;
    ensure!(
        state.approval(&store, Action::Install, &hash)? == approval,
        "E_KIT_APPROVAL"
    );
    ensure!(state.active.as_ref() != Some(&hash), "E_KIT_ALREADY_ACTIVE");
    state.current(&store)?;
    let kit = Manifest::parse(&bytes)?;
    files::publish(
        &store,
        path.parent().context("E_KIT_PATH")?,
        &kit,
        &bytes,
        &files::object(&store, &hash),
    )?;
    let verified = snapshot(&store, &hash)?;
    let generation = state.commit(&store, Some(&hash))?;
    Ok(resolved(&store, hash, verified, generation))
}

/// Offline lookup. Never repairs, rebuilds, fetches or silently falls back.
pub fn resolve(registry: &Path) -> Result<Resolved> {
    let store = absolute(registry)?;
    let state = State::load(&store)?;
    let hash = state.active.context("E_KIT_INACTIVE")?;
    let manifest = snapshot(&store, &hash)?;
    Ok(resolved(&store, hash, manifest, state.generation))
}

/// Review the previous verified selection without touching the source tree.
pub fn preview_rollback(registry: &Path) -> Result<Preview> {
    let store = absolute(registry)?;
    let state = State::load(&store)?;
    let hash = state.previous.clone().context("E_KIT_NO_ROLLBACK")?;
    let manifest = snapshot(&store, &hash)?;
    state.preview(&store, Action::Rollback, hash, manifest)
}

/// Swap active and previous. An install approval cannot authorize rollback.
pub fn rollback(registry: &Path, approval: &str) -> Result<Resolved> {
    let store = absolute(registry)?;
    let _lock = files::lock(&store)?;
    let state = State::load(&store)?;
    let hash = state.previous.clone().context("E_KIT_NO_ROLLBACK")?;
    ensure!(
        state.approval(&store, Action::Rollback, &hash)? == approval,
        "E_KIT_APPROVAL"
    );
    state.current(&store)?;
    let manifest = snapshot(&store, &hash)?;
    let generation = state.commit(&store, Some(&hash))?;
    Ok(resolved(&store, hash, manifest, generation))
}

/// Retire this selection and its rollback pointer even if stored files were
/// corrupted. Retain the generation tombstone to prevent replay of old approvals.
pub fn revoke(registry: &Path, expected_generation: u64) -> Result<()> {
    let store = absolute(registry)?;
    let _lock = files::lock(&store)?;
    let state = State::load(&store)?;
    ensure!(state.generation == expected_generation, "E_KIT_GENERATION");
    ensure!(state.active.is_some(), "E_KIT_INACTIVE");
    state.commit(&store, None)?;
    Ok(())
}
