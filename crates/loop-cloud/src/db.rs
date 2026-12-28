//! Registry metadata and truth ledger. A managed connection never opens SQLite.
pub(crate) mod builds;
mod pg;
pub(crate) use pg::compiler;
mod restore;

use crate::blob::sha256_hex;
use crate::types::{
    AuthPrincipal, BuildJobRecord, CloudError, ComponentRecord, ForkEdge, OrgRecord, ProjectRecord,
    TruthEventRecord,
};
use rusqlite::{Connection, OptionalExtension, params};
use std::path::Path;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

const SQLITE_SCHEMA: &str = include_str!("../migrations/sqlite/001_initial.sql");

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn make_id(prefix: &str, seed: &str) -> String {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let hash = sha256_hex(format!("{prefix}:{seed}:{ts}").as_bytes());
    format!("{prefix}_{}", &hash[..16])
}

fn random_hex<const N: usize>() -> Result<String, CloudError> {
    let mut bytes = [0; N];
    getrandom::fill(&mut bytes)
        .map_err(|_| CloudError::Internal("OS randomness unavailable".into()))?;
    Ok(hex::encode(bytes))
}

fn sql_error(error: rusqlite::Error) -> CloudError {
    CloudError::Internal(error.to_string())
}

pub struct PublishInput<'a> {
    pub org_id: &'a str,
    pub project_id: &'a str,
    pub digest: &'a str,
    pub name: &'a str,
    pub version: &'a str,
    pub wit_world: &'a str,
    pub wit_source: &'a str,
    pub requested_capabilities: &'a [String],
    pub visibility: &'a str,
    pub size_bytes: u64,
    pub forked_from_release_id: Option<&'a str>,
    pub forked_from_digest: Option<&'a str>,
    pub provenance: &'a serde_json::Value,
}

// PostgreSQL JSONB drops negative zero and can expand exponents to integers.
// Normalize only the receipt copy. Never round an exact integer through f64.
fn normalize_numbers(value: &mut serde_json::Value) {
    use serde_json::Value;
    match value {
        Value::Object(fields) => fields.values_mut().for_each(normalize_numbers),
        Value::Array(items) => items.iter_mut().for_each(normalize_numbers),
        Value::Number(n) if n.is_f64() => {
            let f = n.as_f64().expect("finite JSON number");
            if f.fract() == 0.0 {
                // Display expands the shortest decimal, unlike a lossy integer cast.
                let decimal = f.to_string();
                if let Ok(integer) = decimal.parse::<i64>() {
                    *n = integer.into();
                } else if let Ok(integer) = decimal.parse::<u64>() {
                    *n = integer.into();
                }
            }
        }
        _ => {}
    }
}

#[test]
fn receipt_numbers_survive_jsonb_normalization() {
    use serde_json::json;
    let mut input = json!({"offsets":[-0.0, 0.0, 1e18, 0.125, 9007199254740993_u64]});
    normalize_numbers(&mut input);
    assert_eq!(
        input,
        json!({"offsets":[0, 0, 1000000000000000000_u64, 0.125, 9007199254740993_u64]})
    );
}

