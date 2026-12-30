//! One paired-build session over iroh. The controller owns the job and
//! verifies the signed messages. This process never receives a destination
//! URL, filesystem path, arbitrary protocol or command to execute.
#[cfg(not(feature = "iroh-transport"))]
fn main() {
    eprintln!("Enable iroh-transport to run the paired build example");
    std::process::exit(1);
}

#[cfg(feature = "iroh-transport")]
#[tokio::main(worker_threads = 2)]
async fn main() {
    if transport::run().await.is_err() {
        eprintln!("Paired build transport unavailable. Check mode and pins, then pair again.");
        std::process::exit(1);
    }
}

#[cfg(feature = "iroh-transport")]
mod transport {
    use iroh::{
        Endpoint, EndpointAddr, EndpointId, RelayMap, RelayMode, TransportAddr,
        defaults::prod::default_na_east_relay,
        endpoint::{Builder, Connection, PortmapperConfig, RecvStream, SendStream, presets},
    };
    use serde_json::{Value, json};
    use std::{
        io::{self, BufRead, Read, Write},
        net::Ipv4Addr,
        time::Duration,
    };
    use tokio::{
        sync::{mpsc, oneshot},
        time::{sleep, timeout},
    };

    type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
    type Input = mpsc::Receiver<Vec<u8>>;
    const LIMIT: usize = 65536;
    const ALPN: &[u8] = b"loop/paired-build/answer-v1";
    const PROBE: &[u8] = b"loop/paired-build/probe-v1";
    const SESSION: Duration = Duration::from_secs(300);

    // A detached blocking reader keeps the async deadlines effective even
    // when a controller stops writing. Never allocate an unbounded line.
    fn input() -> (Input, oneshot::Receiver<()>) {
        // The controller may queue the peer ticket and its first request
        // together. Fail on excess input instead of blocking EOF detection.
        let (tx, rx) = mpsc::channel(2);
        let (on_exit, stopped) = oneshot::channel();
        std::thread::spawn(move || {
            let _guard = on_exit;
            let mut stdin = io::stdin().lock();
            loop {
                let mut line = Vec::new();
                let read = stdin
                    .by_ref()
                    .take(LIMIT as u64 + 2)
                    .read_until(b'\n', &mut line);
                if read.is_err() || line.pop() != Some(b'\n') {
                    return;
                }
                if line.last() == Some(&b'\r') {
                    line.pop();
                }
                if line.len() > LIMIT || tx.try_send(line).is_err() {
                    return;
                }
            }
        });
        (rx, stopped)
    }

    fn output(line: &[u8]) -> Result<()> {
        let mut out = io::stdout().lock();
        out.write_all(line)?;
        out.write_all(b"\n")?;
        out.flush()?;
        Ok(())
    }

    fn envelope(line: &[u8], sequence: u64) -> Result<String> {
        let (index, payload, signature): (u64, String, String) = serde_json::from_slice(line)?;
        if index != sequence
            || payload.len() > 8192
            || line.contains(&b'\n')
            || line.contains(&b'\r')
            || signature.len() != 88
            || !signature.ends_with("==")
            || !signature
                .bytes()
                .take(86)
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/'))
        {
            return Err("invalid signed envelope".into());
        }
        Ok(payload)
    }

    fn builder(alpn: &[u8]) -> Builder {
        Endpoint::builder(presets::Minimal)
            .alpns(vec![alpn.to_vec()])
            .portmapper_config(PortmapperConfig::Disabled)
            .net_report_config(iroh::NetReportConfig::minimal())
            .dns_resolver(
                iroh::dns::DnsResolver::builder()
                    .with_system_defaults()
                    .disable_fallback()
                    .build(),
            )
            .clear_ip_transports()
            .clear_relay_transports()
    }

    fn relay(bootstrap: bool) -> Result<RelayMode> {
        let mut config = default_na_east_relay();
        if config.url != "https://use1-1.relay.n0.iroh.link./".parse::<iroh::RelayUrl>()?
            || config.quic.as_ref().map(|q| q.port) != Some(7842)
            || config.auth_token.is_some()
        {
            return Err("unreviewed relay configuration".into());
        }
        if !bootstrap {
            config.quic = None;
        }
        Ok(RelayMode::Custom(RelayMap::from_iter([config])))
    }

