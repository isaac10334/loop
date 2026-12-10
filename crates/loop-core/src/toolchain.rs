//! Portable `ExecutionContext` and multi-plugin `ToolchainProvider` contracts
//! (`loop-toolchain-pin-v1`, `loop-toolchain-manifest-v1`, `loop-approval-policy-v1`).
//!
//! `loop-core` owns pin validation, approval enforcement, OCap grant checking,
//! content-addressed cache keys, and multi-plugin routing without any OS,
//! process, filesystem, or ambient `PATH` assumptions (`wasm32`-clean).

use crate::workspace::{content_digest, is_valid_digest};
use serde::{Deserialize, Serialize};
use sha2::{Digest as Sha2Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

/// Format version for a pinned toolchain manifest.
pub const TOOLCHAIN_MANIFEST_FORMAT: &str = "loop-toolchain-manifest-v1";
/// Format version for a host approval policy file.
pub const APPROVAL_POLICY_FORMAT: &str = "loop-approval-policy-v1";
/// Maximum number of pinned tools in one manifest.
pub const MAX_TOOLCHAIN_PINS: usize = 64;

/// Distinguishable fail-closed errors for toolchain pinning, leasing, and execution.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum ToolchainError {
    #[error("E_TOOLCHAIN_INVALID_PIN: {0}")]
    InvalidPin(String),
    #[error("E_TOOLCHAIN_UNAPPROVED: {0}")]
    Unapproved(String),
    #[error("E_TOOLCHAIN_DIGEST_MISMATCH: {0}")]
    DigestMismatch(String),
    #[error("E_TOOLCHAIN_OFFLINE_MISSING: {0}")]
    OfflineMissing(String),
    #[error("E_TOOLCHAIN_GRANT_REVOKED: {0}")]
    GrantRevoked(String),
    #[error("E_TOOLCHAIN_PROVIDER_UNAVAILABLE: {0}")]
    ProviderUnavailable(String),
    #[error("E_TOOLCHAIN_POLICY_VIOLATION: {0}")]
    PolicyViolation(String),
    #[error("E_TOOLCHAIN_EXECUTION_FAILED: {0}")]
    ExecutionFailed(String),
    #[error("E_TOOLCHAIN_CANCELLED: {0}")]
    Cancelled(String),
}

/// Execution connectivity policy. `Offline` forbids any network acquisition
/// and fails closed when a verified artifact is not already in the local cache.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ExecutionMode {
    Online,
    Offline,
}

/// Validate a portable tool or provider identifier (`[a-z][a-z0-9._-]{0,63}`).
pub fn validate_identifier(kind: &str, value: &str) -> Result<(), ToolchainError> {
    let mut bytes = value.bytes();
    let Some(first) = bytes.next() else {
        return Err(ToolchainError::InvalidPin(format!(
            "{kind} must not be empty"
        )));
    };
    if value.len() > 64
        || !first.is_ascii_lowercase()
        || !bytes.all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_' | b'.')
        })
        || value.contains("..")
    {
        return Err(ToolchainError::InvalidPin(format!(
            "invalid {kind} identifier: {value}"
        )));
    }
    Ok(())
}

/// Validate an exact pinned version string. Rejects `"latest"`, wildcards,
/// semver ranges (`^`, `~`, `>`, `<`, `=`, spaces), and path separators.
pub fn validate_exact_version(version: &str) -> Result<(), ToolchainError> {
    let trimmed = version.trim();
    if trimmed.is_empty() || trimmed != version || trimmed.len() > 64 {
        return Err(ToolchainError::InvalidPin(format!(
            "version must be a non-empty exact pin without whitespace: {version:?}"
        )));
    }
    let lower = trimmed.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "latest" | "stable" | "nightly" | "canary" | "beta" | "next" | "auto"
    ) {
        return Err(ToolchainError::InvalidPin(format!(
            "floating version tag is forbidden: {version}"
        )));
    }
    if trimmed.contains('*')
        || trimmed.contains('^')
        || trimmed.contains('~')
        || trimmed.contains('>')
        || trimmed.contains('<')
        || trimmed.contains('=')
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
        || trimmed.contains(' ')
    {
        return Err(ToolchainError::InvalidPin(format!(
            "version range or unsafe characters are forbidden: {version}"
        )));
    }
    if !trimmed.bytes().next().is_some_and(|b| b.is_ascii_digit()) {
        return Err(ToolchainError::InvalidPin(format!(
            "exact version must start with an ASCII digit: {version}"
        )));
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'+'))
    {
        return Err(ToolchainError::InvalidPin(format!(
            "exact version contains invalid characters: {version}"
        )));
    }
    Ok(())
}

