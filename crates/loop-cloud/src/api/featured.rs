//! A local operator's allow-list, not a new visibility level. An entry names
//! exactly one already-public release. A token never widens these reads.
use super::CloudState;
use crate::blob::sha256_hex;
use crate::types::CloudError;
use axum::{
    Extension, Json, Router,
    extract::{Path, State},
    http::HeaderValue,
    response::Response,
    routing::get,
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::HashSet, io::Read, path::PathBuf, sync::Arc};
use tower_http::cors::CorsLayer;

const MAX_FILE: u64 = 2 * 1024 * 1024;
type Result<T> = std::result::Result<T, CloudError>;
#[derive(Clone)]
struct Selection(PathBuf);
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Menu {
    schema: u32,
    entries: Vec<Choice>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Choice {
    release_id: String,
    digest: String,
    source_sha256: String,
    source: String,
    target: String,
    license: String,
    revision: String,
}

fn missing() -> CloudError {
    CloudError::NotFound("no matching featured release".into())
}
fn unavailable() -> CloudError {
    CloudError::Internal("featured catalog unavailable".into())
}
fn hex(s: &str, n: usize) -> bool {
    s.len() == n
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn label(s: &str) -> bool {
    !s.is_empty() && s.len() <= 128 && s.bytes().all(|b| b.is_ascii_graphic())
}

impl Selection {
    // Read a single bounded, operator-controlled file per request. Replacing it
    // with an empty catalog immediately withdraws the selection. No stale copy.
    async fn read(&self) -> Result<Vec<Choice>> {
        let file = self.0.clone();
        tokio::task::spawn_blocking(move || {
            let handle = std::fs::File::open(file).map_err(|_| unavailable())?;
            if !handle
                .metadata()
                .is_ok_and(|m| m.is_file() && m.len() <= MAX_FILE)
            {
                return Err(unavailable());
            }
            let mut bytes = Vec::new();
            handle
                .take(MAX_FILE + 1)
                .read_to_end(&mut bytes)
                .map_err(|_| unavailable())?;
            parse(&bytes)
        })
        .await
        .map_err(|_| unavailable())?
    }
}
fn parse(bytes: &[u8]) -> Result<Vec<Choice>> {
    if bytes.len() as u64 > MAX_FILE {
        return Err(unavailable());
    }
    let menu: Menu = serde_json::from_slice(bytes).map_err(|_| unavailable())?;
    let mut seen = HashSet::new();
    if menu.schema != 1
        || menu.entries.len() > 16
        || menu
            .entries
            .iter()
            .any(|c| !hex(&c.release_id, 32) || !seen.insert(&c.release_id))
    {
        return Err(unavailable());
    }
    Ok(menu.entries)
}

/// Reviewed release metadata without the menu's source text.
#[derive(Debug, Serialize, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct RegistryPin {
    pub release_id: String,
    pub digest: String,
    pub source_sha256: String,
    pub target: String,
    pub revision: String,
    pub license: String,
}

/// Validate a featured menu and return its pins sorted by release ID.
/// Unlike runtime withdrawal, an empty menu is an error, as is any invalid entry.
/// This checks source hashes locally, not release visibility or stored artifacts.
pub fn registry_pins(bytes: &[u8]) -> Result<Vec<RegistryPin>> {
    let choices = parse(bytes)?;
    if choices.is_empty() {
        return Err(unavailable());
    }
    let mut pins = Vec::with_capacity(choices.len());
    for choice in choices {
        choice.validate()?;
        pins.push(RegistryPin {
            release_id: choice.release_id,
            digest: choice.digest,
            source_sha256: choice.source_sha256,
            target: choice.target,
            revision: choice.revision,
            license: choice.license,
        });
    }
    pins.sort_unstable_by(|a, b| a.release_id.cmp(&b.release_id));
    Ok(pins)
}

impl Choice {
    fn validate(&self) -> Result<()> {
        if !hex(&self.digest, 64)
            || !hex(&self.revision, 40)
            || !label(&self.target)
            || !label(&self.license)
            || self.source.is_empty()
            || self.source.len() > 65536
            || self.source.contains('\0')
            || sha256_hex(self.source.as_bytes()) != self.source_sha256
        {
            return Err(missing());
        }
        Ok(())
    }

    fn entry(&self, host: &CloudState) -> Result<Value> {
        self.validate()?;
        let release = host
            .db
            .get_release_authorized(None, &self.digest, Some(&self.release_id))
            .map_err(|e| match e {
                CloudError::Forbidden(_) | CloudError::NotFound(_) => missing(),
                _ => unavailable(),
            })?;
        let proof = &release.provenance;
        if release.visibility != "public"
            || release.release_id != self.release_id
            || release.digest != self.digest
            || release.size_bytes > 192 * 1024
            || [
                &release.org_slug,
                &release.project_slug,
                &release.name,
                &release.version,
                &release.wit_world,
            ]
            .iter()
            .any(|s| !label(s))
            || proof["source_sha256"] != self.source_sha256
            || proof["target"] != self.target
            || proof["license"] != self.license
            || proof["revision"] != self.revision
        {
            return Err(missing());
        }
        Ok(
            json!({"release_id":self.release_id,"digest":self.digest,"source_sha256":self.source_sha256,
            "org_slug":release.org_slug,"project_slug":release.project_slug,"name":release.name,"version":release.version,
            "wit_world":release.wit_world,"target":self.target,"license":self.license,"revision":self.revision}),
        )
    }
}
async fn list(
    State(host): State<Arc<CloudState>>,
    Extension(menu): Extension<Selection>,
) -> Result<Json<Value>> {
    let mut entries = Vec::new();
    for choice in menu.read().await? {
        match choice.entry(&host) {
            Ok(row) => entries.push(row),
            Err(CloudError::NotFound(_)) => continue,
            Err(error) => return Err(error),
        }
    }
    Ok(Json(json!({"schema":1,"entries":entries})))
}
async fn get_one(
    State(host): State<Arc<CloudState>>,
    Extension(menu): Extension<Selection>,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    let choice = menu
        .read()
        .await?
        .into_iter()
        .find(|c| c.release_id == id)
        .ok_or_else(missing)?;
    let entry = choice.entry(&host)?;
    let bytes = host.blobs.get(&choice.digest).map_err(|_| unavailable())?;
    if bytes.len() > 192 * 1024 || sha256_hex(&bytes) != choice.digest {
        return Err(unavailable());
    }
    // The underlying registry also stores core modules. The curated clients
    // agree on a Component envelope, not full validation or execution.
    if !bytes.starts_with(b"\0asm\x0d\0\x01\0") {
        return Err(missing());
    }
    // Recheck authorization and operator withdrawal after the object read.
    let current = menu
        .read()
        .await?
        .into_iter()
        .find(|c| c.release_id == id)
        .ok_or_else(missing)?;
    if current.entry(&host)? != entry {
        return Err(missing());
    }
    Ok(Json(
        json!({"schema":1,"entry":entry,"source":choice.source,"wasm_base64":STANDARD.encode(bytes)}),
    ))
}

pub(crate) fn routes(file: PathBuf) -> Result<Router<Arc<CloudState>>> {
    // Only the existing, explicitly loopback-guarded rehearsal opts into wildcard CORS.
    Ok(read_routes(file)?.layer(CorsLayer::permissive()))
}

pub(crate) fn read_routes(file: PathBuf) -> Result<Router<Arc<CloudState>>> {
    if !file.is_absolute() || !file.is_file() {
        return Err(CloudError::BadRequest(
            "expected absolute featured catalog file".into(),
        ));
    }
    Ok(Router::new()
        .route("/api/v1/featured", get(list))
        .route("/api/v1/featured/{id}", get(get_one))
        .layer(Extension(Selection(file)))
        .layer(axum::middleware::map_response(
            |mut response: Response| async move {
                response
                    .headers_mut()
                    .insert("cache-control", HeaderValue::from_static("no-store"));
                response
            },
        )))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn choice(id: &str) -> Value {
        json!({"release_id":id.repeat(32),"digest":"a".repeat(64),"source":"text","source_sha256":sha256_hex(b"text"),
            "target":"component","license":"MIT","revision":"c".repeat(40)})
    }

    fn menu(entries: Vec<Value>) -> Vec<u8> {
        serde_json::to_vec(&json!({"schema":1,"entries":entries})).unwrap()
    }

    #[test]
    fn pins_sort_and_preserve_only_reviewed_metadata() {
        let mut first = choice("0");
        let mut last = choice("f");
        last["license"] = json!("Apache-2.0");
        let pins: Vec<crate::RegistryPin> =
            crate::registry_pins(&menu(vec![last.clone(), first.clone()])).unwrap();
        first.as_object_mut().unwrap().remove("source");
        last.as_object_mut().unwrap().remove("source");
        let expected = json!([first, last]);
        assert_eq!(serde_json::to_value(&pins).unwrap(), expected);
        assert_eq!(
            serde_json::from_value::<Vec<RegistryPin>>(expected).unwrap(),
            pins
        );
    }

    #[test]
    fn pins_require_a_nonempty_fully_valid_menu() {
        assert!(registry_pins(&menu(vec![])).is_err());
        assert!(registry_pins(&menu(vec![choice("0"), choice("0")])).is_err());
        for field in ["source", "digest", "target", "revision", "license"] {
            let mut invalid = choice("1");
            invalid[field] = json!("not valid");
            assert!(registry_pins(&menu(vec![choice("0"), invalid])).is_err());
        }
    }

    #[test]
    fn bounded_unambiguous_operator_selection() {
        let item = choice("0");
        assert!(parse(&menu(vec![item.clone()])).is_ok());
        assert!(parse(&menu(vec![item.clone(), item])).is_err());
        assert!(parse(&menu(vec![])).unwrap().is_empty());
        assert!(parse(br#"{"schema":2,"entries":[]}"#).is_err());
        assert!(parse(&vec![b' '; MAX_FILE as usize + 1]).is_err());
    }
}
