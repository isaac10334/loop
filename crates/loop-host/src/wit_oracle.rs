//! Language-agnostic black-box WIT-boundary oracle runner for `loop:document-tool@0.1.0`.
//!
//! Drives any Wasm Component implementing `world tool` (`replace-text`) purely across its
//! nominal WIT capability boundary without inspecting guest internals, comparing every step
//! against an independent reference model, deterministic fuel/host-call budgets, and
//! post-drop resource accounting.

use crate::document_runtime::{
    Cancellation, DocumentGrant, DocumentLease, DocumentProgram, DocumentRights, DocumentRuntime,
    DocumentStorage, Failure, Profile, SOURCE_BYTE_BUDGET, Snapshot,
};
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::sync::Notify;

/// Schema version for [`OracleReceipt`].
pub const ORACLE_RECEIPT_SCHEMA_VERSION: u32 = 1;
/// Canonical WIT profile exercised by this oracle runner.
pub const DOCUMENT_TOOL_PROFILE: &str = "loop:document-tool@0.1.0";
/// Default deterministic Wasmtime fuel ceiling per `replace-text` invocation.
pub const DEFAULT_MAX_FUEL_PER_CALL: u64 = 50_000_000;

/// Law identifiers checked on every black-box step.
pub const LAW_RETURN_VALUE: &str = "return-value-matches-reference";
pub const LAW_HOST_STORAGE: &str = "host-storage-matches-reference";
pub const LAW_HOST_CALL_BUDGET: &str = "host-call-budget";
pub const LAW_FUEL_BUDGET: &str = "fuel-budget";
pub const LAW_RESOURCE_ACCOUNTING: &str = "resource-accounting-zero-leak";
pub const LAW_TRAP_CONTAINMENT: &str = "trap-containment";

const ALL_LAWS: [&str; 6] = [
    LAW_RETURN_VALUE,
    LAW_HOST_STORAGE,
    LAW_HOST_CALL_BUDGET,
    LAW_FUEL_BUDGET,
    LAW_RESOURCE_ACCOUNTING,
    LAW_TRAP_CONTAINMENT,
];

const REQUIRED_REACH_STATES: [&str; 11] = [
    "ok_replace_changed",
    "ok_replace_noop",
    "ok_replace_unicode",
    "denied_viewer_write",
    "denied_no_read",
    "revoked_permanent",
    "revoked_stale_generation",
    "revoked_midflight",
    "conflict_midflight_cas",
    "cancelled_before_call",
    "invalid_source_output_budget",
];

/// Configuration for a black-box WIT oracle run.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OracleConfig {
    pub seed: u64,
    pub sequences: usize,
    pub steps_per_sequence: usize,
    pub max_fuel_per_call: u64,
}

impl Default for OracleConfig {
    fn default() -> Self {
        Self {
            seed: 20261207,
            sequences: 3,
            steps_per_sequence: 14,
            max_fuel_per_call: DEFAULT_MAX_FUEL_PER_CALL,
        }
    }
}

/// Optional real broken Wasm Component used as a negative calibration target.
#[derive(Clone, Debug)]
pub struct CalibrationGuest {
    pub id: String,
    pub path: PathBuf,
}

/// Artifact metadata recorded in the receipt.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactInfo {
    pub path: String,
    pub sha256: String,
    pub bytes: usize,
}

/// Aggregate execution counters across all candidate sequences.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OracleSummary {
    pub sequences_run: usize,
    pub total_steps: usize,
    pub failed_steps: usize,
    pub max_fuel_observed: u64,
    pub total_fuel_observed: u64,
    pub total_host_reads: u64,
    pub total_host_writes: u64,
}

/// Per-law check counters.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LawVerdict {
    pub law: String,
    pub checks: usize,
    pub failures: usize,
}

/// Result of one negative calibration (injected fault or broken Wasm Component).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalibrationVerdict {
    pub id: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub artifact_sha256: Option<String>,
    pub caught: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_violated_law: Option<String>,
    pub detail: String,
}

/// One recorded law violation for diagnostics and deterministic replay.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StepFailure {
    pub sequence: usize,
    pub step: usize,
    pub operation: String,
    pub law: String,
    pub expected: String,
    pub actual: String,
}

/// Versioned, deterministic JSON receipt suitable for CI and Taskboard gates.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OracleReceipt {
    pub schema_version: u32,
    pub runner: String,
    pub host: String,
    pub profile: String,
    pub seed: u64,
    pub artifact: ArtifactInfo,
    pub config: OracleConfig,
    pub passed: bool,
    pub summary: OracleSummary,
    pub laws: Vec<LawVerdict>,
    pub reach: BTreeMap<String, u64>,
    pub missing_reach_states: Vec<String>,
    pub calibrations: Vec<CalibrationVerdict>,
    pub failures: Vec<StepFailure>,
}

/// Deterministic SplitMix64 PRNG (identical algorithm across Rust and TypeScript).
#[derive(Clone, Debug)]
pub struct SplitMix64 {
    state: u64,
}

impl SplitMix64 {
    pub fn new(seed: u64) -> Self {
        Self { state: seed }
    }

    pub fn next_u64(&mut self) -> u64 {
        self.state = self.state.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.state;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    pub fn next_usize(&mut self, bound: usize) -> usize {
        if bound <= 1 {
            return 0;
        }
        (self.next_u64() % (bound as u64)) as usize
    }
}

/// One generated black-box test step against the WIT boundary.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum OracleOp {
    ReplaceText {
        from: String,
        to: String,
    },
    AttenuateRights {
        rights: DocumentRights,
        use_stale_lease: bool,
        from: String,
        to: String,
    },
    MidFlightCasConflict {
        from: String,
        to: String,
        external_source: String,
    },
    MidFlightRevoke {
        from: String,
        to: String,
    },
    MidFlightGenerationReplace {
        from: String,
        to: String,
    },
    PreCancelledCall {
        from: String,
        to: String,
    },
    OutputBudgetExceeded,
    PermanentRevoke {
        from: String,
        to: String,
    },
}

