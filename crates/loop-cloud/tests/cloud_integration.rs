//! Hard security, tenant isolation, crash recovery, sandbox preview, and export/import tests for Loop Cloud v1.

use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use hmac::{Hmac, Mac};
use loop_cloud::CloudService;
use loop_cloud::blob::sha256_hex;
use loop_cloud::types::{CloudConfig, CloudExportBundle};
use sha2::Sha256;
use tempfile::tempdir;

/// Minimal valid Wasm module (`\0asm\x01\0\0\0`).
fn minimal_wasm_bytes(tag: u8) -> Vec<u8> {
    // Valid Wasm binary with a tiny custom section so different tags yield distinct digests.
    vec![
        0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x00, 0x02, 0x01, tag,
    ]
}

async fn send_json(
    router: &axum::Router,
    method: Method,
    uri: &str,
    bearer: Option<&str>,
    extra_header: Option<(&str, &str)>,
    body: Option<serde_json::Value>,
) -> (StatusCode, serde_json::Value) {
    use tower::ServiceExt as _;
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(tok) = bearer {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {tok}"));
    }
    if let Some((k, v)) = extra_header {
        builder = builder.header(k, v);
    }
    let req = if let Some(val) = body {
        builder
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(serde_json::to_vec(&val).unwrap()))
            .unwrap()
    } else {
        builder.body(Body::empty()).unwrap()
    };
    let resp = router.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), 10 * 1024 * 1024)
        .await
        .unwrap();
    let json = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_| serde_json::json!({ "raw": String::from_utf8_lossy(&bytes) }));
    (status, json)
}