    fn peer(ticket: &str, loopback: bool) -> Result<EndpointAddr> {
        let (key, port) = ticket.split_once(':').unwrap_or((ticket, ""));
        let id: EndpointId = key.parse()?;
        if id.to_string() != key {
            return Err("invalid pin".into());
        }
        let addr = EndpointAddr::new(id);
        if loopback {
            let n: u16 = port.parse()?;
            if n == 0 || n.to_string() != port {
                return Err("invalid loopback port".into());
            }
            Ok(addr.with_ip_addr((Ipv4Addr::LOCALHOST, n).into()))
        } else if key == ticket {
            Ok(addr.with_relay_url(default_na_east_relay().url))
        } else {
            Err("unexpected address".into())
        }
    }

    async fn connect(
        ep: &Endpoint,
        addr: EndpointAddr,
        client: bool,
        alpn: &[u8],
    ) -> Result<Connection> {
        let pin = addr.id;
        let conn = if client {
            ep.connect(addr, alpn).await?
        } else {
            ep.accept().await.ok_or("closed")?.await?
        };
        if conn.remote_id() != pin || pin == ep.id() {
            conn.close(1u32.into(), b"denied");
            ep.close().await;
            return Err("wrong peer".into());
        }
        Ok(conn)
    }

    async fn send(mut tx: SendStream, line: &[u8]) -> Result<()> {
        tx.write_all(line).await?;
        tx.finish()?;
        if tx.stopped().await?.is_some() {
            return Err("peer stopped".into());
        }
        Ok(())
    }

    async fn receive(mut rx: RecvStream, max: usize) -> Result<Vec<u8>> {
        Ok(rx.read_to_end(max).await?)
    }

    // remove_relay only updates the relay map. An existing QUIC connection
    // could still change paths. Use the negotiated UDP tuple on a new
    // IP-only endpoint before the first application message in either direction.
    async fn direct(
        ep: Endpoint,
        addr: EndpointAddr,
        client: bool,
        loopback: bool,
    ) -> Result<(Endpoint, EndpointAddr)> {
        let pin = addr.id;
        let conn = connect(&ep, addr, client, PROBE).await?;
        let remote = {
            let mut paths = conn.paths_stream();
            let path = paths
                .wait_any(|p| p.is_selected() && p.is_ip())
                .await
                .ok_or("no IP path")?;
            match path.remote_addr() {
                TransportAddr::Ip(a) => *a,
                _ => return Err("no IP path".into()),
            }
        };
        if remote.ip().is_loopback() != loopback {
            return Err("unexpected IP path".into());
        }
        let local = ep
            .bound_sockets()
            .into_iter()
            .find(|s| s.is_ipv4() == remote.is_ipv4())
            .ok_or("missing socket")?;
        let key = ep.secret_key().clone();
        if client {
            let (tx, rx) = conn.open_bi().await?;
            send(tx, b"ready").await?;
            if receive(rx, 2).await? != b"ok" {
                return Err("no acknowledgement".into());
            }
            // Let the owner see the FIN acknowledgement and close first.
            conn.closed().await;
        } else {
            let (tx, rx) = conn.accept_bi().await?;
            if receive(rx, 5).await? != b"ready" {
                return Err("invalid probe".into());
            }
            send(tx, b"ok").await?;
        }
        drop(conn);
        ep.close().await;
        drop(ep);
        for _ in 0..20 {
            let binding = builder(ALPN).secret_key(key.clone()).bind_addr(local)?;
            if let Ok(data) = binding.bind().await {
                if data.bound_sockets() != [local] {
                    return Err("socket changed".into());
                }
                return Ok((data, EndpointAddr::new(pin).with_ip_addr(remote)));
            }
            sleep(Duration::from_millis(50)).await;
        }
        Err("UDP rebind failed".into())
    }

    fn run_id(id: &str) -> bool {
        id.len() == 36
            && id.bytes().enumerate().all(|(i, b)| {
                if matches!(i, 8 | 13 | 18 | 23) {
                    b == b'-'
                } else {
                    b.is_ascii_hexdigit()
                }
            })
    }

    // This validator constrains transport vocabulary. The signed application
    // session still checks both identities, the offer and exact source bytes.
    enum Call {
        Offer(String),
        Submit,
        Inspect(String),
    }

