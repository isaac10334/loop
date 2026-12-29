//! No project discovery. An operator supplies all paths and the separate development policy.
use anyhow::{Context, Result, ensure};
use loop_host::{
    core::json::decode_strict_json,
    resident::{BrowserAccess, Client, Reply, Request, Server, Session, Status},
    workspace::Workspace,
};
use std::{
    io::{self, Write},
    net::SocketAddr,
    path::PathBuf,
    time::Duration,
};

#[derive(clap::Subcommand)]
pub enum Development {
    /// Submit a JSON request in-process. Wait for execution and join on cancellation.
    Once {
        #[arg(long)]
        policy: PathBuf,
        #[arg(long)]
        journal: PathBuf,
        #[arg(long)]
        request: String,
    },
    /// Start a personal Node with one workspace worker on authenticated IPv4 loopback. Stop on newline, EOF or Ctrl-C.
    Serve {
        #[arg(long)]
        policy: PathBuf,
        #[arg(long)]
        journal: PathBuf,
        #[arg(long, default_value_t = 0)]
        port: u16,
        #[arg(long)]
        browser_origin: Option<String>,
    },
    /// Submit the same JSON request to a running host using LOOP_WORKSPACE_TOKEN.
    Call {
        #[arg(long)]
        addr: SocketAddr,
        #[arg(long)]
        epoch: u64,
        #[arg(long)]
        request: String,
    },
}
// Workspace holds one writer lock per policy, including idle watches.
fn open(journal: PathBuf, policy: PathBuf) -> Result<Session> {
    Session::with_workers(journal, Workspace::open(&policy)?, 1)
}

fn parse(s: &str) -> Result<Request> {
    Ok(serde_json::from_value(decode_strict_json(s.as_bytes())?)?)
}
fn token() -> Result<String> {
    std::env::var("LOOP_WORKSPACE_TOKEN")
        .context("E_RESIDENT_CAPABILITY: supply a fresh random 32-byte hex LOOP_WORKSPACE_TOKEN")
}
fn write(reply: &Reply) -> Result<()> {
    println!("{}", serde_json::to_string(reply)?);
    Ok(())
}
impl Development {
    pub fn run(self) -> Result<()> {
        match self {
            Self::Call {
                addr,
                epoch,
                request,
            } => write(&Client::new(addr, &token()?, epoch)?.call(parse(&request)?)?),
            Self::Once {
                policy,
                journal,
                request,
            } => {
                let request = parse(&request)?;
                ensure!(
                    !matches!(
                        request,
                        Request::Reserve { .. }
                            | Request::Renew { .. }
                            | Request::Release { .. }
                            | Request::ExecuteReserved { .. }
                    ),
                    "E_RESIDENT_LEASE: reservations require workspace serve"
                );
                let session = open(journal, policy)?;
                let mut reply = session.call(request)?;
                while let Reply::Job { job } = &reply {
                    if !job.summary.status.active() {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(10));
                    let id = job.summary.id.clone();
                    reply = session.call(if crate::dev::cancellation_requested() {
                        Request::Cancel { id }
                    } else {
                        Request::Observe { id }
                    })?;
                }
                session.shutdown()?;
                write(&reply)?;
                if let Reply::Job { job } = reply {
                    ensure!(
                        job.summary.status == Status::Completed,
                        "E_WORKSPACE_OUTCOME: {:?}; inspect progress and reconcile possible effects before any new attempt",
                        job.summary.status
                    );
                }
                Ok(())
            }
            Self::Serve {
                policy,
                journal,
                port,
                browser_origin,
            } => {
                let browser = browser_origin
                    .map(|origin| {
                        BrowserAccess::new(
                            &origin,
                            &std::env::var("LOOP_OBSERVER_TOKEN").context(
                                "E_RESIDENT_CAPABILITY: supply an independent LOOP_OBSERVER_TOKEN",
                            )?,
                        )
                    })
                    .transpose()?;
                let server = Server::bind(open(journal, policy)?, port, &token()?, browser)?;
                println!(
                    "{}",
                    serde_json::json!({"addr":server.addr(),"epoch":server.epoch()})
                );
                io::stdout().flush()?;
                let (send, recv) = std::sync::mpsc::channel();
                std::thread::spawn(move || {
                    let _ = io::stdin().read_line(&mut String::new());
                    let _ = send.send(());
                });
                while !crate::dev::cancellation_requested()
                    && matches!(
                        recv.recv_timeout(Duration::from_millis(100)),
                        Err(std::sync::mpsc::RecvTimeoutError::Timeout)
                    )
                {}
                server.shutdown()
            }
        }
    }
}