impl PublishInput<'_> {
    fn event(
        &self,
        release_id: &str,
        now: i64,
        publisher: Option<&str>,
    ) -> (&'static str, serde_json::Value, String) {
        // Commit the remaining release fields without copying private WIT or claims
        // into the ledger. Project and organization slugs are mutable display data.
        let mut metadata = serde_json::json!({
            "wit_source": self.wit_source,
            "requested_capabilities": self.requested_capabilities,
            "visibility": self.visibility,
            "size_bytes": self.size_bytes,
            "provenance": self.provenance,
        });
        normalize_numbers(&mut metadata["provenance"]);
        let event_payload = serde_json::json!({
            "digest": self.digest,
            "metadata_sha256": sha256_hex(metadata.to_string().as_bytes()),
            "publisher_token_id": publisher,
            "release_id": release_id,
            "project_id": self.project_id,
            "forked_from_release_id": self.forked_from_release_id,
            "name": self.name,
            "version": self.version,
            "wit_world": self.wit_world,
            "forked_from_digest": self.forked_from_digest,
        });
        let payload_str = serde_json::to_string(&event_payload).unwrap();
        let event_hash = sha256_hex(
            format!("{}:{}:{}:{}", self.org_id, self.digest, now, payload_str).as_bytes(),
        );
        let kind = if self.forked_from_digest.is_some() {
            "component.forked"
        } else {
            "component.published"
        };
        (kind, event_payload, event_hash)
    }
}
impl<'a> From<&'a ComponentRecord> for PublishInput<'a> {
    fn from(c: &'a ComponentRecord) -> Self {
        Self {
            org_id: &c.org_id,
            project_id: &c.project_id,
            digest: &c.digest,
            name: &c.name,
            version: &c.version,
            wit_world: &c.wit_world,
            wit_source: &c.wit_source,
            requested_capabilities: &c.requested_capabilities,
            visibility: &c.visibility,
            size_bytes: c.size_bytes,
            forked_from_digest: c.forked_from_digest.as_deref(),
            forked_from_release_id: c.forked_from_release_id.as_deref(),
            provenance: &c.provenance,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum RegistryAccess {
    Initialize,
    ReadOnly,
}

enum Backend {
    Local(Mutex<Connection>),
    Managed(Box<pg::Pg>),
}

pub struct MetadataDb {
    backend: Backend,
}

impl MetadataDb {
    pub(crate) fn open_postgres(
        url: &str,
        namespace: &str,
        access: RegistryAccess,
    ) -> Result<Self, CloudError> {
        Ok(Self {
            backend: Backend::Managed(Box::new(pg::Pg::open(url, namespace, access)?)),
        })
    }
    pub(crate) async fn wait_for_disconnect(&self) {
        if let Backend::Managed(pg) = &self.backend {
            pg.wait_for_disconnect().await;
        }
    }

    fn sqlite(&self) -> Result<std::sync::MutexGuard<'_, Connection>, CloudError> {
        match &self.backend {
            Backend::Local(conn) => conn
                .lock()
                .map_err(|_| CloudError::Internal("database unavailable".into())),
            Backend::Managed(_) => Err(CloudError::Forbidden(
                "builds and webhooks disabled on managed registry".into(),
            )),
        }
    }
    pub(crate) fn is_managed(&self) -> bool {
        matches!(self.backend, Backend::Managed(_))
    }

    pub(crate) fn check_ready(&self) -> Result<(), CloudError> {
        match &self.backend {
            Backend::Local(_) => self
                .sqlite()?
                .query_row("SELECT 1", [], |_| Ok(()))
                .map_err(sql_error),
            Backend::Managed(pg) => pg.ready(),
        }
    }
    pub fn open_sqlite(path: &Path) -> Result<Self, CloudError> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| CloudError::Internal(e.to_string()))?;
        }
        let mut conn = Connection::open(path).map_err(sql_error)?;
        conn.pragma_update(None, "foreign_keys", true)
            .map_err(sql_error)?;
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(sql_error)?;
        let version = tx
            .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
            .map_err(sql_error)?;
        if !(0..=4).contains(&version) {
            return Err(CloudError::Internal("unsupported registry schema".into()));
        }
        if version < 2 {
            tx.execute_batch(SQLITE_SCHEMA).map_err(sql_error)?;
            tx.execute_batch(include_str!("../migrations/sqlite/002_releases.sql"))
                .map_err(sql_error)?;
        }
        if version < 3 {
            tx.execute_batch(include_str!("../migrations/sqlite/003_build_leases.sql"))
                .map_err(sql_error)?;
        }
        tx.commit().map_err(sql_error)?;
        Ok(Self {
            backend: Backend::Local(Mutex::new(conn)),
        })
    }

    pub fn backend_name(&self) -> &'static str {
        match &self.backend {
            Backend::Local(_) => "sqlite",
            Backend::Managed(_) => "postgres",
        }
    }

    pub fn create_org(
        &self,
        slug: &str,
        display_name: &str,
    ) -> Result<(OrgRecord, String, String), CloudError> {
        validate_slug(slug)?;

        if let Backend::Managed(pg) = &self.backend {
            return pg.create_org(slug, display_name);
        }
        let mut guard = self.sqlite()?;
        let conn = guard.transaction().map_err(sql_error)?;
        let now = now_secs();
        let id = make_id("org", slug);
        conn.execute(
            "INSERT INTO orgs (id, slug, display_name, created_at) VALUES (?1, ?2, ?3, ?4)",
            params![id, slug, display_name, now],
        )
        .map_err(|e| {
            if e.to_string().contains("UNIQUE") {
                CloudError::Conflict(format!("org '{slug}' already exists"))
            } else {
                CloudError::Internal(e.to_string())
            }
        })?;

        let (token_id, raw_token) = insert_token(
            &conn,
            &id,
            "bootstrap-admin",
            &[
                "read".into(),
                "write".into(),
                "build".into(),
                "export".into(),
                "admin".into(),
            ],
        )?;

        // Create default project so org is immediately usable.
        let proj_id = make_id("prj", &format!("{slug}/default"));
        conn.execute(
            "INSERT INTO projects (id, org_id, slug, visibility, description, created_at)
             VALUES (?1, ?2, 'default', 'private', 'Default project', ?3)",
            params![proj_id, id, now],
        )
        .map_err(|e| CloudError::Internal(e.to_string()))?;

        conn.commit().map_err(sql_error)?;
        Ok((
            OrgRecord {
                id,
                slug: slug.to_string(),
                display_name: display_name.to_string(),
                created_at: now,
            },
            token_id,
            raw_token,
        ))
    }

    pub fn authenticate_token(&self, raw_token: &str) -> Result<AuthPrincipal, CloudError> {
        let token_hash = sha256_hex(raw_token.as_bytes());
        if let Backend::Managed(pg) = &self.backend {
            return pg.authenticate(&token_hash);
        }
        let conn = self.sqlite()?;
        let row = conn
            .query_row(
                "SELECT t.id, t.org_id, o.slug, t.scopes_json, t.revoked
                 FROM api_tokens t
                 JOIN orgs o ON o.id = t.org_id
                 WHERE t.token_hash = ?1",
                params![token_hash],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, i64>(4)?,
                    ))
                },
            )
            .optional()
            .map_err(|e| CloudError::Internal(e.to_string()))?;

        let Some((token_id, org_id, org_slug, scopes_json, revoked)) = row else {
            return Err(CloudError::Unauthorized("invalid API token".into()));
        };
        if revoked != 0 {
            return Err(CloudError::Unauthorized(
                "API token has been revoked".into(),
            ));
        }
        let scopes: Vec<String> = serde_json::from_str(&scopes_json).unwrap_or_default();
        Ok(AuthPrincipal {
            org_id,
            org_slug,
            token_id,
            scopes,
        })
    }

    pub fn create_token(
        &self,
        org_id: &str,
        label: &str,
        scopes: &[String],
    ) -> Result<(String, String), CloudError> {
        if let Backend::Managed(pg) = &self.backend {
            return pg.issue(org_id, label, scopes);
        }

        let conn = self.sqlite()?;
        insert_token(&conn, org_id, label, scopes)
    }

    pub fn revoke_token(&self, org_id: &str, token_id: &str) -> Result<bool, CloudError> {
        if let Backend::Managed(pg) = &self.backend {
            return pg.revoke(org_id, token_id);
        }

        let conn = self.sqlite()?;
        let changed = conn
            .execute(
                "UPDATE api_tokens SET revoked = 1 WHERE id = ?1 AND org_id = ?2",
                params![token_id, org_id],
            )
            .map_err(|e| CloudError::Internal(e.to_string()))?;
        Ok(changed > 0)
    }

    pub fn get_org_by_id(&self, org_id: &str) -> Result<OrgRecord, CloudError> {
        if let Backend::Managed(pg) = &self.backend {
            return pg.org(org_id);
        }

        Self::org(&*self.sqlite()?, org_id)
    }

    fn org(conn: &Connection, org_id: &str) -> Result<OrgRecord, CloudError> {
        conn.query_row(
            "SELECT id, slug, display_name, created_at FROM orgs WHERE id = ?1",
            params![org_id],
            |r| {
                Ok(OrgRecord {
                    id: r.get(0)?,
                    slug: r.get(1)?,
                    display_name: r.get(2)?,
                    created_at: r.get(3)?,
                })
            },
        )
        .optional()
        .map_err(|e| CloudError::Internal(e.to_string()))?
        .ok_or_else(|| CloudError::NotFound(format!("org {org_id} not found")))
    }

    pub fn list_projects(&self, org_id: &str) -> Result<Vec<ProjectRecord>, CloudError> {
        if let Backend::Managed(pg) = &self.backend {
            return pg.projects(org_id);
        }

        Self::projects(&*self.sqlite()?, org_id)
    }

    fn projects(conn: &Connection, org_id: &str) -> Result<Vec<ProjectRecord>, CloudError> {
        let mut stmt = conn
            .prepare(
                "SELECT p.id, p.org_id, o.slug, p.slug, p.visibility, p.description, p.created_at
                 FROM projects p JOIN orgs o ON o.id = p.org_id
                 WHERE p.org_id = ?1 ORDER BY p.created_at ASC",
            )
            .map_err(|e| CloudError::Internal(e.to_string()))?;
        let rows = stmt
            .query_map(params![org_id], |r| {
                Ok(ProjectRecord {
                    id: r.get(0)?,
                    org_id: r.get(1)?,
                    org_slug: r.get(2)?,
                    slug: r.get(3)?,
                    visibility: r.get(4)?,
                    description: r.get(5)?,
                    created_at: r.get(6)?,
                })
            })
            .map_err(|e| CloudError::Internal(e.to_string()))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| CloudError::Internal(e.to_string()))
    }

    pub fn create_project(
        &self,
        org_id: &str,
        org_slug: &str,
        slug: &str,
        visibility: &str,
        description: &str,
    ) -> Result<ProjectRecord, CloudError> {
        validate_slug(slug)?;
        if visibility != "private" && visibility != "public" {
            return Err(CloudError::BadRequest(
                "visibility must be 'private' or 'public'".into(),
            ));
        }

        if let Backend::Managed(pg) = &self.backend {
            return pg.create_project(org_id, slug, visibility, description);
        }
        let conn = self.sqlite()?;
        let now = now_secs();
        let id = make_id("prj", &format!("{org_slug}/{slug}"));
        conn.execute(
            "INSERT INTO projects (id, org_id, slug, visibility, description, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![id, org_id, slug, visibility, description, now],
        )
        .map_err(|e| {
            if e.to_string().contains("UNIQUE") {
                CloudError::Conflict(format!("project '{slug}' already exists"))
            } else {
                CloudError::Internal(e.to_string())
            }
        })?;
        Ok(ProjectRecord {
            id,
            org_id: org_id.to_string(),
            org_slug: org_slug.to_string(),
            slug: slug.to_string(),
            visibility: visibility.to_string(),
            description: description.to_string(),
            created_at: now,
        })
    }

    pub fn get_project_by_slug(
        &self,
        org_id: &str,
        project_slug: &str,
    ) -> Result<ProjectRecord, CloudError> {
        if let Backend::Managed(pg) = &self.backend {
            return pg.project(org_id, project_slug);
        }

        let conn = self.sqlite()?;
        conn.query_row(
            "SELECT p.id, p.org_id, o.slug, p.slug, p.visibility, p.description, p.created_at
             FROM projects p JOIN orgs o ON o.id = p.org_id
             WHERE p.org_id = ?1 AND p.slug = ?2",
            params![org_id, project_slug],
            |r| {
                Ok(ProjectRecord {
                    id: r.get(0)?,
                    org_id: r.get(1)?,
                    org_slug: r.get(2)?,
                    slug: r.get(3)?,
                    visibility: r.get(4)?,
                    description: r.get(5)?,
                    created_at: r.get(6)?,
                })
            },
        )
        .optional()
        .map_err(|e| CloudError::Internal(e.to_string()))?
        .ok_or_else(|| CloudError::NotFound(format!("project '{project_slug}' not found")))
    }

    pub fn publish_component(
        &self,
        input: PublishInput<'_>,
    ) -> Result<(ComponentRecord, i64), CloudError> {
        self.publish_record(input, None, false)
    }

    pub(crate) fn publish_record(
        &self,
        input: PublishInput<'_>,
        publisher: Option<&str>,
        create_only: bool,
    ) -> Result<(ComponentRecord, i64), CloudError> {
        if let Backend::Managed(pg) = &self.backend {
            return pg.publish(&input, publisher, create_only);
        }

        let mut guard = self.sqlite()?;
        let conn = guard
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(sql_error)?;
        if create_only && conn.query_row("SELECT EXISTS(SELECT 1 FROM components WHERE project_id=? AND name=? AND version=?)", params![input.project_id,input.name,input.version], |r| r.get::<_,bool>(0)).map_err(sql_error)? {
            return Err(CloudError::Conflict("release version already exists".into()));
        }
        if let (Some(digest), Some(parent)) =
            (input.forked_from_digest, input.forked_from_release_id)
            && query_visible_release(&conn, Some(input.org_id), digest, Some(parent))?.is_none()
        {
            return Err(CloudError::Forbidden("parent unavailable".into()));
        }
        if let Some(token) = publisher
            && !active_token(&conn, token, input.org_id)?
        {
            return Err(CloudError::Forbidden("publisher revoked".into()));
        }
        let result = Self::publish_in(&conn, &input, publisher)?;
        conn.commit().map_err(sql_error)?;
        Ok(result)
    }

    fn publish_in(
        conn: &rusqlite::Transaction<'_>,
        input: &PublishInput<'_>,
        publisher: Option<&str>,
    ) -> Result<(ComponentRecord, i64), CloudError> {
        let now = now_secs();
        let release_id = random_hex::<16>()?;
        insert_release(conn, input, &release_id, now)?;

        let (kind, payload, event_hash) = input.event(&release_id, now, publisher);
        let payload_str = payload.to_string();
        conn.execute(
            "INSERT INTO truth_events (org_id, kind, payload_json, event_hash, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![input.org_id, kind, payload_str, event_hash, now],
        )
        .map_err(|e| CloudError::Internal(e.to_string()))?;
        let seq = conn.last_insert_rowid();

        let rec = query_visible_release(conn, Some(input.org_id), input.digest, Some(&release_id))?
            .ok_or_else(|| CloudError::Internal("published component missing".into()))?;
        Ok((rec, seq))
    }

    /// List components visible to caller (`caller_org_id` sees its own private + all public).
    pub fn list_components(
        &self,
        caller_org_id: Option<&str>,
        query: Option<&str>,
        org_filter: Option<&str>,
        project_filter: Option<&str>,
    ) -> Result<Vec<ComponentRecord>, CloudError> {
        if let Backend::Managed(pg) = &self.backend {
            return pg.list(caller_org_id, query, org_filter, project_filter);
        }

        let conn = self.sqlite()?;
        let mut stmt = conn
            .prepare(
                "SELECT c.digest, c.org_id, o.slug, c.project_id, p.slug, c.name, c.version,
                        c.wit_world, c.wit_source, c.requested_capabilities_json, c.visibility,
                        c.size_bytes, c.forked_from_digest, c.provenance_json, c.created_at, c.release_id, c.forked_from_release_id
                 FROM components c
                 JOIN orgs o ON o.id = c.org_id
                 JOIN projects p ON p.id = c.project_id
                 WHERE (c.visibility = 'public' OR c.org_id = COALESCE(?1, ''))
                    AND NOT EXISTS (SELECT 1 FROM truth_events e WHERE e.org_id=c.org_id AND e.kind='component.withdrawn' AND e.payload_json->>'release_id'=c.release_id)
                 ORDER BY c.created_at DESC, c.rowid DESC",
            )
            .map_err(|e| CloudError::Internal(e.to_string()))?;
        let rows = stmt
            .query_map(params![caller_org_id], row_to_component)
            .map_err(|e| CloudError::Internal(e.to_string()))?;
        let mut results = Vec::new();
        let q_lower = query.map(|s| s.to_lowercase());
        for r in rows {
            let rec = r.map_err(|e| CloudError::Internal(e.to_string()))?;
            if let Some(of) = org_filter
                && rec.org_slug != of
            {
                continue;
            }
            if let Some(pf) = project_filter
                && rec.project_slug != pf
            {
                continue;
            }
            if let Some(ref q) = q_lower
                && !rec.name.to_lowercase().contains(q)
                && !rec.wit_world.to_lowercase().contains(q)
                && !rec.digest.to_lowercase().contains(q)
            {
                continue;
            }
            results.push(rec);
        }
        Ok(results)
    }

    /// Fetch a component by digest with STRICT tenant authorization even for known digests.
    pub fn get_component_authorized(
        &self,
        caller_org_id: Option<&str>,
        digest: &str,
    ) -> Result<ComponentRecord, CloudError> {
        self.get_release_authorized(caller_org_id, digest, None)
    }

    pub fn get_release_authorized(
        &self,
        caller_org_id: Option<&str>,
        digest: &str,
        release_id: Option<&str>,
    ) -> Result<ComponentRecord, CloudError> {
        if let Backend::Managed(pg) = &self.backend {
            return pg.get(caller_org_id, digest, release_id, false);
        }

        let conn = self.sqlite()?;
        if let Some(rec) = query_visible_release(&conn, caller_org_id, digest, release_id)? {
            return Ok(rec);
        }
        // Check if it exists privately under another tenant -> return Forbidden (never leak metadata!).
        let exists_privately: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM components WHERE digest = ?1)",
                params![digest],
                |r| r.get(0),
            )
            .map_err(|e| CloudError::Internal(e.to_string()))?;
        if exists_privately {
            return Err(CloudError::Forbidden(
                "access denied: digest belongs to another tenant".into(),
            ));
        }
        Err(CloudError::NotFound(format!(
            "component {digest} not found"
        )))
    }

    pub(crate) fn parent_release(
        &self,
        org: &str,
        digest: &str,
        release_id: Option<&str>,
    ) -> Result<ComponentRecord, CloudError> {
        if let Backend::Managed(pg) = &self.backend {
            return pg.get(Some(org), digest, release_id, true);
        }

        let source = self.get_release_authorized(Some(org), digest, release_id)?;
        if release_id.is_none() {
            let conn = self.sqlite()?;
            let ambiguous: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM components c WHERE digest = ?1 AND (org_id = ?2 OR visibility = 'public') AND release_id != ?3
                  AND NOT EXISTS (SELECT 1 FROM truth_events e WHERE e.org_id=c.org_id AND e.kind='component.withdrawn' AND e.payload_json->>'release_id'=c.release_id))",
                params![digest, org, source.release_id], |row| row.get(0),
            ).map_err(sql_error)?;
            if ambiguous {
                return Err(CloudError::Conflict(
                    "multiple visible releases; pin the source release_id".into(),
                ));
            }
        }
        Ok(source)
    }

    pub(crate) fn withdraw(
        &self,
        release: &ComponentRecord,
        actor: &str,
    ) -> Result<i64, CloudError> {
        if let Backend::Managed(pg) = &self.backend {
            return pg.withdraw(release, actor);
        }
        let mut guard = self.sqlite()?;
        let tx = guard
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(sql_error)?;
        if !active_token(&tx, actor, &release.org_id)?
            || query_visible_release(
                &tx,
                Some(&release.org_id),
                &release.digest,
                Some(&release.release_id),
            )?
            .is_none()
        {
            return Err(CloudError::Forbidden("release unavailable".into()));
        }
        let now = now_secs();
        let (payload, hash) = withdrawal(release, actor, now);
        tx.execute("INSERT INTO truth_events(org_id, kind, payload_json, event_hash, created_at) VALUES(?, 'component.withdrawn', ?, ?, ?)", params![release.org_id, payload.to_string(), hash, now]).map_err(sql_error)?;
        // Older writers cannot enforce withdrawals. Fence downgrade in this commit.
        tx.pragma_update(None, "user_version", 4)
            .map_err(sql_error)?;
        let seq = tx.last_insert_rowid();
        tx.commit().map_err(sql_error)?;
        Ok(seq)
    }

    pub fn fork_lineage(
        &self,
        caller_org_id: Option<&str>,
        start_digest: &str,
    ) -> Result<Vec<ForkEdge>, CloudError> {
        let first = self.get_component_authorized(caller_org_id, start_digest)?;
        self.release_lineage(caller_org_id, first)
    }

    pub(crate) fn release_lineage(
        &self,
        caller: Option<&str>,
        mut rec: ComponentRecord,
    ) -> Result<Vec<ForkEdge>, CloudError> {
        let mut seen = std::collections::HashSet::new();
        let mut edges = Vec::new();
        let mut remaining = 8 * 1024 * 1024usize;
        while edges.len() < 32 && seen.insert(rec.release_id.clone()) {
            let edge = ForkEdge {
                release_id: rec.release_id,
                project_slug: rec.project_slug,
                digest: rec.digest,
                name: rec.name,
                version: rec.version,
                org_slug: rec.org_slug,
                forked_from_digest: rec.forked_from_digest.clone(),
            };
            let size = serde_json::to_vec(&edge)
                .map_err(|e| CloudError::Internal(e.to_string()))?
                .len();
            remaining = remaining
                .checked_sub(size)
                .ok_or_else(|| CloudError::BadRequest("lineage exceeds metadata budget".into()))?;
            edges.push(edge);
            // Legacy digest-only edges cannot identify a parent release.
            let (Some(digest), Some(parent)) = (rec.forked_from_digest, rec.forked_from_release_id)
            else {
                break;
            };
            match self.get_release_authorized(caller, &digest, Some(&parent)) {
                Ok(parent) => rec = parent,
                Err(CloudError::Forbidden(_) | CloudError::NotFound(_)) => break,
                Err(e) => return Err(e),
            }
        }
        Ok(edges)
    }

    pub fn list_truth_events(&self, org_id: &str) -> Result<Vec<TruthEventRecord>, CloudError> {
        if let Backend::Managed(pg) = &self.backend {
            return pg.snapshot(org_id).map(|s| s.truth_events);
        }

        Self::events(&*self.sqlite()?, org_id)
    }

    fn events(conn: &Connection, org_id: &str) -> Result<Vec<TruthEventRecord>, CloudError> {
        let mut stmt = conn
            .prepare(
                "SELECT seq, org_id, kind, payload_json, event_hash, created_at
                 FROM truth_events WHERE org_id = ?1 ORDER BY seq ASC",
            )
            .map_err(|e| CloudError::Internal(e.to_string()))?;
        let rows = stmt
            .query_map(params![org_id], |r| {
                let payload_str: String = r.get(3)?;
                Ok(TruthEventRecord {
                    seq: r.get(0)?,
                    org_id: r.get(1)?,
                    kind: r.get(2)?,
                    payload: serde_json::from_str(&payload_str).unwrap_or(serde_json::Value::Null),
                    event_hash: r.get(4)?,
                    created_at: r.get(5)?,
                })
            })
            .map_err(|e| CloudError::Internal(e.to_string()))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| CloudError::Internal(e.to_string()))
    }

    pub(crate) fn snapshot(
        &self,
        org_id: &str,
    ) -> Result<crate::types::CloudExportBundle, CloudError> {
        if let Backend::Managed(pg) = &self.backend {
            return pg.snapshot(org_id);
        }

        let mut conn = self.sqlite()?;
        let tx = conn.transaction().map_err(sql_error)?;
        let snapshot = crate::types::CloudExportBundle {
            schema_version: 1,
            exported_at: now_secs(),
            org: Self::org(&tx, org_id)?,
            projects: Self::projects(&tx, org_id)?,
            components: Self::components(&tx, org_id)?,
            truth_events: Self::events(&tx, org_id)?,
            blobs: Vec::new(),
            bundle_sha256: String::new(),
        };
        tx.commit().map_err(sql_error)?;
        Ok(snapshot)
    }

    pub fn list_org_components(&self, org_id: &str) -> Result<Vec<ComponentRecord>, CloudError> {
        if let Backend::Managed(pg) = &self.backend {
            return pg.snapshot(org_id).map(|s| s.components);
        }

        Self::components(&*self.sqlite()?, org_id)
    }

    fn components(conn: &Connection, org_id: &str) -> Result<Vec<ComponentRecord>, CloudError> {
        let mut stmt = conn
            .prepare(
                "SELECT c.digest, c.org_id, o.slug, c.project_id, p.slug, c.name, c.version,
                        c.wit_world, c.wit_source, c.requested_capabilities_json, c.visibility,
                        c.size_bytes, c.forked_from_digest, c.provenance_json, c.created_at, c.release_id, c.forked_from_release_id
                 FROM components c
                 JOIN orgs o ON o.id = c.org_id
                 JOIN projects p ON p.id = c.project_id
                 WHERE c.org_id = ?1 ORDER BY c.rowid ASC",
            )
            .map_err(|e| CloudError::Internal(e.to_string()))?;
        let rows = stmt
            .query_map(params![org_id], row_to_component)
            .map_err(|e| CloudError::Internal(e.to_string()))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| CloudError::Internal(e.to_string()))
    }

    pub fn cancel_build_job(
        &self,
        org_id: &str,
        job_id: &str,
    ) -> Result<BuildJobRecord, CloudError> {
        let conn = self.sqlite()?;
        let now = now_secs();
        let changed = conn
            .execute(
                "UPDATE build_jobs
                 SET status = 'canceled', attempt = NULL, expires_ms = NULL, lease_generation = lease_generation + 1,
                     logs = logs || '\n[cancel] canceled by tenant request', updated_at = ?1
                 WHERE id = ?2 AND org_id = ?3 AND status IN ('queued', 'running')",
                params![now, job_id, org_id],
            )
            .map_err(|e| CloudError::Internal(e.to_string()))?;
        if changed == 0 {
            return Err(CloudError::NotFound(
                "active build job not found for tenant".into(),
            ));
        }
        conn.query_row(
            "SELECT id, org_id, project_id, idempotency_key, source_name, wit_world,
                    status, lease_generation, artifact_digest, fuel_limit, memory_limit_bytes,
                    logs, created_at, updated_at
             FROM build_jobs WHERE id = ?1",
            params![job_id],
            row_to_build_job,
        )
        .map_err(|e| CloudError::Internal(e.to_string()))
    }

    pub fn list_build_jobs(&self, org_id: &str) -> Result<Vec<BuildJobRecord>, CloudError> {
        let conn = self.sqlite()?;
        let mut stmt = conn
            .prepare(
                "SELECT id, org_id, project_id, idempotency_key, source_name, wit_world,
                        status, lease_generation, artifact_digest, fuel_limit, memory_limit_bytes,
                        logs, created_at, updated_at
                 FROM build_jobs WHERE org_id = ?1 ORDER BY created_at DESC",
            )
            .map_err(|e| CloudError::Internal(e.to_string()))?;
        let rows = stmt
            .query_map(params![org_id], row_to_build_job)
            .map_err(|e| CloudError::Internal(e.to_string()))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| CloudError::Internal(e.to_string()))
    }

    pub fn get_build_job(&self, org_id: &str, job_id: &str) -> Result<BuildJobRecord, CloudError> {
        let conn = self.sqlite()?;
        conn.query_row(
            "SELECT id, org_id, project_id, idempotency_key, source_name, wit_world,
                    status, lease_generation, artifact_digest, fuel_limit, memory_limit_bytes,
                    logs, created_at, updated_at
             FROM build_jobs WHERE id = ?1 AND org_id = ?2",
            params![job_id, org_id],
            row_to_build_job,
        )
        .optional()
        .map_err(|e| CloudError::Internal(e.to_string()))?
        .ok_or_else(|| CloudError::NotFound(format!("build job {job_id} not found")))
    }

    pub fn record_webhook_delivery(
        &self,
        delivery_id: &str,
        event_type: &str,
        payload_sha256: &str,
    ) -> Result<bool, CloudError> {
        let conn = self.sqlite()?;
        let now = now_secs();
        let inserted = conn
            .execute(
                "INSERT OR IGNORE INTO webhook_deliveries (delivery_id, event_type, payload_sha256, received_at)
                 VALUES (?1, ?2, ?3, ?4)",
                params![delivery_id, event_type, payload_sha256, now],
            )
            .map_err(|e| CloudError::Internal(e.to_string()))?;
        Ok(inserted > 0)
    }

    pub fn record_audit(
        &self,
        org_id: Option<&str>,
        actor: &str,
        action: &str,
        target: &str,
        outcome: &str,
    ) {
        if let Backend::Managed(pg) = &self.backend {
            let _ = pg.audit(org_id, actor, action, target, outcome);
            return;
        }
        if let Ok(conn) = self.sqlite() {
            let _ = conn.execute(
                "INSERT INTO audit_events (org_id, actor, action, target, outcome, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![org_id, actor, action, target, outcome, now_secs()],
            );
        }
    }
}

