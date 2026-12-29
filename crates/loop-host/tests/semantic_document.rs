//! Cross-engine semantic document vectors through the public native host API.
use loop_host::document_runtime::{
    Cancellation, DocumentGrant, DocumentPort, DocumentRights, DocumentRuntime, DocumentScope,
    Failure, MemoryDocument, Profile, SurfacePort,
};
use loop_host::native_kit::NativeSurface;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};

const DEADLINE: Duration = Duration::from_secs(20);
const EVENT: &str = r#"{"revision":0,"sequence":1,"key":"replace","type":"activate"}"#;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Vectors {
    schema_version: u32,
    initial_source: String,
    vectors: Vec<Vector>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Vector {
    id: String,
    write: bool,
    before_activate: String,
    outcome: String,
    revision: String,
    source: String,
}

fn artifact() -> Option<(Vec<u8>, String)> {
    let Some(root) = std::env::var_os("LOOP_DOCUMENT_ARTIFACT_DIR") else {
        eprintln!("SKIP semantic Component: set LOOP_DOCUMENT_ARTIFACT_DIR after fresh build");
        return None;
    };
    let root = PathBuf::from(root);
    let bytes = std::fs::read(root.join("loop_document_semantic_guest.wasm"))
        .expect("semantic component missing");
    let profile: Value = serde_json::from_slice(
        &std::fs::read(root.join("loop_document_semantic_guest.profile.json"))
            .expect("semantic profile missing"),
    )
    .unwrap();
    assert_eq!(profile["artifact"], "loop_document_semantic_guest.wasm");
    let hash = profile["sha256"]
        .as_str()
        .expect("profile sha256")
        .to_string();
    assert_eq!(format!("{:x}", Sha256::digest(&bytes)), hash);
    Some((bytes, hash))
}

// NativeSurface validates bounded frames and events first; this host catalog then
// admits only this reviewed button and result text, not all NativeSurface types.
fn surface() -> (Arc<NativeSurface>, Arc<Mutex<Vec<Value>>>) {
    let frames = Arc::new(Mutex::new(Vec::new()));
    let captured = frames.clone();
    let surface = NativeSurface::new(move |text| {
        let frame: Value = serde_json::from_str(&text)?;
        let root = &frame["root"];
        match frame["revision"].as_u64() {
            Some(0)
                if *root
                    == json!({"type":"button","key":"replace","label":"Replace document","text":"Replace document"}) =>
                {}
            Some(1)
                if root.as_object().is_some_and(|o| o.len() == 3)
                    && root["type"] == "text"
                    && root["key"] == "result"
                    && root["text"].as_str().is_some() => {}
            _ => wasmtime::error::bail!("frame outside reviewed button/text catalog"),
        }
        captured.lock().unwrap().push(frame);
        Ok(())
    });
    (surface, frames)
}

#[test]
fn reviewed_catalog_rejects_other_native_surface_controls() {
    let (surface, frames) = surface();
    // This is a valid NativeSurface control, but is outside this host's catalog.
    assert!(
        surface
            .render(
                r#"{"revision":0,"root":{"type":"input","key":"field","label":"Field"}}"#.into()
            )
            .is_err()
    );
    assert!(frames.lock().unwrap().is_empty());
}

