//! Root-only development replacements. A manifest written last commits a build.
use super::{Grants, Instance, Linked, View};
use crate::{
    profile::{Profile, digest, read},
    runtime::Input,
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
struct Build {
    id: String,
    start: Instant,
    pin: String,
    worker: JoinHandle<Result<Instance>>,
}

pub(super) struct Session {
    policy: Replacement,
    grants: Grants,
    scope: Vec<u8>,
    active: String,
    previous: Option<Revision>,
    observed: String,
    next_check: Instant,
    poll: Option<(Receiver<Update>, mpsc::Sender<()>, JoinHandle<()>)>,
    build: Option<Build>,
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
            poll: None,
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
        read(&self.policy.manifest, 256 << 10)
            .map(|bytes| digest(&bytes))
            .unwrap_or_default()
    }
    fn stage(&mut self, view: &View, update: Update) -> Result<()> {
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
        let grants = self.grants.clone();
        let device = view.device.clone();
        let queue = view.queue.clone();
        let approved = pin.clone();
        let worker = thread::Builder::new()
            .name("loop-stage-component".into())
            .spawn(move || Instance::launch_on(&linked, &approved, grants, device, queue))?;
        self.build = Some(Build {
            id,
            start,
            pin,
            worker,
        });
        self.event = None;
        Ok(())
    }
    fn candidate(&mut self, view: &View) -> Result<Option<Revision>> {
        if let Some((rx, _, _)) = &self.poll {
            match rx.try_recv() {
                Ok(update) => {
                    self.join_poll();
                    self.stage(view, update)?;
                }
                Err(TryRecvError::Empty) => {}
                Err(TryRecvError::Disconnected) => anyhow::bail!("component reader stopped"),
            }
        }
        if self.event.is_some_and(|(_, event)| event == "rollback") {
            return Ok(self.previous.take());
        }
        if !self.build.as_ref().is_some_and(|b| b.worker.is_finished()) {
            return Ok(None);
        }
        let Build {
            id,
            start,
            pin,
            worker,
        } = self.build.take().unwrap();
        self.event = Some((start, "rejected"));
        let Ok(Ok(instance)) = worker.join() else {
            return Ok(None);
        };
        if self.pin() != pin {
            self.event = Some((start, "superseded"));
            return Ok(None);
        }
        Ok(Some(Revision { id, instance }))
    }
    pub fn frame(
        &mut self,
        view: &mut View,
        input: &Input,
        last: &[u8],
        cancelled: impl Fn() -> bool,
    ) -> Result<Vec<u8>> {
        let mut answer = None;
        if let Some(mut candidate) = self.candidate(view)? {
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
                let mut trial = input.clone();
                trial.sequence = candidate.instance.input().sequence;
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
            None => view.instance.frame_with_cancel(input, cancelled)?,
        };
        if self.event.is_some() {
            self.response = digest(&response);
        }
        Ok(response)
    }
    pub fn presented(&mut self, _view: &View, frame: u64, now: Instant) -> Result<()> {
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
        let path = self.policy.manifest.clone();
        let observed = self.observed.clone();
        let (tx, rx) = mpsc::sync_channel(1);
        let (stop, signal) = mpsc::channel();
        let worker = thread::Builder::new()
            .name("loop-read-component".into())
            .spawn(move || {
                loop {
                    let start = Instant::now();
                    let pin = read(&path, 256 << 10)
                        .map(|bytes| digest(&bytes))
                        .unwrap_or_default();
                    if pin != observed {
                        let _ = tx.send(Update {
                            start,
                            pin,
                            linked: Linked::load(&path),
                        });
                        return;
                    }
                    if !matches!(
                        signal.recv_timeout(Duration::from_millis(50)),
                        Err(mpsc::RecvTimeoutError::Timeout)
                    ) {
                        return;
                    }
                }
            })?;
        self.poll = Some((rx, stop, worker));
        Ok(())
    }
    fn join_poll(&mut self) {
        if let Some((_, stop, job)) = self.poll.take() {
            drop(stop);
            let _ = job.join();
        }
    }
}
impl Drop for Session {
    fn drop(&mut self) {
        self.join_poll();
        if let Some(build) = self.build.take() {
            let _ = build.worker.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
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
