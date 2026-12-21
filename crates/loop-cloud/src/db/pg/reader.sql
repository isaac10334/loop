-- Startup guard for a dedicated public-schema Registry, not an ACL audit of
-- arbitrary databases. The operator still verifies policy predicates and S3.
WITH relations AS (
    SELECT c.oid, c.relname, c.relkind, c.relowner
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f','S')
)
SELECT current_user = session_user
    AND current_setting('transaction_read_only') = 'on'
    AND EXISTS (
        SELECT FROM pg_catalog.pg_roles r WHERE r.rolname = current_user
          AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
          AND NOT EXISTS (SELECT FROM pg_catalog.pg_auth_members WHERE member = r.oid)
    )
    AND NOT has_database_privilege(current_database(), 'CREATE,TEMPORARY')
    AND NOT has_schema_privilege('public', 'CREATE')
    AND NOT EXISTS (
        SELECT FROM relations c WHERE pg_get_userbyid(c.relowner) = current_user OR
        CASE WHEN c.relkind = 'S' THEN has_sequence_privilege(c.oid, 'USAGE,SELECT,UPDATE')
        ELSE has_table_privilege(c.oid, 'DELETE,TRUNCATE,TRIGGER')
          OR has_any_column_privilege(c.oid, 'INSERT,UPDATE,REFERENCES')
          OR has_table_privilege(c.oid, 'SELECT WITH GRANT OPTION')
        END
    )
    AND NOT EXISTS (
        SELECT FROM relations c JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
        WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind <> 'S'
          AND (has_column_privilege(c.oid, a.attnum, 'SELECT WITH GRANT OPTION') OR
               (has_column_privilege(c.oid, a.attnum, 'SELECT') AND CASE c.relname
                 WHEN 'projects' THEN a.attname NOT IN ('id','org_id','slug','visibility')
                 WHEN 'orgs' THEN a.attname NOT IN ('id','slug')
                 WHEN 'loop_registry_schema' THEN a.attname NOT IN ('singleton','version','cas')
                 WHEN 'components' THEN a.attname NOT IN (
                     'release_id','forked_from_release_id','digest','org_id','project_id','name',
                     'version','wit_world','wit_source','requested_capabilities_json','visibility',
                     'size_bytes','forked_from_digest','provenance_json','created_at','release_order')
                 ELSE true END))
    )
    AND (SELECT count(*) = 3 FROM relations c
         WHERE c.relname IN ('projects','orgs','components') AND c.relkind = 'r'
           AND row_security_active(c.oid));
