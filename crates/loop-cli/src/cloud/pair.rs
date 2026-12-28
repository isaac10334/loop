//! Browser-approved desk actions. Never use saved credentials or server-supplied URLs.
use super::featured::{lower_hex, origin};
use anyhow::{Context, Result, anyhow, ensure};
use reqwest::{Client, RequestBuilder, StatusCode, Url};
use serde_json::{Value, json};
use std::io::Write;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const POLL_INTERVAL: Duration = Duration::from_secs(2);
const POLL_LIMIT: Duration = Duration::from_secs(300);
const MAX_RESPONSE: usize = 16 * 1024;

struct Pair {
    client: Client,
    root: Url,
    pin: Value,
    api: &'static str,
}

pub(super) fn desk_origin(input: &str) -> Result<Url> {
    let input = input.strip_suffix('/').unwrap_or(input);
    // Match only the local desk sandbox. Pin localhost below, without DNS or proxies.
    if input == "http://localhost:8791" {
        return Ok(Url::parse(input)?);
    }
    let url = origin(input)?;
    ensure!(url.scheme() == "https", "pairing requires an HTTPS origin");
    Ok(url)
}

fn token(grant: &Value) -> Result<&str> {
    grant["token"]
        .as_str()
        .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_graphic()))
        .context("invalid pairing token")
}

fn check_expiry(grant: &Value) -> Result<()> {
    let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis();
    ensure!(
        grant["expiresAt"]
            .as_u64()
            .is_some_and(|ms| u128::from(ms) > now),
        "invalid or expired pairing grant"
    );
    Ok(())
}

// A registry grant is consumed by execute. Never retry it or call the import revoke route.
pub(super) async fn registry(root: Url, pin: Value, payload: Value, limit: usize) -> Result<Value> {
    let pair = Pair::build(root, "registry", pin)?;
    let grant = pair.approve(send, std::io::stdout(), POLL_INTERVAL).await?;
    ensure!(!crate::dev::cancellation_requested(), "pairing cancelled");
    ensure!(
        grant["orgId"] == pair.pin["orgId"] && grant["projectId"] == pair.pin["projectId"],
        "unexpected registry grant scope"
    );
    check_expiry(&grant)?;
    let request = pair.post("execute", &payload).bearer_auth(token(&grant)?);
    let (status, receipt) = send_bounded(request, limit).await?;
    ensure!(
        status == StatusCode::OK,
        "registry action failed ({status})"
    );
    ensure!(
        receipt["orgId"] == pair.pin["orgId"] && receipt["projectId"] == pair.pin["projectId"],
        "unexpected registry receipt scope"
    );
    Ok(receipt)
}

pub(super) async fn run(input: &str, repo: &str, revision: &str) -> Result<()> {
    let pair = Pair::new(input, repo, revision)?;
    pair.exchange(send, std::io::stdout(), POLL_INTERVAL).await
}

