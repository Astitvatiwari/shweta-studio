import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import pg from 'pg';
import { postgresConnectionOptions } from '../data/postgres-connection.js';
import { STAGING_CHECKOUT_FIXTURE_RENDER_SERVICE_NAME } from '../security/deployment-environment.js';
import { resolveStagingTestFixtureConfig, verifyStagingTestDatabaseIdentity } from '../data/staging-test-fixture.js';

const adminConnection = process.env.TEST_DATABASE_URL;
assert.ok(adminConnection, 'a disposable PostgreSQL URL is required');
const target = new URL(adminConnection);
assert.ok(process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(target.hostname) &&
  target.pathname.endsWith('_test') && !/prod/i.test(target.pathname),
'a CI-owned disposable loopback database is required');
const caPath = process.env.STAGING_PROVISION_TEST_CA_FILE;
assert.ok(caPath, 'the disposable PostgreSQL CA is required');
const scriptPath = fileURLToPath(new URL('../db/staging-checkout-provisioning.sql', import.meta.url));
const sql = await readFile(scriptPath, 'utf8');
assert.doesNotMatch(sql, /PASSWORD\s+(?:'(?!:)|"[^:]|\$)|postgres(?:ql)?:\/\/[^@\s'"]+:[^@\s'"]+@/i);
assert.match(sql, /sslmode=verify-full&channel_binding=require&gssencmode=disable/);
assert.match(sql, /sslrootcert=system/);
assert.equal((sql.match(/PASSWORD :'\w+_verifier'/g) || []).length, 2);

const database = 'shweta_studio_checkout_test';
const maintenance = 'shweta_checkout_maintenance_test';
const application = 'shweta_checkout_fixture_app';
const migration = 'shweta_checkout_fixture_migration';
const provisioner = 'shweta_checkout_fixture_provision';
const applicationPassword = randomBytes(24).toString('hex');
const migrationPassword = randomBytes(24).toString('hex');
const provisionerPassword = randomBytes(24).toString('hex');
const marker = randomBytes(24).toString('hex');

function scramVerifier(password) {
  const salt = randomBytes(16);
  const iterations = 4096;
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const key = name => createHmac('sha256', salted).update(name).digest();
  const stored = createHash('sha256').update(key('Client Key')).digest('base64');
  return 'SCRAM-SHA-256$' + iterations + ':' + salt.toString('base64') + '$' +
    stored + ':' + key('Server Key').toString('base64');
}

function connectionUrl(login, password, databaseName = database) {
  const url = new URL(target);
  url.username = login;
  url.password = password;
  url.pathname = '/' + databaseName;
  return url.toString();
}

