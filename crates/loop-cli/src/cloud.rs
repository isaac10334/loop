//! CLI commands for Loop Cloud v1 (`loop cloud {featured, serve, login, publish, fetch, search, fork, export, import}`).

use anyhow::{Context, Result, bail};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use clap::Subcommand;
use loop_cloud::blob::sha256_hex;
use loop_cloud::types::{BlobBackendConfig, CloudConfig, DbBackendConfig};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

mod featured;

#[derive(Subcommand)]
pub enum CloudCommand {
    /// List curated kits or verify a pinned package into a new file. Never installs.
    Kits {
        #[arg(long)]
        url: String,
        #[arg(long, requires = "out")]
        package_sha256: Option<String>,
        #[arg(long, requires = "package_sha256")]
        out: Option<PathBuf>,
    },
    /// List public featured releases, or download a verified release to a new directory.
    Featured {
        /// Explicit registry origin; no stored credentials are consulted.
        #[arg(long)]
        url: String,
        #[arg(long, requires = "out")]
        release_id: Option<String>,
        #[arg(long, requires = "release_id")]
        out: Option<PathBuf>,
    },
    /// Start a self-hosted or managed Loop Cloud server (SQLite + local CAS by default).
    Serve {
        #[arg(long, env = "LOOP_CLOUD_BIND", default_value = "127.0.0.1:8787")]
        bind: String,
        #[arg(long, env = "LOOP_CLOUD_DATA_DIR", default_value = "./loop-cloud-data")]
        data_dir: PathBuf,
        #[arg(long, env = "LOOP_CLOUD_DB_URL", hide_env_values = true)]
        db_url: Option<String>,
        #[arg(long, env = "LOOP_CLOUD_BLOB_STORE", hide_env_values = true)]
        blob_store: Option<String>,
        #[arg(long, env = "LOOP_CLOUD_ADMIN_TOKEN", hide_env_values = true)]
        admin_token: Option<String>,
        #[arg(long, env = "LOOP_CLOUD_GITHUB_WEBHOOK_SECRET", hide_env_values = true)]
        github_webhook_secret: Option<String>,
    },
    /// Save Loop Cloud endpoint and Bearer token (or bootstrap a new org on a local server).
    Login {
        #[arg(long, default_value = "http://127.0.0.1:8787")]
        url: String,
        #[arg(long)]
        token: Option<String>,
        #[arg(long)]
        bootstrap_org: Option<String>,
        #[arg(long)]
        display_name: Option<String>,
    },
    /// Publish a Wasm Component to Loop Cloud with server-side SHA-256 verification.
    Publish {
        #[arg(long)]
        org: String,
        #[arg(long, default_value = "default")]
        project: String,
        #[arg(long)]
        name: String,
        #[arg(long, default_value = "0.1.0")]
        version: String,
        #[arg(long)]
        wit_world: String,
        #[arg(long)]
        wasm: PathBuf,
        #[arg(long = "cap")]
        capabilities: Vec<String>,
        #[arg(long)]
        url: Option<String>,
        #[arg(long)]
        token: Option<String>,
    },
    /// Fetch and SHA-256 verify a Wasm Component by digest from Loop Cloud.
    Fetch {
        digest: String,
        #[arg(long, short)]
        out: PathBuf,
        #[arg(long)]
        url: Option<String>,
        #[arg(long)]
        token: Option<String>,
    },
    /// Search published components in Loop Cloud.
    Search {
        #[arg(default_value = "")]
        query: String,
        #[arg(long)]
        org: Option<String>,
        #[arg(long)]
        url: Option<String>,
        #[arg(long)]
        token: Option<String>,
    },
    /// Fork an accessible component into your org/project with provenance lineage.
    Fork {
        digest: String,
        /// Pin the catalog entry when several releases share the artifact.
        #[arg(long)]
        release_id: Option<String>,
        #[arg(long)]
        org: String,
        #[arg(long, default_value = "default")]
        project: String,
        #[arg(long)]
        name: Option<String>,
        #[arg(long)]
        version: Option<String>,
        #[arg(long)]
        url: Option<String>,
        #[arg(long)]
        token: Option<String>,
    },
    /// Export an entire org (projects, components, truth events, verified blobs) to a portable JSON bundle.
    Export {
        #[arg(long)]
        org: String,
        #[arg(long, short)]
        out: PathBuf,
        #[arg(long)]
        url: Option<String>,
        #[arg(long)]
        token: Option<String>,
    },
    /// Restore an unused organization at an explicit destination. Never uses saved credentials.
    Import {
        bundle: PathBuf,
        #[arg(long)]
        url: String,
        #[arg(long)]
        admin_token: String,
        /// Create a new private file containing the restored organization's bearer token.
        #[arg(
            long,
            required_unless_present = "data_only",
            conflicts_with = "data_only"
        )]
        token_out: Option<PathBuf>,
        /// Restore without a tenant token. Private data will have no client access.
        #[arg(long)]
        data_only: bool,
    },
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct CloudCredentials {
    url: String,
    token: String,
}

