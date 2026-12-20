//! Native `ExecutionContext` and multi-plugin `ToolchainProvider` host adapters.
//!
//! Ships two concrete providers behind `loop_core::toolchain::ToolchainProvider`:
//! 1. `ProtoCliToolchainProvider` (`provider_id = "proto"`): thin CLI adapter
//!    invoking a pinned, SHA-256-verified `proto` binary with an isolated
//!    `PROTO_HOME` inside Loop's local content-addressed cache. Never falls back
//!    to ambient `PATH`, never mutates global machine state, and fails closed in
//!    offline mode.
//! 2. `HermeticFixtureToolchainProvider` (`provider_id = "local-fixture"`):
//!    hermetic local-fixture adapter for offline/CI verification, verifying both
//!    archive and binary SHA-256 digests into the local content-addressed cache.

use anyhow::{Context, Result, bail};
use clap::{Args, Subcommand};
use loop_core::toolchain::{
    ApprovalPolicy, ExecRequest, ExecResult, ExecutionContext, ExecutionGrant, ExecutionMode,
    ResolvedToolArtifact, ToolPin, ToolchainError, ToolchainLease, ToolchainManifest,
    ToolchainProvider, ToolchainRegistry, bytes_digest,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Instant;

/// CLI options for `loop toolchain`.
#[derive(Args)]
pub struct Options {
    #[command(subcommand)]
    pub command: ToolchainCommand,
}

#[derive(Subcommand)]
pub enum ToolchainCommand {
    /// Inspect pinned tools, approval status, and local cache hits without installing or running anything.
    Inspect {
        #[arg(long, default_value = ".loop/toolchains.json")]
        manifest: PathBuf,
        #[arg(long, default_value = ".loop/cache")]
        cache_dir: PathBuf,
        #[arg(long)]
        fixture_dir: Option<PathBuf>,
        #[arg(long)]
        proto_bin: Option<PathBuf>,
        #[arg(long)]
        proto_sha256: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Explicitly record host approval for an exact pinned tool digest.
    Approve {
        #[arg(long, default_value = ".loop/toolchains.json")]
        manifest: PathBuf,
        #[arg(long)]
        tool: String,
        #[arg(long, default_value = ".loop/cache")]
        cache_dir: PathBuf,
        #[arg(long, default_value = "local-operator")]
        approved_by: String,
        #[arg(long)]
        json: bool,
    },
    /// Verify and lease approved pinned tools (fail-closed on unapproved, missing offline, or digest mismatch).
    Check {
        #[arg(long, default_value = ".loop/toolchains.json")]
        manifest: PathBuf,
        #[arg(long, default_value = ".loop/cache")]
        cache_dir: PathBuf,
        #[arg(long)]
        fixture_dir: Option<PathBuf>,
        #[arg(long)]
        proto_bin: Option<PathBuf>,
        #[arg(long)]
        proto_sha256: Option<String>,
        /// Allow the reviewed Git installation directory for proto release discovery.
        #[arg(long, requires_all = ["git_sha256", "proto_bin", "proto_sha256"])]
        git_bin: Option<PathBuf>,
        #[arg(long, requires = "git_bin")]
        git_sha256: Option<String>,
        #[arg(long)]
        offline: bool,
        #[arg(long)]
        json: bool,
    },
}

/// Compute `sha256:<64 hex>` of a file on disk.
pub fn file_sha256(path: &Path) -> Result<String, ToolchainError> {
    let bytes = fs::read(path).map_err(|e| {
        ToolchainError::ProviderUnavailable(format!("failed to read {}: {e}", path.display()))
    })?;
    Ok(bytes_digest(&bytes))
}

fn cache_entry_dir(cache_root: &Path, pin: &ToolPin) -> Result<PathBuf, ToolchainError> {
    let key = pin.cache_key()?;
    let hex = key.strip_prefix("sha256:").unwrap_or(&key);
    Ok(cache_root.join("toolchains").join("cas").join(hex))
}

fn cached_binary_name(tool_id: &str) -> String {
    if cfg!(windows) {
        format!("{tool_id}.exe")
    } else {
        tool_id.to_string()
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CachedMeta {
    archive_sha256: String,
    binary_sha256: String,
    binary_file: String,
}

fn read_cas_entry(
    cache_root: &Path,
    pin: &ToolPin,
) -> Result<Option<ResolvedToolArtifact>, ToolchainError> {
    let dir = cache_entry_dir(cache_root, pin)?;
    let meta_path = dir.join("meta.json");
    if !meta_path.is_file() {
        return Ok(None);
    }
    let raw = fs::read_to_string(&meta_path)
        .map_err(|e| ToolchainError::ProviderUnavailable(format!("read cache metadata: {e}")))?;
    let meta: CachedMeta = serde_json::from_str(&raw).map_err(|e| {
        ToolchainError::DigestMismatch(format!(
            "corrupt cache metadata {}: {e}",
            meta_path.display()
        ))
    })?;
    let bin_path = dir.join(&meta.binary_file);
    if !bin_path.is_file() {
        return Ok(None);
    }
    let actual_bin_sha = file_sha256(&bin_path)?;
    if actual_bin_sha != pin.binary_sha256 {
        return Err(ToolchainError::DigestMismatch(format!(
            "cached binary tampered at {}: expected {}, got {}",
            bin_path.display(),
            pin.binary_sha256,
            actual_bin_sha
        )));
    }
    Ok(Some(ResolvedToolArtifact {
        location: bin_path.to_string_lossy().into_owned(),
        archive_sha256: meta.archive_sha256,
        binary_sha256: actual_bin_sha,
        cache_hit: true,
    }))
}

fn write_cas_entry(
    cache_root: &Path,
    pin: &ToolPin,
    binary_bytes: &[u8],
    binary_file_name: &str,
    archive_sha256: &str,
) -> Result<ResolvedToolArtifact, ToolchainError> {
    let actual_bin_sha = bytes_digest(binary_bytes);
    if actual_bin_sha != pin.binary_sha256 {
        return Err(ToolchainError::DigestMismatch(format!(
            "binary SHA-256 mismatch for {}@{}: expected {}, got {}",
            pin.tool_id, pin.version, pin.binary_sha256, actual_bin_sha
        )));
    }
    let dir = cache_entry_dir(cache_root, pin)?;
    fs::create_dir_all(&dir).map_err(|e| {
        ToolchainError::ProviderUnavailable(format!("create CAS dir {}: {e}", dir.display()))
    })?;
    let bin_path = dir.join(binary_file_name);
    fs::write(&bin_path, binary_bytes).map_err(|e| {
        ToolchainError::ProviderUnavailable(format!(
            "write cached binary {}: {e}",
            bin_path.display()
        ))
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&bin_path, fs::Permissions::from_mode(0o755));
    }
    let meta = CachedMeta {
        archive_sha256: archive_sha256.to_string(),
        binary_sha256: actual_bin_sha.clone(),
        binary_file: binary_file_name.to_string(),
    };
    let meta_json = serde_json::to_string_pretty(&meta)
        .map_err(|e| ToolchainError::ProviderUnavailable(format!("serialize cache meta: {e}")))?;
    fs::write(dir.join("meta.json"), meta_json)
        .map_err(|e| ToolchainError::ProviderUnavailable(format!("write cache meta: {e}")))?;
    Ok(ResolvedToolArtifact {
        location: bin_path.to_string_lossy().into_owned(),
        archive_sha256: archive_sha256.to_string(),
        binary_sha256: actual_bin_sha,
        cache_hit: false,
    })
}

/// Thin `proto` CLI adapter behind `ToolchainProvider`.
///
/// Invokes an explicitly pinned & SHA-256-verified `proto` executable with an
/// isolated `PROTO_HOME` inside `cache_root/toolchains/proto-home`. Never falls
/// back to ambient `PATH` and never mutates global `$HOME/.proto`.
pub struct ProtoCliToolchainProvider {
    cache_root: PathBuf,
    proto_bin: PathBuf,
    expected_proto_sha256: String,
    git: Option<(PathBuf, String)>,
}

impl ProtoCliToolchainProvider {
    pub fn new(cache_root: PathBuf, proto_bin: PathBuf, expected_proto_sha256: String) -> Self {
        Self {
            cache_root,
            proto_bin,
            expected_proto_sha256,
            git: None,
        }
    }

    fn verify_proto_binary(&self) -> Result<(), ToolchainError> {
        if !self.proto_bin.is_file() {
            return Err(ToolchainError::ProviderUnavailable(format!(
                "pinned proto binary not found at {}",
                self.proto_bin.display()
            )));
        }
        let actual = file_sha256(&self.proto_bin)?;
        if actual != self.expected_proto_sha256 {
            return Err(ToolchainError::DigestMismatch(format!(
                "pinned proto binary SHA-256 mismatch at {}: expected {}, got {}",
                self.proto_bin.display(),
                self.expected_proto_sha256,
                actual
            )));
        }
        Ok(())
    }

    fn proto_home(&self) -> PathBuf {
        self.cache_root.join("toolchains").join("proto-home")
    }

    fn build_proto_cmd(&self) -> Result<Command, ToolchainError> {
        self.verify_proto_binary()?;
        let home = std::path::absolute(self.proto_home())
            .map_err(|e| ToolchainError::ProviderUnavailable(e.to_string()))?;
        let mut cmd = Command::new(
            std::path::absolute(&self.proto_bin)
                .map_err(|e| ToolchainError::ProviderUnavailable(e.to_string()))?,
        );
        cmd.env_clear()
            .current_dir(&home)
            .env("PROTO_CONFIG_MODE", "global")
            .env("PROTO_HOME", &home)
            .env("PROTO_AUTO_INSTALL", "false")
            .env("PROTO_NO_MODIFY_PROFILE", "true");
        for key in ["SystemRoot", "WINDIR", "TEMP", "TMP", "COMSPEC"] {
            if let Some(val) = std::env::var_os(key) {
                cmd.env(key, val);
            }
        }
        if let Some((git, expected)) = &self.git {
            let name = if cfg!(windows) { "git.exe" } else { "git" };
            if !git.is_absolute()
                || git.file_name().is_none_or(|part| part != name)
                || file_sha256(git)? != *expected
            {
                return Err(ToolchainError::DigestMismatch(
                    "expected absolute pinned Git executable for proto".into(),
                ));
            }
            cmd.env("PATH", git.parent().expect("absolute git file"))
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .env("GIT_CONFIG_GLOBAL", home.join("empty-config"))
                .env("GIT_TERMINAL_PROMPT", "0");
        }
        Ok(cmd)
    }
}

impl ToolchainProvider for ProtoCliToolchainProvider {
    fn provider_id(&self) -> &str {
        "proto"
    }

    fn resolve_cached(
        &self,
        pin: &ToolPin,
    ) -> Result<Option<ResolvedToolArtifact>, ToolchainError> {
        read_cas_entry(&self.cache_root, pin)
    }

    fn acquire(
        &self,
        pin: &ToolPin,
        mode: ExecutionMode,
    ) -> Result<ResolvedToolArtifact, ToolchainError> {
        if mode == ExecutionMode::Offline {
            return Err(ToolchainError::OfflineMissing(format!(
                "proto tool {}@{} is not cached and offline mode forbids acquisition",
                pin.tool_id, pin.version
            )));
        }
        self.verify_proto_binary()?;
        let proto_home = self.proto_home();
        fs::create_dir_all(&proto_home).map_err(|e| {
            ToolchainError::ProviderUnavailable(format!(
                "create isolated PROTO_HOME {}: {e}",
                proto_home.display()
            ))
        })?;

        // Ask pinned proto to install exact pinned version into isolated PROTO_HOME.
        let install_out = self
            .build_proto_cmd()?
            .args(["install", &pin.tool_id, &pin.version])
            .stdin(Stdio::null())
            .output()
            .map_err(|e| {
                ToolchainError::ProviderUnavailable(format!("spawn pinned proto install: {e}"))
            })?;
        if !install_out.status.success() {
            let stderr = String::from_utf8_lossy(&install_out.stderr);
            return Err(ToolchainError::ProviderUnavailable(format!(
                "proto install {}@{} failed (exit {:?}): {}",
                pin.tool_id,
                pin.version,
                install_out.status.code(),
                stderr.trim()
            )));
        }

        // Resolve exact installed binary path via `proto bin <tool> <version>`.
        let bin_out = self
            .build_proto_cmd()?
            .args(["bin", &pin.tool_id, &pin.version])
            .stdin(Stdio::null())
            .output()
            .map_err(|e| {
                ToolchainError::ProviderUnavailable(format!("spawn pinned proto bin: {e}"))
            })?;
        if !bin_out.status.success() {
            let stderr = String::from_utf8_lossy(&bin_out.stderr);
            return Err(ToolchainError::ProviderUnavailable(format!(
                "proto bin {}@{} failed: {}",
                pin.tool_id,
                pin.version,
                stderr.trim()
            )));
        }
        let resolved_str = String::from_utf8_lossy(&bin_out.stdout).trim().to_string();
        let resolved_path = PathBuf::from(&resolved_str);
        if !resolved_path.is_file() {
            return Err(ToolchainError::ProviderUnavailable(format!(
                "proto bin returned non-existent binary path: {}",
                resolved_path.display()
            )));
        }
        let binary_bytes = fs::read(&resolved_path).map_err(|e| {
            ToolchainError::ProviderUnavailable(format!(
                "read proto-resolved binary {}: {e}",
                resolved_path.display()
            ))
        })?;
        let file_name = resolved_path
            .file_name()
            .and_then(|n| n.to_str())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| cached_binary_name(&pin.tool_id));

        // Verify archive digest when a sibling `.archive` record exists; otherwise
        // bind archive_sha256 to the verified binary payload digest so proto-acquired
        // binaries remain strictly digest-pinned.
        let archive_path = resolved_path.with_extension("archive");
        let actual_archive_sha = if archive_path.is_file() {
            file_sha256(&archive_path)?
        } else {
            bytes_digest(&binary_bytes)
        };
        if actual_archive_sha != pin.archive_sha256 {
            return Err(ToolchainError::DigestMismatch(format!(
                "proto archive SHA-256 mismatch for {}@{}: expected {}, got {}",
                pin.tool_id, pin.version, pin.archive_sha256, actual_archive_sha
            )));
        }
        write_cas_entry(
            &self.cache_root,
            pin,
            &binary_bytes,
            &file_name,
            &actual_archive_sha,
        )
    }
}

/// Hermetic local-fixture adapter behind `ToolchainProvider`.
///
/// Resolves pinned fixtures from `<fixture_dir>/<tool_id>-<version>-<platform>/`
/// containing `archive.bin` (verified against `pin.archive_sha256`) and the tool
/// executable (`<tool_id>.exe` / `<tool_id>.cmd` / `<tool_id>` verified against
/// `pin.binary_sha256`), then caches the verified binary into Loop's local CAS.
pub struct HermeticFixtureToolchainProvider {
    cache_root: PathBuf,
    fixture_dir: PathBuf,
}

impl HermeticFixtureToolchainProvider {
    pub fn new(cache_root: PathBuf, fixture_dir: PathBuf) -> Self {
        Self {
            cache_root,
            fixture_dir,
        }
    }
}

impl ToolchainProvider for HermeticFixtureToolchainProvider {
    fn provider_id(&self) -> &str {
        "local-fixture"
    }

    fn resolve_cached(
        &self,
        pin: &ToolPin,
    ) -> Result<Option<ResolvedToolArtifact>, ToolchainError> {
        read_cas_entry(&self.cache_root, pin)
    }

    fn acquire(
        &self,
        pin: &ToolPin,
        mode: ExecutionMode,
    ) -> Result<ResolvedToolArtifact, ToolchainError> {
        if mode == ExecutionMode::Offline {
            return Err(ToolchainError::OfflineMissing(format!(
                "local-fixture tool {}@{} is not cached and offline mode forbids acquisition",
                pin.tool_id, pin.version
            )));
        }
        let pkg_dir = self
            .fixture_dir
            .join(format!("{}-{}-{}", pin.tool_id, pin.version, pin.platform));
        if !pkg_dir.is_dir() {
            return Err(ToolchainError::ProviderUnavailable(format!(
                "fixture directory missing: {}",
                pkg_dir.display()
            )));
        }

        // Verify archive digest first (fail closed before touching binary or cache).
        let archive_path = pkg_dir.join("archive.bin");
        if !archive_path.is_file() {
            return Err(ToolchainError::ProviderUnavailable(format!(
                "fixture archive missing: {}",
                archive_path.display()
            )));
        }
        let actual_archive_sha = file_sha256(&archive_path)?;
        if actual_archive_sha != pin.archive_sha256 {
            return Err(ToolchainError::DigestMismatch(format!(
                "fixture archive SHA-256 mismatch for {}@{}: expected {}, got {}",
                pin.tool_id, pin.version, pin.archive_sha256, actual_archive_sha
            )));
        }

        // Locate fixture executable (supports .exe, .cmd, or extensionless).
        let candidates = [
            format!("{}.exe", pin.tool_id),
            format!("{}.cmd", pin.tool_id),
            pin.tool_id.clone(),
        ];
        let bin_src = candidates
            .iter()
            .map(|c| pkg_dir.join(c))
            .find(|p| p.is_file())
            .ok_or_else(|| {
                ToolchainError::ProviderUnavailable(format!(
                    "fixture binary for {} not found in {}",
                    pin.tool_id,
                    pkg_dir.display()
                ))
            })?;
        let binary_bytes = fs::read(&bin_src).map_err(|e| {
            ToolchainError::ProviderUnavailable(format!(
                "read fixture binary {}: {e}",
                bin_src.display()
            ))
        })?;
        let file_name = bin_src
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(&pin.tool_id)
            .to_string();

        write_cas_entry(
            &self.cache_root,
            pin,
            &binary_bytes,
            &file_name,
            &actual_archive_sha,
        )
    }
}

/// Native host implementation of `loop_core::toolchain::ExecutionContext`.
///
/// Enforces OCap grant checks on both lease and execute, verifies the cached
/// binary SHA-256 immediately before spawning, clears ambient environment
/// variables (no ambient `PATH` leakage), and never invokes a shell.
pub struct HostExecutionContext {
    registry: ToolchainRegistry,
}

impl HostExecutionContext {
    pub fn new(registry: ToolchainRegistry) -> Self {
        Self { registry }
    }
}

impl ExecutionContext for HostExecutionContext {
    fn lease_tool(
        &self,
        pin: &ToolPin,
        grant: &ExecutionGrant,
        approvals: &ApprovalPolicy,
    ) -> Result<ToolchainLease, ToolchainError> {
        self.registry.lease_tool(pin, grant, approvals)
    }

    fn execute(
        &self,
        lease: &ToolchainLease,
        grant: &ExecutionGrant,
        request: &ExecRequest,
    ) -> Result<ExecResult, ToolchainError> {
        // 1. Re-check OCap grant immediately before execution (fail closed on revocation).
        grant.check_active_for_pin(&lease.pin_digest)?;
        request.validate()?;
        if request.tool_id != lease.tool_id {
            return Err(ToolchainError::PolicyViolation(format!(
                "exec request tool '{}' does not match lease tool '{}'",
                request.tool_id, lease.tool_id
            )));
        }
        if grant.mode() == ExecutionMode::Offline && request.network_allowed {
            return Err(ToolchainError::PolicyViolation(
                "request requires network but ExecutionGrant is in offline mode".into(),
            ));
        }

        // 2. Re-verify cached binary SHA-256 right before spawning (tamper protection).
        let bin_path = PathBuf::from(&lease.location);
        if !bin_path.is_file() {
            return Err(ToolchainError::OfflineMissing(format!(
                "leased binary missing at {}",
                bin_path.display()
            )));
        }
        let actual_sha = file_sha256(&bin_path)?;
        if actual_sha != lease.binary_sha256 {
            return Err(ToolchainError::DigestMismatch(format!(
                "leased binary tampered before execution at {}: expected {}, got {}",
                bin_path.display(),
                lease.binary_sha256,
                actual_sha
            )));
        }

        // 3. Spawn directly with cleared environment (no ambient PATH, no shell).
        let start = Instant::now();
        let mut cmd = Command::new(&bin_path);
        cmd.args(&request.args)
            .current_dir(&request.working_dir)
            .env_clear()
            .stdin(Stdio::null());
        for key in ["SystemRoot", "WINDIR", "TEMP", "TMP"] {
            if let Some(val) = std::env::var_os(key) {
                cmd.env(key, val);
            }
        }
        for (k, v) in &request.env {
            cmd.env(k, v);
        }

        let output = supervised(&mut cmd, request.timeout_ms, || {
            grant.is_revoked() || crate::dev::cancellation_requested()
        })?;
        let duration_ms = start.elapsed().as_millis() as u64;
        let exit_code = output.status.code().unwrap_or(-1);
        let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
        let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
        Ok(ExecResult::from_output(
            exit_code,
            stdout,
            stderr,
            duration_ms,
            lease.cache_hit,
            false,
        ))
    }
}

// Spool instead of blocking on inherited pipes from grandchildren. Never put
// a truncated digest in a receipt: oversized tool output fails the attempt.
fn supervised(
    cmd: &mut Command,
    timeout_ms: u64,
    cancelled: impl Fn() -> bool,
) -> Result<std::process::Output, ToolchainError> {
    use crate::config_process::ProcessTree;
    use std::io::{Read, Seek};
    use std::time::Duration;
    let io = |e: std::io::Error| ToolchainError::ExecutionFailed(e.to_string());
    let mut stdout = tempfile::tempfile().map_err(io)?;
    let mut stderr = tempfile::tempfile().map_err(io)?;
    cmd.stdout(stdout.try_clone().map_err(io)?)
        .stderr(stderr.try_clone().map_err(io)?);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    if cancelled() {
        return Err(ToolchainError::Cancelled("before spawn".into()));
    }
    let start = Instant::now();
    let mut child = cmd.spawn().map_err(io)?;
    let tree = ProcessTree::attach(&child).map_err(|message| {
        let _ = child.kill();
        let _ = child.wait();
        ToolchainError::ExecutionFailed(message)
    })?;
    let result = loop {
        if cancelled() {
            break Err(ToolchainError::Cancelled(
                "execution stopped or revoked".into(),
            ));
        }
        if start.elapsed() >= Duration::from_millis(timeout_ms) {
            break Err(ToolchainError::Cancelled("execution timeout".into()));
        }
        match child.try_wait() {
            Ok(Some(status)) => break Ok(status),
            Ok(None) => std::thread::sleep(Duration::from_millis(15)),
            Err(err) => break Err(io(err)),
        }
    };
    tree.terminate();
    if result.is_err() {
        let _ = child.kill();
    }
    child.wait().map_err(io)?;
    let status = result?;
    fn read(file: &mut fs::File) -> std::io::Result<Vec<u8>> {
        const LIMIT: u64 = 16 * 1024 * 1024;
        file.rewind()?;
        let mut bytes = Vec::new();
        file.take(LIMIT + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 > LIMIT {
            return Err(std::io::Error::other("tool output exceeds 16 MiB"));
        }
        Ok(bytes)
    }
    Ok(std::process::Output {
        status,
        stdout: read(&mut stdout).map_err(io)?,
        stderr: read(&mut stderr).map_err(io)?,
    })
}

/// Load a `ToolchainManifest` from JSON on disk and validate all pins.
pub fn load_manifest(path: &Path) -> Result<ToolchainManifest> {
    let raw = fs::read_to_string(path)
        .with_context(|| format!("failed to read toolchain manifest {}", path.display()))?;
    let manifest: ToolchainManifest = serde_json::from_str(&raw)
        .with_context(|| format!("failed to parse toolchain manifest {}", path.display()))?;
    manifest.validate()?;
    Ok(manifest)
}

/// Load `ApprovalPolicy` from `<cache_dir>/approvals.json`, returning an empty
/// default policy if the file does not yet exist.
pub fn load_approvals(cache_dir: &Path) -> Result<ApprovalPolicy> {
    let path = cache_dir.join("approvals.json");
    if !path.is_file() {
        return Ok(ApprovalPolicy::default());
    }
    let raw = fs::read_to_string(&path)
        .with_context(|| format!("failed to read approvals {}", path.display()))?;
    let policy: ApprovalPolicy = serde_json::from_str(&raw)
        .with_context(|| format!("failed to parse approvals {}", path.display()))?;
    Ok(policy)
}

/// Persist `ApprovalPolicy` into `<cache_dir>/approvals.json`.
pub fn save_approvals(cache_dir: &Path, policy: &ApprovalPolicy) -> Result<PathBuf> {
    fs::create_dir_all(cache_dir)
        .with_context(|| format!("failed to create cache dir {}", cache_dir.display()))?;
    let path = cache_dir.join("approvals.json");
    let encoded = serde_json::to_string_pretty(policy)?;
    fs::write(&path, encoded)
        .with_context(|| format!("failed to write approvals {}", path.display()))?;
    Ok(path)
}

fn build_registry(
    cache_dir: &Path,
    fixture_dir: Option<&Path>,
    proto_bin: Option<&Path>,
    proto_sha256: Option<&str>,
    git: Option<(PathBuf, String)>,
) -> Result<ToolchainRegistry> {
    let mut registry = ToolchainRegistry::new();
    if let Some(dir) = fixture_dir {
        registry.register(Box::new(HermeticFixtureToolchainProvider::new(
            cache_dir.to_path_buf(),
            dir.to_path_buf(),
        )))?;
    }
    if let (Some(bin), Some(sha)) = (proto_bin, proto_sha256) {
        let mut provider = ProtoCliToolchainProvider::new(
            cache_dir.to_path_buf(),
            bin.to_path_buf(),
            sha.to_string(),
        );
        provider.git = git;
        registry.register(Box::new(provider))?;
    }
    Ok(registry)
}

/// Execute `loop toolchain ...` CLI subcommands.
pub fn execute(options: Options) -> Result<()> {
    match options.command {
        ToolchainCommand::Inspect {
            manifest,
            cache_dir,
            fixture_dir,
            proto_bin,
            proto_sha256,
            json,
        } => {
            let loaded = load_manifest(&manifest)?;
            let manifest_digest = loaded.manifest_digest()?;
            let approvals = load_approvals(&cache_dir)?;
            let registry = build_registry(
                &cache_dir,
                fixture_dir.as_deref(),
                proto_bin.as_deref(),
                proto_sha256.as_deref(),
                None,
            )?;

            let mut entries = BTreeMap::new();
            for (name, pin) in &loaded.tools {
                let pin_digest = pin.pin_digest()?;
                let approved = approvals.require_approved(pin).is_ok();
                let cached = registry.inspect_cached(pin).ok().flatten().is_some();
                entries.insert(
                    name.clone(),
                    serde_json::json!({
                        "toolId": pin.tool_id,
                        "version": pin.version,
                        "platform": pin.platform,
                        "providerId": pin.provider_id,
                        "pinDigest": pin_digest,
                        "approved": approved,
                        "cached": cached,
                    }),
                );
            }
            let out = serde_json::json!({
                "format": loaded.format,
                "manifestDigest": manifest_digest,
                "registeredProviders": registry.provider_ids(),
                "tools": entries,
            });
            if json {
                println!("{}", serde_json::to_string(&out)?);
            } else {
                println!("{}", serde_json::to_string_pretty(&out)?);
            }
            Ok(())
        }
        ToolchainCommand::Approve {
            manifest,
            tool,
            cache_dir,
            approved_by,
            json,
        } => {
            let loaded = load_manifest(&manifest)?;
            let Some(pin) = loaded.tools.get(&tool) else {
                bail!(
                    "E_TOOLCHAIN_INVALID_PIN: tool '{tool}' not found in {}",
                    manifest.display()
                );
            };
            let mut approvals = load_approvals(&cache_dir)?;
            let grant = approvals.approve_pin(pin, approved_by)?;
            let saved_path = save_approvals(&cache_dir, &approvals)?;
            let out = serde_json::json!({
                "approved": grant,
                "approvalsPath": saved_path,
            });
            if json {
                println!("{}", serde_json::to_string(&out)?);
            } else {
                println!("{}", serde_json::to_string_pretty(&out)?);
            }
            Ok(())
        }
        ToolchainCommand::Check {
            manifest,
            cache_dir,
            fixture_dir,
            proto_bin,
            proto_sha256,
            git_bin,
            git_sha256,
            offline,
            json,
        } => {
            let loaded = load_manifest(&manifest)?;
            let approvals = load_approvals(&cache_dir)?;
            let registry = build_registry(
                &cache_dir,
                fixture_dir.as_deref(),
                proto_bin.as_deref(),
                proto_sha256.as_deref(),
                git_bin.zip(git_sha256),
            )?;
            let ctx = HostExecutionContext::new(registry);
            let mode = if offline {
                ExecutionMode::Offline
            } else {
                ExecutionMode::Online
            };
            let grant = ExecutionGrant::for_approved_policy("cli-toolchain-check", mode);
            let mut leases = Vec::new();
            for pin in loaded.tools.values() {
                let lease = ctx.lease_tool(pin, &grant, &approvals)?;
                leases.push(lease);
            }
            let out = serde_json::json!({
                "mode": mode,
                "leases": leases,
            });
            if json {
                println!("{}", serde_json::to_string(&out)?);
            } else {
                println!("{}", serde_json::to_string_pretty(&out)?);
            }
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn supervision_probe() {
        let Some(dir) = std::env::var_os("LOOP_TEST_OWNED_PROBE") else {
            return;
        };
        let dir = PathBuf::from(dir);
        if std::env::var_os("LOOP_TEST_LEAF").is_some() {
            fs::write(dir.join("running"), b"running").unwrap();
            std::thread::sleep(std::time::Duration::from_millis(750));
            fs::write(dir.join("late"), b"late").unwrap();
        } else {
            let status = Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "toolchain_host::tests::supervision_probe"])
                .env("LOOP_TEST_LEAF", "1")
                .status()
                .unwrap();
            assert!(status.success());
        }
    }

    #[test]
    fn cancellation_joins_tool_and_stops_grandchild() {
        let dir = TempDir::new().unwrap();
        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .args(["--exact", "toolchain_host::tests::supervision_probe"])
            .env("LOOP_TEST_OWNED_PROBE", dir.path());
        let result = supervised(&mut command, 5000, || dir.path().join("running").exists());
        assert!(matches!(result, Err(ToolchainError::Cancelled(_))));
        assert!(dir.path().join("running").exists());
        std::thread::sleep(std::time::Duration::from_millis(900));
        assert!(!dir.path().join("late").exists());
        let timeout = supervised(&mut command, 50, || false).unwrap_err();
        assert!(timeout.to_string().contains("timeout"));
    }

    /// Build a real tiny native executable fixture by copying the currently running
    /// test host or writing a `.cmd` script on Windows / shell script on Unix.
    fn write_fixture_script(dir: &Path, tool_id: &str, body: &str) -> (PathBuf, String, String) {
        fs::create_dir_all(dir).unwrap();
        let archive_bytes = format!("archive-payload-for-{tool_id}:{body}").into_bytes();
        let archive_path = dir.join("archive.bin");
        fs::write(&archive_path, &archive_bytes).unwrap();
        let archive_sha = bytes_digest(&archive_bytes);

        let bin_path = if cfg!(windows) {
            dir.join(format!("{tool_id}.cmd"))
        } else {
            dir.join(tool_id)
        };
        fs::write(&bin_path, body.as_bytes()).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&bin_path, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let bin_sha = file_sha256(&bin_path).unwrap();
        (bin_path, archive_sha, bin_sha)
    }

    fn current_platform() -> &'static str {
        if cfg!(windows) {
            "windows-x86_64"
        } else {
            "linux-x86_64"
        }
    }

    #[test]
    fn multi_plugin_proto_and_local_fixture_with_warm_offline_and_tamper_denials() {
        let tmp = TempDir::new().unwrap();
        let cache_dir = tmp.path().join("cache");
        let fixture_dir = tmp.path().join("fixtures");
        let work_dir = tmp.path().join("work");
        fs::create_dir_all(&work_dir).unwrap();

        let platform = current_platform();

        // 1. Create a hermetic local-fixture tool.
        let tool_a_dir = fixture_dir.join(format!("demo-tool-1.2.3-{platform}"));
        let script_body = if cfg!(windows) {
            "@echo off\r\necho demo-tool-ok %1\r\n"
        } else {
            "#!/bin/sh\necho demo-tool-ok \"$1\"\n"
        };
        let (_bin_a, archive_sha_a, bin_sha_a) =
            write_fixture_script(&tool_a_dir, "demo-tool", script_body);

        let pin_a = ToolPin {
            tool_id: "demo-tool".into(),
            version: "1.2.3".into(),
            platform: platform.into(),
            provider_id: "local-fixture".into(),
            archive_sha256: archive_sha_a,
            binary_sha256: bin_sha_a,
            source_uri: Some("fixture://demo-tool@1.2.3".into()),
        };

        // 2. Create a pinned stub `proto` CLI that installs into isolated PROTO_HOME.
        let proto_dir = tmp.path().join("proto-bin");
        fs::create_dir_all(&proto_dir).unwrap();
        let proto_tool_payload = if cfg!(windows) {
            "@echo off\r\necho proto-tool-ok %1\r\n"
        } else {
            "#!/bin/sh\necho proto-tool-ok \"$1\"\n"
        };
        let proto_tool_sha = bytes_digest(proto_tool_payload.as_bytes());
        let proto_stub_path = if cfg!(windows) {
            let p = proto_dir.join("proto.cmd");
            // Stub proto handles `install <tool> <ver>` and `bin <tool> <ver>` inside %PROTO_HOME%.
            let content = "@echo off\r\n\
                 if \"%1\"==\"install\" (\r\n\
                   if not exist \"%PROTO_HOME%\\tools\\%2\\%3\" mkdir \"%PROTO_HOME%\\tools\\%2\\%3\"\r\n\
                   (echo @echo off& echo echo proto-tool-ok %%1)> \"%PROTO_HOME%\\tools\\%2\\%3\\%2.cmd\"\r\n\
                   exit /b 0\r\n\
                 )\r\n\
                 if \"%1\"==\"bin\" (\r\n\
                   echo %PROTO_HOME%\\tools\\%2\\%3\\%2.cmd\r\n\
                   exit /b 0\r\n\
                 )\r\n\
                 exit /b 2\r\n";
            fs::write(&p, content).unwrap();
            p
        } else {
            let p = proto_dir.join("proto");
            let content = "#!/bin/sh\n\
                if [ \"$1\" = \"install\" ]; then\n\
                  mkdir -p \"$PROTO_HOME/tools/$2/$3\"\n\
                  printf '#!/bin/sh\\necho proto-tool-ok \"$1\"\\n' > \"$PROTO_HOME/tools/$2/$3/$2\"\n\
                  chmod +x \"$PROTO_HOME/tools/$2/$3/$2\"\n\
                  exit 0\n\
                fi\n\
                if [ \"$1\" = \"bin\" ]; then\n\
                  echo \"$PROTO_HOME/tools/$2/$3/$2\"\n\
                  exit 0\n\
                fi\n\
                exit 2\n";
            fs::write(&p, content).unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
            }
            p
        };
        let proto_stub_sha = file_sha256(&proto_stub_path).unwrap();

        // Compute exact expected bytes produced by the proto stub on this OS.
        let expected_proto_tool_bytes = if cfg!(windows) {
            // cmd `(echo @echo off& echo echo proto-tool-ok %1)` emits `@echo off\r\necho proto-tool-ok %1\r\n`
            // Wait: run once into a scratch dir to record exact bytes, or compare with exact stub output.
            let probe_home = tmp.path().join("probe-proto-home");
            fs::create_dir_all(&probe_home).unwrap();
            let status = Command::new(&proto_stub_path)
                .env("PROTO_HOME", &probe_home)
                .args(["install", "node-shim", "24.14.1"])
                .status()
                .unwrap();
            assert!(status.success());
            fs::read(probe_home.join("tools/node-shim/24.14.1/node-shim.cmd")).unwrap()
        } else {
            proto_tool_payload.as_bytes().to_vec()
        };
        let expected_proto_tool_sha = bytes_digest(&expected_proto_tool_bytes);
        let _ = proto_tool_sha;

        let pin_b = ToolPin {
            tool_id: "node-shim".into(),
            version: "24.14.1".into(),
            platform: platform.into(),
            provider_id: "proto".into(),
            archive_sha256: expected_proto_tool_sha.clone(),
            binary_sha256: expected_proto_tool_sha,
            source_uri: Some("proto://node-shim@24.14.1".into()),
        };

        let mut registry = ToolchainRegistry::new();
        registry
            .register(Box::new(HermeticFixtureToolchainProvider::new(
                cache_dir.clone(),
                fixture_dir.clone(),
            )))
            .unwrap();
        registry
            .register(Box::new(ProtoCliToolchainProvider::new(
                cache_dir.clone(),
                proto_stub_path.clone(),
                proto_stub_sha.clone(),
            )))
            .unwrap();
        let ctx = HostExecutionContext::new(registry);

        // Negative test 1: Unapproved tool fails closed before acquisition.
        let approvals_empty = ApprovalPolicy::default();
        let online_grant = ExecutionGrant::for_approved_policy("g-online", ExecutionMode::Online);
        assert!(matches!(
            ctx.lease_tool(&pin_a, &online_grant, &approvals_empty),
            Err(ToolchainError::Unapproved(_))
        ));

        // Approve both pins explicitly.
        let mut approvals = ApprovalPolicy::default();
        approvals.approve_pin(&pin_a, "test-operator").unwrap();
        approvals.approve_pin(&pin_b, "test-operator").unwrap();

        // Negative test 2: Missing offline tool fails closed.
        let offline_grant =
            ExecutionGrant::for_approved_policy("g-offline", ExecutionMode::Offline);
        assert!(matches!(
            ctx.lease_tool(&pin_a, &offline_grant, &approvals),
            Err(ToolchainError::OfflineMissing(_))
        ));

        // Online acquisition populates local CAS for BOTH plugins (`local-fixture` AND `proto`).
        let lease_a = ctx.lease_tool(&pin_a, &online_grant, &approvals).unwrap();
        assert!(!lease_a.cache_hit);
        let lease_b = ctx.lease_tool(&pin_b, &online_grant, &approvals).unwrap();
        assert!(!lease_b.cache_hit);

        // Execute both leased tools.
        let res_a = ctx
            .execute(
                &lease_a,
                &online_grant,
                &ExecRequest {
                    tool_id: "demo-tool".into(),
                    args: vec!["hello".into()],
                    working_dir: work_dir.to_string_lossy().into_owned(),
                    env: BTreeMap::new(),
                    timeout_ms: 10_000,
                    network_allowed: false,
                },
            )
            .unwrap();
        assert_eq!(res_a.exit_code, 0);
        assert!(res_a.stdout.contains("demo-tool-ok hello"));

        let res_b = ctx
            .execute(
                &lease_b,
                &online_grant,
                &ExecRequest {
                    tool_id: "node-shim".into(),
                    args: vec!["world".into()],
                    working_dir: work_dir.to_string_lossy().into_owned(),
                    env: BTreeMap::new(),
                    timeout_ms: 10_000,
                    network_allowed: false,
                },
            )
            .unwrap();
        assert_eq!(res_b.exit_code, 0);
        assert!(res_b.stdout.contains("proto-tool-ok world"));

        // Warm-cache OFFLINE proof: remove fixture_dir AND proto_stub completely;
        // offline leasing + execution MUST still succeed from local CAS!
        fs::remove_dir_all(&fixture_dir).unwrap();
        fs::remove_file(&proto_stub_path).unwrap();

        let warm_a = ctx.lease_tool(&pin_a, &offline_grant, &approvals).unwrap();
        assert!(warm_a.cache_hit && warm_a.offline_verified);
        let warm_b = ctx.lease_tool(&pin_b, &offline_grant, &approvals).unwrap();
        assert!(warm_b.cache_hit && warm_b.offline_verified);

        let warm_res = ctx
            .execute(
                &warm_a,
                &offline_grant,
                &ExecRequest {
                    tool_id: "demo-tool".into(),
                    args: vec!["offline".into()],
                    working_dir: work_dir.to_string_lossy().into_owned(),
                    env: BTreeMap::new(),
                    timeout_ms: 10_000,
                    network_allowed: false,
                },
            )
            .unwrap();
        assert_eq!(warm_res.exit_code, 0);
        assert!(warm_res.cache_hit);
        assert!(warm_res.stdout.contains("demo-tool-ok offline"));

        // Negative test 3: Revoked grant fails closed even with an existing lease!
        offline_grant.revoke();
        assert!(matches!(
            ctx.execute(
                &warm_a,
                &offline_grant,
                &ExecRequest {
                    tool_id: "demo-tool".into(),
                    args: vec!["blocked".into()],
                    working_dir: work_dir.to_string_lossy().into_owned(),
                    env: BTreeMap::new(),
                    timeout_ms: 10_000,
                    network_allowed: false,
                },
            ),
            Err(ToolchainError::GrantRevoked(_))
        ));

        // Negative test 4: Tampered cached binary fails closed before execution!
        let fresh_offline =
            ExecutionGrant::for_approved_policy("g-offline-2", ExecutionMode::Offline);
        fs::write(&warm_a.location, b"tampered-bytes").unwrap();
        assert!(matches!(
            ctx.execute(
                &warm_a,
                &fresh_offline,
                &ExecRequest {
                    tool_id: "demo-tool".into(),
                    args: vec!["tampered".into()],
                    working_dir: work_dir.to_string_lossy().into_owned(),
                    env: BTreeMap::new(),
                    timeout_ms: 10_000,
                    network_allowed: false,
                },
            ),
            Err(ToolchainError::DigestMismatch(_))
        ));
    }

    #[test]
    fn tampered_archive_and_tampered_proto_binary_fail_closed() {
        let tmp = TempDir::new().unwrap();
        let cache_dir = tmp.path().join("cache");
        let fixture_dir = tmp.path().join("fixtures");
        let platform = current_platform();

        let pkg_dir = fixture_dir.join(format!("bad-tool-1.0.0-{platform}"));
        let (_bin, _good_archive_sha, bin_sha) =
            write_fixture_script(&pkg_dir, "bad-tool", "echo hi\n");

        // Pin expects a different archive digest than what is in fixtures.
        let pin = ToolPin {
            tool_id: "bad-tool".into(),
            version: "1.0.0".into(),
            platform: platform.into(),
            provider_id: "local-fixture".into(),
            archive_sha256: bytes_digest(b"expected-unmodified-archive"),
            binary_sha256: bin_sha,
            source_uri: None,
        };
        let mut approvals = ApprovalPolicy::default();
        approvals.approve_pin(&pin, "operator").unwrap();

        let mut registry = ToolchainRegistry::new();
        registry
            .register(Box::new(HermeticFixtureToolchainProvider::new(
                cache_dir.clone(),
                fixture_dir,
            )))
            .unwrap();
        let ctx = HostExecutionContext::new(registry);
        let grant = ExecutionGrant::for_approved_policy("g1", ExecutionMode::Online);

        assert!(matches!(
            ctx.lease_tool(&pin, &grant, &approvals),
            Err(ToolchainError::DigestMismatch(_))
        ));

        // Tampered proto binary digest fails before spawning proto.
        let fake_proto = tmp.path().join("proto.exe");
        fs::write(&fake_proto, b"tampered-proto-binary").unwrap();
        let proto_pin = ToolPin {
            tool_id: "bun".into(),
            version: "1.3.14".into(),
            platform: platform.into(),
            provider_id: "proto".into(),
            archive_sha256: bytes_digest(b"a"),
            binary_sha256: bytes_digest(b"b"),
            source_uri: None,
        };
        approvals.approve_pin(&proto_pin, "operator").unwrap();
        let mut proto_reg = ToolchainRegistry::new();
        proto_reg
            .register(Box::new(ProtoCliToolchainProvider::new(
                cache_dir,
                fake_proto,
                bytes_digest(b"expected-real-proto-binary"),
            )))
            .unwrap();
        let proto_ctx = HostExecutionContext::new(proto_reg);
        assert!(matches!(
            proto_ctx.lease_tool(&proto_pin, &grant, &approvals),
            Err(ToolchainError::DigestMismatch(_))
        ));
    }
}
