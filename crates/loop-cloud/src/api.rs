//! HTTP API router for Loop Cloud v1 (registry, auth, builds, preview, webhooks, export/import, dashboard).

pub(crate) mod compiler;
pub(crate) mod featured;
use crate::blob::{BlobStore, sha256_hex, validate_digest};
use crate::db::{MetadataDb, PublishInput, builds::Submission};
use crate::executor::{run_sandbox_preview, validate_wasm_artifact, validate_wit_world};
use crate::types::{
    AuthPrincipal, CloudConfig, CloudError, CloudExportBundle, DEFAULT_FUEL_LIMIT,
    DEFAULT_MEMORY_LIMIT_BYTES, ExportedBlob, PreviewRequest,
};
use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use hmac::{Hmac, Mac};
use serde::Deserialize;
use sha2::Sha256;
use std::sync::Arc;
use tower_http::cors::CorsLayer;

type HmacSha256 = Hmac<Sha256>;

const DASHBOARD_HTML: &str = include_str!("../assets/dashboard.html");

pub struct CloudState {
    pub config: CloudConfig,
    pub db: MetadataDb,
    pub blobs: Arc<dyn BlobStore>,
}

impl IntoResponse for CloudError {
    fn into_response(self) -> Response {
        let status = match &self {
            CloudError::Unauthorized(_) => StatusCode::UNAUTHORIZED,
            CloudError::Forbidden(_) => StatusCode::FORBIDDEN,
            CloudError::NotFound(_) => StatusCode::NOT_FOUND,
            CloudError::BadRequest(_) => StatusCode::BAD_REQUEST,
            CloudError::Conflict(_) => StatusCode::CONFLICT,
            CloudError::Integrity(_) => StatusCode::UNPROCESSABLE_ENTITY,
            CloudError::Internal(_) => StatusCode::INTERNAL_SERVER_ERROR,
        };
        (
            status,
            Json(serde_json::json!({ "error": self.to_string() })),
        )
            .into_response()
    }
}

pub fn build_router(state: Arc<CloudState>) -> Router {
    with_extra(state, Router::new(), Router::new())
}

pub(crate) fn with_extra(
    state: Arc<CloudState>,
    extra: Router<Arc<CloudState>>,
    featured: Router<Arc<CloudState>>,
) -> Router {
    let compiler = extra.has_routes();
    let router = Router::new()
        .route("/", get(serve_dashboard))
        .route("/dashboard", get(serve_dashboard))
        .route("/healthz", get(healthz).layer(axum::Extension(compiler)))
        .route("/api/v1/orgs", post(create_org).get(get_my_org))
        .route("/api/v1/projects", post(create_project))
        .route("/api/v1/tokens", post(create_token))
        .route("/api/v1/tokens/{token_id}", delete(revoke_token))
        .route(
            "/api/v1/components",
            post(publish_component).get(list_components),
        )
        .route("/api/v1/components/{digest}", get(get_component))
        .route("/api/v1/components/{digest}/fork", post(fork_component))
        .route(
            "/api/v1/components/{digest}/withdraw",
            post(withdraw_component),
        )
        .route("/api/v1/blobs/{digest}", get(get_blob))
        .route("/api/v1/kits/{digest}", post(store_kit))
        .route("/api/v1/builds", post(create_build).get(list_builds))
        .route("/api/v1/builds/{job_id}", get(get_build))
        .route("/api/v1/builds/{job_id}/cancel", post(cancel_build))
        .route("/api/v1/preview", post(preview_component))
        .route("/api/v1/webhooks/github", post(github_webhook))
        .route("/api/v1/export", post(export_org))
        .route("/api/v1/import", post(import_org))
        .layer(CorsLayer::permissive())
        .merge(extra)
        .merge(featured); // operator-curated reads are independent of compiler access
    // Admit before reading bodies or scheduling blocking storage work. Do not
    // queue unlimited requests behind the single PostgreSQL session.
    let router = if state.db.is_managed() {
        let permits = Arc::new(tokio::sync::Semaphore::new(8));
        router.layer(axum::middleware::from_fn(
            move |request: axum::extract::Request, next: axum::middleware::Next| {
                let permit = permits.clone().try_acquire_owned();
                async move {
                    let Ok(_permit) = permit else {
                        return StatusCode::SERVICE_UNAVAILABLE.into_response();
                    };
                    // Bound the entire body read, not just inactivity between
                    // chunks. Do not cancel a database commit with this timer.
                    let (parts, body) = request.into_parts();
                    let body = if parts.method == axum::http::Method::POST {
                        match read_body(body, std::time::Duration::from_secs(10)).await {
                            Ok(body) => body,
                            Err(status) => return status.into_response(),
                        }
                    } else {
                        body
                    };
                    next.run(axum::extract::Request::from_parts(parts, body))
                        .await
                }
            },
        ))
    } else {
        router
    };
    router.with_state(state)
}

