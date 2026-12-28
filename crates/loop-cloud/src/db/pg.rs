//! One database session owns the registry lease. A lost connection stays dead:
//! reconnecting would need a new advisory lock, migration check and CAS binding.
pub(crate) mod compiler;
use super::{PublishInput, make_id, now_secs, random_hex, sha256_hex};
use crate::{remote::RemoteIo, types::*};
use serde_json::{Value, json};
use std::{net::IpAddr, time::Duration};
use tokio::sync::Mutex;
use tokio_postgres::{
    Client, GenericClient, Row,
    config::{Host, SslMode},
};

type Result<T> = std::result::Result<T, CloudError>;
pub(super) struct Pg {
    io: RemoteIo,
    client: Mutex<Client>,
    disconnected: std::sync::Arc<tokio::sync::Notify>,
}

impl From<tokio_postgres::Error> for CloudError {
    fn from(error: tokio_postgres::Error) -> Self {
        if error.code() == Some(&tokio_postgres::error::SqlState::UNIQUE_VIOLATION) {
            Self::Conflict("registry record already exists".into())
        } else {
            // Database messages can contain connection strings or tenant data.
            Self::Internal("PostgreSQL operation failed".into())
        }
    }
}

// Resolve every registry column, including those not used by a public listing.
// Recheck after startup so a broken auth or event table takes the service out of rotation.
const CHECK_SCHEMA: &str = "
    SELECT id,slug,display_name,created_at FROM orgs LIMIT 0;
    SELECT id,org_id,slug,visibility,description,created_at FROM projects LIMIT 0;
    SELECT id,org_id,label,token_hash,scopes_json,revoked,created_at FROM api_tokens LIMIT 0;
    SELECT release_order,release_id,forked_from_release_id,digest,org_id,project_id,name,
           version,wit_world,wit_source,requested_capabilities_json,visibility,size_bytes,
           forked_from_digest,provenance_json,created_at FROM components LIMIT 0;
    SELECT seq,org_id,kind,payload_json,event_hash,created_at FROM truth_events LIMIT 0;
    SELECT org_id,actor,action,target,outcome,created_at FROM audit_events LIMIT 0;
    DO $$ BEGIN
        -- A column-name probe alone accepts incompatible auth types and tenant
        -- constraint drift. Check definitions, not just constraint names.
        IF pg_typeof((SELECT scopes_json FROM api_tokens LIMIT 0)) <> 'jsonb'::regtype
            OR pg_typeof((SELECT revoked FROM api_tokens LIMIT 0)) <> 'boolean'::regtype
            OR EXISTS (
                SELECT 1 FROM (VALUES
                    ('orgs'::regclass, 'UNIQUE (slug)'),
                    ('api_tokens'::regclass, 'UNIQUE (token_hash)'),
                    ('projects'::regclass, 'UNIQUE (org_id, slug)'),
                    ('components'::regclass, 'PRIMARY KEY (release_id)'),
                    ('components'::regclass, 'UNIQUE (release_order)'),
                    ('components'::regclass, 'FOREIGN KEY (org_id, project_id, visibility) REFERENCES projects(org_id, id, visibility)')
                ) AS required(rel, definition)
                WHERE NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = required.rel
                    AND c.convalidated AND pg_get_constraintdef(c.oid) = required.definition)
            ) THEN RAISE EXCEPTION 'incompatible registry schema';
        END IF;
    END $$;
";