impl Pair {
    fn new(input: &str, repo: &str, revision: &str) -> Result<Self> {
        let root = desk_origin(input)?;
        let (owner, name) = repo.split_once('/').context("expected --repo owner/name")?;
        ensure!(
            (1..=39).contains(&owner.len())
                && !owner.starts_with('-')
                && !owner.ends_with('-')
                && owner
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
                && (1..=100).contains(&name.len())
                && !matches!(name, "." | "..")
                && name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)),
            "expected --repo owner/name"
        );
        ensure!(
            lower_hex(revision, 40),
            "expected 40 lowercase hex digits for --revision"
        );
        Self::build(root, "cli", json!({"repo":repo, "revision":revision}))
    }

    fn build(root: Url, api: &'static str, pin: Value) -> Result<Self> {
        let client = Client::builder()
            .https_only(root.scheme() == "https")
            .resolve("localhost", ([127, 0, 0, 1], 8791).into())
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .timeout(Duration::from_secs(85));
        let client = if api == "registry" {
            client.retry(reqwest::retry::never())
        } else {
            client
        };
        let client = client
            .build()
            .map_err(|_| anyhow!("could not initialize pairing client"))?;
        Ok(Self {
            client,
            root,
            pin,
            api,
        })
    }

    fn post(&self, action: &str, body: &Value) -> RequestBuilder {
        let mut url = self.root.clone();
        url.set_path(&format!("/api/{}/{action}", self.api));
        self.client
            .post(url)
            .header(reqwest::header::CACHE_CONTROL, "no-store")
            .json(body)
    }

    async fn approve<F>(
        &self,
        mut request: impl FnMut(RequestBuilder) -> F,
        mut output: impl Write,
        interval: Duration,
    ) -> Result<Value>
    where
        F: Future<Output = Result<(StatusCode, Value)>>,
    {
        let (status, start) = request(self.post("start", &self.pin)).await?;
        ensure!(status == StatusCode::OK, "pairing start failed ({status})");
        let device = start["deviceCode"]
            .as_str()
            .filter(|s| !s.is_empty())
            .context("missing device code")?;
        let code = start["userCode"].as_str().context("missing user code")?;
        ensure!(
            (1..=32).contains(&code.len())
                && code != device
                && code.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'),
            "invalid user code"
        );
        let instruction = if self.api == "registry" {
            // Only local, validated intent fields. Never print a server-supplied
            // URL, receipt, device secret or grant during review.
            writeln!(output, "Review the local request: {}", self.pin)?;
            "compare the project, action and pins before approval"
        } else {
            "choose a project"
        };
        writeln!(
            output,
            "Open {} to sign in, enter code {code}, and {instruction}.",
            self.root
        )?;
        output.flush()?;

        let poll = json!({"deviceCode":device});
        let grant = tokio::time::timeout(POLL_LIMIT, async {
            loop {
                tokio::time::sleep(interval).await;
                ensure!(!crate::dev::cancellation_requested(), "pairing cancelled");
                let (status, body) = request(self.post("poll", &poll)).await?;
                match status {
                    StatusCode::ACCEPTED => continue,
                    StatusCode::OK => break Ok(body),
                    _ => anyhow::bail!("pairing approval failed ({status})"),
                }
            }
        })
        .await
        .context("pairing timed out")??;

        Ok(grant)
    }

    async fn exchange<F>(
        &self,
        mut request: impl FnMut(RequestBuilder) -> F,
        mut output: impl Write,
        interval: Duration,
    ) -> Result<()>
    where
        F: Future<Output = Result<(StatusCode, Value)>>,
    {
        let grant = self.approve(&mut request, &mut output, interval).await?;
        let token = token(&grant)?;
        // Keep every fallible grant/receipt check inside this block so even a failed
        // import gets one cleanup attempt. Never replace its error with a revoke error.
        let imported: Result<()> = async {
            ensure!(!crate::dev::cancellation_requested(), "pairing cancelled");
            ensure!(
                ["tenant", "orgId", "projectId"]
                    .iter()
                    .all(|&k| grant[k].as_str().is_some_and(|s| !s.trim().is_empty())),
                "invalid pairing scope"
            );
            check_expiry(&grant)?;
            let (status, receipt) =
                request(self.post("import", &self.pin).bearer_auth(token)).await?;
            ensure!(status == StatusCode::OK, "cloud import failed ({status})");
            ensure!(
                receipt["repo"] == self.pin["repo"]
                    && receipt["revision"] == self.pin["revision"]
                    && receipt["tree"].as_str().is_some_and(|s| lower_hex(s, 40)),
                "invalid cloud import receipt"
            );
            Ok(())
        }
        .await;
        let revoked = request(self.post("revoke", &json!({})).bearer_auth(token)).await;
        if !matches!(revoked, Ok((StatusCode::NO_CONTENT, _))) {
            writeln!(
                output,
                "Warning: could not confirm pairing token revocation."
            )?;
        }
        imported?;
        writeln!(output, "Pinned revision imported.")?;
        Ok(())
    }
}

// Transport and decoder errors may contain remote input. Return only local diagnostics.
async fn send(request: RequestBuilder) -> Result<(StatusCode, Value)> {
    send_bounded(request, MAX_RESPONSE).await
}

