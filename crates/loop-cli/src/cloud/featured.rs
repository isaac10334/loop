//! Unauthenticated, explicitly addressed featured catalog reader.
//! All remote data is bounded and untrusted; no saved credentials or proxies are used.

use anyhow::{Context, Result, bail};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use serde::{Deserialize, Serialize};
use std::{io::Write, path::Path, time::Duration};

const MAX_BODY: usize = 768 * 1024;
const MAX_SOURCE: usize = 64 * 1024;
const MAX_WASM: usize = 192 * 1024;
const MAX_ENTRIES: usize = 16;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct Entry {
    release_id: String,
    digest: String,
    source_sha256: String,
    org_slug: String,
    project_slug: String,
    name: String,
    version: String,
    wit_world: String,
    target: String,
    license: String,
    revision: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct List {
    schema: u8,
    entries: Vec<Entry>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Detail {
    schema: u8,
    entry: Entry,
    source: String,
    wasm_base64: String,
}

pub(super) fn lower_hex(s: &str, n: usize) -> bool {
    s.len() == n
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn check_entry(entry: &Entry) -> Result<()> {
    if !lower_hex(&entry.release_id, 32)
        || !lower_hex(&entry.digest, 64)
        || !lower_hex(&entry.source_sha256, 64)
        || !lower_hex(&entry.revision, 40)
    {
        bail!("invalid featured entry identity");
    }
    Ok(())
}

pub(super) fn origin(input: &str) -> Result<reqwest::Url> {
    // Refuse URL parser normalization and anything other than an origin. This also
    // rejects userinfo (including empty userinfo), paths, queries and fragments.
    let url = reqwest::Url::parse(input).map_err(|_| anyhow::anyhow!("invalid origin"))?;
    let canonical = url.origin().ascii_serialization();
    let explicit_default = match url.scheme() {
        "https" => input == format!("{canonical}:443"),
        "http" => input == format!("{canonical}:80"),
        _ => false,
    };
    if (input != canonical && !explicit_default)
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        bail!("invalid origin");
    }
    match url.scheme() {
        "https" => {}
        "http"
            if url.host_str() == Some("127.0.0.1")
                && (url.port().is_some() || explicit_default) => {}
        _ => bail!("origin must use HTTPS or explicit loopback HTTP port"),
    }
    Ok(url)
}

fn append_bounded(body: &mut Vec<u8>, chunk: &[u8], limit: usize) -> Result<()> {
    if chunk.len() > limit.saturating_sub(body.len()) {
        bail!("featured response exceeds size limit");
    }
    body.extend_from_slice(chunk);
    Ok(())
}

async fn get(client: &reqwest::Client, url: reqwest::Url, limit: usize) -> Result<Vec<u8>> {
    let mut response = client
        .get(url)
        .header(reqwest::header::CACHE_CONTROL, "no-store")
        .send()
        .await
        .map_err(|_| anyhow::anyhow!("featured request failed"))?;
    if response.status() != reqwest::StatusCode::OK {
        bail!("featured request failed");
    }
    let no_store = response
        .headers()
        .get_all(reqwest::header::CACHE_CONTROL)
        .iter()
        .filter_map(|h| h.to_str().ok())
        .flat_map(|h| h.split(','))
        .any(|directive| directive.trim().eq_ignore_ascii_case("no-store"));
    if !no_store {
        bail!("featured response missing no-store");
    }
    if response.content_length().is_some_and(|n| n > limit as u64) {
        bail!("featured response exceeds size limit");
    }
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| anyhow::anyhow!("featured response failed"))?
    {
        append_bounded(&mut body, &chunk, limit)?;
    }
    Ok(body)
}

fn parse_list(bytes: &[u8]) -> Result<List> {
    if bytes.len() > MAX_BODY {
        bail!("featured response exceeds size limit");
    }
    let list: List =
        serde_json::from_slice(bytes).map_err(|_| anyhow::anyhow!("invalid featured list"))?;
    if list.schema != 1 || list.entries.len() > MAX_ENTRIES {
        bail!("invalid featured list");
    }
    for (index, entry) in list.entries.iter().enumerate() {
        check_entry(entry)?;
        if list.entries[..index]
            .iter()
            .any(|previous| previous.release_id == entry.release_id)
        {
            bail!("duplicate featured release");
        }
    }
    Ok(list)
}

fn verify_detail(bytes: &[u8], expected: &Entry) -> Result<(String, Vec<u8>)> {
    if bytes.len() > MAX_BODY {
        bail!("featured response exceeds size limit");
    }
    let detail: Detail =
        serde_json::from_slice(bytes).map_err(|_| anyhow::anyhow!("invalid featured detail"))?;
    if detail.schema != 1 || detail.entry != *expected {
        bail!("featured metadata mismatch");
    }
    if detail.source.len() > MAX_SOURCE {
        bail!("featured source exceeds size limit");
    }
    // Bound allocation before decoding as well as checking decoded bytes afterward.
    if detail.wasm_base64.len() > MAX_WASM.div_ceil(3) * 4 {
        bail!("featured component exceeds size limit");
    }
    let wasm = BASE64
        .decode(detail.wasm_base64.as_bytes())
        .map_err(|_| anyhow::anyhow!("invalid featured component encoding"))?;
    if wasm.len() > MAX_WASM {
        bail!("featured component exceeds size limit");
    }
    if !wasm.starts_with(b"\0asm\x0d\0\x01\0") {
        bail!("invalid component header");
    }
    if loop_cloud::blob::sha256_hex(detail.source.as_bytes()) != expected.source_sha256
        || loop_cloud::blob::sha256_hex(&wasm) != expected.digest
    {
        bail!("featured content digest mismatch");
    }
    Ok((detail.source, wasm))
}

// JSON syntax is safe for controls; additionally escape every non-ASCII codepoint
// so terminal direction controls and other formatting characters cannot be emitted.
fn terminal_json<T: Serialize>(value: &T) -> Result<String> {
    let json =
        serde_json::to_string(value).map_err(|_| anyhow::anyhow!("could not encode output"))?;
    let mut out = String::new();
    for ch in json.chars() {
        if ch.is_ascii() && !ch.is_ascii_control() {
            out.push(ch);
        } else {
            for unit in ch.encode_utf16(&mut [0; 2]).iter() {
                use std::fmt::Write as _;
                write!(&mut out, "\\u{unit:04x}")
                    .map_err(|_| anyhow::anyhow!("could not encode output"))?;
            }
        }
    }
    Ok(out)
}

fn write_new(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|_| anyhow::anyhow!("could not create output file"))?;
    file.write_all(bytes)
        .map_err(|_| anyhow::anyhow!("could not write output file"))?;
    Ok(())
}

