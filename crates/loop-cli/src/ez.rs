//! Zero-friction component runner (`loop ez <ref>`).
//!
//! Resolves a Wasm Component from a local `.wasm` path or Loop Cloud digest,
//! verifies SHA-256 integrity, enforces deny-by-default capability approval,
//! and executes in `tui` or `native` mode.

use anyhow::{Context, Result, anyhow, bail};
use clap::Args;
use loop_host::pure_component::PureComponent;
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::io::{BufRead, IsTerminal, Write};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Args)]
pub struct EzOptions {
    /// Component reference: `sha256:<64-hex>`, bare `<64-hex>`, or local `.wasm` path.
    pub component_ref: String,
    /// Loop Cloud URL (defaults to LOOP_CLOUD_URL, saved creds, or http://127.0.0.1:8787).
    #[arg(long)]
    pub url: Option<String>,
    /// Loop Cloud Bearer token (defaults to LOOP_CLOUD_TOKEN or saved creds).
    #[arg(long)]
    pub token: Option<String>,
    /// Execution mode: `tui` renders semantic UI frames; `native` invokes PureComponent.
    #[arg(long, value_parser = ["tui", "native"], default_value = "tui")]
    pub mode: String,
    /// Explicitly approve a requested capability ID (repeatable).
    #[arg(long = "grant")]
    pub grants: Vec<String>,
    /// Explicitly approve all requested capabilities non-interactively.
    #[arg(long)]
    pub allow_all: bool,
    /// Explicitly decline capability grant and fail closed without executing.
    #[arg(long)]
    pub deny: bool,
    /// JSON input payload for `native` `PureComponent` execution.
    #[arg(long)]
    pub input: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ComponentSource {
    LocalPath(PathBuf),
    CloudDigest(String),
}

#[derive(Debug, Clone)]
pub struct ResolvedComponent {
    pub name: String,
    pub version: String,
    pub digest: String,
    pub wit_world: String,
    pub requested_capabilities: Vec<String>,
    pub bytes: Vec<u8>,
}

#[derive(Debug, Deserialize)]
struct CloudCredentials {
    url: String,
    token: String,
}

#[derive(Debug, Deserialize)]
struct CloudComponentResponse {
    component: CloudComponentMeta,
}

#[derive(Debug, Deserialize)]
struct CloudComponentMeta {
    name: String,
    #[serde(default)]
    version: String,
    wit_world: String,
    #[serde(default)]
    requested_capabilities: Vec<String>,
}

#[allow(dead_code)]
pub fn run(opts: EzOptions) -> Result<()> {
    let rt = tokio::runtime::Runtime::new()?;
    let stdin = std::io::stdin();
    let is_tty = stdin.is_terminal();
    let mut stdin_lock = stdin.lock();
    let mut stdout = std::io::stdout();
    rt.block_on(run_with_io(opts, &mut stdout, &mut stdin_lock, is_tty))
}

pub async fn run_with_io<W: Write, R: BufRead>(
    opts: EzOptions,
    out: &mut W,
    input: &mut R,
    is_tty: bool,
) -> Result<()> {
    let resolved = resolve_component(&opts).await?;
    write_capability_summary(out, &resolved)?;
    let approved_caps =
        authorize_capabilities(&resolved.requested_capabilities, &opts, out, input, is_tty)?;

    match opts.mode.as_str() {
        "native" => execute_native(&resolved, &approved_caps, opts.input.as_deref(), out),
        "tui" => execute_tui(&resolved, &approved_caps, opts.input.as_deref(), out),
        other => bail!("unsupported mode '{other}'"),
    }
}

pub fn parse_component_ref(reference: &str) -> Result<ComponentSource> {
    if let Some(hex) = reference.strip_prefix("sha256:") {
        if hex.len() != 64 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            bail!("invalid sha256 digest '{reference}': expected 64 hex characters");
        }
        return Ok(ComponentSource::CloudDigest(hex.to_ascii_lowercase()));
    }
    if reference.len() == 64
        && reference.bytes().all(|b| b.is_ascii_hexdigit())
        && !Path::new(reference).exists()
    {
        return Ok(ComponentSource::CloudDigest(reference.to_ascii_lowercase()));
    }
    Ok(ComponentSource::LocalPath(PathBuf::from(reference)))
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(out, "{byte:02x}");
    }
    out
}

