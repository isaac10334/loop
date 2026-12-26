//! Explicit config-mode commands; legacy parsing and execution remain in main/dev.
use crate::config_process::{ConfigProcess, strict_value};
use loop_core::{
    host_plan::verify_resolved_host_plan,
    workspace::{
        PinnedAssetReference, SourceSnapshot, create_source_snapshot, is_valid_digest,
        validate_source_path, verify_source_snapshot,
    },
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

// The browser may spend five seconds waiting for disposal acknowledgements;
// leave additional time for server, plugin, and owner cleanup before escalation.
const FOREGROUND_STOP_GRACE: Duration = Duration::from_secs(10);
// A separate stop client must wait longer than the foreground cleanup grace.
const STOP_ACK_GRACE: Duration = Duration::from_secs(12);

fn stopping_expired(state: Option<&str>, since: &mut Option<Instant>, now: Instant) -> bool {
    if state != Some("stopping") {
        *since = None;
        return false;
    }
    let started = *since.get_or_insert(now);
    now.saturating_duration_since(started) >= FOREGROUND_STOP_GRACE
}
#[derive(Debug, Default)]
pub struct KitRequest {
    pub operation: String,
    pub root: PathBuf,
    pub config: Option<PathBuf>,
    pub target: Option<String>,
    pub instance: Option<String>,
    pub trust_local_config: bool,
    pub remember_here: bool,
    pub use_remembered: bool,
    pub plan: Option<PathBuf>,
    pub snapshot: Option<PathBuf>,
    pub json: bool,
    pub kit: Option<String>,
    pub port: Option<u16>,
    pub profile: Option<String>,
    pub release: bool,
    pub evaluate_config: bool,
}
#[derive(Debug)]
pub struct KitError {
    pub code: String,
    pub message: String,
}
impl std::fmt::Display for KitError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}
impl std::error::Error for KitError {}
impl KitError {
    pub fn exit_code(&self) -> i32 {
        if self.code.contains("CANCELLED") {
            130
        } else if self.code.contains("TRUST") {
            3
        } else if self.code.contains("PROTOCOL") {
            6
        } else if self.code.contains("BUSY")
            || self.code.contains("CONFLICT")
            || self.code.contains("STALE")
        {
            5
        } else if self.code.contains("RUNTIME")
            || self.code.contains("TOOL")
            || self.code.contains("BUILD")
        {
            4
        } else {
            2
        }
    }
}
impl From<String> for KitError {
    fn from(message: String) -> Self {
        let code = message.split(':').next().unwrap_or("E_RUNTIME").to_owned();
        Self { code, message }
    }
}
impl From<std::io::Error> for KitError {
    fn from(e: std::io::Error) -> Self {
        Self {
            code: "E_IO".into(),
            message: e.to_string(),
        }
    }
}
fn envelope(r: &KitRequest, executed: bool, result: Value) -> Value {
    json!({"schemaVersion":1,"operation":r.operation,"executedConfig":executed,"selected":{"target":r.target,"instance":r.instance},"result":result,"diagnostics":[],"status":"ok"})
}
fn validate_id(s: &str) -> Result<(), KitError> {
    if s.is_empty()
        || s.len() > 64
        || !s
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'.' || b == b'-')
        || s == "."
        || s == ".."
    {
        return Err("E_INSTANCE: invalid instance id".to_string().into());
    }
    Ok(())
}
fn find_launch(r: &KitRequest) -> Result<(PathBuf, Value), KitError> {
    let id = r
        .instance
        .as_deref()
        .ok_or_else(|| KitError::from("E_INSTANCE_REQUIRED: --instance is required".to_string()))?;
    validate_id(id)?;
    let base = r.root.canonicalize()?.join(".loop/instances");
    let mut candidates = Vec::new();
    if base.exists() {
        for target in std::fs::read_dir(base)? {
            let target = target?;
            if r.target
                .as_ref()
                .is_some_and(|t| target.file_name().to_string_lossy() != *t)
            {
                continue;
            }
            let instances = target.path().join(id);
            if !instances.is_dir() {
                continue;
            }
            for epoch in std::fs::read_dir(&instances)? {
                let p = epoch?.path().join("launch.json");
                if p.is_file() {
                    let value: Value = serde_json::from_slice(&std::fs::read(&p)?)
                        .map_err(|e| KitError::from(e.to_string()))?;
                    if matches!(
                        value["state"].as_str(),
                        Some(
                            "starting"
                                | "active"
                                | "awaiting-browser"
                                | "replacing"
                                | "stopping"
                                | "stopped"
                                | "failed"
                        )
                    ) {
                        candidates.push((p, value));
                    }
                }
            }
            // A reservation can exist before its starting record is published, or
            // publication can fail. Never report an older stopped epoch as success
            // while an observed lock belongs to a missing or terminal record.
            match std::fs::read_to_string(instances.join("active.lock")) {
                Ok(owner) => {
                    let matching = candidates.iter().find(|(path, value)| {
                        path.parent().and_then(|p| p.parent()) == Some(instances.as_path())
                            && value["epoch"].as_str() == Some(owner.as_str())
                    });
                    if matching.is_none_or(|(_, value)| {
                        !matches!(
                            value["state"].as_str(),
                            Some(
                                "starting"
                                    | "active"
                                    | "awaiting-browser"
                                    | "replacing"
                                    | "stopping"
                            )
                        )
                    }) {
                        return Err("E_RUNTIME_STOP: instance reservation has no matching live record; retry or recover explicitly".to_string().into());
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
        }
    }
    // A failed epoch that still owns the instance lock must never be hidden by
    // an older stopped record or by an inconsistent active record.
    for (path, value) in &candidates {
        if value["state"] != "failed" {
            continue;
        }
        let epoch = value["epoch"].as_str().ok_or_else(|| {
            KitError::from("E_INSTANCE: failed record has no epoch; recovery required".to_string())
        })?;
        let lock = path.parent().unwrap().parent().unwrap().join("active.lock");
        match std::fs::read_to_string(lock) {
            Ok(owner) if owner == epoch => {
                return Err(
                    "E_RUNTIME_STOP: failed epoch retains its reservation; recovery required"
                        .to_string()
                        .into(),
                );
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    // A live/stopping match on another target makes an omitted target unsafe.
    let live_targets: std::collections::HashSet<_> = candidates
        .iter()
        .filter(|(_, v)| {
            matches!(
                v["state"].as_str(),
                Some("starting" | "active" | "awaiting-browser" | "replacing" | "stopping")
            )
        })
        .map(|(_, v)| v["targetId"].as_str().unwrap_or(""))
        .collect();
    if live_targets.len() > 1 {
        return Err("E_INSTANCE: --target required for ambiguous live instance"
            .to_string()
            .into());
    }
    let active = candidates
        .iter()
        .filter(|(_, v)| {
            matches!(
                v["state"].as_str(),
                Some("starting" | "active" | "awaiting-browser" | "replacing")
            )
        })
        .count();
    if active == 1 {
        return Ok(candidates
            .into_iter()
            .find(|(_, v)| {
                matches!(
                    v["state"].as_str(),
                    Some("starting" | "active" | "awaiting-browser" | "replacing")
                )
            })
            .unwrap());
    }
    if active > 1 || candidates.is_empty() {
        return Err("E_INSTANCE: expected one unambiguous matching instance"
            .to_string()
            .into());
    }
    let stopping = candidates
        .iter()
        .filter(|(_, v)| v["state"] == "stopping")
        .count();
    if stopping == 1 {
        return Ok(candidates
            .into_iter()
            .find(|(_, v)| v["state"] == "stopping")
            .unwrap());
    }
    if stopping > 1 {
        return Err(
            "E_INSTANCE: multiple stopping epochs require explicit recovery"
                .to_string()
                .into(),
        );
    }
    let targets: std::collections::HashSet<_> = candidates
        .iter()
        .map(|(_, v)| v["targetId"].as_str().unwrap_or(""))
        .collect();
    if targets.len() != 1 {
        return Err(
            "E_INSTANCE: --target required for ambiguous stopped instance"
                .to_string()
                .into(),
        );
    }
    candidates.sort_by_key(|(path, _)| std::fs::metadata(path).and_then(|m| m.modified()).ok());
    Ok(candidates.pop().unwrap())
}
fn verify_plan(plan: &Value) -> Result<(), KitError> {
    verify_resolved_host_plan(plan)
        .map(|_| ())
        .map_err(|error| KitError {
            code: error.code.to_owned(),
            message: error.to_string(),
        })
}

fn verify_snapshot_file(path: &Path) -> Result<SourceSnapshot, KitError> {
    let bytes = std::fs::read(path)?;
    if bytes.len() > 1_048_576 {
        return Err("E_SNAPSHOT_BUDGET: snapshot exceeds 1 MiB"
            .to_string()
            .into());
    }
    let value = strict_value(&bytes).map_err(KitError::from)?;
    let snapshot: SourceSnapshot = serde_json::from_value(value).map_err(|error| {
        KitError::from(format!(
            "E_SNAPSHOT_SCHEMA: invalid loop-source-v1 snapshot: {error}"
        ))
    })?;
    verify_source_snapshot(&snapshot)
        .map_err(|error| KitError::from(format!("E_SNAPSHOT_DIGEST: {error}")))
}

fn reject_symlink_chain(root: &Path, relative: &str) -> Result<PathBuf, KitError> {
    let mut current = root.to_path_buf();
    for segment in relative.split('/') {
        current.push(segment);
        let meta = std::fs::symlink_metadata(&current).map_err(|_| {
            KitError::from(format!(
                "E_SOURCE_MANIFEST: missing declared source file {relative}"
            ))
        })?;
        if meta.file_type().is_symlink() {
            return Err(format!("E_CONFIG_ROOT: symlink input rejected: {relative}").into());
        }
    }
    if !current.is_file() {
        return Err(format!("E_SOURCE_MANIFEST: expected regular file {relative}").into());
    }
    Ok(current)
}

fn inspect_project_static(root: &Path, config_rel: Option<&Path>) -> Result<Value, KitError> {
    let config_path = root.join(config_rel.unwrap_or(Path::new("loop.config.ts")));
    let config = std::fs::symlink_metadata(&config_path).ok();
    if config.as_ref().is_some_and(|m| m.file_type().is_symlink()) {
        return Err("E_CONFIG_ROOT: symlink config rejected".to_string().into());
    }

    let manifest_path = root.join("loop.package.json");
    let manifest_meta = std::fs::symlink_metadata(&manifest_path).ok();
    if manifest_meta
        .as_ref()
        .is_some_and(|m| m.file_type().is_symlink())
    {
        return Err("E_CONFIG_ROOT: symlink loop.package.json rejected"
            .to_string()
            .into());
    }

    let mut source_snapshot: Option<Value> = None;
    let mut computed_digest: Option<String> = None;
    if manifest_meta.as_ref().is_some_and(|m| m.is_file()) {
        let bytes = std::fs::read(&manifest_path)?;
        if bytes.len() > 1_048_576 {
            return Err("E_SOURCE_MANIFEST: loop.package.json exceeds 1 MiB"
                .to_string()
                .into());
        }
        let manifest = strict_value(&bytes).map_err(KitError::from)?;
        if manifest["version"] != 1 || manifest["id"].as_str().is_none_or(str::is_empty) {
            return Err("E_SOURCE_MANIFEST: expected version 1 and non-empty id"
                .to_string()
                .into());
        }
        let paths = manifest["sourcePaths"].as_array().ok_or_else(|| {
            KitError::from("E_SOURCE_MANIFEST: expected sourcePaths array".to_string())
        })?;
        let mut files = BTreeMap::new();
        for entry in paths {
            let rel = entry.as_str().ok_or_else(|| {
                KitError::from("E_SOURCE_MANIFEST: sourcePaths entries must be strings".to_string())
            })?;
            validate_source_path(rel)
                .map_err(|e| KitError::from(format!("E_SOURCE_MANIFEST: {e}")))?;
            let full = reject_symlink_chain(root, rel)?;
            let text = std::fs::read_to_string(&full).map_err(|_| {
                KitError::from(format!(
                    "E_SOURCE_MANIFEST: declared source {rel} must be valid UTF-8"
                ))
            })?;
            files.insert(rel.to_owned(), text);
        }
        let dependencies: Vec<PinnedAssetReference> = match manifest.get("dependencies") {
            None | Some(Value::Null) => Vec::new(),
            Some(value) => serde_json::from_value(value.clone()).map_err(|error| {
                KitError::from(format!(
                    "E_SOURCE_MANIFEST: invalid dependencies list: {error}"
                ))
            })?,
        };
        let snapshot = create_source_snapshot(files, dependencies)
            .map_err(|error| KitError::from(format!("E_SOURCE_MANIFEST: {error}")))?;
        computed_digest = Some(snapshot.digest.clone());
        source_snapshot = Some(json!({
            "format": snapshot.format,
            "id": manifest["id"],
            "fileCount": snapshot.files.len(),
            "dependencyCount": snapshot.dependencies.len(),
            "digest": snapshot.digest,
        }));
    }

    let mut lock_digests = Vec::new();
    for lock_name in [
        "loop.lock.json",
        "bun.lock",
        "package-lock.json",
        "Cargo.lock",
    ] {
        let lock_path = root.join(lock_name);
        if let Ok(meta) = std::fs::symlink_metadata(&lock_path) {
            if meta.file_type().is_symlink() {
                return Err(format!("E_CONFIG_ROOT: symlink {lock_name} rejected").into());
            }
            if meta.is_file() {
                let bytes = std::fs::read(&lock_path)?;
                lock_digests.push(json!({
                    "path": lock_name,
                    "sha256": format!("{:x}", Sha256::digest(&bytes)),
                }));
            }
        }
    }

    let lock_path = root.join("loop.lock.json");
    let lock_report = if lock_path.is_file() {
        let bytes = std::fs::read(&lock_path)?;
        if bytes.len() > 1_048_576 {
            return Err("E_LOCK_SCHEMA: loop.lock.json exceeds 1 MiB"
                .to_string()
                .into());
        }
        let lock = strict_value(&bytes).map_err(KitError::from)?;
        let object = lock.as_object().ok_or_else(|| {
            KitError::from("E_LOCK_SCHEMA: loop.lock.json must be an object".to_string())
        })?;
        if lock["schemaVersion"] != 1
            || !object.keys().all(|k| {
                matches!(
                    k.as_str(),
                    "schemaVersion" | "sourceSnapshotDigest" | "plugins"
                )
            })
        {
            return Err(
                "E_LOCK_SCHEMA: invalid literal lock schemaVersion or fields"
                    .to_string()
                    .into(),
            );
        }
        let locked_digest = lock["sourceSnapshotDigest"].as_str().ok_or_else(|| {
            KitError::from("E_LOCK_SCHEMA: missing sourceSnapshotDigest".to_string())
        })?;
        if !is_valid_digest(locked_digest) {
            return Err("E_LOCK_SCHEMA: invalid sourceSnapshotDigest"
                .to_string()
                .into());
        }
        let Some(actual_digest) = computed_digest.as_deref() else {
            return Err(
                "E_STALE_LOCK: loop.lock.json requires loop.package.json to verify sourceSnapshotDigest"
                    .to_string()
                    .into(),
            );
        };
        if locked_digest != actual_digest {
            return Err(format!(
                "E_STALE_LOCK: loop.lock.json sourceSnapshotDigest ({locked_digest}) differs from current sources ({actual_digest})"
            )
            .into());
        }
        let plugins = lock
            .get("plugins")
            .and_then(Value::as_array)
            .ok_or_else(|| KitError::from("E_LOCK_SCHEMA: plugins must be an array".to_string()))?;
        let mut seen_names = BTreeSet::new();
        for entry in plugins {
            let name = entry["name"].as_str().ok_or_else(|| {
                KitError::from("E_LOCK_SCHEMA: plugin pin requires name".to_string())
            })?;
            let sha = entry["sha256"].as_str().ok_or_else(|| {
                KitError::from("E_LOCK_SCHEMA: plugin pin requires sha256".to_string())
            })?;
            if name.is_empty()
                || sha.len() != 64
                || !sha
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            {
                return Err("E_LOCK_SCHEMA: invalid plugin pin in loop.lock.json"
                    .to_string()
                    .into());
            }
            if !seen_names.insert(name.to_owned()) {
                return Err(
                    format!("E_CONFLICT: duplicate plugin name {name} in loop.lock.json").into(),
                );
            }
        }
        json!({
            "present": true,
            "verified": true,
            "sourceSnapshotDigest": locked_digest,
            "pluginCount": plugins.len(),
        })
    } else {
        json!({"present": false, "verified": false})
    };

    let mut guest = None;
    let game_report = if root.join("loop.toml").is_file() {
        let manifest = crate::dev::Manifest::read(root)
            .map_err(|e| KitError::from(format!("E_MANIFEST: {e:#}")))?;
        guest = manifest.runtime.as_ref().map(|runtime| {
            json!({
                "language": manifest.language, "bindings": manifest.bindings,
                "runtime": runtime, "grants": manifest.grants,
            })
        });
        (manifest.replay_adapter())
            .then(|| crate::replay_build::inspect_game_project(root, &manifest))
            .transpose()
            .map_err(|e| KitError::from(format!("E_GAME_INSPECT: {e:#}")))?
    } else {
        None
    };

    Ok(json!({
        "projectRoot": root,
        "config": {"present": config.is_some(), "evaluated": false},
        "legacyManifest": root.join("loop.toml").is_file(),
        "game": game_report,
        "guest": guest,
        "sourceManifest": manifest_meta.as_ref().is_some_and(|m| m.is_file()),
        "sourceSnapshot": source_snapshot,
        "lock": lock_report,
        "lockDigests": lock_digests,
    }))
}
pub fn execute(r: KitRequest) -> Result<Value, KitError> {
    if r.operation == "create" {
        return scaffold(&r);
    }
    let root = r.root.canonicalize()?;
    if r.operation == "dev" {
        crate::cli_requirement::check_dev(&root).map_err(KitError::from)?;
    }
    if r.operation == "inspect" && !r.evaluate_config {
        if let Some(plan) = &r.plan {
            let bytes = std::fs::read(plan)?;
            if bytes.len() > 1_048_576 {
                return Err("E_PLAN_BUDGET: plan exceeds 1 MiB".to_string().into());
            }
            let value = strict_value(&bytes).map_err(KitError::from)?;
            verify_plan(&value)?;
            return Ok(envelope(
                &r,
                false,
                json!({"plan":value,"verified":"schema-and-content-digest"}),
            ));
        }
        if let Some(snapshot_path) = &r.snapshot {
            let verified = verify_snapshot_file(snapshot_path)?;
            return Ok(envelope(
                &r,
                false,
                json!({"snapshot":verified,"verified":"loop-source-v1-digest"}),
            ));
        }
        let report = inspect_project_static(&root, r.config.as_deref())?;
        return Ok(envelope(&r, false, report));
    }
    if r.operation == "restart" && !r.trust_local_config {
        return Err(
            "E_CONFIG_TRUST: restart requires --trust-local-config before stopping old instance"
                .to_string()
                .into(),
        );
    }
    let restart = if r.operation == "stop" || r.operation == "restart" {
        let (path, record) = find_launch(&r)?;
        if record["state"] == "failed" {
            return Err("E_RUNTIME_STOP: selected epoch failed; recovery required"
                .to_string()
                .into());
        }
        if matches!(
            record["state"].as_str(),
            Some("starting" | "active" | "awaiting-browser" | "replacing")
        ) {
            std::fs::write(path.parent().unwrap().join("stop.request"), b"stop\n")?;
        }
        let mut stopped = false;
        let deadline = Instant::now() + STOP_ACK_GRACE;
        while Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(100));
            let updated: Value =
                serde_json::from_slice(&std::fs::read(&path)?).unwrap_or(Value::Null);
            if updated["state"] == "stopped" {
                stopped = true;
                break;
            }
            if updated["state"] == "failed" {
                return Err("E_RUNTIME_STOP: launch cleanup failed; recovery required"
                    .to_string()
                    .into());
            }
        }
        if !stopped {
            return Err(
                "E_RUNTIME_STOP: graceful stop not acknowledged; recovery required"
                    .to_string()
                    .into(),
            );
        }
        if r.operation == "stop" {
            return Ok(envelope(
                &r,
                false,
                json!({"instance":record["instanceId"],"state":"stopped"}),
            ));
        }
        Some(record)
    } else {
        None
    };
    if !r.trust_local_config && !r.use_remembered {
        return Err("E_CONFIG_TRUST: --trust-local-config for once, add --remember-here to save, or --use-remembered to recheck. Same-user authority, not sandboxed".to_string().into());
    }
    let trust_error = |error: anyhow::Error| KitError::from(format!("E_CONFIG_TRUST: {error:#}"));
    let mut approval = crate::trust::Approval::begin(&r, &root).map_err(trust_error)?;
    let mut worker = ConfigProcess::spawn(&root, approval.as_ref()).map_err(KitError::from)?;
    let target = r.target.clone().or_else(|| {
        restart
            .as_ref()
            .and_then(|v| v["targetId"].as_str().map(str::to_owned))
    });
    let mut payload = json!({"root":root,"config":r.config.as_ref().map(|p|p.to_string_lossy().to_string()).unwrap_or_else(||"loop.config.ts".into()),"target":target,"trustLocalConfig":true});
    if let Some(pin) = &approval {
        payload["persistentConsent"] = json!(true);
        if r.use_remembered {
            payload["expectedFiles"] = json!(pin.files);
        }
    }
    let plan = worker
        .request("evaluate", payload)
        .map_err(KitError::from)?;
    if let Some(pin) = &mut approval {
        pin.finish(&root, &plan, r.remember_here)
            .map_err(trust_error)?;
    }
    if r.operation == "inspect" {
        worker.shutdown().map_err(KitError::from)?;
        return Ok(envelope(&r, true, plan));
    }
    if r.operation == "build" {
        let result = worker
            .request("prepare", json!({"release":r.release}))
            .map_err(KitError::from)?;
        worker.shutdown().map_err(KitError::from)?;
        return Ok(envelope(&r, true, result));
    }
    let launch = worker
        .request(
            "start",
            json!({"instance":r.instance,"port":r.port,"profile":r.profile,"dev":r.operation=="dev"}),
        )
        .map_err(KitError::from)?;
    // Foreground lifecycle: another invocation can stop this exact instance. No implicit daemon.
    eprintln!(
        "Loop instance {} target {}{}",
        launch["instanceId"].as_str().unwrap_or("?"),
        plan["targetId"].as_str().unwrap_or("?"),
        launch["endpoint"]
            .as_str()
            .map(|s| format!(" at {s}"))
            .unwrap_or_default()
    );
    let mut stopping_since = None;
    loop {
        std::thread::sleep(Duration::from_millis(200));
        if crate::dev::cancellation_requested() {
            let stopped = worker.request("stop", json!({})).map_err(KitError::from);
            let _ = worker.shutdown();
            stopped?;
            return Err("E_CANCELLED: foreground invocation stopped"
                .to_string()
                .into());
        }
        let live = worker.request("inspectLive", json!({})).map_err(|error| {
            if error.starts_with("E_PROTOCOL_TIMEOUT:") {
                KitError::from(format!("{error}; termination of the owned process tree will be attempted; inspect reservations and reconcile potentially incomplete trusted effects"))
            } else {
                KitError::from(error)
            }
        })?;
        if live["state"] == "failed" {
            return Err(format!("E_RUNTIME: {}", live["failure"]).into());
        }
        if stopping_expired(live["state"].as_str(), &mut stopping_since, Instant::now()) {
            return Err("E_RUNTIME_STOP_TIMEOUT: termination of the owned process tree will be attempted; inspect reservations and reconcile potentially incomplete trusted effects".to_string().into());
        }
        if live["state"] == "stopped" {
            break;
        }
    }
    worker.shutdown().map_err(KitError::from)?;
    Ok(envelope(
        &r,
        true,
        json!({"launch":launch,"state":"stopped"}),
    ))
}
fn scaffold(r: &KitRequest) -> Result<Value, KitError> {
    let kit = r.kit.as_deref().ok_or_else(|| {
        KitError::from("E_KIT: choose browser, native, headless, or literal".to_string())
    })?;
    if !matches!(kit, "browser" | "native" | "headless" | "literal") {
        return Err("E_KIT: choose browser, native, headless, or literal"
            .to_string()
            .into());
    }
    if r.root.exists() && std::fs::read_dir(&r.root)?.next().is_some() {
        return Err("E_CONFIG_CONFLICT: destination must be empty"
            .to_string()
            .into());
    }
    std::fs::create_dir_all(r.root.join("src"))?;
    if kit == "literal" {
        let readme = "# Literal Loop Project (No-Bun Starter)\n\nThis project uses static literal manifests (`loop.package.json` and `loop.lock.json`) verified natively by `loop-core` without Bun or executable `loop.config.ts`.\n\nInspect statically:\n\n```sh\nloop inspect . --json\n```\n\nManage pinned import-free CLI Components explicitly:\n\n```sh\nloop plugin --store ./.loop/plugins install <component.wasm> --sha256 <64-hex> --name <name>\nloop plugin --store ./.loop/plugins enable <name>\nloop plugin --store ./.loop/plugins list\nloop plugin --store ./.loop/plugins inspect <name>\nloop plugin --store ./.loop/plugins run <name> --input hello\nloop plugin --store ./.loop/plugins disable <name>\nloop plugin --store ./.loop/plugins remove <name>\n```\n";
        let manifest_json = format!(
            "{}\n",
            serde_json::to_string_pretty(&json!({
                "schemaVersion": 1,
                "name": "loop-literal-app",
                "profile": "literal-no-bun-v1"
            }))
            .unwrap()
        );
        std::fs::write(r.root.join("README.md"), readme)?;
        std::fs::write(r.root.join("src/manifest.json"), &manifest_json)?;
        std::fs::write(
            r.root.join("loop.package.json"),
            serde_json::to_vec_pretty(&json!({
                "version": 1,
                "id": "example:literal-app",
                "sourcePaths": ["README.md", "src/manifest.json"],
                "dependencies": []
            }))
            .unwrap(),
        )?;
        let mut files = BTreeMap::new();
        files.insert("README.md".to_owned(), readme.to_owned());
        files.insert("src/manifest.json".to_owned(), manifest_json);
        let snapshot = create_source_snapshot(files, Vec::new())
            .map_err(|error| KitError::from(format!("E_SOURCE_MANIFEST: {error}")))?;
        std::fs::write(
            r.root.join("loop.lock.json"),
            serde_json::to_vec_pretty(&json!({
                "schemaVersion": 1,
                "sourceSnapshotDigest": snapshot.digest,
                "plugins": []
            }))
            .unwrap(),
        )?;
        std::fs::write(r.root.join(".gitignore"), ".loop/\n")?;
        return Ok(envelope(
            r,
            false,
            json!({
                "path": r.root,
                "kit": kit,
                "sourceSnapshotDigest": snapshot.digest,
                "next": format!("Inspect statically without Bun: loop inspect {} --json", r.root.display())
            }),
        ));
    }
    // The packaged CLI has no checkout. Keep exact npm pins independent of kit/profile IDs;
    // the CLI fixture compares each generated manifest with the SDK package metadata.
    let mut dependencies = BTreeMap::from([
        ("@loop-kit/capabilities", "0.1.3"),
        ("@loop-kit/host", "0.1.3"),
    ]);
    if kit == "headless" {
        std::fs::write(
            r.root.join("loop.config.ts"),
            "import {defineConfig,headless} from '@loop-kit/host';\nexport default defineConfig({schemaVersion:1,source:{manifest:'./loop.package.json'},targets:[{id:'service',kit:headless(),application:{specifier:'./src/app.ts',export:'start'}}]});\n",
        )?;
        std::fs::write(
            r.root.join("src/app.ts"),
            include_str!("../templates/kits/headless-app.ts"),
        )?;
        std::fs::write(
            r.root.join("package.json"),
            serde_json::to_vec_pretty(&json!({
                "name": "loop-headless-app", "private": true, "type": "module",
                "dependencies": dependencies,
            }))
            .unwrap(),
        )?;
        std::fs::write(r.root.join("loop.package.json"), serde_json::to_vec_pretty(&json!({"version":1,"id":"example:headless-app","sourcePaths":["loop.config.ts","package.json","src/app.ts"]})).unwrap())?;
        std::fs::write(r.root.join(".gitignore"), "node_modules/\ndist/\n.loop/\n")?;
        std::fs::write(
            r.root.join("README.md"),
            "# Headless Loop application\n\nThis starter does not install dependencies. Review the exact SDK pins in `package.json`. When they are available on npm, run `bun install --ignore-scripts` here, check and commit `bun.lock`, then use `bun install --frozen-lockfile --ignore-scripts` on subsequent installs. Do not substitute workspace links or different versions.\n\nPreview without importing configuration: `loop task plan run --root . -- --config loop.config.ts --target service --instance service-local`\n\nRun once after review: `loop run . --config loop.config.ts --target service --instance service-local --trust-local-config`\n\nStop from another terminal: `loop stop service-local --root . --target service`\n\nConfiguration and application code are trusted same-user code, not sandboxed guests. Headless dev has no source watching yet; standalone build is unsupported.\n",
        )?;
        return Ok(envelope(
            r,
            false,
            json!({"path":r.root,"kit":kit,"next":"In the project, review the pinned npm packages and run bun install --ignore-scripts. Review bun.lock, configuration and code before: loop run . --config loop.config.ts --target service --instance service-local --trust-local-config"}),
        ));
    }
    let (package, version) = if kit == "browser" {
        ("@loop-kit/host-browser", "0.3.0")
    } else {
        ("@loop-kit/host-native", "0.1.0") // Private fixture, not a public npm package.
    };
    let target = if kit == "browser" { "web" } else { "desktop" };
    let factory = if kit == "browser" {
        "browser,semanticDom"
    } else {
        "native"
    };
    let kit_call = if kit == "browser" {
        "browser"
    } else {
        "native"
    };
    let dom_plugin = if kit == "browser" {
        ",semanticDom({key:'dom',root:'#app'})"
    } else {
        ""
    };
    let config = format!(
        "import {{defineConfig}} from '@loop-kit/host';\nimport {{{factory}}} from '{package}';\nimport {{statusPlugin}} from './src/status';\nexport default defineConfig({{schemaVersion:1,source:{{manifest:'./loop.package.json'}},targets:[{{id:'{target}',kit:{kit_call}({{}}),application:{{specifier:'./src/app.ts',export:'start'}},plugins:[statusPlugin(){dom_plugin}]}}]}});\n"
    );
    std::fs::write(r.root.join("loop.config.ts"), config)?;
    std::fs::write(
        r.root.join("src/app.ts"),
        include_str!("../templates/kits/app.ts"),
    )?;
    std::fs::write(
        r.root.join("src/status.ts"),
        include_str!("../templates/kits/status.ts"),
    )?;
    std::fs::write(
        r.root.join("src/status-provider.ts"),
        include_str!("../templates/kits/status-provider.ts"),
    )?;
    dependencies.insert("@loop-kit/ui", "0.2.0");
    dependencies.insert(package, version);
    std::fs::write(
        r.root.join("package.json"),
        serde_json::to_vec_pretty(
            &json!({"name":"loop-app","private":true,"type":"module","dependencies":dependencies}),
        )
        .unwrap(),
    )?;
    std::fs::write(r.root.join("loop.package.json"),serde_json::to_vec_pretty(&json!({"version":1,"id":"example:loop-app","sourcePaths":["loop.config.ts","package.json","src/app.ts","src/status.ts","src/status-provider.ts"]})).unwrap())?;
    std::fs::write(r.root.join(".gitignore"), "node_modules/\ndist/\n.loop/\n")?;
    let review = if kit == "native" {
        "This kit requires a separate reviewed private @loop-kit/host-native artifact. Do not install it from public npm. Prepare a frozen lock in the project."
    } else {
        "In the project, review the pinned npm packages and run bun install --ignore-scripts."
    };
    Ok(envelope(
        r,
        false,
        json!({"path":r.root,"kit":kit,"next":format!("{review} Review bun.lock, configuration and code before: loop dev . --config loop.config.ts --target {target} --trust-local-config")}),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(root: &std::path::Path, target: &str, epoch: &str, state: &str) {
        let dir = root
            .join(".loop/instances")
            .join(target)
            .join("same")
            .join(epoch);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("launch.json"),
            serde_json::to_vec(
                &json!({"targetId":target,"instanceId":"same","epoch":epoch,"state":state}),
            )
            .unwrap(),
        )
        .unwrap();
    }

    #[test]
    fn headless_scaffold_has_no_renderer_dependency_and_preserves_nonempty_destinations() {
        let root = tempfile::tempdir().unwrap();
        let request = KitRequest {
            root: root.path().to_path_buf(),
            kit: Some("headless".into()),
            ..Default::default()
        };
        let created = scaffold(&request).unwrap();
        let next = created["result"]["next"].as_str().unwrap();
        assert!(next.contains("bun install --ignore-scripts"));
        assert!(next.contains("loop run . --config loop.config.ts --target service"));
        let config = std::fs::read_to_string(root.path().join("loop.config.ts")).unwrap();
        assert!(config.contains("kit:headless()"));
        let package: Value =
            serde_json::from_slice(&std::fs::read(root.path().join("package.json")).unwrap())
                .unwrap();
        assert_eq!(package["dependencies"].as_object().unwrap().len(), 2);
        assert!(package["dependencies"].get("@loop-kit/ui").is_none());
        assert!(
            std::fs::read_to_string(root.path().join("src/app.ts"))
                .unwrap()
                .contains("scope.defer")
        );
        assert!(scaffold(&request).is_err());
    }

    #[test]
    fn stopping_epoch_is_selected_without_hiding_a_new_active_epoch() {
        let root = tempfile::tempdir().unwrap();
        record(root.path(), "web", "old", "stopped");
        record(root.path(), "web", "in-progress", "stopping");
        let request = KitRequest {
            root: root.path().to_path_buf(),
            instance: Some("same".into()),
            ..Default::default()
        };
        assert_eq!(find_launch(&request).unwrap().1["epoch"], "in-progress");
        record(root.path(), "web", "new", "active");
        assert_eq!(find_launch(&request).unwrap().1["epoch"], "new");
    }

    #[test]
    fn starting_epoch_is_not_hidden_by_an_old_stopped_record() {
        let root = tempfile::tempdir().unwrap();
        record(root.path(), "web", "old", "stopped");
        record(root.path(), "web", "new", "starting");
        let request = KitRequest {
            root: root.path().to_path_buf(),
            instance: Some("same".into()),
            ..Default::default()
        };
        assert_eq!(find_launch(&request).unwrap().1["epoch"], "new");
        record(root.path(), "desktop", "replacing", "replacing");
        assert_eq!(find_launch(&request).unwrap_err().code, "E_INSTANCE");
    }

    #[test]
    fn unrecorded_reservation_is_not_hidden_by_stopped_history() {
        let root = tempfile::tempdir().unwrap();
        record(root.path(), "web", "old", "stopped");
        std::fs::write(
            root.path().join(".loop/instances/web/same/active.lock"),
            "new",
        )
        .unwrap();
        let request = KitRequest {
            root: root.path().to_path_buf(),
            instance: Some("same".into()),
            ..Default::default()
        };
        assert_eq!(find_launch(&request).unwrap_err().code, "E_RUNTIME_STOP");
        record(root.path(), "web", "new", "starting");
        assert_eq!(find_launch(&request).unwrap().1["epoch"], "new");
        let terminal = tempfile::tempdir().unwrap();
        record(terminal.path(), "web", "old", "stopped");
        std::fs::write(
            terminal.path().join(".loop/instances/web/same/active.lock"),
            "old",
        )
        .unwrap();
        let terminal_request = KitRequest {
            root: terminal.path().to_path_buf(),
            instance: Some("same".into()),
            ..Default::default()
        };
        assert_eq!(
            find_launch(&terminal_request).unwrap_err().code,
            "E_RUNTIME_STOP"
        );
    }

    #[test]
    fn failed_owner_reservation_cannot_be_hidden_by_other_epochs() {
        let root = tempfile::tempdir().unwrap();
        record(root.path(), "web", "old", "stopped");
        record(root.path(), "web", "failed-owner", "failed");
        std::fs::write(
            root.path().join(".loop/instances/web/same/active.lock"),
            "failed-owner",
        )
        .unwrap();
        let request = KitRequest {
            root: root.path().to_path_buf(),
            instance: Some("same".into()),
            ..Default::default()
        };
        assert_eq!(find_launch(&request).unwrap_err().code, "E_RUNTIME_STOP");
        record(root.path(), "web", "inconsistent", "active");
        assert_eq!(find_launch(&request).unwrap_err().code, "E_RUNTIME_STOP");
    }

    #[test]
    fn stopping_ambiguities_fail_closed_unless_target_resolves_them() {
        let root = tempfile::tempdir().unwrap();
        record(root.path(), "web", "first", "stopping");
        record(root.path(), "web", "second", "stopping");
        let request = KitRequest {
            root: root.path().to_path_buf(),
            instance: Some("same".into()),
            ..Default::default()
        };
        assert_eq!(find_launch(&request).unwrap_err().code, "E_INSTANCE");
        let other = tempfile::tempdir().unwrap();
        record(other.path(), "web", "first", "active");
        record(other.path(), "desktop", "second", "stopping");
        let mut request = KitRequest {
            root: other.path().to_path_buf(),
            instance: Some("same".into()),
            ..Default::default()
        };
        assert_eq!(find_launch(&request).unwrap_err().code, "E_INSTANCE");
        request.target = Some("web".into());
        assert_eq!(find_launch(&request).unwrap().1["epoch"], "first");
    }

    #[test]
    fn stopping_deadline_starts_on_observation_and_resets_after_transition() {
        let start = Instant::now();
        let mut since = None;
        assert!(!stopping_expired(Some("active"), &mut since, start));
        assert!(!stopping_expired(Some("stopping"), &mut since, start));
        assert!(!stopping_expired(
            Some("stopping"),
            &mut since,
            start + Duration::from_secs(4)
        ));
        assert!(stopping_expired(
            Some("stopping"),
            &mut since,
            start + FOREGROUND_STOP_GRACE
        ));
        assert!(!stopping_expired(
            Some("active"),
            &mut since,
            start + Duration::from_secs(6)
        ));
        assert!(!stopping_expired(
            Some("stopping"),
            &mut since,
            start + Duration::from_secs(7)
        ));
    }

    #[test]
    fn literal_starter_inspects_natively_without_bun_and_fails_closed_on_stale_lock() {
        let root = tempfile::tempdir().unwrap();
        let create_req = KitRequest {
            operation: "create".into(),
            root: root.path().to_path_buf(),
            kit: Some("literal".into()),
            ..Default::default()
        };
        let created = execute(create_req).unwrap();
        assert_eq!(created["executedConfig"], false);
        assert_eq!(created["result"]["kit"], "literal");
        assert!(!root.path().join("loop.config.ts").exists());
        assert!(!root.path().join("package.json").exists());
        assert!(root.path().join("loop.package.json").is_file());
        assert!(root.path().join("loop.lock.json").is_file());

        let inspect_req = KitRequest {
            operation: "inspect".into(),
            root: root.path().to_path_buf(),
            ..Default::default()
        };
        let inspected = execute(inspect_req).unwrap();
        assert_eq!(inspected["executedConfig"], false);
        assert_eq!(inspected["result"]["lock"]["verified"], true);
        assert_eq!(
            inspected["result"]["sourceSnapshot"]["digest"],
            created["result"]["sourceSnapshotDigest"]
        );

        // Mutate a source file without updating loop.lock.json -> fails closed with E_STALE_LOCK.
        std::fs::write(root.path().join("README.md"), "# modified\n").unwrap();
        let stale = execute(KitRequest {
            operation: "inspect".into(),
            root: root.path().to_path_buf(),
            ..Default::default()
        })
        .unwrap_err();
        assert_eq!(stale.code, "E_STALE_LOCK");
        assert_eq!(stale.exit_code(), 5);
    }

    #[test]
    fn inspect_snapshot_validates_loop_source_v1_natively() {
        let root = tempfile::tempdir().unwrap();
        let mut files = BTreeMap::new();
        files.insert("src/app.txt".into(), "hello\n".into());
        let snap = create_source_snapshot(files, Vec::new()).unwrap();
        let snap_path = root.path().join("snapshot.json");
        std::fs::write(&snap_path, serde_json::to_vec(&snap).unwrap()).unwrap();

        let ok = execute(KitRequest {
            operation: "inspect".into(),
            root: root.path().to_path_buf(),
            snapshot: Some(snap_path.clone()),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(ok["result"]["verified"], "loop-source-v1-digest");
        assert_eq!(ok["result"]["snapshot"]["digest"], snap.digest);

        let mut tampered = serde_json::to_value(&snap).unwrap();
        tampered["files"]["src/app.txt"] = json!("mutated\n");
        std::fs::write(&snap_path, serde_json::to_vec(&tampered).unwrap()).unwrap();
        let err = execute(KitRequest {
            operation: "inspect".into(),
            root: root.path().to_path_buf(),
            snapshot: Some(snap_path),
            ..Default::default()
        })
        .unwrap_err();
        assert_eq!(err.code, "E_SNAPSHOT_DIGEST");
    }
}