    fn request(line: &[u8], seq: u64, mode: &str) -> Result<Call> {
        let payload = envelope(line, seq)?;
        let fields: Vec<String> = serde_json::from_str(&payload)?;
        let route_ok =
            |r: &str| matches!(r, "relay" | "direct") && (mode == "loopback" || r == mode);
        match fields.as_slice() {
            [name, route] if seq == 0 && name == "answer-v1" && route_ok(route) => {
                Ok(Call::Offer(payload))
            }
            [name, route, review]
                if seq > 0
                    && name == "submit"
                    && route_ok(route)
                    && review.contains("answer.wat") =>
            {
                Ok(Call::Submit)
            }
            [name, id] if seq > 0 && name == "inspect" && run_id(id) => {
                Ok(Call::Inspect(id.clone()))
            }
            _ => Err("invalid build request".into()),
        }
    }

    fn reply(line: &[u8], seq: u64, call: Call) -> Result<()> {
        let payload = envelope(line, seq)?;
        let valid = match call {
            Call::Offer(offer) => offer == payload,
            Call::Submit => run_id(&payload),
            Call::Inspect(id) => {
                let receipt: Value = serde_json::from_str(&payload)?;
                receipt["id"] == id
                    && receipt["offer"].is_string()
                    && receipt["status"].is_string()
                    && receipt["usage"].is_u64()
                    && receipt.as_object().is_some_and(|obj| {
                        obj.keys().all(|k| {
                            matches!(k.as_str(), "id" | "offer" | "status" | "usage" | "output")
                        })
                    })
                    && receipt
                        .get("output")
                        .is_none_or(|v| v.as_str().is_some_and(|s| s.len() == 52))
            }
        };
        if !valid {
            return Err("invalid build reply".into());
        }
        Ok(())
    }

    fn counters(conn: &Connection, mode: &str) -> Result<(u64, u64)> {
        let paths = conn.paths();
        let path = paths
            .iter()
            .find(|p| p.is_selected())
            .ok_or("missing path")?;
        match path.remote_addr() {
            TransportAddr::Ip(a)
                if mode != "relay" && a.ip().is_loopback() == (mode == "loopback") => {}
            TransportAddr::Relay(url) if mode == "relay" && *url == default_na_east_relay().url => {
            }
            _ => return Err("unexpected path".into()),
        }
        let stats = path.stats();
        Ok((stats.udp_tx.bytes, stats.udp_rx.bytes))
    }

    async fn exchange(
        conn: &Connection,
        lines: &mut Input,
        seq: u64,
        mode: &str,
        client: bool,
    ) -> Result<()> {
        let result = if client {
            let line = lines.recv().await.ok_or("client ended")?;
            let call = request(&line, seq, mode)?;
            counters(conn, mode)?;
            let response = timeout(Duration::from_secs(5), async {
                let (tx, rx) = conn.open_bi().await?;
                send(tx, &line).await?;
                receive(rx, LIMIT).await
            })
            .await??;
            reply(&response, seq, call)?;
            Some(response)
        } else {
            let (tx, rx) = conn.accept_bi().await?;
            let line = receive(rx, LIMIT).await?;
            let call = request(&line, seq, mode)?;
            counters(conn, mode)?;
            output(&line)?;
            let response = lines.recv().await.ok_or("owner ended")?;
            reply(&response, seq, call)?;
            counters(conn, mode)?;
            send(tx, &response).await?;
            None
        };
        let (sent, received) = counters(conn, mode)?;
        eprintln!(
            "{}",
            json!({"exchange":seq+1,"route":mode,"selected": if mode=="relay" {"relay"} else {"ip"},
            "sent":sent,"received":received})
        );
        if let Some(response) = result {
            output(&response)?;
        }
        Ok(())
    }

    pub async fn run() -> Result<()> {
        let (lines, stopped) = input();
        tokio::select! {
            biased;
            _ = stopped => Ok(()),
            result = timeout(SESSION, session(lines)) => result?,
        }
    }