fn credentials_path() -> PathBuf {
    let base = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    base.join(".loop").join("cloud-auth.json")
}

fn load_creds(url: Option<&str>, token: Option<&str>) -> (String, Option<String>) {
    let saved: Option<CloudCredentials> = std::fs::read_to_string(credentials_path())
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok());
    let resolved_url = url
        .map(str::to_owned)
        .or_else(|| std::env::var("LOOP_CLOUD_URL").ok())
        .or_else(|| saved.as_ref().map(|c| c.url.clone()))
        .unwrap_or_else(|| "http://127.0.0.1:8787".to_string());
    let resolved_token = token
        .map(str::to_owned)
        .or_else(|| std::env::var("LOOP_CLOUD_TOKEN").ok())
        .or_else(|| saved.map(|c| c.token));
    (
        resolved_url.trim_end_matches('/').to_string(),
        resolved_token,
    )
}

pub async fn resolve_component(opts: &EzOptions) -> Result<ResolvedComponent> {
    match parse_component_ref(&opts.component_ref)? {
        ComponentSource::LocalPath(path) => {
            let bytes = std::fs::read(&path)
                .with_context(|| format!("failed to read local component {}", path.display()))?;
            let digest = sha256_hex(&bytes);
            let name = path
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("local-component")
                .to_owned();
            Ok(ResolvedComponent {
                name,
                version: "local".to_owned(),
                digest,
                wit_world: "local".to_owned(),
                requested_capabilities: Vec::new(),
                bytes,
            })
        }
        ComponentSource::CloudDigest(digest) => {
            let (base, tok) = load_creds(opts.url.as_deref(), opts.token.as_deref());
            let client = reqwest::Client::new();

            let mut meta_req = client.get(format!("{base}/api/v1/components/{digest}"));
            if let Some(ref t) = tok {
                meta_req = meta_req.bearer_auth(t);
            }
            let meta_resp = meta_req
                .send()
                .await
                .with_context(|| format!("failed to fetch component metadata from {base}"))?;
            let meta_status = meta_resp.status();
            if !meta_status.is_success() {
                let body = meta_resp.text().await.unwrap_or_default();
                bail!("component metadata fetch failed ({meta_status}): {body}");
            }
            let meta: CloudComponentResponse = meta_resp
                .json()
                .await
                .context("invalid component metadata JSON from Loop Cloud")?;

            let mut blob_req = client.get(format!("{base}/api/v1/blobs/{digest}"));
            if let Some(ref t) = tok {
                blob_req = blob_req.bearer_auth(t);
            }
            let blob_resp = blob_req
                .send()
                .await
                .with_context(|| format!("failed to fetch component blob from {base}"))?;
            let blob_status = blob_resp.status();
            if !blob_status.is_success() {
                let body = blob_resp.text().await.unwrap_or_default();
                bail!("component blob fetch failed ({blob_status}): {body}");
            }
            let bytes = blob_resp.bytes().await?.to_vec();
            let actual_digest = sha256_hex(&bytes);
            if actual_digest != digest {
                bail!(
                    "E_DIGEST_MISMATCH: fetched blob sha256:{actual_digest} != expected sha256:{digest}"
                );
            }

            Ok(ResolvedComponent {
                name: meta.component.name,
                version: meta.component.version,
                digest,
                wit_world: meta.component.wit_world,
                requested_capabilities: meta.component.requested_capabilities,
                bytes,
            })
        }
    }
}

pub fn write_capability_summary<W: Write>(out: &mut W, resolved: &ResolvedComponent) -> Result<()> {
    writeln!(out, "=== Loop Component Capability Review ===")?;
    if resolved.version.is_empty() {
        writeln!(out, "Component:  {}", resolved.name)?;
    } else {
        writeln!(out, "Component:  {} ({})", resolved.name, resolved.version)?;
    }
    writeln!(out, "Digest:     sha256:{}", resolved.digest)?;
    writeln!(out, "WIT World:  {}", resolved.wit_world)?;
    if resolved.requested_capabilities.is_empty() {
        writeln!(out, "Capabilities: (none)")?;
    } else {
        writeln!(out, "Capabilities:")?;
        for cap in &resolved.requested_capabilities {
            writeln!(out, "  - {cap}")?;
        }
    }
    Ok(())
}