/// Generate a fresh secret, not a grant. Store it privately before submitting
/// its digest to the destination operator's restore endpoint.
pub fn new_api_token() -> Result<String, CloudError> {
    Ok(format!("lc_{}", random_hex::<32>()?))
}

fn insert_token(
    conn: &Connection,
    org_id: &str,
    label: &str,
    scopes: &[String],
) -> Result<(String, String), CloudError> {
    let raw_token = new_api_token()?;
    let id = insert_token_hash(
        conn,
        org_id,
        label,
        scopes,
        &sha256_hex(raw_token.as_bytes()),
    )?;
    Ok((id, raw_token))
}

fn insert_token_hash(
    conn: &Connection,
    org_id: &str,
    label: &str,
    scopes: &[String],
    token_hash: &str,
) -> Result<String, CloudError> {
    let now = now_secs();
    let token_id = make_id("tok", token_hash);
    conn.execute(
        "INSERT INTO api_tokens (id, org_id, label, token_hash, scopes_json, revoked, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6)",
        params![
            token_id,
            org_id,
            label,
            token_hash,
            serde_json::to_string(scopes).unwrap(),
            now
        ],
    )
    .map_err(|e| CloudError::Internal(e.to_string()))?;
    Ok(token_id)
}

fn insert_release(
    conn: &Connection,
    input: &PublishInput<'_>,
    release_id: &str,
    created_at: i64,
) -> Result<(), CloudError> {
    conn.execute(
        "INSERT INTO components
         (digest, org_id, project_id, name, version, wit_world, wit_source,
          requested_capabilities_json, visibility, size_bytes, forked_from_digest, provenance_json, created_at,
          release_id, forked_from_release_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
        params![input.digest, input.org_id, input.project_id, input.name, input.version, input.wit_world,
            input.wit_source, serde_json::to_string(input.requested_capabilities).unwrap(), input.visibility,
            input.size_bytes, input.forked_from_digest, input.provenance.to_string(), created_at, release_id,
            input.forked_from_release_id],
    ).map_err(sql_error)?;
    Ok(())
}

// Digest-only clients keep seeing the original release. Never substitute a
// different release when a client pinned a specific catalog entry.
fn active_token(conn: &Connection, token: &str, org: &str) -> Result<bool, CloudError> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM api_tokens WHERE id=? AND org_id=? AND revoked=0)",
        params![token, org],
        |r| r.get(0),
    )
    .map_err(sql_error)
}

