use super::{
    Reply, Request, Session,
    http::{self, Message},
};
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    io::ErrorKind,
    net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    thread::{self, JoinHandle},
    time::Duration,
};

#[derive(Serialize, Deserialize)]
struct Envelope {
    epoch: u64,
    #[serde(flatten)]
    request: Request,
}

fn token_hash(token: &str) -> Result<[u8; 32]> {
    ensure!(
        token.len() == 64
            && token
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()),
        "E_RESIDENT_CAPABILITY"
    );
    Ok(Sha256::digest(token).into())
}

/// Separate capability for List and Observe, restricted to one literal loopback
/// web origin. Deliver out of band, never via URLs, cookies or page source.
/// Metadata includes public job IDs, epochs and status, not digests or payloads.
pub struct BrowserAccess {
    origin: String,
    hash: [u8; 32],
}
impl BrowserAccess {
    pub fn new(origin: &str, token: &str) -> Result<Self> {
        let addr = origin
            .strip_prefix("http://")
            .and_then(|s| s.parse::<SocketAddr>().ok())
            .context("E_RESIDENT_ORIGIN")?;
        ensure!(
            addr.ip() == Ipv4Addr::LOCALHOST
                && addr.port() != 0
                && origin == format!("http://{addr}"),
            "E_RESIDENT_ORIGIN"
        );
        Ok(Self {
            origin: origin.into(),
            hash: token_hash(token)?,
        })
    }
}

struct Host {
    session: Session,
    addr: SocketAddr,
    hash: [u8; 32],
    browser: Option<BrowserAccess>,
    stop: AtomicBool,
}
impl Host {
    fn serve(&self, mut stream: TcpStream) {
        let mut cors = String::new();
        let (status, body) = match self.handle(&mut stream, &mut cors) {
            Ok(Some(body)) => ("200 OK", body),
            Ok(None) => ("204 No Content", vec![]),
            Err(e) => {
                // Never reflect raw headers, handler errors, inputs or parser details.
                let code = match e.to_string().as_str() {
                    "E_RESIDENT_EPOCH" => "E_RESIDENT_EPOCH",
                    "E_RESIDENT_CONFLICT" => "E_RESIDENT_CONFLICT",
                    "E_RESIDENT_MISSING" => "E_RESIDENT_MISSING",
                    "E_RESIDENT_LEASE" => "E_RESIDENT_LEASE",
                    "E_RESIDENT_TTL" => "E_RESIDENT_TTL",
                    "E_RESIDENT_BUSY" => "E_RESIDENT_BUSY",
                    "E_RESIDENT_FULL" => "E_RESIDENT_FULL",
                    "E_RESIDENT_STORAGE" => "E_RESIDENT_STORAGE",
                    "E_RESIDENT_PLAN" => "E_RESIDENT_PLAN",
                    _ => "E_RESIDENT_DENIED",
                };
                (
                    "403 Forbidden",
                    format!(r#"{{"error":"{code}"}}"#).into_bytes(),
                )
            }
        };
        let head = format!(
            "HTTP/1.1 {status}\r\nCache-Control: no-store\r\nVary: Origin\r\nX-Content-Type-Options: nosniff{cors}"
        );
        let _ = http::write(&mut stream, &head, &body);
    }

    fn handle(&self, stream: &mut TcpStream, cors: &mut String) -> Result<Option<Vec<u8>>> {
        let msg = Message::read(stream)?;
        ensure!(
            msg.header("host") == Some(self.addr.to_string().as_str()),
            "host"
        );
        let browser = match msg.header("origin") {
            Some(origin) => {
                let access = self
                    .browser
                    .as_ref()
                    .filter(|b| b.origin == origin)
                    .context("origin")?;
                *cors = format!("\r\nAccess-Control-Allow-Origin: {origin}");
                if msg.line == "OPTIONS /v1 HTTP/1.1" {
                    ensure!(
                        msg.header("access-control-request-method") == Some("POST"),
                        "method"
                    );
                    cors.push_str("\r\nAccess-Control-Allow-Methods: POST\r\nAccess-Control-Allow-Headers: Authorization, Content-Type");
                    return Ok(None);
                }
                Some(access)
            }
            None => None,
        };
        ensure!(msg.line == "POST /v1 HTTP/1.1", "method");
        let token = msg
            .header("authorization")
            .and_then(|v| v.strip_prefix("Bearer "))
            .context("bearer")?;
        ensure!(
            token_hash(token)? == browser.map_or(self.hash, |b| b.hash),
            "auth"
        );
        let env: Envelope = serde_json::from_slice(&msg.body(stream)?)?;
        ensure!(env.epoch == self.session.epoch(), "E_RESIDENT_EPOCH");
        if browser.is_some() {
            ensure!(
                matches!(env.request, Request::Observe { .. } | Request::List),
                "read only"
            );
        }
        let mut reply = self.session.call(env.request)?;
        if browser.is_some() {
            match &mut reply {
                Reply::Job { job } => {
                    job.summary.digest.clear();
                    job.progress = None;
                    job.result = None;
                }
                Reply::List { jobs } => jobs.iter_mut().for_each(|j| j.digest.clear()),
                _ => bail!("read only"),
            }
        }
        Ok(Some(serde_json::to_vec(&reply)?))
    }

    fn listen(self: Arc<Self>, listener: TcpListener) -> Result<()> {
        let mut connections: Vec<JoinHandle<()>> = Vec::new();
        let result = loop {
            if self.stop.load(Ordering::Acquire) {
                break Ok(());
            }
            connections.retain(|c| !c.is_finished());
            if connections.len() < 16 {
                match listener.accept() {
                    Ok((stream, _)) => {
                        let host = self.clone();
                        if stream.set_nonblocking(false).is_ok()
                            && let Ok(worker) =
                                thread::Builder::new().spawn(move || host.serve(stream))
                        {
                            connections.push(worker);
                        }
                        continue;
                    }
                    Err(e) if e.kind() == ErrorKind::WouldBlock => (),
                    Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                    Err(e) => break Err(e.into()),
                }
            }
            thread::park_timeout(Duration::from_millis(5));
        };
        drop(listener);
        let shutdown = self.session.shutdown();
        for connection in connections {
            let _ = connection.join();
        }
        result.and(shutdown)
    }
}

/// HTTP/1.1 POST `/v1` on 127.0.0.1 only. Use a fresh, independently random
/// 32-byte bearer per role per launch, encoded as 64 lowercase hex digits.
/// This checks encoding, not entropy. Local plaintext, not peer authentication:
/// use a trusted endpoint and protect the launch channel. Do not expose publicly.
/// One JSON request (`epoch` plus flattened Request) per connection, 8 KiB
/// headers, 512 KiB frames, four-second read/write deadlines, 16 connections.
pub struct Server {
    host: Arc<Host>,
    listener: Option<JoinHandle<Result<()>>>,
}
impl Server {
    /// Port zero selects a free loopback port. Takes ownership of the session.
    pub fn bind(
        session: Session,
        port: u16,
        token: &str,
        browser: Option<BrowserAccess>,
    ) -> Result<Self> {
        let hash = token_hash(token)?;
        ensure!(
            !browser.as_ref().is_some_and(|b| b.hash == hash),
            "E_RESIDENT_CAPABILITY"
        );
        let socket = TcpListener::bind((Ipv4Addr::LOCALHOST, port))?;
        socket.set_nonblocking(true)?;
        let host = Arc::new(Host {
            session,
            addr: socket.local_addr()?,
            hash,
            browser,
            stop: AtomicBool::new(false),
        });
        let runner = host.clone();
        let listener = thread::Builder::new()
            .name("resident-loopback".into())
            .spawn(move || runner.listen(socket))?;
        Ok(Self {
            host,
            listener: Some(listener),
        })
    }
    pub fn addr(&self) -> SocketAddr {
        self.host.addr
    }
    pub fn epoch(&self) -> u64 {
        self.host.session.epoch()
    }
    /// Stop accepting connections, cancel and join owned jobs, close the session.
    pub fn shutdown(mut self) -> Result<()> {
        self.stop()
    }
    fn stop(&mut self) -> Result<()> {
        if let Some(listener) = self.listener.take() {
            self.host.stop.store(true, Ordering::Release);
            listener.thread().unpark();
            listener
                .join()
                .map_err(|_| anyhow::anyhow!("E_RESIDENT_LISTENER"))??;
        }
        Ok(())
    }
}
impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.stop();
    }
}

