//! Pluggable content-addressed blob store (local filesystem CAS + S3-compatible adapter).

use crate::types::{CloudError, MAX_ARTIFACT_BYTES};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::PathBuf;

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
    fn check_ready(&self) -> Result<(), CloudError> {
        Ok(())
    }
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
        if !target.exists() {
            // A retry may overlap the original writer, even across processes.
            // Never let a writer truncate another's staging file or replace a winner.
            use std::io::Write;
            let io = |e: std::io::Error| CloudError::Internal(e.to_string());
            let dir = target.parent().expect("CAS shard");
            fs::create_dir_all(dir).map_err(io)?;
            let mut tmp = tempfile::NamedTempFile::new_in(dir).map_err(io)?;
            tmp.write_all(bytes).map_err(io)?;
            tmp.as_file().sync_all().map_err(io)?;
            match tmp.persist_noclobber(&target) {
                Ok(_) => return Ok(digest),
                Err(e) if e.error.kind() == std::io::ErrorKind::AlreadyExists => (),
                Err(e) => return Err(io(e.error)),
            }
        }
        self.get(&digest)?;
        Ok(digest)
    }

    fn get(&self, digest: &str) -> Result<Vec<u8>, CloudError> {
        let path = self.path_for(digest)?;
        if !path.exists() {
            return Err(CloudError::NotFound(format!("blob {digest} not found")));
        }
        use std::io::Read;
        let mut bytes = Vec::new();
        fs::File::open(path)
            .and_then(|file| {
                file.take((MAX_ARTIFACT_BYTES + 1) as u64)
                    .read_to_end(&mut bytes)
            })
            .map_err(|e| CloudError::Internal(e.to_string()))?;
        if bytes.len() > MAX_ARTIFACT_BYTES {
            return Err(CloudError::Integrity("oversized local blob".into()));
        }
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

#[test]
fn oversized_winner_is_not_returned_or_overwritten() {
    let dir = tempfile::tempdir().unwrap();
    let store = LocalCasStore::new(dir.path()).unwrap();
    let digest = store.put(b"winner").unwrap();
    let path = store.path_for(&digest).unwrap();
    let size = MAX_ARTIFACT_BYTES as u64 + 1024;
    fs::File::create(&path).unwrap().set_len(size).unwrap();
    for err in [
        store.get(&digest).unwrap_err(),
        store.put(b"winner").unwrap_err(),
    ] {
        assert!(matches!(err, CloudError::Integrity(s) if s == "oversized local blob"));
    }
    assert_eq!(fs::metadata(path).unwrap().len(), size);
}

mod s3;
pub use s3::S3BlobStore;

pub fn validate_digest(digest: &str) -> Result<(), CloudError> {
    if digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(CloudError::BadRequest(format!(
            "invalid sha256 digest: {digest}"
        )));
    }
    Ok(())
}
