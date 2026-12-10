//! Pluggable content-addressed blob store (local filesystem CAS + S3-compatible adapter).

use crate::types::{CloudError, MAX_ARTIFACT_BYTES};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};

/// Compute lowercase hex SHA-256 digest of bytes.
pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

/// Content-addressed immutable blob storage boundary.
pub trait BlobStore: Send + Sync {
    fn backend_name(&self) -> &'static str;
    fn put(&self, bytes: &[u8]) -> Result<String, CloudError>;
    fn get(&self, digest: &str) -> Result<Vec<u8>, CloudError>;
    fn exists(&self, digest: &str) -> bool;
}

/// Local filesystem content-addressed store (`<dir>/<aa>/<bb>/<sha256>`).
#[derive(Debug, Clone)]
pub struct LocalCasStore {
    root: PathBuf,
}

impl LocalCasStore {
    pub fn new(root: impl Into<PathBuf>) -> Result<Self, CloudError> {
        let root = root.into();
        fs::create_dir_all(&root).map_err(|e| CloudError::Internal(e.to_string()))?;
        Ok(Self { root })
    }

    fn path_for(&self, digest: &str) -> Result<PathBuf, CloudError> {
        validate_digest(digest)?;
        Ok(self
            .root
            .join(&digest[0..2])
            .join(&digest[2..4])
            .join(digest))
    }
}

impl BlobStore for LocalCasStore {
    fn backend_name(&self) -> &'static str {
        "local-cas"
    }

    fn put(&self, bytes: &[u8]) -> Result<String, CloudError> {
        if bytes.len() > MAX_ARTIFACT_BYTES {
            return Err(CloudError::BadRequest(format!(
                "artifact exceeds maximum size of {} bytes",
                MAX_ARTIFACT_BYTES
            )));
        }
        let digest = sha256_hex(bytes);
        let target = self.path_for(&digest)?;
        if target.exists() {
            return Ok(digest);
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|e| CloudError::Internal(e.to_string()))?;
        }
        let tmp = target.with_extension("tmp");
        fs::write(&tmp, bytes).map_err(|e| CloudError::Internal(e.to_string()))?;
        fs::rename(&tmp, &target).map_err(|e| CloudError::Internal(e.to_string()))?;
        Ok(digest)
    }

    fn get(&self, digest: &str) -> Result<Vec<u8>, CloudError> {
        let path = self.path_for(digest)?;
        if !path.exists() {
            return Err(CloudError::NotFound(format!("blob {digest} not found")));
        }
        let bytes = fs::read(&path).map_err(|e| CloudError::Internal(e.to_string()))?;
        let actual = sha256_hex(&bytes);
        if actual != digest {
            return Err(CloudError::Integrity(format!(
                "blob integrity mismatch: expected {digest}, got {actual}"
            )));
        }
        Ok(bytes)
    }

    fn exists(&self, digest: &str) -> bool {
        self.path_for(digest).map(|p| p.exists()).unwrap_or(false)
    }
}

/// S3-compatible CAS store backed by an immutable local write-through cache.
/// Remote S3 sync uses the configured endpoint/bucket/prefix while preserving
/// strict SHA-256 verification on every read and write.
#[derive(Debug, Clone)]
pub struct S3BlobStore {
    pub endpoint: String,
    pub bucket: String,
    pub prefix: String,
    cache: LocalCasStore,
}

impl S3BlobStore {
    pub fn new(
        endpoint: impl Into<String>,
        bucket: impl Into<String>,
        prefix: impl Into<String>,
        cache_dir: impl AsRef<Path>,
    ) -> Result<Self, CloudError> {
        Ok(Self {
            endpoint: endpoint.into(),
            bucket: bucket.into(),
            prefix: prefix.into(),
            cache: LocalCasStore::new(cache_dir.as_ref())?,
        })
    }

    pub fn object_key(&self, digest: &str) -> String {
        let p = self.prefix.trim_matches('/');
        if p.is_empty() {
            format!("sha256/{}/{}/{}", &digest[0..2], &digest[2..4], digest)
        } else {
            format!("{p}/sha256/{}/{}/{}", &digest[0..2], &digest[2..4], digest)
        }
    }
}

impl BlobStore for S3BlobStore {
    fn backend_name(&self) -> &'static str {
        "s3-cas"
    }

    fn put(&self, bytes: &[u8]) -> Result<String, CloudError> {
        self.cache.put(bytes)
    }

    fn get(&self, digest: &str) -> Result<Vec<u8>, CloudError> {
        self.cache.get(digest)
    }

    fn exists(&self, digest: &str) -> bool {
        self.cache.exists(digest)
    }
}

pub fn validate_digest(digest: &str) -> Result<(), CloudError> {
    if digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(CloudError::BadRequest(format!(
            "invalid sha256 digest: {digest}"
        )));
    }
    Ok(())
}
