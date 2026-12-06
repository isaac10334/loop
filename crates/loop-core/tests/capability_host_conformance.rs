//! Rust conformance runner for `conformance/capability-host@1.0/vectors.json`.
//!
//! Exercises `loop_core::capability::CapabilityHost` against the exact same
//! language-neutral JSON vectors executed by the TypeScript runner.

use loop_core::capability::{CapabilityHost, CapabilityKey, ResourceSignal};
use serde::Deserialize;
use serde_json::Value;
use std::path::PathBuf;
use std::sync::{
    Arc,
    atomic::{AtomicBool, AtomicUsize, Ordering},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VectorFile {
    schema_version: u32,
    contract: String,
    version: String,
    capability: CapabilitySpec,
    vectors: Vec<Vector>,
}

#[derive(Deserialize)]
struct CapabilitySpec {
    id: String,
    version: String,
}

#[derive(Deserialize)]
struct Vector {
    id: String,
    #[allow(dead_code)]
    class: String,
    provider: bool,
    granted: bool,
    steps: Vec<Step>,
}

#[derive(Deserialize)]
struct Step {
    op: String,
    expect: Option<Value>,
}

#[derive(Clone)]
struct CounterService {
    granted: Arc<AtomicBool>,
    revoked: Arc<AtomicBool>,
    signal: ResourceSignal,
}

impl CounterService {
    fn read(&self) -> Result<u64, &'static str> {
        if self.revoked.load(Ordering::SeqCst) || self.signal.is_aborted() {
            return Err("revoked");
        }
        if !self.granted.load(Ordering::SeqCst) {
            return Err("denied");
        }
        Ok(42)
    }
}

#[test]
fn executes_shared_capability_host_v1_vectors() {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let vectors_path = manifest_dir.join("../../conformance/capability-host@1.0/vectors.json");
    let raw = std::fs::read_to_string(&vectors_path)
        .unwrap_or_else(|e| panic!("failed to read {}: {e}", vectors_path.display()));
    let suite: VectorFile = serde_json::from_str(&raw).expect("valid vectors JSON");

    assert_eq!(suite.schema_version, 1);
    assert_eq!(suite.contract, "capability-host");
    assert_eq!(suite.version, "1.0.0");

    let key = CapabilityKey::new(&suite.capability.id, &suite.capability.version)
        .expect("valid capability key");

    for vector in &suite.vectors {
        let mut host = CapabilityHost::<CounterService>::new();
        let scope = host.create_scope();
        let granted = Arc::new(AtomicBool::new(vector.granted));
        let revoked = Arc::new(AtomicBool::new(false));
        let cleanups = Arc::new(AtomicUsize::new(0));

        let registration = if vector.provider {
            let g = granted.clone();
            let r = revoked.clone();
            let c = cleanups.clone();
            Some(
                host.register(key.clone(), move |signal| {
                    let svc = CounterService {
                        granted: g.clone(),
                        revoked: r.clone(),
                        signal,
                    };
                    let cleanup_counter = c.clone();
                    (svc, move || {
                        cleanup_counter.fetch_add(1, Ordering::SeqCst);
                    })
                })
                .expect("register provider"),
            )
        } else {
            None
        };

        let mut lease = None;
        let mut extracted: Option<CounterService> = None;

        for (step_idx, step) in vector.steps.iter().enumerate() {
            match step.op.as_str() {
                "acquire" => {
                    let result = host.acquire(scope, &key);
                    match step.expect.as_ref().and_then(Value::as_str) {
                        Some("ok") => {
                            let id = result.unwrap_or_else(|e| {
                                panic!(
                                    "[{}] step {step_idx} acquire expected ok, got {e}",
                                    vector.id
                                )
                            });
                            extracted = Some(host.lease_value(id).unwrap().clone());
                            lease = Some(id);
                        }
                        Some("rejected") => {
                            assert!(
                                result.is_err(),
                                "[{}] step {step_idx} acquire expected rejected",
                                vector.id
                            );
                        }
                        other => panic!("unexpected acquire expectation: {other:?}"),
                    }
                }
                "use" => {
                    let svc = extracted
                        .as_ref()
                        .expect("use requires an extracted service reference");
                    let actual = match svc.read() {
                        Ok(n) => Value::from(n),
                        Err(code) => Value::from(code),
                    };
                    assert_eq!(
                        Some(actual),
                        step.expect,
                        "[{}] step {step_idx} use mismatch",
                        vector.id
                    );
                }
                "revoke-grant" => {
                    revoked.store(true, Ordering::SeqCst);
                }
                "dispose-scope" => {
                    host.dispose_scope(scope);
                }
                "lease-value" => {
                    let id = lease.expect("lease-value requires lease");
                    let result = host.lease_value(id);
                    match step.expect.as_ref().and_then(Value::as_str) {
                        Some("rejected") => assert!(
                            result.is_err(),
                            "[{}] step {step_idx} lease-value expected rejected",
                            vector.id
                        ),
                        other => panic!("unexpected lease-value expectation: {other:?}"),
                    }
                }
                "release" => {
                    if let Some(id) = lease {
                        host.release_lease(id);
                    }
                }
                "unregister" => {
                    if let Some(reg) = registration {
                        host.unregister(reg);
                    }
                }
                "cleanup-count" => {
                    let expected = step
                        .expect
                        .as_ref()
                        .and_then(Value::as_u64)
                        .expect("numeric cleanup-count");
                    assert_eq!(
                        cleanups.load(Ordering::SeqCst) as u64,
                        expected,
                        "[{}] step {step_idx} cleanup-count mismatch",
                        vector.id
                    );
                }
                unknown => panic!("unknown conformance op: {unknown}"),
            }
        }
    }
}
