-- Staging-only psql script. Run separately from API startup, after approval.
-- Connect to the new project's existing maintenance database with the provisioner.
-- Set libpq to verify-full, system CA trust and required channel binding on Neon.
-- The two SCRAM variables are precomputed SCRAM-SHA-256 verifiers, not passwords.
-- Handle verifiers and the marker as secrets. Never enable SQL/statement echo.
\set ON_ERROR_STOP on
\set VERBOSITY terse
\set expected_host ''
\set expected_provisioner ''
\set expected_maintenance_db ''
\set migration_verifier ''
\set application_verifier ''
\set fixture_marker ''
\getenv expected_host STAGING_PROVISION_HOST
\getenv expected_provisioner STAGING_PROVISION_USER
\getenv expected_maintenance_db STAGING_PROVISION_MAINTENANCE_DB
\getenv migration_verifier STAGING_PROVISION_MIGRATION_SCRAM
\getenv application_verifier STAGING_PROVISION_APPLICATION_SCRAM
\getenv fixture_marker STAGING_TEST_DATABASE_IDENTITY

-- 1. Reconnect with explicit libpq verification before any mutation. Never
-- infer client TLS from pg_stat_ssl on Neon: its TLS terminates at the proxy.
-- Initial invocation must also use verify-full and required channel binding.
SELECT (:'HOST' = :'expected_host' AND :'expected_host' ~ '^[A-Za-z0-9.-]+$'
  AND :'PORT' ~ '^[0-9]{1,5}$'
  AND :'expected_provisioner' ~ '^[A-Za-z0-9_-]{1,63}$'
  AND :'expected_maintenance_db' ~ '^[A-Za-z0-9_-]{1,63}$'
  AND session_user = :'expected_provisioner' AND current_database() = :'expected_maintenance_db'
) AS reconnect_ok, (:'expected_host' ~* '\.neon\.tech$') AS neon_proxy \gset
\if :reconnect_ok
\else
DO $$ BEGIN RAISE EXCEPTION 'Staging provisioning preflight rejected the connection or inputs'; END $$;
\endif
SELECT format('postgresql://%s@%s:%s/%s?sslmode=verify-full&channel_binding=require&gssencmode=disable%s',
  :'expected_provisioner', :'expected_host', :'PORT', :'expected_maintenance_db',
  CASE WHEN :'neon_proxy'::boolean THEN '&sslrootcert=system' ELSE '' END) AS verified_conninfo \gset
\connect -reuse-previous=off :verified_conninfo
\unset verified_conninfo

-- Refuse an existing target or wrong connection before creating the database.
SELECT (:'HOST' = :'expected_host' AND :'expected_host' ~ '^[A-Za-z0-9.-]+$'
  AND session_user = :'expected_provisioner' AND current_user = session_user
  AND current_user NOT IN ('shweta_checkout_fixture_app', 'shweta_checkout_fixture_migration')
  AND current_database() = :'expected_maintenance_db'
  AND current_database() <> 'shweta_studio_checkout_test'
  AND (:'neon_proxy'::boolean OR EXISTS (SELECT 1 FROM pg_stat_ssl WHERE pid = pg_backend_pid() AND ssl))
  AND NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'shweta_studio_checkout_test')
  AND NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN ('shweta_checkout_fixture_app', 'shweta_checkout_fixture_migration'))
  AND :'fixture_marker' ~ '^[A-Za-z0-9_-]{32,128}$'
  AND :'application_verifier' <> :'migration_verifier'
  AND :'application_verifier' ~ '^SCRAM-SHA-256\$[1-9][0-9]*:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$'
  AND :'migration_verifier' ~ '^SCRAM-SHA-256\$[1-9][0-9]*:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$'
) AS approved_target \gset
\if :approved_target
\else
DO $$ BEGIN RAISE EXCEPTION 'Staging provisioning preflight rejected the connection or inputs'; END $$;
\endif

-- Close the initial PUBLIC CONNECT window. Every ACL statement targets the
-- newly created fixture database; the maintenance database ACL is untouched.
CREATE DATABASE shweta_studio_checkout_test TEMPLATE template0 ALLOW_CONNECTIONS false;
REVOKE ALL ON DATABASE shweta_studio_checkout_test FROM PUBLIC;
ALTER DATABASE shweta_studio_checkout_test ALLOW_CONNECTIONS true;

