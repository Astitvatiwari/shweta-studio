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
assert.doesNotMatch(sql, /PASSWORD\s+(?:'(?!:)|"[^:]|\$)|postgres(?:ql)?:\/\//i);
assert.equal((sql.match(/PASSWORD :'\w+_verifier'/g) || []).length, 2);

const database = 'shweta_studio_checkout_test';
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

const psqlEnv = {
  PATH: process.env.PATH,
  PGHOST: target.hostname,
  PGPORT: target.port || '5432',
  PGDATABASE: target.pathname.slice(1),
  PGUSER: provisioner,
  PGPASSWORD: provisionerPassword,
  PGSSLMODE: 'verify-full',
  PGSSLROOTCERT: caPath,
  PGCHANNELBINDING: 'require',
  PGCONNECT_TIMEOUT: '5',
  STAGING_PROVISION_HOST: target.hostname,
  STAGING_PROVISION_USER: provisioner,
  STAGING_PROVISION_APPLICATION_SCRAM: scramVerifier(applicationPassword),
  STAGING_PROVISION_MIGRATION_SCRAM: scramVerifier(migrationPassword),
  STAGING_TEST_DATABASE_IDENTITY: marker
};
function provision(overrides = {}) {
  return spawnSync(process.env.STAGING_PROVISION_TEST_PSQL || 'psql', ['-X', '-q', '-f', scriptPath], {
    encoding: 'utf8', env: { ...psqlEnv, ...overrides }, timeout: 30000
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
  STAGING_TEST_NETLIFY_SITE_URL: 'https://fixture-only.netlify.app',
  STAGING_TEST_NETLIFY_PROXY_SIGNING_SECRET: randomBytes(32).toString('hex'),
  RAZORPAY_KEY_ID: 'rzp_test_fixture',
  RAZORPAY_KEY_SECRET: 'synthetic-only',
  RAZORPAY_WEBHOOK_SECRET: 'synthetic-only'
};
for (const key of ['DATABASE_URL', 'MIGRATION_DATABASE_URL', 'STAGING_TEST_MIGRATION_URL', 'NETLIFY_SITE_URL',
  'NETLIFY_PROXY_SIGNING_SECRET', 'STOREFRONT_ORIGINS', 'DATABASE_PROVIDER', 'DATABASE_DRIVER']) delete fixtureEnv[key];
const migrationEnv = { ...fixtureEnv, STAGING_TEST_MIGRATION_URL: connectionUrl(migration, migrationPassword) };
const admin = new pg.Pool(postgresConnectionOptions(adminConnection));
let appPool, migrationPool, started = false;

function runNode(args, env, label) {
  const result = spawnSync(process.execPath, args, { env, encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, label + ': ' + (result.stderr || result.error?.code || '').replaceAll(marker, '[marker]'));
  return result.stdout;
}

try {
  assert.equal((await admin.query('SELECT 1 FROM pg_database WHERE datname=$1', [database])).rowCount, 0);
  assert.equal((await admin.query('SELECT 1 FROM pg_roles WHERE rolname=ANY($1)', [[provisioner, application, migration]])).rowCount, 0);
  await admin.query(`CREATE ROLE ${provisioner} LOGIN CREATEDB CREATEROLE PASSWORD '${provisionerPassword}'`);
  started = true;
  const wrongHost = provision({ STAGING_PROVISION_HOST: 'wrong.example.invalid' });
  assert.match(wrongHost.stderr || '', /preflight rejected the connection or inputs/);
  assert.equal((await admin.query('SELECT 1 FROM pg_database WHERE datname=$1', [database])).rowCount, 0);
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
    await admin.query(`DROP ROLE IF EXISTS ${application}, ${migration}, ${provisioner}`);
  }
  await admin.end();
}
