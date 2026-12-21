//! Loop Cloud v1: Managed & Self-Hostable Component Registry, Meta-Graph Truth Store,
//! Bounded Build/Preview Executor, and Embedded Loop UI Dashboard.

pub mod api;
pub mod blob;
pub mod db;
pub mod executor;
mod registry;
mod remote;
pub use api::featured::{RegistryPin, registry_pins};
pub use registry::serve_registry;
pub mod types;

/// Shared wire contract for operator-curated package reads.
pub mod kits;

use crate::api::{CloudState, build_router};
use crate::blob::{BlobStore, LocalCasStore, S3BlobStore};
use crate::db::MetadataDb;
use crate::types::{BlobBackendConfig, CloudConfig, CloudError, DbBackendConfig};
use axum::Router;
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::net::TcpListener;

/// Running or testable Loop Cloud service handle.
pub struct CloudService {
    pub state: Arc<CloudState>,
}

impl CloudService {
    /// Open or initialize storage without claiming work. Only an authorized
    /// resubmission can recover an expired local artifact job.
    pub fn open(config: CloudConfig) -> Result<Self, CloudError> {
        Self::open_for(config, db::RegistryAccess::Initialize)
    }

    fn open_for(mut config: CloudConfig, access: db::RegistryAccess) -> Result<Self, CloudError> {
        // Anonymous bootstrap is a loopback-only convenience, never a pilot default.
        let loopback = config
            .bind_addr
            .parse::<SocketAddr>()
            .is_ok_and(|addr| addr.ip().is_loopback());
        if config
            .admin_token
            .as_deref()
            .is_some_and(|key| key.trim().is_empty())
        {
            return Err(CloudError::BadRequest("empty admin token".into()));
        }
        config.allow_open_signup &= loopback && config.admin_token.is_none();
        let (db, blobs): (MetadataDb, Arc<dyn BlobStore>) =
            match (&config.db_backend, &config.blob_backend) {
                (DbBackendConfig::Sqlite { path }, BlobBackendConfig::LocalCas { dir })
                    if access == db::RegistryAccess::Initialize =>
                {
                    if path.as_os_str().is_empty() || dir.as_os_str().is_empty() {
                        return Err(CloudError::BadRequest(
                            "local paths must not be empty".into(),
                        ));
                    }
                    std::fs::create_dir_all(&config.data_dir)
                        .map_err(|e| CloudError::Internal(e.to_string()))?;
                    let db = MetadataDb::open_sqlite(path)?;
                    let blobs = LocalCasStore::new(dir)?;
                    (db, Arc::new(blobs))
                }
                (
                    DbBackendConfig::Postgres { url },
                    BlobBackendConfig::S3Compatible {
                        endpoint,
                        bucket,
                        prefix,
                        local_cache_dir,
                    },
                ) => {
                    config.allow_open_signup = false;
                    if access == db::RegistryAccess::Initialize && config.admin_token.is_none() {
                        return Err(CloudError::BadRequest(
                            "managed registry requires an operator token".into(),
                        ));
                    }
                    let blobs = S3BlobStore::new(endpoint, bucket, prefix, local_cache_dir)?;
                    let db = MetadataDb::open_postgres(url, &blobs.namespace(), access)?;
                    (db, Arc::new(blobs))
                }
                _ => {
                    return Err(CloudError::BadRequest(
                        "pair SQLite with local CAS or PostgreSQL with S3".into(),
                    ));
                }
            };

        Ok(Self {
            state: Arc::new(CloudState { config, db, blobs }),
        })
    }

    pub fn router(&self) -> Router {
        build_router(Arc::clone(&self.state))
    }

    /// Bind and serve HTTP until cancelled. Returns the bound `SocketAddr` and server future.
    pub async fn bind(&self) -> Result<(SocketAddr, TcpListener, Router), CloudError> {
        let listener = TcpListener::bind(&self.state.config.bind_addr)
            .await
            .map_err(|e| CloudError::Internal(format!("bind failed: {e}")))?;
        let addr = listener
            .local_addr()
            .map_err(|e| CloudError::Internal(e.to_string()))?;
        Ok((addr, listener, self.router()))
    }
}

/// Serve Loop Cloud on the configured bind address.
pub async fn serve(config: CloudConfig) -> Result<(), CloudError> {
    let compiler = std::env::var_os("LOOP_CLOUD_REHEARSAL_WORKERS");
    let featured = std::env::var_os("LOOP_CLOUD_FEATURED_FILE");
    // A local-only catalog rehearsal needs no compiler or external storage.
    // Keep the stricter storage check for workers and managed rehearsals.
    let local_catalog = matches!(config.db_backend, DbBackendConfig::Sqlite { .. })
        && matches!(config.blob_backend, BlobBackendConfig::LocalCas { .. })
        && config
            .bind_addr
            .parse::<SocketAddr>()
            .is_ok_and(|a| a.ip().is_loopback());
    if compiler.is_some() || (featured.is_some() && !local_catalog) {
        api::compiler::local_storage(&config)?;
    }
    let svc = CloudService::open(config)?;
    let (addr, listener, router) = svc.bind().await?;
    // Opt in only on the actual CLI-bound listener, never on a reusable router
    // which another host might subsequently mount on a public interface.
    let router = if compiler.is_some() || featured.is_some() {
        if !addr.ip().is_loopback() {
            return Err(CloudError::BadRequest(
                "local rehearsals require loopback".into(),
            ));
        }
        let extra = compiler
            .map(|settings| api::compiler::routes(&svc.state, addr, settings))
            .transpose()?
            .unwrap_or_default();
        let menu = featured
            .map(|path| api::featured::routes(path.into()))
            .transpose()?
            .unwrap_or_default();
        api::with_extra(Arc::clone(&svc.state), extra, menu)
    } else {
        router
    };
    eprintln!("Loop Cloud v1 listening on http://{addr}");
    eprintln!("  Dashboard: http://{addr}/dashboard");
    eprintln!("  Health:    http://{addr}/healthz");
    axum::serve(listener, router)
        .await
        .map_err(|e| CloudError::Internal(e.to_string()))
}