    async fn session(mut lines: Input) -> Result<()> {
        let [role, mode]: [String; 2] = std::env::args()
            .skip(1)
            .collect::<Vec<_>>()
            .try_into()
            .map_err(|_| "expected role and route")?;
        let client = match role.as_str() {
            "owner" => false,
            "client" => true,
            _ => return Err("unknown role".into()),
        };
        let mode = mode.as_str();

        let binding = match mode {
            "loopback" => builder(PROBE).bind_addr((Ipv4Addr::LOCALHOST, 0))?,
            "relay" => builder(ALPN).relay_mode(relay(false)?),
            "direct" => builder(PROBE)
                .relay_mode(relay(true)?)
                .bind_addr((Ipv4Addr::UNSPECIFIED, 0))?,
            _ => return Err("unknown mode".into()),
        };
        let ep = timeout(Duration::from_secs(10), binding.bind()).await??;
        let ticket = if mode == "loopback" {
            let [socket] = ep.bound_sockets()[..] else {
                return Err("expected isolated bind".into());
            };
            if !socket.ip().is_loopback() {
                return Err("expected loopback".into());
            }
            format!("{}:{}", ep.id(), socket.port())
        } else {
            if mode == "direct" {
                timeout(Duration::from_secs(20), ep.online()).await?;
            }
            ep.id().to_string()
        };
        output(json!({"ticket":ticket}).to_string().as_bytes())?;
        let ticket = lines.recv().await.ok_or("missing ticket")?;
        let addr = peer(std::str::from_utf8(&ticket)?, mode == "loopback")?;
        if addr.id == ep.id() {
            return Err("same endpoint".into());
        }
        let (ep, addr) = if mode == "relay" {
            (ep, addr)
        } else {
            timeout(
                Duration::from_secs(if mode == "loopback" && client {
                    8
                } else if client {
                    35
                } else {
                    180
                }),
                direct(ep, addr, client, mode == "loopback"),
            )
            .await??
        };
        // With no UDP socket or HTTPS probes, relay-only endpoints never
        // select a home relay. An outbound attempt to the pinned client opens
        // the configured WebSocket on demand. No streams travel on that dial.
        let warm = async {
            loop {
                let _ = ep.connect(addr.clone(), PROBE).await;
                sleep(Duration::from_secs(10)).await;
            }
        };
        let conn = tokio::select! {
            res = timeout(Duration::from_secs(if client {15} else {180}),connect(&ep, addr.clone(), client, ALPN)) => res??,
            _ = warm, if !client && mode=="relay" => unreachable!(),
        };
        timeout(
            Duration::from_secs(5),
            conn.paths_stream().wait_any(|p| p.is_selected()),
        )
        .await?
        .ok_or("missing data path")?;
        let result = timeout(SESSION, async {
            for seq in 0..128 {
                tokio::select! {
                    _ = conn.closed() => break,
                    res = exchange(&conn, &mut lines, seq, mode, client) => res?,
                }
            }
            Ok::<_, Box<dyn std::error::Error>>(())
        })
        .await;
        ep.close().await;
        result?
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn tickets_do_not_select_a_host_or_relay() {
            let key = iroh::SecretKey::from_bytes(&[7; 32]).public().to_string();
            let local = format!("{key}:12345");
            assert!(
                peer(&local, true)
                    .unwrap()
                    .ip_addrs()
                    .all(|a| a.ip().is_loopback())
            );
            assert!(peer(&local, false).is_err());
            assert!(peer(&key, true).is_err());
            assert!(peer(&format!("{key}:0"), true).is_err());
            assert!(peer(&format!("{key}:example.org:443"), true).is_err());
            let addr = peer(&key, false).unwrap();
            let url = addr.relay_urls().next().unwrap();
            for direct in [false, true] {
                let map = relay(direct).unwrap().relay_map();
                assert_eq!(map.len(), 1);
                assert_eq!(map.get(url).unwrap().quic.is_some(), direct);
            }
        }

        #[test]
        fn transport_denies_other_operations_and_replayed_sequences() {
            let wire = |n: u64, data: Value| {
                json!([n, data.to_string(), "A".repeat(86) + "=="]).to_string()
            };
            let first = wire(0, json!(["answer-v1", "relay"]));
            assert!(request(first.as_bytes(), 0, "relay").is_ok());
            assert!(request(first.as_bytes(), 0, "direct").is_err());
            assert!(request(first.as_bytes(), 1, "relay").is_err());
            for data in [
                json!(["exec", "shell"]),
                json!(["inspect", "bad-id"]),
                json!(["submit", "relay", "unreviewed"]),
            ] {
                assert!(request(wire(1, data).as_bytes(), 1, "relay").is_err());
            }
        }
    }
}
