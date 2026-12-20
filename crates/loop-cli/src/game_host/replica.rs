//! Explicit trusted-parent transport. No stdin, network, credentials or OS handles
//! are inherited by the Component. Each CLI process has exactly one foreground view.
use super::{GameComponentRuntime, interaction::Snapshot, scene_gpu::Upload, sha256_bytes};
use anyhow::{Context, Result, bail, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    io::{self, BufRead, Read, Write},
    sync::mpsc::{self, Receiver, TryRecvError},
    time::{Duration, Instant},
};

const LINE_LIMIT: u64 = 18 * 1024;
const MAX_SNAPSHOT: usize = 4096;
const MAX_INTENT: usize = 256;
const LEASE: Duration = Duration::from_secs(10);

#[derive(Deserialize, Debug)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
enum Message {
    Snapshot { revision: u64, payload: Vec<u8> },
    Input { base: u64, input: Snapshot },
    Ping {},
}

fn read(source: &mut impl BufRead) -> Result<Option<Message>> {
    let mut line = Vec::new();
    let len = source.take(LINE_LIMIT).read_until(b'\n', &mut line)?;
    if len == 0 {
        return Ok(None);
    }
    ensure!(
        line.last() == Some(&b'\n'),
        "E_REPLICA_LINE: incomplete or oversized message"
    );
    let msg = serde_json::from_slice(&line)
        .map_err(|_| anyhow::anyhow!("E_REPLICA_MESSAGE: invalid envelope"))?;
    match &msg {
        Message::Snapshot { payload, .. } => ensure!(
            (1..=MAX_SNAPSHOT).contains(&payload.len()),
            "E_REPLICA_SIZE: invalid snapshot size"
        ),
        Message::Input { input, .. } => input.validate()?,
        Message::Ping {} => (),
    }
    Ok(Some(msg))
}

// Neither a stalled reader nor EOF may pin a viewport or its device. This
// process-scoped writer owns only serialized events, not a runtime or a window.
struct Output {
    tx: mpsc::SyncSender<Value>,
    drained: Receiver<io::Result<()>>,
}
impl Output {
    fn start() -> Result<Self> {
        let (tx, rx) = mpsc::sync_channel::<Value>(4);
        let (end, drained) = mpsc::sync_channel(1);
        std::thread::Builder::new()
            .name("replica-stdout".into())
            .spawn(move || {
                let result = rx.into_iter().try_for_each(|event| {
                    let mut out = io::stdout().lock();
                    writeln!(out, "{event}")?;
                    out.flush()
                });
                let _ = end.send(result);
            })?;
        Ok(Self { tx, drained })
    }
    fn send(&self, event: Value) -> Result<()> {
        self.tx
            .try_send(event)
            .map_err(|_| anyhow::anyhow!("E_REPLICA_OUTPUT: supervisor disconnected or too slow"))
    }
    fn finish(self) -> Result<()> {
        drop(self.tx);
        self.drained
            .recv_timeout(Duration::from_secs(1))
            .context("E_REPLICA_OUTPUT: supervisor did not drain replies")?
            .context("E_REPLICA_OUTPUT: supervisor disconnected")
    }
}
pub(crate) fn finish_receipt(receipt: Value) -> Result<()> {
    let output = Output::start()?;
    output.send(receipt)?;
    output.finish()
}

