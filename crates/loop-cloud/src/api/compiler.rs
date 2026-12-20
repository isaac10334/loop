//! Explicit, loopback-only compiler rehearsal. Neither anonymous clients nor
//! supervisors can publish a release through this API. Never return source to a
//! dashboard or put raw compiler messages, lease proofs or credentials in events.
use super::{CloudState, check_admin_token, constant_time_eq, extract_bearer, require_auth};
use crate::blob::{BlobStore, S3BlobStore, sha256_hex, validate_digest};
use crate::db::compiler::{Step, Submission, Ticket};
use crate::types::{BlobBackendConfig, CloudError, DbBackendConfig};
use axum::{
    Extension, Json, Router,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::BTreeMap, ffi::OsString, net::SocketAddr, sync::Arc};

type Result<T> = std::result::Result<T, CloudError>;
type Host = State<Arc<CloudState>>;
type Tools = Extension<Arc<Compiler>>;

mod abi;

struct Compiler {
    objects: S3BlobStore,
    workers: BTreeMap<String, String>,
    pins: Value,
    layout_worker: Option<String>,
}

// The optional paired desktop can only rebuild these exact four reviewed
// templates. The catalog's SHA binds source, object, compiler and codec pins.
const CATALOG: &str = include_str!("../../assets/layout-recipes.json");
fn layout_pins() -> Value {
    let recipes: Value = serde_json::from_str(CATALOG).expect("checked-in recipe catalog");
    json!({"profile":"layout-v1","recipes":recipes})
}

fn invalid_config() -> CloudError {
    CloudError::BadRequest("expected isolated loopback compiler and distinct worker secrets".into())
}
fn bad_request() -> CloudError {
    CloudError::BadRequest("invalid compiler request".into())
}
fn unauthorized() -> CloudError {
    CloudError::Unauthorized("compiler authentication required".into())
}

fn workers(raw: &str, admin: Option<&str>) -> Result<BTreeMap<String, String>> {
    let entries: BTreeMap<String, String> =
        serde_json::from_str(raw).map_err(|_| invalid_config())?;
    if !(1..=2).contains(&entries.len())
        || entries.iter().any(|(label, secret)| {
            !(1..=32).contains(&label.len())
                || !label
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
                || validate_digest(secret).is_err()
                || Some(secret.as_str()) == admin
                || entries.values().filter(|s| *s == secret).count() != 1
        })
    {
        return Err(invalid_config());
    }
    Ok(entries)
}

// Check both the configured origin and PostgreSQL's interpretation before
// opening storage. No query parameters may select a different destination.
pub(crate) fn local_storage(config: &crate::types::CloudConfig) -> Result<()> {
    if !config
        .bind_addr
        .parse::<SocketAddr>()
        .is_ok_and(|a| a.ip().is_loopback())
    {
        return Err(invalid_config());
    }
    let (DbBackendConfig::Postgres { url }, BlobBackendConfig::S3Compatible { endpoint, .. }) =
        (&config.db_backend, &config.blob_backend)
    else {
        return Err(invalid_config());
    };
    let sql = url::Url::parse(url).map_err(|_| invalid_config())?;
    let s3 = url::Url::parse(endpoint).map_err(|_| invalid_config())?;
    let pg = url
        .parse::<tokio_postgres::Config>()
        .map_err(|_| invalid_config())?;
    if !matches!(pg.get_hosts(), [tokio_postgres::config::Host::Tcp(h)] if h=="127.0.0.1")
        || !pg.get_hostaddrs().is_empty()
        || pg.get_ports().len() > 1
        || !matches!(sql.query(), None | Some("sslmode=disable"))
        || sql.fragment().is_some()
        || s3.query().is_some()
        || s3.fragment().is_some()
        || [&sql, &s3]
            .iter()
            .any(|u| u.host_str() != Some("127.0.0.1"))
    {
        return Err(invalid_config());
    }
    Ok(())
}

