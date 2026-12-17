-- v2 cannot prove input identity, attempt ownership or an expiry. Keep the
-- original key reserved for inspection. Never replay a possibly published job.
ALTER TABLE build_jobs ADD COLUMN request_hash TEXT;
ALTER TABLE build_jobs ADD COLUMN attempt TEXT;
ALTER TABLE build_jobs ADD COLUMN expires_ms INTEGER;
UPDATE build_jobs SET status='failed', lease_generation=lease_generation+1,
    updated_at=unixepoch(), logs=logs || char(10) || '[migration] unknown outcome; inspect catalog before retry'
    WHERE status IN ('queued','running');
PRAGMA user_version = 3;