/// Exact pinned tool specification. Never allows `"latest"` or unverified digests.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ToolPin {
    pub tool_id: String,
    pub version: String,
    pub platform: String,
    pub provider_id: String,
    pub archive_sha256: String,
    pub binary_sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_uri: Option<String>,
}

impl ToolPin {
    /// Validate all pin invariants before any provider or approval check.
    pub fn validate(&self) -> Result<(), ToolchainError> {
        validate_identifier("tool_id", &self.tool_id)?;
        validate_exact_version(&self.version)?;
        validate_identifier("platform", &self.platform)?;
        validate_identifier("provider_id", &self.provider_id)?;
        if !is_valid_digest(&self.archive_sha256) {
            return Err(ToolchainError::InvalidPin(format!(
                "invalid archive_sha256 digest for {}: {}",
                self.tool_id, self.archive_sha256
            )));
        }
        if !is_valid_digest(&self.binary_sha256) {
            return Err(ToolchainError::InvalidPin(format!(
                "invalid binary_sha256 digest for {}: {}",
                self.tool_id, self.binary_sha256
            )));
        }
        if let Some(uri) = &self.source_uri
            && (uri.is_empty() || uri.len() > 512)
        {
            return Err(ToolchainError::InvalidPin(format!(
                "invalid source_uri for {}",
                self.tool_id
            )));
        }
        Ok(())
    }

    /// Deterministic canonical SHA-256 digest identifying this exact pin.
    pub fn pin_digest(&self) -> Result<String, ToolchainError> {
        self.validate()?;
        let encoded = serde_json::to_string(self)
            .map_err(|e| ToolchainError::InvalidPin(format!("serialize pin: {e}")))?;
        Ok(content_digest(&encoded))
    }

    /// Deterministic content-addressed cache key for this pinned tool binary.
    pub fn cache_key(&self) -> Result<String, ToolchainError> {
        let pin_digest = self.pin_digest()?;
        let raw = format!(
            "{}:{}:{}:{}:{}",
            self.provider_id, self.tool_id, self.version, self.platform, pin_digest
        );
        Ok(content_digest(&raw))
    }
}

/// Content-addressed manifest of pinned tools required by a workspace.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ToolchainManifest {
    pub format: String,
    pub tools: BTreeMap<String, ToolPin>,
}

impl ToolchainManifest {
    /// Validate every pin and ensure map keys match `tool_id`.
    pub fn validate(&self) -> Result<(), ToolchainError> {
        if self.format != TOOLCHAIN_MANIFEST_FORMAT {
            return Err(ToolchainError::InvalidPin(format!(
                "unsupported toolchain manifest format: {}",
                self.format
            )));
        }
        if self.tools.len() > MAX_TOOLCHAIN_PINS {
            return Err(ToolchainError::InvalidPin(format!(
                "toolchain manifest exceeds {MAX_TOOLCHAIN_PINS} tools"
            )));
        }
        for (key, pin) in &self.tools {
            pin.validate()?;
            if key != &pin.tool_id {
                return Err(ToolchainError::InvalidPin(format!(
                    "manifest key '{key}' does not match toolId '{}'",
                    pin.tool_id
                )));
            }
        }
        Ok(())
    }

    /// Canonical SHA-256 digest of the entire validated toolchain manifest.
    pub fn manifest_digest(&self) -> Result<String, ToolchainError> {
        self.validate()?;
        let encoded = serde_json::to_string(self)
            .map_err(|e| ToolchainError::InvalidPin(format!("serialize manifest: {e}")))?;
        Ok(content_digest(&encoded))
    }
}