async fn read_body(
    body: axum::body::Body,
    limit: std::time::Duration,
) -> Result<axum::body::Body, StatusCode> {
    let read = axum::body::to_bytes(body, 2 * 1024 * 1024);
    let bytes = tokio::time::timeout(limit, read)
        .await
        .map_err(|_| StatusCode::REQUEST_TIMEOUT)?
        .map_err(|_| StatusCode::PAYLOAD_TOO_LARGE)?;
    Ok(axum::body::Body::from(bytes))
}

#[cfg(test)]
#[tokio::test]
async fn managed_body_read_has_a_deadline_and_size_limit() {
    use axum::body::{Body, Bytes};
    use std::time::Duration;
    let pending = futures::stream::pending::<Result<Bytes, std::io::Error>>();
    assert_eq!(
        read_body(Body::from_stream(pending), Duration::from_millis(5))
            .await
            .unwrap_err(),
        StatusCode::REQUEST_TIMEOUT
    );
    assert_eq!(
        read_body(
            Body::from(vec![0; 2 * 1024 * 1024 + 1]),
            Duration::from_secs(1)
        )
        .await
        .unwrap_err(),
        StatusCode::PAYLOAD_TOO_LARGE
    );
}

fn extract_bearer(headers: &HeaderMap) -> Option<String> {
    let val = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let stripped = val
        .strip_prefix("Bearer ")
        .or_else(|| val.strip_prefix("bearer "))?;
    let trimmed = stripped.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn require_auth(state: &CloudState, headers: &HeaderMap) -> Result<AuthPrincipal, CloudError> {
    let token = extract_bearer(headers)
        .ok_or_else(|| CloudError::Unauthorized("missing Bearer token".into()))?;
    state.db.authenticate_token(&token)
}

fn optional_auth(
    state: &CloudState,
    headers: &HeaderMap,
) -> Result<Option<AuthPrincipal>, CloudError> {
    match extract_bearer(headers) {
        Some(token) => {
            let principal = state.db.authenticate_token(&token)?;
            if !principal.has_scope("read") {
                return Err(CloudError::Forbidden("token lacks 'read' scope".into()));
            }
            Ok(Some(principal))
        }
        None => Ok(None),
    }
}

fn check_admin_token(state: &CloudState, headers: &HeaderMap) -> bool {
    if let Some(ref expected) = state.config.admin_token
        && let Some(provided) = headers
            .get("x-loop-admin-token")
            .and_then(|v| v.to_str().ok())
    {
        return !expected.trim().is_empty()
            && constant_time_eq(provided.as_bytes(), expected.as_bytes());
    }
    false
}

// Only the private operator can deposit a kit. This creates neither a tenant
// record nor an anonymous read grant. Curation is a separate file replacement.
async fn store_kit(
    State(state): State<Arc<CloudState>>,
    Path(digest): Path<String>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Result<(StatusCode, Json<crate::kits::KitEntry>), CloudError> {
    if !check_admin_token(&state, &headers) {
        return Err(CloudError::Forbidden("operator access required".into()));
    }
    let kit = crate::kits::KitEntry::inspect(&bytes)?;
    if kit.package_sha256 != digest {
        return Err(CloudError::Integrity("kit digest mismatch".into()));
    }
    if state.blobs.put(&bytes)? != digest || state.blobs.get(&digest)? != bytes {
        return Err(CloudError::Integrity(
            "kit storage verification failed".into(),
        ));
    }
    state
        .db
        .record_audit(None, "operator", "kit.store", &digest, "accepted");
    Ok((StatusCode::CREATED, Json(kit)))
}

async fn serve_dashboard() -> Html<&'static str> {
    Html(DASHBOARD_HTML)
}

async fn healthz(
    State(state): State<Arc<CloudState>>,
    axum::Extension(compiler): axum::Extension<bool>,
) -> Result<Json<serde_json::Value>, CloudError> {
    state.db.check_ready()?;
    state.blobs.check_ready()?;
    let mut report = serde_json::json!({
        "status": "ok",
        "service": "loop-cloud",
        "version": env!("CARGO_PKG_VERSION"),
        "storage": {
            "db": state.db.backend_name(),
            "blobs": state.blobs.backend_name(),
        }
    });
    if compiler {
        report["compiler"] = true.into();
    }
    Ok(Json(report))
}

#[derive(Deserialize)]
struct CreateOrgReq {
    slug: String,
    display_name: String,
}

async fn create_org(
    State(state): State<Arc<CloudState>>,
    headers: HeaderMap,
    Json(req): Json<CreateOrgReq>,
) -> Result<(StatusCode, Json<serde_json::Value>), CloudError> {
    if !state.config.allow_open_signup && !check_admin_token(&state, &headers) {
        state
            .db
            .record_audit(None, "anonymous", "org.create", "-", "denied");
        return Err(CloudError::Forbidden(
            "open signup disabled; provide X-Loop-Admin-Token".into(),
        ));
    }
    let (org, token_id, raw_token) = state.db.create_org(&req.slug, &req.display_name)?;
    state
        .db
        .record_audit(Some(&org.id), "bootstrap", "org.create", &org.slug, "ok");
    Ok((
        StatusCode::CREATED,
        Json(serde_json::json!({
            "org": org,
            "token_id": token_id,
            "token": raw_token,
        })),
    ))
}

async fn get_my_org(
    State(state): State<Arc<CloudState>>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, CloudError> {
    let principal = require_auth(&state, &headers)?;
    if !principal.has_scope("read") {
        return Err(CloudError::Forbidden("token lacks 'read' scope".into()));
    }
    let org = state.db.get_org_by_id(&principal.org_id)?;
    let projects = state.db.list_projects(&principal.org_id)?;
    Ok(Json(serde_json::json!({
        "org": org,
        "projects": projects,
        "scopes": principal.scopes,
        "private_releases": state.db.is_managed(),
    })))
}

#[derive(Deserialize)]
struct CreateProjectReq {
    org_slug: String,
    slug: String,
    visibility: String,
    #[serde(default)]
    description: String,
}

async fn create_project(
    State(state): State<Arc<CloudState>>,
    headers: HeaderMap,
    Json(req): Json<CreateProjectReq>,
) -> Result<(StatusCode, Json<serde_json::Value>), CloudError> {
    let principal = require_auth(&state, &headers)?;
    if principal.org_slug != req.org_slug {
        return Err(CloudError::Forbidden(
            "cannot create project in another org".into(),
        ));
    }
    if !principal.has_scope("write") {
        return Err(CloudError::Forbidden("token lacks 'write' scope".into()));
    }
    let project = state.db.create_project(
        &principal.org_id,
        &principal.org_slug,
        &req.slug,
        &req.visibility,
        &req.description,
    )?;
    Ok((
        StatusCode::CREATED,
        Json(serde_json::json!({ "project": project })),
    ))
}

#[derive(Deserialize)]
struct CreateTokenReq {
    label: String,
    scopes: Vec<String>,
}

async fn create_token(
    State(state): State<Arc<CloudState>>,
    headers: HeaderMap,
    Json(req): Json<CreateTokenReq>,
) -> Result<(StatusCode, Json<serde_json::Value>), CloudError> {
    let principal = require_auth(&state, &headers)?;
    if !principal.has_scope("admin") {
        return Err(CloudError::Forbidden("token lacks 'admin' scope".into()));
    }
    let (token_id, raw_token) =
        state
            .db
            .create_token(&principal.org_id, &req.label, &req.scopes)?;
    Ok((
        StatusCode::CREATED,
        Json(serde_json::json!({
            "token_id": token_id,
            "token": raw_token,
            "scopes": req.scopes,
        })),
    ))
}

async fn revoke_token(
    State(state): State<Arc<CloudState>>,
    headers: HeaderMap,
    Path(token_id): Path<String>,
) -> Result<Json<serde_json::Value>, CloudError> {
    let principal = require_auth(&state, &headers)?;
    if !principal.has_scope("admin") {
        return Err(CloudError::Forbidden("token lacks 'admin' scope".into()));
    }
    let revoked = state.db.revoke_token(&principal.org_id, &token_id)?;
    if !revoked {
        return Err(CloudError::NotFound(format!("token {token_id} not found")));
    }
    Ok(Json(
        serde_json::json!({ "revoked": true, "token_id": token_id }),
    ))
}

#[derive(Deserialize)]
struct DestinationPin {
    expected_project_id: Option<String>,
    expected_visibility: Option<String>,
    #[serde(default)]
    create_only: bool,
    #[serde(default)]
    require_component: bool,
}

impl DestinationPin {
    fn validate(&self, bytes: &[u8]) -> Result<(), CloudError> {
        if self.require_component
            && (!wasmparser::Parser::is_component(bytes)
                || wasmparser::Validator::new().validate_all(bytes).is_err())
        {
            return Err(CloudError::BadRequest(
                "expected a valid Wasm Component".into(),
            ));
        }
        Ok(())
    }

    fn check(&self, project: &crate::types::ProjectRecord) -> Result<(), CloudError> {
        if self
            .expected_project_id
            .as_ref()
            .is_some_and(|id| id != &project.id)
            || self
                .expected_visibility
                .as_ref()
                .is_some_and(|v| v != &project.visibility)
        {
            return Err(CloudError::Conflict(
                "destination project or visibility changed".into(),
            ));
        }
        Ok(())
    }
}

#[derive(Deserialize)]
struct PublishComponentReq {
    org_slug: String,
    project_slug: String,
    name: String,
    version: String,
    wit_world: String,
    #[serde(default)]
    wit_source: String,
    #[serde(default)]
    requested_capabilities: Vec<String>,
    wasm_base64: String,
    expected_sha256: Option<String>,
    #[serde(flatten)]
    destination: DestinationPin,
    forked_from_digest: Option<String>,
    forked_from_release_id: Option<String>,
    #[serde(default)]
    provenance: serde_json::Value,
}

async fn publish_component(
    State(state): State<Arc<CloudState>>,
    headers: HeaderMap,
    Json(req): Json<PublishComponentReq>,
) -> Result<(StatusCode, Json<serde_json::Value>), CloudError> {
    let principal = require_auth(&state, &headers)?;
    if principal.org_slug != req.org_slug {
        return Err(CloudError::Forbidden(
            "cannot publish into another tenant org".into(),
        ));
    }
    if !principal.has_scope("write") {
        return Err(CloudError::Forbidden("token lacks 'write' scope".into()));
    }
    validate_wit_world(&req.wit_world)?;
    let bytes = BASE64
        .decode(req.wasm_base64.trim())
        .map_err(|e| CloudError::BadRequest(format!("invalid wasm_base64: {e}")))?;
    validate_wasm_artifact(&bytes)?;
    req.destination.validate(&bytes)?;
    let actual_digest = sha256_hex(&bytes);
    if let Some(ref expected) = req.expected_sha256
        && expected.to_lowercase() != actual_digest
    {
        state.db.record_audit(
            Some(&principal.org_id),
            &principal.token_id,
            "component.publish",
            &actual_digest,
            "rejected:tampered",
        );
        return Err(CloudError::Integrity(format!(
            "tampered artifact rejected: expected sha256 {expected}, actual {actual_digest}"
        )));
    }
    let project = state
        .db
        .get_project_by_slug(&principal.org_id, &req.project_slug)?;
    req.destination.check(&project)?;
    let parent = if let Some(digest) = req.forked_from_digest.as_deref() {
        validate_digest(digest)?;
        if !principal.has_scope("read") {
            return Err(CloudError::Forbidden("token lacks 'read' scope".into()));
        }
        let source = state.db.parent_release(
            &principal.org_id,
            digest,
            req.forked_from_release_id.as_deref(),
        )?;
        check_visibility(&source.visibility, &project.visibility)?;
        Some(source.release_id)
    } else if req.forked_from_release_id.is_some() {
        return Err(CloudError::BadRequest(
            "parent release requires forked_from_digest".into(),
        ));
    } else {
        None
    };
    let stored_digest = state.blobs.put(&bytes)?;
    let (component, seq) = state.db.publish_record(
        PublishInput {
            org_id: &principal.org_id,
            project_id: &project.id,
            digest: &stored_digest,
            name: &req.name,
            version: &req.version,
            wit_world: &req.wit_world,
            wit_source: &req.wit_source,
            requested_capabilities: &req.requested_capabilities,
            visibility: &project.visibility,
            size_bytes: bytes.len() as u64,
            forked_from_digest: req.forked_from_digest.as_deref(),
            forked_from_release_id: parent.as_deref(),
            provenance: &req.provenance,
        },
        Some(&principal.token_id),
        req.destination.create_only,
    )?;
    state.db.record_audit(
        Some(&principal.org_id),
        &principal.token_id,
        "component.publish",
        &stored_digest,
        "ok",
    );
    Ok((
        StatusCode::CREATED,
        Json(serde_json::json!({
            "component": component,
            "truth_event_seq": seq,
        })),
    ))
}

#[derive(Deserialize)]
struct ListComponentsQuery {
    q: Option<String>,
    org: Option<String>,
    project: Option<String>,
}

async fn list_components(
    State(state): State<Arc<CloudState>>,
    headers: HeaderMap,
    Query(query): Query<ListComponentsQuery>,
) -> Result<Json<serde_json::Value>, CloudError> {
    let principal = optional_auth(&state, &headers)?;
    let components = state.db.list_components(
        principal.as_ref().map(|p| p.org_id.as_str()),
        query.q.as_deref(),
        query.org.as_deref(),
        query.project.as_deref(),
    )?;
    Ok(Json(serde_json::json!({ "components": components })))
}

#[derive(Deserialize)]
struct ReleaseQuery {
    release_id: Option<String>,
}

async fn get_component(
    Query(query): Query<ReleaseQuery>,
    State(state): State<Arc<CloudState>>,
    headers: HeaderMap,
    Path(digest): Path<String>,
) -> Result<Json<serde_json::Value>, CloudError> {
    validate_digest(&digest)?;
    let principal = optional_auth(&state, &headers)?;
    let caller_org = principal.as_ref().map(|p| p.org_id.as_str());
    let component =
        state
            .db
            .get_release_authorized(caller_org, &digest, query.release_id.as_deref())?;
    let lineage = state.db.release_lineage(caller_org, component.clone())?;
    Ok(Json(serde_json::json!({
        "component": component,
        "lineage": lineage,
    })))
}

#[derive(Deserialize)]
struct WithdrawReq {
    expected_project_id: String,
}

async fn withdraw_component(
    State(state): State<Arc<CloudState>>,
    headers: HeaderMap,
    Path(digest): Path<String>,
    Query(query): Query<ReleaseQuery>,
    Json(req): Json<WithdrawReq>,
) -> Result<Json<serde_json::Value>, CloudError> {
    validate_digest(&digest)?;
    let principal = require_auth(&state, &headers)?;
    if !principal.has_scope("read") || !principal.has_scope("withdraw") {
        return Err(CloudError::Forbidden(
            "private withdrawal requires read and withdraw".into(),
        ));
    }
    let id = query
        .release_id
        .ok_or_else(|| CloudError::BadRequest("pin release_id".into()))?;
    let release = state
        .db
        .get_release_authorized(Some(&principal.org_id), &digest, Some(&id))?;
    if release.org_id != principal.org_id
        || release.visibility != "private"
        || release.project_id != req.expected_project_id
    {
        return Err(CloudError::Forbidden("private project mismatch".into()));
    }
    let seq = state.db.withdraw(&release, &principal.token_id)?;
    state.db.record_audit(
        Some(&principal.org_id),
        &principal.token_id,
        "component.withdraw",
        &id,
        "ok",
    );
    Ok(Json(
        serde_json::json!({"withdrawn": id, "truth_event_seq": seq}),
    ))
}

async fn get_blob(
    State(state): State<Arc<CloudState>>,
    headers: HeaderMap,
    Path(digest): Path<String>,
) -> Result<Response, CloudError> {
    validate_digest(&digest)?;
    let principal = optional_auth(&state, &headers)?;
    let caller_org = principal.as_ref().map(|p| p.org_id.as_str());
    // Enforce strict tenant authorization even for known digests!
    let _component = state.db.get_component_authorized(caller_org, &digest)?;
    let bytes = state.blobs.get(&digest)?;
    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "application/wasm"),
            (
                header::HeaderName::from_static("x-loop-sha256"),
                digest.as_str(),
            ),
        ],
        bytes,
    )
        .into_response())
}

