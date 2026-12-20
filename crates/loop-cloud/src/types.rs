//! Domain types, configuration, and errors for Loop Cloud v1.

use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use thiserror::Error;

/// Maximum Wasm artifact size accepted by Loop Cloud (16 MiB).
pub const MAX_ARTIFACT_BYTES: usize = 16 * 1024 * 1024;
/// Default fuel budget for sandboxed preview execution.
pub const DEFAULT_FUEL_LIMIT: u64 = 1_000_000;
/// Default memory budget for sandboxed preview execution (16 MiB).
pub const DEFAULT_MEMORY_LIMIT_BYTES: u64 = 16 * 1024 * 1024;

/// Configuration for running a Loop Cloud instance (single-binary self-host or managed).
#[derive(Clone)]
pub struct CloudConfig {
    pub bind_addr: String,
    pub data_dir: PathBuf,
    pub db_backend: DbBackendConfig,
    pub blob_backend: BlobBackendConfig,
    pub admin_token: Option<String>,
    pub github_webhook_secret: Option<String>,
    pub allow_open_signup: bool,
}

impl CloudConfig {
    /// Resolve the same explicit storage selectors for the CLI and standalone services.
    /// Does not open storage. Never silently replace a remote backend with a local one.
    pub fn with_storage(
        mut self,
        database: Option<String>,
        store: Option<String>,
    ) -> Result<Self, CloudError> {
        if let Some(url) = database {
            self.db_backend = if url.starts_with("postgres://") || url.starts_with("postgresql://")
            {
                DbBackendConfig::Postgres { url }
            } else if let Some(path) = url
                .strip_prefix("sqlite://")
                .filter(|v| !v.trim().is_empty())
            {
                DbBackendConfig::Sqlite { path: path.into() }
            } else {
                return Err(CloudError::BadRequest(
                    "invalid database URL: use sqlite:// with a path or postgres://".into(),
                ));
            };
        }
        if let Some(store) = store {
            self.blob_backend = if let Some(rest) = store.strip_prefix("s3://") {
                let (bucket, prefix) = rest.split_once('/').unwrap_or((rest, ""));
                BlobBackendConfig::S3Compatible {
                    endpoint: std::env::var("LOOP_CLOUD_S3_ENDPOINT").map_err(|_| {
                        CloudError::BadRequest("set LOOP_CLOUD_S3_ENDPOINT for S3 storage".into())
                    })?,
                    bucket: bucket.into(),
                    prefix: prefix.into(),
                    local_cache_dir: self.data_dir.join("s3-cache"),
                }
            } else if let Some(path) = store
                .strip_prefix("local://")
                .filter(|v| !v.trim().is_empty())
            {
                BlobBackendConfig::LocalCas { dir: path.into() }
            } else {
                return Err(CloudError::BadRequest(
                    "invalid blob store: use local:// with a path or s3://bucket/prefix".into(),
                ));
            };
        }
        if matches!(&self.blob_backend, BlobBackendConfig::LocalCas { .. })
            && [
                "LOOP_CLOUD_S3_ENDPOINT",
                "LOOP_CLOUD_S3_REGION",
                "LOOP_CLOUD_S3_ACCESS_KEY_ID",
                "LOOP_CLOUD_S3_SECRET_ACCESS_KEY",
            ]
            .iter()
            .any(|key| std::env::var_os(key).is_some_and(|v| !v.is_empty()))
        {
            return Err(CloudError::BadRequest(
                "S3 settings require PostgreSQL and S3 storage URLs; refusing local fallback"
                    .into(),
            ));
        }
        Ok(self)
    }

    pub fn local_default(data_dir: impl Into<PathBuf>) -> Self {
        let dir = data_dir.into();
        let db_path = dir.join("cloud.sqlite");
        let blobs_dir = dir.join("blobs");
        Self {
            bind_addr: "127.0.0.1:8787".to_string(),
            data_dir: dir,
            db_backend: DbBackendConfig::Sqlite { path: db_path },
            blob_backend: BlobBackendConfig::LocalCas { dir: blobs_dir },
            admin_token: None,
            github_webhook_secret: None,
            allow_open_signup: true,
        }
    }
}