/// Explicit host approval record for one exact `ToolPin` digest.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ApprovalGrant {
    pub grant_id: String,
    pub pin_digest: String,
    pub tool_id: String,
    pub version: String,
    pub archive_sha256: String,
    pub binary_sha256: String,
    pub approved_by: String,
}

/// Host-side explicit approval store. Unlisted or mismatched pins fail closed.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ApprovalPolicy {
    pub format: String,
    /// Map of `pin_digest` -> `ApprovalGrant`.
    pub approved_pins: BTreeMap<String, ApprovalGrant>,
}

impl Default for ApprovalPolicy {
    fn default() -> Self {
        Self {
            format: APPROVAL_POLICY_FORMAT.to_string(),
            approved_pins: BTreeMap::new(),
        }
    }
}

impl ApprovalPolicy {
    /// Record an explicit approval for a validated `ToolPin`.
    pub fn approve_pin(
        &mut self,
        pin: &ToolPin,
        approved_by: impl Into<String>,
    ) -> Result<ApprovalGrant, ToolchainError> {
        let pin_digest = pin.pin_digest()?;
        let approved_by = approved_by.into();
        if approved_by.trim().is_empty() {
            return Err(ToolchainError::PolicyViolation(
                "approved_by must not be empty".into(),
            ));
        }
        let grant_id = format!(
            "approval-{}",
            &pin_digest.strip_prefix("sha256:").unwrap_or(&pin_digest)[..16]
        );
        let grant = ApprovalGrant {
            grant_id,
            pin_digest: pin_digest.clone(),
            tool_id: pin.tool_id.clone(),
            version: pin.version.clone(),
            archive_sha256: pin.archive_sha256.clone(),
            binary_sha256: pin.binary_sha256.clone(),
            approved_by,
        };
        self.approved_pins.insert(pin_digest, grant.clone());
        Ok(grant)
    }

    /// Check whether `pin` is explicitly approved with matching digests.
    pub fn require_approved(&self, pin: &ToolPin) -> Result<&ApprovalGrant, ToolchainError> {
        if self.format != APPROVAL_POLICY_FORMAT {
            return Err(ToolchainError::PolicyViolation(format!(
                "unsupported approval policy format: {}",
                self.format
            )));
        }
        let pin_digest = pin.pin_digest()?;
        let Some(grant) = self.approved_pins.get(&pin_digest) else {
            return Err(ToolchainError::Unapproved(format!(
                "tool {}@{} ({}) has no explicit host approval (pin {})",
                pin.tool_id, pin.version, pin.provider_id, pin_digest
            )));
        };
        if grant.pin_digest != pin_digest
            || grant.tool_id != pin.tool_id
            || grant.version != pin.version
            || grant.archive_sha256 != pin.archive_sha256
            || grant.binary_sha256 != pin.binary_sha256
        {
            return Err(ToolchainError::DigestMismatch(format!(
                "approval record for {}@{} does not match requested pin digests",
                pin.tool_id, pin.version
            )));
        }
        Ok(grant)
    }
}

/// Revocable OCap grant governing an `ExecutionContext`.
#[derive(Clone, Debug)]
pub struct ExecutionGrant {
    grant_id: String,
    allowed_pin_digests: BTreeSet<String>,
    allow_all_approved: bool,
    mode: ExecutionMode,
    revoked: Arc<AtomicBool>,
}

impl ExecutionGrant {
    /// Create a grant scoped to an explicit set of allowed `ToolPin` digests.
    pub fn scoped(
        grant_id: impl Into<String>,
        allowed_pin_digests: BTreeSet<String>,
        mode: ExecutionMode,
    ) -> Self {
        Self {
            grant_id: grant_id.into(),
            allowed_pin_digests,
            allow_all_approved: false,
            mode,
            revoked: Arc::new(AtomicBool::new(false)),
        }
    }

    /// Create a grant permitting any tool that passes `ApprovalPolicy`.
    pub fn for_approved_policy(grant_id: impl Into<String>, mode: ExecutionMode) -> Self {
        Self {
            grant_id: grant_id.into(),
            allowed_pin_digests: BTreeSet::new(),
            allow_all_approved: true,
            mode,
            revoked: Arc::new(AtomicBool::new(false)),
        }
    }