const neonAlias = process.env.STAGING_PROVISION_TEST_NEON_ALIAS;
if (neonAlias) {
  assert.equal(neonAlias, 'phase6-main.neon.tech');
  assert.equal(target.hostname, '127.0.0.1');
  assert.equal(target.port, '5433');
}
const provisionHost = neonAlias || target.hostname;
const psqlEnv = {
  PATH: process.env.PATH,
  PGHOST: provisionHost,
  ...(neonAlias ? { PGHOSTADDR: '127.0.0.1', SSL_CERT_FILE: caPath } : {}),
  PGPORT: target.port || '5432',
  PGDATABASE: maintenance,
  PGUSER: provisioner,
  PGPASSWORD: provisionerPassword,
  PGSSLMODE: 'verify-full',
  PGSSLROOTCERT: caPath,
  PGCHANNELBINDING: 'require',
  PGCONNECT_TIMEOUT: '5',
  STAGING_PROVISION_HOST: provisionHost,
  STAGING_PROVISION_USER: provisioner,
  STAGING_PROVISION_MAINTENANCE_DB: maintenance,
  STAGING_PROVISION_APPLICATION_SCRAM: scramVerifier(applicationPassword),
  STAGING_PROVISION_MIGRATION_SCRAM: scramVerifier(migrationPassword),
  STAGING_TEST_DATABASE_IDENTITY: marker
};
function provision(overrides = {}, input) {
  return spawnSync(process.env.STAGING_PROVISION_TEST_PSQL || 'psql', ['-X', '-w', '-q', '-f', input ? '-' : scriptPath], {
    encoding: 'utf8', env: { ...psqlEnv, ...overrides }, timeout: 30000, input
  });
}
const fixtureEnv = {
  ...process.env,
  NODE_ENV: 'production',
  RENDER: 'true',
  RENDER_SERVICE_NAME: STAGING_CHECKOUT_FIXTURE_RENDER_SERVICE_NAME,
  SHWETA_DEPLOYMENT_ENV: 'staging',
  STORAGE_BACKEND: 'postgres',
  SHWETA_RUNTIME_MODE: 'staging-fixture',
  SHWETA_STAGING_TEST_FIXTURE: 'enabled',
  STAGING_TEST_ROLE_MODE: 'separate',
  STAGING_TEST_DATABASE_URL: connectionUrl(application, applicationPassword),
  STAGING_TEST_DATABASE_HOST: target.hostname,
  STAGING_TEST_DATABASE_NAME: database,
  STAGING_TEST_DATABASE_USER: application,
  STAGING_TEST_DATABASE_IDENTITY: marker,
  STAGING_TEST_MIGRATION_USER: migration,
  STAGING_TEST_CLOUDFLARE_WORKER_AUDIENCE: 'shweta-studio-checkout-fixture',
  STAGING_TEST_CLOUDFLARE_PROXY_SIGNING_SECRET: randomBytes(32).toString('hex'),
  RAZORPAY_KEY_ID: 'rzp_test_fixture',
  RAZORPAY_KEY_SECRET: 'synthetic-only',
  RAZORPAY_WEBHOOK_SECRET: 'synthetic-only'
};
for (const key of ['DATABASE_URL', 'MIGRATION_DATABASE_URL', 'STAGING_TEST_MIGRATION_URL', 'NETLIFY_SITE_URL',
  'NETLIFY_PROXY_SIGNING_SECRET', 'STOREFRONT_ORIGINS', 'DATABASE_PROVIDER', 'DATABASE_DRIVER']) delete fixtureEnv[key];
const migrationEnv = { ...fixtureEnv, STAGING_TEST_MIGRATION_URL: connectionUrl(migration, migrationPassword) };
const admin = new pg.Pool(postgresConnectionOptions(adminConnection));
let appPool, migrationPool, started = false, maintenanceCreated = false;

