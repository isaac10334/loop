//! Drive the synchronous storage boundary on private I/O workers. No remote
//! future depends on the caller's executor (including single-threaded tests).
use crate::types::CloudError;
use std::time::Duration;
use tokio::runtime::{Builder, Handle, Runtime, RuntimeFlavor};

pub(crate) struct RemoteIo(Option<Runtime>);

impl RemoteIo {
    pub fn new() -> Result<Self, CloudError> {
        let runtime = Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .map_err(|_| CloudError::Internal("storage workers unavailable".into()))?;
        Ok(Self(Some(runtime)))
    }

    pub fn wait<T>(
        &self,
        operation: impl Future<Output = Result<T, CloudError>>,
    ) -> Result<T, CloudError> {
        let run = || {
            let _entered = self.0.as_ref().expect("live storage runtime").enter();
            futures::executor::block_on(tokio::time::timeout(Duration::from_secs(15), operation))
                .map_err(|_| {
                    CloudError::Internal("storage request timed out; verify before retrying".into())
                })?
        };
        if Handle::try_current().is_ok_and(|h| h.runtime_flavor() == RuntimeFlavor::MultiThread) {
            tokio::task::block_in_place(run)
        } else {
            run()
        }
    }
}

impl Drop for RemoteIo {
    fn drop(&mut self) {
        if let Some(runtime) = self.0.take() {
            runtime.shutdown_background();
        }
    }
}