#[derive(Deserialize)]
struct ForkComponentReq {
    #[serde(flatten)]
    destination: DestinationPin,
    target_org_slug: String,
    target_project_slug: String,
    new_name: Option<String>,
    new_version: Option<String>,
}

fn check_visibility(source: &str, target: &str) -> Result<(), CloudError> {
    if source == "private" && target == "public" {
        return Err(CloudError::Forbidden(
            "a private fork requires a private project".into(),
        ));
    }
    Ok(())
}

async fn fork_component(
    Query(query): Query<ReleaseQuery>,
    State(state): State<Arc<CloudState>>,
    headers: HeaderMap,
    Path(digest): Path<String>,
    Json(req): Json<ForkComponentReq>,
) -> Result<(StatusCode, Json<serde_json::Value>), CloudError> {
    validate_digest(&digest)?;
    let principal = require_auth(&state, &headers)?;
    if principal.org_slug != req.target_org_slug {
        return Err(CloudError::Forbidden("cannot fork into another org".into()));
    }
    if !principal.has_scope("write") {
        return Err(CloudError::Forbidden("token lacks 'write' scope".into()));
    }
    if !principal.has_scope("read") {
        return Err(CloudError::Forbidden("token lacks 'read' scope".into()));
    }
    let source =
        state
            .db
            .parent_release(&principal.org_id, &digest, query.release_id.as_deref())?;
    let target_project = state
        .db
        .get_project_by_slug(&principal.org_id, &req.target_project_slug)?;
    req.destination.check(&target_project)?;
    check_visibility(&source.visibility, &target_project.visibility)?;
    let bytes = state.blobs.get(&digest)?;
    req.destination.validate(&bytes)?;
    let name = req
        .new_name
        .unwrap_or_else(|| format!("{}-fork", source.name));
    let version = req
        .new_version
        .unwrap_or_else(|| format!("{}-fork", source.version));
    let provenance = serde_json::json!({
        "forked_from": source.digest,
        "source_org_id": source.org_id,
        "source_project_id": source.project_id,
        "source_org": source.org_slug,
        "source_project": source.project_slug,
    });
    let (component, seq) = state.db.publish_record(
        PublishInput {
            org_id: &principal.org_id,
            project_id: &target_project.id,
            digest: &source.digest,
            name: &name,
            version: &version,
            wit_world: &source.wit_world,
            wit_source: &source.wit_source,
            requested_capabilities: &source.requested_capabilities,
            visibility: &target_project.visibility,
            size_bytes: bytes.len() as u64,
            forked_from_digest: Some(&source.digest),
            forked_from_release_id: Some(&source.release_id),
            provenance: &provenance,
        },
        Some(&principal.token_id),
        req.destination.create_only,
    )?;
    state.db.record_audit(
        Some(&principal.org_id),
        &principal.token_id,
        "component.fork",
        &component.release_id,
        "ok",
    );
    Ok((
        StatusCode::CREATED,
        Json(serde_json::json!({
            "component": component,
            "truth_event_seq": seq,
        })),
    ))
}