function runNode(args, env, label) {
  const result = spawnSync(process.execPath, args, { env, encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, label + ': ' + (result.stderr || result.error?.code || '').replaceAll(marker, '[marker]'));
  return result.stdout;
}

try {
  assert.equal((await admin.query('SELECT 1 FROM pg_database WHERE datname=ANY($1)', [[database, maintenance]])).rowCount, 0);
  assert.equal((await admin.query('SELECT 1 FROM pg_roles WHERE rolname=ANY($1)', [[provisioner, application, migration]])).rowCount, 0);
  await admin.query(`CREATE ROLE ${provisioner} LOGIN CREATEDB CREATEROLE PASSWORD '${provisionerPassword}'`);
  started = true;
  await admin.query(`CREATE DATABASE ${maintenance} OWNER ${provisioner} TEMPLATE template0`);
  maintenanceCreated = true;
  const maintenanceOwner = new pg.Client(postgresConnectionOptions(connectionUrl(provisioner, provisionerPassword, maintenance)));
  await maintenanceOwner.connect();
  try {
    await maintenanceOwner.query('CREATE TABLE public.protected_fixture_data (id integer PRIMARY KEY)');
    await maintenanceOwner.query('INSERT INTO public.protected_fixture_data VALUES (1)');
  } finally {
    await maintenanceOwner.end();
  }
  const readDatabaseAcl = async (name) => (await admin.query(
    'SELECT datacl, datallowconn FROM pg_database WHERE datname=$1', [name]
  )).rows[0];
  const maintenanceAcl = await readDatabaseAcl(maintenance);
  // Wrong CA and (on the Neon-shaped loopback test peer) wrong host must
  // fail before the script is permitted to create anything.
  const wrongCa = process.env.STAGING_PROVISION_TEST_WRONG_CA_FILE;
  if (wrongCa) {
    const denied = provision({ PGSSLROOTCERT: wrongCa, SSL_CERT_FILE: wrongCa });
    assert.notEqual(denied.status, 0);
    assert.match(denied.stderr || '', /certificate|SSL error/i);
    assert.equal(await readDatabaseAcl(database), undefined);
  }
  if (neonAlias) {
    const denied = provision({ PGHOST: 'phase6-wrong-host.neon.tech', STAGING_PROVISION_HOST: 'phase6-wrong-host.neon.tech' });
    assert.notEqual(denied.status, 0);
    assert.match(denied.stderr || '', /certificate|does not match/i);
    assert.equal(await readDatabaseAcl(database), undefined);
  }
  for (const wrongTarget of [
    { STAGING_PROVISION_HOST: 'wrong.example.invalid' },
    { STAGING_PROVISION_MAINTENANCE_DB: 'wrong_maintenance_test' },
    { STAGING_PROVISION_USER: 'wrong_provisioner' }
  ]) {
    const refused = provision(wrongTarget);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr || '', /preflight rejected the connection or inputs/);
    assert.equal(await readDatabaseAcl(database), undefined);
  }

  // Rehearse a provider refusal and a failure after the transactional work.
  await admin.query(`ALTER ROLE ${provisioner} NOCREATEROLE`);
  const denied = provision();
  assert.notEqual(denied.status, 0);
  assert.match(denied.stderr || '', /permission denied to create role/);
  await admin.query(`ALTER ROLE ${provisioner} CREATEROLE`);
  const assertRolledBack = async () => {
    assert.ok(await readDatabaseAcl(database), 'CREATE DATABASE is outside the provisioning transaction');
    assert.equal((await admin.query('SELECT 1 FROM pg_roles WHERE rolname=ANY($1)', [[application, migration]])).rowCount, 0);
    const leftBehind = new pg.Client(postgresConnectionOptions(connectionUrl(provisioner, provisionerPassword)));
    await leftBehind.connect();
    try {
      const { rows: [state] } = await leftBehind.query(`SELECT
        to_regnamespace('shweta_fixture_meta') AS marker_schema,
        (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname='public') AS public_owner,
        (SELECT count(*)::int FROM pg_default_acl) AS default_acl_count`);
      assert.deepEqual(state, { marker_schema: null, public_owner: 'pg_database_owner', default_acl_count: 0 });
    } finally {
      await leftBehind.end();
    }
    assert.match(provision().stderr || '', /preflight rejected the connection or inputs/);
    assert.deepEqual(await readDatabaseAcl(maintenance), maintenanceAcl);
    // Cleanup here is deliberately limited to the disposable CI database.
    await admin.query(`DROP DATABASE ${database}`);
  };
  await assertRolledBack();
  const injectedFailure = sql.replace('COMMIT;', () => "DO $$ BEGIN RAISE EXCEPTION 'fixture rollback probe'; END $$;\nCOMMIT;");
  assert.notEqual(injectedFailure, sql);
  const failedTransaction = provision({}, injectedFailure);
  assert.notEqual(failedTransaction.status, 0);
  assert.match(failedTransaction.stderr || '', /fixture rollback probe/);
  await assertRolledBack();
  console.log('Provisioning rollback: roles, schema and default grants rolled back; existing database refused on retry.');
  const result = provision();
  assert.equal(result.status, 0, 'standalone SQL: ' + (result.stderr || result.error?.code || '')
    .replace(/SCRAM-SHA-256\$[^'\s]+/g, '[verifier]').replaceAll(marker, '[marker]'));
  assert.match(provision().stderr || '', /preflight rejected the connection or inputs/);
  assert.equal((await admin.query('SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname=$1', [database])).rows[0].owner, provisioner);

  const appConfig = resolveStagingTestFixtureConfig(fixtureEnv);
  const migrationConfig = resolveStagingTestFixtureConfig(migrationEnv, { purpose: 'migration' });
  assert.equal(appConfig.infrastructureOnly, true);
  assert.equal(appConfig.databaseUser, application);
  assert.equal(migrationConfig.databaseUser, migration);
  assert.throws(() => resolveStagingTestFixtureConfig(migrationEnv), /absent at runtime/);
  appPool = new pg.Pool(postgresConnectionOptions(appConfig.databaseUrl));
  migrationPool = new pg.Pool(postgresConnectionOptions(migrationConfig.databaseUrl));
  await verifyStagingTestDatabaseIdentity(appPool.query.bind(appPool), appConfig);
  await verifyStagingTestDatabaseIdentity(migrationPool.query.bind(migrationPool), migrationConfig);
  assert.deepEqual(await readDatabaseAcl(maintenance), maintenanceAcl, 'provisioning must not alter maintenance ACLs');
  const targetSession = await appPool.connect();
  try {
    assert.deepEqual((await targetSession.query('SELECT current_database() AS database, current_user AS role')).rows[0],
      { database, role: application });
    const wrongIdentity = { ...appConfig, identity: randomBytes(24).toString('hex') };
    await assert.rejects(verifyStagingTestDatabaseIdentity(targetSession.query.bind(targetSession), wrongIdentity),
      /does not contain the expected fixture identity marker/);
    assert.equal((await targetSession.query('SELECT 1')).rowCount, 1, 'identity rejection did not deny the connection');
    runNode(['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import server, { startServer } from './server.js';
      import { closeStore } from './data/inventory-store.js';
      try {
        await assert.rejects(startServer(0), /does not contain the expected fixture identity marker/);
        assert.equal(server.listening, false);
      } finally {
        await closeStore();
      }
    `], { ...fixtureEnv, STAGING_TEST_DATABASE_IDENTITY: wrongIdentity.identity }, 'wrong-marker startup');
  } finally {
    targetSession.release();
  }

  console.log('Intended database: application session established; incorrect marker rejected before HTTP startup.');

  for (const pool of [appPool, migrationPool]) {
    const { rows } = await pool.query(`SELECT r.rolname
      FROM pg_roles r WHERE r.rolname IN ('neon_superuser', 'pg_read_all_data', 'pg_write_all_data')
      AND pg_has_role(current_user, r.oid, 'MEMBER')`);
    assert.deepEqual(rows, []);
    const memberships = await pool.query('SELECT 1 FROM pg_auth_members WHERE member=current_user::regrole');
    assert.equal(memberships.rowCount, 0);
  }

  const maintenanceAppOptions = postgresConnectionOptions(connectionUrl(application, applicationPassword, maintenance));
  const maintenanceApp = new pg.Client(maintenanceAppOptions);
  await maintenanceApp.connect();
  try {
    assert.deepEqual((await maintenanceApp.query('SELECT current_database() AS database, current_user AS role')).rows[0],
      { database: maintenance, role: application });
    await assert.rejects(verifyStagingTestDatabaseIdentity(maintenanceApp.query.bind(maintenanceApp), appConfig),
      /does not match the dedicated fixture database/);
    const { rows: [privileges] } = await maintenanceApp.query(`SELECT
      EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND c.relowner=current_user::regrole) AS owns_objects,
      has_schema_privilege(current_user, 'public', 'CREATE') AS can_create,
      EXISTS (SELECT 1 FROM pg_auth_members WHERE member=current_user::regrole) AS has_memberships`);
    assert.deepEqual(privileges, { owns_objects: false, can_create: false, has_memberships: false });
    for (const statement of [
      'CREATE TABLE public.unauthorized (id int)',
      'SELECT * FROM public.protected_fixture_data',
      'INSERT INTO public.protected_fixture_data VALUES (2)',
      'UPDATE public.protected_fixture_data SET id=2',
      'DELETE FROM public.protected_fixture_data',
      'TRUNCATE public.protected_fixture_data'
    ]) await assert.rejects(maintenanceApp.query(statement), { code: '42501' });
  } finally {
    await maintenanceApp.end();
  }
  console.log('Maintenance model with PUBLIC CONNECT: session established; identity, DDL and protected DML rejected.');

  // In the test-owned maintenance model only, prove role-specific REVOKE cannot
  // override PUBLIC, then close PUBLIC CONNECT to exercise server SQLSTATE.
  await admin.query(`REVOKE CONNECT ON DATABASE ${maintenance} FROM ${application}`);
  const stillAllowed = new pg.Client(maintenanceAppOptions);
  try {
    await stillAllowed.connect();
    assert.equal((await stillAllowed.query('SELECT current_database() AS database')).rows[0].database, maintenance);
  } finally {
    await stillAllowed.end();
  }
  await admin.query(`REVOKE CONNECT ON DATABASE ${maintenance} FROM PUBLIC`);
  const deniedSession = new pg.Client(maintenanceAppOptions);
  try {
    await assert.rejects(deniedSession.connect(), error =>
      error.code === '42501' && error.severity === 'FATAL' && /permission denied for database/.test(error.message));
  } finally {
    await deniedSession.end();
  }
  console.log('Maintenance model without PUBLIC CONNECT: session denied at connection time (SQLSTATE 42501).');

  runNode(['scripts/initialize-staging-test-db.js'], migrationEnv, 'fixture initializer');
  runNode(['scripts/db-migrate.js'], migrationEnv, 'fixture migrations');
  runNode(['scripts/db-migrate.js'], migrationEnv, 'fixture migrations repeat');
  for (const migrationName of ['001_initial_schema.sql', '002_refund_required_payment_status.sql']) {
    assert.equal((await appPool.query('SELECT 1 FROM schema_migrations WHERE version=$1', [migrationName])).rowCount, 1);
  }
  for (const command of [
    'CREATE TABLE public.forbidden(id int)',
    'CREATE SCHEMA forbidden',
    'CREATE TEMP TABLE forbidden(id int)',
    'ALTER TABLE inventory ADD COLUMN forbidden int',
    'UPDATE shweta_fixture_meta.database_identity SET identity_value = \'forbidden\'',
    "DELETE FROM shweta_fixture_meta.database_identity",
    "UPDATE schema_migrations SET version = 'forbidden'"
  ]) {
    await assert.rejects(appPool.query(command), { code: '42501' });
  }
  await assert.rejects(migrationPool.query("UPDATE shweta_fixture_meta.database_identity SET identity_value = 'forbidden'"),
    { code: '42501' });
  await migrationPool.query('CREATE TABLE public.staging_grant_probe(id int PRIMARY KEY)');
  await appPool.query('INSERT INTO public.staging_grant_probe VALUES (1)');
  await appPool.query('UPDATE public.staging_grant_probe SET id=2');
  assert.equal((await appPool.query('SELECT id FROM public.staging_grant_probe')).rows[0].id, 2);
  await assert.rejects(appPool.query('DELETE FROM public.staging_grant_probe'), { code: '42501' });
  await migrationPool.query('DROP TABLE public.staging_grant_probe');
  await migrationPool.query('CREATE FUNCTION public.staging_grant_probe() RETURNS int LANGUAGE SQL AS $$ SELECT 1 $$');
  await assert.rejects(appPool.query('SELECT public.staging_grant_probe()'), { code: '42501' });
  await migrationPool.query('DROP FUNCTION public.staging_grant_probe()');

  const smoke = runNode(['--input-type=module', '-e', `
    import { verifyStagingSmokeHttp } from './tests/staging-smoke-http.js';
    import { startServer } from './server.js';
    import { closeStore } from './data/inventory-store.js';
    globalThis.fetch = new Proxy(globalThis.fetch, {
      apply(fetch, receiver, [url, ...args]) {
        if (new URL(url).hostname !== '127.0.0.1') throw new Error('Unexpected outbound HTTP');
        return Reflect.apply(fetch, receiver, [url, ...args]);
      }
    });
    const server = await startServer(0);
    try {
      await verifyStagingSmokeHttp('http://127.0.0.1:' + server.address().port, process.env);
    } finally {
      await new Promise(resolve => server.close(resolve));
      await closeStore();
    }
  `], fixtureEnv, 'staging HTTP smoke test');
  assert.match(smoke, /rejects direct and signed payment requests/);
  for (const table of ['orders', 'payment_events']) {
    assert.equal((await appPool.query(`SELECT count(*)::int AS count FROM ${table}`)).rows[0].count, 0);
  }
  console.log('Standalone staging SQL, role separation, grants, migrations and signed payment-isolation checks passed.');
} finally {
  await appPool?.end();
  await migrationPool?.end();
  if (started) {
    await admin.query(`DROP DATABASE IF EXISTS ${database}`);
    if (maintenanceCreated) await admin.query(`DROP DATABASE ${maintenance}`);
    await admin.query(`DROP ROLE IF EXISTS ${application}, ${migration}, ${provisioner}`);
  }
  await admin.end();
}
