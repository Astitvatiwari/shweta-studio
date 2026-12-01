-- Run only after data reconciliation and explicit production approval, as an
-- authorized Neon administrator. No credentials/passwords are stored in SQL.
BEGIN;
-- Fail before role/privilege changes if an existing runtime role owns this
-- database, the application schema, or any object in the current database.
-- Ownership grants authority that GRANT/REVOKE statements cannot remove.
DO $runtime_ownership_guard$
DECLARE
  runtime_role_oid oid := (SELECT oid FROM pg_roles WHERE rolname = 'shweta_prod_app');
  current_database_oid oid := (SELECT oid FROM pg_database WHERE datname = current_database());
BEGIN
  IF runtime_role_oid IS NOT NULL THEN
    IF EXISTS (
      SELECT 1 FROM pg_database
      WHERE oid = current_database_oid AND datdba = runtime_role_oid
    ) THEN
      RAISE EXCEPTION 'Refusing production role provisioning: runtime role owns the database.';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_namespace
      WHERE nspname = 'public' AND nspowner = runtime_role_oid
    ) THEN
      RAISE EXCEPTION 'Refusing production role provisioning: runtime role owns the public application schema.';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_shdepend
      WHERE dbid = current_database_oid
        AND refclassid = 'pg_authid'::regclass
        AND refobjid = runtime_role_oid
        AND deptype = 'o'
    ) THEN
      RAISE EXCEPTION 'Refusing production role provisioning: runtime role owns database objects.';
    END IF;
  END IF;
END
$runtime_ownership_guard$;

DO $provision_roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'shweta_prod_migrator') THEN
    EXECUTE 'CREATE ROLE shweta_prod_migrator LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'shweta_prod_app') THEN
    EXECUTE 'CREATE ROLE shweta_prod_app LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS';
  END IF;
END
$provision_roles$;
ALTER ROLE shweta_prod_migrator LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE shweta_prod_app LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

-- Remove every direct membership from these dedicated roles. The read-only
-- verifier also reports indirect membership paths and SET ROLE capability.
DO $revoke_memberships$
DECLARE membership record;
BEGIN
  FOR membership IN
    SELECT member_role.rolname AS member_name, granted_role.rolname AS granted_name
    FROM pg_auth_members m
    JOIN pg_roles member_role ON member_role.oid = m.member
    JOIN pg_roles granted_role ON granted_role.oid = m.roleid
    WHERE member_role.rolname IN ('shweta_prod_app', 'shweta_prod_migrator')
       OR granted_role.rolname IN ('shweta_prod_app', 'shweta_prod_migrator')
  LOOP
    EXECUTE format('REVOKE %I FROM %I', membership.granted_name, membership.member_name);
  END LOOP;
END
$revoke_memberships$;

DO $database_privileges$
DECLARE database_name name := current_database();
BEGIN
  EXECUTE format('REVOKE CONNECT, CREATE, TEMPORARY ON DATABASE %I FROM PUBLIC', database_name);
  EXECUTE format('REVOKE CONNECT, CREATE, TEMPORARY ON DATABASE %I FROM shweta_prod_app, shweta_prod_migrator', database_name);
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO shweta_prod_app, shweta_prod_migrator', database_name);
END
$database_privileges$;

-- Migrator receives schema CREATE and owns objects it creates. Neither app role
-- is given database/schema ownership or database-level CREATE capability.
REVOKE ALL PRIVILEGES ON SCHEMA public FROM PUBLIC;
REVOKE ALL PRIVILEGES ON SCHEMA public FROM shweta_prod_app;
GRANT USAGE ON SCHEMA public TO shweta_prod_app;
GRANT USAGE, CREATE ON SCHEMA public TO shweta_prod_migrator;
COMMIT;