// Keep the immutable release and shared object in backups. The ledger is also
// the withdrawal index, so no second set of tombstones can drift on restore.
fn withdrawal(release: &ComponentRecord, actor: &str, now: i64) -> (serde_json::Value, String) {
    let payload = serde_json::json!({"action":"withdraw", "release_id":release.release_id, "digest":release.digest,
        "project_id":release.project_id, "publisher_token_id":actor});
    let hash =
        sha256_hex(format!("{}:{}:{now}:{payload}", release.org_id, release.digest).as_bytes());
    (payload, hash)
}

fn query_visible_release(
    conn: &Connection,
    org_id: Option<&str>,
    digest: &str,
    release_id: Option<&str>,
) -> Result<Option<ComponentRecord>, CloudError> {
    conn.query_row(
        "SELECT c.digest, c.org_id, o.slug, c.project_id, p.slug, c.name, c.version,
                c.wit_world, c.wit_source, c.requested_capabilities_json, c.visibility,
                c.size_bytes, c.forked_from_digest, c.provenance_json, c.created_at, c.release_id, c.forked_from_release_id
         FROM components c
         JOIN orgs o ON o.id = c.org_id
         JOIN projects p ON p.id = c.project_id
         WHERE (c.org_id = ?1 OR c.visibility = 'public') AND c.digest = ?2
           AND (?3 IS NULL OR c.release_id = ?3)
           AND NOT EXISTS (SELECT 1 FROM truth_events e WHERE e.org_id=c.org_id AND e.kind='component.withdrawn' AND e.payload_json->>'release_id'=c.release_id)
         ORDER BY (c.org_id = ?1) DESC, c.rowid ASC LIMIT 1",
        params![org_id, digest, release_id],
        row_to_component,
    )
    .optional()
    .map_err(|e| CloudError::Internal(e.to_string()))
}

