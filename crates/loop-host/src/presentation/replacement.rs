//! Root-only development replacements. A manifest written last commits a build.
use super::{Grants, Instance, Linked, View};
use crate::{
    profile::{Profile, digest, read},
    runtime::{Input, pointer::Snapshot},
};
use anyhow::{Context, Result, ensure};
use serde::Serialize;
use std::{
    path::PathBuf,
    sync::mpsc::{self, Receiver, TryRecvError},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

/// The operator attests that matching eight-byte tags denote a complete,
/// portable response including all state needed to initialize fresh GPU resources.
/// Tags are a guest protocol, not authentication or production save authority.
pub struct Replacement {
    pub manifest: PathBuf,
    pub tag: [u8; 8],
    pub authorized: Box<dyn Fn() -> bool>,
    pub report: Box<dyn Fn(Transition)>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Transition {
    pub event: &'static str,
    pub frame: u64,
    pub active_component_sha256: String,
    pub observed_profile_sha256: String,
    pub observed_to_present_us: u64,
    pub response_sha256: String,
}

fn scope(profile: &Profile) -> Result<Vec<u8>> {
    let mut value = serde_json::to_value(profile)?;
    for (index, node) in profile.component.iter().enumerate() {
        if node.id == profile.root {
            value["component"][index]["sha256"] = serde_json::Value::Null;
        }
    }
    Ok(serde_json::to_vec(&value)?)
}
struct Revision {
    id: String,
    instance: Instance,
}
struct Update {
    start: Instant,
    pin: String,
    linked: Result<Linked>,
}
enum Request {
    Watch(String),
    Compile(Box<Linked>),
}
enum Reply {
    Changed(Box<Update>),
    Built(Result<Box<Instance>>),
}

// Only one request is outstanding. The frame owner checks scope and grants
// between Watch and Compile, and rearms Watch only after presentation.
struct Worker {
    requests: Option<mpsc::SyncSender<Request>>,
    replies: Receiver<Reply>,
    job: Option<JoinHandle<()>>,
}
impl Worker {
    fn start(
        path: PathBuf,
        compile: impl Fn(&Linked) -> Result<Instance> + Send + 'static,
    ) -> Result<Self> {
        let (requests, inbox) = mpsc::sync_channel(1);
        let (outbox, replies) = mpsc::sync_channel(1);
        let job = thread::Builder::new()
            .name("loop-stage-component".into())
            .spawn(move || {
                while let Ok(request) = inbox.recv() {
                    let reply = match request {
                        Request::Compile(linked) => Reply::Built(compile(&linked).map(Box::new)),
                        Request::Watch(observed) => loop {
                            let start = Instant::now();
                            let pin = manifest_pin(&path);
                            if pin != observed {
                                break Reply::Changed(Box::new(Update {
                                    start,
                                    pin,
                                    linked: Linked::load(&path),
                                }));
                            }
                            if !matches!(
                                inbox.recv_timeout(Duration::from_millis(50)),
                                Err(mpsc::RecvTimeoutError::Timeout)
                            ) {
                                return;
                            }
                        },
                    };
                    if outbox.try_send(reply).is_err() {
                        return;
                    }
                }
            })?;
        Ok(Self {
            requests: Some(requests),
            replies,
            job: Some(job),
        })
    }
    fn send(&self, request: Request) -> Result<()> {
        self.requests
            .as_ref()
            .context("component worker closed")?
            .try_send(request)
            .map_err(|_| anyhow::anyhow!("component worker unavailable"))
    }
}
impl Drop for Worker {
    fn drop(&mut self) {
        drop(self.requests.take());
        if let Some(job) = self.job.take() {
            let _ = job.join();
        }
    }
}
fn manifest_pin(path: &std::path::Path) -> String {
    read(path, 256 << 10)
        .map(|bytes| digest(&bytes))
        .unwrap_or_default()
}

pub(super) struct Session {
    policy: Replacement,
    grants: Grants,
    scope: Vec<u8>,
    active: String,
    previous: Option<Revision>,
    observed: String,
    next_check: Instant,
    worker: Option<Worker>,
    build: Option<(Instant, String)>,
    event: Option<(Instant, &'static str)>,
    response: String,
}
impl Session {
    pub fn new(linked: &Linked, grants: Grants, policy: Replacement) -> Result<Self> {
        ensure!(
            policy.manifest.is_absolute()
                && policy.tag.iter().all(u8::is_ascii_alphanumeric)
                && (policy.authorized)(),
            "E_DEV_AUTHORITY"
        );
        Ok(Self {
            grants,
            scope: scope(linked.profile())?,
            active: linked.component_sha256(),
            previous: None,
            observed: linked.sha256().into(),
            next_check: Instant::now(),
            worker: None,
            build: None,
            event: Some((Instant::now(), "ready")),
            response: String::new(),
            policy,
        })
    }
    pub fn authorized(&mut self) -> bool {
        let now = Instant::now();
        if now < self.next_check {
            return true;
        }
        self.next_check = now + Duration::from_millis(100);
        (self.policy.authorized)()
    }
    fn pin(&self) -> String {
        manifest_pin(&self.policy.manifest)
    }
    fn stage(&mut self, update: Update) -> Result<()> {
        let Update { start, pin, linked } = update;
        self.observed = pin.clone();
        self.event = Some((start, "rejected"));
        let Ok(linked) = linked else { return Ok(()) };
        if linked.sha256() != pin
            || scope(linked.profile())? != self.scope
            || Instance::check_grants(&linked, &pin, &self.grants).is_err()
        {
            return Ok(());
        }
        let id = linked.component_sha256();
        if id == self.active {
            self.event = Some((start, "noop"));
            return Ok(());
        }
        if self.previous.as_ref().is_some_and(|r| r.id == id) {
            self.event = Some((start, "rollback"));
            return Ok(());
        }
        self.worker
            .as_ref()
            .context("missing component worker")?
            .send(Request::Compile(Box::new(linked)))?;
        self.build = Some((start, id));
        self.event = None;
        Ok(())
    }
    fn candidate(&mut self) -> Result<Option<Revision>> {
        let Some(worker) = &self.worker else {
            return Ok(None);
        };
        match worker.replies.try_recv() {
            Err(TryRecvError::Empty) => Ok(None),
            Err(TryRecvError::Disconnected) => anyhow::bail!("component worker stopped"),
            Ok(Reply::Changed(update)) => {
                self.stage(*update)?;
                if self.event.is_some_and(|(_, event)| event == "rollback") {
                    return Ok(self.previous.take());
                }
                Ok(None)
            }
            Ok(Reply::Built(result)) => {
                let (start, id) = self.build.take().context("unexpected component build")?;
                if self.pin() != self.observed {
                    self.event = Some((start, "superseded"));
                    return Ok(None);
                }
                self.event = Some((start, "rejected"));
                Ok(result.ok().map(|instance| Revision {
                    id,
                    instance: *instance,
                }))
            }
        }
    }
    pub fn frame(
        &mut self,
        view: &mut View,
        input: &Input,
        snapshot: Option<Snapshot>,
        controllers: Option<crate::runtime::controllers::Snapshot>,
        last: &[u8],
        cancelled: impl Fn() -> bool,
    ) -> Result<Vec<u8>> {
        let mut answer = None;
        if let Some(mut candidate) = self.candidate()? {
            let (start, kind) = self.event.context("missing edit")?;
            let rollback = kind == "rollback";
            let valid =
                || (self.policy.authorized)() && self.pin() == self.observed && !cancelled();
            if !valid() {
                self.event = Some((start, "superseded"));
                if rollback {
                    self.previous = Some(candidate);
                }
            } else if !rollback && !last.starts_with(&self.policy.tag) {
                self.event = Some((start, "reset-required"));
            } else {
                let mut trial = trial_input(input, &candidate.instance);
                trial.checkpoint = (!rollback).then(|| last.to_vec());
                let result = candidate.instance.frame_with_cancel(&trial, || !valid());
                let submitted = candidate
                    .instance
                    .graphics()
                    .is_some_and(|g| g.stats().submissions > 0);
                match result {
                    Ok(bytes) if bytes.starts_with(&self.policy.tag) && submitted && valid() => {
                        std::mem::swap(&mut view.instance, &mut candidate.instance);
                        std::mem::swap(&mut self.active, &mut candidate.id);
                        self.previous = Some(candidate);
                        self.event = Some((start, if rollback { "rollback" } else { "applied" }));
                        answer = Some(bytes);
                    }
                    Ok(_) => self.event = Some((start, "reset-required")),
                    Err(_) => self.event = Some((start, "trial-failed")),
                }
            }
        }
        let response = match answer {
            Some(bytes) => bytes,
            None => view
                .instance
                .frame_with_devices(input, snapshot, controllers, cancelled)?,
        };
        if self.event.is_some() {
            self.response = digest(&response);
        }
        Ok(response)
    }
    pub fn presented(&mut self, view: &View, frame: u64, now: Instant) -> Result<()> {
        let Some((start, event)) = self.event.take() else {
            return Ok(());
        };
        (self.policy.report)(Transition {
            event,
            frame,
            active_component_sha256: self.active.clone(),
            observed_profile_sha256: self.observed.clone(),
            observed_to_present_us: now.duration_since(start).as_micros() as u64,
            response_sha256: self.response.clone(),
        });
        if self.worker.is_none() {
            let grants = self.grants.clone();
            let device = view.device.clone();
            let queue = view.queue.clone();
            self.worker = Some(Worker::start(
                self.policy.manifest.clone(),
                move |linked| {
                    Instance::launch_on(
                        linked,
                        linked.sha256(),
                        grants.clone(),
                        device.clone(),
                        queue.clone(),
                    )
                },
            )?);
        }
        self.worker
            .as_ref()
            .unwrap()
            .send(Request::Watch(self.observed.clone()))
    }
}

// Candidate and rollback trials have no pointer snapshot. Do not transfer
// the same button edges through the older keyboard representation either.
fn trial_input(input: &Input, candidate: &Instance) -> Input {
    let mut trial = input.clone();
    trial.sequence = candidate.input().sequence;
    if candidate.pointer_policy().0 {
        trial.keys.retain(|key| !key.starts_with("Mouse"));
    }
    trial
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rollback_does_not_replay_pointer_input() -> Result<()> {
        use crate::runtime::{pointer::Capture, pointer_tests};
        let app = pointer_tests::linked()?;
        let launch = || {
            Instance::launch(
                &app,
                app.sha256(),
                Grants {
                    pointer: Some("app".into()),
                    ..Default::default()
                },
            )
        };
        let mut active = launch()?;
        let mut candidate = launch()?;
        let mut input = active.input();
        input.keys = vec!["MouseLeft".into(), "KeyW".into()];
        let mut click = pointer_tests::click();
        click.capture = Capture::Granted;
        click.motion = (42., -2.);
        click.activation = false;
        let response = active.frame_with_pointer(&input, Some(click), || false)?;
        assert_eq!(response[2], 1);
        assert_eq!(response[56], 1);
        for _ in 0..2 {
            let trial = trial_input(&input, &candidate);
            assert_eq!(trial.keys, ["KeyW"]);
            let response = candidate.frame(&trial)?;
            assert_eq!(response[2], 2);
            assert_eq!(&response[3..68], &[0; 65]);
            std::mem::swap(&mut active, &mut candidate);
        }
        Ok(())
    }

    #[test]
    fn reader_rearms_after_rejection_and_joins_while_idle() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("stage.toml");
        let worker = Worker::start(path.clone(), |_| panic!("unexpected compile"))?;
        let mut observed = String::new();
        for bytes in [b"bad1", b"bad2"] {
            std::fs::write(&path, bytes)?;
            worker.send(Request::Watch(observed))?;
            let Reply::Changed(update) = worker.replies.recv_timeout(Duration::from_secs(5))?
            else {
                panic!("expected update")
            };
            assert!(update.linked.is_err());
            assert_eq!(update.pin, digest(bytes));
            observed = update.pin;
        }
        worker.send(Request::Watch(observed))?;
        drop(worker);
        Ok(())
    }
    #[test]
    fn development_exempts_only_the_root_digest() -> Result<()> {
        let mut profile: Profile = serde_json::from_value(serde_json::json!({
            "version":1,"root":"app","program":{"file":"p.json","sha256":"p"},
            "component":[{"id":"app","file":"a.wasm","sha256":"a","bindings":{"data":"provider"}},
                         {"id":"provider","file":"b.wasm","sha256":"b"}]
        }))?;
        let original = scope(&profile)?;
        profile.component[0].sha256 = "edited".into();
        assert_eq!(scope(&profile)?, original);
        profile.component[1].sha256 = "changed".into();
        assert_ne!(scope(&profile)?, original);
        profile.component[1].sha256 = "b".into();
        profile.component[0]
            .bindings
            .insert("data".into(), "$host".into());
        assert_ne!(scope(&profile)?, original);
        profile.component[0]
            .bindings
            .insert("data".into(), "provider".into());
        profile.program.as_mut().unwrap().sha256 = "other".into();
        assert_ne!(scope(&profile)?, original);
        Ok(())
    }
}
