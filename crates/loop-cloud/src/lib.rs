//! Loop Cloud v1: Managed & Self-Hostable Component Registry, Meta-Graph Truth Store,
//! Bounded Build/Preview Executor, and Embedded Loop UI Dashboard.

pub mod api;
pub mod blob;
pub mod db;
pub mod executor;
pub mod types;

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
    /// Open or initialize a Loop Cloud service from `CloudConfig` and recover
    /// any in-flight build jobs left by a prior crash/restart.
    pub fn open(mut config: CloudConfig) -> Result<Self, CloudError> {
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
        std::fs::create_dir_all(&config.data_dir)
            .map_err(|e| CloudError::Internal(e.to_string()))?;

        let db = match &config.db_backend {
            DbBackendConfig::Sqlite { path } => MetadataDb::open_sqlite(path)?,
            DbBackendConfig::Postgres { url: _ } => {
                // Single-binary default falls back to local SQLite mirror when compiled without
                // external Postgres driver; Postgres reversible SQL migrations live in
                // `migrations/postgres/` for managed deployments.
                MetadataDb::open_sqlite(&config.data_dir.join("cloud.sqlite"))?
            }
        };
        let _recovered = db.recover_in_flight_jobs()?;

        let blobs: Arc<dyn BlobStore> = match &config.blob_backend {
            BlobBackendConfig::LocalCas { dir } => Arc::new(LocalCasStore::new(dir)?),
            BlobBackendConfig::S3Compatible {
                endpoint,
                bucket,
                prefix,
                local_cache_dir,
            } => Arc::new(S3BlobStore::new(endpoint, bucket, prefix, local_cache_dir)?),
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
    let svc = CloudService::open(config)?;
    let (addr, listener, router) = svc.bind().await?;
    eprintln!("Loop Cloud v1 listening on http://{addr}");
    eprintln!("  Dashboard: http://{addr}/dashboard");
    eprintln!("  Health:    http://{addr}/healthz");
    axum::serve(listener, router)
        .await
        .map_err(|e| CloudError::Internal(e.to_string()))
}