pub(super) struct Link {
    output: Output,
    rx: Receiver<Result<Message>>,
    revision: u64,
    digest: String,
    pending: Option<&'static str>,
    submitted: Option<Upload>,
    last: Instant,
    closed: bool,
}
impl Link {
    pub(super) fn start(rt: &mut GameComponentRuntime) -> Result<Self> {
        ensure!(
            rt.replica.is_some(),
            "E_REPLICA_CONTRACT: expected a linked-field Component"
        );
        let (tx, rx) = mpsc::sync_channel(1);
        // A blocked stdin reader owns no runtime or viewport resources. Its
        // lifetime ends on supervisor EOF or process exit, not during GPU joins.
        std::thread::Builder::new()
            .name("replica-stdin".into())
            .spawn(move || {
                let mut input = io::stdin().lock();
                while let Some(next) = read(&mut input).transpose() {
                    if tx.send(next).is_err() {
                        break;
                    }
                }
            })?;
        let Message::Snapshot { revision, payload } = rx
            .recv_timeout(LEASE)
            .context("E_REPLICA_INITIAL: expected snapshot")??
        else {
            bail!("E_REPLICA_INITIAL: expected snapshot")
        };
        let mut link = Self {
            output: Output::start()?,
            rx,
            revision,
            digest: String::new(),
            pending: None,
            submitted: None,
            last: Instant::now(),
            closed: false,
        };
        link.receive(rt, revision, &payload)?;
        Ok(link)
    }
    fn receive(
        &mut self,
        rt: &mut GameComponentRuntime,
        revision: u64,
        bytes: &[u8],
    ) -> Result<()> {
        ensure!(
            self.digest.is_empty() || revision > self.revision,
            "E_REPLICA_STALE: expected a newer revision"
        );
        rt.store.set_fuel(super::CALL_FUEL)?;
        rt.replica
            .as_ref()
            .unwrap()
            .call_receive(&mut rt.store, revision, bytes)
            .map_err(|_| anyhow::anyhow!("E_REPLICA_RECEIVE: guest trap"))?
            .map_err(|_| anyhow::anyhow!("E_REPLICA_REJECTED: guest rejected snapshot"))?;
        self.revision = revision;
        self.digest = sha256_bytes(bytes);
        self.pending = Some("snapshot");
        Ok(())
    }
    pub(super) fn finish(self) -> Result<()> {
        self.output.finish()
    }
    pub(super) fn closed(&self) -> bool {
        self.closed
    }
    pub(super) fn accepts_input(&self) -> bool {
        !self.closed && self.pending.is_none()
    }
    pub(super) fn check_lease(&self) -> Result<()> {
        ensure!(
            self.last.elapsed() < LEASE,
            "E_REPLICA_TIMEOUT: supervisor lost"
        );
        Ok(())
    }
    pub(super) fn poll(&mut self, rt: &mut GameComponentRuntime) -> Result<Option<Snapshot>> {
        self.check_lease()?;
        if self.pending.is_some() {
            return Ok(None);
        }
        let event = match self.rx.try_recv() {
            Ok(value) => value?,
            Err(TryRecvError::Empty) => return Ok(None),
            Err(TryRecvError::Disconnected) => {
                self.closed = true;
                return Ok(None);
            }
        };
        self.last = Instant::now();
        match event {
            Message::Snapshot { revision, payload } => self.receive(rt, revision, &payload)?,
            Message::Input { base, input } => {
                ensure!(
                    base == self.revision,
                    "E_REPLICA_STALE: input does not match the displayed revision"
                );
                self.pending = Some("input");
                return Ok(Some(input));
            }
            Message::Ping {} => (),
        }
        Ok(None)
    }
    pub(super) fn take_intent(&self, rt: &mut GameComponentRuntime) -> Result<()> {
        rt.store.set_fuel(super::CALL_FUEL)?;
        if let Some(payload) = rt
            .replica
            .as_ref()
            .unwrap()
            .call_take_intent(&mut rt.store)?
        {
            ensure!(
                self.pending != Some("snapshot")
                    && !self.closed
                    && (1..=MAX_INTENT).contains(&payload.len()),
                "E_REPLICA_INTENT: invalid or premature intent"
            );
            self.output
                .send(json!({"event":"intent","base":self.revision,"payload":payload}))?;
        }
        Ok(())
    }
    pub(super) fn publish(
        &mut self,
        presented: bool,
        rt: &GameComponentRuntime,
        upload: Upload,
        start: Instant,
    ) -> Result<()> {
        if let Some(kind) = self.pending {
            let submitted = self.submitted.get_or_insert(upload);
            if presented {
                self.output.send(
                    json!({"event":"presented","kind":kind,"revision":self.revision,"payloadSha256":self.digest,
                    "scene":rt.scene_receipt(),"upload":submitted,"cpuFrameUs":start.elapsed().as_micros() as u64}),
                )?;
                self.submitted = None;
                self.pending = None;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounded_before_guest_dispatch() {
        for bad in [
            "{\"kind\":\"ping\"}",
            "{\"kind\":\"ping\",\"role\":\"editor\"}\n",
            "{\"kind\":\"snapshot\",\"revision\":0,\"payload\":[]}\n",
        ] {
            assert!(read(&mut bad.as_bytes()).is_err());
        }
        let too_many = format!(
            "{}\n",
            json!({"kind":"snapshot","revision":1,"payload":vec![1;4097]})
        );
        assert!(read(&mut too_many.as_bytes()).is_err());
        let too_long = vec![b' '; LINE_LIMIT as usize + 1];
        let mut bytes = too_long.as_slice();
        assert!(read(&mut bytes).is_err());
        assert_eq!(bytes.len(), 1);
        assert!(matches!(
            read(&mut b"{\"kind\":\"ping\"}\n".as_slice()).unwrap(),
            Some(Message::Ping {})
        ));
    }
}
