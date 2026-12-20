//! Lease proofs are scoped to one worker and attempt. A late holder may record
//! one rejection but cannot reserve another object, renew, or settle an outcome.
use super::*;

pub(super) async fn expire(tx: &Transaction<'_>) -> Result<()> {
    let rows=tx.query("SELECT j.id,j.generation,a.worker,
        (t.revoked OR NOT (t.scopes_json ? 'admin' OR t.scopes_json ? 'build')) AS revoked,
        j.created_at + interval '10 minutes' <= clock_timestamp() AS aged
        FROM compile_jobs j JOIN api_tokens t ON t.id=j.token_id AND t.org_id=j.org_id
        LEFT JOIN compile_attempts a ON a.job=j.id AND a.ended IS NULL
        WHERE j.status IN ('queued','running','uploaded') AND
        (t.revoked OR NOT (t.scopes_json ? 'admin' OR t.scopes_json ? 'build')
        OR j.created_at + interval '10 minutes' <= clock_timestamp() OR a.expires<=clock_timestamp())", &[]).await?;
    for r in rows {
        let job: &str = r.try_get(0)?;
        let generation: i32 = r.try_get(1)?;
        if r.try_get::<_, bool>(3)? {
            finish(tx, job, "cancelled", Some(json!({"code":"revoked"}))).await?;
        } else if r.try_get::<_, bool>(4)? || generation >= 3 {
            finish(tx, job, "failed", Some(json!({"code":"expired"}))).await?;
        } else {
            tx.execute("UPDATE compile_attempts SET ended=clock_timestamp() WHERE job=$1 AND ended IS NULL", &[&job]).await?;
            tx.execute(
                "UPDATE compile_jobs SET status='queued' WHERE id=$1",
                &[&job],
            )
            .await?;
            event(tx, job, generation, "expired", r.try_get(2)?).await?;
        }
    }
    Ok(())
}

impl MetadataDb {
    pub(crate) fn claim_compile(&self, worker: &str, pins: &Value) -> Result<Option<Value>> {
        self.compiler_db()?.run(async |db|{
            let tx=db.transaction().await?;
            expire(&tx).await?;
            // Prefer a tenant with fewer active slots, then least recently served.
            // Only dispatch jobs matching the operator's exact tool profile.
            let row=tx.query_opt("SELECT j.id,j.generation,j.source,j.source_sha256
                FROM compile_jobs j WHERE j.status='queued' AND j.pins=$1
                AND NOT EXISTS (SELECT 1 FROM compile_attempts WHERE worker=$2 AND ended IS NULL)
                ORDER BY (SELECT count(*) FROM compile_jobs q WHERE q.org_id=j.org_id AND q.status IN ('running','uploaded')),
                (SELECT max(a.started) FROM compile_jobs q JOIN compile_attempts a ON a.job=q.id WHERE q.org_id=j.org_id) NULLS FIRST,
                j.created_at,j.id LIMIT 1 FOR UPDATE", &[pins,&worker]).await?;
            let Some(row)=row else {tx.commit().await?;return Ok(None);};
            let id:&str=row.try_get(0)?;
            let generation=row.try_get::<_,i32>(1)?+1;
            let source:&str=row.try_get(2)?;
            let digest:&str=row.try_get(3)?;
            if sha256_hex(source.as_bytes())!=digest {
                finish(&tx,id,"failed",Some(json!({"code":"source-corrupt"}))).await?;
                tx.commit().await?;
                return Ok(None);
            }
            let proof=random_hex::<32>()?;
            let hash=sha256_hex(proof.as_bytes());
            let slot=random_hex::<32>()?;
            tx.execute("UPDATE compile_jobs SET generation=$2,status='running' WHERE id=$1", &[&id,&generation]).await?;
            tx.execute("INSERT INTO compile_attempts(job,generation,worker,proof_hash,slot) VALUES ($1,$2,$3,$4,$5)", &[&id,&generation,&worker,&hash,&slot]).await?;
            event(&tx,id,generation,"claimed",Some(worker)).await?;
            tx.commit().await?;
            Ok(Some(json!({"id":id,"generation":generation,"source":source,"source_sha256":digest,"proof":proof,"renew_ms":2000,"pins":pins})))
        })
    }

    pub(crate) fn advance_compile(
        &self,
        ticket: &Ticket,
        profile: &Value,
        step: Step<'_>,
    ) -> Result<String> {
        let Ticket {
            id,
            generation,
            worker,
            proof,
        } = ticket;
        let hash = sha256_hex(proof.as_bytes());
        self.compiler_db()?.run(async |db|{
            let tx=db.transaction().await?;
            let row=tx.query_opt("SELECT a.slot,a.digest,j.status,
                (j.generation=a.generation AND a.ended IS NULL AND a.expires>clock_timestamp()
                 AND j.created_at + interval '10 minutes' > clock_timestamp()
                 AND NOT t.revoked AND (t.scopes_json ? 'admin' OR t.scopes_json ? 'build')) AS live,
                j.pins, j.source_sha256
                FROM compile_attempts a JOIN compile_jobs j ON j.id=a.job
                JOIN api_tokens t ON t.id=j.token_id AND t.org_id=j.org_id
                WHERE a.job=$1 AND a.generation=$2 AND a.worker=$3 AND a.proof_hash=$4 FOR UPDATE",
                &[id,generation,worker,&hash]).await?.ok_or_else(stale)?;
            let slot:String=row.try_get(0)?;
            let pin:Option<&str>=row.try_get(1)?;
            let status:&str=row.try_get(2)?;
            // A process restart can change worker roles and trusted pins while
            // an otherwise valid, already-uploaded lease is still live.
            if !row.try_get::<_,bool>(3)? || &row.try_get::<_,Value>(4)? != profile {
                if tx.execute("UPDATE compile_attempts SET stale_seen=true WHERE job=$1 AND generation=$2 AND NOT stale_seen", &[id,generation]).await?==1 {
                    event(&tx,id,*generation,"stale-rejected",Some(worker)).await?;
                }
                tx.commit().await?;
                return Err(stale());
            }
            match step {
                Step::Renew=>{
                    let count=tx.execute("UPDATE compile_attempts SET heartbeat=clock_timestamp(),
                        expires=least(started+interval '45 seconds',clock_timestamp()+interval '9 seconds')
                        WHERE job=$1 AND generation=$2 AND expires>clock_timestamp()", &[id,generation]).await?;
                    if count!=1 {return Err(stale());}
                }
                Step::Reserve(digest) if status=="running" && pin.is_none()=>{
                    let profile:Value=row.try_get(4)?;
                    if profile["profile"]=="layout-v1" {
                        let source:&str=row.try_get(5)?;
                        if !profile["recipes"].as_array().is_some_and(|rows|rows.iter().any(|p|p["sourceSha256"]==source && p["sha256"]==digest)) {
                            return Err(CloudError::Integrity("unreviewed layout output".into()));
                        }
                    }
                    // Reserve exactly one unguessable, never-reused object identity
                    // before PUT. Even a crash during upload leaves a GC record.
                    tx.execute("UPDATE compile_attempts SET digest=$3 WHERE job=$1 AND generation=$2", &[id,generation,&digest]).await?;
                }
                Step::Uploaded(digest) if status=="running" && pin==Some(digest)=>{
                    tx.execute("UPDATE compile_jobs SET status='uploaded' WHERE id=$1", &[id]).await?;
                    event(&tx,id,*generation,"uploaded",Some(worker)).await?;
                }
                Step::Check(digest) if status=="uploaded" && pin==Some(digest)=>{},
                Step::Commit(digest) if status=="uploaded" && pin==Some(digest)=>{
                    finish(&tx,id,"succeeded",None).await?;
                }
                Step::Reject(digest) if status=="uploaded" && pin==Some(digest)=>{
                    finish(&tx,id,"failed",Some(json!({"code":"invalid-component"}))).await?;
                }
                Step::Fail(error) if status=="running" && pin.is_none()=>{
                    finish(&tx,id,"failed",Some(error)).await?;
                }
                _=>return Err(stale()),
            }
            tx.commit().await?;
            Ok(slot)
        })
    }

    /// A retired slot can never become active again. Keep tombstones: a PUT
    /// interrupted after transmission may finish even after an initial sweep.
    pub(crate) fn retired_compiles(&self, after: &str) -> Result<Vec<(String, String)>> {
        self.compiler_db()?.run(async |db|{
            let tx=db.transaction().await?;
            expire(&tx).await?;
            let rows=tx.query("SELECT a.slot,a.digest FROM compile_attempts a JOIN compile_jobs j ON j.id=a.job
                WHERE a.ended IS NOT NULL AND a.digest IS NOT NULL AND a.slot>$1
                AND NOT (j.status='succeeded' AND a.generation=j.generation) ORDER BY a.slot LIMIT 8", &[&after]).await?;
            tx.commit().await?;
            rows.iter().map(|row| Ok((row.try_get(0)?,row.try_get(1)?))).collect()
        })
    }
}
