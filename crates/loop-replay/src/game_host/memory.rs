//! Keep the same Wasmtime limits for all guests. Observe the largest approved
//! linear memory size, not reservation size, physical usage or the sum of heaps.
use wasmtime::{ResourceLimiter, StoreLimits};

pub(super) struct Tracked {
    inner: StoreLimits,
    pub(super) peak: usize,
    previous: usize,
}
impl From<StoreLimits> for Tracked {
    fn from(inner: StoreLimits) -> Self {
        Self {
            inner,
            peak: 0,
            previous: 0,
        }
    }
}
impl ResourceLimiter for Tracked {
    fn memory_growing(
        &mut self,
        current: usize,
        desired: usize,
        maximum: Option<usize>,
    ) -> wasmtime::Result<bool> {
        let allowed = self.inner.memory_growing(current, desired, maximum)?;
        self.previous = self.peak;
        if allowed {
            self.peak = self.peak.max(desired);
        }
        Ok(allowed)
    }
    fn memory_grow_failed(&mut self, error: wasmtime::Error) -> wasmtime::Result<()> {
        self.peak = self.previous;
        self.inner.memory_grow_failed(error)
    }
    fn table_growing(
        &mut self,
        current: usize,
        desired: usize,
        maximum: Option<usize>,
    ) -> wasmtime::Result<bool> {
        self.inner.table_growing(current, desired, maximum)
    }
    fn table_grow_failed(&mut self, error: wasmtime::Error) -> wasmtime::Result<()> {
        self.inner.table_grow_failed(error)
    }
    fn tables(&self) -> usize {
        self.inner.tables()
    }
    fn instances(&self) -> usize {
        self.inner.instances()
    }
    fn memories(&self) -> usize {
        self.inner.memories()
    }
}

#[test]
fn observations_never_relax_limits_or_count_failed_growth() -> wasmtime::Result<()> {
    let mut limits = Tracked::from(
        wasmtime::StoreLimitsBuilder::new()
            .memory_size(100)
            .table_elements(10)
            .tables(2)
            .memories(3)
            .instances(4)
            .build(),
    );
    assert_eq!(
        (limits.tables(), limits.memories(), limits.instances()),
        (2, 3, 4)
    );
    assert!(!limits.table_growing(0, 11, None)?);
    assert!(limits.memory_growing(0, 64, None)?);
    assert!(!limits.memory_growing(64, 101, None)?);
    assert!(!limits.memory_growing(64, 80, Some(72))?);
    assert_eq!(limits.peak, 64);
    assert!(limits.memory_growing(64, 96, None)?);
    limits.memory_grow_failed(wasmtime::Error::msg("test allocation failure"))?;
    assert_eq!(limits.peak, 64);
    Ok(())
}