pub(crate) fn routes(
    state: &CloudState,
    addr: SocketAddr,
    raw: OsString,
) -> Result<Router<Arc<CloudState>>> {
    let (
        DbBackendConfig::Postgres { .. },
        BlobBackendConfig::S3Compatible {
            endpoint,
            bucket,
            prefix,
            local_cache_dir,
        },
    ) = (&state.config.db_backend, &state.config.blob_backend)
    else {
        return Err(invalid_config());
    };
    if !addr.ip().is_loopback() {
        return Err(invalid_config());
    }
    let workers = workers(
        raw.to_str().ok_or_else(invalid_config)?,
        state.config.admin_token.as_deref(),
    )?;
    let layout_worker = std::env::var_os("LOOP_CLOUD_LAYOUT_WORKER")
        .map(|v| v.into_string().map_err(|_| invalid_config()))
        .transpose()?;
    if layout_worker
        .as_ref()
        .is_some_and(|w| !workers.contains_key(w) || workers.len() != 2)
    {
        return Err(invalid_config());
    }
    let compiler = Compiler {
        workers,
        layout_worker,
        objects: S3BlobStore::new(endpoint, bucket, prefix, local_cache_dir)?,
        pins: json!({
        "wasmtime":"f0c4bc5dacd3b94e792ac2aaaa5d57720ec493dfbaef2d0bf57b37e1c029e832",
        "parser":"511b0edeec2acef18fc631f3992011c0d04e862778d99e414ff795228ecc2f8d",
        "driver":"f3124b49c0ed14e0d3896d6efb3c22d27635a00ff6e512e3e4eee9904433b530"}),
    };
    state.db.install_compiler()?;
    Ok(Router::new()
        .route("/api/v1/compilations", post(submit).get(list))
        .route("/api/v1/compilations/{id}", get(read))
        .route("/api/v1/compilations/{id}/cancel", post(cancel))
        .route("/api/v1/compilations/{id}/output", get(output))
        .route("/api/v1/compiler/collect", post(collect))
        .route("/api/v1/compiler/{action}", post(worker))
        .layer(Extension(Arc::new(compiler)))
        .layer(axum::middleware::map_response(
            |mut response: Response| async move {
                response.headers_mut().insert(
                    "cache-control",
                    axum::http::HeaderValue::from_static("no-store"),
                );
                response
            },
        )))
}

async fn submit(
    State(host): Host,
    Extension(tools): Tools,
    headers: HeaderMap,
    Json(input): Json<Submission>,
) -> Result<Json<Value>> {
    let user = require_auth(&host, &headers)?;
    let pins = match input.profile.as_deref() {
        None | Some("wat") => &tools.pins,
        Some("layout-v1") if tools.layout_worker.is_some() => {
            let pins = layout_pins();
            let source = sha256_hex(input.source.as_bytes());
            if !pins["recipes"]
                .as_array()
                .unwrap()
                .iter()
                .any(|p| p["sourceSha256"] == source)
            {
                return Err(CloudError::Forbidden("unreviewed layout source".into()));
            }
            return Ok(Json(host.db.submit_compile(&user, input, &pins)?));
        }
        _ => return Err(CloudError::Forbidden("unsupported compiler profile".into())),
    };
    Ok(Json(host.db.submit_compile(&user, input, pins)?))
}

#[derive(Deserialize)]
struct Filter {
    project: String,
}
#[derive(Deserialize, Default)]
struct Cursor {
    #[serde(default)]
    after: i32,
}