pub fn authorize_capabilities<W: Write, R: BufRead>(
    requested: &[String],
    opts: &EzOptions,
    out: &mut W,
    input: &mut R,
    is_tty: bool,
) -> Result<Vec<String>> {
    if opts.deny {
        return Err(anyhow!(
            "E_CAPABILITY_DENIED: execution declined via --deny"
        ));
    }

    if opts.allow_all || requested.is_empty() {
        return Ok(requested.to_vec());
    }

    let missing: Vec<String> = requested
        .iter()
        .filter(|cap| !opts.grants.iter().any(|g| g == *cap))
        .cloned()
        .collect();

    if missing.is_empty() {
        return Ok(requested.to_vec());
    }

    if is_tty {
        write!(out, "Grant capabilities [{}]? [y/N]: ", missing.join(", "))?;
        out.flush()?;
        let mut line = String::new();
        let bytes_read = input.read_line(&mut line)?;
        if bytes_read > 0 {
            let answer = line.trim().to_ascii_lowercase();
            if answer == "y" || answer == "yes" {
                return Ok(requested.to_vec());
            }
        }
        return Err(anyhow!(
            "E_CAPABILITY_DENIED: unapproved capabilities: {}",
            missing.join(", ")
        ));
    }

    Err(anyhow!(
        "E_CAPABILITY_DENIED: unapproved capabilities: {} (pass --grant <cap> or --allow-all)",
        missing.join(", ")
    ))
}

fn execute_native<W: Write>(
    resolved: &ResolvedComponent,
    approved_caps: &[String],
    input_json: Option<&str>,
    out: &mut W,
) -> Result<()> {
    match PureComponent::compile(&resolved.bytes) {
        Ok(component) => {
            let payload = input_json.unwrap_or("{}");
            let output = component.invoke(payload.as_bytes())?;
            if let Ok(text) = std::str::from_utf8(&output) {
                writeln!(out, "{text}")?;
            } else {
                writeln!(
                    out,
                    "{}",
                    serde_json::to_string_pretty(&json!({
                        "status": "ok",
                        "mode": "native",
                        "digest": format!("sha256:{}", resolved.digest),
                        "output_bytes": output.len(),
                    }))?
                )?;
            }
            Ok(())
        }
        Err(compile_err) => {
            if !resolved.bytes.starts_with(b"\0asm") {
                return Err(compile_err);
            }
            let receipt = json!({
                "status": "approved",
                "mode": "native",
                "component": resolved.name,
                "digest": format!("sha256:{}", resolved.digest),
                "wit_world": resolved.wit_world,
                "granted_capabilities": approved_caps,
                "note": "verified non-invoke-v1 Wasm artifact; capability gate passed"
            });
            writeln!(out, "{}", serde_json::to_string_pretty(&receipt)?)?;
            Ok(())
        }
    }
}

fn execute_tui<W: Write>(
    resolved: &ResolvedComponent,
    approved_caps: &[String],
    input_json: Option<&str>,
    out: &mut W,
) -> Result<()> {
    if let Ok(component) = PureComponent::compile(&resolved.bytes) {
        let payload = input_json.unwrap_or("{}");
        if let Ok(output) = component.invoke(payload.as_bytes())
            && let Ok(frame_str) = std::str::from_utf8(&output)
            && let Ok(rendered) = crate::tui::render_frame_to_tui(frame_str)
        {
            writeln!(out, "{rendered}")?;
            return Ok(());
        }
    } else if !resolved.bytes.starts_with(b"\0asm") {
        bail!("invalid Wasm artifact: missing Wasm magic header");
    }

    let caps_text = if approved_caps.is_empty() {
        "none".to_owned()
    } else {
        approved_caps.join(", ")
    };
    let frame = json!({
        "revision": 0,
        "root": {
            "key": "ez_root",
            "type": "column",
            "children": [
                {
                    "key": "title",
                    "type": "text",
                    "text": format!("{} ({})", resolved.name, resolved.wit_world),
                    "tone": "accent"
                },
                {
                    "key": "digest",
                    "type": "text",
                    "text": format!("sha256:{}", resolved.digest),
                    "tone": "muted"
                },
                {
                    "key": "caps",
                    "type": "text",
                    "text": format!("Granted: {caps_text}")
                },
                {
                    "key": "close",
                    "type": "button",
                    "label": "Close"
                }
            ]
        }
    });
    let rendered = crate::tui::render_frame_to_tui(&frame.to_string())?;
    writeln!(out, "{rendered}")?;
    Ok(())
}
