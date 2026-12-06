//! Portable nominal capability identity and object-capability host lifecycle.
//!
//! Implements the exact registration, scope, lease, and idempotent once-only
//! disposal contract tested by `conformance/capability-host@1.0/vectors.json`.
//! Capability identities, registrations, and scopes never confer authorization:
//! providers check explicit grants on every use.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

/// Exact nominal capability contract identity (`id` + exact `version`).
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct CapabilityKey {
    id: String,
    version: String,
}

impl CapabilityKey {
    /// Validate and construct a nominal capability identity matching
    /// `@loop-kit/capabilities` (`namespace:package/interface...` + non-blank version).
    pub fn new(id: impl Into<String>, version: impl Into<String>) -> Result<Self, HostError> {
        let id = id.into();
        let version = version.into();
        if !is_valid_capability_id(&id) {
            return Err(HostError::InvalidCapabilityId(id));
        }
        if version.trim().is_empty() {
            return Err(HostError::InvalidCapabilityVersion);
        }
        Ok(Self { id, version })
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    pub fn version(&self) -> &str {
        &self.version
    }
}

fn is_valid_segment(segment: &str) -> bool {
    let mut bytes = segment.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    first.is_ascii_lowercase()
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn is_valid_capability_id(id: &str) -> bool {
    let Some((namespace, rest)) = id.split_once(':') else {
        return false;
    };
    if !is_valid_segment(namespace) {
        return false;
    }
    let mut parts = rest.split('/');
    let Some(package) = parts.next() else {
        return false;
    };
    if !is_valid_segment(package) {
        return false;
    }
    let mut interface_count = 0usize;
    for part in parts {
        if !is_valid_segment(part) {
            return false;
        }
        interface_count += 1;
    }
    interface_count >= 1
}

/// Host-local identifier for a revocable ownership scope.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ScopeId(u64);

/// Host-local identifier for a provider registration.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct RegistrationId(u64);

/// Host-local identifier for a capability lease inside a scope.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct LeaseId(u64);

/// Cooperative cancellation signal associated with a provider resource instance.
#[derive(Clone, Debug, Default)]
pub struct ResourceSignal(Arc<AtomicBool>);

impl ResourceSignal {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_aborted(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }

    pub fn abort(&self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

/// Lifecycle errors returned by [`CapabilityHost`].
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum HostError {
    #[error("invalid capability id: {0}")]
    InvalidCapabilityId(String),
    #[error("capability version must be nonempty")]
    InvalidCapabilityVersion,
    #[error("provider already registered for {id}@{version}")]
    DuplicateProvider { id: String, version: String },
    #[error("no provider registered for {id}@{version}")]
    MissingProvider { id: String, version: String },
    #[error("scope is disposed or unknown")]
    ScopeDisposed,
    #[error("lease is released, revoked, or unknown")]
    LeaseInvalid,
}

/// Provider factory producing an owned service instance plus an explicit
/// once-only cleanup callback.
pub trait ProviderFactory<T>: Send + Sync {
    fn create(&self, signal: ResourceSignal) -> (T, Box<dyn FnOnce() + Send>);
}

impl<T, F, C> ProviderFactory<T> for F
where
    F: Fn(ResourceSignal) -> (T, C) + Send + Sync,
    C: FnOnce() + Send + 'static,
{
    fn create(&self, signal: ResourceSignal) -> (T, Box<dyn FnOnce() + Send>) {
        let (value, cleanup) = (self)(signal);
        (value, Box::new(cleanup))
    }
}

struct Registration<T> {
    key: CapabilityKey,
    factory: Box<dyn ProviderFactory<T>>,
    leases: BTreeSet<LeaseId>,
}

struct ScopeRecord {
    parent: Option<ScopeId>,
    children: BTreeSet<ScopeId>,
    leases: BTreeSet<LeaseId>,
    disposed: bool,
}

struct LeaseRecord<T> {
    scope: ScopeId,
    registration: RegistrationId,
    value: T,
    signal: ResourceSignal,
    cleanup: Option<Box<dyn FnOnce() + Send>>,
    released: bool,
}

/// In-memory portable capability host enforcing exact capability matching,
/// hierarchical scope disposal, provider unregistration, and idempotent
/// once-only resource cleanup.
pub struct CapabilityHost<T> {
    next_id: u64,
    by_key: BTreeMap<CapabilityKey, RegistrationId>,
    registrations: BTreeMap<RegistrationId, Registration<T>>,
    scopes: BTreeMap<ScopeId, ScopeRecord>,
    leases: BTreeMap<LeaseId, LeaseRecord<T>>,
}

impl<T> Default for CapabilityHost<T> {
    fn default() -> Self {
        Self::new()
    }
}

impl<T> CapabilityHost<T> {
    pub fn new() -> Self {
        Self {
            next_id: 1,
            by_key: BTreeMap::new(),
            registrations: BTreeMap::new(),
            scopes: BTreeMap::new(),
            leases: BTreeMap::new(),
        }
    }

    fn alloc_id(&mut self) -> u64 {
        let id = self.next_id;
        self.next_id = self
            .next_id
            .checked_add(1)
            .expect("host id space exhausted");
        id
    }

    /// Create a root revocable scope.
    pub fn create_scope(&mut self) -> ScopeId {
        let id = ScopeId(self.alloc_id());
        self.scopes.insert(
            id,
            ScopeRecord {
                parent: None,
                children: BTreeSet::new(),
                leases: BTreeSet::new(),
                disposed: false,
            },
        );
        id
    }

    /// Create a child scope owned by `parent`. Disposing `parent` disposes all
    /// descendants and releases their leases.
    pub fn create_child_scope(&mut self, parent: ScopeId) -> Result<ScopeId, HostError> {
        let Some(record) = self.scopes.get(&parent) else {
            return Err(HostError::ScopeDisposed);
        };
        if record.disposed {
            return Err(HostError::ScopeDisposed);
        }
        let id = ScopeId(self.alloc_id());
        self.scopes.insert(
            id,
            ScopeRecord {
                parent: Some(parent),
                children: BTreeSet::new(),
                leases: BTreeSet::new(),
                disposed: false,
            },
        );
        if let Some(parent_record) = self.scopes.get_mut(&parent) {
            parent_record.children.insert(id);
        }
        Ok(id)
    }

    /// Register a provider under an exact `(id, version)` identity.
    pub fn register<F>(
        &mut self,
        key: CapabilityKey,
        factory: F,
    ) -> Result<RegistrationId, HostError>
    where
        F: ProviderFactory<T> + 'static,
    {
        if self.by_key.contains_key(&key) {
            return Err(HostError::DuplicateProvider {
                id: key.id,
                version: key.version,
            });
        }
        let id = RegistrationId(self.alloc_id());
        self.by_key.insert(key.clone(), id);
        self.registrations.insert(
            id,
            Registration {
                key,
                factory: Box::new(factory),
                leases: BTreeSet::new(),
            },
        );
        Ok(id)
    }

    /// Acquire a fresh provider instance owned by `scope`.
    pub fn acquire(&mut self, scope: ScopeId, key: &CapabilityKey) -> Result<LeaseId, HostError> {
        let Some(scope_record) = self.scopes.get(&scope) else {
            return Err(HostError::ScopeDisposed);
        };
        if scope_record.disposed {
            return Err(HostError::ScopeDisposed);
        }
        let Some(&reg_id) = self.by_key.get(key) else {
            return Err(HostError::MissingProvider {
                id: key.id.clone(),
                version: key.version.clone(),
            });
        };
        let signal = ResourceSignal::new();
        let (value, cleanup) = self
            .registrations
            .get(&reg_id)
            .expect("registration exists")
            .factory
            .create(signal.clone());
        let lease_id = LeaseId(self.alloc_id());
        self.leases.insert(
            lease_id,
            LeaseRecord {
                scope,
                registration: reg_id,
                value,
                signal,
                cleanup: Some(cleanup),
                released: false,
            },
        );
        self.scopes
            .get_mut(&scope)
            .expect("scope exists")
            .leases
            .insert(lease_id);
        self.registrations
            .get_mut(&reg_id)
            .expect("registration exists")
            .leases
            .insert(lease_id);
        Ok(lease_id)
    }

    /// Borrow the active service value for a live lease. Fails once the lease,
    /// its scope, or its provider registration has been disposed/released.
    pub fn lease_value(&self, lease: LeaseId) -> Result<&T, HostError> {
        let Some(record) = self.leases.get(&lease) else {
            return Err(HostError::LeaseInvalid);
        };
        if record.released || record.signal.is_aborted() {
            return Err(HostError::LeaseInvalid);
        }
        Ok(&record.value)
    }

    /// Release one lease. Idempotent; runs cleanup at most once.
    pub fn release_lease(&mut self, lease: LeaseId) {
        let Some(record) = self.leases.get_mut(&lease) else {
            return;
        };
        if record.released {
            return;
        }
        record.released = true;
        record.signal.abort();
        let cleanup = record.cleanup.take();
        let scope = record.scope;
        let reg = record.registration;
        if let Some(s) = self.scopes.get_mut(&scope) {
            s.leases.remove(&lease);
        }
        if let Some(r) = self.registrations.get_mut(&reg) {
            r.leases.remove(&lease);
        }
        if let Some(run) = cleanup {
            run();
        }
    }

    /// Dispose a scope and all descendant scopes, aborting and cleaning up all
    /// owned leases exactly once. Idempotent.
    pub fn dispose_scope(&mut self, scope: ScopeId) {
        let Some(record) = self.scopes.get_mut(&scope) else {
            return;
        };
        if record.disposed {
            return;
        }
        record.disposed = true;
        let parent = record.parent;
        let children: Vec<ScopeId> = record.children.iter().copied().collect();
        let leases: Vec<LeaseId> = record.leases.iter().copied().collect();
        record.children.clear();
        if let Some(p) = parent
            && let Some(parent_record) = self.scopes.get_mut(&p)
        {
            parent_record.children.remove(&scope);
        }
        for child in children {
            self.dispose_scope(child);
        }
        for lease in leases {
            self.release_lease(lease);
        }
    }

    /// Unregister a provider and dispose all leases created from it. Idempotent.
    pub fn unregister(&mut self, registration: RegistrationId) {
        let Some(reg) = self.registrations.remove(&registration) else {
            return;
        };
        self.by_key.remove(&reg.key);
        let leases: Vec<LeaseId> = reg.leases.into_iter().collect();
        for lease in leases {
            self.release_lease(lease);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_nominal_capability_ids() {
        assert!(CapabilityKey::new("loop:conformance/counter", "1.0.0").is_ok());
        assert!(CapabilityKey::new("bad-id", "1.0.0").is_err());
        assert!(CapabilityKey::new("loop:conformance/counter", "  ").is_err());
    }
}
