//! Portable immutable source snapshots (`loop-source-v1`), build recipes
//! (`loop-build-recipe-v1`), and checked Git change requests (`loop-change-v1`).
//!
//! Matches `@loop-kit/workspace` wire identities and SHA-256 digests byte-for-byte
//! without filesystem, Git, or network dependencies (`wasm32`-clean).

use serde::{Deserialize, Serialize};
use sha2::{Digest as Sha2Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

/// Maximum UTF-8 byte size for a serialized `SourceSnapshot`.
pub const MAX_SOURCE_BYTES: usize = 1024 * 1024;
/// Maximum file count in one `SourceSnapshot`.
pub const MAX_SOURCE_FILES: usize = 512;
/// Maximum pinned dependencies in one `SourceSnapshot`.
pub const MAX_DEPENDENCIES: usize = 128;
/// Maximum declared outputs in one `BuildRecipe`.
pub const MAX_RECIPE_OUTPUTS: usize = 32;

/// Validation or digest failure for workspace contracts.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct WorkspaceError(String);

impl WorkspaceError {
    fn msg(text: impl Into<String>) -> Self {
        Self(text.into())
    }
}

/// Compute `sha256:<64 lowercase hex>` over exact UTF-8 bytes.
pub fn content_digest(source: &str) -> String {
    format!("sha256:{:x}", Sha256::digest(source.as_bytes()))
}

/// Validate a `sha256:<64 lowercase hex>` digest string.
pub fn is_valid_digest(value: &str) -> bool {
    let Some(hex) = value.strip_prefix("sha256:") else {
        return false;
    };
    hex.len() == 64
        && hex
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn is_windows_reserved_device(segment: &str) -> bool {
    let stem = segment.split('.').next().unwrap_or(segment);
    let lower = stem.to_ascii_lowercase();
    matches!(lower.as_str(), "con" | "prn" | "aux" | "nul")
        || (lower.len() == 4
            && (lower.starts_with("com") || lower.starts_with("lpt"))
            && matches!(lower.as_bytes()[3], b'1'..=b'9'))
}

/// Whether a component profile or bundle member is a portable flat filename.
/// This profile reserves COM0 and LPT0 in addition to the usual device names.
pub fn is_profile_filename(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or_default();
    !is_windows_reserved_device(name)
        && !stem.eq_ignore_ascii_case("COM0")
        && !stem.eq_ignore_ascii_case("LPT0")
        && name.len() <= 160
        && name
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        && !name.ends_with('.')
}

/// Validate a portable virtual project path (rejects traversal, `.git`,
/// trailing dots, non-ASCII/special chars, and Windows reserved device names).
pub fn validate_source_path(path: &str) -> Result<&str, WorkspaceError> {
    if path.is_empty() || path.len() > 240 {
        return Err(WorkspaceError::msg(format!("Invalid source path: {path}")));
    }
    for segment in path.split('/') {
        if segment.is_empty()
            || segment == "."
            || segment == ".."
            || segment.ends_with('.')
            || segment.eq_ignore_ascii_case(".git")
            || is_windows_reserved_device(segment)
            || !segment
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
        {
            return Err(WorkspaceError::msg(format!("Invalid source path: {path}")));
        }
    }
    Ok(path)
}

/// Stable repository identity plus an immutable source revision.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PinnedAssetReference {
    pub repository: String,
    pub asset_id: String,
    pub revision: String,
}

/// Verified immutable `loop-source-v1` text-source closure.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SourceSnapshot {
    pub format: String,
    pub files: BTreeMap<String, String>,
    pub dependencies: Vec<PinnedAssetReference>,
    pub digest: String,
}

#[derive(Serialize)]
struct SourcePayload<'a> {
    format: &'static str,
    files: &'a BTreeMap<String, String>,
    dependencies: &'a [PinnedAssetReference],
}

