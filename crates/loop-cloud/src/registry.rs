//! Curated ingress is a separate process. It never constructs the development router.
use crate::{
    CloudService,
    api::{CloudState, featured},
    db::RegistryAccess,
    types::{CloudConfig, CloudError},
};
use axum::{
    Router,
    extract::Request,
    http::{HeaderValue, Method, StatusCode, header},
    middleware::{Next, from_fn},
    response::{IntoResponse, Response},
};
use hyper::server::conn::http1;
use hyper_util::{rt::TokioIo, service::TowerToHyperService};
use std::{net::SocketAddr, path::PathBuf, sync::Arc, time::Duration};
use tokio::{net::TcpListener, sync::Semaphore};

#[cfg(test)]
mod tests;

type Result<T> = std::result::Result<T, CloudError>;

fn invalid() -> CloudError {
    CloudError::BadRequest("invalid read-only registry configuration".into())
}

fn origin(input: &str) -> Result<HeaderValue> {
    let url = url::Url::parse(input).map_err(|_| invalid())?;
    if url.scheme() != "https" || url.origin().ascii_serialization() != input {
        return Err(invalid());
    }
    HeaderValue::from_str(input).map_err(|_| invalid())
}

fn bind_address(value: &str) -> Result<SocketAddr> {
    value
        .parse::<SocketAddr>()
        .ok()
        .filter(|a| a.ip().is_loopback())
        .ok_or_else(invalid)
}

// No preflight, ambient identity, request bodies or implicit HEAD handling. Do not
// rely on CORS for authorization: native clients can always omit Origin.
async fn admit(request: Request, next: Next, allowed: Option<HeaderValue>) -> Response {
    let headers = request.headers();
    let mut origins = headers.get_all(header::ORIGIN).iter();
    let given = origins.next();
    let cors = given.is_some() && given == allowed.as_ref() && origins.next().is_none();
    let mut response = if request.method() != Method::GET
        || request.uri().query().is_some()
        || request.uri().authority().is_some()
        || request.uri().path().len() > 128
        || request.uri().path().contains('%')
        || hyper::body::Body::size_hint(request.body()).exact() != Some(0)
        || headers.contains_key(header::TRANSFER_ENCODING)
        || headers
            .get_all(header::CONTENT_LENGTH)
            .iter()
            .any(|v| v != "0")
        || headers.contains_key(header::AUTHORIZATION)
        || headers.contains_key(header::COOKIE)
        || headers.contains_key("x-loop-admin-token")
        || (given.is_some() && !cors)
    {
        StatusCode::NOT_FOUND.into_response()
    } else {
        next.run(request).await
    };
    let cors = cors && response.status().is_success();
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(header::VARY, HeaderValue::from_static("Origin"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    if let Some(value) = allowed.filter(|_| cors) {
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, value);
    }
    response
}

fn router(state: Arc<CloudState>, file: PathBuf, allowed: Option<HeaderValue>) -> Result<Router> {
    Ok(featured::read_routes(file)?
        .with_state(state)
        .layer(from_fn(move |req, next| admit(req, next, allowed.clone()))))
}

/// Serve only anonymous curated GETs. Requires existing, matching managed stores,
/// a read-only PostgreSQL role and bucket read access. Stop the writer first. No
/// bootstrap, configuration arguments or public bind. Dropping the listener ends
/// admission; in-flight requests are bounded by the connection and storage limits.
pub async fn serve_registry() -> Result<()> {
    use std::env::{var, var_os};
    if [
        "LOOP_CLOUD_ADMIN_TOKEN",
        "LOOP_CLOUD_GITHUB_WEBHOOK_SECRET",
        "LOOP_CLOUD_REHEARSAL_WORKERS",
        "LOOP_CLOUD_FEATURED_FILE",
        "LOOP_CLOUD_BIND",
    ]
    .iter()
    .any(|key| var_os(key).is_some())
    {
        return Err(invalid());
    }
    let required = |key| var(key).map_err(|_| invalid());
    let bind = bind_address(&required("LOOP_REGISTRY_BIND")?)?;
    let menu = PathBuf::from(required("LOOP_REGISTRY_MENU")?);
    let allowed = var_os("LOOP_REGISTRY_ORIGIN")
        .map(|v| origin(v.to_str().ok_or_else(invalid)?))
        .transpose()?;
    let mut config = CloudConfig::local_default(PathBuf::new()).with_storage(
        Some(required("LOOP_CLOUD_DB_URL")?),
        Some(required("LOOP_CLOUD_BLOB_STORE")?),
    )?;
    config.bind_addr = bind.to_string();
    config.allow_open_signup = false;
    let reader = CloudService::open_for(config, RegistryAccess::ReadOnly)?;
    let app = router(reader.state.clone(), menu, allowed)?;
    let listener = TcpListener::bind(bind).await.map_err(|_| invalid())?;
    eprintln!(
        "Loop Registry listening on http://{}",
        listener.local_addr().map_err(|_| invalid())?
    );
    tokio::select! {
        result = serve(listener, app) => result,
        _ = reader.state.db.wait_for_disconnect() => Err(CloudError::Internal("registry session lost; restart required".into())),
    }
}

async fn serve(listener: TcpListener, app: Router) -> Result<()> {
    // Acquire before accept. One HTTP/1 request per socket, including slow clients.
    // The proxy must also enforce per-client limits and never retry overloads.
    let slots = Arc::new(Semaphore::new(4));
    loop {
        let permit = slots.clone().acquire_owned().await.map_err(|_| invalid())?;
        let (stream, _) = listener
            .accept()
            .await
            .map_err(|_| CloudError::Internal("registry accept failed".into()))?;
        let service = TowerToHyperService::new(app.clone());
        tokio::spawn(async move {
            let _permit = permit;
            let connection = http1::Builder::new()
                .keep_alive(false)
                .max_headers(48)
                .max_buf_size(16384)
                .serve_connection(TokioIo::new(stream), service);
            let deadline = tokio::time::Instant::now() + Duration::from_secs(12);
            let _ = crate::remote::READ_DEADLINE
                .scope(deadline, tokio::time::timeout_at(deadline, connection))
                .await;
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}
