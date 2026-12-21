use super::*;
use crate::{CloudService, blob::sha256_hex, db::PublishInput};
use axum::body::{Body, to_bytes};
use serde_json::{Value, json};
use std::fs;
use tower::ServiceExt;

const LIST: &str = "/api/v1/featured";
const SITE: &str = "https://market.example.org";

fn empty() -> (tempfile::TempDir, Arc<CloudState>, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let menu = dir.path().join("menu.json");
    fs::write(&menu, r#"{"schema":1,"entries":[]}"#).unwrap();
    let service = CloudService::open(CloudConfig::local_default(dir.path())).unwrap();
    (dir, service.state, menu)
}

#[test]
fn reader_refuses_local_storage_without_creating_it() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("not-created");
    let config = CloudConfig::local_default(&path);
    assert!(CloudService::open_for(config, RegistryAccess::ReadOnly).is_err());
    assert!(!path.exists());
}

#[test]
fn literal_loopback_and_one_canonical_https_origin_only() {
    for addr in ["0.0.0.0:80", "[::]:80", "localhost:80", "192.0.2.1:80"] {
        assert!(bind_address(addr).is_err());
    }
    assert!(bind_address("127.0.0.1:0").is_ok());
    for bad in [
        "*",
        "null",
        "http://example.org",
        "https://a@b",
        "https://example.org/",
        "https://example.org?q",
        "https://a,https://b",
    ] {
        assert!(origin(bad).is_err(), "{bad}");
    }
    assert_eq!(origin(SITE).unwrap(), SITE);
}

#[tokio::test]
async fn no_other_routes_methods_identity_or_ambient_cors() {
    let (_dir, state, menu) = empty();
    let app = router(state.clone(), menu.clone(), Some(origin(SITE).unwrap())).unwrap();
    let anonymous = router(state, menu, None).unwrap();
    let get = |path: &str| Request::get(path).body(Body::empty()).unwrap();
    for path in [
        "/",
        "/dashboard",
        "/healthz",
        "/api/v1/orgs",
        "/api/v1/builds",
        "/api/v1/components",
        "/api/v1/blobs/known",
        "/api/v1/export",
        "/api/v1/tokens",
        "/api/v1/preview",
        "/api/v1/compilations",
        "/api/v1/featured?token=x",
    ] {
        let res = app.clone().oneshot(get(path)).await.unwrap();
        assert_eq!(res.status(), StatusCode::NOT_FOUND, "{path}");
        assert_eq!(res.headers()[header::CACHE_CONTROL], "no-store");
    }
    for method in [
        Method::POST,
        Method::PUT,
        Method::HEAD,
        Method::OPTIONS,
        Method::DELETE,
    ] {
        let mut request = get(LIST);
        *request.method_mut() = method;
        assert_eq!(
            app.clone().oneshot(request).await.unwrap().status(),
            StatusCode::NOT_FOUND
        );
    }
    for (name, value) in [
        ("origin", "https://other.example"),
        ("authorization", "Bearer ignored"),
        ("cookie", "ambient"),
        ("x-loop-admin-token", "ignored"),
        ("transfer-encoding", "chunked"),
        ("content-length", "1"),
    ] {
        let request = Request::get(LIST)
            .header(name, value)
            .body(Body::empty())
            .unwrap();
        let res = app.clone().oneshot(request).await.unwrap();
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
        assert!(
            !res.headers()
                .contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN)
        );
    }
    let browser = || {
        Request::get(LIST)
            .header("origin", SITE)
            .body(Body::empty())
            .unwrap()
    };
    assert_eq!(
        anonymous.clone().oneshot(browser()).await.unwrap().status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        anonymous.oneshot(get(LIST)).await.unwrap().status(),
        StatusCode::OK
    );
    let mut duplicate = browser();
    duplicate
        .headers_mut()
        .append(header::ORIGIN, HeaderValue::from_static(SITE));
    assert_eq!(
        app.clone().oneshot(duplicate).await.unwrap().status(),
        StatusCode::NOT_FOUND
    );
    let res = app.oneshot(browser()).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(res.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], SITE);
    assert!(
        !res.headers()
            .contains_key(header::ACCESS_CONTROL_ALLOW_CREDENTIALS)
    );
}

#[tokio::test]
async fn equal_bytes_do_not_select_a_private_release_or_survive_withdrawal() {
    let (_dir, state, menu) = empty();
    let app = router(state.clone(), menu.clone(), None).unwrap();
    let bytes = b"\0asm\x0d\0\x01\0";
    let digest = state.blobs.put(bytes).unwrap();
    let source = "(component)";
    let provenance = json!({"target":"component", "source_sha256":sha256_hex(source.as_bytes()),"license":"MIT","revision":"c".repeat(40)});
    let publish = |slug: &str, visibility: &str| {
        let (org, _, _) = state.db.create_org(slug, slug).unwrap();
        let project = state
            .db
            .create_project(&org.id, slug, "tools", visibility, "")
            .unwrap();
        let (record, _) = state
            .db
            .publish_component(PublishInput {
                org_id: &org.id,
                project_id: &project.id,
                digest: &digest,
                name: "tool",
                version: "1",
                wit_world: "test:tools/world",
                wit_source: "",
                requested_capabilities: &[],
                visibility,
                size_bytes: bytes.len() as u64,
                forked_from_release_id: None,
                forked_from_digest: None,
                provenance: &provenance,
            })
            .unwrap();
        let mut choice = provenance.clone();
        choice["source"] = json!(source);
        choice["digest"] = json!(digest);
        choice["release_id"] = json!(record.release_id);
        choice
    };
    let public = publish("listed", "public");
    let private = publish("hidden", "private");
    let detail = |choice: &Value| {
        Request::get(format!("{LIST}/{}", choice["release_id"].as_str().unwrap()))
            .body(Body::empty())
            .unwrap()
    };
    let select = |entries: Value| {
        fs::write(&menu, json!({"schema":1,"entries":entries}).to_string()).unwrap()
    };
    select(json!([public, private]));
    let res = app
        .clone()
        .oneshot(Request::get(LIST).body(Body::empty()).unwrap())
        .await
        .unwrap();
    let list: Value =
        serde_json::from_slice(&to_bytes(res.into_body(), 8192).await.unwrap()).unwrap();
    assert_eq!(list["entries"].as_array().unwrap().len(), 1);
    assert_eq!(list["entries"][0]["release_id"], public["release_id"]);
    assert_eq!(
        app.clone()
            .oneshot(detail(&private))
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        app.clone().oneshot(detail(&public)).await.unwrap().status(),
        StatusCode::OK
    );
    let mut changed = public.clone();
    changed["source"] = json!("altered");
    select(json!([changed]));
    assert_eq!(
        app.clone().oneshot(detail(&public)).await.unwrap().status(),
        StatusCode::NOT_FOUND
    );
    select(json!([]));
    assert_eq!(
        app.oneshot(detail(&public)).await.unwrap().status(),
        StatusCode::NOT_FOUND
    );
}