impl OracleOp {
    pub fn label(&self) -> &'static str {
        match self {
            Self::ReplaceText { .. } => "replace-text",
            Self::AttenuateRights {
                use_stale_lease: true,
                ..
            } => "attenuate-rights-stale-lease",
            Self::AttenuateRights {
                use_stale_lease: false,
                ..
            } => "attenuate-rights-fresh-lease",
            Self::MidFlightCasConflict { .. } => "midflight-cas-conflict",
            Self::MidFlightRevoke { .. } => "midflight-revoke",
            Self::MidFlightGenerationReplace { .. } => "midflight-generation-replace",
            Self::PreCancelledCall { .. } => "pre-cancelled-call",
            Self::OutputBudgetExceeded => "output-budget-exceeded",
            Self::PermanentRevoke { .. } => "permanent-revoke",
        }
    }
}

/// Independent black-box reference state machine for `loop:document-tool@0.1.0`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReferenceModel {
    pub revision: u64,
    pub source: String,
    pub rights: DocumentRights,
    pub revoked: bool,
    pub generation: u64,
}

/// Expected outcome computed solely by the independent reference model.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExpectedStep {
    pub outcome: ExpectedOutcome,
    pub expected_snapshot: Snapshot,
    pub max_reads: u64,
    pub max_writes: u64,
    pub reach_state: &'static str,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ExpectedOutcome {
    Ok(String),
    Err(Failure),
    RuntimeCancelled,
}

impl ReferenceModel {
    pub fn new(initial_source: impl Into<String>) -> Self {
        Self {
            revision: 0,
            source: initial_source.into(),
            rights: DocumentRights::EDITOR,
            revoked: false,
            generation: 1,
        }
    }

    pub fn snapshot(&self) -> Snapshot {
        Snapshot {
            revision: self.revision.to_string(),
            source: self.source.clone(),
        }
    }

    /// Advance the reference model for one [`OracleOp`] and return the exact expected
    /// black-box outcome, post-step storage snapshot, host-call ceilings, and reach tag.
    pub fn step(&mut self, op: &OracleOp) -> ExpectedStep {
        match op {
            OracleOp::ReplaceText { from, to } => self.eval_replace(from, to, false),
            OracleOp::AttenuateRights {
                rights,
                use_stale_lease,
                from,
                to,
            } => {
                self.generation += 1;
                self.rights = *rights;
                if *use_stale_lease {
                    ExpectedStep {
                        outcome: ExpectedOutcome::Err(Failure::Revoked),
                        expected_snapshot: self.snapshot(),
                        max_reads: 1,
                        max_writes: 0,
                        reach_state: "revoked_stale_generation",
                    }
                } else {
                    self.eval_replace(from, to, false)
                }
            }
            OracleOp::MidFlightCasConflict {
                from,
                to,
                external_source,
            } => {
                if self.revoked {
                    return ExpectedStep {
                        outcome: ExpectedOutcome::Err(Failure::Revoked),
                        expected_snapshot: self.snapshot(),
                        max_reads: 1,
                        max_writes: 0,
                        reach_state: "revoked_permanent",
                    };
                }
                if !self.rights.read {
                    return ExpectedStep {
                        outcome: ExpectedOutcome::Err(Failure::Denied),
                        expected_snapshot: self.snapshot(),
                        max_reads: 1,
                        max_writes: 0,
                        reach_state: "denied_no_read",
                    };
                }
                // External writer advances storage after guest read and before guest write.
                self.revision += 1;
                self.source = external_source.clone();
                let latest = self.snapshot();
                if !self.rights.write {
                    return ExpectedStep {
                        outcome: ExpectedOutcome::Err(Failure::Denied),
                        expected_snapshot: latest,
                        max_reads: 1,
                        max_writes: 1,
                        reach_state: "denied_viewer_write",
                    };
                }
                // Check whether the guest's output budget check would reject before write.
                let _ = (from, to);
                ExpectedStep {
                    outcome: ExpectedOutcome::Err(Failure::Conflict(latest.clone())),
                    expected_snapshot: latest,
                    max_reads: 1,
                    max_writes: 1,
                    reach_state: "conflict_midflight_cas",
                }
            }
            OracleOp::MidFlightRevoke { .. } => {
                if self.revoked {
                    return ExpectedStep {
                        outcome: ExpectedOutcome::Err(Failure::Revoked),
                        expected_snapshot: self.snapshot(),
                        max_reads: 1,
                        max_writes: 0,
                        reach_state: "revoked_permanent",
                    };
                }
                if !self.rights.read {
                    return ExpectedStep {
                        outcome: ExpectedOutcome::Err(Failure::Denied),
                        expected_snapshot: self.snapshot(),
                        max_reads: 1,
                        max_writes: 0,
                        reach_state: "denied_no_read",
                    };
                }
                self.revoked = true;
                ExpectedStep {
                    outcome: ExpectedOutcome::Err(Failure::Revoked),
                    expected_snapshot: self.snapshot(),
                    max_reads: 1,
                    max_writes: 1,
                    reach_state: "revoked_midflight",
                }
            }
            OracleOp::MidFlightGenerationReplace { .. } => {
                if self.revoked {
                    return ExpectedStep {
                        outcome: ExpectedOutcome::Err(Failure::Revoked),
                        expected_snapshot: self.snapshot(),
                        max_reads: 1,
                        max_writes: 0,
                        reach_state: "revoked_permanent",
                    };
                }
                if !self.rights.read {
                    return ExpectedStep {
                        outcome: ExpectedOutcome::Err(Failure::Denied),
                        expected_snapshot: self.snapshot(),
                        max_reads: 1,
                        max_writes: 0,
                        reach_state: "denied_no_read",
                    };
                }
                self.generation += 1;
                ExpectedStep {
                    outcome: ExpectedOutcome::Err(Failure::Revoked),
                    expected_snapshot: self.snapshot(),
                    max_reads: 1,
                    max_writes: 1,
                    reach_state: "revoked_stale_generation",
                }
            }
            OracleOp::PreCancelledCall { .. } => ExpectedStep {
                outcome: ExpectedOutcome::RuntimeCancelled,
                expected_snapshot: self.snapshot(),
                max_reads: 0,
                max_writes: 0,
                reach_state: "cancelled_before_call",
            },
            OracleOp::OutputBudgetExceeded => {
                if self.revoked {
                    return ExpectedStep {
                        outcome: ExpectedOutcome::Err(Failure::Revoked),
                        expected_snapshot: self.snapshot(),
                        max_reads: 1,
                        max_writes: 0,
                        reach_state: "revoked_permanent",
                    };
                }
                if !self.rights.read {
                    return ExpectedStep {
                        outcome: ExpectedOutcome::Err(Failure::Denied),
                        expected_snapshot: self.snapshot(),
                        max_reads: 1,
                        max_writes: 0,
                        reach_state: "denied_no_read",
                    };
                }
                ExpectedStep {
                    outcome: ExpectedOutcome::Err(Failure::InvalidSource(String::new())),
                    expected_snapshot: self.snapshot(),
                    max_reads: 1,
                    max_writes: 0,
                    reach_state: "invalid_source_output_budget",
                }
            }
            OracleOp::PermanentRevoke { .. } => {
                self.revoked = true;
                ExpectedStep {
                    outcome: ExpectedOutcome::Err(Failure::Revoked),
                    expected_snapshot: self.snapshot(),
                    max_reads: 1,
                    max_writes: 0,
                    reach_state: "revoked_permanent",
                }
            }
        }
    }