/// Epoch-bound full-access client. No automatic retry, redirects, discovery or
/// ambient credentials. A transport error does not prove an effect failed.
#[derive(Clone)]
pub struct Client {
    addr: SocketAddr,
    token: String,
    epoch: u64,
}
impl Client {
    pub fn new(addr: SocketAddr, token: &str, epoch: u64) -> Result<Self> {
        ensure!(
            addr.ip() == Ipv4Addr::LOCALHOST && addr.port() != 0 && epoch != 0,
            "E_RESIDENT_ENDPOINT"
        );
        token_hash(token)?;
        Ok(Self {
            addr,
            token: token.into(),
            epoch,
        })
    }
    pub fn call(&self, request: Request) -> Result<Reply> {
        let body = serde_json::to_vec(&Envelope {
            epoch: self.epoch,
            request,
        })?;
        let mut stream = TcpStream::connect_timeout(&self.addr, http::TIMEOUT)?;
        let head = format!(
            "POST /v1 HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {}",
            self.addr, self.token
        );
        http::write(&mut stream, &head, &body)?;
        let msg = Message::read(&mut stream)?;
        let ok = msg.line == "HTTP/1.1 200 OK";
        let body = msg.body(&mut stream)?;
        if !ok {
            let e: serde_json::Value = serde_json::from_slice(&body)?;
            let code = e["error"].as_str().filter(|s| {
                s.starts_with("E_RESIDENT_")
                    && s.len() < 40
                    && s.bytes().all(|b| b.is_ascii_uppercase() || b == b'_')
            });
            bail!("{}", code.unwrap_or("E_RESIDENT_DENIED"));
        }
        Ok(serde_json::from_slice(&body)?)
    }
}
