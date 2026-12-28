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

#[test]
fn preview_distinguishes_execution_from_output_and_enforces_fuel() {
    let bytes = wat::parse_str(include_str!("echo.wat")).unwrap();
    let digest = sha256_hex(&bytes);
    let input = serde_json::json!({"outcome": "denied", "ok": false});
    let run = |limit| {
        let result = loop_cloud::executor::run_sandbox_preview(
            &digest,
            &bytes,
            &[],
            &[],
            &input,
            Some(limit),
        )
        .unwrap();
        serde_json::to_value(result).unwrap()
    };
    let executed = run(1000);
    assert_eq!(executed["outcome"], "executed");
    assert_eq!(executed["output"], input);
    assert!((1..1000).contains(&executed["fuel_used"].as_u64().unwrap()));
    let trapped = run(1);
    assert_eq!(trapped["outcome"], "failed");
    assert_eq!(trapped["ok"], false);
    assert_eq!(trapped["output"]["error"], "E_SANDBOX_TRAP");
    assert_eq!(run(1000), executed);
}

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
    assert_eq!(denied_preview["outcome"], "denied");
    assert_eq!(denied_preview["fuel_used"], 0);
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
    assert_eq!(ok_preview["outcome"], "inspection_only");
    assert_eq!(ok_preview["fuel_used"], 0);
    assert!(ok_preview["release_id"].is_string());
}

