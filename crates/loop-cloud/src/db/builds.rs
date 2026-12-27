//! Local, request-driven artifact verification. Only the same authorized
//! submission can resume work. Opening a database never acts as a worker.
use super::{MetadataDb, PublishInput, make_id, random_hex, row_to_build_job, sql_error};
use crate::blob::{BlobStore, sha256_hex};
use crate::executor::validate_wasm_artifact;
use crate::types::{AuthPrincipal, BuildJobRecord, CloudError, ProjectRecord};
use rusqlite::{Connection, TransactionBehavior::Immediate, params};

// A blocking filesystem operation can outlive this window. It must then lose
// the publication race, even when nobody else has attempted recovery yet.
const LEASE_MS: i64 = 30_000;

#[cfg(test)]
mod tests;
type Result<T> = std::result::Result<T, CloudError>;

pub(crate) struct Submission<'a> {
    pub principal: &'a AuthPrincipal,
    pub project: &'a ProjectRecord,
    pub key: &'a str,
    pub source: &'a str,
    pub world: &'a str,
    pub capabilities: &'a [String],
    pub fuel: u64,
    pub memory: u64,
    pub bytes: Option<&'a [u8]>,
}

// Neither the public job id nor a visible generation is a worker credential.
// Keep the attempt private and borrow the exact payload whose hash we pinned.
pub(crate) struct Lease<'a> {
    input: &'a Submission<'a>,
    bytes: &'a [u8],
    id: String,
    generation: i64,
    attempt: String,
}

fn check_grant(conn: &Connection, principal: &AuthPrincipal) -> Result<()> {
    let active: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM api_tokens WHERE org_id=?1 AND id=?2 AND revoked=0)",
            params![principal.org_id, principal.token_id],
            |r| r.get(0),
        )
        .map_err(sql_error)?;
    if !active {
        return Err(CloudError::Forbidden("build grant revoked".into()));
    }
    Ok(())
}

impl MetadataDb {
    pub(crate) fn submit<'a>(
        &self,
        input: &'a Submission<'a>,
    ) -> Result<(BuildJobRecord, bool, Option<Lease<'a>>)> {
        let actor = input.principal;
        if actor.org_id != input.project.org_id
            || !actor.has_scope("build")
            || (input.bytes.is_some() && !actor.has_scope("write"))
        {
            return Err(CloudError::Forbidden(
                "build requires tenant build scope and publication requires write".into(),
            ));
        }
        if input.key.trim().is_empty()
            || input.key.len() > 256
            || input.source.trim().is_empty()
            || input.source.len() > 256
        {
            return Err(CloudError::BadRequest(
                "key and source must be 1..256 bytes".into(),
            ));
        }
        if let Some(bytes) = input.bytes {
            validate_wasm_artifact(bytes)?;
        }
        let identity = serde_json::to_vec(&(
            "artifact-v1",
            &actor.org_id,
            &input.project.id,
            &input.project.visibility,
            input.source,
            input.world,
            input.capabilities,
            input.fuel,
            input.memory,
            input.bytes.map(sha256_hex),
        ))
        .map_err(|e| CloudError::Internal(e.to_string()))?;
        let hash = sha256_hex(&identity);
        let mut conn = self.sqlite()?;
        let tx = conn
            .transaction_with_behavior(Immediate)
            .map_err(sql_error)?;
        check_grant(&tx, actor)?;
        let insert = "INSERT INTO build_jobs(id,org_id,project_id,idempotency_key,source_name,wit_world,
             status,lease_generation,fuel_limit,memory_limit_bytes,created_at,updated_at,request_hash)
             VALUES (?1,?2,?3,?4,?5,?6,'queued',0,?7,?8,unixepoch(),unixepoch(),?9)
             ON CONFLICT(org_id,idempotency_key) DO NOTHING";
        let created = tx
            .execute(
                insert,
                params![
                    make_id("bld", input.key),
                    actor.org_id,
                    input.project.id,
                    input.key,
                    input.source,
                    input.world,
                    input.fuel,
                    input.memory,
                    hash,
                ],
            )
            .map_err(sql_error)?
            == 1;
        let attempt = random_hex::<16>()?;
        let claim = "UPDATE build_jobs SET status='running', lease_generation=lease_generation+1,
             attempt=?4, expires_ms=CAST(unixepoch('subsec')*1000 AS INTEGER)+?5, updated_at=unixepoch()
             WHERE org_id=?1 AND idempotency_key=?2 AND request_hash=?3 AND
             (status='queued' OR (status='running' AND expires_ms<=unixepoch('subsec')*1000))";
        let claimed = input.bytes.is_some()
            && tx
                .execute(
                    claim,
                    params![actor.org_id, input.key, hash, attempt, LEASE_MS],
                )
                .map_err(sql_error)?
                == 1;
        let read = "SELECT id,org_id,project_id,idempotency_key,source_name,wit_world,status,lease_generation,
             artifact_digest,fuel_limit,memory_limit_bytes,logs,created_at,updated_at,request_hash
             FROM build_jobs WHERE org_id=?1 AND idempotency_key=?2";
        let (job, stored): (_, Option<String>) = tx
            .query_row(read, params![actor.org_id, input.key], |row| {
                Ok((row_to_build_job(row)?, row.get(14)?))
            })
            .map_err(sql_error)?;
        if stored.as_ref() != Some(&hash) {
            return Err(CloudError::Conflict(
                "key reserved by different or legacy request".into(),
            ));
        }
        tx.commit().map_err(sql_error)?;
        let lease = input.bytes.filter(|_| claimed).map(|bytes| Lease {
            input,
            bytes,
            id: job.id.clone(),
            generation: job.lease_generation,
            attempt,
        });
        Ok((job, created, lease))
    }
}