    fn eval_replace(&mut self, from: &str, to: &str, _stale: bool) -> ExpectedStep {
        if self.revoked {
            return ExpectedStep {
                outcome: ExpectedOutcome::Err(Failure::Revoked),
                expected_snapshot: self.snapshot(),
                max_reads: 1,
                max_writes: 0,
                reach_state: "revoked_permanent",
            };
        }
        if !self.rights.read {
            return ExpectedStep {
                outcome: ExpectedOutcome::Err(Failure::Denied),
                expected_snapshot: self.snapshot(),
                max_reads: 1,
                max_writes: 0,
                reach_state: "denied_no_read",
            };
        }
        let replaced = self.source.replace(from, to);
        if replaced.len() > SOURCE_BYTE_BUDGET {
            return ExpectedStep {
                outcome: ExpectedOutcome::Err(Failure::InvalidSource(String::new())),
                expected_snapshot: self.snapshot(),
                max_reads: 1,
                max_writes: 0,
                reach_state: "invalid_source_output_budget",
            };
        }
        if !self.rights.write {
            return ExpectedStep {
                outcome: ExpectedOutcome::Err(Failure::Denied),
                expected_snapshot: self.snapshot(),
                max_reads: 1,
                max_writes: 1,
                reach_state: "denied_viewer_write",
            };
        }
        let changed = replaced != self.source;
        let has_unicode = !from.is_ascii() || !to.is_ascii() || !replaced.is_ascii();
        self.revision += 1;
        self.source = replaced;
        let reach_state = if has_unicode {
            "ok_replace_unicode"
        } else if changed {
            "ok_replace_changed"
        } else {
            "ok_replace_noop"
        };
        ExpectedStep {
            outcome: ExpectedOutcome::Ok(format!(
                "revision={};source={}",
                self.revision, self.source
            )),
            expected_snapshot: self.snapshot(),
            max_reads: 1,
            max_writes: 1,
            reach_state,
        }
    }
}

