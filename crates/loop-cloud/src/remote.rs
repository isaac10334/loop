//! Drive the synchronous storage boundary on private I/O workers. No remote
//! future depends on the caller's executor (including single-threaded tests).
use crate::types::CloudError;
use std::time::Duration;
use tokio::runtime::{Builder, Handle, Runtime, RuntimeFlavor};

tokio::task_local! {
    // A single public request can issue several sequential storage calls. An
    // outer socket timeout alone cannot interrupt synchronous waits in one poll.
    pub(crate) static READ_DEADLINE: tokio::time::Instant;
}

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
        let timeout =
            || CloudError::Internal("storage request timed out; verify before retrying".into());
        let ceiling = tokio::time::Instant::now() + Duration::from_secs(15);
        let deadline = READ_DEADLINE
            .try_with(|limit| ceiling.min(*limit))
            .unwrap_or(ceiling);
        let run = || {
            let _entered = self.0.as_ref().expect("live storage runtime").enter();
            if deadline <= tokio::time::Instant::now() {
                return Err(timeout());
            }
            futures::executor::block_on(tokio::time::timeout_at(deadline, operation))
                .map_err(|_| timeout())?
        };
        if Handle::try_current().is_ok_and(|h| h.runtime_flavor() == RuntimeFlavor::MultiThread) {
            tokio::task::block_in_place(run)
        } else {
            run()
        }
    }
}

#[cfg(test)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn expired_read_never_polls_another_storage_operation() {
    let io = RemoteIo::new().unwrap();
    READ_DEADLINE
        .scope(
            tokio::time::Instant::now() + Duration::from_millis(40),
            async {
                assert!(
                    io.wait(std::future::pending::<Result<(), CloudError>>())
                        .is_err()
                );
                let mut called = false;
                assert!(
                    io.wait(async {
                        called = true;
                        Ok(())
                    })
                    .is_err()
                );
                assert!(!called);
            },
        )
        .await;
    assert!(io.wait(async { Ok(()) }).is_ok());
}

impl Drop for RemoteIo {
    fn drop(&mut self) {
        if let Some(runtime) = self.0.take() {
            runtime.shutdown_background();
        }
    }
}