#[derive(Deserialize)]
struct CreateBuildReq {
    org_slug: String,
    project_slug: String,
    idempotency_key: String,
    source_name: String,
    wit_world: String,
    #[serde(default)]
    wasm_base64: Option<String>,
    #[serde(default)]
    requested_capabilities: Vec<String>,
    fuel_limit: Option<u64>,
    memory_limit_bytes: Option<u64>,
}

async fn create_build(
    State(state): State<Arc<CloudState>>,
    headers: HeaderMap,
    Json(req): Json<CreateBuildReq>,
) -> Result<(StatusCode, Json<serde_json::Value>), CloudError> {
    let principal = require_auth(&state, &headers)?;
    if principal.org_slug != req.org_slug {
        return Err(CloudError::Forbidden("cannot build in another org".into()));
    }
    if !principal.has_scope("build") {
        return Err(CloudError::Forbidden("token lacks 'build' scope".into()));
    }
    if req.wasm_base64.is_some() && !principal.has_scope("write") {
        return Err(CloudError::Forbidden(
            "artifact publication requires 'write' scope".into(),
        ));
    }
    validate_wit_world(&req.wit_world)?;
    let project = state
        .db
        .get_project_by_slug(&principal.org_id, &req.project_slug)?;
    let fuel = req.fuel_limit.unwrap_or(DEFAULT_FUEL_LIMIT).min(5_000_000);
    let mem = req
        .memory_limit_bytes
        .unwrap_or(DEFAULT_MEMORY_LIMIT_BYTES)
        .min(64 * 1024 * 1024);

    let bytes = req
        .wasm_base64
        .as_deref()
        .map(|b64| {
            BASE64
                .decode(b64.trim())
                .map_err(|e| CloudError::BadRequest(format!("invalid wasm_base64: {e}")))
        })
        .transpose()?;
    let input = Submission {
        principal: &principal,
        project: &project,
        key: &req.idempotency_key,
        source: &req.source_name,
        world: &req.wit_world,
        capabilities: &req.requested_capabilities,
        fuel,
        memory: mem,
        bytes: bytes.as_deref(),
    };
    let (job, created, lease) = state.db.submit(&input)?;
    let result = match lease {
        Some(worker) => worker.run(&state.db, state.blobs.as_ref())?,
        None => job,
    };
    Ok((
        if created {
            StatusCode::CREATED
        } else {
            StatusCode::OK
        },
        Json(serde_json::json!({"job":result,"idempotent_hit":!created})),
    ))
}