impl Lease<'_> {
    fn renew(&self, db: &MetadataDb) -> Result<()> {
        let mut conn = db.sqlite()?;
        let tx = conn
            .transaction_with_behavior(Immediate)
            .map_err(sql_error)?;
        check_grant(&tx, self.input.principal)?;
        let renew = "UPDATE build_jobs SET expires_ms=CAST(unixepoch('subsec')*1000 AS INTEGER)+?4,
             updated_at=unixepoch() WHERE id=?1 AND lease_generation=?2 AND attempt=?3
             AND status='running' AND expires_ms>unixepoch('subsec')*1000";
        let changed = tx
            .execute(
                renew,
                params![self.id, self.generation, self.attempt, LEASE_MS],
            )
            .map_err(sql_error)?;
        if changed != 1 {
            return Err(lost());
        }
        tx.commit().map_err(sql_error)
    }

    pub(crate) fn run(self, db: &MetadataDb, blobs: &dyn BlobStore) -> Result<BuildJobRecord> {
        let digest = blobs.put(self.bytes)?;
        self.renew(db)?;
        if digest != sha256_hex(self.bytes) || blobs.get(&digest)? != self.bytes {
            return Err(CloudError::Integrity("staged artifact mismatch".into()));
        }
        self.finish(db, &digest)
    }

    fn finish(&self, db: &MetadataDb, digest: &str) -> Result<BuildJobRecord> {
        let mut conn = db.sqlite()?;
        let tx = conn
            .transaction_with_behavior(Immediate)
            .map_err(sql_error)?;
        let input = self.input;
        check_grant(&tx, input.principal)?;
        let (release, _) = MetadataDb::publish_in(
            &tx,
            &PublishInput {
                org_id: &input.principal.org_id,
                project_id: &input.project.id,
                digest,
                name: input.source,
                version: "0.1.0-build",
                wit_world: input.world,
                wit_source: "",
                requested_capabilities: input.capabilities,
                visibility: &input.project.visibility,
                size_bytes: self.bytes.len() as u64,
                forked_from_digest: None,
                forked_from_release_id: None,
                provenance: &serde_json::json!({"build_job_id":self.id,"lease_generation":self.generation}),
            },
            Some(&input.principal.token_id),
        )?;
        // Last write is the fence: a late worker rolls back BOTH the release
        // and its truth event. No externally visible effect precedes commit.
        let finish = "UPDATE build_jobs SET status='succeeded',artifact_digest=?4,attempt=NULL,expires_ms=NULL,
             logs=?5,updated_at=unixepoch() WHERE id=?1 AND lease_generation=?2 AND attempt=?3
             AND status='running' AND expires_ms>unixepoch('subsec')*1000";
        let log = format!(
            "[build] verified sha256:{digest} release {}",
            release.release_id
        );
        let changed = tx
            .execute(
                finish,
                params![self.id, self.generation, self.attempt, digest, log],
            )
            .map_err(sql_error)?;
        if changed != 1 {
            return Err(lost());
        }
        tx.commit().map_err(sql_error)?;
        drop(conn);
        db.get_build_job(&input.principal.org_id, &self.id)
    }
}

fn lost() -> CloudError {
    CloudError::Conflict("build lease lost or job finalized".into())
}
