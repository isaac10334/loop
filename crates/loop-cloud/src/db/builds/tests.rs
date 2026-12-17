use super::*;
use crate::{CloudService, types::CloudConfig};
use std::sync::Barrier;

const WASM: &[u8] = b"\0asm\x01\0\0\0";

fn request<'a>(actor: &'a AuthPrincipal, project: &'a ProjectRecord) -> Submission<'a> {
    Submission {
        principal: actor,
        project,
        key: "same-key",
        source: "local",
        world: "world",
        capabilities: &[],
        fuel: 100,
        memory: 65536,
        bytes: Some(WASM),
    }
}

fn setup(db: &MetadataDb) -> (AuthPrincipal, ProjectRecord) {
    let (org, _, token) = db.create_org("studio", "Studio").unwrap();
    (
        db.authenticate_token(&token).unwrap(),
        db.get_project_by_slug(&org.id, "default").unwrap(),
    )
}

fn counts(db: &MetadataDb, org: &str, n: usize) {
    assert_eq!(db.list_org_components(org).unwrap().len(), n);
    assert_eq!(db.list_truth_events(org).unwrap().len(), n);
}

#[test]
fn startup_and_retry_do_not_steal_and_late_completion_rolls_back() {
    let dir = tempfile::tempdir().unwrap();
    let config = CloudConfig::local_default(dir.path());
    let a = CloudService::open(config.clone()).unwrap();
    let first = &a.state.db;
    let (actor, project) = setup(first);
    let input = request(&actor, &project);
    let (job, created, worker) = first.submit(&input).unwrap();
    let worker = worker.unwrap();
    let digest = a.state.blobs.put(WASM).unwrap();
    assert!(created);
    assert_eq!((job.status.as_str(), job.lease_generation), ("running", 1));
    let b = CloudService::open(config).unwrap();
    let next = &b.state.db;
    assert_eq!(next.get_build_job(&actor.org_id, &job.id).unwrap(), job);
    assert!(next.submit(&input).unwrap().2.is_none());
    assert!(matches!(
        next.submit(&Submission {
            bytes: Some(b"\0asm\x01\0\0\0\0\x02\x01x"),
            ..input
        }),
        Err(CloudError::Conflict(_))
    ));
    // Exercise the exact predicates deterministically, without a clock override
    // in the production worker. Both connections use SQLite's clock.
    let change_expiry = |ms: i64| {
        let db = next.sqlite().unwrap();
        db.execute(
            "UPDATE build_jobs SET expires_ms=CAST(unixepoch('subsec')*1000 AS INTEGER)+?1",
            [ms],
        )
        .unwrap();
    };
    change_expiry(10_000);
    worker.renew(first).unwrap();
    let remaining: i64 = next
        .sqlite()
        .unwrap()
        .query_row(
            "SELECT expires_ms-CAST(unixepoch('subsec')*1000 AS INTEGER) FROM build_jobs",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert!(remaining > 10_000);
    change_expiry(-1);
    assert!(matches!(worker.renew(first), Err(CloudError::Conflict(_))));
    assert!(matches!(
        worker.finish(first, &digest),
        Err(CloudError::Conflict(_))
    ));
    counts(first, &actor.org_id, 0);
    let (recovered, created, new_worker) = next.submit(&input).unwrap();
    assert!(!created);
    assert_eq!(recovered.id, job.id);
    assert_eq!(recovered.lease_generation, 2);
    assert!(worker.renew(first).is_err());
    assert!(worker.finish(first, &digest).is_err());
    counts(first, &actor.org_id, 0);
    let terminal = new_worker
        .unwrap()
        .run(next, b.state.blobs.as_ref())
        .unwrap();
    assert_eq!(terminal.status, "succeeded");
    assert_eq!(terminal.artifact_digest.as_ref(), Some(&digest));
    assert!(worker.finish(first, &digest).is_err());
    let (retry, created, lease) = first.submit(&input).unwrap();
    assert!(!created && lease.is_none());
    assert_eq!(retry, terminal);
    assert!(next.cancel_build_job(&actor.org_id, &job.id).is_err());
    counts(first, &actor.org_id, 1);
    let c = first
        .list_org_components(&actor.org_id)
        .unwrap()
        .pop()
        .unwrap();
    assert_eq!(c.provenance["build_job_id"], job.id);
    assert_eq!(c.provenance["lease_generation"], 2);
    assert_eq!(a.state.blobs.get(&c.digest).unwrap(), WASM);
}

#[test]
fn cancellation_revocation_and_failed_commit_have_no_release() {
    let dir = tempfile::tempdir().unwrap();
    let config = CloudConfig::local_default(dir.path());
    let a = CloudService::open(config.clone()).unwrap();
    let b = CloudService::open(config).unwrap();
    let db = &a.state.db;
    let other = &b.state.db;
    let (actor, project) = setup(db);
    let input = request(&actor, &project);
    let (job, _, lease) = db.submit(&input).unwrap();
    let worker = lease.unwrap();
    let digest = a.state.blobs.put(WASM).unwrap();
    assert!(other.cancel_build_job("other", &job.id).is_err());
    // Fail between release insertion and the terminal transition.
    other
        .sqlite()
        .unwrap()
        .execute_batch(
            "CREATE TRIGGER fail_event BEFORE INSERT ON truth_events
         BEGIN SELECT RAISE(ABORT, 'db unavailable'); END;",
        )
        .unwrap();
    assert!(matches!(
        worker.finish(db, &digest),
        Err(CloudError::Internal(_))
    ));
    counts(other, &actor.org_id, 0);
    other
        .sqlite()
        .unwrap()
        .execute_batch("DROP TRIGGER fail_event")
        .unwrap();
    worker.renew(db).unwrap();
    let canceled = other.cancel_build_job(&actor.org_id, &job.id).unwrap();
    assert!(worker.renew(db).is_err());
    assert!(worker.finish(db, &digest).is_err());
    assert_eq!(db.submit(&input).unwrap().0, canceled);
    let second = Submission {
        key: "again",
        ..input
    };
    let worker = db.submit(&second).unwrap().2.unwrap();
    assert!(other.revoke_token(&actor.org_id, &actor.token_id).unwrap());
    assert!(matches!(worker.renew(db), Err(CloudError::Forbidden(_))));
    assert!(matches!(
        worker.finish(db, &digest),
        Err(CloudError::Forbidden(_))
    ));
    assert!(db.submit(&second).is_err());
    counts(other, &actor.org_id, 0);
}

#[test]
fn actual_worker_renews_after_staging_and_before_readback() {
    use std::sync::atomic::{AtomicBool, Ordering};
    struct Probe<'a> {
        blobs: &'a dyn BlobStore,
        observer: &'a MetadataDb,
        read: AtomicBool,
    }
    impl BlobStore for Probe<'_> {
        fn backend_name(&self) -> &'static str {
            self.blobs.backend_name()
        }
        fn exists(&self, digest: &str) -> bool {
            self.blobs.exists(digest)
        }
        fn put(&self, bytes: &[u8]) -> Result<String> {
            let digest = self.blobs.put(bytes)?;
            // Simulate 20 seconds of staging. The worker must extend this
            // shortened lease before it starts its independent readback.
            self.observer.sqlite()?.execute(
                "UPDATE build_jobs SET expires_ms=CAST(unixepoch('subsec')*1000 AS INTEGER)+10000",
                [],
            ).unwrap();
            Ok(digest)
        }
        fn get(&self, digest: &str) -> Result<Vec<u8>> {
            let renewed: bool = self
                .observer
                .sqlite()?
                .query_row(
                    "SELECT expires_ms > unixepoch('subsec')*1000+10000 FROM build_jobs",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert!(renewed, "worker did not renew after staging");
            self.read.store(true, Ordering::Relaxed);
            self.blobs.get(digest)
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let config = CloudConfig::local_default(dir.path());
    let a = CloudService::open(config.clone()).unwrap();
    let b = CloudService::open(config).unwrap();
    let db = &a.state.db;
    let (actor, project) = setup(db);
    let input = request(&actor, &project);
    let worker = db.submit(&input).unwrap().2.unwrap();
    let probe = Probe {
        blobs: a.state.blobs.as_ref(),
        observer: &b.state.db,
        read: AtomicBool::new(false),
    };
    assert_eq!(worker.run(db, &probe).unwrap().status, "succeeded");
    assert!(probe.read.load(Ordering::Relaxed));
    counts(&b.state.db, &actor.org_id, 1);
}

#[test]
fn competing_claims_share_one_result_and_identical_blobs() {
    let dir = tempfile::tempdir().unwrap();
    let config = CloudConfig::local_default(dir.path());
    let a = CloudService::open(config.clone()).unwrap();
    let b = CloudService::open(config).unwrap();
    let (actor, project) = setup(&a.state.db);
    let input = request(&actor, &project);
    let ready = Barrier::new(2);
    let compete = |service: &CloudService| {
        ready.wait();
        let result = service.state.db.submit(&input);
        ready.wait();
        let (job, created, lease) = result.unwrap();
        let digest = service.state.blobs.put(WASM).unwrap();
        if let Some(worker) = lease {
            worker
                .run(&service.state.db, service.state.blobs.as_ref())
                .unwrap();
        }
        (job.id, created, digest)
    };
    let (x, y) = std::thread::scope(|s| {
        let thread = s.spawn(|| compete(&a));
        let local = compete(&b);
        (thread.join().unwrap(), local)
    });
    assert_eq!(x.0, y.0);
    assert_ne!(x.1, y.1);
    assert_eq!(x.2, y.2);
    assert_eq!(a.state.db.list_build_jobs(&actor.org_id).unwrap().len(), 1);
    counts(&b.state.db, &actor.org_id, 1);
}
