-- Preserve each existing catalog entry. A CAS digest may back many releases.
CREATE UNIQUE INDEX projects_owner ON projects(org_id, id, visibility);
CREATE TABLE releases (
    digest TEXT NOT NULL,
    org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL,
    name TEXT NOT NULL,
    version TEXT NOT NULL,
    wit_world TEXT NOT NULL,
    wit_source TEXT NOT NULL DEFAULT '',
    requested_capabilities_json TEXT NOT NULL,
    visibility TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    forked_from_digest TEXT,
    provenance_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    release_id TEXT NOT NULL PRIMARY KEY,
    forked_from_release_id TEXT,
    FOREIGN KEY (org_id, project_id, visibility) REFERENCES projects(org_id, id, visibility) ON DELETE CASCADE
);
INSERT INTO releases SELECT *, lower(hex(randomblob(16))), NULL FROM components ORDER BY rowid;
DROP TABLE components;
ALTER TABLE releases RENAME TO components;
CREATE INDEX idx_components_digest ON components(digest);
CREATE INDEX idx_components_project ON components(project_id);
CREATE INDEX idx_components_org ON components(org_id);
PRAGMA user_version = 2;
