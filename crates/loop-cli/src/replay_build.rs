//! Trusted local recipe for the frozen Rust replay adapter. No renderer or guest state.
use anyhow::{Context, Result, bail, ensure};
use loop_replay::{Prepared, sha256_file};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Instant, SystemTime, UNIX_EPOCH},
};
const RUST_TOOLCHAIN: &str = "1.98.0";
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PinnedToolInfo {
    pub id: String,
    pub toolchain: String,
    pub available: bool,
    pub path: Option<String>,
    pub version: Option<String>,
    pub sha256: Option<String>,
    pub approved: bool,
    pub approved_sha256: Option<String>,
    pub checksum_match: Option<bool>,
    pub diagnostic: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ToolApprovalsFile {
    schema_version: u32,
    toolchain: String,
    approved_at_unix: u64,
    approved_by: String,
    tools: BTreeMap<String, ApprovedToolEntry>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApprovedToolEntry {
    path: String,
    version: String,
    sha256: String,
}

fn approvals_path(project_root: &Path) -> PathBuf {
    project_root.join(".loop").join("tool-approvals.json")
}

fn find_executable_on_path(name: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    let exe_name = format!("{name}{}", std::env::consts::EXE_SUFFIX);
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(&exe_name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn probe_tool(
    tool: &str,
) -> (
    Option<PathBuf>,
    Option<String>,
    Option<String>,
    Option<String>,
) {
    // Hash the selected compiler and Cargo, not two copies of a rustup shim.
    // A standalone installation still has to report the exact pinned release.
    let path = find_executable_on_path("rustup")
        .and_then(|rustup| {
            Command::new(rustup)
                .args(["which", "--toolchain", RUST_TOOLCHAIN, tool])
                .env("RUSTUP_AUTO_INSTALL", "0")
                .stdin(Stdio::null())
                .output()
                .ok()
        })
        .filter(|output| output.status.success())
        .and_then(|output| String::from_utf8(output.stdout).ok())
        .map(|s| PathBuf::from(s.trim()))
        .filter(|p| p.is_absolute() && p.is_file())
        .or_else(|| find_executable_on_path(tool).and_then(|p| p.canonicalize().ok()));
    let Some(exe) = path else {
        return (
            None,
            None,
            None,
            Some(format!(
                "tool `{tool}` not found on PATH; install Rust {RUST_TOOLCHAIN} with target wasm32-wasip2"
            )),
        );
    };
    let hash = sha256_file(&exe).ok();
    let out = Command::new(&exe)
        .arg("--version")
        .env("RUSTUP_TOOLCHAIN", RUST_TOOLCHAIN)
        .env("RUSTUP_AUTO_INSTALL", "0")
        .stdin(Stdio::null())
        .output();
    match out {
        Ok(o) if o.status.success() => (
            Some(exe),
            Some(String::from_utf8_lossy(&o.stdout).trim().to_string()),
            hash,
            None,
        ),
        Ok(o) => (
            Some(exe),
            None,
            hash,
            Some(String::from_utf8_lossy(&o.stderr).trim().to_string()),
        ),
        Err(e) => (Some(exe), None, hash, Some(e.to_string())),
    }
}

fn probe_wasm32_wasip2_target(rustc_exe: &Path) -> (bool, Option<String>) {
    let out = Command::new(rustc_exe)
        .args(["--print", "sysroot"])
        .env("RUSTUP_TOOLCHAIN", RUST_TOOLCHAIN)
        .env("RUSTUP_AUTO_INSTALL", "0")
        .stdin(Stdio::null())
        .output();
    match out {
        Ok(o) if o.status.success() => {
            let sysroot = PathBuf::from(String::from_utf8_lossy(&o.stdout).trim());
            let target_dir = sysroot.join("lib/rustlib/wasm32-wasip2/lib");
            if target_dir.is_dir() {
                (true, None)
            } else {
                (
                    false,
                    Some(format!(
                        "missing wasm32-wasip2 target for Rust {RUST_TOOLCHAIN}; run `rustup target add wasm32-wasip2 --toolchain {RUST_TOOLCHAIN}`"
                    )),
                )
            }
        }
        Ok(o) => (
            false,
            Some(String::from_utf8_lossy(&o.stderr).trim().to_string()),
        ),
        Err(e) => (false, Some(e.to_string())),
    }
}

pub fn inspect_game_tools(project_root: &Path) -> Result<Vec<PinnedToolInfo>> {
    let approvals: Option<ToolApprovalsFile> = approvals_path(project_root)
        .is_file()
        .then(|| {
            fs::read(approvals_path(project_root))
                .ok()
                .and_then(|b| serde_json::from_slice(&b).ok())
        })
        .flatten();

    let mut infos = Vec::new();
    let mut rustc_path = None;
    for tool in ["cargo", "rustc"] {
        let (path, version, sha256, diag) = probe_tool(tool);
        if tool == "rustc" {
            rustc_path = path.clone();
        }
        let pinned = version
            .as_deref()
            .is_some_and(|v| v.split_whitespace().take(2).eq([tool, RUST_TOOLCHAIN]));
        let diag = diag.or_else(|| {
            (!pinned || sha256.is_none())
                .then(|| format!("expected hashable {tool} {RUST_TOOLCHAIN}"))
        });
        let approved_entry = approvals
            .as_ref()
            .filter(|a| a.schema_version == 1 && a.toolchain == RUST_TOOLCHAIN)
            .and_then(|a| a.tools.get(tool));
        let approved_sha256 = approved_entry.map(|e| e.sha256.clone());
        let checksum_match = match (&sha256, &approved_sha256) {
            (Some(actual), Some(expected)) => Some(actual.eq_ignore_ascii_case(expected)),
            _ => None,
        };
        infos.push(PinnedToolInfo {
            id: tool.to_string(),
            toolchain: RUST_TOOLCHAIN.to_string(),
            available: pinned && sha256.is_some(),
            path: path.map(|p| p.display().to_string()),
            version,
            sha256,
            approved: approved_entry.is_some(),
            approved_sha256,
            checksum_match,
            diagnostic: diag,
        });
    }
    let (target_ok, target_diag) = match rustc_path {
        Some(ref exe) => probe_wasm32_wasip2_target(exe),
        None => (
            false,
            Some("rustc missing; cannot verify wasm32-wasip2 target".to_string()),
        ),
    };
    infos.push(PinnedToolInfo {
        id: "target:wasm32-wasip2".to_string(),
        toolchain: RUST_TOOLCHAIN.to_string(),
        available: target_ok,
        path: None,
        version: Some("wasm32-wasip2".to_string()),
        sha256: None,
        approved: approvals.is_some(),
        approved_sha256: None,
        checksum_match: None,
        diagnostic: target_diag,
    });
    Ok(infos)
}

pub fn approve_game_tools(project_root: &Path, approved_by: &str) -> Result<Value> {
    let dir = project_root.canonicalize()?;
    let infos = inspect_game_tools(&dir)?;
    let mut tools = BTreeMap::new();
    for info in &infos {
        if !info.available {
            bail!(
                "E_TOOL_MISSING: required pinned tool `{}` unavailable ({})",
                info.id,
                info.diagnostic.as_deref().unwrap_or("missing")
            );
        }
        if info.id == "cargo" || info.id == "rustc" {
            tools.insert(
                info.id.clone(),
                ApprovedToolEntry {
                    path: info.path.clone().unwrap_or_default(),
                    version: info.version.clone().unwrap_or_default(),
                    sha256: info.sha256.clone().unwrap_or_default(),
                },
            );
        }
    }
    let file = ToolApprovalsFile {
        schema_version: 1,
        toolchain: RUST_TOOLCHAIN.to_string(),
        approved_at_unix: unix_now(),
        approved_by: approved_by.to_string(),
        tools,
    };
    let path = approvals_path(&dir);
    fs::create_dir_all(path.parent().unwrap())?;
    fs::write(&path, serde_json::to_vec_pretty(&file)?)?;
    Ok(json!({
        "schemaVersion": 1,
        "operation": "game-approve-tools",
        "projectRoot": dir.display().to_string(),
        "approvalsFile": path.display().to_string(),
        "toolchain": RUST_TOOLCHAIN,
        "approvedBy": approved_by,
        "tools": inspect_game_tools(&dir)?,
    }))
}

fn verify_approved_tools(project_root: &Path, auto_approve: bool) -> Result<Vec<PinnedToolInfo>> {
    if auto_approve && !approvals_path(project_root).is_file() {
        let _ = approve_game_tools(project_root, "explicit-flag")?;
    }
    let infos = inspect_game_tools(project_root)?;
    for info in &infos {
        if !info.available {
            bail!(
                "E_TOOL_MISSING: pinned tool `{}` unavailable ({})",
                info.id,
                info.diagnostic.as_deref().unwrap_or("missing")
            );
        }
        if info.id == "cargo" || info.id == "rustc" {
            if !info.approved {
                bail!(
                    "E_TOOL_UNAPPROVED: pinned tool `{}` ({}) requires explicit consent; inspect with `loop inspect \"{}\" --json` and approve with `--approve-tools` or `loop build \"{}\" --approve-tools`",
                    info.id,
                    info.sha256.as_deref().unwrap_or("unknown"),
                    project_root.display(),
                    project_root.display(),
                );
            }
            if info.checksum_match != Some(true) {
                bail!(
                    "E_TOOL_CHECKSUM_MISMATCH: pinned tool `{}` sha256 changed (approved {}, actual {}); re-verify and re-approve before building",
                    info.id,
                    info.approved_sha256.as_deref().unwrap_or("none"),
                    info.sha256.as_deref().unwrap_or("none"),
                );
            }
        }
    }
    Ok(infos)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DagStepReceipt {
    pub id: String,
    pub status: String,
    pub duration_ms: u128,
    pub detail: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildReceipt {
    pub schema_version: u32,
    pub project_name: String,
    pub profile: String,
    pub offline: bool,
    pub component_path: String,
    pub component_sha256: String,
    pub inputs: BTreeMap<String, String>,
    pub tools: BTreeMap<String, String>,
    pub dag_steps: Vec<DagStepReceipt>,
    pub built_at_unix: u64,
}

pub fn build_receipt_path(project_root: &Path) -> PathBuf {
    project_root
        .join(".loop")
        .join("receipts")
        .join("build.json")
}

pub fn build_game_project(
    project_root: &Path,
    release: bool,
    offline: bool,
    approve_tools: bool,
) -> Result<BuildReceipt> {
    prepare_game(project_root, release, offline, approve_tools).map(|(receipt, _)| receipt)
}

// Finish compilation before advertising a stoppable epoch. Hand off the
// verified code in memory, never a mutable store or a path to re-open.
pub(crate) fn prepare_game(
    project_root: &Path,
    release: bool,
    offline: bool,
    approve_tools: bool,
) -> Result<(BuildReceipt, Prepared)> {
    let dir = project_root.canonicalize()?;
    let manifest = crate::dev::Manifest::read(&dir)?;
    ensure!(
        manifest.replay_adapter(),
        "project {} is not a Rust game project",
        dir.display()
    );
    let mut dag_steps = Vec::new();

    // DAG Step 1: verify pinned tools & operator consent
    let t0 = Instant::now();
    let tool_infos = verify_approved_tools(&dir, approve_tools)?;
    let mut tool_hashes = BTreeMap::new();
    for info in &tool_infos {
        if let Some(hash) = &info.sha256 {
            tool_hashes.insert(info.id.clone(), hash.clone());
        }
    }
    dag_steps.push(DagStepReceipt {
        id: "verify-tools".into(),
        status: "ok".into(),
        duration_ms: t0.elapsed().as_millis(),
        detail: format!("verified pinned Rust {RUST_TOOLCHAIN} + wasm32-wasip2"),
    });

    // DAG Step 2: hash declared inputs
    let t1 = Instant::now();
    let source = dir.join(&manifest.source);
    let mut inputs = BTreeMap::new();
    for rel in [
        "loop.toml",
        "component/Cargo.toml",
        "component/Cargo.lock",
        "component/wit/game.wit",
        "component/src/lib.rs",
        "assets/brush.json",
    ] {
        let p = dir.join(rel);
        if p.is_file() {
            inputs.insert(rel.to_string(), sha256_file(&p)?);
        }
    }
    dag_steps.push(DagStepReceipt {
        id: "hash-inputs".into(),
        status: "ok".into(),
        duration_ms: t1.elapsed().as_millis(),
        detail: format!("hashed {} project inputs", inputs.len()),
    });

    let profile = if release { "release" } else { "debug" };
    let expected_wasm = source.join(format!(
        "target/wasm32-wasip2/{profile}/{}.wasm",
        manifest.name.replace('-', "_")
    ));

    let receipt_file = build_receipt_path(&dir);
    // DAG Step 3: Even the generated starter can grow modules or path crates.
    // Always ask Cargo to validate its dependency graph; a prior receipt is not a build.
    let t2 = Instant::now();
    {
        if offline {
            let lock = source.join("Cargo.lock");
            ensure!(
                lock.is_file(),
                "E_OFFLINE_LOCK_MISSING: offline build requires {}; prepare it on a connected machine with `cargo +{RUST_TOOLCHAIN} generate-lockfile --manifest-path \"{}\"`",
                lock.display(),
                source.join("Cargo.toml").display()
            );
        }
        let mut args = vec!["build", "--target", "wasm32-wasip2"];
        if offline {
            args.push("--frozen");
        }
        if release {
            args.push("--release");
        }
        eprintln!("[loop-dag / compile-component] cargo {}", args.join(" "));
        let tool_path = |id: &str| {
            tool_infos
                .iter()
                .find(|info| info.id == id)
                .and_then(|info| info.path.as_deref())
                .context("E_TOOL_MISSING: missing verified path")
        };
        let mut cmd = Command::new(tool_path("cargo")?);
        cmd.args(&args)
            .env("RUSTC", tool_path("rustc")?)
            .env_remove("RUSTC_WRAPPER")
            .env_remove("RUSTC_WORKSPACE_WRAPPER")
            .current_dir(&source)
            .stdin(Stdio::null())
            .env("RUSTUP_TOOLCHAIN", RUST_TOOLCHAIN)
            .env("CARGO_TARGET_DIR", source.join("target"));
        if offline {
            cmd.env("RUSTUP_AUTO_INSTALL", "0");
        }
        let messages = tempfile::tempfile()?;
        let status = cmd
            .args(["--lib", "--message-format=json-render-diagnostics"])
            .stdout(messages.try_clone()?)
            .status()
            .context("spawn pinned cargo for game component build")?;
        if !status.success() {
            if offline {
                bail!(
                    "E_OFFLINE_BUILD_FAILED: frozen Cargo build failed ({status}). Prepare dependencies on a connected machine: `rustup toolchain install {RUST_TOOLCHAIN} --target wasm32-wasip2` and `cargo +{RUST_TOOLCHAIN} fetch --locked --target wasm32-wasip2 --manifest-path \"{}\"` (or Cargo vendor).",
                    source.join("Cargo.toml").display()
                );
            }
            bail!("E_BUILD_FAILED: cargo component build failed with {status}");
        }
        crate::typed_world::check_artifact(messages, &source, &expected_wasm)?;
        ensure!(
            expected_wasm.is_file(),
            "E_BUILD_MISSING_ARTIFACT: expected {}",
            expected_wasm.display()
        );
        dag_steps.push(DagStepReceipt {
            id: "compile-component".into(),
            status: "built".into(),
            duration_ms: t2.elapsed().as_millis(),
            detail: format!("compiled {}", expected_wasm.display()),
        });
    }

    // DAG Step 4: verify compiled Component in Wasmtime
    let t3 = Instant::now();
    let component_sha256 = sha256_file(&expected_wasm)?;
    let component = Prepared::open(&expected_wasm, &component_sha256, &manifest.bindings)?;
    let initial_tick = component.verify()?;
    dag_steps.push(DagStepReceipt {
        id: "verify-component".into(),
        status: "ok".into(),
        duration_ms: t3.elapsed().as_millis(),
        detail: format!(
            "verified {} (tick={}, sha256={})",
            manifest.bindings,
            initial_tick,
            &component_sha256[..12]
        ),
    });

    let receipt = BuildReceipt {
        schema_version: 1,
        project_name: manifest.name,
        profile: profile.to_string(),
        offline,
        component_path: expected_wasm.display().to_string(),
        component_sha256,
        inputs,
        tools: tool_hashes,
        dag_steps,
        built_at_unix: unix_now(),
    };
    fs::create_dir_all(receipt_file.parent().unwrap())?;
    fs::write(&receipt_file, serde_json::to_vec_pretty(&receipt)?)?;
    Ok((receipt, component))
}

pub fn inspect_game_project(project_root: &Path, manifest: &crate::dev::Manifest) -> Result<Value> {
    let dir = project_root.canonicalize()?;
    let lock_path = dir.join("component/Cargo.lock");
    let lock_sha256 = lock_path
        .is_file()
        .then(|| sha256_file(&lock_path))
        .transpose()?;
    let brush_path = dir.join("assets/brush.json");
    let brush_sha256 = brush_path
        .is_file()
        .then(|| sha256_file(&brush_path))
        .transpose()?;
    let tools = inspect_game_tools(&dir)?;
    let receipt: Option<BuildReceipt> = build_receipt_path(&dir)
        .is_file()
        .then(|| {
            fs::read(build_receipt_path(&dir))
                .ok()
                .and_then(|b| serde_json::from_slice(&b).ok())
        })
        .flatten();
    let mut instances = Vec::new();
    let inst_root = dir.join(".loop/instances");
    if inst_root.is_dir() {
        for mode_entry in fs::read_dir(&inst_root)? {
            let mode_entry = mode_entry?;
            if !mode_entry.file_type()?.is_dir() {
                continue;
            }
            for inst_entry in fs::read_dir(mode_entry.path())? {
                let inst_entry = inst_entry?;
                if !inst_entry.file_type()?.is_dir() {
                    continue;
                }
                for epoch_entry in fs::read_dir(inst_entry.path())? {
                    let epoch_entry = epoch_entry?;
                    let launch = epoch_entry.path().join("launch.json");
                    if launch.is_file()
                        && let Ok(v) = serde_json::from_slice::<Value>(&fs::read(&launch)?)
                    {
                        instances.push(v);
                    }
                }
            }
        }
    }
    Ok(json!({
        "projectType": "game",
        "name": manifest.name,
        "bindings": manifest.bindings,
        "host": manifest.host,
        "hostVersion": manifest.host_version,
        "embeddedHostVersion": env!("CARGO_PKG_VERSION"),
        "modes": ["native", "headless"],
        "componentLockSha256": lock_sha256,
        "brushSha256": brush_sha256,
        "tools": tools,
        "latestBuildReceipt": receipt,
        "instances": instances,
    }))
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}