impl Pg {
    pub(super) fn open(url: &str, namespace: &str, access: super::RegistryAccess) -> Result<Self> {
        let bad = || {
            CloudError::BadRequest(
                "use one PostgreSQL host, database and user; TLS is mandatory outside loopback"
                    .into(),
            )
        };
        let mut cfg = url.parse::<tokio_postgres::Config>().map_err(|_| bad())?;
        let [Host::Tcp(host)] = cfg.get_hosts() else {
            return Err(bad());
        };
        let local = host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback());
        if !url.starts_with("postgres://") && !url.starts_with("postgresql://")
            || cfg.get_dbname().is_none()
            || cfg.get_user().is_none()
            || !cfg.get_hostaddrs().is_empty()
            || cfg.get_options().is_some()
            || (!local && cfg.get_ssl_mode() == SslMode::Disable)
        {
            return Err(bad());
        }
        if !local {
            cfg.ssl_mode(SslMode::Require);
        }
        cfg.connect_timeout(Duration::from_secs(4));
        let roots = rustls::RootCertStore {
            roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
        };
        let tls = rustls::ClientConfig::builder()
            .with_root_certificates(roots)
            .with_no_client_auth();
        let io = RemoteIo::new()?;
        let disconnected = std::sync::Arc::new(tokio::sync::Notify::new());
        let signal = disconnected.clone();
        let client = io.wait(async {
            let (mut db, driver) = cfg
                .connect(tokio_postgres_rustls::MakeRustlsConnect::new(tls))
                .await?;
            tokio::spawn(async move {
                let _ = driver.await;
                signal.notify_one();
            });
            db.batch_execute(
                "SET search_path TO public; SET statement_timeout = '10s'; SET lock_timeout = '3s'",
            )
            .await?;
            if !db
                .query_one("SELECT pg_try_advisory_lock(1280266064, 1)", &[])
                .await?
                .try_get::<_, bool>(0)?
            {
                return Err(CloudError::Conflict(
                    "another registry owns this database; replicas disabled".into(),
                ));
            }
            // Readers keep the same exclusive lease, but must never initialize, migrate,
            // or require access to authentication data. Operators supply a SELECT-only role.
            let reader = access == super::RegistryAccess::ReadOnly;
            if reader {
                db.batch_execute("SET default_transaction_read_only = on")
                    .await?;
            }
            let tx = db.transaction().await?;
            if reader {
                let restricted = tx
                    .query_one(include_str!("pg/reader.sql"), &[])
                    .await?
                    .try_get::<_, bool>(0)?;
                if !restricted {
                    return Err(CloudError::BadRequest(
                        "expected a restricted PostgreSQL reader with active row security".into(),
                    ));
                }
            } else {
                tx.batch_execute(
                    "CREATE TABLE IF NOT EXISTS loop_registry_schema(singleton boolean PRIMARY
                    KEY CHECK(singleton), version integer NOT NULL, cas text NOT NULL)",
                )
                .await?;
            }
            match tx
                .query_opt(
                    "SELECT version, cas FROM loop_registry_schema WHERE singleton",
                    &[],
                )
                .await?
            {
                Some(row) => {
                    if !matches!(row.try_get::<_, i32>(0)?, 2 | 3)
                        || row.try_get::<_, String>(1)? != namespace
                    {
                        return Err(CloudError::Conflict(
                            "incompatible registry schema or S3 namespace".into(),
                        ));
                    }
                }
                None if reader => {
                    return Err(CloudError::Conflict("uninitialized registry".into()));
                }
                None => {
                    tx.batch_execute(include_str!("../../migrations/postgres/001_initial.up.sql"))
                        .await?;
                    // An unmarked database has no proof of which bucket owns its
                    // bytes. Do not guess based on a successful bucket listing.
                    let populated: bool = tx
                        .query_one(
                            "SELECT EXISTS(SELECT 1 FROM orgs) OR EXISTS(SELECT 1 FROM components)
                         OR EXISTS(SELECT 1 FROM truth_events) OR EXISTS(SELECT 1 FROM api_tokens)",
                            &[],
                        )
                        .await?
                        .try_get(0)?;
                    if populated {
                        return Err(CloudError::Conflict(
                            "populated unmarked registry; use verified import".into(),
                        ));
                    }
                    tx.batch_execute(include_str!("../../migrations/postgres/002_releases.sql"))
                        .await?;
                    tx.execute(
                        "INSERT INTO loop_registry_schema VALUES(true, 2, $1)",
                        &[&namespace],
                    )
                    .await?;
                }
            }
            if reader {
                tx.batch_execute(&format!("{RELEASES} ORDER BY c.release_order LIMIT 0"))
                    .await?;
            } else {
                tx.batch_execute(CHECK_SCHEMA).await?;
            }
            tx.commit().await?;
            Ok(db)
        })?;
        Ok(Self {
            io,
            client: Mutex::new(client),
            disconnected,
        })
    }

    pub(super) async fn wait_for_disconnect(&self) {
        self.disconnected.notified().await;
    }

    fn run<T>(&self, f: impl AsyncFnOnce(&mut Client) -> Result<T>) -> Result<T> {
        self.io
            .wait(async { f(&mut *self.client.lock().await).await })
    }

    pub(super) fn ready(&self) -> Result<()> {
        self.run(async |db| {
            db.batch_execute(CHECK_SCHEMA).await?;
            Ok(())
        })
    }

    pub(super) fn create_org(
        &self,
        slug: &str,
        display_name: &str,
    ) -> Result<(OrgRecord, String, String)> {
        let org = OrgRecord {
            id: make_id("org", slug),
            slug: slug.into(),
            display_name: display_name.into(),
            created_at: now_secs(),
        };
        self.run(async move |db| {
            let tx = db.transaction().await?;
            insert_org(&tx, &org).await?;
            let (id, raw) = token(&tx, &org.id, "bootstrap-admin", &["admin".into()]).await?;
            insert_project(
                &tx,
                &make_id("prj", slug),
                &org.id,
                "default",
                "private",
                "Default project",
                org.created_at,
            )
            .await?;
            tx.commit().await?;
            Ok((org, id, raw))
        })
    }

    pub(super) fn authenticate(&self, hash: &str) -> Result<AuthPrincipal> {
        self.run(async |db| {
            let r = db
                .query_opt(
                    "SELECT t.id, t.org_id, o.slug, t.scopes_json FROM api_tokens t JOIN orgs o
                ON o.id=t.org_id WHERE t.token_hash=$1 AND NOT t.revoked",
                    &[&hash],
                )
                .await?
                .ok_or_else(|| CloudError::Unauthorized("invalid API token".into()))?;
            Ok(AuthPrincipal {
                token_id: r.try_get(0)?,
                org_id: r.try_get(1)?,
                org_slug: r.try_get(2)?,
                scopes: decode(r.try_get(3)?)?,
            })
        })
    }

    pub(super) fn issue(
        &self,
        org: &str,
        label: &str,
        scopes: &[String],
    ) -> Result<(String, String)> {
        self.run(async |db| token(db, org, label, scopes).await)
    }

    pub(super) fn revoke(&self, org: &str, id: &str) -> Result<bool> {
        self.run(async |db| {
            Ok(db
                .execute(
                    "UPDATE api_tokens SET revoked=true WHERE id=$1 AND org_id=$2",
                    &[&id, &org],
                )
                .await?
                > 0)
        })
    }

    pub(super) fn org(&self, id: &str) -> Result<OrgRecord> {
        self.run(async |db| org(db, id).await)
    }

    pub(super) fn projects(&self, id: &str) -> Result<Vec<ProjectRecord>> {
        self.run(async |db| {
            let sql = format!("{PROJECTS} LIMIT 1001");
            let rows = db.query_raw(&sql, [Some(id), None]).await?;
            bounded_rows(rows, |r| project_record(r, id), "project list too large").await
        })
    }

    pub(super) fn create_project(
        &self,
        id: &str,
        slug: &str,
        visibility: &str,
        description: &str,
    ) -> Result<ProjectRecord> {
        self.run(async |db| {
            insert_project(
                db,
                &make_id("prj", slug),
                id,
                slug,
                visibility,
                description,
                now_secs(),
            )
            .await?;
            project(db, id, slug).await
        })
    }

    pub(super) fn project(&self, id: &str, slug: &str) -> Result<ProjectRecord> {
        self.run(async |db| project(db, id, slug).await)
    }

    pub(super) fn publish(
        &self,
        input: &PublishInput<'_>,
        publisher: Option<&str>,
        create_only: bool,
    ) -> Result<(ComponentRecord, i64)> {
        self.run(async |db| {
            // The session lease serializes writers. Recheck after the CAS upload.
            let tx = db.transaction().await?;
            if create_only && tx.query_opt(
                "SELECT 1 FROM components WHERE project_id=$1 AND name=$2 AND version=$3 LIMIT 1",
                &[&input.project_id, &input.name, &input.version],
            ).await?.is_some() {
                return Err(CloudError::Conflict("release version already exists".into()));
            }
            if let (Some(digest), Some(parent)) =
                (input.forked_from_digest, input.forked_from_release_id)
            {
                visible(&tx, Some(input.org_id), digest, Some(parent)).await?;
            }
            if let Some(token) = publisher
                && tx
                    .query_opt(
                        "SELECT 1 FROM api_tokens WHERE id=$1 AND org_id=$2 AND NOT revoked",
                        &[&token, &input.org_id],
                    )
                    .await?
                    .is_none()
            {
                return Err(CloudError::Forbidden("publisher revoked".into()));
            }
            let now = now_secs();
            let id = random_hex::<16>()?;
            insert_release(&tx, input, &id, now).await?;
            let (kind, payload, hash) = input.event(&id, now, publisher);
            let seq = tx
                .query_one(
                    "INSERT INTO truth_events(org_id, kind, payload_json, event_hash, created_at)
                VALUES($1, $2, $3, $4, $5) RETURNING seq",
                    &[&input.org_id, &kind, &payload, &hash, &now],
                )
                .await?
                .try_get(0)?;
            let rec = visible(&tx, Some(input.org_id), input.digest, Some(&id)).await?;
            tx.commit().await?;
            Ok((rec, seq))
        })
    }

    pub(super) fn withdraw(&self, release: &ComponentRecord, actor: &str) -> Result<i64> {
        self.run(async |db| {
            let tx = db.transaction().await?;
            visible(&tx, Some(&release.org_id), &release.digest, Some(&release.release_id)).await?;
            let now = now_secs();
            let (payload, hash) = super::withdrawal(release, actor, now);
            // Older writers must refuse this store rather than resurrect a withdrawn release.
            tx.execute("UPDATE loop_registry_schema SET version=3 WHERE singleton AND version=2", &[]).await?;
            let seq = tx.query_opt("INSERT INTO truth_events(org_id, kind, payload_json, event_hash, created_at)
                SELECT org_id, 'component.withdrawn', $1, $2, $3 FROM api_tokens WHERE org_id=$4 AND id=$5 AND NOT revoked RETURNING seq",
                &[&payload,&hash,&now,&release.org_id,&actor]).await?.ok_or_else(|| CloudError::Forbidden("publisher revoked".into()))?.try_get(0)?;
            tx.commit().await?;
            Ok(seq)
        })
    }

    pub(super) fn get(
        &self,
        caller: Option<&str>,
        digest: &str,
        id: Option<&str>,
        parent: bool,
    ) -> Result<ComponentRecord> {
        self.run(async |db| {
            let rec = visible(db, caller, digest, id).await?;
            if parent
                && id.is_none()
                && db
                    .query_opt(
                        &format!(
                            "SELECT 1 FROM components c WHERE digest=$1 AND (org_id=$2 OR
                visibility='public') AND release_id<>$3 AND {ACTIVE} LIMIT 1"
                        ),
                        &[&digest, &caller, &rec.release_id],
                    )
                    .await?
                    .is_some()
            {
                return Err(CloudError::Conflict(
                    "multiple visible releases; pin the source release_id".into(),
                ));
            }
            Ok(rec)
        })
    }

    pub(super) fn list(
        &self,
        caller: Option<&str>,
        q: Option<&str>,
        org: Option<&str>,
        project: Option<&str>,
    ) -> Result<Vec<ComponentRecord>> {
        self.run(async |db| {
            let filter = active_filter(caller);
            let query = format!(
                "{RELEASES}
                WHERE (c.org_id=$1 OR c.visibility='public') AND {filter}
                  AND ($2::text IS NULL OR o.slug=$2) AND ($3::text IS NULL OR p.slug=$3)
                  AND ($4::text IS NULL OR strpos(lower(c.name),lower($4))>0
                       OR strpos(lower(c.wit_world),lower($4))>0 OR strpos(c.digest,lower($4))>0)
                ORDER BY c.created_at DESC,c.release_order DESC LIMIT 1001"
            );
            let args = [caller, org, project, q];
            let rows = db.query_raw(&query, args.iter()).await?;
            bounded_rows(
                rows,
                release,
                "catalog too large; narrow the search by org, project or name",
            )
            .await
        })
    }

    pub(super) fn snapshot(&self, id: &str) -> Result<CloudExportBundle> {
        self.run(async |db| {
            let tx = db.build_transaction()
                .read_only(true)
                .isolation_level(tokio_postgres::IsolationLevel::RepeatableRead)
                .start().await?;
            // Preflight within the same read snapshot, before allocating records
            // or fetching any objects. Never return a silently truncated backup.
            let bounded: bool = tx.query_one(
                "SELECT (SELECT count(DISTINCT digest) FROM components WHERE org_id=$1) <= 64
                    AND (SELECT coalesce(sum(size),0) FROM
                        (SELECT max(size_bytes) AS size FROM components WHERE org_id=$1 GROUP BY digest) AS sizes) <= 1572864
                    AND (SELECT coalesce(sum(octet_length(to_jsonb(metadata)::text)),0) FROM (
                        SELECT to_jsonb(c) FROM components c WHERE org_id=$1
                        UNION ALL SELECT to_jsonb(e) FROM truth_events e WHERE org_id=$1
                        UNION ALL SELECT to_jsonb(p) FROM projects p WHERE org_id=$1
                        UNION ALL SELECT to_jsonb(o) FROM orgs o WHERE id=$1
                    ) AS metadata) <= 2097152", &[&id]
            ).await?.try_get(0)?;
            if !bounded {
                return Err(CloudError::BadRequest("portable export too large; back up both stores".into()));
            }
            let query = format!("{RELEASES} WHERE c.org_id=$1 ORDER BY c.release_order");
            let components = tx.query(&query, &[&id]).await?.iter().map(release).collect::<Result<_>>()?;
            let truth_events = tx.query(
                "SELECT seq, kind, payload_json, event_hash, created_at FROM truth_events
                 WHERE org_id=$1 ORDER BY seq", &[&id]
            ).await?.iter().map(|r| Ok(TruthEventRecord {
                seq: r.try_get(0)?, org_id: id.into(), kind: r.try_get(1)?, payload: r.try_get(2)?,
                event_hash: r.try_get(3)?, created_at: r.try_get(4)?,
            })).collect::<Result<_>>()?;
            let bundle = CloudExportBundle {
                schema_version: 1, exported_at: now_secs(),
                org: org(&tx, id).await?, projects: projects(&tx, id).await?,
                components, truth_events, blobs: vec![], bundle_sha256: String::new(),
            };
            tx.commit().await?;
            Ok(bundle)
        })
    }

    pub(super) fn restore(
        &self,
        bundle: &CloudExportBundle,
        admin_hash: Option<&str>,
    ) -> Result<()> {
        self.run(async |db| {
            let tx = db.transaction().await?;
            let id = &bundle.org.id;
            insert_org(&tx, &bundle.org).await?;
            for p in &bundle.projects {
                insert_project(
                    &tx,
                    &p.id,
                    id,
                    &p.slug,
                    &p.visibility,
                    &p.description,
                    p.created_at,
                )
                .await?;
            }
            for c in &bundle.components {
                let rid = if c.release_id.is_empty() {
                    random_hex::<16>()?
                } else {
                    c.release_id.clone()
                };
                insert_release(&tx, &PublishInput::from(c), &rid, c.created_at).await?;
            }
            if bundle
                .truth_events
                .iter()
                .any(|e| e.kind == "component.withdrawn")
            {
                tx.execute(
                    "UPDATE loop_registry_schema SET version=3 WHERE singleton AND version=2",
                    &[],
                )
                .await?;
            }
            for e in &bundle.truth_events {
                tx.execute(
                    "INSERT INTO truth_events(org_id, kind, payload_json, event_hash, created_at)
                VALUES($1, $2, $3, $4, $5)",
                    &[id, &e.kind, &e.payload, &e.event_hash, &e.created_at],
                )
                .await?;
            }
            if let Some(hash) = admin_hash {
                insert_token_hash(&tx, id, "restore-admin", &["admin".into()], hash).await?;
            }
            tx.commit().await?;
            Ok(())
        })
    }

    pub(super) fn audit(
        &self,
        org: Option<&str>,
        actor: &str,
        action: &str,
        target: &str,
        outcome: &str,
    ) -> Result<()> {
        self.run(async |db| {
            db.execute(
                "INSERT INTO audit_events(org_id, actor, action, target, outcome, created_at)
                VALUES ($1, $2, $3, $4, $5, $6)",
                &[&org, &actor, &action, &target, &outcome, &now_secs()],
            )
            .await?;
            Ok(())
        })
    }
}