#[tokio::test]
async fn tenant_isolation_tamper_rejection_and_dashboard_served() {
    let dir = tempdir().unwrap();
    let svc = CloudService::open(CloudConfig::local_default(dir.path())).unwrap();
    let app = svc.router();

    // 1. Dashboard & healthz
    let (st, health) = send_json(&app, Method::GET, "/healthz", None, None, None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(health["status"], "ok");

    let (st, dash) = send_json(&app, Method::GET, "/dashboard", None, None, None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(dash["raw"].as_str().unwrap().contains("loop-cloud-root"));

    // 2. Create two isolated tenants: Tenant A and Tenant B.
    let (st, org_a) = send_json(
        &app,
        Method::POST,
        "/api/v1/orgs",
        None,
        None,
        Some(serde_json::json!({ "slug": "tenant-a", "display_name": "Tenant A" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let tok_a = org_a["token"].as_str().unwrap().to_string();

    let (st, org_b) = send_json(
        &app,
        Method::POST,
        "/api/v1/orgs",
        None,
        None,
        Some(serde_json::json!({ "slug": "tenant-b", "display_name": "Tenant B" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let tok_b = org_b["token"].as_str().unwrap().to_string();

    // 3. Tampered artifact rejection (wrong expected_sha256) + invalid non-Wasm rejection.
    let wasm_a = minimal_wasm_bytes(0x41);
    let digest_a = sha256_hex(&wasm_a);
    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/components",
        Some(&tok_a),
        None,
        Some(serde_json::json!({
            "org_slug": "tenant-a",
            "project_slug": "default",
            "name": "secret-widget",
            "version": "0.1.0",
            "wit_world": "loop:demo/widget@0.1.0",
            "requested_capabilities": ["loop:storage/kv@0.1.0"],
            "wasm_base64": BASE64.encode(&wasm_a),
            "expected_sha256": "0000000000000000000000000000000000000000000000000000000000000000"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/components",
        Some(&tok_a),
        None,
        Some(serde_json::json!({
            "org_slug": "tenant-a",
            "project_slug": "default",
            "name": "not-wasm",
            "version": "0.1.0",
            "wit_world": "loop:demo/widget@0.1.0",
            "wasm_base64": BASE64.encode(b"plain text not wasm")
        })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // 4. Tenant A publishes private component with exact SHA-256.
    let (st, pub_resp) = send_json(
        &app,
        Method::POST,
        "/api/v1/components",
        Some(&tok_a),
        None,
        Some(serde_json::json!({
            "org_slug": "tenant-a",
            "project_slug": "default",
            "name": "secret-widget",
            "version": "0.1.0",
            "wit_world": "loop:demo/widget@0.1.0",
            "requested_capabilities": ["loop:storage/kv@0.1.0"],
            "wasm_base64": BASE64.encode(&wasm_a),
            "expected_sha256": digest_a
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    assert_eq!(pub_resp["component"]["digest"], digest_a);

    // 5. Cross-tenant digest fetch DENIAL even when Tenant B knows exact digest_a!
    let (st, _) = send_json(
        &app,
        Method::GET,
        &format!("/api/v1/components/{digest_a}"),
        Some(&tok_b),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _) = send_json(
        &app,
        Method::GET,
        &format!("/api/v1/blobs/{digest_a}"),
        Some(&tok_b),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Unauthenticated fetch of private digest is also denied.
    let (st, _) = send_json(
        &app,
        Method::GET,
        &format!("/api/v1/components/{digest_a}"),
        None,
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // 6. Sandbox preview: fails closed when requested capability is not granted, succeeds when granted.
    let (st, denied_preview) = send_json(
        &app,
        Method::POST,
        "/api/v1/preview",
        Some(&tok_a),
        None,
        Some(serde_json::json!({
            "digest": digest_a,
            "granted_capabilities": [],
            "input_json": { "hello": "world" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(denied_preview["ok"], false);
    assert_eq!(
        denied_preview["denied_capabilities"][0],
        "loop:storage/kv@0.1.0"
    );

    let (st, ok_preview) = send_json(
        &app,
        Method::POST,
        "/api/v1/preview",
        Some(&tok_a),
        None,
        Some(serde_json::json!({
            "digest": digest_a,
            "granted_capabilities": ["loop:storage/kv@0.1.0"],
            "input_json": { "hello": "world" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(ok_preview["ok"], true);
}

#[tokio::test]
async fn restart_safe_build_recovery_and_export_import_roundtrip() {
    let dir_a = tempdir().unwrap();
    let wasm = minimal_wasm_bytes(0x55);
    let digest = sha256_hex(&wasm);
    let tok: String;
    let job_id: String;

    {
        let svc = CloudService::open(CloudConfig::local_default(dir_a.path())).unwrap();
        let app = svc.router();

        let (st, org) = send_json(
            &app,
            Method::POST,
            "/api/v1/orgs",
            None,
            None,
            Some(serde_json::json!({ "slug": "acme", "display_name": "Acme Corp" })),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED);
        tok = org["token"].as_str().unwrap().to_string();

        // Publish one component.
        let (st, _) = send_json(
            &app,
            Method::POST,
            "/api/v1/components",
            Some(&tok),
            None,
            Some(serde_json::json!({
                "org_slug": "acme",
                "project_slug": "default",
                "name": "core-engine",
                "version": "1.0.0",
                "wit_world": "loop:engine/sim@0.1.0",
                "wasm_base64": BASE64.encode(&wasm),
                "expected_sha256": digest
            })),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED);

        // Start a build job (left in 'running' state without wasm_base64 to simulate crash mid-build).
        let (st, build) = send_json(
            &app,
            Method::POST,
            "/api/v1/builds",
            Some(&tok),
            None,
            Some(serde_json::json!({
                "org_slug": "acme",
                "project_slug": "default",
                "idempotency_key": "build-001",
                "source_name": "core-engine",
                "wit_world": "loop:engine/sim@0.1.0"
            })),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED);
        job_id = build["job"]["id"].as_str().unwrap().to_string();
        assert_eq!(build["job"]["status"], "running");
        assert_eq!(build["job"]["lease_generation"], 1);
    }

    // Reopen Loop Cloud on the same data directory (simulating server restart).
    let svc_restarted = CloudService::open(CloudConfig::local_default(dir_a.path())).unwrap();
    let app_restarted = svc_restarted.router();

    // Verify in-flight build job was recovered with bumped lease generation.
    let (st, recovered) = send_json(
        &app_restarted,
        Method::GET,
        &format!("/api/v1/builds/{job_id}"),
        Some(&tok),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(recovered["job"]["status"], "queued");
    assert_eq!(recovered["job"]["lease_generation"], 2);

    // Stale lease 1 cannot complete the recovered job.
    assert!(
        svc_restarted
            .state
            .db
            .complete_build_job(&job_id, 1, "succeeded", Some(&digest), "stale")
            .is_err()
    );

    // Export full org bundle from Instance A.
    let (st, bundle_val) = send_json(
        &app_restarted,
        Method::POST,
        "/api/v1/export",
        Some(&tok),
        None,
        Some(serde_json::json!({ "org_slug": "acme" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let bundle: CloudExportBundle = serde_json::from_value(bundle_val.clone()).unwrap();
    assert_eq!(bundle.components.len(), 1);
    assert_eq!(bundle.blobs.len(), 1);

    // Import into a completely fresh Instance B!
    let dir_b = tempdir().unwrap();
    let mut cfg_b = CloudConfig::local_default(dir_b.path());
    cfg_b.admin_token = Some("super-admin-secret".into());
    let svc_b = CloudService::open(cfg_b).unwrap();
    let app_b = svc_b.router();

    let (st, imp) = send_json(
        &app_b,
        Method::POST,
        "/api/v1/import",
        None,
        Some(("x-loop-admin-token", "super-admin-secret")),
        Some(serde_json::json!({ "bundle": bundle_val })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(imp["imported_components"], 1);
    assert_eq!(imp["imported_blobs"], 1);

    // Verify blob integrity in Instance B!
    let restored_bytes = svc_b.state.blobs.get(&digest).unwrap();
    assert_eq!(restored_bytes, wasm);
}

#[tokio::test]
async fn github_webhook_hmac_verification_and_deduplication() {
    let dir = tempdir().unwrap();
    let mut cfg = CloudConfig::local_default(dir.path());
    cfg.github_webhook_secret = Some("gh-secret-42".into());
    let svc = CloudService::open(cfg).unwrap();
    let app = svc.router();

    let payload = br#"{"action":"push","ref":"refs/heads/main"}"#;
    let mut mac = Hmac::<Sha256>::new_from_slice(b"gh-secret-42").unwrap();
    mac.update(payload);
    let sig = format!("sha256={}", hex::encode(mac.finalize().into_bytes()));

    use tower::ServiceExt as _;
    // Valid signed webhook succeeds.
    let req1 = Request::builder()
        .method(Method::POST)
        .uri("/api/v1/webhooks/github")
        .header("x-hub-signature-256", &sig)
        .header("x-github-delivery", "deliv-1")
        .header("x-github-event", "push")
        .body(Body::from(payload.to_vec()))
        .unwrap();
    let resp1 = app.clone().oneshot(req1).await.unwrap();
    assert_eq!(resp1.status(), StatusCode::OK);

    // Replay of same delivery_id is deduplicated.
    let req2 = Request::builder()
        .method(Method::POST)
        .uri("/api/v1/webhooks/github")
        .header("x-hub-signature-256", &sig)
        .header("x-github-delivery", "deliv-1")
        .header("x-github-event", "push")
        .body(Body::from(payload.to_vec()))
        .unwrap();
    let resp2 = app.clone().oneshot(req2).await.unwrap();
    assert_eq!(resp2.status(), StatusCode::OK);
    let body2: serde_json::Value = serde_json::from_slice(
        &axum::body::to_bytes(resp2.into_body(), 1024 * 64)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(body2["deduplicated"], true);

    // Forged signature is rejected with 401.
    let req3 = Request::builder()
        .method(Method::POST)
        .uri("/api/v1/webhooks/github")
        .header("x-hub-signature-256", "sha256=deadbeef")
        .header("x-github-delivery", "deliv-2")
        .body(Body::from(payload.to_vec()))
        .unwrap();
    let resp3 = app.clone().oneshot(req3).await.unwrap();
    assert_eq!(resp3.status(), StatusCode::UNAUTHORIZED);
}