async fn list_builds(
    State(state): State<Arc<CloudState>>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, CloudError> {
    let principal = require_auth(&state, &headers)?;
    if !principal.has_scope("read") && !principal.has_scope("build") {
        return Err(CloudError::Forbidden(
            "job access requires 'read' or 'build' scope".into(),
        ));
    }
    let jobs = state.db.list_build_jobs(&principal.org_id)?;
    Ok(Json(serde_json::json!({ "jobs": jobs })))
}

async fn get_build(
    State(state): State<Arc<CloudState>>,
    headers: HeaderMap,
    Path(job_id): Path<String>,
) -> Result<Json<serde_json::Value>, CloudError> {
    let principal = require_auth(&state, &headers)?;
    if !principal.has_scope("read") && !principal.has_scope("build") {
        return Err(CloudError::Forbidden(
            "job access requires 'read' or 'build' scope".into(),
        ));
    }
    let job = state.db.get_build_job(&principal.org_id, &job_id)?;
    Ok(Json(serde_json::json!({ "job": job })))
}

async fn cancel_build(
    State(state): State<Arc<CloudState>>,
    headers: HeaderMap,
    Path(job_id): Path<String>,
) -> Result<Json<serde_json::Value>, CloudError> {
    let principal = require_auth(&state, &headers)?;
    if !principal.has_scope("build") {
        return Err(CloudError::Forbidden("token lacks 'build' scope".into()));
    }
    let job = state.db.cancel_build_job(&principal.org_id, &job_id)?;
    Ok(Json(serde_json::json!({ "job": job })))
}

async fn preview_component(
    Query(query): Query<ReleaseQuery>,
    State(state): State<Arc<CloudState>>,
    headers: HeaderMap,
    Json(req): Json<PreviewRequest>,
) -> Result<Json<serde_json::Value>, CloudError> {
    validate_digest(&req.digest)?;
    let principal = optional_auth(&state, &headers)?;
    let caller_org = principal.as_ref().map(|p| p.org_id.as_str());
    let component =
        state
            .db
            .get_release_authorized(caller_org, &req.digest, query.release_id.as_deref())?;
    let bytes = state.blobs.get(&req.digest)?;
    let result = run_sandbox_preview(
        &req.digest,
        &bytes,
        &component.requested_capabilities,
        &req.granted_capabilities,
        &req.input_json,
        req.fuel_limit,
    )?;
    let mut receipt =
        serde_json::to_value(result).map_err(|e| CloudError::Internal(e.to_string()))?;
    receipt["release_id"] = serde_json::json!(component.release_id);
    Ok(Json(receipt))
}

async fn github_webhook(
    State(state): State<Arc<CloudState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<serde_json::Value>, CloudError> {
    let Some(ref secret) = state.config.github_webhook_secret else {
        return Err(CloudError::Forbidden(
            "GitHub webhook secret not configured".into(),
        ));
    };
    let sig_header = headers
        .get("x-hub-signature-256")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| CloudError::Unauthorized("missing X-Hub-Signature-256".into()))?;
    let provided_hex = sig_header
        .strip_prefix("sha256=")
        .ok_or_else(|| CloudError::Unauthorized("malformed X-Hub-Signature-256".into()))?;
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes())
        .map_err(|e| CloudError::Internal(e.to_string()))?;
    mac.update(&body);
    let expected_hex = hex::encode(mac.finalize().into_bytes());
    if !constant_time_eq(expected_hex.as_bytes(), provided_hex.as_bytes()) {
        return Err(CloudError::Unauthorized("invalid webhook signature".into()));
    }
    let delivery_id = headers
        .get("x-github-delivery")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("unknown");
    let event_type = headers
        .get("x-github-event")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("ping");
    let payload_hash = sha256_hex(&body);
    let fresh = state
        .db
        .record_webhook_delivery(delivery_id, event_type, &payload_hash)?;
    Ok(Json(serde_json::json!({
        "accepted": true,
        "deduplicated": !fresh,
        "delivery_id": delivery_id,
        "event": event_type,
    })))
}