// Ordinary v1 list responses cannot indicate truncation. Reject the whole
// response instead of silently omitting records or buffering unbounded rows.
async fn bounded_rows<T: serde::Serialize>(
    rows: tokio_postgres::RowStream,
    decode: impl Fn(&Row) -> Result<T>,
    message: &str,
) -> Result<Vec<T>> {
    use futures::TryStreamExt;
    tokio::pin!(rows);
    let mut results = Vec::new();
    let mut remaining = 8 * 1024 * 1024usize;
    while let Some(row) = rows.try_next().await? {
        let record = decode(&row)?;
        let length = serde_json::to_vec(&record)
            .map_err(|_| CloudError::Integrity("invalid registry record".into()))?
            .len();
        if results.len() == 1000 || length > remaining {
            return Err(CloudError::BadRequest(message.into()));
        }
        remaining -= length;
        results.push(record);
    }
    Ok(results)
}

async fn insert_org(db: &impl GenericClient, org: &OrgRecord) -> Result<()> {
    db.execute(
        "INSERT INTO orgs(id,slug,display_name,created_at) VALUES ($1,$2,$3,$4)",
        &[&org.id, &org.slug, &org.display_name, &org.created_at],
    )
    .await?;
    Ok(())
}

async fn token(
    db: &impl GenericClient,
    org: &str,
    label: &str,
    scopes: &[String],
) -> Result<(String, String)> {
    let raw = super::new_api_token()?;
    let hash = sha256_hex(raw.as_bytes());
    let id = insert_token_hash(db, org, label, scopes, &hash).await?;
    Ok((id, raw))
}