fn save_verified(dir: &Path, entry: &Entry, source: &str, wasm: &[u8]) -> Result<()> {
    let receipt = serde_json::to_vec_pretty(&serde_json::json!({"schema": 1, "entry": entry}))
        .map_err(|_| anyhow::anyhow!("could not encode receipt"))?;
    std::fs::create_dir(dir)
        .map_err(|_| anyhow::anyhow!("output directory must be fresh and its parent must exist"))?;
    write_new(&dir.join("source.txt"), source.as_bytes())?;
    write_new(&dir.join("component.wasm"), wasm)?;
    write_new(&dir.join("receipt.json"), &receipt)?;
    Ok(())
}

fn client() -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|_| anyhow::anyhow!("could not create featured client"))
}

fn select_kit<'a>(
    entries: &'a [loop_cloud::kits::KitEntry],
    package: Option<&str>,
    manifest: Option<&str>,
) -> Result<&'a loop_cloud::kits::KitEntry> {
    let mut matches = entries.iter().filter(|entry| {
        package.is_none_or(|pin| pin == entry.package_sha256)
            && manifest.is_none_or(|pin| pin.eq_ignore_ascii_case(&entry.manifest_sha256))
    });
    let entry = matches.next().context("kit not selected")?;
    if matches.next().is_some() {
        bail!("ambiguous kit selection; also specify --package-sha256");
    }
    Ok(entry)
}

pub(super) async fn kits(
    url: &str,
    package: Option<&str>,
    manifest: Option<&str>,
    out: Option<&Path>,
) -> Result<()> {
    use loop_cloud::kits::{KitEntry, KitList, valid};
    let base = origin(url)?;
    if (package.is_some() || manifest.is_some()) != out.is_some() {
        bail!("download requires --out and a package or manifest digest");
    }
    if package.is_some_and(|d| !lower_hex(d, 64)) {
        bail!("expected a lowercase package digest");
    }
    if manifest.is_some_and(|d| d.len() != 64 || !d.bytes().all(|b| b.is_ascii_hexdigit())) {
        bail!("expected a 64-digit hexadecimal manifest digest");
    }
    let client = client()?;
    let list: KitList =
        serde_json::from_slice(&get(&client, base.join("/api/v1/featured-kits")?, MAX_BODY).await?)
            .map_err(|_| anyhow::anyhow!("invalid kit list"))?;
    if list.schema != 1 || !valid(&list.kits) {
        bail!("invalid kit list");
    }
    if let Some(out) = out {
        let entry = select_kit(&list.kits, package, manifest)?;
        let digest = &entry.package_sha256;
        let bytes = get(
            &client,
            base.join(&format!("/api/v1/featured-kits/{digest}"))?,
            entry.size_bytes,
        )
        .await?;
        if KitEntry::inspect(&bytes)? != *entry {
            bail!("kit digest or metadata drift");
        }
        write_new(out, &bytes)?;
        println!("{}", terminal_json(entry)?);
    } else {
        println!("{}", terminal_json(&list)?);
    }
    Ok(())
}

