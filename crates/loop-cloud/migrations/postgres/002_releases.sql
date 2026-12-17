-- Only empty or newly initialized schemas can be bound to a bucket automatically.
-- A digest identifies bytes, not a publication.
ALTER TABLE components DROP CONSTRAINT components_pkey;
ALTER TABLE components ADD COLUMN release_order BIGSERIAL UNIQUE;
ALTER TABLE components ADD COLUMN release_id TEXT PRIMARY KEY;
ALTER TABLE components ADD COLUMN forked_from_release_id TEXT;
ALTER TABLE projects ADD CONSTRAINT tenant_project UNIQUE (org_id, id, visibility);
ALTER TABLE components ADD CONSTRAINT release_project
  FOREIGN KEY (org_id, project_id, visibility) REFERENCES projects (org_id, id, visibility);
CREATE INDEX idx_components_org_order ON components(org_id, release_order);