async fn insert_token_hash(
    db: &impl GenericClient,
    org: &str,
    label: &str,
    scopes: &[String],
    hash: &str,
) -> Result<String> {
    let id = make_id("tok", hash);
    db.execute(
        "INSERT INTO api_tokens(id, org_id, label, token_hash, scopes_json,
                created_at) VALUES($1, $2, $3, $4, $5, $6)",
        &[&id, &org, &label, &hash, &json!(scopes), &now_secs()],
    )
    .await?;
    Ok(id)
}

async fn org(db: &impl GenericClient, id: &str) -> Result<OrgRecord> {
    let r = db
        .query_opt(
            "SELECT slug,display_name,created_at FROM orgs WHERE id=$1",
            &[&id],
        )
        .await?
        .ok_or_else(|| CloudError::NotFound("organization".into()))?;
    Ok(OrgRecord {
        id: id.into(),
        slug: r.try_get(0)?,
        display_name: r.try_get(1)?,
        created_at: r.try_get(2)?,
    })
}

async fn insert_project(
    db: &impl GenericClient,
    id: &str,
    org: &str,
    slug: &str,
    visibility: &str,
    description: &str,
    at: i64,
) -> Result<()> {
    db.execute(
        "INSERT INTO projects(id, org_id, slug, visibility, description, created_at)
                VALUES ($1, $2, $3, $4, $5, $6)",
        &[&id, &org, &slug, &visibility, &description, &at],
    )
    .await?;
    Ok(())
}
const PROJECTS: &str = "SELECT p.id, o.slug, p.slug, p.visibility, p.description, p.created_at
    FROM projects p JOIN orgs o ON o.id=p.org_id
    WHERE p.org_id=$1 AND ($2::text IS NULL OR p.slug=$2) ORDER BY p.slug";

