//! Bounded local compiler rehearsal. One exclusive registry session serializes
//! short transactions; no Wasmtime or object calls while holding it.
use super::{Pg, Result, random_hex, sha256_hex};
use crate::db::{Backend, MetadataDb};
use crate::types::{AuthPrincipal, CloudError};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio_postgres::Transaction;

mod attempts;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Submission {
    pub project: String,
    pub key: String,
    pub source: String,
    #[serde(default)]
    pub profile: Option<String>,
}

pub(crate) struct Ticket {
    pub worker: String,
    pub id: String,
    pub generation: i32,
    pub proof: String,
}

pub(crate) enum Step<'a> {
    Renew,
    Reserve(&'a str),
    Uploaded(&'a str),
    Check(&'a str),
    Commit(&'a str),
    Reject(&'a str),
    Fail(Value),
}

fn missing() -> CloudError {
    CloudError::NotFound("unknown compilation".into())
}
fn stale() -> CloudError {
    CloudError::Conflict("lease or phase changed".into())
}

/// The token must still be live at the permission check for this transaction,
/// not merely at HTTP admission. Read grants don't delegate build or cancel.
async fn authorize(tx: &Transaction<'_>, user: &AuthPrincipal, scope: &str) -> Result<()> {
    let ok = tx
        .query_opt(
            "SELECT id FROM api_tokens WHERE id=$1 AND org_id=$2 AND NOT revoked
        AND (scopes_json ? 'admin' OR scopes_json ? $3) FOR SHARE",
            &[&user.token_id, &user.org_id, &scope],
        )
        .await?;
    ok.map(|_| ())
        .ok_or_else(|| CloudError::Forbidden("missing compilation grant".into()))
}

async fn event(
    tx: &Transaction<'_>,
    job: &str,
    generation: i32,
    kind: &str,
    worker: Option<&str>,
) -> Result<()> {
    tx.execute(
        "INSERT INTO compile_events(job,seq,generation,kind,worker)
        SELECT $1,COALESCE(max(seq),0)+1,$2,$3,$4 FROM compile_events WHERE job=$1",
        &[&job, &generation, &kind, &worker],
    )
    .await?;
    Ok(())
}

async fn finish(tx: &Transaction<'_>, job: &str, status: &str, error: Option<Value>) -> Result<()> {
    let r = tx.query_opt(
        "UPDATE compile_jobs j SET status=$2,error=$3 WHERE id=$1
           AND status IN ('queued','running','uploaded')
           AND ($2 <> 'succeeded' OR (j.created_at + interval '10 minutes' > clock_timestamp()
             AND EXISTS(SELECT 1 FROM compile_attempts a WHERE a.job=j.id AND a.generation=j.generation
             AND a.ended IS NULL AND a.expires>clock_timestamp()))) RETURNING generation",
        &[&job,&status,&error],
    ).await?.ok_or_else(stale)?;
    let generation: i32 = r.try_get(0)?;
    let worker=tx.query_opt("UPDATE compile_attempts SET ended=clock_timestamp() WHERE job=$1 AND ended IS NULL RETURNING worker", &[&job]).await?;
    if tx.execute("UPDATE compile_budget SET units=$2,settled_at=clock_timestamp() WHERE job=$1 AND units IS NULL", &[&job,&i32::from(status=="succeeded")]).await? != 1 {return Err(stale());}
    event(
        tx,
        job,
        generation,
        status,
        worker.as_ref().map(|r| r.try_get(0)).transpose()?,
    )
    .await
}

// All timestamps come from PostgreSQL. Event history is intrinsically bounded:
// three attempts, one stale marker each, no per-poll or per-renewal rows.
const SNAPSHOT:&str="SELECT jsonb_strip_nulls(jsonb_build_object(
    'id',j.id,'project',p.slug,'source_sha256',j.source_sha256,'pins',j.pins,'status',j.status,
    'generation',j.generation,'created_ms',floor(extract(epoch FROM j.created_at)*1000),
    'heartbeat_ms',floor(extract(epoch FROM a.heartbeat)*1000),
    'expires_ms',CASE WHEN a.ended IS NULL THEN floor(extract(epoch FROM a.expires)*1000) END,
    'digest',CASE WHEN j.status='succeeded' THEN a.digest END,'error',j.error,
    'settled',CASE WHEN b.units IS NULL THEN 0 ELSE 1 END,'units',b.units,
    'sequence',(SELECT max(seq) FROM compile_events WHERE job=j.id), 'events','[]'::jsonb))
    FROM compile_jobs j JOIN projects p ON p.id=j.project_id AND p.org_id=j.org_id
    JOIN compile_budget b ON b.job=j.id LEFT JOIN compile_attempts a ON a.job=j.id AND a.generation=j.generation
    WHERE j.org_id=$1";

async fn snapshot(tx: &Transaction<'_>, org: &str, id: &str, after: i32) -> Result<Value> {
    let sql = format!("{SNAPSHOT} AND j.id=$2");
    let mut value: Value = tx
        .query_opt(&sql, &[&org, &id])
        .await?
        .ok_or_else(missing)?
        .try_get(0)?;
    if after < 0 || Some(i64::from(after)) > value["sequence"].as_i64() {
        return Err(CloudError::BadRequest("invalid event cursor".into()));
    }
    value["events"]=tx.query_one("SELECT coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('seq',seq,'generation',generation,
        'kind',kind,'worker',worker,'at_ms',floor(extract(epoch FROM at)*1000))) ORDER BY seq),'[]'::jsonb)
        FROM compile_events WHERE job=$1 AND seq>$2", &[&id,&after]).await?.try_get(0)?;
    Ok(value)
}