/// Canonicalize and hash a bounded text-source closure (`loop-source-v1`).
pub fn create_source_snapshot(
    files: BTreeMap<String, String>,
    dependencies: Vec<PinnedAssetReference>,
) -> Result<SourceSnapshot, WorkspaceError> {
    if files.len() > MAX_SOURCE_FILES {
        return Err(WorkspaceError::msg("Source file limit exceeded"));
    }
    let mut folded_paths = BTreeSet::new();
    for path in files.keys() {
        validate_source_path(path)?;
        if !folded_paths.insert(path.to_ascii_lowercase()) {
            return Err(WorkspaceError::msg("Case-colliding source paths"));
        }
    }
    if dependencies.len() > MAX_DEPENDENCIES {
        return Err(WorkspaceError::msg("Dependency limit exceeded"));
    }
    let mut identities = BTreeSet::new();
    let mut pinned = Vec::with_capacity(dependencies.len());
    for dep in dependencies {
        if dep.repository.is_empty()
            || dep.repository.len() > 200
            || dep.asset_id.is_empty()
            || dep.asset_id.len() > 160
        {
            return Err(WorkspaceError::msg("Invalid dependency identity"));
        }
        if !is_valid_digest(&dep.revision) {
            return Err(WorkspaceError::msg("Invalid SHA-256 digest"));
        }
        let id_key =
            serde_json::to_string(&(&dep.repository, &dep.asset_id)).expect("serialize tuple");
        if !identities.insert(id_key.clone()) {
            return Err(WorkspaceError::msg("Duplicate dependency identity"));
        }
        pinned.push((id_key, dep));
    }
    pinned.sort_by(|a, b| a.0.cmp(&b.0));
    let dependencies: Vec<PinnedAssetReference> = pinned.into_iter().map(|(_, d)| d).collect();

    let payload = SourcePayload {
        format: "loop-source-v1",
        files: &files,
        dependencies: &dependencies,
    };
    let encoded = serde_json::to_string(&payload).expect("serialize source payload");
    if encoded.len() > MAX_SOURCE_BYTES {
        return Err(WorkspaceError::msg("Source snapshot exceeds 1 MiB"));
    }
    let digest = content_digest(&encoded);
    Ok(SourceSnapshot {
        format: "loop-source-v1".into(),
        files,
        dependencies,
        digest,
    })
}

/// Recompute and verify a transported `SourceSnapshot`.
pub fn verify_source_snapshot(snapshot: &SourceSnapshot) -> Result<SourceSnapshot, WorkspaceError> {
    if snapshot.format != "loop-source-v1" {
        return Err(WorkspaceError::msg("Unsupported source format"));
    }
    let verified = create_source_snapshot(snapshot.files.clone(), snapshot.dependencies.clone())?;
    if verified.digest != snapshot.digest {
        return Err(WorkspaceError::msg("Source snapshot digest mismatch"));
    }
    Ok(verified)
}

/// Input specification for a content-addressed `loop-build-recipe-v1`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BuildRecipeSpec {
    pub toolchain: String,
    pub task: String,
    pub outputs: Vec<String>,
}

/// Verified immutable `loop-build-recipe-v1` descriptor.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BuildRecipe {
    pub format: String,
    pub toolchain: String,
    pub task: String,
    pub outputs: Vec<String>,
    pub digest: String,
}

#[derive(Serialize)]
struct RecipePayload<'a> {
    format: &'static str,
    toolchain: &'a str,
    task: &'a str,
    outputs: &'a [String],
}

fn is_valid_task_name(task: &str) -> bool {
    let mut bytes = task.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    task.len() <= 64
        && first.is_ascii_lowercase()
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// Canonicalize and hash a `BuildRecipeSpec` (`loop-build-recipe-v1`).
pub fn create_build_recipe(spec: BuildRecipeSpec) -> Result<BuildRecipe, WorkspaceError> {
    if !is_valid_digest(&spec.toolchain) {
        return Err(WorkspaceError::msg(
            "Expected a pinned toolchain manifest digest",
        ));
    }
    if !is_valid_task_name(&spec.task) {
        return Err(WorkspaceError::msg("Invalid build task name"));
    }
    if spec.outputs.is_empty() || spec.outputs.len() > MAX_RECIPE_OUTPUTS {
        return Err(WorkspaceError::msg("Expected 1-32 declared build outputs"));
    }
    let mut seen = BTreeSet::new();
    let mut outputs = Vec::with_capacity(spec.outputs.len());
    for output in spec.outputs {
        validate_source_path(&output)?;
        let folded = output.to_ascii_lowercase();
        if !seen.insert(folded) {
            return Err(WorkspaceError::msg("Duplicate build output path"));
        }
        outputs.push(output);
    }
    for path in &seen {
        let segments: Vec<&str> = path.split('/').collect();
        for count in 1..segments.len() {
            let prefix = segments[..count].join("/");
            if seen.contains(&prefix) {
                return Err(WorkspaceError::msg("Conflicting build output paths"));
            }
        }
    }
    outputs.sort();
    let payload = RecipePayload {
        format: "loop-build-recipe-v1",
        toolchain: &spec.toolchain,
        task: &spec.task,
        outputs: &outputs,
    };
    let encoded = serde_json::to_string(&payload).expect("serialize recipe payload");
    let digest = content_digest(&encoded);
    Ok(BuildRecipe {
        format: "loop-build-recipe-v1".into(),
        toolchain: spec.toolchain,
        task: spec.task,
        outputs,
        digest,
    })
}

/// Explicit mapping from virtual source paths into a Git-owned repository.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GitProjection {
    pub repository: String,
    pub base_commit: String,
    pub files: BTreeMap<String, String>,
}