fn row_to_component(r: &rusqlite::Row<'_>) -> rusqlite::Result<ComponentRecord> {
    let caps_str: String = r.get(9)?;
    let prov_str: String = r.get(13)?;
    Ok(ComponentRecord {
        release_id: r.get(15)?,
        forked_from_release_id: r.get(16)?,
        digest: r.get(0)?,
        org_id: r.get(1)?,
        org_slug: r.get(2)?,
        project_id: r.get(3)?,
        project_slug: r.get(4)?,
        name: r.get(5)?,
        version: r.get(6)?,
        wit_world: r.get(7)?,
        wit_source: r.get(8)?,
        requested_capabilities: serde_json::from_str(&caps_str).unwrap_or_default(),
        visibility: r.get(10)?,
        size_bytes: r.get::<_, i64>(11)? as u64,
        forked_from_digest: r.get(12)?,
        provenance: serde_json::from_str(&prov_str).unwrap_or(serde_json::json!({})),
        created_at: r.get(14)?,
    })
}

fn row_to_build_job(r: &rusqlite::Row<'_>) -> rusqlite::Result<BuildJobRecord> {
    Ok(BuildJobRecord {
        id: r.get(0)?,
        org_id: r.get(1)?,
        project_id: r.get(2)?,
        idempotency_key: r.get(3)?,
        source_name: r.get(4)?,
        wit_world: r.get(5)?,
        status: r.get(6)?,
        lease_generation: r.get(7)?,
        artifact_digest: r.get(8)?,
        fuel_limit: r.get::<_, i64>(9)? as u64,
        memory_limit_bytes: r.get::<_, i64>(10)? as u64,
        logs: r.get(11)?,
        created_at: r.get(12)?,
        updated_at: r.get(13)?,
    })
}

fn validate_slug(slug: &str) -> Result<(), CloudError> {
    if slug.is_empty()
        || slug.len() > 64
        || !slug
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
    {
        return Err(CloudError::BadRequest(format!(
            "invalid slug '{slug}': must be 1..64 lowercase ASCII alphanumeric, '-', or '_'"
        )));
    }
    Ok(())
}
