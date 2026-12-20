-- Additive opt-in rehearsal. No change to public release or SQLite job identity.
-- The registry's exclusive PostgreSQL session is a prerequisite for admission,
-- queue fairness and per-job sequence allocation. Not a multi-writer migration.
CREATE TABLE IF NOT EXISTS compile_jobs (
    id text PRIMARY KEY,
    org_id text NOT NULL REFERENCES orgs(id),
    project_id text NOT NULL REFERENCES projects(id),
    token_id text NOT NULL REFERENCES api_tokens(id),
    request_key text NOT NULL,
    source text NOT NULL CHECK (octet_length(source) BETWEEN 1 AND 65536),
    source_sha256 text NOT NULL,
    pins jsonb NOT NULL,
    status text NOT NULL CHECK (status IN ('queued','running','uploaded','succeeded','failed','cancelled')),
    generation integer NOT NULL DEFAULT 0 CHECK (generation BETWEEN 0 AND 3),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    error jsonb,
    UNIQUE (org_id,request_key)
);
CREATE TABLE IF NOT EXISTS compile_attempts (
    job text NOT NULL REFERENCES compile_jobs(id),
    generation integer NOT NULL,
    worker text NOT NULL,
    proof_hash text NOT NULL,
    slot text NOT NULL UNIQUE,
    started timestamptz NOT NULL DEFAULT clock_timestamp(),
    heartbeat timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires timestamptz NOT NULL DEFAULT clock_timestamp() + interval '9 seconds',
    digest text,
    ended timestamptz,
    stale_seen boolean NOT NULL DEFAULT false,
    PRIMARY KEY(job,generation)
);
CREATE UNIQUE INDEX IF NOT EXISTS compile_single_slot ON compile_attempts(worker) WHERE ended IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS compile_single_owner ON compile_attempts(job) WHERE ended IS NULL;
CREATE TABLE IF NOT EXISTS compile_events (
    job text NOT NULL REFERENCES compile_jobs(id),
    seq integer NOT NULL,
    generation integer NOT NULL,
    kind text NOT NULL,
    worker text,
    at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (job,seq)
);
-- One reservation per accepted operation. Only successful output consumes a unit.
CREATE TABLE IF NOT EXISTS compile_budget (
    job text PRIMARY KEY REFERENCES compile_jobs(id),
    units integer CHECK (units IN (0,1)),
    settled_at timestamptz,
    CHECK ((units IS NULL) = (settled_at IS NULL))
);