#[derive(Deserialize)]
struct ExportReq {
    org_slug: String,
}

async fn export_org(
    State(state): State<Arc<CloudState>>,
    headers: HeaderMap,
    Json(req): Json<ExportReq>,
) -> Result<Json<CloudExportBundle>, CloudError> {
    let principal = require_auth(&state, &headers)?;
    if principal.org_slug != req.org_slug {
        return Err(CloudError::Forbidden("cannot export another org".into()));
    }
    if !principal.has_scope("export") {
        return Err(CloudError::Forbidden("token lacks 'export' scope".into()));
    }
    let mut bundle = state.db.snapshot(&principal.org_id)?;
    let mut seen = std::collections::BTreeSet::new();
    let started = std::time::Instant::now();
    for c in &bundle.components {
        if seen.insert(&c.digest) {
            if state.db.is_managed() && started.elapsed().as_secs() >= 30 {
                return Err(CloudError::Internal(
                    "portable export deadline exceeded".into(),
                ));
            }
            let raw = state.blobs.get(&c.digest)?;
            if raw.len() as u64 != c.size_bytes {
                return Err(CloudError::Integrity(
                    "artifact size differs from release".into(),
                ));
            }
            bundle.blobs.push(ExportedBlob {
                digest: c.digest.clone(),
                bytes_base64: BASE64.encode(&raw),
            });
        }
    }
    let canonical =
        serde_json::to_string(&bundle).map_err(|e| CloudError::Internal(e.to_string()))?;
    // Keep room for the checksum and import request envelope under Axum's
    // default 2 MiB JSON body limit.
    if state.db.is_managed() && canonical.len() + 256 > 2 * 1024 * 1024 {
        return Err(CloudError::BadRequest(
            "portable export exceeds import limit".into(),
        ));
    }
    bundle.bundle_sha256 = sha256_hex(canonical.as_bytes());
    Ok(Json(bundle))
}

