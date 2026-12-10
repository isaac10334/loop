-- Loop Cloud PostgreSQL schema (v0.1, down migration)
DROP TABLE IF EXISTS audit_events;
DROP TABLE IF EXISTS webhook_deliveries;
DROP TABLE IF EXISTS build_jobs;
DROP TABLE IF EXISTS truth_events;
DROP TABLE IF EXISTS components;
DROP TABLE IF EXISTS api_tokens;
DROP TABLE IF EXISTS projects;
DROP TABLE IF EXISTS orgs;