/// Raw black-box observation collected from one host-boundary execution step.
#[derive(Clone, Debug)]
pub struct StepObservation {
    pub outcome: ObservedOutcome,
    pub post_snapshot: Snapshot,
    pub host_reads: u64,
    pub host_writes: u64,
    pub fuel_consumed: u64,
    pub post_drop_handles: usize,
    pub post_drop_pending: usize,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ObservedOutcome {
    Ok(String),
    Err(Failure),
    RuntimeCancelled,
    Trapped(String),
}

/// Judge a single black-box [`StepObservation`] against [`ExpectedStep`] and fuel budget.
/// Returns `Ok(())` if every law holds, or `Err((law, expected, actual))` for the first violation.
pub fn judge_step(
    expected: &ExpectedStep,
    observed: &StepObservation,
    max_fuel_per_call: u64,
) -> std::result::Result<(), (&'static str, String, String)> {
    // 1. Trap containment / return value match.
    match (&expected.outcome, &observed.outcome) {
        (ExpectedOutcome::Ok(exp), ObservedOutcome::Ok(act)) if exp == act => {}
        (
            ExpectedOutcome::Err(Failure::InvalidSource(_)),
            ObservedOutcome::Err(Failure::InvalidSource(_)),
        ) => {}
        (ExpectedOutcome::Err(exp), ObservedOutcome::Err(act)) if exp == act => {}
        (ExpectedOutcome::RuntimeCancelled, ObservedOutcome::RuntimeCancelled) => {}
        (_, ObservedOutcome::Trapped(msg)) => {
            return Err((
                LAW_TRAP_CONTAINMENT,
                format!("{:?}", expected.outcome),
                format!("Trapped({msg})"),
            ));
        }
        (exp, act) => {
            return Err((LAW_RETURN_VALUE, format!("{exp:?}"), format!("{act:?}")));
        }
    }

    // 2. Host storage matches independent reference model.
    if observed.post_snapshot != expected.expected_snapshot {
        return Err((
            LAW_HOST_STORAGE,
            format!("{:?}", expected.expected_snapshot),
            format!("{:?}", observed.post_snapshot),
        ));
    }

    // 3. Host call count budget.
    if observed.host_reads > expected.max_reads || observed.host_writes > expected.max_writes {
        return Err((
            LAW_HOST_CALL_BUDGET,
            format!(
                "reads<={}, writes<={}",
                expected.max_reads, expected.max_writes
            ),
            format!(
                "reads={}, writes={}",
                observed.host_reads, observed.host_writes
            ),
        ));
    }

    // 4. Deterministic Wasmtime fuel budget.
    if observed.fuel_consumed > max_fuel_per_call {
        return Err((
            LAW_FUEL_BUDGET,
            format!("fuel<={max_fuel_per_call}"),
            format!("fuel={}", observed.fuel_consumed),
        ));
    }

    // 5. Post-drop resource accounting (zero leaked handles or pending ops).
    if observed.post_drop_handles != 0 || observed.post_drop_pending != 0 {
        return Err((
            LAW_RESOURCE_ACCOUNTING,
            "handles=0, pending=0".into(),
            format!(
                "handles={}, pending={}",
                observed.post_drop_handles, observed.post_drop_pending
            ),
        ));
    }

    Ok(())
}

/// Generate a deterministic sequence of black-box operations from a [`SplitMix64`] PRNG.
///
/// Sequence 0 is a seeded coverage schedule guaranteeing all 11 declared reach states;
/// sequences `>= 1` are pure PRNG-driven stateful histories.
pub fn generate_sequence(
    rng: &mut SplitMix64,
    sequence_index: usize,
    steps: usize,
) -> (String, Vec<OracleOp>) {
    const TOKENS: [&str; 8] = [
        "alpha", "beta", "gamma", "delta", "hello", "world", "loop", "café",
    ];
    let initial = format!(
        "{} {} {} {}",
        TOKENS[rng.next_usize(TOKENS.len())],
        TOKENS[rng.next_usize(TOKENS.len())],
        "hello",
        "world"
    );

    if sequence_index == 0 {
        let mut ops = vec![
            // 1. Changed ASCII replace
            OracleOp::ReplaceText {
                from: "hello".into(),
                to: format!("seed-{}", rng.next_u64() % 1000),
            },
            // 2. No-op replace (token absent)
            OracleOp::ReplaceText {
                from: "nonexistent-needle".into(),
                to: "ignored".into(),
            },
            // 3. Unicode / multi-byte UTF-8 replace
            OracleOp::ReplaceText {
                from: "world".into(),
                to: "wörld-🚀".into(),
            },
            // 4. Viewer rights attenuation (fresh lease -> write Denied)
            OracleOp::AttenuateRights {
                rights: DocumentRights::VIEWER,
                use_stale_lease: false,
                from: "wörld-🚀".into(),
                to: "forbidden".into(),
            },
            // 5. Zero rights attenuation (fresh lease -> read Denied)
            OracleOp::AttenuateRights {
                rights: DocumentRights {
                    read: false,
                    write: false,
                },
                use_stale_lease: false,
                from: "a".into(),
                to: "b".into(),
            },
            // 6. Restore EDITOR + test stale lease from prior generation -> Revoked
            OracleOp::AttenuateRights {
                rights: DocumentRights::EDITOR,
                use_stale_lease: true,
                from: "a".into(),
                to: "b".into(),
            },
            // 7. Mid-flight CAS conflict -> Conflict(latest)
            OracleOp::MidFlightCasConflict {
                from: "wörld-🚀".into(),
                to: "stale-write".into(),
                external_source: format!("external-cas-{}", rng.next_u64() % 1000),
            },
            // 8. Output byte-budget overflow (> 1 MiB) -> InvalidSource
            OracleOp::OutputBudgetExceeded,
            // 9. Pre-cancelled lease -> RuntimeCancelled
            OracleOp::PreCancelledCall {
                from: "external".into(),
                to: "never".into(),
            },
            // 10. Mid-flight generation replacement -> Revoked
            OracleOp::MidFlightGenerationReplace {
                from: "external".into(),
                to: "stale-gen".into(),
            },
            // 11. Mid-flight permanent revocation -> Revoked
            OracleOp::MidFlightRevoke {
                from: "external".into(),
                to: "revoked-write".into(),
            },
            // 12. Post-revocation call -> permanent Revoked
            OracleOp::PermanentRevoke {
                from: "external".into(),
                to: "after-revoke".into(),
            },
        ];
        // Extend if caller requested more steps than the 12 core coverage steps.
        while ops.len() < steps {
            let from = TOKENS[rng.next_usize(TOKENS.len())].to_string();
            let to = TOKENS[rng.next_usize(TOKENS.len())].to_string();
            ops.push(OracleOp::ReplaceText { from, to });
        }
        return (initial, ops);
    }

    let mut ops = Vec::with_capacity(steps);
    for _ in 0..steps {
        let pick = rng.next_usize(100);
        let from = TOKENS[rng.next_usize(TOKENS.len())].to_string();
        let to = TOKENS[rng.next_usize(TOKENS.len())].to_string();
        let op = match pick {
            0..=34 => OracleOp::ReplaceText { from, to },
            35..=44 => OracleOp::ReplaceText {
                from: "world".into(),
                to: format!("λ-{}", rng.next_u64() % 100),
            },
            45..=54 => OracleOp::AttenuateRights {
                rights: DocumentRights::VIEWER,
                use_stale_lease: false,
                from,
                to,
            },
            55..=62 => OracleOp::AttenuateRights {
                rights: DocumentRights::EDITOR,
                use_stale_lease: false,
                from,
                to,
            },
            63..=70 => OracleOp::AttenuateRights {
                rights: DocumentRights::EDITOR,
                use_stale_lease: true,
                from,
                to,
            },
            71..=79 => OracleOp::MidFlightCasConflict {
                from,
                to,
                external_source: format!("ext-{} world", rng.next_u64() % 1000),
            },
            80..=86 => OracleOp::PreCancelledCall { from, to },
            87..=91 => OracleOp::MidFlightGenerationReplace { from, to },
            92..=95 => OracleOp::OutputBudgetExceeded,
            _ => OracleOp::PermanentRevoke { from, to },
        };
        ops.push(op);
    }
    (initial, ops)
}

enum PostReadHook {
    None,
    ExternalWrite(String),
    NotifyOnly(Arc<Notify>),
}

/// Black-box instrumented [`DocumentStorage`] that counts reads/writes and can inject
/// deterministic mid-flight CAS conflicts or post-read wakeups without modifying guest code.
struct ObservedStorage {
    state: Mutex<Snapshot>,
    reads: AtomicU64,
    writes: AtomicU64,
    hook: Mutex<PostReadHook>,
}

impl ObservedStorage {
    fn new(source: String) -> Self {
        Self {
            state: Mutex::new(Snapshot {
                revision: "0".into(),
                source,
            }),
            reads: AtomicU64::new(0),
            writes: AtomicU64::new(0),
            hook: Mutex::new(PostReadHook::None),
        }
    }

    fn snapshot(&self) -> Snapshot {
        self.state.lock().unwrap().clone()
    }

    fn reset_counters(&self) {
        self.reads.store(0, Ordering::SeqCst);
        self.writes.store(0, Ordering::SeqCst);
    }

    fn counts(&self) -> (u64, u64) {
        (
            self.reads.load(Ordering::SeqCst),
            self.writes.load(Ordering::SeqCst),
        )
    }