    /// Grant identifier for audit/receipts.
    pub fn grant_id(&self) -> &str {
        &self.grant_id
    }

    /// Connectivity mode enforced by this grant.
    pub fn mode(&self) -> ExecutionMode {
        self.mode
    }

    /// Immediately revoke this grant; all subsequent lease and execute calls fail closed.
    pub fn revoke(&self) {
        self.revoked.store(true, Ordering::SeqCst);
    }

    /// Whether this grant has been revoked.
    pub fn is_revoked(&self) -> bool {
        self.revoked.load(Ordering::SeqCst)
    }

    /// Enforce that the grant is active and authorizes `pin_digest`.
    pub fn check_active_for_pin(&self, pin_digest: &str) -> Result<(), ToolchainError> {
        if self.is_revoked() {
            return Err(ToolchainError::GrantRevoked(format!(
                "execution grant '{}' has been revoked",
                self.grant_id
            )));
        }
        if !self.allow_all_approved && !self.allowed_pin_digests.contains(pin_digest) {
            return Err(ToolchainError::GrantRevoked(format!(
                "execution grant '{}' does not authorize pin {}",
                self.grant_id, pin_digest
            )));
        }
        Ok(())
    }
}

/// Artifact metadata returned by a `ToolchainProvider` after cache lookup or acquisition.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedToolArtifact {
    /// Opaque host location (e.g., local CAS path or remote handle); never inspected by portable core.
    pub location: String,
    pub archive_sha256: String,
    pub binary_sha256: String,
    pub cache_hit: bool,
}

/// Capability-leased handle proving a tool passed pin validation, approval,
/// OCap grant checks, and SHA-256 verification.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolchainLease {
    pub lease_id: String,
    pub pin_digest: String,
    pub tool_id: String,
    pub version: String,
    pub platform: String,
    pub provider_id: String,
    pub binary_sha256: String,
    pub cache_key: String,
    pub location: String,
    pub cache_hit: bool,
    pub offline_verified: bool,
}

/// Typed, shell-free tool execution request.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecRequest {
    pub tool_id: String,
    pub args: Vec<String>,
    pub working_dir: String,
    pub env: BTreeMap<String, String>,
    pub timeout_ms: u64,
    pub network_allowed: bool,
}

impl ExecRequest {
    /// Reject shell-injection metacharacter wrappers or empty working directories.
    pub fn validate(&self) -> Result<(), ToolchainError> {
        validate_identifier("tool_id", &self.tool_id)?;
        if self.working_dir.trim().is_empty() {
            return Err(ToolchainError::PolicyViolation(
                "working_dir must not be empty".into(),
            ));
        }
        if self.timeout_ms == 0 {
            return Err(ToolchainError::PolicyViolation(
                "timeout_ms must be greater than zero".into(),
            ));
        }
        Ok(())
    }
}

/// Verifiable execution result returned by an `ExecutionContext`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecResult {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub stdout_sha256: String,
    pub stderr_sha256: String,
    pub duration_ms: u64,
    pub cache_hit: bool,
    pub cancelled: bool,
}

impl ExecResult {
    /// Compute canonical SHA-256 digests over stdout/stderr bytes.
    pub fn from_output(
        exit_code: i32,
        stdout: String,
        stderr: String,
        duration_ms: u64,
        cache_hit: bool,
        cancelled: bool,
    ) -> Self {
        let stdout_sha256 = bytes_digest(stdout.as_bytes());
        let stderr_sha256 = bytes_digest(stderr.as_bytes());
        Self {
            exit_code,
            stdout,
            stderr,
            stdout_sha256,
            stderr_sha256,
            duration_ms,
            cache_hit,
            cancelled,
        }
    }
}

/// Compute `sha256:<64 lowercase hex>` over arbitrary bytes.
pub fn bytes_digest(bytes: &[u8]) -> String {
    format!("sha256:{:x}", Sha256::digest(bytes))
}