-- 2. Create and configure both SQL-managed logins without provider role memberships.
\connect -reuse-previous=on shweta_studio_checkout_test
SELECT (:'HOST' = :'expected_host'
  AND current_database() = 'shweta_studio_checkout_test'
  AND session_user = :'expected_provisioner' AND current_user = session_user
  AND (:'neon_proxy'::boolean OR EXISTS (SELECT 1 FROM pg_stat_ssl WHERE pid = pg_backend_pid() AND ssl))
  AND EXISTS (SELECT 1 FROM pg_database WHERE datname = current_database() AND datdba = current_user::regrole)
) AS approved_connection \gset
\if :approved_connection
\else
DO $$ BEGIN RAISE EXCEPTION 'Staging provisioning refused the database connection'; END $$;
\endif

BEGIN;
CREATE ROLE shweta_checkout_fixture_migration LOGIN NOINHERIT NOSUPERUSER NOCREATEDB
  NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD :'migration_verifier';
CREATE ROLE shweta_checkout_fixture_app LOGIN NOINHERIT NOSUPERUSER NOCREATEDB
  NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD :'application_verifier';
\unset migration_verifier
\unset application_verifier

-- 3. Scope privileges and ownership to this database.
GRANT CONNECT ON DATABASE shweta_studio_checkout_test
  TO shweta_checkout_fixture_migration, shweta_checkout_fixture_app;
ALTER ROLE shweta_checkout_fixture_migration IN DATABASE shweta_studio_checkout_test SET search_path TO public;
ALTER ROLE shweta_checkout_fixture_app IN DATABASE shweta_studio_checkout_test SET search_path TO public;

REVOKE ALL ON SCHEMA public FROM PUBLIC;
-- PostgreSQL requires the new schema owner to have CREATE on the database.
-- These temporary privileges exist only within this transaction.
GRANT CREATE ON DATABASE shweta_studio_checkout_test TO shweta_checkout_fixture_migration;
GRANT shweta_checkout_fixture_migration TO :"USER" WITH INHERIT FALSE, SET TRUE;
ALTER SCHEMA public OWNER TO shweta_checkout_fixture_migration;
REVOKE CREATE ON DATABASE shweta_studio_checkout_test FROM shweta_checkout_fixture_migration;
SET ROLE shweta_checkout_fixture_migration;
GRANT USAGE ON SCHEMA public TO shweta_checkout_fixture_app;
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES REVOKE USAGE ON TYPES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE ON TABLES TO shweta_checkout_fixture_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO shweta_checkout_fixture_app;
RESET ROLE;
-- Remove the temporary SET grant. A nonsuperuser creator can retain PostgreSQL's
-- bootstrap-granted ADMIN-only record; it confers no privileges on either login.
REVOKE shweta_checkout_fixture_migration FROM :"USER";

