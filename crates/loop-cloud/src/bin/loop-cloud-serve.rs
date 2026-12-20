//! Environment-only entry point for the private service image, not public ingress.
use loop_cloud::types::CloudConfig;
use std::env::{VarError, var};

fn optional(key: &str) -> anyhow::Result<Option<String>> {
    match var(key) {
        Ok(value) => Ok(Some(value)),
        Err(VarError::NotPresent) => Ok(None),
        Err(_) => anyhow::bail!("invalid environment value for {key}"),
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    anyhow::ensure!(
        std::env::args_os().len() == 1,
        "expected environment settings only"
    );
    let mut config = CloudConfig::local_default(
        optional("LOOP_CLOUD_DATA_DIR")?.unwrap_or_else(|| "./loop-cloud-data".into()),
    )
    .with_storage(
        optional("LOOP_CLOUD_DB_URL")?,
        optional("LOOP_CLOUD_BLOB_STORE")?,
    )?;
    if let Some(bind) = optional("LOOP_CLOUD_BIND")? {
        config.bind_addr = bind;
    }
    config.admin_token = Some(
        optional("LOOP_CLOUD_ADMIN_TOKEN")?
            .ok_or_else(|| anyhow::anyhow!("private service requires LOOP_CLOUD_ADMIN_TOKEN"))?,
    );
    config.github_webhook_secret = optional("LOOP_CLOUD_GITHUB_WEBHOOK_SECRET")?;
    config.allow_open_signup = false;
    loop_cloud::serve(config).await?;
    Ok(())
}