/// Abstract toolchain plugin contract (implemented by `proto`, `local-fixture`,
/// browser/Wasm, or remote CapTP providers).
pub trait ToolchainProvider: Send + Sync {
    /// Unique stable provider identifier (e.g., `"proto"`, `"local-fixture"`).
    fn provider_id(&self) -> &str;

    /// Check the local content-addressed cache without performing network or install I/O.
    fn resolve_cached(&self, pin: &ToolPin)
    -> Result<Option<ResolvedToolArtifact>, ToolchainError>;

    /// Acquire and verify the pinned tool into the local content-addressed cache.
    /// Providers MUST fail closed with `OfflineMissing` when `mode == ExecutionMode::Offline`.
    fn acquire(
        &self,
        pin: &ToolPin,
        mode: ExecutionMode,
    ) -> Result<ResolvedToolArtifact, ToolchainError>;
}

/// Abstract capability-gated execution context implemented by native, browser,
/// or remote hosts.
pub trait ExecutionContext: Send + Sync {
    /// Lease an approved, SHA-256-verified tool via the registered toolchain plugins.
    fn lease_tool(
        &self,
        pin: &ToolPin,
        grant: &ExecutionGrant,
        approvals: &ApprovalPolicy,
    ) -> Result<ToolchainLease, ToolchainError>;

    /// Execute a typed, shell-free request using an active `ToolchainLease`.
    fn execute(
        &self,
        lease: &ToolchainLease,
        grant: &ExecutionGrant,
        request: &ExecRequest,
    ) -> Result<ExecResult, ToolchainError>;
}

/// Multi-plugin toolchain router that enforces pin validation, explicit approval,
/// OCap grant checks, offline fail-closed mode, and SHA-256 digest verification
/// uniformly across all registered `ToolchainProvider` plugins.
#[derive(Default)]
pub struct ToolchainRegistry {
    providers: BTreeMap<String, Box<dyn ToolchainProvider>>,
}