#[derive(Clone)]
pub enum DbBackendConfig {
    Sqlite { path: PathBuf },
    Postgres { url: String },
}

#[derive(Clone)]
pub enum BlobBackendConfig {
    LocalCas {
        dir: PathBuf,
    },
    S3Compatible {
        endpoint: String,
        bucket: String,
        prefix: String,
        local_cache_dir: PathBuf,
    },
}

impl std::fmt::Debug for CloudConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CloudConfig")
            .field("db_backend", &self.db_backend)
            .field("blob_backend", &self.blob_backend)
            .finish_non_exhaustive()
    }
}
impl std::fmt::Debug for DbBackendConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Sqlite { .. } => "Sqlite",
            Self::Postgres { .. } => "Postgres",
        })
    }
}
impl std::fmt::Debug for BlobBackendConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::LocalCas { .. } => "LocalCas",
            Self::S3Compatible { .. } => "S3Compatible",
        })
    }
}

#[derive(Debug, Error)]
pub enum CloudError {
    #[error("unauthorized: {0}")]
    Unauthorized(String),
    #[error("forbidden: {0}")]
    Forbidden(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("bad request: {0}")]
    BadRequest(String),
    #[error("conflict: {0}")]
    Conflict(String),
    #[error("integrity failure: {0}")]
    Integrity(String),
    #[error("internal error: {0}")]
    Internal(String),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct OrgRecord {
    pub id: String,
    pub slug: String,
    pub display_name: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProjectRecord {
    pub id: String,
    pub org_id: String,
    pub org_slug: String,
    pub slug: String,
    pub visibility: String,
    pub description: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AuthPrincipal {
    pub org_id: String,
    pub org_slug: String,
    pub token_id: String,
    pub scopes: Vec<String>,
}

impl AuthPrincipal {
    pub fn has_scope(&self, scope: &str) -> bool {
        self.scopes.iter().any(|s| s == scope || s == "admin")
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ComponentRecord {
    // Omit absent fields when verifying legacy v1 bundle checksums.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub release_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forked_from_release_id: Option<String>,
    pub digest: String,
    pub org_id: String,
    pub org_slug: String,
    pub project_id: String,
    pub project_slug: String,
    pub name: String,
    pub version: String,
    pub wit_world: String,
    pub wit_source: String,
    pub requested_capabilities: Vec<String>,
    pub visibility: String,
    pub size_bytes: u64,
    pub forked_from_digest: Option<String>,
    pub provenance: serde_json::Value,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ForkEdge {
    pub release_id: String,
    pub project_slug: String,
    pub digest: String,
    pub name: String,
    pub version: String,
    pub org_slug: String,
    pub forked_from_digest: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TruthEventRecord {
    pub seq: i64,
    pub org_id: String,
    pub kind: String,
    pub payload: serde_json::Value,
    pub event_hash: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BuildJobRecord {
    pub id: String,
    pub org_id: String,
    pub project_id: String,
    pub idempotency_key: String,
    pub source_name: String,
    pub wit_world: String,
    pub status: String,
    pub lease_generation: i64,
    pub artifact_digest: Option<String>,
    pub fuel_limit: u64,
    pub memory_limit_bytes: u64,
    pub logs: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PreviewRequest {
    pub digest: String,
    #[serde(default)]
    pub granted_capabilities: Vec<String>,
    #[serde(default)]
    pub input_json: serde_json::Value,
    pub fuel_limit: Option<u64>,
}

/// Host-owned disposition. Never infer execution from guest output or HTTP status.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PreviewOutcome {
    Denied,
    Executed,
    InspectionOnly,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PreviewResult {
    pub outcome: PreviewOutcome,
    pub ok: bool,
    pub digest: String,
    pub fuel_used: u64,
    pub output: serde_json::Value,
    pub denied_capabilities: Vec<String>,
    pub receipt_sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExportedBlob {
    pub digest: String,
    pub bytes_base64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudExportBundle {
    pub schema_version: u32,
    pub exported_at: i64,
    pub org: OrgRecord,
    pub projects: Vec<ProjectRecord>,
    pub components: Vec<ComponentRecord>,
    pub truth_events: Vec<TruthEventRecord>,
    pub blobs: Vec<ExportedBlob>,
    pub bundle_sha256: String,
}
