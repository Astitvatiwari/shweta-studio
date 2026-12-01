-- READ-ONLY audit after migrations/grants. Run as authorized Neon auditor.
-- No credentials or customer records are queried.
SELECT rolname, rolcanlogin, rolinherit, rolsuper, rolcreatedb, rolcreaterole,
       rolreplication, rolbypassrls
FROM pg_roles
WHERE rolname IN ('shweta_prod_app', 'shweta_prod_migrator')
ORDER BY rolname;

-- Direct memberships touching either dedicated role; expected no rows.
SELECT member_role.rolname AS member_role, granted_role.rolname AS granted_role,
       m.admin_option
FROM pg_auth_members m
JOIN pg_roles member_role ON member_role.oid = m.member
JOIN pg_roles granted_role ON granted_role.oid = m.roleid
WHERE member_role.rolname IN ('shweta_prod_app', 'shweta_prod_migrator')
   OR granted_role.rolname IN ('shweta_prod_app', 'shweta_prod_migrator')
ORDER BY member_role, granted_role;

-- Direct and indirect membership closure for both roles; expected zero rows.
WITH RECURSIVE membership_paths(root_oid, granted_oid, depth, path) AS (
  SELECT root.oid, m.roleid, 1, ARRAY[root.oid, m.roleid]
  FROM pg_roles root JOIN pg_auth_members m ON m.member = root.oid
  WHERE root.rolname IN ('shweta_prod_app', 'shweta_prod_migrator')
  UNION ALL
  SELECT mp.root_oid, m.roleid, mp.depth + 1, mp.path || m.roleid
  FROM membership_paths mp JOIN pg_auth_members m ON m.member = mp.granted_oid
  WHERE NOT m.roleid = ANY(mp.path)
)
SELECT root.rolname AS member_role, granted.rolname AS granted_role, mp.depth
FROM membership_paths mp
JOIN pg_roles root ON root.oid = mp.root_oid
JOIN pg_roles granted ON granted.oid = mp.granted_oid
ORDER BY member_role, depth, granted_role;

-- Explicit membership and SET ROLE checks. PostgreSQL <16 uses MEMBER for SET.
SELECT pg_has_role('shweta_prod_app', 'shweta_prod_migrator', 'MEMBER') AS runtime_is_member,
       CASE WHEN current_setting('server_version_num')::integer >= 160000
         THEN pg_has_role('shweta_prod_app', 'shweta_prod_migrator', 'SET')
         ELSE pg_has_role('shweta_prod_app', 'shweta_prod_migrator', 'MEMBER')
       END AS runtime_can_set_role_to_migrator,
       pg_has_role('shweta_prod_app', 'shweta_prod_migrator', 'USAGE') AS runtime_inherits_migrator;

-- Owners; runtime must not own the database, public schema, or application objects.
SELECT 'database' AS object_type, d.datname AS object_name, pg_get_userbyid(d.datdba) AS owner
FROM pg_database d WHERE d.datname = current_database()
UNION ALL
SELECT 'schema', n.nspname, pg_get_userbyid(n.nspowner)
FROM pg_namespace n WHERE n.nspname = 'public'
UNION ALL
SELECT 'relation', n.nspname || '.' || c.relname, pg_get_userbyid(c.relowner)
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f','S')
ORDER BY object_type, object_name;

-- All objects owned by either production role, including routines and types.
-- Runtime ownership must be empty; migrator ownership must be limited to app objects.
SELECT owner_role.rolname AS owner_role, identified.object_type, identified.object_schema,
       identified.object_name, identified.object_identity
FROM pg_shdepend dependency
JOIN pg_roles owner_role ON owner_role.oid = dependency.refobjid
CROSS JOIN LATERAL pg_identify_object(dependency.classid, dependency.objid, dependency.objsubid)
  AS identified(object_type, object_schema, object_name, object_identity)
WHERE dependency.dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND dependency.refclassid = 'pg_authid'::regclass
  AND owner_role.rolname IN ('shweta_prod_app', 'shweta_prod_migrator')
  AND dependency.deptype = 'o'
ORDER BY owner_role, identified.object_schema, identified.object_name;

-- Effective database/schema privileges (including PUBLIC and memberships).
SELECT has_database_privilege('shweta_prod_app', current_database(), 'CONNECT') AS can_connect,
       has_database_privilege('shweta_prod_app', current_database(), 'CREATE') AS can_create_db_objects,
       has_database_privilege('shweta_prod_app', current_database(), 'TEMP') AS can_create_temp,
       has_schema_privilege('shweta_prod_app', 'public', 'USAGE') AS can_use_schema,
       has_schema_privilege('shweta_prod_app', 'public', 'CREATE') AS can_create_in_schema;

-- Effective database privileges for both roles; CREATE and TEMP must be false.
SELECT role_name,
       has_database_privilege(role_name, current_database(), 'CONNECT') AS can_connect,
       has_database_privilege(role_name, current_database(), 'CREATE') AS can_create_database_objects,
       has_database_privilege(role_name, current_database(), 'TEMP') AS can_create_temp
FROM (VALUES ('shweta_prod_app'), ('shweta_prod_migrator')) AS roles(role_name)
ORDER BY role_name;