-- 4. Install the immutable identity marker under the provisioning identity.
CREATE SCHEMA shweta_fixture_meta;
REVOKE ALL ON SCHEMA shweta_fixture_meta FROM PUBLIC;
CREATE TABLE shweta_fixture_meta.database_identity (
  identity_key text PRIMARY KEY,
  identity_value text NOT NULL,
  initialized_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON shweta_fixture_meta.database_identity FROM PUBLIC;
INSERT INTO shweta_fixture_meta.database_identity (identity_key, identity_value)
  VALUES ('checkout_fixture_database', :'fixture_marker');
\unset fixture_marker
GRANT USAGE ON SCHEMA shweta_fixture_meta TO shweta_checkout_fixture_migration, shweta_checkout_fixture_app;
GRANT SELECT ON shweta_fixture_meta.database_identity TO shweta_checkout_fixture_migration, shweta_checkout_fixture_app;

-- BEGIN WORKER NONCE LEDGER
CREATE TABLE shweta_fixture_meta.worker_nonces (
  nonce text PRIMARY KEY CHECK (nonce ~ '^[0-9a-f]{64}$'),
  expires_at bigint NOT NULL
);
CREATE INDEX worker_nonces_expiry_idx ON shweta_fixture_meta.worker_nonces (expires_at);
REVOKE ALL ON shweta_fixture_meta.worker_nonces FROM PUBLIC;
-- Serialize short claims in this dedicated database. Expire only when the
-- timestamp can no longer be accepted. The cap fails closed under saturation.
CREATE FUNCTION shweta_fixture_meta.claim_worker_nonce(p_nonce text, p_timestamp bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $claim$
DECLARE
  now_seconds bigint;
BEGIN
  IF p_nonce IS NULL OR p_nonce !~ '^[0-9a-f]{64}$' OR p_timestamp IS NULL
      OR p_timestamp NOT BETWEEN 1000000000 AND 9999999999 THEN
    RETURN false;
  END IF;
  PERFORM pg_advisory_xact_lock(1937203201, 1);
  now_seconds := floor(extract(epoch FROM clock_timestamp()))::bigint;
  IF p_timestamp < now_seconds - 60 OR p_timestamp > now_seconds + 60 THEN
    RETURN false;
  END IF;
  DELETE FROM shweta_fixture_meta.worker_nonces WHERE expires_at < now_seconds;
  IF (SELECT count(*) FROM shweta_fixture_meta.worker_nonces) >= 4096 THEN
    RETURN false;
  END IF;
  INSERT INTO shweta_fixture_meta.worker_nonces(nonce, expires_at)
    VALUES (p_nonce, p_timestamp + 60)
    ON CONFLICT (nonce) DO NOTHING;
  RETURN FOUND;
END;
$claim$;
REVOKE ALL ON FUNCTION shweta_fixture_meta.claim_worker_nonce(text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION shweta_fixture_meta.claim_worker_nonce(text,bigint) TO shweta_checkout_fixture_app;
-- END WORKER NONCE LEDGER

-- 5. Reject elevated memberships and effective write/DDL privileges before commit.
DO $verify$
DECLARE
  application constant name := 'shweta_checkout_fixture_app';
  migration constant name := 'shweta_checkout_fixture_migration';
  role_name name;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'public' AND nspowner = migration::regrole)
     OR EXISTS (
       SELECT 1 FROM pg_auth_members
       WHERE member IN (application::regrole, migration::regrole)
          OR (roleid IN (application::regrole, migration::regrole) AND NOT (
            member = current_user::regrole AND admin_option AND NOT inherit_option AND NOT set_option
          ))
     ) THEN
    RAISE EXCEPTION 'Unexpected staging schema ownership or role membership';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'shweta_fixture_meta' AND c.relname = 'database_identity'
      AND n.nspowner = current_user::regrole AND c.relowner = current_user::regrole
  ) OR EXISTS (
    SELECT 1 FROM pg_database d
    CROSS JOIN LATERAL aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) acl
    WHERE d.datname = current_database() AND acl.grantee = 0
  ) THEN
    RAISE EXCEPTION 'Unexpected fixture marker ownership or PUBLIC database privileges';
  END IF;

  FOREACH role_name IN ARRAY ARRAY[application, migration] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name AND
         (NOT rolcanlogin OR rolinherit OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls))
       OR NOT has_database_privilege(role_name, current_database(), 'CONNECT')
       OR has_database_privilege(role_name, current_database(), 'CREATE,TEMP')
       OR has_schema_privilege(role_name, 'shweta_fixture_meta', 'CREATE')
       OR NOT has_table_privilege(role_name, 'shweta_fixture_meta.database_identity', 'SELECT')
       OR has_table_privilege(role_name, 'shweta_fixture_meta.database_identity',
          'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES') THEN
      RAISE EXCEPTION 'Unexpected effective staging role privileges';
    END IF;
  END LOOP;

  IF NOT has_schema_privilege(application, 'public', 'USAGE')
     OR has_schema_privilege(application, 'public', 'CREATE') THEN
    RAISE EXCEPTION 'Unexpected staging application schema privileges';
  END IF;
END
$verify$;
COMMIT;

-- 6. Separately from this script: run scripts/initialize-staging-test-db.js and
-- npm run db:migrate with the migration login, then remove its credential.