impl MetadataDb {
    fn compiler_db(&self) -> Result<&Pg> {
        match &self.backend {
            Backend::Managed(pg) => Ok(pg),
            _ => Err(CloudError::Forbidden(
                "compiler requires managed storage".into(),
            )),
        }
    }

    pub(crate) fn install_compiler(&self) -> Result<()> {
        self.compiler_db()?.run(async |db| {
            let tx = db.transaction().await?;
            tx.batch_execute(include_str!("../../../migrations/postgres/compiler_v1.sql"))
                .await?;
            tx.commit().await?;
            Ok(())
        })
    }

    pub(crate) fn submit_compile(
        &self,
        user: &AuthPrincipal,
        input: Submission,
        pins: &Value,
    ) -> Result<Value> {
        let Submission {
            project,
            key,
            source,
            ..
        } = input;
        if !(1..=65536).contains(&source.len())
            || source.contains('\0')
            || !(1..=80).contains(&key.len())
            || !key
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        {
            return Err(CloudError::BadRequest(
                "invalid source or request key".into(),
            ));
        }
        let digest = sha256_hex(source.as_bytes());
        let org = &user.org_id;
        self.compiler_db()?.run(async |db|{
            let tx=db.transaction().await?;
            authorize(&tx,user,"build").await?;
            attempts::expire(&tx).await?;
            let project:String=tx.query_opt("SELECT id FROM projects WHERE org_id=$1 AND slug=$2", &[org,&project]).await?.ok_or_else(missing)?.try_get(0)?;
            let id=if let Some(row)=tx.query_opt("SELECT id,project_id,source_sha256,pins FROM compile_jobs WHERE org_id=$1 AND request_key=$2", &[org,&key]).await? {
                if row.try_get::<_,String>(1)?!=project || row.try_get::<_,String>(2)?!=digest || row.try_get::<_,Value>(3)?!=*pins {
                    return Err(CloudError::Conflict("request key already bound".into()));
                }
                row.try_get::<_,String>(0)?
            }else{
                // Hard rehearsal bounds: at most four reserved or spent output
                // units per org, plus a finite retention cap even on cancellations.
                let available:bool=tx.query_one("SELECT count(*)<512 AND count(*) FILTER(WHERE j.org_id=$1)<64
                    AND count(*) FILTER(WHERE j.org_id=$1 AND b.units IS DISTINCT FROM 0)<4
                    FROM compile_jobs j JOIN compile_budget b ON b.job=j.id", &[org]).await?.try_get(0)?;
                if !available {return Err(CloudError::Conflict("compiler capacity exhausted".into()));}
                let id=random_hex::<16>()?;
                tx.execute("INSERT INTO compile_jobs(id,org_id,project_id,token_id,request_key,source,source_sha256,pins,status)
                    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'queued')", &[&id,org,&project,&user.token_id,&key,&source,&digest,pins]).await?;
                tx.execute("INSERT INTO compile_budget(job) VALUES($1)", &[&id]).await?;
                event(&tx,&id,0,"queued",None).await?;
                id
            };
            let result=snapshot(&tx,org,&id,0).await?;
            tx.commit().await?;
            Ok(result)
        })
    }

    pub(crate) fn list_compiles(&self, user: &AuthPrincipal, project: &str) -> Result<Vec<Value>> {
        self.compiler_db()?.run(async |db| {
            let tx = db.transaction().await?;
            authorize(&tx, user, "read").await?;
            attempts::expire(&tx).await?;
            let sql = format!("{SNAPSHOT} AND p.slug=$2 ORDER BY j.created_at DESC,j.id LIMIT 64");
            let rows = tx.query(&sql, &[&user.org_id, &project]).await?;
            tx.commit().await?;
            rows.iter().map(|r| Ok(r.try_get(0)?)).collect()
        })
    }

    pub(crate) fn read_compile(
        &self,
        user: &AuthPrincipal,
        id: &str,
        after: i32,
        cancel: bool,
    ) -> Result<Value> {
        self.compiler_db()?.run(async |db| {
            let tx = db.transaction().await?;
            authorize(&tx, user, if cancel { "build" } else { "read" }).await?;
            attempts::expire(&tx).await?;
            let mut result = snapshot(&tx, &user.org_id, id, after).await?;
            if cancel && result["status"] != "cancelled" {
                finish(&tx, id, "cancelled", None).await?;
                result = snapshot(&tx, &user.org_id, id, after).await?;
            }
            tx.commit().await?;
            Ok(result)
        })
    }

    pub(crate) fn compile_output(
        &self,
        user: &AuthPrincipal,
        id: &str,
    ) -> Result<(String, String)> {
        self.compiler_db()?.run(async |db|{
            let tx=db.transaction().await?;
            authorize(&tx,user,"read").await?;
            let row=tx.query_opt("SELECT a.slot,a.digest FROM compile_jobs j JOIN compile_attempts a
                ON a.job=j.id AND a.generation=j.generation WHERE j.id=$1 AND j.org_id=$2 AND j.status='succeeded'",
                &[&id,&user.org_id]).await?.ok_or_else(missing)?;
            tx.commit().await?;
            Ok((row.try_get(0)?,row.try_get(1)?))
        })
    }
}
