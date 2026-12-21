//! One off-thread staging slot and one inverse. Only the UI owner can commit.
use super::{Instance, Linked};
use crate::{
    profile::{digest, read},
    runtime::graphics::{Program, ShaderBuild, ShaderRevision},
};
use anyhow::{Context, Result, ensure};
use serde::Serialize;
use std::{
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, SyncSender, TryRecvError},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

/// Explicit trusted-host policy. Only the reviewed program's WGSL slots can
/// vary. This grants no build, Component, filesystem or device access to guests.
pub struct Development {
    pub program: PathBuf,
    pub authorized: Box<dyn Fn() -> bool>,
    pub report: Box<dyn Fn(EditEvent)>,
}

/// Detection to first queue present, not editor latency or physical scanout.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditEvent {
    pub event: &'static str,
    pub frame: u64,
    pub program_sha256: String,
    pub observed_to_present_us: u64,
    pub pipeline_builds: u64,
    pub reason: Option<&'static str>,
}

struct Candidate {
    start: Instant,
    digest: String,
    action: Action,
}
enum Action {
    Apply(String, ShaderRevision),
    Rollback,
    Same,
    Reject(&'static str),
}
#[derive(Clone)]
struct Snapshot {
    path: PathBuf,
    layout: String,
    active: String,
    previous: Option<String>,
    observed: String,
}
fn split(bytes: &[u8]) -> Result<(String, Vec<String>)> {
    let mut program: Program = serde_json::from_slice(bytes)?;
    let shaders = std::mem::take(&mut program.shaders);
    Ok((digest(&serde_json::to_vec(&program)?), shaders))
}
fn shader_id(shaders: &[String]) -> String {
    digest(&serde_json::to_vec(shaders).expect("serialize shader strings"))
}
fn sample(path: &Path) -> (String, Option<Vec<u8>>) {
    match read(path, 8 << 20) {
        Ok(bytes) => (digest(&bytes), Some(bytes)),
        Err(_) => (String::new(), None),
    }
}
impl Snapshot {
    fn stage(&self, build: ShaderBuild, data: Option<Vec<u8>>) -> Action {
        let Some(bytes) = data else {
            return Action::Reject("program unavailable");
        };
        let Ok((layout, sources)) = split(&bytes) else {
            return Action::Reject("invalid program");
        };
        if layout != self.layout {
            return Action::Reject("resource layout or pipeline changed");
        }
        let id = shader_id(&sources);
        if id == self.active {
            return Action::Same;
        }
        if Some(&id) == self.previous.as_ref() {
            return Action::Rollback;
        }
        match build.stage(sources) {
            Ok(revision) => Action::Apply(id, revision),
            Err(_) => Action::Reject("shader or pipeline validation failed"),
        }
    }
}

pub(super) struct Session {
    policy: Development,
    snapshot: Snapshot,
    rollback: Option<ShaderRevision>,
    worker: Worker,
    next_check: Instant,
    pending: Option<(Instant, &'static str, Option<&'static str>)>,
}
impl Session {
    pub fn new(linked: &Linked, policy: Development) -> Result<Self> {
        let bytes = linked.program().context("missing GPU program")?;
        ensure!(
            policy.program.is_absolute() && (policy.authorized)(),
            "E_DEV_AUTHORITY"
        );
        let (layout, shaders) = split(bytes)?;
        Ok(Self {
            snapshot: Snapshot {
                path: policy.program.clone(),
                layout,
                active: shader_id(&shaders),
                previous: None,
                observed: digest(bytes),
            },
            policy,
            rollback: None,
            worker: Worker::new()?,
            next_check: Instant::now(),
            pending: Some((Instant::now(), "ready", None)),
        })
    }
    pub fn revoked(&mut self) -> bool {
        let now = Instant::now();
        if now < self.next_check {
            return false;
        }
        self.next_check = now + Duration::from_millis(100);
        !(self.policy.authorized)()
    }
    pub fn boundary(&mut self, instance: &mut Instance) -> Result<bool> {
        let candidate = match self.worker.results.try_recv() {
            Ok(edit) => edit,
            Err(TryRecvError::Empty) => return Ok(true),
            Err(TryRecvError::Disconnected) => anyhow::bail!("shader staging worker stopped"),
        };
        if !(self.policy.authorized)() {
            return Ok(false);
        }
        // Never install an edit superseded during compilation. The next worker
        // re-reads the latest file, not intermediate editor writes.
        let (kind, reason) = if sample(&self.snapshot.path).0 != candidate.digest {
            ("superseded", None)
        } else {
            self.snapshot.observed = candidate.digest;
            match candidate.action {
                Action::Reject(reason) => ("rejected", Some(reason)),
                Action::Same => ("noop", None),
                Action::Apply(id, revision) => {
                    self.rollback = Some(instance.graphics_mut()?.swap_shaders(revision)?);
                    self.snapshot.previous = Some(std::mem::replace(&mut self.snapshot.active, id));
                    ("applied", None)
                }
                Action::Rollback => {
                    let inverse = self.rollback.take().context("missing previous revision")?;
                    self.rollback = Some(instance.graphics_mut()?.swap_shaders(inverse)?);
                    std::mem::swap(
                        &mut self.snapshot.active,
                        self.snapshot
                            .previous
                            .as_mut()
                            .context("missing previous identity")?,
                    );
                    ("rollback", None)
                }
            }
        };
        self.pending = Some((candidate.start, kind, reason));
        Ok(true)
    }
    pub fn presented(&mut self, frame: u64, now: Instant, instance: &mut Instance) -> Result<()> {
        let Some((start, event, reason)) = self.pending.take() else {
            return Ok(());
        };
        let session = instance.graphics_mut()?;
        (self.policy.report)(EditEvent {
            frame,
            event,
            reason,
            program_sha256: self.snapshot.observed.clone(),
            observed_to_present_us: now.duration_since(start).as_micros() as u64,
            pipeline_builds: session.stats().pipeline_builds,
        });
        self.worker
            .requests
            .as_ref()
            .context("worker closed")?
            .try_send((self.snapshot.clone(), session.begin_shader_build()))
            .map_err(|_| anyhow::anyhow!("shader staging worker unavailable"))
    }
}

// One long-lived compiler thread per development session. A new request only
// follows consumption of the previous result, so neither queue can grow.
struct Worker {
    requests: Option<SyncSender<(Snapshot, ShaderBuild)>>,
    results: Receiver<Candidate>,
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}
impl Worker {
    fn new() -> Result<Self> {
        let (requests, inbox) = mpsc::sync_channel::<(Snapshot, ShaderBuild)>(1);
        let (outbox, results) = mpsc::sync_channel(1);
        let stop = Arc::new(AtomicBool::new(false));
        let done = stop.clone();
        let thread = thread::Builder::new()
            .name("loop-shader-stage".into())
            .spawn(move || {
                while let Ok((state, build)) = inbox.recv() {
                    loop {
                        if done.load(Ordering::Acquire) {
                            return;
                        }
                        let start = Instant::now();
                        let (digest, bytes) = sample(&state.path);
                        if digest != state.observed {
                            let candidate = Candidate {
                                start,
                                digest,
                                action: state.stage(build, bytes),
                            };
                            if outbox.try_send(candidate).is_err() {
                                return;
                            }
                            break;
                        }
                        thread::park_timeout(Duration::from_millis(50));
                    }
                }
            })?;
        Ok(Self {
            requests: Some(requests),
            results,
            stop,
            thread: Some(thread),
        })
    }
}
impl Drop for Worker {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        drop(self.requests.take());
        if let Some(worker) = self.thread.take() {
            worker.thread().unpark();
            let _ = worker.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shader_identity_is_distinct_from_the_fixed_resource_layout() -> Result<()> {
        let mut program = serde_json::json!({"version":1,"width":8,"height":4,"buffers":[],"shaders":["first"],"pipelines":[]});
        let (layout, sources) = split(&serde_json::to_vec(&program)?)?;
        program["shaders"][0] = "second".into();
        let (updated, changed) = split(&serde_json::to_vec_pretty(&program)?)?;
        assert_eq!(layout, updated);
        assert_ne!(shader_id(&sources), shader_id(&changed));
        program["width"] = 12.into();
        assert_ne!(layout, split(&serde_json::to_vec(&program)?)?.0);
        program["grant"] = true.into();
        assert!(split(&serde_json::to_vec(&program)?).is_err());
        Ok(())
    }
}