/// One addition, update, or deletion in a checked `ChangeRequest`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FileChange {
    pub path: String,
    pub expected: Option<String>,
    pub content: Option<String>,
}

/// Verified immutable `loop-change-v1` review request.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChangeRequest {
    pub format: String,
    pub base: String,
    pub proposed: String,
    pub projection: GitProjection,
    pub changes: Vec<FileChange>,
    pub id: String,
}

#[derive(Serialize)]
struct ChangePayload<'a> {
    format: &'static str,
    base: &'a str,
    proposed: &'a str,
    projection: &'a GitProjection,
    changes: &'a [FileChange],
}

fn is_valid_git_repo(repo: &str) -> bool {
    let Some((owner, name)) = repo.split_once('/') else {
        return false;
    };
    !owner.is_empty()
        && !name.is_empty()
        && !name.contains('/')
        && owner
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

fn is_valid_git_sha(sha: &str) -> bool {
    sha.len() == 40
        && sha
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn is_protected_git_destination(path: &str) -> bool {
    path.split('/').any(|part| {
        let lower = part.to_ascii_lowercase();
        lower == ".github" || lower == ".env" || lower.starts_with(".env.")
    })
}

/// Compute a canonical `loop-change-v1` request between two verified snapshots.
pub fn create_change_request(
    base: &SourceSnapshot,
    next: &SourceSnapshot,
    projection: GitProjection,
) -> Result<ChangeRequest, WorkspaceError> {
    let base = verify_source_snapshot(base)?;
    let next = verify_source_snapshot(next)?;
    if !is_valid_git_sha(&projection.base_commit) || !is_valid_git_repo(&projection.repository) {
        return Err(WorkspaceError::msg(
            "Expected owner/repository and full Git commit SHA",
        ));
    }
    let mut destinations = BTreeSet::new();
    for (source, destination) in &projection.files {
        validate_source_path(source)?;
        validate_source_path(destination)?;
        if is_protected_git_destination(destination) {
            return Err(WorkspaceError::msg("Protected Git destination"));
        }
        if !destinations.insert(destination.to_ascii_lowercase()) {
            return Err(WorkspaceError::msg("Duplicate Git destination"));
        }
    }
    let mut all_sources = BTreeSet::new();
    for k in base.files.keys().chain(next.files.keys()) {
        all_sources.insert(k.as_str());
    }
    let mut changes = Vec::new();
    for source in all_sources {
        let before = base.files.get(source);
        let after = next.files.get(source);
        if before == after {
            continue;
        }
        let Some(destination) = projection.files.get(source) else {
            return Err(WorkspaceError::msg(format!(
                "Unmapped changed source: {source}"
            )));
        };
        changes.push(FileChange {
            path: destination.clone(),
            expected: before.map(|b| content_digest(b)),
            content: after.cloned(),
        });
    }
    if changes.is_empty() {
        return Err(WorkspaceError::msg("No source changes"));
    }
    if base.dependencies != next.dependencies {
        return Err(WorkspaceError::msg(
            "Dependency pin changes are not supported in this profile",
        ));
    }
    changes.sort_by(|a, b| a.path.cmp(&b.path));
    let payload = ChangePayload {
        format: "loop-change-v1",
        base: &base.digest,
        proposed: &next.digest,
        projection: &projection,
        changes: &changes,
    };
    let encoded = serde_json::to_string(&payload).expect("serialize change payload");
    let id = content_digest(&encoded);
    Ok(ChangeRequest {
        format: "loop-change-v1".into(),
        base: base.digest,
        proposed: next.digest,
        projection,
        changes,
        id,
    })
}