fn project_record(r: &Row, id: &str) -> Result<ProjectRecord> {
    Ok(ProjectRecord {
        id: r.try_get(0)?,
        org_id: id.into(),
        org_slug: r.try_get(1)?,
        slug: r.try_get(2)?,
        visibility: r.try_get(3)?,
        description: r.try_get(4)?,
        created_at: r.try_get(5)?,
    })
}

async fn projects(db: &impl GenericClient, id: &str) -> Result<Vec<ProjectRecord>> {
    db.query(PROJECTS, &[&id, &None::<&str>])
        .await?
        .iter()
        .map(|r| project_record(r, id))
        .collect()
}

async fn project(db: &impl GenericClient, id: &str, slug: &str) -> Result<ProjectRecord> {
    let row = db
        .query_opt(PROJECTS, &[&id, &slug])
        .await?
        .ok_or_else(|| CloudError::NotFound("project".into()))?;
    project_record(&row, id)
}

async fn insert_release(
    db: &impl GenericClient,
    r: &PublishInput<'_>,
    id: &str,
    at: i64,
) -> Result<()> {
    let size =
        i64::try_from(r.size_bytes).map_err(|_| CloudError::BadRequest("invalid size".into()))?;
    db.execute(
        "INSERT INTO components (digest, org_id, project_id, name, version,
                wit_world, wit_source, requested_capabilities_json, visibility, size_bytes,
                forked_from_digest, provenance_json, created_at, release_id,
                forked_from_release_id) VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
                $12, $13, $14, $15)",
        &[
            &r.digest,
            &r.org_id,
            &r.project_id,
            &r.name,
            &r.version,
            &r.wit_world,
            &r.wit_source,
            &json!(r.requested_capabilities),
            &r.visibility,
            &size,
            &r.forked_from_digest,
            r.provenance,
            &at,
            &id,
            &r.forked_from_release_id,
        ],
    )
    .await?;
    Ok(())
}
const ACTIVE: &str = "NOT EXISTS (SELECT 1 FROM truth_events e WHERE e.org_id=c.org_id AND e.kind='component.withdrawn' AND e.payload_json->>'release_id'=c.release_id)";
// Only private releases can be withdrawn. The anonymous curated reader must
// never need SELECT on the tenant ledger, even for a query returning no rows.
fn active_filter(caller: Option<&str>) -> &'static str {
    if caller.is_some() { ACTIVE } else { "TRUE" }
}
const RELEASES: &str = "SELECT c.release_id, c.forked_from_release_id, c.digest, c.org_id, o.slug,
                c.project_id, p.slug, c.name, c.version, c.wit_world, c.wit_source,
                c.requested_capabilities_json, c.visibility, c.size_bytes,
                c.forked_from_digest, c.provenance_json, c.created_at FROM components c JOIN
                orgs o ON o.id=c.org_id JOIN projects p ON (p.org_id, p.id,
                p.visibility)=(c.org_id, c.project_id, c.visibility)";
