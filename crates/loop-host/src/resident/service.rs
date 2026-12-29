use super::{
    CancellationToken, Handler, Lease, Reply, Request, Service, Snapshot, Status, Summary, bounded,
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
    time::{Duration, Instant},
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
    limit: usize,
    serial: u64,
    holds: BTreeMap<u64, Instant>,
    workers: Vec<JoinHandle<()>>,
    journal: Option<Journal>,
    fault: bool,
}
impl State {
    // All changes to holds and worker admission share this lock. Expiry
    // needs no background thread and cannot reclaim an executing job.
    fn reap(&mut self, now: Instant) {
        self.holds.retain(|_, deadline| *deadline > now);
        self.workers.retain(|h| !h.is_finished());
    }
    fn available(&self) -> usize {
        if self.fault {
            return 0;
        }
        // A worker also needs space for its durable claim. Protect the last
        // journal slot from competing reservations and plain submissions.
        (self.limit - self.workers.len()).min(LIMIT - self.entries.len()) - self.holds.len()
    }
    fn capacity(&self, epoch: u64) -> Reply {
        Reply::Capacity {
            service: Service::Workspace,
            epoch,
            limit: self.limit,
            running: self.workers.len(),
            reserved: self.holds.len(),
            available: self.available(),
        }
    }
    fn consume(&mut self, epoch: u64, lease: Lease) -> Result<()> {
        ensure!(
            lease.epoch == epoch && self.holds.remove(&lease.serial).is_some(),
            "E_RESIDENT_LEASE"
        );
        Ok(())
    }
    fn reserve(&mut self, epoch: u64, previous: Option<Lease>, ttl_ms: u64) -> Result<Reply> {
        ensure!((1..=60_000).contains(&ttl_ms), "E_RESIDENT_TTL");
        ensure!(!self.fault, "E_RESIDENT_STORAGE");
        ensure!(self.entries.len() < LIMIT, "E_RESIDENT_FULL");
        let now = Instant::now();
        self.reap(now);
        let serial = self.serial.checked_add(1).context("E_RESIDENT_LEASE")?;
        if let Some(lease) = previous {
            self.consume(epoch, lease)?;
        } else {
            ensure!(self.available() > 0, "E_RESIDENT_BUSY");
        }
        self.serial = serial;
        self.holds
            .insert(serial, now + Duration::from_millis(ttl_ms));
        Ok(Reply::Reservation {
            lease: Lease { epoch, serial },
        })
    }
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
        Self::with_workers(journal_dir, handler, MAX_WORKERS)
    }
    /// Limit concurrent jobs and unconsumed reservations together to 1 to 8.
    pub fn with_workers(
        journal_dir: impl AsRef<Path>,
        handler: impl Handler,
        limit: usize,
    ) -> Result<Self> {
        ensure!((1..=MAX_WORKERS).contains(&limit), "E_RESIDENT_LIMIT");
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
                limit,
                serial: 0,
                holds: BTreeMap::new(),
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
            Request::Inspect | Request::Release { .. } => {
                let mut state = self.state.lock().unwrap();
                state.reap(Instant::now());
                if let Request::Release { lease } = request {
                    state.consume(self.epoch, lease)?;
                }
                Ok(state.capacity(self.epoch))
            }
            Request::Reserve { ttl_ms } => {
                self.state.lock().unwrap().reserve(self.epoch, None, ttl_ms)
            }
            Request::Renew { lease, ttl_ms } => {
                self.state
                    .lock()
                    .unwrap()
                    .reserve(self.epoch, Some(lease), ttl_ms)
            }
            Request::ExecuteReserved {
                lease,
                id,
                input,
                approval,
            } => self.start(id, input, approval, Some(lease)),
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
            } => self.start(id, input, approval, None),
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

    fn start(
        &self,
        id: String,
        mut input: Value,
        approval: String,
        lease: Option<Lease>,
    ) -> Result<Reply> {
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
            ensure!(lease.is_none(), "E_RESIDENT_CONFLICT");
            return Ok(existing.reply());
        }
        ensure!(!state.fault, "E_RESIDENT_STORAGE");
        ensure!(state.entries.len() < LIMIT, "E_RESIDENT_FULL");
        state.reap(Instant::now());
        if let Some(lease) = lease {
            state.consume(self.epoch, lease)?;
        } else {
            ensure!(state.available() > 0, "E_RESIDENT_BUSY");
        }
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
            state.holds.clear();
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
