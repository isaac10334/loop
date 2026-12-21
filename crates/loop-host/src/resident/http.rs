//! Deliberately small HTTP subset. One length-delimited frame per connection;
//! no chunking, compression, forwarding, redirects, cookies, or persistent reads.
use super::MAX_FRAME;
use anyhow::{Context, Result, ensure};
use std::{
    collections::BTreeMap,
    io::{Read, Write},
    net::TcpStream,
    time::{Duration, Instant},
};

pub(super) const TIMEOUT: Duration = Duration::from_secs(4);
const HEAD: usize = 8192;

pub(super) struct Message {
    pub line: String,
    headers: BTreeMap<String, String>,
    body: Vec<u8>,
    deadline: Instant,
}

fn remaining(deadline: Instant) -> Result<Duration> {
    deadline
        .checked_duration_since(Instant::now())
        .context("E_RESIDENT_TIMEOUT")
}

impl Message {
    pub fn read(stream: &mut TcpStream) -> Result<Self> {
        let deadline = Instant::now() + TIMEOUT;
        let mut bytes = Vec::new();
        let split = loop {
            let mut chunk = [0; 2048];
            stream.set_read_timeout(Some(remaining(deadline)?))?;
            let n = stream.read(&mut chunk)?;
            ensure!(n != 0, "E_RESIDENT_HEADER");
            bytes.extend_from_slice(&chunk[..n]);
            if let Some(i) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
                ensure!(i <= HEAD, "E_RESIDENT_HEADER");
                break i;
            }
            ensure!(bytes.len() <= HEAD, "E_RESIDENT_HEADER");
        };
        let mut lines = std::str::from_utf8(&bytes[..split])?.split("\r\n");
        let line = lines.next().context("E_RESIDENT_HEADER")?.to_owned();
        let mut headers = BTreeMap::new();
        for field in lines {
            let (name, value) = field.split_once(':').context("E_RESIDENT_HEADER")?;
            ensure!(
                !name.is_empty()
                    && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                    && value.bytes().all(|b| (32..=126).contains(&b)),
                "E_RESIDENT_HEADER"
            );
            ensure!(
                headers
                    .insert(name.to_ascii_lowercase(), value.trim().to_string())
                    .is_none(),
                "E_RESIDENT_HEADER"
            );
        }
        for key in ["transfer-encoding", "content-encoding", "cookie", "expect"] {
            ensure!(!headers.contains_key(key), "E_RESIDENT_HEADER");
        }
        Ok(Self {
            line,
            headers,
            body: bytes.split_off(split + 4),
            deadline,
        })
    }
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).map(String::as_str)
    }
    pub fn body(mut self, stream: &mut TcpStream) -> Result<Vec<u8>> {
        ensure!(
            self.header("content-type") == Some("application/json"),
            "E_RESIDENT_JSON"
        );
        let len = self.header("content-length").context("E_RESIDENT_LENGTH")?;
        ensure!(len.bytes().all(|b| b.is_ascii_digit()), "E_RESIDENT_LENGTH");
        let len = len.parse::<usize>()?;
        ensure!(
            (1..=MAX_FRAME).contains(&len) && self.body.len() <= len,
            "E_RESIDENT_LENGTH"
        );
        let mut offset = self.body.len();
        self.body.resize(len, 0);
        while offset < len {
            stream.set_read_timeout(Some(remaining(self.deadline)?))?;
            let n = stream.read(&mut self.body[offset..])?;
            ensure!(n > 0, "E_RESIDENT_LENGTH");
            offset += n;
        }
        Ok(self.body)
    }
}

pub(super) fn write(stream: &mut TcpStream, head: &str, body: &[u8]) -> Result<()> {
    ensure!(body.len() <= MAX_FRAME, "E_RESIDENT_LIMIT");
    let deadline = Instant::now() + TIMEOUT;
    let headers = format!(
        "{head}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
        body.len()
    );
    for mut bytes in [headers.as_bytes(), body] {
        while !bytes.is_empty() {
            stream.set_write_timeout(Some(remaining(deadline)?))?;
            let n = stream.write(bytes)?;
            ensure!(n > 0, "E_RESIDENT_WRITE");
            bytes = &bytes[n..];
        }
    }
    Ok(())
}
