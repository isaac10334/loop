-- One-time setup on a new, dedicated PostgreSQL cluster after writer bootstrap.
-- Not a migration. Review the database-wide PUBLIC changes in README.md first.
BEGIN;
SET LOCAL search_path = pg_catalog;
SET LOCAL lock_timeout = '3s';
DO $$
BEGIN
    IF current_setting('loop.reader_database', true) IS DISTINCT FROM current_database() THEN
        RAISE EXCEPTION 'expected dedicated database name not set or mismatched';
    END IF;
    IF NOT EXISTS (SELECT FROM public.loop_registry_schema WHERE singleton AND version IN (2, 3)) THEN
        RAISE EXCEPTION 'expected a bootstrapped v2 or v3 registry';
    END IF;
    IF EXISTS (
        SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
          AND (c.relrowsecurity OR c.relforcerowsecurity)
    ) THEN
        RAISE EXCEPTION 'expected a fresh registry without row security';
    END IF;
    IF EXISTS (SELECT FROM pg_policies WHERE schemaname = 'public'
               AND tablename IN ('projects', 'components', 'orgs')) THEN
        RAISE EXCEPTION 'review existing policies instead of combining them';
    END IF;
    EXECUTE format('REVOKE CREATE, TEMPORARY ON DATABASE %I FROM PUBLIC', current_database());
END $$;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
-- No password or login here. Never reuse an existing role with unknown grants.
CREATE ROLE loop_reader NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
DO $$
BEGIN
    IF EXISTS (
        SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND (
            has_any_column_privilege('loop_reader', c.oid, 'SELECT,INSERT,UPDATE,REFERENCES') OR
            has_table_privilege('loop_reader', c.oid, 'DELETE,TRUNCATE,TRIGGER')
        )
    ) THEN
        RAISE EXCEPTION 'unexpected inherited reader privileges';
    END IF;
END $$;
GRANT USAGE ON SCHEMA public TO loop_reader;
GRANT SELECT (singleton, version, cas) ON public.loop_registry_schema TO loop_reader;
GRANT SELECT (id, org_id, slug, visibility) ON public.projects TO loop_reader;
GRANT SELECT (id, slug) ON public.orgs TO loop_reader;
GRANT SELECT (release_id, forked_from_release_id, digest, org_id, project_id, name, version,
              wit_world, wit_source, requested_capabilities_json, visibility, size_bytes,
              forked_from_digest, provenance_json, created_at, release_order)
    ON public.components TO loop_reader;
ALTER TABLE public.projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.components ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orgs ENABLE ROW LEVEL SECURITY;
CREATE POLICY reader_projects ON public.projects FOR SELECT TO loop_reader
    USING (visibility = 'public');
CREATE POLICY reader_releases ON public.components FOR SELECT TO loop_reader
    USING (visibility = 'public');
CREATE POLICY reader_orgs ON public.orgs FOR SELECT TO loop_reader
    USING (EXISTS (SELECT FROM public.projects p WHERE p.org_id = orgs.id));
COMMIT;