async fn wait_for(mut predicate: impl FnMut() -> bool) {
    tokio::time::timeout(DEADLINE, async {
        while !predicate() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("timed out waiting for observable state");
}

#[tokio::test]
async fn semantic_document_vectors() {
    let Some((bytes, hash)) = artifact() else {
        return;
    };
    let vectors: Vectors = serde_json::from_slice(
        &std::fs::read(
            PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../../conformance/semantic-document@0.1.0/vectors.json"),
        )
        .expect("vectors missing"),
    )
    .unwrap();
    assert_eq!(vectors.schema_version, 1);
    assert_eq!(vectors.initial_source, "hello world");
    assert_eq!(
        vectors
            .vectors
            .iter()
            .map(|v| v.id.as_str())
            .collect::<Vec<_>>(),
        ["allow", "deny", "revoke", "stale-generation"]
    );
    let runtime = DocumentRuntime::new().unwrap();
    for v in vectors.vectors {
        let storage = Arc::new(MemoryDocument::new(vectors.initial_source.clone()).unwrap());
        let rights = if v.write {
            DocumentRights::EDITOR
        } else {
            DocumentRights::VIEWER
        };
        let grant = DocumentGrant::new(
            storage.clone(),
            "principal".into(),
            DocumentRights::EDITOR,
            Duration::ZERO,
        );
        let expiry = tokio::time::Instant::now() + DEADLINE;
        let scope = |rights, depth| DocumentScope {
            principal: "principal".into(),
            epoch: "epoch".into(),
            rights,
            expires_at: expiry,
            depth,
        };
        let parent = grant.bind(scope(DocumentRights::EDITOR, 1)).unwrap();
        let child = parent.delegate(scope(rights, 0)).unwrap();
        let lease = child
            .issue("principal", "epoch".into(), Cancellation::default())
            .unwrap();
        let (surface, frames) = surface();
        let mut program = tokio::time::timeout(
            DEADLINE,
            runtime.instantiate(
                &bytes,
                &hash,
                lease,
                Profile::Semantic,
                Some(surface.clone()),
            ),
        )
        .await
        .unwrap()
        .unwrap();
        let action = async {
            wait_for(|| surface.pending() == 1).await;
            assert_eq!(frames.lock().unwrap().len(), 1);
            match v.before_activate.as_str() {
                "none" => {}
                "revoke" => parent.revoke(),
                "replace-generation" => grant.set_rights(DocumentRights::EDITOR),
                other => panic!("unknown beforeActivate {other}"),
            }
            // The original resource remains live, but the generation no longer authorizes it.
            assert_eq!(grant.handles(), 1);
            surface.submit_event(EVENT).unwrap();
        };
        let (result, ()) =
            tokio::time::timeout(DEADLINE, async { tokio::join!(program.run(), action) })
                .await
                .expect("run deadline");
        let result = result.unwrap();
        match v.outcome.as_str() {
            "allowed" => assert_eq!(
                result,
                Ok(format!("revision={};source={}", v.revision, v.source)),
                "{}",
                v.id
            ),
            "denied" => assert_eq!(result, Err(Failure::Denied), "{}", v.id),
            "revoked" => assert_eq!(result, Err(Failure::Revoked), "{}", v.id),
            other => panic!("unknown outcome {other}"),
        }
        let snapshot = storage.snapshot();
        assert_eq!(
            (&snapshot.revision, &snapshot.source),
            (&v.revision, &v.source),
            "{}",
            v.id
        );
        {
            let recorded = frames.lock().unwrap();
            assert_eq!(
                recorded.len(),
                if v.outcome == "allowed" { 2 } else { 1 },
                "{}",
                v.id
            );
            if recorded.len() == 2 {
                assert_eq!(recorded[1]["root"]["text"], v.source);
            }
        }
        if v.before_activate == "replace-generation" {
            let fresh = grant
                .issue("principal", "new-epoch".into(), Cancellation::default())
                .unwrap();
            assert_eq!(
                fresh
                    .write("0".into(), "fresh generation".into())
                    .await
                    .unwrap()
                    .revision,
                "1"
            );
            drop(fresh);
        }
        drop(program);
        assert_eq!(grant.handles(), 0);
        assert_eq!(grant.pending(), 0);
        assert_eq!(surface.pending(), 0);
    }
    println!("SEMANTIC_NATIVE_SHA256={hash}");
}

#[tokio::test]
async fn pending_document_work_is_cancelled_before_join_and_drop() {
    let Some((bytes, hash)) = artifact() else {
        return;
    };
    let storage = Arc::new(MemoryDocument::new("hello world".into()).unwrap());
    let grant = DocumentGrant::new(
        storage.clone(),
        "principal".into(),
        DocumentRights::EDITOR,
        Duration::from_secs(30),
    );
    let cancellation = Cancellation::default();
    let lease = grant
        .issue("principal", "epoch".into(), cancellation.clone())
        .unwrap();
    let (surface, frames) = surface();
    let runtime = DocumentRuntime::new().unwrap();
    let mut program = tokio::time::timeout(
        DEADLINE,
        runtime.instantiate(
            &bytes,
            &hash,
            lease,
            Profile::Semantic,
            Some(surface.clone()),
        ),
    )
    .await
    .unwrap()
    .unwrap();
    let shutdown = async {
        wait_for(|| surface.pending() == 1).await;
        surface.submit_event(EVENT).unwrap();
        wait_for(|| grant.pending() == 1).await;
        cancellation.cancel();
        surface.close();
    };
    let (result, ()) =
        tokio::time::timeout(DEADLINE, async { tokio::join!(program.run(), shutdown) })
            .await
            .expect("shutdown deadline");
    assert_eq!(result.unwrap(), Err(Failure::Cancelled));
    drop(program);
    assert_eq!(storage.snapshot().revision, "0");
    assert_eq!(storage.snapshot().source, "hello world");
    assert_eq!(frames.lock().unwrap().len(), 1);
    assert_eq!(grant.pending(), 0);
    assert_eq!(grant.handles(), 0);
    assert_eq!(surface.pending(), 0);
    assert_eq!(
        tokio::time::timeout(DEADLINE, surface.next_event())
            .await
            .unwrap(),
        None
    );
}

#[tokio::test]
async fn bad_digest_startup_closes_surface_and_releases_lease() {
    let Some((bytes, hash)) = artifact() else {
        return;
    };
    let bad = if hash == "0".repeat(64) {
        "1".repeat(64)
    } else {
        "0".repeat(64)
    };
    let storage = Arc::new(MemoryDocument::new("hello world".into()).unwrap());
    let grant = DocumentGrant::new(
        storage.clone(),
        "principal".into(),
        DocumentRights::EDITOR,
        Duration::ZERO,
    );
    let lease = grant
        .issue("principal", "epoch".into(), Cancellation::default())
        .unwrap();
    let (surface, frames) = surface();
    let runtime = DocumentRuntime::new().unwrap();
    let result = tokio::time::timeout(
        DEADLINE,
        runtime.instantiate(
            &bytes,
            &bad,
            lease,
            Profile::Semantic,
            Some(surface.clone()),
        ),
    )
    .await
    .unwrap();
    assert!(format!("{:#}", result.err().expect("digest must fail")).contains("SHA256 mismatch"));
    assert_eq!(
        tokio::time::timeout(DEADLINE, surface.next_event())
            .await
            .unwrap(),
        None
    );
    assert_eq!(grant.handles(), 0);
    assert_eq!(grant.pending(), 0);
    assert_eq!(surface.pending(), 0);
    assert!(frames.lock().unwrap().is_empty());
    assert_eq!(storage.snapshot().revision, "0");
}