#[tokio::test]
async fn build_visibility_and_publication_require_independent_grants() {
    let dir = tempdir().unwrap();
    let svc = CloudService::open(CloudConfig::local_default(dir.path())).unwrap();
    let app = svc.router();
    let (org, _, _) = svc.state.db.create_org("private", "Private").unwrap();
    let db = &svc.state.db;
    let (_, builder) = db
        .create_token(&org.id, "builder", &["build".into()])
        .unwrap();
    let body = serde_json::json!({"org_slug":"private", "project_slug":"default", "source_name":"secret", "idempotency_key":"one", "wit_world":"sample", "wasm_base64": BASE64.encode(minimal_wasm_bytes(b'B'))});
    let (status, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/builds",
        Some(&builder),
        None,
        Some(body),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(db.list_build_jobs(&org.id).unwrap().is_empty());
    assert!(db.list_truth_events(&org.id).unwrap().is_empty());
    for scopes in [vec![], vec!["write".into()]] {
        let (_, token) = db.create_token(&org.id, "restricted", &scopes).unwrap();
        for path in ["/api/v1/builds", "/api/v1/builds/unknown"] {
            assert_eq!(
                send_json(&app, Method::GET, path, Some(&token), None, None)
                    .await
                    .0,
                StatusCode::FORBIDDEN
            );
        }
    }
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

        // Metadata-only submissions have no work to lease.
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
        assert_eq!(build["job"]["status"], "queued");
        assert_eq!(build["job"]["lease_generation"], 0);
    }

    // Reopen Loop Cloud on the same data directory (simulating server restart).
    let svc_restarted = CloudService::open(CloudConfig::local_default(dir_a.path())).unwrap();
    let app_restarted = svc_restarted.router();

    // Opening the API must not acquire or reclaim work.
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
    assert_eq!(recovered["job"]["lease_generation"], 0);
    let canceled = svc_restarted
        .state
        .db
        .cancel_build_job(recovered["job"]["org_id"].as_str().unwrap(), &job_id)
        .unwrap();
    assert_eq!(canceled.status, "canceled");
    assert!(canceled.artifact_digest.is_none());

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

#[test]
fn legacy_active_attempts_are_never_reissued_and_terminal_results_survive() {
    let dir = tempdir().unwrap();
    let conn = rusqlite::Connection::open(dir.path().join("cloud.sqlite")).unwrap();
    conn.execute_batch(include_str!("../migrations/sqlite/001_initial.sql"))
        .unwrap();
    conn.execute_batch(include_str!("../migrations/sqlite/002_releases.sql"))
        .unwrap();
    conn.execute_batch(
        "INSERT INTO orgs VALUES('alpha', 'org-a', 'Alpha', 10);
        INSERT INTO projects VALUES('p', 'alpha', 'default', 'private', '', 10);
        INSERT INTO build_jobs VALUES
          ('a','alpha','p','first','game','world','running',4,NULL,42,256,'pending',10,10),
          ('b','alpha','p','second','game','world','succeeded',3,'digest',42,256,'ok',10,11),
          ('c','alpha','p','third','game','world','queued',2,NULL,42,256,'queued',10,10);",
    )
    .unwrap();
    drop(conn);
    for _ in 0..2 {
        let svc = CloudService::open(CloudConfig::local_default(dir.path())).unwrap();
        let db = &svc.state.db;
        for (id, expected) in [("a", 5), ("c", 3)] {
            let job = db.get_build_job("alpha", id).unwrap();
            assert_eq!(
                (job.status.as_str(), job.lease_generation),
                ("failed", expected)
            );
            assert!(job.logs.contains("unknown outcome"));
        }
        let done = db.get_build_job("alpha", "b").unwrap();
        assert_eq!(done.artifact_digest.as_deref(), Some("digest"));
        assert_eq!(
            (done.status.as_str(), done.lease_generation, done.updated_at),
            ("succeeded", 3, 11)
        );
        assert!(db.list_truth_events("alpha").unwrap().is_empty());
    }
}

#[test]
fn original_sqlite_catalog_upgrades_once_and_preserves_ownership() {
    let dir = tempdir().unwrap();
    let conn = rusqlite::Connection::open(dir.path().join("cloud.sqlite")).unwrap();
    conn.execute_batch(include_str!("../migrations/sqlite/001_initial.sql"))
        .unwrap();
    conn.execute_batch("INSERT INTO orgs VALUES('alpha', 'org-a', 'Alpha', 10);
        INSERT INTO projects VALUES('p', 'alpha', 'default', 'private', '', 10);
        INSERT INTO components VALUES('digest', 'alpha', 'p', 'item', '1', 'world', '', '[]', 'private', 8, NULL, '{}', 11);").unwrap();
    drop(conn);
    let read = || {
        let svc = CloudService::open(CloudConfig::local_default(dir.path())).unwrap();
        assert!(
            svc.state
                .db
                .get_component_authorized(None, "digest")
                .is_err()
        );
        svc.state
            .db
            .get_component_authorized(Some("alpha"), "digest")
            .unwrap()
    };
    let item = read();
    assert_eq!(item.name, "item");
    assert_eq!(item.created_at, 11);
    assert_eq!(item.release_id.len(), 32);
    assert_eq!(item, read());
}

#[tokio::test]
async fn private_signup_requires_instance_authority() {
    let dir = tempdir().unwrap();
    let mut closed = CloudConfig::local_default(dir.path());
    closed.bind_addr = "0.0.0.0:0".into();
    let svc = CloudService::open(closed.clone()).unwrap();
    assert!(!svc.state.config.allow_open_signup);
    closed.admin_token = Some(" ".into());
    assert!(CloudService::open(closed).is_err());
    let dir = tempdir().unwrap();
    let mut cfg = CloudConfig::local_default(dir.path());
    cfg.admin_token = Some("test-invitation".into());
    let app = CloudService::open(cfg).unwrap().router();
    for (key, status) in [
        (None, StatusCode::FORBIDDEN),
        (Some("wrong"), StatusCode::FORBIDDEN),
        (Some("test-invitation"), StatusCode::CREATED),
    ] {
        let (st, _) = send_json(
            &app,
            Method::POST,
            "/api/v1/orgs",
            None,
            key.map(|k| ("x-loop-admin-token", k)),
            Some(serde_json::json!({"slug":"invited", "display_name":"Invited"})),
        )
        .await;
        assert_eq!(st, status);
    }
}

fn echo_view_provenance(wat: &str) -> serde_json::Value {
    use loop_host::core::meta_graph::{
        GitIngressRef, META_GRAPH_FORMAT, NodeKind, TruthEventKind, WorkspaceGraph, WorkspaceNode,
        create_truth_event, plan_derived_view,
    };
    use loop_host::core::toolchain::bytes_digest;

    const REVISION: &str = "3a06a4b4fffa2448b2af3a30dcc9940bb6f9bb9e";
    let node = WorkspaceNode {
        id: "package:echo".into(),
        kind: NodeKind::Package,
        deps: vec![],
        files: [(
            "crates/loop-cloud/tests/echo.wat".into(),
            bytes_digest(wat.as_bytes()),
        )]
        .into(),
    };
    let graph = WorkspaceGraph {
        format: META_GRAPH_FORMAT.into(),
        workspace_id: "loop".into(),
        ingress: Some(GitIngressRef {
            revision: REVISION.into(),
            branch: None,
        }),
        nodes: [(node.id.clone(), node)].into(),
    };
    let selected = vec!["package:echo".into()];
    let head = create_truth_event(
        None,
        TruthEventKind::IngressSnapshot,
        "git-ingress",
        &graph,
        selected.clone(),
        vec![],
    )
    .unwrap();
    let view = plan_derived_view(&graph, &head, selected).unwrap();
    serde_json::json!({
        "git": graph.ingress, "derived_view": view, "publisher_token_id": "trusted-publisher"
    })
}

#[tokio::test]
async fn private_derived_view_release_survives_relabel_revocation_and_restore() {
    use serde_json::json;

    let dir = tempdir().unwrap();
    let source = CloudService::open(CloudConfig::local_default(dir.path())).unwrap();
    let app = source.router();
    let db = &source.state.db;
    let (org, _, exporter) = db.create_org("alpha", "Alpha").unwrap();
    let (token_id, publisher) = db
        .create_token(&org.id, "publisher", &["read".into(), "write".into()])
        .unwrap();
    let project = db.get_project_by_slug(&org.id, "default").unwrap();
    let target = db
        .create_project(&org.id, &org.slug, "copy", "private", "")
        .unwrap();
    // Hash the Git blob, not a Windows checkout's CRLF translation.
    let wat = include_str!("echo.wat").replace("\r\n", "\n");
    let wasm = wat::parse_str(&wat).unwrap();
    let digest = sha256_hex(&wasm);
    let mut provenance = echo_view_provenance(&wat);
    assert_eq!(
        provenance["derived_view"]["files"]["crates/loop-cloud/tests/echo.wat"],
        "sha256:00b4195b776567e981d4fcb9083d9d227823047216f241c0f0d8de0d391bc64d"
    );
    let wit = "package loop:fixture; world echo { export invoke-v1: func(request: list<u8>) -> list<u8>; }";
    provenance["wit_sha256"] = json!(sha256_hex(wit.as_bytes()));
    let mut publish = json!({
        "org_slug": org.slug, "project_slug": project.slug, "name": "echo", "version": "1.0.0",
        "wit_world": "echo", "wit_source": wit, "wasm_base64": BASE64.encode(&wasm),
        "expected_sha256": digest, "expected_project_id": target.id, "expected_visibility": "private",
        "provenance": provenance
    });
    let (status, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/components",
        Some(&publisher),
        None,
        Some(publish.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert!(!source.state.blobs.exists(&digest));
    publish["expected_project_id"] = json!(project.id);
    let (status, published) = send_json(
        &app,
        Method::POST,
        "/api/v1/components",
        Some(&publisher),
        None,
        Some(publish),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{published}");
    let original = &published["component"];
    let release_id = original["release_id"].as_str().unwrap();
    assert_eq!(original["project_id"], project.id);
    assert_eq!(original["visibility"], "private");
    assert_eq!(original["provenance"], provenance);
    assert_eq!(original["wit_source"], wit);
    let path = format!("/api/v1/components/{digest}");
    let fork_path = format!("{path}/fork?release_id={release_id}");
    let mut request = json!({
        "target_org_slug": org.slug, "target_project_slug": target.slug,
        "expected_project_id": target.id, "expected_visibility": "public",
        "new_name": "echo", "new_version": "1.0.0"
    });
    let (status, _) = send_json(
        &app,
        Method::POST,
        &fork_path,
        Some(&publisher),
        None,
        Some(request.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    request["expected_visibility"] = json!("private");
    let (status, forked) = send_json(
        &app,
        Method::POST,
        &fork_path,
        Some(&publisher),
        None,
        Some(request),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{forked}");
    let fork = &forked["component"];
    let fork_id = fork["release_id"].as_str().unwrap();
    assert_ne!(fork_id, release_id);
    assert_eq!(fork["project_id"], target.id);
    assert_eq!(fork["forked_from_release_id"], release_id);
    assert_eq!(fork["provenance"]["source_project_id"], project.id);
    assert_eq!(fork["provenance"]["source_org_id"], org.id);
    for field in ["name", "version", "digest", "wit_source", "visibility"] {
        assert_eq!(fork[field], original[field]);
    }

    assert!(db.revoke_token(&org.id, &token_id).unwrap());
    let pinned = format!("{path}?release_id={fork_id}");
    let (status, _) = send_json(&app, Method::GET, &pinned, Some(&publisher), None, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    // Simulate a catalog relabel without rewriting either release or its truth event.
    rusqlite::Connection::open(dir.path().join("cloud.sqlite"))
        .unwrap()
        .execute(
            "UPDATE projects SET slug = 'renamed' WHERE id = ?1",
            [&project.id],
        )
        .unwrap();
    let (status, bundle) = send_json(
        &app,
        Method::POST,
        "/api/v1/export",
        Some(&exporter),
        None,
        Some(json!({"org_slug": org.slug})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let payload = &bundle["truth_events"][0]["payload"];
    assert_eq!(payload["release_id"], release_id);
    assert_eq!(payload["project_id"], project.id);
    assert_eq!(payload["publisher_token_id"], token_id);
    assert_ne!(
        payload["publisher_token_id"],
        provenance["publisher_token_id"]
    );
    assert_eq!(payload["metadata_sha256"].as_str().unwrap().len(), 64);

    let fresh = tempdir().unwrap();
    let mut cfg = CloudConfig::local_default(fresh.path());
    cfg.admin_token = Some("destination".into());
    let restored = CloudService::open(cfg).unwrap();
    let destination = restored.router();
    let (status, receipt) = send_json(
        &destination,
        Method::POST,
        "/api/v1/import",
        None,
        Some(("x-loop-admin-token", "destination")),
        Some(json!({"bundle": bundle, "issue_admin_token": true})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{receipt}");
    let local = receipt["token"].as_str().unwrap();
    for old in [&publisher, &exporter] {
        let (status, _) =
            send_json(&destination, Method::GET, &pinned, Some(old), None, None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }
    let events = restored.state.db.list_truth_events(&org.id).unwrap();
    assert_eq!(
        serde_json::to_value(events).unwrap(),
        bundle["truth_events"]
    );
    let mut renamed = original.clone();
    renamed["project_slug"] = json!("renamed");
    for (id, expected) in [(release_id, &renamed), (fork_id, fork)] {
        let (status, detail) = send_json(
            &destination,
            Method::GET,
            &format!("{path}?release_id={id}"),
            Some(local),
            None,
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(&detail["component"], expected);
    }
    assert_eq!(restored.state.blobs.get(&digest).unwrap(), wasm);
    let input = json!({"echo": "restored"});
    let (status, preview) = send_json(
        &destination,
        Method::POST,
        &format!("/api/v1/preview?release_id={fork_id}"),
        Some(local),
        None,
        Some(json!({"digest": digest, "input_json": input, "fuel_limit": 1000})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(preview["release_id"], fork_id);
    assert_eq!(preview["digest"], digest);
    assert_eq!(preview["outcome"], "executed");
    assert_eq!(preview["output"], input);
}

#[tokio::test]
async fn private_fork_and_restore_keep_distinct_releases_and_destination_authority() {
    use serde_json::json;
    let dir = tempdir().unwrap();
    let svc = CloudService::open(CloudConfig::local_default(dir.path())).unwrap();
    let app = svc.router();
    let (org, _, owner) = svc.state.db.create_org("alpha", "Alpha").unwrap();
    let (_, _, other) = svc.state.db.create_org("beta", "Beta").unwrap();
    svc.state
        .db
        .create_project(&org.id, "alpha", "sibling", "private", "")
        .unwrap();
    let wasm = minimal_wasm_bytes(b'A');
    let digest = sha256_hex(&wasm);
    let (st, published) = send_json(&app, Method::POST, "/api/v1/components", Some(&owner), None, Some(json!({
        "org_slug":"alpha", "project_slug":"default", "name":"original", "version":"1.0.0",
        "wit_world":"sample", "wasm_base64":BASE64.encode(&wasm), "provenance":{"revision":"rev-a"}
    }))).await;
    assert_eq!(st, StatusCode::CREATED);
    let path = format!("/api/v1/components/{digest}");
    svc.state
        .db
        .create_project(&org.id, "alpha", "public", "public", "")
        .unwrap();
    let (_, writer) = svc
        .state
        .db
        .create_token(&org.id, "publisher", &["write".into()])
        .unwrap();
    for (token, project) in [
        (&owner, "public"),
        (&writer, "sibling"),
        (&other, "sibling"),
    ] {
        let (st, _) = send_json(
            &app,
            Method::POST,
            &format!("{path}/fork"),
            Some(token),
            None,
            Some(json!({"target_org_slug":"alpha", "target_project_slug":project})),
        )
        .await;
        assert_eq!(st, StatusCode::FORBIDDEN);
    }
    let (st, fork) = send_json(
        &app,
        Method::POST,
        &format!("{path}/fork"),
        Some(&owner),
        None,
        Some(json!({
            "target_org_slug":"alpha", "target_project_slug":"sibling", "new_name":"copy"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let (_, bundle) = send_json(
        &app,
        Method::POST,
        "/api/v1/export",
        Some(&owner),
        None,
        Some(json!({"org_slug":"alpha"})),
    )
    .await;
    assert_eq!(bundle["components"].as_array().unwrap().len(), 2);
    assert_eq!(bundle["blobs"].as_array().unwrap().len(), 1);
    assert_eq!(bundle["components"][0], published["component"]);
    assert_eq!(bundle["components"][1], fork["component"]);
    let fork_id = fork["component"]["release_id"].as_str().unwrap();
    assert_ne!(published["component"]["release_id"], fork_id);
    let selected = format!("{path}?release_id={fork_id}");
    let (_, detail) = send_json(&app, Method::GET, &selected, Some(&owner), None, None).await;
    assert_eq!(detail["lineage"].as_array().unwrap().len(), 2);
    assert_eq!(detail["lineage"][1]["name"], "original");
    let (st, _) = send_json(&app, Method::GET, &selected, Some(&other), None, None).await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/import",
        Some(&other),
        None,
        Some(json!({"bundle":bundle})),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert_eq!(svc.state.db.list_truth_events(&org.id).unwrap().len(), 2);
    let mut derived = json!({"org_slug":"alpha", "project_slug":"sibling", "name":"changed", "version":"2",
        "wit_world":"sample", "wasm_base64":BASE64.encode(minimal_wasm_bytes(b'B')), "forked_from_digest":digest});
    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/components",
        Some(&owner),
        None,
        Some(derived.clone()),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    derived["forked_from_release_id"] = json!(fork_id);
    let (st, changed) = send_json(
        &app,
        Method::POST,
        "/api/v1/components",
        Some(&owner),
        None,
        Some(derived),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    assert_eq!(changed["component"]["forked_from_release_id"], fork_id);

    let fresh = tempdir().unwrap();
    let mut cfg = CloudConfig::local_default(fresh.path());
    cfg.admin_token = Some("test-destination".into());
    let admin = Some(("x-loop-admin-token", "test-destination"));
    let restored = CloudService::open(cfg.clone()).unwrap();
    let mut invalid: CloudExportBundle = serde_json::from_value(bundle.clone()).unwrap();
    // Recompute both checksums: transport integrity is not lineage validation.
    for fault in [
        "self",
        "digest",
        "visibility",
        "claims",
        "wit-source",
        "grants",
        "partial-receipt",
        "legacy-world",
        "legacy-pin",
        "legacy-digest",
        "legacy-valid",
    ] {
        let mut bad = invalid.clone();
        let child = &mut bad.components[1];
        let event = &mut bad.truth_events[1];
        match fault {
            "self" => {
                child.forked_from_release_id = Some(child.release_id.clone());
                event.payload["forked_from_release_id"] = json!(child.release_id);
            }
            "digest" => {
                child.forked_from_digest = Some("0".repeat(64));
                event.payload["forked_from_digest"] = json!(child.forked_from_digest);
            }
            "visibility" => {
                child.visibility = "public".into();
                bad.projects
                    .iter_mut()
                    .find(|p| p.id == child.project_id)
                    .unwrap()
                    .visibility = "public".into();
            }
            "claims" => child.provenance = json!({"trusted":true}),
            "wit-source" => child.wit_source = "different".into(),
            "grants" => child.requested_capabilities.push("extra".into()),
            "partial-receipt" => {
                event
                    .payload
                    .as_object_mut()
                    .unwrap()
                    .remove("metadata_sha256");
            }
            _ => {
                let fields = event.payload.as_object_mut().unwrap();
                fields.remove("metadata_sha256");
                fields.remove("publisher_token_id");
                child.forked_from_release_id = None;
                event.payload.as_object_mut().unwrap().remove("release_id");
                if fault != "legacy-pin" {
                    event
                        .payload
                        .as_object_mut()
                        .unwrap()
                        .remove("forked_from_release_id");
                }
                if fault == "legacy-digest" {
                    child.forked_from_digest = Some("invalid".into());
                    event.payload["forked_from_digest"] = json!("invalid");
                } else if fault == "legacy-world" {
                    event.payload["wit_world"] = json!("different");
                }
            }
        }
        event.event_hash = sha256_hex(
            format!(
                "{}:{}:{}:{}",
                org.id, digest, event.created_at, event.payload
            )
            .as_bytes(),
        );
        bad.bundle_sha256.clear();
        bad.bundle_sha256 = sha256_hex(&serde_json::to_vec(&bad).unwrap());
        if fault == "legacy-valid" {
            let dir = tempdir().unwrap();
            let mut config = CloudConfig::local_default(dir.path());
            config.admin_token.clone_from(&cfg.admin_token);
            let legacy = CloudService::open(config).unwrap().router();
            let (status, receipt) = send_json(
                &legacy,
                Method::POST,
                "/api/v1/import",
                None,
                admin,
                Some(json!({"bundle":bad, "issue_admin_token":true})),
            )
            .await;
            assert_eq!(status, StatusCode::OK);
            let (status, detail) = send_json(
                &legacy,
                Method::GET,
                &selected,
                receipt["token"].as_str(),
                None,
                None,
            )
            .await;
            assert_eq!(status, StatusCode::OK);
            assert_eq!(detail["lineage"].as_array().unwrap().len(), 1);
            // The original event lacks a release ID. A later withdrawal pins the
            // migrated record; restoring it must not resurrect the private fork.
            let token = receipt["token"].as_str();
            let (status, _) = send_json(
                &legacy,
                Method::POST,
                &format!("{path}/withdraw?release_id={fork_id}"),
                token,
                None,
                Some(json!({"expected_project_id":detail["component"]["project_id"]})),
            )
            .await;
            assert_eq!(status, StatusCode::OK);
            let (status, snapshot) = send_json(
                &legacy,
                Method::POST,
                "/api/v1/export",
                token,
                None,
                Some(json!({"org_slug":"alpha"})),
            )
            .await;
            assert_eq!(status, StatusCode::OK);
            let dest = tempdir().unwrap();
            let mut config = CloudConfig::local_default(dest.path());
            config.admin_token.clone_from(&cfg.admin_token);
            let destination = CloudService::open(config).unwrap().router();
            let (status, receipt) = send_json(
                &destination,
                Method::POST,
                "/api/v1/import",
                None,
                admin,
                Some(json!({"bundle":snapshot, "issue_admin_token":true})),
            )
            .await;
            assert_eq!(status, StatusCode::OK);
            let (status, _) = send_json(
                &destination,
                Method::GET,
                &selected,
                receipt["token"].as_str(),
                None,
                None,
            )
            .await;
            assert_eq!(status, StatusCode::FORBIDDEN);
            continue;
        }
        let (status, _) = send_json(
            &restored.router(),
            Method::POST,
            "/api/v1/import",
            None,
            admin,
            Some(json!({"bundle":bad})),
        )
        .await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{fault}");
        assert!(!restored.state.blobs.exists(&digest));
        assert!(restored.state.db.get_org_by_id(&org.id).is_err());
    }
    let mut missing = invalid.clone();
    missing.truth_events.clear();
    missing.bundle_sha256.clear();
    missing.bundle_sha256 = sha256_hex(&serde_json::to_vec(&missing).unwrap());
    let (st, _) = send_json(
        &restored.router(),
        Method::POST,
        "/api/v1/import",
        None,
        admin,
        Some(json!({"bundle":missing})),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
    invalid.components[0].project_id = invalid
        .projects
        .iter()
        .find(|p| p.slug == "sibling")
        .unwrap()
        .id
        .clone();
    invalid.bundle_sha256.clear();
    invalid.bundle_sha256 = sha256_hex(&serde_json::to_vec(&invalid).unwrap());
    let (st, _) = send_json(
        &restored.router(),
        Method::POST,
        "/api/v1/import",
        None,
        admin,
        Some(json!({"bundle":invalid})),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(!restored.state.blobs.exists(&digest));
    assert!(restored.state.db.get_org_by_id(&org.id).is_err());
    let (st, receipt) = send_json(
        &restored.router(),
        Method::POST,
        "/api/v1/import",
        None,
        admin,
        Some(json!({"bundle":bundle, "issue_admin_token":true})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let fresh_token = receipt["token"].as_str().unwrap();
    assert_ne!(fresh_token, owner);
    drop(restored);
    let reopened = CloudService::open(cfg).unwrap();
    let (st, _) = send_json(
        &reopened.router(),
        Method::GET,
        &selected,
        Some(&owner),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
    let (st, after) = send_json(
        &reopened.router(),
        Method::POST,
        "/api/v1/export",
        Some(fresh_token),
        None,
        Some(json!({"org_slug":"alpha"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    for field in ["org", "projects", "components", "truth_events", "blobs"] {
        assert_eq!(after[field], bundle[field]);
    }
    assert_eq!(reopened.state.blobs.get(&digest).unwrap(), wasm);
    let (st, _) = send_json(
        &reopened.router(),
        Method::POST,
        "/api/v1/import",
        None,
        admin,
        Some(json!({"bundle":bundle})),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(
        reopened.state.db.list_truth_events(&org.id).unwrap().len(),
        2
    );
    let db = rusqlite::Connection::open(fresh.path().join("cloud.sqlite")).unwrap();
    let audit: String = db.query_row("SELECT group_concat(actor || ':' || action || ':' || target || ':' || outcome) FROM audit_events", [], |r|r.get(0)).unwrap();
    assert!(
        audit.contains("operator:org.restore:")
            && audit.contains(":ok")
            && audit.contains(":rejected")
    );
    for secret in [
        &owner,
        fresh_token,
        "test-destination",
        "rev-a",
        &BASE64.encode(&wasm),
    ] {
        assert!(!audit.contains(secret));
    }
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