#[derive(Deserialize)]
struct ImportReq {
    bundle: CloudExportBundle,
    #[serde(default)]
    issue_admin_token: Option<RestoreAdmin>,
}

// A tagged object in the existing boolean slot fails closed on older servers.
#[derive(Deserialize)]
#[serde(untagged)]
enum RestoreAdmin {
    Server(bool),
    Prepared { sha256: String },
}

async fn import_org(
    State(state): State<Arc<CloudState>>,
    headers: HeaderMap,
    Json(req): Json<ImportReq>,
) -> Result<Json<serde_json::Value>, CloudError> {
    if !check_admin_token(&state, &headers) {
        state
            .db
            .record_audit(None, "anonymous", "org.restore", "-", "denied");
        return Err(CloudError::Forbidden(
            "restore requires destination X-Loop-Admin-Token".into(),
        ));
    }
    let mut bundle = req.bundle;
    let claimed = std::mem::take(&mut bundle.bundle_sha256);
    let canonical = serde_json::to_vec(&bundle).map_err(|e| CloudError::Internal(e.to_string()))?;
    if claimed != sha256_hex(&canonical) {
        return Err(CloudError::Integrity(
            "export bundle checksum mismatch".into(),
        ));
    }
    let (token, hash) = match req.issue_admin_token {
        Some(RestoreAdmin::Server(true)) => {
            let secret = crate::db::new_api_token()?;
            let hash = sha256_hex(secret.as_bytes());
            (Some(secret), Some(hash))
        }
        Some(RestoreAdmin::Prepared { sha256 }) => {
            validate_digest(&sha256)
                .map_err(|_| CloudError::BadRequest("invalid recovery digest".into()))?;
            (None, Some(sha256.to_ascii_lowercase()))
        }
        _ => (None, None),
    };
    state
        .db
        .restore(&bundle, state.blobs.as_ref(), hash.as_deref())
        .inspect_err(|_| {
            state
                .db
                .record_audit(None, "operator", "org.restore", &claimed, "rejected");
        })?;
    state.db.record_audit(
        Some(&bundle.org.id),
        "operator",
        "org.restore",
        &claimed,
        "ok",
    );
    let mut receipt = serde_json::json!({
        "imported_org": bundle.org.slug,
        "imported_components": bundle.components.len(),
        "imported_blobs": bundle.blobs.len(),
        "imported_events": bundle.truth_events.len(),
    });
    if let Some(token) = token {
        receipt["token"] = token.into();
    }
    Ok(Json(receipt))
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}
