//! Inward document ports and policy. Identity and ownership are not authorization.
use super::{DocumentRights, Failure, SOURCE_BYTE_BUDGET, Snapshot};
use std::{
    future::Future,
    pin::Pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::{sync::Notify, time::Instant};

/// Storage transaction port. Implementations must serialize the closure with all
/// other readers/writers and commit only its successful result. No implicit retry.
pub trait DocumentStorage: Send + Sync {
    fn transact(
        &self,
        operation: &mut dyn FnMut(&mut Snapshot) -> Result<Snapshot, Failure>,
    ) -> Result<Snapshot, Failure>;
}
/// Reference storage; concrete products may inject transactional persistence.
pub struct MemoryDocument(Mutex<Snapshot>);
impl MemoryDocument {
    pub fn new(source: String) -> Result<Self, Failure> {
        if source.len() > SOURCE_BYTE_BUDGET {
            return Err(Failure::InvalidSource("source budget".into()));
        }
        Ok(Self(Mutex::new(Snapshot {
            revision: "0".into(),
            source,
        })))
    }
    pub fn snapshot(&self) -> Snapshot {
        self.0.lock().unwrap().clone()
    }
}
impl DocumentStorage for MemoryDocument {
    fn transact(
        &self,
        op: &mut dyn FnMut(&mut Snapshot) -> Result<Snapshot, Failure>,
    ) -> Result<Snapshot, Failure> {
        let mut value = self.0.lock().unwrap();
        // Stage so a failed provider operation cannot mutate committed state.
        let mut staged = value.clone();
        let result = op(&mut staged)?;
        *value = staged;
        Ok(result)
    }
}
/// An instance-local stop source. Cancels pending reads before any task join.
#[derive(Clone, Default)]
pub struct Cancellation(Arc<CancelState>);
#[derive(Default)]
struct CancelState {
    stopped: AtomicBool,
    changed: Notify,
    commit: Mutex<()>,
}
impl Cancellation {
    pub fn cancel(&self) {
        let _commit = self.0.commit.lock().unwrap();
        self.0.stopped.store(true, Ordering::SeqCst);
        self.0.changed.notify_waiters();
    }
    pub fn is_cancelled(&self) -> bool {
        self.0.stopped.load(Ordering::SeqCst)
    }
    pub async fn cancelled(&self) {
        loop {
            let changed = self.0.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            if self.is_cancelled() {
                return;
            }
            changed.await;
        }
    }
}
struct GrantState {
    generation: u64,
    rights: DocumentRights,
    revoked: bool,
}
struct Owner {
    storage: Arc<dyn DocumentStorage>,
    policy: Mutex<GrantState>,
    principal: String,
    pending: AtomicUsize,
    handles: AtomicUsize,
    changed: Notify,
    delay: Duration,
}
/// Host-issued authorization owner; never exposed to Component imports.
#[derive(Clone)]
pub struct DocumentGrant(Arc<Owner>);
impl DocumentGrant {
    pub fn new(
        storage: Arc<dyn DocumentStorage>,
        principal: String,
        rights: DocumentRights,
        delay: Duration,
    ) -> Self {
        Self(Arc::new(Owner {
            storage,
            policy: Mutex::new(GrantState {
                generation: 1,
                rights,
                revoked: false,
            }),
            principal,
            pending: AtomicUsize::new(0),
            handles: AtomicUsize::new(0),
            changed: Notify::new(),
            delay,
        }))
    }
    /// Permanent revocation. All retained handles fail and pending work wakes.
    pub fn revoke(&self) {
        self.0.policy.lock().unwrap().revoked = true;
        self.0.changed.notify_waiters();
    }
    /// Rights changes invalidate all prior generations, including pending writes.
    pub fn set_rights(&self, rights: DocumentRights) {
        let mut p = self.0.policy.lock().unwrap();
        p.generation = p
            .generation
            .checked_add(1)
            .expect("grant generation exhausted");
        p.rights = rights;
        self.0.changed.notify_waiters();
    }
    pub fn pending(&self) -> usize {
        self.0.pending.load(Ordering::SeqCst)
    }
    pub fn handles(&self) -> usize {
        self.0.handles.load(Ordering::SeqCst)
    }
    /// Bind an unforgeable host resource to a principal, epoch and generation.
    pub fn issue(
        &self,
        principal: &str,
        epoch: String,
        cancellation: Cancellation,
    ) -> Result<DocumentLease, Failure> {
        if principal != self.0.principal || epoch.is_empty() {
            return Err(Failure::Denied);
        }
        let p = self.0.policy.lock().unwrap();
        if p.revoked {
            return Err(Failure::Revoked);
        }
        Ok(self.lease(p.generation, epoch, cancellation, None))
    }
    fn lease(
        &self,
        generation: u64,
        epoch: String,
        cancellation: Cancellation,
        branch: Option<Arc<Node>>,
    ) -> DocumentLease {
        self.0.handles.fetch_add(1, Ordering::SeqCst);
        DocumentLease(Arc::new(Lease {
            owner: self.0.clone(),
            generation,
            branch,
            epoch,
            cancellation,
        }))
    }

    /// Start a bounded tree for this document and principal. Only the host
    /// retains the controller. Replacing root policy invalidates the whole tree.
    pub fn bind(&self, scope: DocumentScope) -> Result<DocumentBranch, Failure> {
        let policy = self.0.policy.lock().unwrap();
        if policy.revoked {
            return Err(Failure::Revoked);
        }
        if scope.principal != self.0.principal || scope.depth > 32 {
            return Err(Failure::Denied);
        }
        scope.restrict(policy.rights)?;
        Ok(DocumentBranch {
            grant: self.clone(),
            generation: policy.generation,
            node: Arc::new(Node {
                scope,
                parent: None,
                revoked: AtomicBool::new(false),
            }),
        })
    }
}

/// Host input only. The deadline uses the local monotonic clock.
#[derive(Clone, Debug)]
pub struct DocumentScope {
    pub principal: String,
    pub epoch: String,
    pub rights: DocumentRights,
    pub expires_at: Instant,
    pub depth: u8,
}
impl DocumentScope {
    fn restrict(&self, ceiling: DocumentRights) -> Result<(), Failure> {
        if self.principal.is_empty()
            || self.epoch.is_empty()
            || self.expires_at <= Instant::now()
            || (self.rights.write && !self.rights.read)
            || (self.rights.read && !ceiling.read)
            || (self.rights.write && !ceiling.write)
        {
            return Err(Failure::Denied);
        }
        Ok(())
    }
}
struct Node {
    scope: DocumentScope,
    parent: Option<Arc<Node>>,
    revoked: AtomicBool,
}

// Caller holds the document policy mutex. Each child inherits the generation
// and has an equal or earlier deadline, so only its own clock check is needed.
fn validate(
    policy: &GrantState,
    generation: u64,
    node: Option<&Node>,
) -> Result<DocumentRights, Failure> {
    if policy.revoked || generation != policy.generation {
        return Err(Failure::Revoked);
    }
    let Some(leaf) = node else {
        return Ok(policy.rights);
    };
    if Instant::now() >= leaf.scope.expires_at {
        return Err(Failure::Revoked);
    }
    let mut cursor = Some(leaf);
    while let Some(current) = cursor {
        if current.revoked.load(Ordering::Relaxed) {
            return Err(Failure::Revoked);
        }
        cursor = current.parent.as_deref();
    }
    Ok(leaf.scope.rights)
}

/// A trusted host controller. Clones share revocation. Only leases cross into
/// the runtime, and no guest import can derive, redirect or reset a branch.
#[derive(Clone)]
pub struct DocumentBranch {
    grant: DocumentGrant,
    generation: u64,
    node: Arc<Node>,
}
impl DocumentBranch {
    pub fn delegate(&self, scope: DocumentScope) -> Result<Self, Failure> {
        let policy = self.grant.0.policy.lock().unwrap();
        let rights = validate(&policy, self.generation, Some(&self.node))?;
        let parent = &self.node.scope;
        if scope.depth >= parent.depth
            || scope.epoch != parent.epoch
            || scope.expires_at > parent.expires_at
        {
            return Err(Failure::Denied);
        }
        scope.restrict(rights)?;
        Ok(Self {
            grant: self.grant.clone(),
            generation: self.generation,
            node: Arc::new(Node {
                scope,
                parent: Some(self.node.clone()),
                revoked: AtomicBool::new(false),
            }),
        })
    }
    pub fn issue(
        &self,
        principal: &str,
        epoch: String,
        cancellation: Cancellation,
    ) -> Result<DocumentLease, Failure> {
        let policy = self.grant.0.policy.lock().unwrap();
        validate(&policy, self.generation, Some(&self.node))?;
        if principal != self.node.scope.principal || epoch != self.node.scope.epoch {
            return Err(Failure::Denied);
        }
        Ok(self.grant.lease(
            self.generation,
            epoch,
            cancellation,
            Some(self.node.clone()),
        ))
    }
    pub fn revoke(&self) {
        let owner = &self.grant.0;
        let _policy = owner.policy.lock().unwrap();
        self.node.revoked.store(true, Ordering::Relaxed);
        owner.changed.notify_waiters();
    }
}
struct Lease {
    branch: Option<Arc<Node>>,
    owner: Arc<Owner>,
    generation: u64,
    epoch: String,
    cancellation: Cancellation,
}
impl Drop for Lease {
    fn drop(&mut self) {
        self.owner.handles.fetch_sub(1, Ordering::SeqCst);
    }
}
/// Nominal resource backing, issued by policy only. Cloning retains this lease,
/// not another grant. ABI borrows are owned by Wasmtime's call lifetime.
#[derive(Clone)]
pub struct DocumentLease(Arc<Lease>);
struct Pending(Arc<Owner>);
impl Drop for Pending {
    fn drop(&mut self) {
        self.0.pending.fetch_sub(1, Ordering::SeqCst);
    }
}
/// Async narrow provider port. No path lookup, principal lookup or owner dispatcher.
pub trait DocumentPort: Send + Sync {
    fn read(&self) -> Pin<Box<dyn Future<Output = Result<Snapshot, Failure>> + Send + '_>>;
    fn write(
        &self,
        expected: String,
        source: String,
    ) -> Pin<Box<dyn Future<Output = Result<Snapshot, Failure>> + Send + '_>>;
}
impl DocumentLease {
    pub fn epoch(&self) -> &str {
        &self.0.epoch
    }
    pub fn cancel(&self) {
        self.0.cancellation.cancel();
    }
    pub(crate) fn is_cancelled(&self) -> bool {
        self.0.cancellation.is_cancelled()
    }
    pub(crate) async fn cancelled(&self) {
        self.0.cancellation.cancelled().await;
    }
    async fn operation(&self, write: Option<(String, String)>) -> Result<Snapshot, Failure> {
        if let Some((expected, source)) = &write {
            loop_core::document::validate_write_budget(expected, source)?;
        }
        let owner = &self.0.owner;
        let mut pending = owner.pending.load(Ordering::SeqCst);
        loop {
            if pending >= 16 {
                return Err(Failure::Unavailable);
            }
            match owner.pending.compare_exchange_weak(
                pending,
                pending + 1,
                Ordering::SeqCst,
                Ordering::SeqCst,
            ) {
                Ok(_) => break,
                Err(current) => pending = current,
            }
        }
        let _pending = Pending(owner.clone());
        let branch = self.0.branch.as_deref();
        let mut delay = tokio::time::sleep(owner.delay);
        if let Some(node) = branch {
            let deadline = delay.deadline().min(node.scope.expires_at);
            delay = tokio::time::sleep_until(deadline);
        }
        tokio::pin!(delay);
        loop {
            // Subscribe before checking to avoid losing a concurrent revoke.
            let changed = owner.changed.notified();
            validate(&owner.policy.lock().unwrap(), self.0.generation, branch)?;
            tokio::select! {
                biased;
                _ = self.0.cancellation.cancelled() => return Err(Failure::Cancelled),
                _ = changed => continue,
                _ = &mut delay => break,
            }
        }
        // Authorization, generation, cancellation, CAS and commit share one
        // linearization section. Cancellation never purports to roll back a commit.
        let p = owner.policy.lock().unwrap();
        let _commit = self.0.cancellation.0.commit.lock().unwrap();
        let rights = validate(&p, self.0.generation, branch)?;
        if self.0.cancellation.is_cancelled() {
            return Err(Failure::Cancelled);
        }
        if !rights.read || (write.is_some() && !rights.write) {
            return Err(Failure::Denied);
        }
        owner.storage.transact(&mut |current| {
            // Storage may have waited for another transaction.
            validate(&p, self.0.generation, branch)?;
            let mut portable: loop_core::document::Snapshot = current.clone().into();
            let result = loop_core::document::apply_document_cas(
                &mut portable,
                write
                    .as_ref()
                    .map(|(expected, source)| (expected.as_str(), source.as_str())),
            )
            .map_err(Failure::from)?;
            *current = portable.into();
            Ok(result.into())
        })
    }
}
impl DocumentPort for DocumentLease {
    fn read(&self) -> Pin<Box<dyn Future<Output = Result<Snapshot, Failure>> + Send + '_>> {
        Box::pin(self.operation(None))
    }
    fn write(
        &self,
        expected: String,
        source: String,
    ) -> Pin<Box<dyn Future<Output = Result<Snapshot, Failure>> + Send + '_>> {
        Box::pin(self.operation(Some((expected, source))))
    }
}