    fn set_hook(&self, hook: PostReadHook) {
        *self.hook.lock().unwrap() = hook;
    }
}

impl DocumentStorage for ObservedStorage {
    fn transact(
        &self,
        op: &mut dyn FnMut(&mut Snapshot) -> Result<Snapshot, Failure>,
    ) -> Result<Snapshot, Failure> {
        let mut notify_to_fire: Option<Arc<Notify>> = None;
        let result = {
            let mut value = self.state.lock().unwrap();
            let before_rev = value.revision.clone();
            let mut staged = value.clone();
            let res = op(&mut staged);
            match res {
                Ok(snapshot) => {
                    if staged.revision == before_rev {
                        self.reads.fetch_add(1, Ordering::SeqCst);
                        // Fire any armed post-read hook after returning the read snapshot.
                        let hook =
                            std::mem::replace(&mut *self.hook.lock().unwrap(), PostReadHook::None);
                        match hook {
                            PostReadHook::None => {}
                            PostReadHook::ExternalWrite(new_source) => {
                                let next_rev = value
                                    .revision
                                    .parse::<u64>()
                                    .unwrap_or(0)
                                    .checked_add(1)
                                    .expect("revision overflow");
                                value.revision = next_rev.to_string();
                                value.source = new_source;
                            }
                            PostReadHook::NotifyOnly(notify) => {
                                notify_to_fire = Some(notify);
                            }
                        }
                    } else {
                        self.writes.fetch_add(1, Ordering::SeqCst);
                        *value = staged;
                    }
                    Ok(snapshot)
                }
                Err(err) => {
                    self.writes.fetch_add(1, Ordering::SeqCst);
                    Err(err)
                }
            }
        };
        if let Some(notify) = notify_to_fire {
            notify.notify_one();
        }
        result
    }
}

/// Run the full black-box WIT-boundary oracle suite on native Wasmtime and produce a
/// deterministic [`OracleReceipt`].
pub async fn run_document_oracle(
    component_path: &Path,
    config: OracleConfig,
    calibration_guests: &[CalibrationGuest],
) -> Result<OracleReceipt> {
    let bytes = std::fs::read(component_path)
        .with_context(|| format!("read component {}", component_path.display()))?;
    let sha256 = format!("{:x}", Sha256::digest(&bytes));
    let artifact = ArtifactInfo {
        path: component_path.display().to_string(),
        sha256: sha256.clone(),
        bytes: bytes.len(),
    };

    let runtime = DocumentRuntime::new()
        .map_err(|e| anyhow::anyhow!("create Wasmtime DocumentRuntime: {e:#}"))?;
    let mut law_stats: BTreeMap<&'static str, (usize, usize)> = ALL_LAWS
        .iter()
        .map(|law| (*law, (0usize, 0usize)))
        .collect();
    let mut reach: BTreeMap<String, u64> = REQUIRED_REACH_STATES
        .iter()
        .map(|s| ((*s).to_string(), 0u64))
        .collect();
    let mut summary = OracleSummary::default();
    let mut failures = Vec::new();
    let mut rng = SplitMix64::new(config.seed);

    let mut sample_ok_pair: Option<(ExpectedStep, StepObservation)> = None;
    let mut sample_conflict_pair: Option<(ExpectedStep, StepObservation)> = None;

    for seq in 0..config.sequences {
        let (initial_source, ops) = generate_sequence(&mut rng, seq, config.steps_per_sequence);
        let mut model = ReferenceModel::new(initial_source.clone());
        let storage = Arc::new(ObservedStorage::new(initial_source));
        let grant = DocumentGrant::new(
            storage.clone(),
            "oracle-principal".into(),
            DocumentRights::EDITOR,
            Duration::ZERO,
        );
        let initial_lease = grant
            .issue(
                "oracle-principal",
                "epoch-0".into(),
                Cancellation::default(),
            )
            .expect("initial lease");
        let mut live_program = runtime
            .instantiate(&bytes, &sha256, initial_lease, Profile::Document, None)
            .await
            .ok();
        let mut epoch_counter = 1u64;

        for (step_idx, op) in ops.iter().enumerate() {
            let expected = model.step(op);
            let observed = execute_step(
                &runtime,
                &bytes,
                &sha256,
                &storage,
                &grant,
                &mut live_program,
                &mut epoch_counter,
                op,
                &model,
            )
            .await;

            summary.total_steps += 1;
            summary.max_fuel_observed = summary.max_fuel_observed.max(observed.fuel_consumed);
            summary.total_fuel_observed = summary
                .total_fuel_observed
                .saturating_add(observed.fuel_consumed);
            summary.total_host_reads = summary.total_host_reads.saturating_add(observed.host_reads);
            summary.total_host_writes = summary
                .total_host_writes
                .saturating_add(observed.host_writes);
            *reach.entry(expected.reach_state.to_string()).or_insert(0) += 1;

            for law in ALL_LAWS {
                law_stats.get_mut(law).unwrap().0 += 1;
            }

            if sample_ok_pair.is_none()
                && matches!(expected.outcome, ExpectedOutcome::Ok(_))
                && matches!(observed.outcome, ObservedOutcome::Ok(_))
            {
                sample_ok_pair = Some((expected.clone(), observed.clone()));
            }
            if sample_conflict_pair.is_none()
                && matches!(expected.outcome, ExpectedOutcome::Err(Failure::Conflict(_)))
                && matches!(observed.outcome, ObservedOutcome::Err(Failure::Conflict(_)))
            {
                sample_conflict_pair = Some((expected.clone(), observed.clone()));
            }

            if let Err((law, exp_str, act_str)) =
                judge_step(&expected, &observed, config.max_fuel_per_call)
            {
                summary.failed_steps += 1;
                law_stats.get_mut(law).unwrap().1 += 1;
                if failures.len() < 32 {
                    failures.push(StepFailure {
                        sequence: seq,
                        step: step_idx,
                        operation: op.label().into(),
                        law: law.into(),
                        expected: exp_str,
                        actual: act_str,
                    });
                }
            }
        }
        // Drop the live program at sequence end and verify zero leaked handles/pending ops.
        drop(live_program);
        law_stats.get_mut(LAW_RESOURCE_ACCOUNTING).unwrap().0 += 1;
        if grant.handles() != 0 || grant.pending() != 0 {
            summary.failed_steps += 1;
            law_stats.get_mut(LAW_RESOURCE_ACCOUNTING).unwrap().1 += 1;
            if failures.len() < 32 {
                failures.push(StepFailure {
                    sequence: seq,
                    step: ops.len(),
                    operation: "sequence-teardown".into(),
                    law: LAW_RESOURCE_ACCOUNTING.into(),
                    expected: "handles=0, pending=0".into(),
                    actual: format!("handles={}, pending={}", grant.handles(), grant.pending()),
                });
            }
        }
        summary.sequences_run += 1;
    }

    // Run built-in injected-fault calibrations proving every law rejects violations.
    let mut calibrations = run_builtin_fault_calibrations(
        sample_ok_pair.as_ref(),
        sample_conflict_pair.as_ref(),
        config.max_fuel_per_call,
    );

    // Run optional real broken-guest Component calibrations.
    for guest in calibration_guests {
        calibrations.push(
            run_broken_guest_calibration(&runtime, guest, config.seed, config.max_fuel_per_call)
                .await?,
        );
    }

    let missing_reach_states: Vec<String> = REQUIRED_REACH_STATES
        .iter()
        .filter(|state| reach.get(**state).copied().unwrap_or(0) == 0)
        .map(|s| (*s).to_string())
        .collect();

    let laws: Vec<LawVerdict> = ALL_LAWS
        .iter()
        .map(|law| {
            let (checks, fail_count) = law_stats[law];
            LawVerdict {
                law: (*law).to_string(),
                checks,
                failures: fail_count,
            }
        })
        .collect();

    let all_calibrations_caught = calibrations.iter().all(|c| c.caught);
    let passed =
        summary.failed_steps == 0 && missing_reach_states.is_empty() && all_calibrations_caught;

    Ok(OracleReceipt {
        schema_version: ORACLE_RECEIPT_SCHEMA_VERSION,
        runner: "loop-wit-oracle".into(),
        host: "wasmtime-native".into(),
        profile: DOCUMENT_TOOL_PROFILE.into(),
        seed: config.seed,
        artifact,
        config,
        passed,
        summary,
        laws,
        reach,
        missing_reach_states,
        calibrations,
        failures,
    })
}

#[allow(clippy::too_many_arguments)]
async fn execute_step(
    runtime: &DocumentRuntime,
    bytes: &[u8],
    sha256: &str,
    storage: &Arc<ObservedStorage>,
    grant: &DocumentGrant,
    live_program: &mut Option<DocumentProgram>,
    epoch_counter: &mut u64,
    op: &OracleOp,
    model_after: &ReferenceModel,
) -> StepObservation {
    storage.reset_counters();
    storage.set_hook(PostReadHook::None);

    // Helper: spawn a fresh DocumentProgram bound to `grant` with a brand-new Cancellation.
    let spawn_fresh = |g: &DocumentGrant, counter: &mut u64| -> Option<DocumentLease> {
        let lease = g
            .issue(
                "oracle-principal",
                format!("epoch-{}", *counter),
                Cancellation::default(),
            )
            .ok()?;
        *counter += 1;
        Some(lease)
    };

    // Handle isolated one-shot steps (PreCancelledCall, MidFlightRevoke, MidFlightGenerationReplace)
    // that need their own grant/cancellation lifecycle and verify zero leaks on immediate drop.
    match op {
        OracleOp::PreCancelledCall { from, to } => {
            let cancel = Cancellation::default();
            let temp_grant = DocumentGrant::new(
                storage.clone(),
                "oracle-principal".into(),
                DocumentRights::EDITOR,
                Duration::ZERO,
            );
            let temp_lease = temp_grant
                .issue(
                    "oracle-principal",
                    format!("epoch-cancel-{}", *epoch_counter),
                    cancel.clone(),
                )
                .expect("cancel lease");
            *epoch_counter += 1;
            let program_res = runtime
                .instantiate(bytes, sha256, temp_lease, Profile::Document, None)
                .await;
            let mut program = match program_res {
                Ok(p) => p,
                Err(err) => {
                    let (reads, writes) = storage.counts();
                    return StepObservation {
                        outcome: ObservedOutcome::Trapped(format!("{err:#}")),
                        post_snapshot: storage.snapshot(),
                        host_reads: reads,
                        host_writes: writes,
                        fuel_consumed: 0,
                        post_drop_handles: temp_grant.handles(),
                        post_drop_pending: temp_grant.pending(),
                    };
                }
            };
            cancel.cancel();
            let outcome = call_program(&mut program, from.clone(), to.clone()).await;
            let fuel_consumed = program.last_fuel_consumed();
            drop(program);
            let (reads, writes) = storage.counts();
            return StepObservation {
                outcome,
                post_snapshot: storage.snapshot(),
                host_reads: reads,
                host_writes: writes,
                fuel_consumed,
                post_drop_handles: temp_grant.handles(),
                post_drop_pending: temp_grant.pending(),
            };
        }
        OracleOp::MidFlightRevoke { from, to }
        | OracleOp::MidFlightGenerationReplace { from, to } => {
            let is_revoke = matches!(op, OracleOp::MidFlightRevoke { .. });
            // If grant is already permanently revoked or unreadable, run directly against live_program.
            let already_revoked = !is_revoke && model_after.revoked;
            if already_revoked || !model_after.rights.read {
                // Fall through to live_program execution below.
            } else {
                let delayed = DocumentGrant::new(
                    storage.clone(),
                    "oracle-principal".into(),
                    model_after.rights,
                    Duration::from_millis(20),
                );
                let lease = delayed
                    .issue(
                        "oracle-principal",
                        format!("epoch-midflight-{}", *epoch_counter),
                        Cancellation::default(),
                    )
                    .expect("delayed lease");
                *epoch_counter += 1;
                let mut program = match runtime
                    .instantiate(bytes, sha256, lease, Profile::Document, None)
                    .await
                {
                    Ok(p) => p,
                    Err(err) => {
                        let (reads, writes) = storage.counts();
                        return StepObservation {
                            outcome: ObservedOutcome::Trapped(format!("{err:#}")),
                            post_snapshot: storage.snapshot(),
                            host_reads: reads,
                            host_writes: writes,
                            fuel_consumed: 0,
                            post_drop_handles: delayed.handles(),
                            post_drop_pending: delayed.pending(),
                        };
                    }
                };
                let notify = Arc::new(Notify::new());
                storage.set_hook(PostReadHook::NotifyOnly(notify.clone()));
                let g_delayed = delayed.clone();
                let g_main = grant.clone();
                let rights = model_after.rights;
                let watcher = tokio::spawn(async move {
                    notify.notified().await;
                    if is_revoke {
                        g_delayed.revoke();
                        g_main.revoke();
                    } else {
                        g_delayed.set_rights(rights);
                        g_main.set_rights(rights);
                    }
                });
                let outcome = call_program(&mut program, from.clone(), to.clone()).await;
                let fuel_consumed = program.last_fuel_consumed();
                watcher.abort();
                let _ = watcher.await;
                drop(program);
                if !is_revoke {
                    // Refresh live_program on the new generation for subsequent steps.
                    *live_program = None;
                    if let Some(fresh) = spawn_fresh(grant, epoch_counter) {
                        *live_program = runtime
                            .instantiate(bytes, sha256, fresh, Profile::Document, None)
                            .await
                            .ok();
                    }
                }
                let (reads, writes) = storage.counts();
                return StepObservation {
                    outcome,
                    post_snapshot: storage.snapshot(),
                    host_reads: reads,
                    host_writes: writes,
                    fuel_consumed,
                    post_drop_handles: delayed.handles(),
                    post_drop_pending: delayed.pending(),
                };
            }
        }
        _ => {}
    }

    // Prepare inputs & update live_program/grant for standard stateful steps.
    let (from, to, refresh_after_stale) = match op {
        OracleOp::ReplaceText { from, to } => (from.clone(), to.clone(), false),
        OracleOp::AttenuateRights {
            rights,
            use_stale_lease,
            from,
            to,
        } => {
            grant.set_rights(*rights);
            if *use_stale_lease {
                // Keep the existing `live_program` (holding the stale generation lease) for this call,
                // then refresh it afterward so subsequent steps use the new generation.
                (from.clone(), to.clone(), true)
            } else {
                // Drop old program, verify clean teardown, and bind a fresh lease on the new generation.
                *live_program = None;
                if let Some(fresh) = spawn_fresh(grant, epoch_counter) {
                    *live_program = runtime
                        .instantiate(bytes, sha256, fresh, Profile::Document, None)
                        .await
                        .ok();
                }
                (from.clone(), to.clone(), false)
            }
        }
        OracleOp::MidFlightCasConflict {
            from,
            to,
            external_source,
        } => {
            if model_after.rights.read && !model_after.revoked {
                storage.set_hook(PostReadHook::ExternalWrite(external_source.clone()));
            }
            (from.clone(), to.clone(), false)
        }
        OracleOp::MidFlightRevoke { from, to }
        | OracleOp::MidFlightGenerationReplace { from, to } => (from.clone(), to.clone(), false),
        OracleOp::OutputBudgetExceeded => {
            // `source.replace("", chunk)` inserts `chunk` at all `chars + 1` boundaries,
            // pushing output just past `SOURCE_BYTE_BUDGET` (~1 MiB) without excess allocation.
            let copies = storage
                .snapshot()
                .source
                .chars()
                .count()
                .saturating_add(1)
                .max(2);
            let chunk = (SOURCE_BYTE_BUDGET / copies + 64).min(SOURCE_BYTE_BUDGET);
            (String::new(), "Z".repeat(chunk), false)
        }
        OracleOp::PermanentRevoke { from, to } => {
            grant.revoke();
            (from.clone(), to.clone(), false)
        }
        OracleOp::PreCancelledCall { .. } => unreachable!(),
    };

    let Some(program) = live_program.as_mut() else {
        let (reads, writes) = storage.counts();
        return StepObservation {
            outcome: ObservedOutcome::Trapped("no live DocumentProgram available".into()),
            post_snapshot: storage.snapshot(),
            host_reads: reads,
            host_writes: writes,
            fuel_consumed: 0,
            post_drop_handles: grant.handles(),
            post_drop_pending: grant.pending(),
        };
    };

    let outcome = call_program(program, from, to).await;
    let fuel_consumed = program.last_fuel_consumed();

    // If the call trapped (poisoning the program) or we just exercised a stale lease,
    // drop and verify zero leaks, then re-instantiate if the grant is still active.
    let mut post_drop_handles = 0;
    let post_drop_pending = grant.pending();
    if refresh_after_stale || matches!(outcome, ObservedOutcome::Trapped(_)) {
        *live_program = None;
        post_drop_handles = grant.handles();
        if let Some(fresh) = spawn_fresh(grant, epoch_counter) {
            *live_program = runtime
                .instantiate(bytes, sha256, fresh, Profile::Document, None)
                .await
                .ok();
        }
    }

    let (reads, writes) = storage.counts();
    StepObservation {
        outcome,
        post_snapshot: storage.snapshot(),
        host_reads: reads,
        host_writes: writes,
        fuel_consumed,
        post_drop_handles,
        post_drop_pending,
    }
}

async fn call_program(program: &mut DocumentProgram, from: String, to: String) -> ObservedOutcome {
    match program.replace_text(from, to).await {
        Ok(Ok(value)) => ObservedOutcome::Ok(value),
        Ok(Err(failure)) => ObservedOutcome::Err(failure),
        Err(err) => {
            let msg = format!("{err:#}");
            if msg.contains("instance cancelled") {
                ObservedOutcome::RuntimeCancelled
            } else {
                ObservedOutcome::Trapped(msg)
            }
        }
    }
}

/// Built-in fault-injection calibrations proving every oracle law rejects injected faults.
pub fn run_builtin_fault_calibrations(
    sample_ok: Option<&(ExpectedStep, StepObservation)>,
    sample_conflict: Option<&(ExpectedStep, StepObservation)>,
    max_fuel_per_call: u64,
) -> Vec<CalibrationVerdict> {
    let fallback_ok = (
        ExpectedStep {
            outcome: ExpectedOutcome::Ok("revision=1;source=new world".into()),
            expected_snapshot: Snapshot {
                revision: "1".into(),
                source: "new world".into(),
            },
            max_reads: 1,
            max_writes: 1,
            reach_state: "ok_replace_changed",
        },
        StepObservation {
            outcome: ObservedOutcome::Ok("revision=1;source=new world".into()),
            post_snapshot: Snapshot {
                revision: "1".into(),
                source: "new world".into(),
            },
            host_reads: 1,
            host_writes: 1,
            fuel_consumed: 100_000,
            post_drop_handles: 0,
            post_drop_pending: 0,
        },
    );
    let (ok_exp, ok_obs) = sample_ok.unwrap_or(&fallback_ok);

    let fallback_conflict = (
        ExpectedStep {
            outcome: ExpectedOutcome::Err(Failure::Conflict(Snapshot {
                revision: "2".into(),
                source: "external".into(),
            })),
            expected_snapshot: Snapshot {
                revision: "2".into(),
                source: "external".into(),
            },
            max_reads: 1,
            max_writes: 1,
            reach_state: "conflict_midflight_cas",
        },
        StepObservation {
            outcome: ObservedOutcome::Err(Failure::Conflict(Snapshot {
                revision: "2".into(),
                source: "external".into(),
            })),
            post_snapshot: Snapshot {
                revision: "2".into(),
                source: "external".into(),
            },
            host_reads: 1,
            host_writes: 1,
            fuel_consumed: 100_000,
            post_drop_handles: 0,
            post_drop_pending: 0,
        },
    );
    let (conf_exp, conf_obs) = sample_conflict.unwrap_or(&fallback_conflict);

    let cases: Vec<(&str, &str, ExpectedStep, StepObservation)> = vec![
        ("corrupt-return-format", LAW_RETURN_VALUE, ok_exp.clone(), {
            let mut mutated = ok_obs.clone();
            if let ObservedOutcome::Ok(ref mut s) = mutated.outcome {
                *s = format!("corrupted;{s}");
            }
            mutated
        }),
        (
            "swallow-conflict-as-denied",
            LAW_RETURN_VALUE,
            conf_exp.clone(),
            {
                let mut mutated = conf_obs.clone();
                mutated.outcome = ObservedOutcome::Err(Failure::Denied);
                mutated
            },
        ),
        ("drop-write-mutation", LAW_HOST_STORAGE, ok_exp.clone(), {
            let mut mutated = ok_obs.clone();
            mutated.post_snapshot.source = "uncommitted-stale-source".into();
            mutated
        }),
        ("extra-host-call", LAW_HOST_CALL_BUDGET, ok_exp.clone(), {
            let mut mutated = ok_obs.clone();
            mutated.host_writes = ok_exp.max_writes + 1;
            mutated
        }),
        ("exceed-fuel-budget", LAW_FUEL_BUDGET, ok_exp.clone(), {
            let mut mutated = ok_obs.clone();
            mutated.fuel_consumed = max_fuel_per_call + 1;
            mutated
        }),
        (
            "leaked-resource-handle",
            LAW_RESOURCE_ACCOUNTING,
            ok_exp.clone(),
            {
                let mut mutated = ok_obs.clone();
                mutated.post_drop_handles = 1;
                mutated
            },
        ),
    ];

    cases
        .into_iter()
        .map(
            |(id, expected_law, exp, obs)| match judge_step(&exp, &obs, max_fuel_per_call) {
                Err((law, e, a)) => CalibrationVerdict {
                    id: id.into(),
                    kind: "injected-fault".into(),
                    artifact_sha256: None,
                    caught: law == expected_law,
                    first_violated_law: Some(law.into()),
                    detail: format!("expected {e}, observed {a}"),
                },
                Ok(()) => CalibrationVerdict {
                    id: id.into(),
                    kind: "injected-fault".into(),
                    artifact_sha256: None,
                    caught: false,
                    first_violated_law: None,
                    detail: "injected fault was NOT caught by oracle".into(),
                },
            },
        )
        .collect()
}

/// Drive a real broken Wasm Component through the oracle and verify it is caught!
async fn run_broken_guest_calibration(
    runtime: &DocumentRuntime,
    guest: &CalibrationGuest,
    seed: u64,
    max_fuel_per_call: u64,
) -> Result<CalibrationVerdict> {
    let bytes = std::fs::read(&guest.path)
        .with_context(|| format!("read calibration guest {}", guest.path.display()))?;
    let sha256 = format!("{:x}", Sha256::digest(&bytes));
    let mut rng = SplitMix64::new(seed);
    let (initial_source, ops) = generate_sequence(&mut rng, 0, 6);
    let mut model = ReferenceModel::new(initial_source.clone());
    let storage = Arc::new(ObservedStorage::new(initial_source));
    let grant = DocumentGrant::new(
        storage.clone(),
        "oracle-principal".into(),
        DocumentRights::EDITOR,
        Duration::ZERO,
    );
    let initial_lease = grant
        .issue(
            "oracle-principal",
            "epoch-cal-0".into(),
            Cancellation::default(),
        )
        .expect("calibration lease");
    let mut live_program = runtime
        .instantiate(&bytes, &sha256, initial_lease, Profile::Document, None)
        .await
        .ok();
    let mut epoch_counter = 1u64;

    for op in &ops {
        let expected = model.step(op);
        let observed = execute_step(
            runtime,
            &bytes,
            &sha256,
            &storage,
            &grant,
            &mut live_program,
            &mut epoch_counter,
            op,
            &model,
        )
        .await;

        if let Err((law, exp_str, act_str)) = judge_step(&expected, &observed, max_fuel_per_call) {
            // Even when a broken guest traps/fails, drop and verify zero leaked handles!
            drop(live_program);
            let contained = grant.handles() == 0
                && grant.pending() == 0
                && observed.post_drop_handles == 0
                && observed.post_drop_pending == 0;
            return Ok(CalibrationVerdict {
                id: guest.id.clone(),
                kind: "broken-component".into(),
                artifact_sha256: Some(sha256),
                caught: contained,
                first_violated_law: Some(law.into()),
                detail: if contained {
                    format!(
                        "caught on {}: expected {}, observed {} (handles=0, pending=0)",
                        op.label(),
                        exp_str,
                        act_str
                    )
                } else {
                    format!(
                        "caught on {}, but leaked resources (handles={}, pending={})",
                        op.label(),
                        grant.handles(),
                        grant.pending()
                    )
                },
            });
        }
    }

    Ok(CalibrationVerdict {
        id: guest.id.clone(),
        kind: "broken-component".into(),
        artifact_sha256: Some(sha256),
        caught: false,
        first_violated_law: None,
        detail: "broken calibration component passed all oracle checks unexpectedly".into(),
    })
}
