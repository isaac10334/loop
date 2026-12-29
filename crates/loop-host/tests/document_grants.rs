//! Host-private issuance for the document resource. The browser replays the same schedules.
use loop_host::document_runtime::{
    Cancellation, DocumentBranch, DocumentGrant, DocumentLease, DocumentPort, DocumentRights,
    DocumentScope, Failure, MemoryDocument,
};
use serde::Deserialize;
use std::{sync::Arc, time::Duration};
use tokio::time::{Instant, timeout};

fn owner(delay: Duration) -> (Arc<MemoryDocument>, DocumentGrant) {
    let storage = Arc::new(MemoryDocument::new("seed".into()).unwrap());
    let grant = DocumentGrant::new(
        storage.clone(),
        "owner".into(),
        DocumentRights::EDITOR,
        delay,
    );
    (storage, grant)
}

fn scope(principal: &str, depth: u8, expires_at: Instant) -> DocumentScope {
    DocumentScope {
        principal: principal.into(),
        rights: DocumentRights::EDITOR,
        epoch: "session".into(),
        expires_at,
        depth,
    }
}

fn issue(branch: &DocumentBranch, principal: &str) -> Result<DocumentLease, Failure> {
    branch.issue(principal, "session".into(), Cancellation::default())
}

#[tokio::test]
async fn nested_restrictions_and_generation_survive_copies() {
    let (storage, grant) = owner(Duration::ZERO);
    let end = Instant::now() + Duration::from_secs(60);
    grant.set_rights(DocumentRights::VIEWER);
    assert!(grant.bind(scope("owner", 2, end)).is_err());
    grant.set_rights(DocumentRights::EDITOR);
    assert!(grant.bind(scope("owner", 33, end)).is_err());
    let root = grant.bind(scope("owner", 2, end)).unwrap();
    let viewer = |depth| DocumentScope {
        rights: DocumentRights::VIEWER,
        ..scope("reader", depth, end)
    };
    let parent = root.delegate(viewer(1)).unwrap();
    assert!(parent.delegate(scope("reader", 0, end)).is_err());
    assert!(parent.delegate(viewer(1)).is_err());
    assert!(
        parent
            .delegate(DocumentScope {
                expires_at: end + Duration::from_secs(1),
                ..viewer(0)
            })
            .is_err()
    );
    assert!(
        parent
            .delegate(DocumentScope {
                epoch: "other".into(),
                ..viewer(0)
            })
            .is_err()
    );
    let leaf = parent.delegate(viewer(0)).unwrap();
    assert!(leaf.delegate(viewer(0)).is_err());
    assert!(issue(&leaf, "owner").is_err());
    assert!(
        leaf.issue("reader", "other".into(), Cancellation::default())
            .is_err()
    );
    let lease = issue(&leaf, "reader").unwrap();
    let copied = lease.clone();
    drop(lease);
    assert_eq!(grant.handles(), 1);
    assert_eq!(copied.read().await.unwrap().source, "seed");
    assert_eq!(
        copied.write("0".into(), "no".into()).await,
        Err(Failure::Denied)
    );
    grant.set_rights(DocumentRights::EDITOR);
    assert_eq!(copied.read().await, Err(Failure::Revoked));
    assert!(issue(&leaf, "reader").is_err());
    assert!(root.delegate(viewer(1)).is_err());
    assert_eq!(storage.snapshot().revision, "0");
    drop(copied);
    assert_eq!((grant.handles(), grant.pending()), (0, 0));
}

#[tokio::test]
async fn expiry_wakes_pending_write_and_prevents_reissue() {
    let (storage, grant) = owner(Duration::from_secs(60));
    let end = Instant::now() + Duration::from_millis(200);
    let root = grant.bind(scope("owner", 1, end)).unwrap();
    let leaf = root.delegate(scope("writer", 0, end)).unwrap();
    let lease = issue(&leaf, "writer").unwrap();
    let result = timeout(Duration::from_secs(5), lease.write("0".into(), "no".into())).await;
    assert_eq!(result.unwrap(), Err(Failure::Revoked));
    assert!(Instant::now() >= end);
    assert!(issue(&leaf, "writer").is_err());
    assert!(root.delegate(scope("writer", 0, end)).is_err());
    assert_eq!(storage.snapshot().revision, "0");
    drop(lease);
    assert_eq!((grant.handles(), grant.pending()), (0, 0));
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Schedule {
    steps: Vec<String>,
    revision: String,
    source: String,
}

#[tokio::test]
async fn shared_grant_schedules() {
    let schedules: Vec<Schedule> = serde_json::from_str(include_str!(
        "../../../conformance/semantic-document@0.1.0/grant-schedules.json"
    ))
    .unwrap();
    assert_eq!(schedules.len(), 2);
    for schedule in schedules {
        let (storage, grant) = owner(Duration::from_millis(10));
        let end = Instant::now() + Duration::from_secs(60);
        let root = grant.bind(scope("owner", 2, end)).unwrap();
        let parent = root.delegate(scope("parent", 1, end)).unwrap();
        let leaf = parent.delegate(scope("leaf", 0, end)).unwrap();
        let sibling = root.delegate(scope("sibling", 0, end)).unwrap();
        let writer = issue(&leaf, "leaf").unwrap();
        let other = issue(&sibling, "sibling").unwrap();
        let mut pending = None;
        for step in schedule.steps {
            match step.as_str() {
                "begin" => {
                    let mut write = writer.write("0".into(), "leaf".into());
                    tokio::select! {
                        biased;
                        _ = &mut write => panic!("write did not suspend"),
                        _ = std::future::ready(()) => {}
                    }
                    assert_eq!(grant.pending(), 1);
                    pending = Some(write);
                }
                "revoke" => {
                    parent.clone().revoke();
                    assert!(issue(&leaf, "leaf").is_err());
                }
                "commit" => assert_eq!(pending.take().unwrap().await.unwrap().source, "leaf"),
                "denied" => {
                    // Revocation must be observable without waiting for the operation delay.
                    tokio::select! {
                        biased;
                        result = pending.take().unwrap() => assert_eq!(result, Err(Failure::Revoked)),
                        _ = std::future::ready(()) => panic!("revoked write still pending"),
                    }
                }
                "sibling" => {
                    other.write("0".into(), "sibling".into()).await.unwrap();
                }
                _ => panic!("unknown step {step}"),
            }
        }
        assert!(pending.is_none());
        drop(pending);
        assert_eq!(writer.read().await, Err(Failure::Revoked));
        let snapshot = storage.snapshot();
        assert_eq!(
            (snapshot.revision, snapshot.source),
            (schedule.revision, schedule.source)
        );
        drop((writer, other));
        assert_eq!((grant.handles(), grant.pending()), (0, 0));
    }
}
