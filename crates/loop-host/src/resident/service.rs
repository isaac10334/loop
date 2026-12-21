use super::{
    CancellationToken, Handler, Reply, Request, Snapshot, Status, Summary, bounded,
    journal::{Journal, LIMIT},
    valid_id,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    panic::{AssertUnwindSafe, catch_unwind},
    path::Path,
    sync::{Arc, Mutex, RwLock, Weak},
    thread::{self, JoinHandle},
};

const MAX_WORKERS: usize = 8;
const MAX_DATA: usize = 128 << 10;

/// A progress sink bound to one admission. Publishing replaces the previous
/// value; callers need not keep up with a stream. The sink expires on completion.
pub struct Job {
    pub id: String,
    pub cancellation: CancellationToken,
    key: String,
    state: Weak<Mutex<State>>,
}
impl Job {
    pub fn publish(&self, progress: Value) -> Result<()> {
        bounded(&progress, 32 << 10)?;
        let state = self.state.upgrade().context("E_RESIDENT_CLOSED")?;
        let mut guard = state.lock().unwrap();
        let entry = guard
            .entries
            .get_mut(&self.key)
            .context("E_RESIDENT_MISSING")?;
        ensure!(
            entry.snapshot.summary.status == Status::Running && !entry.token.is_cancelled(),
            "E_RESIDENT_INACTIVE"
        );
        entry.snapshot.progress = Some(progress);
        Ok(())
    }
}

struct Entry {
    snapshot: Snapshot,
    token: CancellationToken,
}
impl Entry {
    fn new(summary: Summary) -> Self {
        Self {
            snapshot: Snapshot {
                summary,
                progress: None,
                result: None,
            },
            token: CancellationToken::new(),
        }
    }
    fn reply(&self) -> Reply {
        Reply::Job {
            job: self.snapshot.clone(),
        }
    }
}

struct State {
    entries: BTreeMap<String, Entry>,
    workers: Vec<JoinHandle<()>>,
    journal: Option<Journal>,
    fault: bool,
}
impl State {
    fn summaries(&self) -> Vec<Summary> {
        self.entries
            .values()
            .map(|e| e.snapshot.summary.clone())
            .collect()
    }
    fn save(&mut self) -> Result<()> {
        let journal = self.journal.as_ref().context("E_RESIDENT_CLOSED")?;
        if self.fault || journal.save(self.summaries()).is_err() {
            self.fault = true;
            bail!("E_RESIDENT_STORAGE");
        }
        Ok(())
    }
    fn finish(&mut self, id: &str, status: Status, result: Option<Value>) {
        let entry = self.entries.get_mut(id).unwrap();
        entry.snapshot.summary.status = status;
        entry.snapshot.result = result;
        if self.save().is_err() {
            // A prior synced Running receipt is sufficient to prevent replay.
            self.entries.get_mut(id).unwrap().snapshot.summary.status = Status::Unknown;
        }
    }
}

/// An embedded session. Opening increments the durable epoch under exclusive
/// ownership. Calls may be concurrent. At most eight handlers execute jobs at
/// once; overload rejects new work rather than building a second scheduler.
pub struct Session {
    epoch: u64,
    handler: Arc<dyn Handler>,
    state: Arc<Mutex<State>>,
    closed: RwLock<bool>,
    disposing: Mutex<()>,
}
impl Session {
    pub fn open(journal_dir: impl AsRef<Path>, handler: impl Handler) -> Result<Self> {
        let (journal, jobs) = Journal::open(journal_dir.as_ref())?;
        let entries = jobs
            .into_iter()
            .map(|s| (s.id.clone(), Entry::new(s)))
            .collect();
        Ok(Self {
            epoch: journal.epoch,
            handler: Arc::new(handler),
            state: Arc::new(Mutex::new(State {
                entries,
                workers: Vec::new(),
                journal: Some(journal),
                fault: false,
            })),
            closed: RwLock::new(false),
            disposing: Mutex::new(()),
        })
    }
    pub fn epoch(&self) -> u64 {
        self.epoch
    }

