//! Restore an operator-approved snapshot into a fresh namespace. A checksum is
//! integrity evidence, not a grant to replace a destination organization.
use super::{
    MetadataDb, PublishInput, insert_release, insert_token_hash, random_hex, sql_error,
    validate_slug,
};
use crate::blob::{BlobStore, sha256_hex};
use crate::executor::{validate_wasm_artifact, validate_wit_world};
use crate::types::{CloudError, CloudExportBundle};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use rusqlite::params;
use std::collections::{HashMap, HashSet};

fn invalid() -> CloudError {
    CloudError::Integrity("inconsistent registry snapshot".into())
}

fn conflict(error: rusqlite::Error) -> CloudError {
    if error.sqlite_error_code() == Some(rusqlite::ErrorCode::ConstraintViolation) {
        CloudError::Conflict(
            "restore requires an unused organization, project and release namespace".into(),
        )
    } else {
        sql_error(error)
    }
}

fn validate(bundle: &CloudExportBundle) -> Result<HashMap<&str, Vec<u8>>, CloudError> {
    let org = &bundle.org;
    validate_slug(&org.slug)?;
    if org.id.is_empty() || bundle.schema_version != 1 {
        return Err(invalid());
    }
    let mut projects = HashMap::new();
    for p in &bundle.projects {
        validate_slug(&p.slug)?;
        if p.id.is_empty()
            || p.org_id != org.id
            || p.org_slug != org.slug
            || !matches!(p.visibility.as_str(), "private" | "public")
            || projects.insert(&p.id, p).is_some()
        {
            return Err(invalid());
        }
    }
    let mut blobs = HashMap::new();
    for blob in &bundle.blobs {
        let raw = BASE64
            .decode(blob.bytes_base64.trim())
            .map_err(|_| invalid())?;
        validate_wasm_artifact(&raw)?;
        if sha256_hex(&raw) != blob.digest || blobs.insert(blob.digest.as_str(), raw).is_some() {
            return Err(invalid());
        }
    }
    let mut referenced = HashSet::new();
    let mut releases = HashMap::new();
    for c in &bundle.components {
        let project = projects.get(&c.project_id).ok_or_else(invalid)?;
        if c.org_id != org.id
            || c.org_slug != org.slug
            || c.project_slug != project.slug
            || c.visibility != project.visibility
            || blobs.get(c.digest.as_str()).ok_or_else(invalid)?.len() as u64 != c.size_bytes
        {
            return Err(invalid());
        }
        if !c.release_id.is_empty()
            && (c.release_id.len() != 32
                || !c.release_id.bytes().all(|b| b.is_ascii_hexdigit())
                || releases.insert(c.release_id.as_str(), c).is_some())
        {
            return Err(invalid());
        }
        validate_wit_world(&c.wit_world)?;
        referenced.insert(&c.digest);
    }
    if referenced.len() != blobs.len() {
        return Err(invalid());
    }
    let mut seq = 0;
    let mut recorded = HashMap::new();
    let mut withdrawn = HashMap::new();
    let mut legacy = HashMap::new();
    for event in &bundle.truth_events {
        let payload = &event.payload;
        let digest = payload["digest"].as_str().ok_or_else(invalid)?;
        let expected = sha256_hex(
            format!("{}:{}:{}:{}", org.id, digest, event.created_at, payload).as_bytes(),
        );
        let kind = if payload["forked_from_digest"].is_string() {
            "component.forked"
        } else {
            "component.published"
        };
        if event.seq <= seq
            || event.seq == i64::MAX
            || event.org_id != org.id
            || event.event_hash != expected
        {
            return Err(invalid());
        }
        seq = event.seq;
        if event.kind == "component.withdrawn" {
            let id = payload["release_id"].as_str().ok_or_else(invalid)?;
            let token = payload["publisher_token_id"].as_str().ok_or_else(invalid)?;
            let release = releases.get(id).ok_or_else(invalid)?;
            if withdrawn.insert(id, seq).is_some()
                || token.is_empty()
                || release.visibility != "private"
                || super::withdrawal(release, token, event.created_at).0 != *payload
            {
                return Err(invalid());
            }
            continue;
        }
        if event.kind != kind
            || payload["forked_from_release_id"]
                .as_str()
                .is_some_and(|id| withdrawn.contains_key(id))
        {
            return Err(invalid());
        }
        if !payload["forked_from_digest"].is_null() {
            let parent = payload["forked_from_digest"].as_str().ok_or_else(invalid)?;
            crate::blob::validate_digest(parent).map_err(|_| invalid())?;
        }
        if !payload["forked_from_release_id"].is_null()
            && (!payload["forked_from_release_id"].is_string()
                || payload.get("release_id").is_none())
        {
            return Err(invalid());
        }
        // Older snapshots lack both fields. Never treat a partial receipt as legacy.
        if payload.get("metadata_sha256").is_some() || payload.get("publisher_token_id").is_some() {
            let id = payload["release_id"].as_str().ok_or_else(invalid)?;
            let c = releases.get(id).copied().ok_or_else(invalid)?;
            let publisher = payload["publisher_token_id"].as_str();
            if PublishInput::from(c)
                .event(id, event.created_at, publisher)
                .1
                != *payload
            {
                return Err(invalid());
            }
        }
        // Legacy events predate release IDs and can describe superseded records.
        if let Some(id) = payload.get("release_id") {
            let c = releases
                .get(id.as_str().ok_or_else(invalid)?)
                .ok_or_else(invalid)?;
            if recorded.insert(c.release_id.as_str(), seq).is_some()
                || c.forked_from_digest.is_some() != c.forked_from_release_id.is_some()
                || c.digest != digest
                || c.created_at != event.created_at
                || payload["project_id"] != c.project_id
                || payload["name"] != c.name
                || payload["version"] != c.version
                || payload["wit_world"] != c.wit_world
                || payload["forked_from_release_id"].as_str() != c.forked_from_release_id.as_deref()
                || payload["forked_from_digest"].as_str() != c.forked_from_digest.as_deref()
            {
                return Err(invalid());
            }
        } else {
            legacy.insert(
                (
                    digest,
                    payload["name"].as_str(),
                    payload["version"].as_str(),
                    payload["wit_world"].as_str(),
                    payload["forked_from_digest"].as_str(),
                    event.created_at,
                ),
                seq,
            );
        }
    }
    for c in &bundle.components {
        if !recorded.contains_key(c.release_id.as_str()) {
            if c.forked_from_release_id.is_some() {
                return Err(invalid());
            }
            let seq = legacy
                .remove(&(
                    c.digest.as_str(),
                    Some(c.name.as_str()),
                    Some(c.version.as_str()),
                    Some(c.wit_world.as_str()),
                    c.forked_from_digest.as_deref(),
                    c.created_at,
                ))
                .ok_or_else(invalid)?;
            if !c.release_id.is_empty() {
                recorded.insert(&c.release_id, seq);
            }
        }
    }
    // Legacy events acquire their release IDs only during the matching pass above.
    if withdrawn
        .iter()
        .any(|(id, seq)| recorded.get(id).is_none_or(|created| created >= seq))
    {
        return Err(invalid());
    }
    // A public source from another organization need not be exported. A local
    // parent must match and precede its child; strict event order rules out cycles.
    for c in &bundle.components {
        if let Some(parent_id) = &c.forked_from_release_id {
            if parent_id.len() != 32 || !parent_id.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(invalid());
            }
            let digest = c.forked_from_digest.as_deref().ok_or_else(invalid)?;
            crate::blob::validate_digest(digest).map_err(|_| invalid())?;
            if let Some(parent) = releases.get(parent_id.as_str())
                && (parent.digest != digest
                    || (parent.visibility == "private" && c.visibility == "public")
                    || recorded[parent_id.as_str()] >= recorded[c.release_id.as_str()])
            {
                return Err(invalid());
            }
        }
    }
    Ok(blobs)
}

