//! One host-owned workspace session; optional authenticated loopback transport.
//!
//! The handler is trusted host code, **not** sandboxed. It owns plan semantics,
//! policy, generation checks, execution and cleanup. A plan grants nothing.
//! Share a watch by reusing its request ID and identical input and approval;
//! a different ID requests a *new* operation. Disconnect never cancels work.
//! Observe after a lost reply, never issue a fresh ID to retry uncertain effects.
//!
//! Keep one private journal directory per workspace across restarts. An exclusive
//! lock and synced atomic replacement on a local filesystem protect against process
//! interruption, not filesystem rollback, tampering or power loss. Up to 512 IDs
//! are retained without eviction. Receipts retain status and request digest only;
//! progress and output are session-local. Reconcile unknown effects out of band.
mod http;
mod journal;
mod service;
mod transport;

use anyhow::{Result, ensure};
pub use loop_core::task_dag::CancellationToken;
use serde::{Deserialize, Serialize};
use serde_json::Value;
pub use service::{Job, Session};
pub use transport::{BrowserAccess, Client, Server};

/// Host operations. `plan` must be finite and inert; `execute` must independently
/// validate approval against the actual inputs before effects. Return promptly on
/// cooperative cancellation. Return Ok for a committed result even if cancellation
/// raced it. Err after cancellation reports Cancelled, not a rollback guarantee.
/// Errors are not forwarded: return safe diagnostics as data when appropriate.
/// JSON inputs, plans and results are each limited to 128 KiB, progress to
/// 32 KiB and approvals to 4096 bytes. Input object keys are sorted for both
/// operations. Never call shutdown from a handler; the owner joins these calls.
pub trait Handler: Send + Sync + 'static {
    fn plan(&self, input: Value) -> Result<Value>;
    fn execute(&self, input: Value, approval: String, job: Job) -> Result<Value>;
}

/// Single-use hold within one journal epoch. Renewal replaces the serial.
/// This identifies capacity only. Authentication and plan approval still apply.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Lease {
    epoch: u64,
    serial: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Service {
    Workspace,
}

/// Request IDs are 1–96 ASCII letters, digits, `-`, `_` or `.`. They are public
/// metadata: never include credentials, private paths or input values in them.
#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
pub enum Request {
    /// Look up this endpoint's service and current worker capacity.
    Inspect,
    Reserve {
        #[serde(rename = "ttlMs")]
        ttl_ms: u64,
    },
    Renew {
        lease: Lease,
        #[serde(rename = "ttlMs")]
        ttl_ms: u64,
    },
    Release {
        lease: Lease,
    },
    ExecuteReserved {
        lease: Lease,
        id: String,
        input: Value,
        approval: String,
    },
    Plan {
        input: Value,
    },
    Execute {
        id: String,
        input: Value,
        approval: String,
    },
    Observe {
        id: String,
    },
    Cancel {
        id: String,
    },
    List,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Reply {
    Capacity {
        service: Service,
        epoch: u64,
        limit: usize,
        running: usize,
        reserved: usize,
        available: usize,
    },
    Reservation {
        lease: Lease,
    },
    Plan {
        plan: Value,
    },
    Job {
        job: Snapshot,
    },
    List {
        jobs: Vec<Summary>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Snapshot {
    pub summary: Summary,
    pub progress: Option<Value>,
    pub result: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Summary {
    pub id: String,
    /// Epoch that first claimed this ID, not necessarily the current epoch.
    pub epoch: u64,
    /// Digest of input and approval. Omitted for browser observers.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub digest: String,
    pub status: Status,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    Running,
    Cancelling,
    Completed,
    Failed,
    Cancelled,
    /// Interrupted, panicked, or could not record the outcome. Never replayed.
    Unknown,
}

impl Status {
    pub fn active(self) -> bool {
        matches!(self, Self::Running | Self::Cancelling)
    }
}

fn valid_id(id: &str) -> bool {
    (1..=96).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
}

const MAX_FRAME: usize = 512 << 10;
fn bounded(value: &impl Serialize, limit: usize) -> Result<()> {
    ensure!(
        serde_json::to_vec(value)?.len() <= limit,
        "E_RESIDENT_LIMIT"
    );
    Ok(())
}