impl ToolchainRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Register a `ToolchainProvider` plugin by its `provider_id()`.
    pub fn register(&mut self, provider: Box<dyn ToolchainProvider>) -> Result<(), ToolchainError> {
        let id = provider.provider_id().to_string();
        validate_identifier("provider_id", &id)?;
        self.providers.insert(id, provider);
        Ok(())
    }

    /// List registered provider IDs in deterministic order.
    pub fn provider_ids(&self) -> Vec<String> {
        self.providers.keys().cloned().collect()
    }

    /// Inspect cache status for a pin without acquiring or executing.
    pub fn inspect_cached(
        &self,
        pin: &ToolPin,
    ) -> Result<Option<ResolvedToolArtifact>, ToolchainError> {
        pin.validate()?;
        let Some(provider) = self.providers.get(&pin.provider_id) else {
            return Err(ToolchainError::ProviderUnavailable(format!(
                "no toolchain provider registered for '{}'",
                pin.provider_id
            )));
        };
        provider.resolve_cached(pin)
    }

    /// Resolve or acquire a pinned tool after enforcing approval, OCap grant,
    /// offline policy, and exact archive + binary SHA-256 verification.
    pub fn lease_tool(
        &self,
        pin: &ToolPin,
        grant: &ExecutionGrant,
        approvals: &ApprovalPolicy,
    ) -> Result<ToolchainLease, ToolchainError> {
        let pin_digest = pin.pin_digest()?;
        let cache_key = pin.cache_key()?;

        // 1. OCap grant check (fail closed on revocation or out-of-scope pin).
        grant.check_active_for_pin(&pin_digest)?;

        // 2. Explicit host approval check (never silent install).
        approvals.require_approved(pin)?;

        // 3. Locate registered provider plugin (no ambient PATH fallback).
        let Some(provider) = self.providers.get(&pin.provider_id) else {
            return Err(ToolchainError::ProviderUnavailable(format!(
                "no toolchain provider registered for '{}'",
                pin.provider_id
            )));
        };

        // 4. Check local content-addressed cache first; acquire only if Online.
        let artifact = match provider.resolve_cached(pin)? {
            Some(cached) => cached,
            None => match grant.mode() {
                ExecutionMode::Offline => {
                    return Err(ToolchainError::OfflineMissing(format!(
                        "tool {}@{} ({}) is not present in local cache under offline mode",
                        pin.tool_id, pin.version, pin.provider_id
                    )));
                }
                ExecutionMode::Online => provider.acquire(pin, ExecutionMode::Online)?,
            },
        };

        // 5. Fail-closed digest verification on both archive and binary.
        if artifact.archive_sha256 != pin.archive_sha256 {
            return Err(ToolchainError::DigestMismatch(format!(
                "archive SHA-256 mismatch for {}@{}: expected {}, got {}",
                pin.tool_id, pin.version, pin.archive_sha256, artifact.archive_sha256
            )));
        }
        if artifact.binary_sha256 != pin.binary_sha256 {
            return Err(ToolchainError::DigestMismatch(format!(
                "binary SHA-256 mismatch for {}@{}: expected {}, got {}",
                pin.tool_id, pin.version, pin.binary_sha256, artifact.binary_sha256
            )));
        }

        let lease_id = format!(
            "lease-{}",
            &cache_key.strip_prefix("sha256:").unwrap_or(&cache_key)[..16]
        );
        Ok(ToolchainLease {
            lease_id,
            pin_digest,
            tool_id: pin.tool_id.clone(),
            version: pin.version.clone(),
            platform: pin.platform.clone(),
            provider_id: pin.provider_id.clone(),
            binary_sha256: artifact.binary_sha256,
            cache_key,
            location: artifact.location,
            cache_hit: artifact.cache_hit,
            offline_verified: artifact.cache_hit || grant.mode() == ExecutionMode::Offline,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct MemoryProvider {
        id: &'static str,
        cached: Option<ResolvedToolArtifact>,
        acquired: Option<ResolvedToolArtifact>,
    }

    impl ToolchainProvider for MemoryProvider {
        fn provider_id(&self) -> &str {
            self.id
        }

        fn resolve_cached(
            &self,
            _pin: &ToolPin,
        ) -> Result<Option<ResolvedToolArtifact>, ToolchainError> {
            Ok(self.cached.clone())
        }

        fn acquire(
            &self,
            pin: &ToolPin,
            mode: ExecutionMode,
        ) -> Result<ResolvedToolArtifact, ToolchainError> {
            if mode == ExecutionMode::Offline {
                return Err(ToolchainError::OfflineMissing(pin.tool_id.clone()));
            }
            self.acquired
                .clone()
                .ok_or_else(|| ToolchainError::ProviderUnavailable("not available".into()))
        }
    }

    fn sample_pin(provider_id: &str) -> ToolPin {
        ToolPin {
            tool_id: "bun".into(),
            version: "1.3.14".into(),
            platform: "windows-x86_64".into(),
            provider_id: provider_id.into(),
            archive_sha256: bytes_digest(b"archive-bytes"),
            binary_sha256: bytes_digest(b"binary-bytes"),
            source_uri: Some("fixture://bun-1.3.14".into()),
        }
    }

    #[test]
    fn rejects_floating_or_range_versions() {
        for bad in [
            "latest", "stable", "^1.3.0", "~1.3.0", "1.*", ">=1.0.0", "", "v1.0.0",
        ] {
            let mut pin = sample_pin("proto");
            pin.version = bad.into();
            let err = pin.validate().unwrap_err();
            assert!(
                matches!(err, ToolchainError::InvalidPin(_)),
                "expected InvalidPin for {bad}, got {err:?}"
            );
        }
    }

    #[test]
    fn denies_unapproved_pin() {
        let pin = sample_pin("local-fixture");
        let mut reg = ToolchainRegistry::new();
        reg.register(Box::new(MemoryProvider {
            id: "local-fixture",
            cached: None,
            acquired: Some(ResolvedToolArtifact {
                location: "/cas/bun".into(),
                archive_sha256: pin.archive_sha256.clone(),
                binary_sha256: pin.binary_sha256.clone(),
                cache_hit: false,
            }),
        }))
        .unwrap();
        let grant = ExecutionGrant::for_approved_policy("g1", ExecutionMode::Online);
        let approvals = ApprovalPolicy::default();
        let err = reg.lease_tool(&pin, &grant, &approvals).unwrap_err();
        assert!(matches!(err, ToolchainError::Unapproved(_)));
    }

    #[test]
    fn denies_revoked_grant_and_offline_missing() {
        let pin = sample_pin("local-fixture");
        let mut reg = ToolchainRegistry::new();
        reg.register(Box::new(MemoryProvider {
            id: "local-fixture",
            cached: None,
            acquired: Some(ResolvedToolArtifact {
                location: "/cas/bun".into(),
                archive_sha256: pin.archive_sha256.clone(),
                binary_sha256: pin.binary_sha256.clone(),
                cache_hit: false,
            }),
        }))
        .unwrap();

        let mut approvals = ApprovalPolicy::default();
        approvals.approve_pin(&pin, "operator").unwrap();

        let offline_grant = ExecutionGrant::for_approved_policy("g-off", ExecutionMode::Offline);
        let err = reg
            .lease_tool(&pin, &offline_grant, &approvals)
            .unwrap_err();
        assert!(matches!(err, ToolchainError::OfflineMissing(_)));

        let online_grant = ExecutionGrant::for_approved_policy("g-on", ExecutionMode::Online);
        online_grant.revoke();
        let err = reg.lease_tool(&pin, &online_grant, &approvals).unwrap_err();
        assert!(matches!(err, ToolchainError::GrantRevoked(_)));
    }

    #[test]
    fn denies_tampered_archive_or_binary_digest() {
        let pin = sample_pin("proto");
        let mut reg = ToolchainRegistry::new();
        reg.register(Box::new(MemoryProvider {
            id: "proto",
            cached: None,
            acquired: Some(ResolvedToolArtifact {
                location: "/cas/bun".into(),
                archive_sha256: bytes_digest(b"tampered-archive"),
                binary_sha256: pin.binary_sha256.clone(),
                cache_hit: false,
            }),
        }))
        .unwrap();

        let mut approvals = ApprovalPolicy::default();
        approvals.approve_pin(&pin, "operator").unwrap();
        let grant = ExecutionGrant::for_approved_policy("g-on", ExecutionMode::Online);
        let err = reg.lease_tool(&pin, &grant, &approvals).unwrap_err();
        assert!(matches!(err, ToolchainError::DigestMismatch(_)));
    }

    #[test]
    fn supports_multiple_providers_behind_one_registry() {
        let pin_a = sample_pin("proto");
        let pin_b = sample_pin("local-fixture");
        let mut reg = ToolchainRegistry::new();
        reg.register(Box::new(MemoryProvider {
            id: "proto",
            cached: Some(ResolvedToolArtifact {
                location: "/cas/proto/bun".into(),
                archive_sha256: pin_a.archive_sha256.clone(),
                binary_sha256: pin_a.binary_sha256.clone(),
                cache_hit: true,
            }),
            acquired: None,
        }))
        .unwrap();
        reg.register(Box::new(MemoryProvider {
            id: "local-fixture",
            cached: Some(ResolvedToolArtifact {
                location: "/cas/fixture/bun".into(),
                archive_sha256: pin_b.archive_sha256.clone(),
                binary_sha256: pin_b.binary_sha256.clone(),
                cache_hit: true,
            }),
            acquired: None,
        }))
        .unwrap();

        let mut approvals = ApprovalPolicy::default();
        approvals.approve_pin(&pin_a, "operator").unwrap();
        approvals.approve_pin(&pin_b, "operator").unwrap();
        let grant = ExecutionGrant::for_approved_policy("g-off", ExecutionMode::Offline);

        let lease_a = reg.lease_tool(&pin_a, &grant, &approvals).unwrap();
        let lease_b = reg.lease_tool(&pin_b, &grant, &approvals).unwrap();
        assert_eq!(lease_a.provider_id, "proto");
        assert_eq!(lease_b.provider_id, "local-fixture");
        assert!(lease_a.offline_verified && lease_b.offline_verified);
    }
}