impl MetadataDb {
    pub(crate) fn restore(
        &self,
        bundle: &CloudExportBundle,
        store: &dyn BlobStore,
        admin_hash: Option<&str>,
    ) -> Result<(), CloudError> {
        let blobs = validate(bundle)?;
        if let super::Backend::Managed(pg) = &self.backend {
            // No transaction spans network object transfers. Upload only validated,
            // content-addressed bytes; a conflict can leave unreferenced objects.
            let started = std::time::Instant::now();
            if blobs.len() > 64 {
                return Err(CloudError::BadRequest(
                    "portable import exceeds 64 objects".into(),
                ));
            }
            for (digest, bytes) in blobs {
                if started.elapsed().as_secs() >= 30 {
                    return Err(CloudError::Internal(
                        "portable import deadline exceeded".into(),
                    ));
                }
                if store.put(&bytes)? != digest {
                    return Err(invalid());
                }
            }
            return pg.restore(bundle, admin_hash);
        }
        let mut conn = self.sqlite()?;
        let tx = conn.transaction().map_err(sql_error)?;
        let org = &bundle.org;
        tx.execute(
            "INSERT INTO orgs (id,slug,display_name,created_at) VALUES (?1,?2,?3,?4)",
            params![org.id, org.slug, org.display_name, org.created_at],
        )
        .map_err(conflict)?;
        for p in &bundle.projects {
            tx.execute("INSERT INTO projects (id,org_id,slug,visibility,description,created_at) VALUES (?1,?2,?3,?4,?5,?6)", params![p.id,org.id,p.slug,p.visibility,p.description,p.created_at]).map_err(conflict)?;
        }
        for c in &bundle.components {
            let id = if c.release_id.is_empty() {
                random_hex::<16>()?
            } else {
                c.release_id.clone()
            };
            insert_release(&tx, &PublishInput::from(c), &id, c.created_at)?;
        }
        // Sequence numbers order all tenants on this instance. Preserve original
        // positions if available, otherwise append in source order without rehashing.
        let head: i64 = tx
            .query_row("SELECT COALESCE(MAX(seq),0) FROM truth_events", [], |r| {
                r.get(0)
            })
            .map_err(sql_error)?;
        if bundle
            .truth_events
            .iter()
            .any(|e| e.kind == "component.withdrawn")
        {
            tx.pragma_update(None, "user_version", 4)
                .map_err(sql_error)?;
        }
        for e in &bundle.truth_events {
            let seq = (head == 0).then_some(e.seq);
            tx.execute("INSERT INTO truth_events (seq,org_id,kind,payload_json,event_hash,created_at) VALUES (?1,?2,?3,?4,?5,?6)", params![seq,org.id,e.kind,e.payload.to_string(),e.event_hash,e.created_at]).map_err(sql_error)?;
        }
        if let Some(hash) = admin_hash {
            insert_token_hash(&tx, &org.id, "restore-admin", &["admin".into()], hash)?;
        }
        // Namespace conflicts and invalid bundles fail before CAS writes. Failed
        // storage may leave unreferenced bytes, never partially visible releases.
        for (digest, bytes) in blobs {
            if store.put(&bytes)? != digest || store.get(digest)? != bytes {
                return Err(invalid());
            }
        }
        tx.commit().map_err(sql_error)
    }
}