async fn list(
    State(host): Host,
    headers: HeaderMap,
    Query(filter): Query<Filter>,
) -> Result<Json<Vec<Value>>> {
    let user = require_auth(&host, &headers)?;
    Ok(Json(host.db.list_compiles(&user, &filter.project)?))
}
async fn read(
    State(host): Host,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(cursor): Query<Cursor>,
) -> Result<Json<Value>> {
    let user = require_auth(&host, &headers)?;
    Ok(Json(host.db.read_compile(
        &user,
        &id,
        cursor.after,
        false,
    )?))
}
async fn cancel(
    State(host): Host,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    let user = require_auth(&host, &headers)?;
    Ok(Json(host.db.read_compile(&user, &id, 0, true)?))
}
async fn output(
    State(host): Host,
    Extension(tools): Tools,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Vec<u8>> {
    let user = require_auth(&host, &headers)?;
    let (slot, pin) = host.db.compile_output(&user, &id)?;
    let bytes = tools.objects.attempt(&slot)?.get(&pin)?;
    // Recheck the read grant after slow object I/O.
    host.db.compile_output(&user, &id)?;
    Ok(bytes)
}

#[derive(Deserialize)]
struct Collection {
    #[serde(default)]
    after: String,
}
async fn collect(
    State(host): Host,
    Extension(tools): Tools,
    headers: HeaderMap,
    Json(request): Json<Collection>,
) -> Result<Json<Value>> {
    if !check_admin_token(&host, &headers) {
        return Err(unauthorized());
    }
    let rows = host.db.retired_compiles(&request.after)?;
    for (slot, digest) in &rows {
        tools.objects.collect_attempt(slot, digest)?;
    }
    Ok(Json(
        json!({"swept":rows.len(),"after":rows.last().map(|(slot,_)|slot)}),
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Diagnostic {
    code: String,
    line: Option<u32>,
    column: Option<u32>,
}
impl Diagnostic {
    fn checked(self) -> Result<Value> {
        if !matches!(
            self.code.as_str(),
            "timeout" | "malformed" | "resource-limit" | "output-limit" | "source-limit"
        ) || !matches!(
            (self.line, self.column),
            (None, None) | (Some(1..=65537), Some(1..=65537))
        ) {
            return Err(bad_request());
        }
        Ok(json!({"code":self.code,"line":self.line,"column":self.column}))
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Message {
    worker: String,
    pins: Option<Value>,
    id: Option<String>,
    generation: Option<i32>,
    proof: Option<String>,
    bytes_base64: Option<String>,
    digest: Option<String>,
    error: Option<Diagnostic>,
}

async fn worker(
    State(host): Host,
    Extension(tools): Tools,
    headers: HeaderMap,
    Path(action): Path<String>,
    Json(request): Json<Message>,
) -> Result<Response> {
    let Message {
        worker,
        pins,
        id,
        generation,
        proof,
        bytes_base64,
        digest,
        error,
    } = request;
    let expected = tools.workers.get(&worker).ok_or_else(unauthorized)?;
    let provided = extract_bearer(&headers).ok_or_else(unauthorized)?;
    if !constant_time_eq(expected.as_bytes(), provided.as_bytes()) {
        return Err(unauthorized());
    }
    let db = &host.db;
    let paired = tools.layout_worker.as_ref() == Some(&worker);
    let profile = if paired { &layout_pins() } else { &tools.pins };
    if action == "claim" {
        if pins.as_ref() != Some(profile) {
            return Err(CloudError::Forbidden("compiler profile mismatch".into()));
        }
        return Ok(match db.claim_compile(&worker, profile)? {
            None => StatusCode::NO_CONTENT.into_response(),
            Some(lease) => Json(lease).into_response(),
        });
    }
    let ticket = Ticket {
        worker,
        id: id.ok_or_else(bad_request)?,
        generation: generation.ok_or_else(bad_request)?,
        proof: proof.ok_or_else(bad_request)?,
    };
    let step = |step| db.advance_compile(&ticket, profile, step);
    let digest = digest.as_deref().unwrap_or_default();
    match action.as_str() {
        "renew" => {
            step(Step::Renew)?;
        }
        "fail" => {
            step(Step::Fail(error.ok_or_else(bad_request)?.checked()?))?;
        }
        "upload" => {
            let bytes = STANDARD
                .decode(bytes_base64.ok_or_else(bad_request)?)
                .map_err(|_| bad_request())?;
            let limit = if paired { abi::MAX_BYTES } else { 128 * 1024 };
            if bytes.len() > limit || sha256_hex(&bytes) != digest {
                return Err(bad_request());
            }
            let slot = step(Step::Reserve(digest))?;
            // Output is private and non-executable until a separate commit.
            tools.objects.attempt(&slot)?.put(&bytes)?;
            step(Step::Uploaded(digest))?;
        }
        "commit" => {
            let slot = step(Step::Check(digest))?;
            let bytes = tools.objects.attempt(&slot)?.get(digest)?;
            // No JIT, instantiation or guest execution in the registry. Invalid
            // interfaces settle once with zero units, not three lease timeouts.
            let valid = tokio::task::spawn_blocking(move || abi::admissible(&bytes))
                .await
                .map_err(|_| CloudError::Internal("component inspection interrupted".into()))?;
            step(if valid {
                Step::Commit(digest)
            } else {
                Step::Reject(digest)
            })?;
        }
        _ => return Err(bad_request()),
    }
    Ok(StatusCode::NO_CONTENT.into_response())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn distinct_worker_credentials_never_reuse_operator_or_sibling() {
        let key = "a".repeat(64);
        let one = json!({"alpha":key}).to_string();
        assert!(workers(&one, None).is_ok());
        assert!(workers(&one, Some(&key)).is_err());
        assert!(workers(&json!({"alpha":key,"bravo":key}).to_string(), None).is_err());
        for bad in ["{}", r#"{"/path":"weak"}"#, "not JSON"] {
            assert!(workers(bad, None).is_err());
        }
    }
}