async fn visible(
    db: &impl GenericClient,
    caller: Option<&str>,
    digest: &str,
    id: Option<&str>,
) -> Result<ComponentRecord> {
    let filter = active_filter(caller);
    let query = format!(
        "{RELEASES} WHERE c.digest=$1 AND (c.org_id=$2 OR c.visibility='public') AND
                ($3::text IS NULL OR c.release_id=$3) AND {filter} ORDER BY (c.org_id=$2) DESC,
                c.release_order LIMIT 1"
    );
    if let Some(r) = db.query_opt(&query, &[&digest, &caller, &id]).await? {
        return release(&r);
    }
    if db
        .query_opt(
            "SELECT 1 FROM components WHERE digest=$1 LIMIT 1",
            &[&digest],
        )
        .await?
        .is_some()
    {
        return Err(CloudError::Forbidden("access denied".into()));
    }
    Err(CloudError::NotFound("component".into()))
}
fn decode<T: serde::de::DeserializeOwned>(value: Value) -> Result<T> {
    serde_json::from_value(value)
        .map_err(|_| CloudError::Integrity("invalid PostgreSQL metadata".into()))
}
fn release(r: &Row) -> Result<ComponentRecord> {
    Ok(ComponentRecord {
        release_id: r.try_get(0)?,
        forked_from_release_id: r.try_get(1)?,
        digest: r.try_get(2)?,
        org_id: r.try_get(3)?,
        org_slug: r.try_get(4)?,
        project_id: r.try_get(5)?,
        project_slug: r.try_get(6)?,
        name: r.try_get(7)?,
        version: r.try_get(8)?,
        wit_world: r.try_get(9)?,
        wit_source: r.try_get(10)?,
        requested_capabilities: decode(r.try_get(11)?)?,
        visibility: r.try_get(12)?,
        size_bytes: r
            .try_get::<_, i64>(13)?
            .try_into()
            .map_err(|_| CloudError::Integrity("negative artifact size".into()))?,
        forked_from_digest: r.try_get(14)?,
        provenance: r.try_get(15)?,
        created_at: r.try_get(16)?,
    })
}