    /// Direct host authority, with the same receipt and cancellation rules as
    /// a transport call. The object itself identifies the current epoch.
    pub fn call(&self, request: Request) -> Result<Reply> {
        let closed = self.closed.read().unwrap();
        ensure!(!*closed, "E_RESIDENT_CLOSED");
        match request {
            Request::Plan { mut input } => {
                bounded(&input, MAX_DATA)?;
                input.sort_all_objects();
                let plan = catch_unwind(AssertUnwindSafe(|| self.handler.plan(input)))
                    .ok()
                    .and_then(Result::ok)
                    .context("E_RESIDENT_PLAN")?;
                bounded(&plan, MAX_DATA)?;
                Ok(Reply::Plan { plan })
            }
            Request::Execute {
                id,
                input,
                approval,
            } => self.start(id, input, approval),
            Request::List => Ok(Reply::List {
                jobs: self.state.lock().unwrap().summaries(),
            }),
            Request::Observe { ref id } | Request::Cancel { ref id } => {
                let mut state = self.state.lock().unwrap();
                let entry = state.entries.get_mut(id).context("E_RESIDENT_MISSING")?;
                if matches!(request, Request::Cancel { .. })
                    && entry.snapshot.summary.status.active()
                {
                    entry.token.cancel();
                    entry.snapshot.summary.status = Status::Cancelling;
                }
                Ok(entry.reply())
            }
        }
    }

    fn start(&self, id: String, mut input: Value, approval: String) -> Result<Reply> {
        ensure!(
            valid_id(&id) && !approval.trim().is_empty() && approval.len() <= 4096,
            "E_RESIDENT_INPUT"
        );
        bounded(&input, MAX_DATA)?;
        input.sort_all_objects();
        let digest = format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(&(&input, &approval))?)
        );
        let mut state = self.state.lock().unwrap();
        if let Some(existing) = state.entries.get(&id) {
            ensure!(
                existing.snapshot.summary.digest == digest,
                "E_RESIDENT_CONFLICT"
            );
            return Ok(existing.reply());
        }
        ensure!(!state.fault, "E_RESIDENT_STORAGE");
        ensure!(state.entries.len() < LIMIT, "E_RESIDENT_FULL");
        state.workers.retain(|h| !h.is_finished());
        ensure!(state.workers.len() < MAX_WORKERS, "E_RESIDENT_BUSY");
        let entry = Entry::new(Summary {
            id: id.clone(),
            epoch: self.epoch,
            status: Status::Running,
            digest,
        });
        let token = entry.token.clone();
        let job = Job {
            id: id.clone(),
            key: id.clone(),
            cancellation: token.clone(),
            state: Arc::downgrade(&self.state),
        };
        state.entries.insert(id.clone(), entry);
        if let Err(error) = state.save() {
            state.entries.get_mut(&id).unwrap().snapshot.summary.status = Status::Unknown;
            return Err(error);
        }
        // No host code can run before the durable claim. Keep the mutex until
        // the join handle is registered so shutdown cannot miss this worker.
        let handler = self.handler.clone();
        let shared = self.state.clone();
        let key = id.clone();
        match thread::Builder::new()
            .name("resident-operation".into())
            .spawn(move || {
                let (status, result) = if token.is_cancelled() {
                    (Status::Cancelled, None)
                } else {
                    match catch_unwind(AssertUnwindSafe(|| handler.execute(input, approval, job))) {
                        Ok(Ok(value)) if bounded(&value, MAX_DATA).is_ok() => {
                            (Status::Completed, Some(value))
                        }
                        Ok(Err(_)) if token.is_cancelled() => (Status::Cancelled, None),
                        Ok(Err(_)) => (Status::Failed, None),
                        _ => (Status::Unknown, None),
                    }
                };
                shared.lock().unwrap().finish(&key, status, result);
            }) {
            Ok(worker) => state.workers.push(worker),
            Err(_) => state.finish(&id, Status::Failed, None),
        }
        Ok(state.entries[&id].reply())
    }

    /// Close admission, request cancellation, join workers, then release the
    /// journal lock. Idempotent. Trusted uncooperative code can delay shutdown.
    pub fn shutdown(&self) -> Result<()> {
        let _disposing = self.disposing.lock().unwrap();
        *self.closed.write().unwrap() = true;
        let workers = {
            let mut state = self.state.lock().unwrap();
            for entry in state.entries.values() {
                if entry.snapshot.summary.status.active() {
                    entry.token.cancel();
                }
            }
            std::mem::take(&mut state.workers)
        };
        let mut failed = false;
        for handle in workers {
            failed |= handle.join().is_err();
        }
        let mut state = self.state.lock().unwrap();
        state.journal.take();
        ensure!(!failed && !state.fault, "E_RESIDENT_SHUTDOWN");
        Ok(())
    }
}
impl Drop for Session {
    fn drop(&mut self) {
        let _ = self.shutdown();
    }
}
