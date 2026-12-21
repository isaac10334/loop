//! Checked frame/event owner shared by Component and trusted TS presentation.
//!
//! Pure strict JSON decoding and semantic frame/event validation live in
//! `loop_core`; this adapter adds async waiting (`tokio::sync::Notify`) and
//! trusted presentation dispatch.

use crate::document_runtime::SurfacePort;
use loop_core::surface::SurfaceState;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};
use tokio::sync::Notify;

/// Strict bounded JSON rejects duplicate decoded keys instead of last-writer-wins.
#[cfg(any(test, all(windows, feature = "desktop")))]
pub(crate) fn decode(bytes: &[u8]) -> wasmtime::Result<serde_json::Value> {
    loop_core::json::decode_strict_json(bytes).map_err(|e| wasmtime::Error::msg(e.to_string()))
}

/// Narrow surface owner. Render callback only sees validated bounded JSON; events
/// are checked against the current rendered controls, revision and monotonic sequence.
pub struct NativeSurface {
    state: Mutex<SurfaceState>,
    wake: Notify,
    pending: AtomicUsize,
    render: Box<dyn Fn(String) -> wasmtime::Result<()> + Send + Sync>,
}

impl NativeSurface {
    pub fn new(
        render: impl Fn(String) -> wasmtime::Result<()> + Send + Sync + 'static,
    ) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(SurfaceState::new()),
            wake: Notify::new(),
            pending: AtomicUsize::new(0),
            render: Box::new(render),
        })
    }

    pub fn pending(&self) -> usize {
        self.pending.load(Ordering::SeqCst)
    }

    #[cfg(all(windows, feature = "desktop"))]
    pub(crate) fn take_queued_event(&self) -> Option<String> {
        self.state.lock().unwrap().pop_event()
    }

    pub fn submit_event(&self, text: &str) -> wasmtime::Result<()> {
        let mut state = self.state.lock().unwrap();
        state
            .submit_event(text)
            .map_err(|e| wasmtime::Error::msg(e.to_string()))?;
        drop(state);
        self.wake.notify_one();
        Ok(())
    }
}

struct Pending<'a>(&'a AtomicUsize);
impl Drop for Pending<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

impl SurfacePort for NativeSurface {
    fn render(&self, text: String) -> wasmtime::Result<()> {
        let mut state = self.state.lock().unwrap();
        state
            .commit_frame(&text)
            .map_err(|e| wasmtime::Error::msg(e.to_string()))?;
        drop(state);
        // Presentation is trusted but may reenter lifecycle APIs. Never call it
        // under the policy lock; a failed publication closes rather than retries.
        if let Err(error) = (self.render)(text) {
            self.close();
            return Err(error);
        }
        Ok(())
    }

    fn next_event(
        &self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Option<String>> + Send + '_>> {
        Box::pin(async move {
            if self
                .pending
                .compare_exchange(0, 1, Ordering::SeqCst, Ordering::SeqCst)
                .is_err()
            {
                return None;
            }
            let _pending = Pending(&self.pending);
            loop {
                let wake = self.wake.notified();
                tokio::pin!(wake);
                wake.as_mut().enable();
                {
                    let mut state = self.state.lock().unwrap();
                    if state.is_closed() {
                        return None;
                    }
                    if let Some(v) = state.pop_event() {
                        return Some(v);
                    }
                }
                wake.await;
            }
        })
    }

    fn close(&self) {
        let mut state = self.state.lock().unwrap();
        state.close();
        drop(state);
        self.wake.notify_waiters();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn strict_json_and_selection_limits() {
        assert!(decode(br#"{"x":1,"\u0078":2}"#).is_err());
        assert!(decode(br#"{"x":1} trailing"#).is_err());
        let s = NativeSurface::new(|_| Ok(()));
        assert!(
            s.render(r#"{"revision":1,"root":{"key":"x","type":"text"}}"#.into())
                .is_err()
        );
        s.render(r#"{"revision":0,"root":{"key":"choice","type":"select","label":"Choice","options":[{"value":"allowed","label":"Allowed"}]}}"#.into()).unwrap();
        assert!(
            s.submit_event(
                r#"{"revision":0,"sequence":1,"key":"choice","type":"change","value":"unknown"}"#
            )
            .is_err()
        );
        s.submit_event(
            r#"{"revision":0,"sequence":1,"key":"choice","type":"change","value":"allowed"}"#,
        )
        .unwrap();
        assert!(
            s.render(r#"{"revision":2,"root":{"key":"x","type":"text"}}"#.into())
                .is_err()
        );
    }
    #[tokio::test]
    async fn publication_failure_closes_pending_reads() {
        let s = NativeSurface::new(|_| Err(wasmtime::Error::msg("presentation failed")));
        assert!(
            s.render(r#"{"revision":0,"root":{"key":"x","type":"text"}}"#.into())
                .is_err()
        );
        assert_eq!(s.next_event().await, None);
    }
    #[tokio::test]
    async fn close_cancels_before_join() {
        let s = NativeSurface::new(|_| Ok(()));
        let read = s.next_event();
        let close = async {
            s.close();
        };
        let (out, _) = tokio::join!(read, close);
        assert_eq!(out, None);
        assert_eq!(s.pending(), 0);
    }
    #[test]
    fn stale_disabled_and_unknown_events() {
        let s = NativeSurface::new(|_| Ok(()));
        s.render(r#"{"revision":0,"root":{"key":"replace","type":"button","label":"Replace","text":"Run"}}"#.into()).unwrap();
        let event = r#"{"revision":0,"sequence":1,"key":"replace","type":"activate"}"#;
        s.submit_event(event).unwrap();
        assert!(s.submit_event(event).is_err());
        assert!(
            s.submit_event(r#"{"revision":9,"sequence":2,"key":"replace","type":"activate"}"#)
                .is_err()
        );
        assert!(
            s.render(r#"{"revision":0,"root":{"key":"x","type":"text"}}"#.into())
                .is_err()
        );
    }
}
