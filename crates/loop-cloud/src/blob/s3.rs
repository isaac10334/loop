//! Signed, path-style S3. The bucket must exist; local storage is never consulted.
use super::{BlobStore, sha256_hex, validate_digest};
use crate::{
    remote::RemoteIo,
    types::{CloudError, MAX_ARTIFACT_BYTES},
};
use futures::TryStreamExt;
use object_store::{
    ClientOptions, ObjectStore, ObjectStoreExt, RetryConfig,
    aws::{AmazonS3, AmazonS3Builder},
    path::Path,
};
use std::{sync::Arc, time::Duration};

#[derive(Clone)]
pub struct S3BlobStore {
    pub endpoint: String,
    pub bucket: String,
    pub prefix: String,
    client: Arc<AmazonS3>,
    io: Arc<RemoteIo>,
}

fn unavailable(_: object_store::Error) -> CloudError {
    CloudError::Internal("S3 operation failed; verify bucket and credentials".into())
}

fn setting(key: &str) -> Result<String, CloudError> {
    std::env::var(key)
        .ok()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| CloudError::BadRequest(format!("managed registry requires {key}")))
}

impl S3BlobStore {
    /// The legacy cache argument remains for source compatibility. No cache is opened.
    pub fn new(
        endpoint: impl Into<String>,
        bucket: impl Into<String>,
        prefix: impl Into<String>,
        _cache_dir: impl AsRef<std::path::Path>,
    ) -> Result<Self, CloudError> {
        let invalid = || CloudError::BadRequest("invalid S3 endpoint, bucket or prefix".into());
        let url = url::Url::parse(&endpoint.into()).map_err(|_| invalid())?;
        let local = matches!(url.host(), Some(url::Host::Ipv4(ip)) if ip.is_loopback())
            || matches!(url.host(), Some(url::Host::Ipv6(ip)) if ip.is_loopback());
        let http = url.scheme() == "http";
        let bucket = bucket.into();
        let prefix = prefix.into().trim_matches('/').to_owned();
        if !(url.scheme() == "https" || http && local)
            || url.host().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
            || url.path() != "/"
            || !(3..=63).contains(&bucket.len())
            || !bucket
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b".-".contains(&b))
            || bucket.contains("..")
            || bucket.starts_with('.')
            || bucket.ends_with('.')
            || (!prefix.is_empty()
                && prefix.split('/').any(|part| {
                    part.is_empty()
                        || part == "."
                        || part == ".."
                        || !part
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
                }))
        {
            return Err(invalid());
        }
        let endpoint = url.origin().ascii_serialization();
        let options = ClientOptions::new()
            .with_connect_timeout(Duration::from_secs(3))
            .with_timeout(Duration::from_secs(8))
            .with_allow_http(http);
        let client = AmazonS3Builder::new()
            .with_client_options(options)
            .with_retry(RetryConfig {
                max_retries: 0,
                ..Default::default()
            })
            .with_region(setting("LOOP_CLOUD_S3_REGION")?)
            .with_access_key_id(setting("LOOP_CLOUD_S3_ACCESS_KEY_ID")?)
            .with_secret_access_key(setting("LOOP_CLOUD_S3_SECRET_ACCESS_KEY")?)
            .with_endpoint(&endpoint)
            .with_bucket_name(&bucket)
            .build()
            .map_err(unavailable)?;
        let store = Self {
            endpoint,
            bucket,
            prefix,
            client: Arc::new(client),
            io: Arc::new(RemoteIo::new()?),
        };
        store.check_ready()?;
        Ok(store)
    }

    pub(crate) fn namespace(&self) -> String {
        format!("{}/{}/{}", self.endpoint, self.bucket, self.prefix)
    }

    /// Each attempt has a fresh database-generated slot. Never give the collector
    /// an object path, or let it target the release namespace or a different attempt.
    pub(crate) fn attempt(&self, slot: &str) -> Result<Self, CloudError> {
        validate_digest(slot)?;
        let mut store = self.clone();
        store.prefix = format!("{}/compiler-v1/{slot}", self.prefix)
            .trim_start_matches('/')
            .to_owned();
        Ok(store)
    }

    pub(crate) fn collect_attempt(&self, slot: &str, digest: &str) -> Result<(), CloudError> {
        validate_digest(digest)?;
        let key = self.attempt(slot)?.object_key(digest);
        self.io.wait(async {
            match self.client.delete(&Path::from(key)).await {
                Ok(()) | Err(object_store::Error::NotFound { .. }) => Ok(()),
                Err(error) => Err(unavailable(error)),
            }
        })
    }

    pub fn object_key(&self, digest: &str) -> String {
        if validate_digest(digest).is_err() {
            return String::new();
        }
        let key = format!("sha256/{}/{}/{}", &digest[..2], &digest[2..4], digest);
        if self.prefix.is_empty() {
            key
        } else {
            format!("{}/{key}", self.prefix)
        }
    }
}

impl BlobStore for S3BlobStore {
    fn backend_name(&self) -> &'static str {
        "s3-cas"
    }

    fn check_ready(&self) -> Result<(), CloudError> {
        self.io.wait(async {
            let prefix = Path::from(self.prefix.as_str());
            self.client
                .list(Some(&prefix))
                .try_next()
                .await
                .map_err(unavailable)?;
            Ok(())
        })
    }

    fn put(&self, bytes: &[u8]) -> Result<String, CloudError> {
        if bytes.len() > MAX_ARTIFACT_BYTES {
            return Err(CloudError::BadRequest("artifact too large".into()));
        }
        let digest = sha256_hex(bytes);
        let path = Path::from(self.object_key(&digest));
        self.io.wait(async {
            let options = object_store::PutOptions {
                mode: object_store::PutMode::Create,
                ..Default::default()
            };
            // Never rewrite an existing object, even on retry or restore. A
            // conflict is success only if the subsequent GET matches our key.
            match self
                .client
                .put_opts(&path, bytes.to_vec().into(), options)
                .await
            {
                Ok(_) | Err(object_store::Error::AlreadyExists { .. }) => Ok(()),
                Err(e) => Err(unavailable(e)),
            }
        })?;
        // Do not commit a release until a separate GET verifies its bytes.
        self.get(&digest)?;
        Ok(digest)
    }

    fn get(&self, digest: &str) -> Result<Vec<u8>, CloudError> {
        validate_digest(digest)?;
        let path = Path::from(self.object_key(digest));
        self.io.wait(async {
            let reply = self.client.get(&path).await.map_err(unavailable)?;
            let mut body = reply.into_stream();
            let mut bytes = Vec::new();
            while let Some(chunk) = body.try_next().await.map_err(unavailable)? {
                if bytes.len() + chunk.len() > MAX_ARTIFACT_BYTES {
                    return Err(CloudError::Integrity("oversized S3 object".into()));
                }
                bytes.extend_from_slice(&chunk);
            }
            if sha256_hex(&bytes) != digest {
                return Err(CloudError::Integrity("S3 content digest mismatch".into()));
            }
            Ok(bytes)
        })
    }

    fn exists(&self, digest: &str) -> bool {
        self.get(digest).is_ok()
    }
}