-- Effective CREATE/USAGE across every non-system schema. Runtime CREATE must be false.
SELECT n.nspname AS schema_name,
       has_schema_privilege('shweta_prod_app', n.oid, 'USAGE') AS runtime_can_use,
       has_schema_privilege('shweta_prod_app', n.oid, 'CREATE') AS runtime_can_create,
       has_schema_privilege('shweta_prod_migrator', n.oid, 'USAGE') AS migrator_can_use,
       has_schema_privilege('shweta_prod_migrator', n.oid, 'CREATE') AS migrator_can_create
FROM pg_namespace n
WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
ORDER BY n.nspname;

-- Effective privileges on every non-system table/view, including DDL-related
-- table grants. Review any runtime privilege outside the application matrix.
SELECT n.nspname AS schema_name, c.relname AS object_name,
       has_table_privilege('shweta_prod_app', c.oid, 'SELECT') AS can_select,
       has_table_privilege('shweta_prod_app', c.oid, 'INSERT') AS can_insert,
       has_table_privilege('shweta_prod_app', c.oid, 'UPDATE') AS can_update,
       has_table_privilege('shweta_prod_app', c.oid, 'DELETE') AS can_delete,
       has_table_privilege('shweta_prod_app', c.oid, 'TRUNCATE') AS can_truncate,
       has_table_privilege('shweta_prod_app', c.oid, 'REFERENCES') AS can_reference,
       has_table_privilege('shweta_prod_app', c.oid, 'TRIGGER') AS can_create_trigger,
       CASE WHEN current_setting('server_version_num')::integer >= 170000
         THEN has_table_privilege('shweta_prod_app', c.oid, 'MAINTAIN')
         ELSE false
       END AS can_maintain
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r','p','v','m','f')
  AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
ORDER BY n.nspname, c.relname;

-- Expected: inventory/orders SELECT+INSERT+UPDATE; order_items/payment_events
-- SELECT+INSERT; schema_migrations no runtime rights.
SELECT 'inventory' AS table_name,
 has_table_privilege('shweta_prod_app','public.inventory','SELECT') AS can_select,
 has_table_privilege('shweta_prod_app','public.inventory','INSERT') AS can_insert,
 has_table_privilege('shweta_prod_app','public.inventory','UPDATE') AS can_update,
 has_table_privilege('shweta_prod_app','public.inventory','DELETE') AS can_delete,
 has_table_privilege('shweta_prod_app','public.inventory','TRUNCATE') AS can_truncate
UNION ALL SELECT 'orders',
 has_table_privilege('shweta_prod_app','public.orders','SELECT'),
 has_table_privilege('shweta_prod_app','public.orders','INSERT'),
 has_table_privilege('shweta_prod_app','public.orders','UPDATE'),
 has_table_privilege('shweta_prod_app','public.orders','DELETE'),
 has_table_privilege('shweta_prod_app','public.orders','TRUNCATE')
UNION ALL SELECT 'order_items',
 has_table_privilege('shweta_prod_app','public.order_items','SELECT'),
 has_table_privilege('shweta_prod_app','public.order_items','INSERT'),
 has_table_privilege('shweta_prod_app','public.order_items','UPDATE'),
 has_table_privilege('shweta_prod_app','public.order_items','DELETE'),
 has_table_privilege('shweta_prod_app','public.order_items','TRUNCATE')
UNION ALL SELECT 'payment_events',
 has_table_privilege('shweta_prod_app','public.payment_events','SELECT'),
 has_table_privilege('shweta_prod_app','public.payment_events','INSERT'),
 has_table_privilege('shweta_prod_app','public.payment_events','UPDATE'),
 has_table_privilege('shweta_prod_app','public.payment_events','DELETE'),
 has_table_privilege('shweta_prod_app','public.payment_events','TRUNCATE')
UNION ALL SELECT 'schema_migrations',
 has_table_privilege('shweta_prod_app','public.schema_migrations','SELECT'),
 has_table_privilege('shweta_prod_app','public.schema_migrations','INSERT'),
 has_table_privilege('shweta_prod_app','public.schema_migrations','UPDATE'),
 has_table_privilege('shweta_prod_app','public.schema_migrations','DELETE'),
 has_table_privilege('shweta_prod_app','public.schema_migrations','TRUNCATE')
ORDER BY table_name;

-- Initial schema has no sequences; expected zero rows.
SELECT c.relname AS sequence_name,
       has_sequence_privilege('shweta_prod_app',c.oid,'USAGE') AS can_use,
       has_sequence_privilege('shweta_prod_app',c.oid,'SELECT') AS can_select,
       has_sequence_privilege('shweta_prod_app',c.oid,'UPDATE') AS can_update
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND c.relkind = 'S' ORDER BY n.nspname, c.relname;

-- Effective default ACL grants for every creator in the global and public-schema
-- scopes. Review all rows for PUBLIC/runtime grants and membership-mediated access.
SELECT COALESCE(n.nspname, '<global>') AS target_schema,
       d.defaclobjtype, pg_get_userbyid(d.defaclrole) AS object_creator,
       CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END AS grantee,
       x.privilege_type
FROM pg_default_acl d
LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace
CROSS JOIN LATERAL aclexplode(d.defaclacl) x
WHERE d.defaclnamespace = 0 OR n.nspname = 'public'
ORDER BY target_schema, d.defaclobjtype, object_creator, grantee, x.privilege_type;