fn credentials_path() -> PathBuf {
    let base = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    base.join(".loop").join("cloud-auth.json")
}

fn load_creds(url: Option<String>, token: Option<String>) -> (String, Option<String>) {
    let saved: Option<CloudCredentials> = std::fs::read_to_string(credentials_path())
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok());
    let configured = std::env::var("LOOP_CLOUD_URL").ok();
    let default_url = configured
        .as_deref()
        .or_else(|| saved.as_ref().map(|c| c.url.as_str()))
        .unwrap_or("http://127.0.0.1:8787")
        .trim_end_matches('/');
    let base = url
        .as_deref()
        .unwrap_or(default_url)
        .trim_end_matches('/')
        .to_string();
    let resolved_token = token
        .or_else(|| {
            (base == default_url)
                .then(|| std::env::var("LOOP_CLOUD_TOKEN").ok())
                .flatten()
        })
        .or_else(|| {
            saved
                .filter(|c| c.url.trim_end_matches('/') == base)
                .map(|c| c.token)
        });
    (base, resolved_token)
}

fn registry_client() -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()?)
}

pub fn run(command: CloudCommand) -> Result<()> {
    let rt = tokio::runtime::Runtime::new()?;
    rt.block_on(run_async(command))
}

async fn run_async(command: CloudCommand) -> Result<()> {
    match command {
        CloudCommand::Kits {
            url,
            package_sha256,
            out,
        } => featured::kits(&url, package_sha256.as_deref(), out.as_deref()).await,
        CloudCommand::Featured {
            url,
            release_id,
            out,
        } => featured::run(&url, release_id.as_deref(), out.as_deref()).await,
        CloudCommand::Serve {
            bind,
            data_dir,
            db_url,
            blob_store,
            admin_token,
            github_webhook_secret,
        } => {
            let mut cfg = CloudConfig::local_default(&data_dir);
            cfg.bind_addr = bind;
            cfg.admin_token = admin_token;
            cfg.github_webhook_secret = github_webhook_secret;
            if let Some(url) = db_url {
                if url.starts_with("postgres://") || url.starts_with("postgresql://") {
                    cfg.db_backend = DbBackendConfig::Postgres { url };
                } else if let Some(path) = url
                    .strip_prefix("sqlite://")
                    .filter(|v| !v.trim().is_empty())
                {
                    cfg.db_backend = DbBackendConfig::Sqlite {
                        path: PathBuf::from(path),
                    };
                } else {
                    bail!("invalid database URL: use sqlite:// with a path or postgres://");
                }
            }
            if let Some(store) = blob_store {
                if let Some(rest) = store.strip_prefix("s3://") {
                    let (bucket, prefix) = rest.split_once('/').unwrap_or((rest, ""));
                    cfg.blob_backend = BlobBackendConfig::S3Compatible {
                        endpoint: std::env::var("LOOP_CLOUD_S3_ENDPOINT")
                            .context("set LOOP_CLOUD_S3_ENDPOINT for S3 storage")?,
                        bucket: bucket.to_string(),
                        prefix: prefix.to_string(),
                        local_cache_dir: data_dir.join("s3-cache"),
                    };
                } else if let Some(path) = store
                    .strip_prefix("local://")
                    .filter(|v| !v.trim().is_empty())
                {
                    cfg.blob_backend = BlobBackendConfig::LocalCas {
                        dir: PathBuf::from(path),
                    };
                } else {
                    bail!("invalid blob store: use local:// with a path or s3://bucket/prefix");
                }
            }
            if matches!(&cfg.blob_backend, BlobBackendConfig::LocalCas { .. })
                && [
                    "LOOP_CLOUD_S3_ENDPOINT",
                    "LOOP_CLOUD_S3_REGION",
                    "LOOP_CLOUD_S3_ACCESS_KEY_ID",
                    "LOOP_CLOUD_S3_SECRET_ACCESS_KEY",
                ]
                .iter()
                .any(|key| std::env::var_os(key).is_some_and(|v| !v.is_empty()))
            {
                bail!(
                    "S3 settings require PostgreSQL and S3 storage URLs; refusing local fallback"
                );
            }
            loop_cloud::serve(cfg)
                .await
                .map_err(|e| anyhow::anyhow!("{e}"))
        }
        CloudCommand::Login {
            url,
            token,
            bootstrap_org,
            display_name,
        } => {
            let base = url.trim_end_matches('/').to_string();
            let final_token = if let Some(org_slug) = bootstrap_org {
                let client = registry_client()?;
                let resp = client
                    .post(format!("{base}/api/v1/orgs"))
                    .json(&serde_json::json!({
                        "slug": org_slug,
                        "display_name": display_name.unwrap_or_else(|| org_slug.clone()),
                    }))
                    .send()
                    .await
                    .context("failed to reach Loop Cloud")?;
                let status = resp.status();
                let val: serde_json::Value = resp.json().await?;
                if !status.is_success() {
                    bail!("org bootstrap failed ({status}): {val}");
                }
                val["token"]
                    .as_str()
                    .context("missing token in response")?
                    .to_string()
            } else if let Some(tok) = token {
                tok
            } else {
                bail!("provide either --token <TOKEN> or --bootstrap-org <SLUG>");
            };
            let path = credentials_path();
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent)?;
            }
            std::fs::write(
                &path,
                serde_json::to_string_pretty(&CloudCredentials {
                    url: base.clone(),
                    token: final_token,
                })?,
            )?;
            println!(
                "Saved Loop Cloud credentials for {base} at {}",
                path.display()
            );
            Ok(())
        }
        CloudCommand::Publish {
            org,
            project,
            name,
            version,
            wit_world,
            wasm,
            capabilities,
            url,
            token,
        } => {
            let (base, tok) = load_creds(url, token);
            let tok = tok.context("not authenticated; run `loop cloud login` or pass --token")?;
            let bytes = std::fs::read(&wasm)
                .with_context(|| format!("failed to read {}", wasm.display()))?;
            let expected = sha256_hex(&bytes);
            let client = registry_client()?;
            let resp = client
                .post(format!("{base}/api/v1/components"))
                .bearer_auth(&tok)
                .json(&serde_json::json!({
                    "org_slug": org,
                    "project_slug": project,
                    "name": name,
                    "version": version,
                    "wit_world": wit_world,
                    "requested_capabilities": capabilities,
                    "wasm_base64": BASE64.encode(&bytes),
                    "expected_sha256": expected,
                }))
                .send()
                .await?;
            let status = resp.status();
            let val: serde_json::Value = resp.json().await?;
            if !status.is_success() {
                bail!("publish failed ({status}): {val}");
            }
            println!("{}", serde_json::to_string_pretty(&val)?);
            Ok(())
        }
        CloudCommand::Fetch {
            digest,
            out,
            url,
            token,
        } => {
            let (base, tok) = load_creds(url, token);
            let client = registry_client()?;
            let mut req = client.get(format!("{base}/api/v1/blobs/{digest}"));
            if let Some(t) = tok {
                req = req.bearer_auth(t);
            }
            let resp = req.send().await?;
            let status = resp.status();
            if !status.is_success() {
                let text = resp.text().await.unwrap_or_default();
                bail!("fetch failed ({status}): {text}");
            }
            let bytes = resp.bytes().await?;
            let actual = sha256_hex(&bytes);
            if actual != digest {
                bail!("integrity error: fetched blob sha256 {actual} != expected {digest}");
            }
            if let Some(parent) = out.parent()
                && !parent.as_os_str().is_empty()
            {
                std::fs::create_dir_all(parent)?;
            }
            std::fs::write(&out, &bytes)?;
            println!(
                "Fetched verified sha256:{digest} ({} bytes) -> {}",
                bytes.len(),
                out.display()
            );
            Ok(())
        }
        CloudCommand::Search {
            query,
            org,
            url,
            token,
        } => {
            let (base, tok) = load_creds(url, token);
            let client = registry_client()?;
            let mut req = client.get(format!("{base}/api/v1/components"));
            if !query.is_empty() {
                req = req.query(&[("q", query)]);
            }
            if let Some(o) = org {
                req = req.query(&[("org", o)]);
            }
            if let Some(t) = tok {
                req = req.bearer_auth(t);
            }
            let resp = req.send().await?;
            let status = resp.status();
            let val: serde_json::Value = resp.json().await?;
            if !status.is_success() {
                bail!("search failed ({status}): {val}");
            }
            println!("{}", serde_json::to_string_pretty(&val)?);
            Ok(())
        }
        CloudCommand::Fork {
            digest,
            release_id,
            org,
            project,
            name,
            version,
            url,
            token,
        } => {
            let (base, tok) = load_creds(url, token);
            let tok = tok.context("not authenticated; pass --token or run `loop cloud login`")?;
            let client = registry_client()?;
            let mut req = client.post(format!("{base}/api/v1/components/{digest}/fork"));
            if let Some(id) = release_id {
                req = req.query(&[("release_id", id)]);
            }
            let resp = req
                .bearer_auth(&tok)
                .json(&serde_json::json!({
                    "target_org_slug": org,
                    "target_project_slug": project,
                    "new_name": name,
                    "new_version": version,
                }))
                .send()
                .await?;
            let status = resp.status();
            let val: serde_json::Value = resp.json().await?;
            if !status.is_success() {
                bail!("fork failed ({status}): {val}");
            }
            println!("{}", serde_json::to_string_pretty(&val)?);
            Ok(())
        }
        CloudCommand::Export {
            org,
            out,
            url,
            token,
        } => {
            let (base, tok) = load_creds(url, token);
            let tok = tok.context("not authenticated; pass --token or run `loop cloud login`")?;
            let client = registry_client()?;
            let resp = client
                .post(format!("{base}/api/v1/export"))
                .bearer_auth(&tok)
                .json(&serde_json::json!({ "org_slug": org }))
                .send()
                .await?;
            let status = resp.status();
            let val: serde_json::Value = resp.json().await?;
            if !status.is_success() {
                bail!("export failed ({status}): {val}");
            }
            std::fs::write(&out, serde_json::to_string_pretty(&val)?)?;
            println!("Exported org '{org}' bundle -> {}", out.display());
            Ok(())
        }
        CloudCommand::Import {
            bundle,
            url,
            admin_token,
            token_out,
            data_only,
        } => {
            use std::io::Write;
            let base = url.trim_end_matches('/');
            let bundle_val: serde_json::Value = serde_json::from_slice(&std::fs::read(&bundle)?)?;
            let credential = if let Some(path) = token_out {
                let mut options = std::fs::OpenOptions::new();
                options.write(true).create_new(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    options.mode(0o600);
                }
                let mut file = options
                    .open(path)
                    .context("reserve new token file before importing")?;
                let secret = loop_cloud::db::new_api_token()?;
                file.write_all(secret.as_bytes())?;
                file.sync_all()?;
                serde_json::json!({"sha256": loop_cloud::blob::sha256_hex(secret.as_bytes())})
            } else {
                if !data_only {
                    bail!("choose --token-out or --data-only");
                }
                serde_json::json!(false)
            };
            let resp = registry_client()?
                .post(format!("{base}/api/v1/import"))
                .header("x-loop-admin-token", admin_token)
                .json(&serde_json::json!({"bundle": bundle_val, "issue_admin_token": credential}))
                .send()
                .await?;
            let status = resp.status();
            if !status.is_success() {
                bail!("import failed ({status})");
            }
            let val: serde_json::Value = resp.json().await?;
            println!(
                "Restored {} components and {} events",
                val["imported_components"], val["imported_events"]
            );
            Ok(())
        }
    }
}