pub(super) async fn run(url: &str, release_id: Option<&str>, out: Option<&Path>) -> Result<()> {
    let base = origin(url)?;
    if release_id.is_some() != out.is_some() {
        bail!("release ID and output directory must be supplied together");
    }
    if release_id.is_some_and(|id| !lower_hex(id, 32)) {
        bail!("invalid release ID");
    }
    let client = client()?;
    let list_url = base
        .join("/api/v1/featured")
        .map_err(|_| anyhow::anyhow!("invalid origin"))?;
    let list = parse_list(&get(&client, list_url, MAX_BODY).await?)?;
    let (id, dir) = match (release_id, out) {
        (None, None) => {
            println!("{}", terminal_json(&list)?);
            return Ok(());
        }
        (Some(id), Some(dir)) => (id, dir),
        _ => bail!("release ID and output directory must be supplied together"),
    };
    let entry = list
        .entries
        .iter()
        .find(|entry| entry.release_id == id)
        .ok_or_else(|| anyhow::anyhow!("release not in featured list"))?;
    let detail_url = base
        .join(&format!("/api/v1/featured/{id}"))
        .map_err(|_| anyhow::anyhow!("invalid featured URL"))?;
    let (source, wasm) = verify_detail(&get(&client, detail_url, MAX_BODY).await?, entry)?;
    save_verified(dir, entry, &source, &wasm)?;
    println!(
        "{}",
        terminal_json(&serde_json::json!({"schema": 1, "entry": entry}))?
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(source: &str, wasm: &[u8]) -> Entry {
        Entry {
            release_id: "a".repeat(32),
            digest: loop_cloud::blob::sha256_hex(wasm),
            source_sha256: loop_cloud::blob::sha256_hex(source.as_bytes()),
            org_slug: "org".into(),
            project_slug: "project".into(),
            name: "name".into(),
            version: "1".into(),
            wit_world: "world".into(),
            target: "target".into(),
            license: "MIT".into(),
            revision: "b".repeat(40),
        }
    }
    fn detail(entry: &Entry, source: &str, wasm: &[u8]) -> Vec<u8> {
        serde_json::to_vec(&serde_json::json!({"schema":1,"entry":entry,"source":source,"wasm_base64":BASE64.encode(wasm)})).unwrap()
    }
    const WASM: &[u8] = b"\0asm\x0d\0\x01\0";

    #[test]
    fn kit_selection_requires_one_match_for_all_supplied_pins() {
        use loop_cloud::kits::KitEntry;
        let first = KitEntry {
            package_sha256: "a".repeat(64),
            manifest_sha256: "b".repeat(64),
            size_bytes: 1,
            name: "test".into(),
            version: "1".into(),
            target: "portable".into(),
            contract: "sample".into(),
        };
        let mut second = first.clone();
        second.package_sha256 = "c".repeat(64);
        let entries = [first, second];
        let manifest = "B".repeat(64);
        let package = entries[1].package_sha256.as_str();
        assert_eq!(
            select_kit(&entries[..1], None, Some(&manifest)).unwrap(),
            &entries[0]
        );
        assert!(select_kit(&entries, None, Some(&manifest)).is_err());
        assert_eq!(
            select_kit(&entries, Some(package), None).unwrap(),
            &entries[1]
        );
        assert_eq!(
            select_kit(&entries, Some(package), Some(&manifest)).unwrap(),
            &entries[1]
        );
        assert!(select_kit(&entries, Some(package), Some(&"d".repeat(64))).is_err());
    }

    #[test]
    fn origin_policy() {
        for input in [
            "https://example.com",
            "https://example.com:8443",
            "https://example.com:443",
            "http://127.0.0.1:8787",
            "http://127.0.0.1:80",
        ] {
            assert!(origin(input).is_ok(), "{input}");
        }
        for input in [
            "http://localhost:8787",
            "http://127.1:8787",
            "http://127.0.0.1",
            "https://user@example.com",
            "https://@example.com",
            "https://example.com/",
            "https://example.com/path",
            "https://example.com?q=x",
            "https://example.com#x",
            "https://example.com\\evil",
            "file:///tmp/a",
            "https://EXAMPLE.com",
        ] {
            assert!(origin(input).is_err(), "{input}");
        }
    }
    #[test]
    fn exact_metadata_and_content() {
        let entry = fixture("source", WASM);
        assert!(verify_detail(&detail(&entry, "source", WASM), &entry).is_ok());
        let mut altered = entry.clone();
        altered.name = "other".into();
        assert!(verify_detail(&detail(&altered, "source", WASM), &entry).is_err());
        for field in [
            "release_id",
            "digest",
            "source_sha256",
            "org_slug",
            "project_slug",
            "name",
            "version",
            "wit_world",
            "target",
            "license",
            "revision",
        ] {
            let mut value: serde_json::Value =
                serde_json::from_slice(&detail(&entry, "source", WASM)).unwrap();
            value["entry"][field] = serde_json::json!("changed");
            assert!(
                verify_detail(&serde_json::to_vec(&value).unwrap(), &entry).is_err(),
                "{field}"
            );
        }
        assert!(verify_detail(&detail(&entry, "swapped", WASM), &entry).is_err());
        assert!(verify_detail(&detail(&entry, "source", b"\0asm\x0d\0\x01\0bad"), &entry).is_err());
        let core = b"\0asm\x01\0\0\0";
        assert!(
            verify_detail(
                &detail(&fixture("source", core), "source", core),
                &fixture("source", core)
            )
            .is_err()
        );
    }
    #[test]
    fn size_boundaries_and_chunk_accounting() {
        let mut body = vec![0; MAX_BODY - 1];
        assert!(append_bounded(&mut body, &[1], MAX_BODY).is_ok());
        assert!(append_bounded(&mut body, &[1], MAX_BODY).is_err());
        let source = "s".repeat(MAX_SOURCE);
        let mut wasm = WASM.to_vec();
        wasm.resize(MAX_WASM, 0);
        let entry = fixture(&source, &wasm);
        assert!(verify_detail(&detail(&entry, &source, &wasm), &entry).is_ok());
        let over = "s".repeat(MAX_SOURCE + 1);
        assert!(
            verify_detail(
                &detail(&fixture(&over, WASM), &over, WASM),
                &fixture(&over, WASM)
            )
            .is_err()
        );
        wasm.push(0);
        let entry = fixture("s", &wasm);
        assert!(verify_detail(&detail(&entry, "s", &wasm), &entry).is_err());
        assert!(parse_list(&vec![b' '; MAX_BODY + 1]).is_err());
    }
    #[test]
    fn output_is_fresh_and_never_clobbers() {
        let parent = tempfile::tempdir().unwrap();
        let dir = parent.path().join("output");
        let entry = fixture("source", WASM);
        save_verified(&dir, &entry, "source", WASM).unwrap();
        assert_eq!(std::fs::read(dir.join("source.txt")).unwrap(), b"source");
        assert_eq!(std::fs::read(dir.join("component.wasm")).unwrap(), WASM);
        let receipt: serde_json::Value =
            serde_json::from_slice(&std::fs::read(dir.join("receipt.json")).unwrap()).unwrap();
        assert_eq!(receipt["entry"]["release_id"], entry.release_id);
        assert!(save_verified(&dir, &entry, "changed", WASM).is_err());
        assert!(write_new(&dir.join("source.txt"), b"changed").is_err());
        assert_eq!(std::fs::read(dir.join("source.txt")).unwrap(), b"source");
    }

    #[test]
    fn list_limits_identity_and_terminal_escaping() {
        let entry = fixture("s", WASM);
        let list = List {
            schema: 1,
            entries: vec![entry.clone()],
        };
        assert!(parse_list(&serde_json::to_vec(&list).unwrap()).is_ok());
        let list = List {
            schema: 1,
            entries: vec![entry.clone(); 17],
        };
        assert!(parse_list(&serde_json::to_vec(&list).unwrap()).is_err());
        let list = List {
            schema: 1,
            entries: vec![entry.clone(), entry],
        };
        assert!(parse_list(&serde_json::to_vec(&list).unwrap()).is_err());
        let rendered = terminal_json(&"\u{1b}[2J\u{202e}🚀").unwrap();
        assert!(
            rendered.is_ascii() && !rendered.contains('\u{1b}') && rendered.contains("\\u202e")
        );
        assert_eq!(
            serde_json::from_str::<String>(&rendered).unwrap(),
            "\u{1b}[2J\u{202e}🚀"
        );
    }
}