async fn send_bounded(request: RequestBuilder, limit: usize) -> Result<(StatusCode, Value)> {
    let mut response = request
        .send()
        .await
        .map_err(|_| anyhow!("pairing request failed"))?;
    let status = response.status();
    if status != StatusCode::OK {
        return Ok((status, Value::Null));
    }
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| anyhow!("pairing response failed"))?
    {
        ensure!(
            chunk.len() <= limit.saturating_sub(body.len()),
            "pairing response too large"
        );
        body.extend_from_slice(&chunk);
    }
    let value = serde_json::from_slice(&body).map_err(|_| anyhow!("invalid pairing response"))?;
    Ok((status, value))
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;
    use reqwest::header::AUTHORIZATION;

    const ROOT: &str = "https://cloud.example";
    const REPO: &str = "owner/name";
    const SHA: &str = "abcdef0123456789abcdef0123456789abcdef01";

    #[test]
    fn explicit_pair_only_accepts_an_https_origin_and_a_pin() {
        let cli = crate::Cli::try_parse_from([
            "loop",
            "cloud",
            "pair",
            "--origin",
            ROOT,
            "--repo",
            REPO,
            "--revision",
            SHA,
        ])
        .unwrap();
        assert!(matches!(
            cli.command,
            crate::Command::Cloud {
                command: crate::cloud::CloudCommand::Pair { .. }
            }
        ));
        for origin in [
            "http://127.0.0.1:80",
            "https://user:secret@example.org",
            "https://cloud.example/../",
            "https://cloud.example?secret",
            "https://cloud.example#fragment",
        ] {
            assert!(Pair::new(origin, REPO, SHA).is_err());
        }
        for repo in ["owner", "owner/..", "owner/name/extra", "owner/na me"] {
            assert!(Pair::new(ROOT, repo, SHA).is_err());
        }
        for revision in ["main", &SHA[..39], &SHA.to_uppercase()] {
            assert!(Pair::new(ROOT, REPO, revision).is_err());
        }
    }

    async fn simulate(replies: Vec<(u16, Value)>) -> (Vec<String>, Result<()>, String) {
        let pair = Pair::new(ROOT, REPO, SHA).unwrap();
        let mut actions = Vec::new();
        let mut replies = replies.into_iter();
        let mut output = Vec::new();
        let result = pair
            .exchange(
                |builder| {
                    let req = builder.build().unwrap();
                    assert_eq!(req.method(), reqwest::Method::POST);
                    let action = req
                        .url()
                        .as_str()
                        .strip_prefix("https://cloud.example/api/cli/")
                        .unwrap();
                    actions.push(action.to_owned());
                    let auth =
                        matches!(action, "import" | "revoke").then_some("Bearer token-secret");
                    assert_eq!(
                        req.headers()
                            .get(AUTHORIZATION)
                            .map(|h| h.to_str().unwrap()),
                        auth
                    );
                    let payload: Value =
                        serde_json::from_slice(req.body().unwrap().as_bytes().unwrap()).unwrap();
                    assert_eq!(
                        payload,
                        match action {
                            "start" | "import" => json!({"repo":REPO,"revision":SHA}),
                            "poll" => json!({"deviceCode":"device-secret"}),
                            "revoke" => json!({}),
                            _ => panic!("unexpected route"),
                        }
                    );
                    let (status, body) = replies.next().unwrap();
                    std::future::ready(Ok((StatusCode::from_u16(status).unwrap(), body)))
                },
                &mut output,
                Duration::ZERO,
            )
            .await;
        assert!(replies.next().is_none());
        let output = String::from_utf8(output).unwrap();
        for secret in [
            "device-secret",
            "token-secret",
            "untrusted.example",
            "remote-error",
            "private-project",
        ] {
            assert!(!output.contains(secret));
            assert!(!format!("{result:?}").contains(secret));
        }
        (actions, result, output)
    }

    fn start() -> (u16, Value) {
        (
            200,
            json!({"deviceCode":"device-secret", "userCode":"ABCD-1234", "url":"https://untrusted.example"}),
        )
    }
    fn approved() -> (u16, Value) {
        (
            200,
            json!({"token":"token-secret", "tenant":"tenant", "orgId":"org", "projectId":"private-project", "expiresAt":4102444800000_u64}),
        )
    }

    #[tokio::test]
    async fn polls_then_imports_once_and_revokes_even_on_failure() {
        for (receipt, success) in [
            ((200, json!({"repo":REPO,"revision":SHA,"tree":SHA})), true),
            (
                (200, json!({"repo":"other/name","revision":SHA,"tree":SHA})),
                false,
            ),
            (
                (200, json!({"repo":REPO,"revision":SHA,"tree":"short"})),
                false,
            ),
            ((302, json!({"error":"remote-error"})), false),
        ] {
            let (actions, result, output) = simulate(vec![
                start(),
                (202, Value::Null),
                approved(),
                receipt,
                (204, Value::Null),
            ])
            .await;
            assert_eq!(actions, ["start", "poll", "poll", "import", "revoke"]);
            assert_eq!(result.is_ok(), success);
            assert!(output.contains("https://cloud.example/"));
            assert!(output.contains("ABCD-1234"));
        }
    }

    #[tokio::test]
    async fn invalid_code_never_prints_and_expired_grant_only_revokes() {
        let mut unsafe_start = start();
        unsafe_start.1["userCode"] = json!("ABCD\nremote-error");
        let (_, result, output) = simulate(vec![unsafe_start]).await;
        assert!(result.is_err() && output.is_empty());
        let mut expired = approved();
        expired.1["expiresAt"] = json!(1);
        let (actions, result, _) =
            simulate(vec![start(), expired, (500, json!("remote-error"))]).await;
        assert_eq!(actions, ["start", "poll", "revoke"]);
        assert!(result.unwrap_err().to_string().contains("expired"));
    }
}
