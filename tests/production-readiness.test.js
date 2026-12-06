import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import artworks from '../artworks.js';
import { catalogRecord } from '../data/catalog-record.js';
import { calculatePreparationTime } from '../data/inventory-file-store.js';
import { assertProductionCheckoutConfiguration } from '../payments/razorpay-gateway.js';
import {
  PRODUCTION_RENDER_SERVICE_NAME,
  resolveDeploymentEnvironment,
  VERIFIED_STAGING_SERVICE_NAMES
} from '../security/deployment-environment.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const production = {
  NODE_ENV: 'production', SHWETA_DEPLOYMENT_ENV: 'production', STORAGE_BACKEND: 'postgres',
  DATABASE_PROVIDER: 'neon', DATABASE_DRIVER: 'pg-native',
  DATABASE_URL: 'postgres://synthetic_runtime:synthetic@localhost/shweta_production_test',
  RAZORPAY_KEY_ID: 'rzp_live_syntheticguardtest',
  RAZORPAY_KEY_SECRET: 'synthetic_api_secret_for_local_test',
  RAZORPAY_WEBHOOK_SECRET: 'synthetic_webhook_secret_for_local_test',
  ALLOW_DEMO_CHECKOUT: 'false'
};
assert.equal(resolveDeploymentEnvironment(production), 'production');
assert.equal(assertProductionCheckoutConfiguration(production), true);
assert.equal(resolveDeploymentEnvironment({
  ...production, RENDER: 'true', RENDER_SERVICE_NAME: PRODUCTION_RENDER_SERVICE_NAME
}), 'production');

for (const invalid of [
  { ...production, RAZORPAY_KEY_ID: 'rzp_test_syntheticguardtest' },
  { ...production, RAZORPAY_KEY_ID: '' },
  { ...production, RAZORPAY_KEY_SECRET: '' },
  { ...production, RAZORPAY_WEBHOOK_SECRET: '' },
  { ...production, ALLOW_DEMO_CHECKOUT: 'true' },
  { ...production, STORAGE_BACKEND: 'json' },
  { ...production, DATABASE_PROVIDER: undefined },
  { ...production, DATABASE_PROVIDER: 'render' },
  { ...production, DATABASE_DRIVER: undefined },
  { ...production, DATABASE_DRIVER: 'node-postgres' },
  { ...production, DATABASE_URL: '' },
  { ...production, MIGRATION_DATABASE_URL: 'synthetic-migrator-url' },
  { ...production, SHWETA_RUNTIME_MODE: 'staging-fixture' },
  { ...production, SHWETA_STAGING_TEST_FIXTURE: 'enabled' }
]) assert.throws(() => assertProductionCheckoutConfiguration(invalid),
  /Production startup configuration is invalid/);
assert.throws(() => assertProductionCheckoutConfiguration({
  ...production, DATABASE_PROVIDER: 'render',
  DATABASE_URL: 'postgres://synthetic_sensitive_user:synthetic_sensitive_password@db.example.invalid/hidden'
}), error => !error.message.includes('synthetic_sensitive_password') && !error.message.includes('postgres://'),
'production provider errors never include connection credentials or URLs');
assert.equal(assertProductionCheckoutConfiguration({ NODE_ENV: 'test' }), true,
  'test configuration does not require production-only database driver settings');

for (const invalid of [
  { NODE_ENV: 'production', RENDER: 'false' },
  { ...production, SHWETA_DEPLOYMENT_ENV: 'prod' },
  { ...production, NODE_ENV: 'development' }
]) assert.throws(() => resolveDeploymentEnvironment(invalid),
  /Deployment environment configuration is invalid/);

const prodRender = {
  NODE_ENV: 'production', RENDER: 'true', RENDER_SERVICE_NAME: PRODUCTION_RENDER_SERVICE_NAME
};
for (const invalid of [
  prodRender,
  { ...prodRender, SHWETA_DEPLOYMENT_ENV: 'staging' },
  { ...prodRender, NODE_ENV: 'staging', SHWETA_DEPLOYMENT_ENV: 'production' }
]) assert.throws(() => resolveDeploymentEnvironment(invalid),
  /Deployment environment configuration is invalid/);

assert.deepEqual([...VERIFIED_STAGING_SERVICE_NAMES].sort(), [
  'shweta-studio-checkout-fixture-api',
  'shweta-studio-integration-api', 'shweta-studio-staging-api',
  'shweta-studio-staging-verification'
].sort());
for (const serviceName of VERIFIED_STAGING_SERVICE_NAMES) {
  const staging = {
    NODE_ENV: 'production', RENDER: 'true', RENDER_SERVICE_NAME: serviceName,
    STORAGE_BACKEND: 'postgres', SHWETA_RUNTIME_MODE: 'staging-fixture',
    SHWETA_STAGING_TEST_FIXTURE: 'enabled', RAZORPAY_KEY_ID: 'rzp_test_staging_only'
  };
  assert.equal(resolveDeploymentEnvironment(staging), 'staging');
  assert.equal(assertProductionCheckoutConfiguration(staging), true);
  assert.equal(resolveDeploymentEnvironment({ ...staging, SHWETA_DEPLOYMENT_ENV: 'staging' }), 'staging');
  assert.throws(() => resolveDeploymentEnvironment({ ...staging, SHWETA_DEPLOYMENT_ENV: 'production' }),
    /identity conflicts/);
}
for (const serviceName of ['shweta-studio-api', 'shweta-studio-production-preview', 'unknown-render-service']) {
  assert.throws(() => resolveDeploymentEnvironment({
    NODE_ENV: 'production', RENDER: 'true', RENDER_SERVICE_NAME: serviceName
  }), /not a verified/);
}

const records = artworks.map(art => catalogRecord(art, calculatePreparationTime));
assert.equal(records.length, 38);
assert.equal(new Set(records.map(({ code }) => code)).size, 38);
const counts = records.reduce((result, { item }) => {
  result[item.status] = (result[item.status] || 0) + 1;
  return result;
}, {});
assert.deepEqual(counts, { Available: 28, 'Available on Inquiry': 9, Reserved: 1 });
const reserved = records.filter(({ item }) => item.status === 'Reserved');
assert.equal(reserved[0].item.originalQuantity, 0);
assert.equal(reserved[0].item.reservationType, 'manual_studio');
assert.ok(records.filter(({ item }) => item.status === 'Available on Inquiry')
  .every(({ item }) => item.originalQuantity === 1));

const productionBlueprint = read('render.production.yaml');
const apiSource = read('server.js');
assert.match(productionBlueprint, /repo: https:\/\/github\.com\/Astitvatiwari\/shweta-studio/);
assert.match(productionBlueprint, /branch: fix\/staging-webhook-isolation/);
assert.match(productionBlueprint, /runtime: docker/);
assert.match(productionBlueprint, /dockerfilePath: \.\/Dockerfile/);
assert.match(productionBlueprint, /dockerContext: \./);
assert.doesNotMatch(productionBlueprint, /^\s*(buildCommand|startCommand):/m);
assert.match(read('Dockerfile'), /^CMD \["node", "scripts\/start-api\.js"\]$/m);
assert.match(productionBlueprint, /autoDeployTrigger: 'off'/);
assert.match(productionBlueprint, /key: DATABASE_PROVIDER\s+value: neon/);
assert.match(productionBlueprint, /key: DATABASE_DRIVER\s+value: pg-native/);
assert.ok(apiSource.indexOf('assertProductionCheckoutConfiguration();') < apiSource.indexOf('server.listen(port'),
  'production configuration is checked before the API begins listening');
const adapterSource = read('data/postgres-pool.js');
assert.match(adapterSource, /provider === 'neon' && driver === 'pg-native'/);
assert.match(adapterSource, /url\.searchParams\.set\('sslmode', 'verify-full'\)/);
assert.match(adapterSource, /url\.searchParams\.set\('sslrootcert', 'system'\)/);
assert.match(adapterSource, /url\.searchParams\.set\('channel_binding', 'require'\)/);
assert.match(adapterSource, /refusing a JavaScript-driver fallback/);
assert.match(productionBlueprint, /6e2fee694652439174359802d6ea1eaa9d40733a is the approved BASE commit only/);
assert.match(productionBlueprint, /final reviewed and approved commit/);
assert.doesNotMatch(productionBlueprint, /PGSSLMODE|MIGRATION_DATABASE_URL|onrender\.com|domains:|shweta-studio-staging-api|integration-api/);
const stagingTarget = 'https://shweta-studio-staging-api.onrender.com/api/:splat';
assert.ok(read('netlify.toml').includes(stagingTarget));
assert.ok(!read('netlify.staging.toml').includes(stagingTarget));
const stagingBlueprint = read('render.yaml');
assert.match(stagingBlueprint, /name: shweta-studio-api/);
const declaredStagingIdentity = stagingBlueprint.match(/^\s+name:\s*([A-Za-z0-9_-]+)\s*$/m)?.[1];
assert.equal(declaredStagingIdentity, 'shweta-studio-api');
assert.throws(() => resolveDeploymentEnvironment({
  NODE_ENV: 'production', RENDER: 'true', RENDER_SERVICE_NAME: declaredStagingIdentity
}), /not a verified/);
assert.match(stagingBlueprint, /key: NODE_ENV\s+value: production/);
assert.match(stagingBlueprint, /key: PGSSLMODE\s+value: require/);
assert.doesNotMatch(stagingBlueprint, /key: SHWETA_DEPLOYMENT_ENV/);

const provision = read('db/production-role-provisioning.sql');
assert.match(provision, /CREATE ROLE shweta_prod_app LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS/);
assert.match(provision, /CREATE ROLE shweta_prod_migrator LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS/);
assert.match(provision, /pg_auth_members/);
assert.match(provision, /OR granted_role\.rolname IN \('shweta_prod_app', 'shweta_prod_migrator'\)/);
assert.match(provision, /REVOKE CONNECT, CREATE, TEMPORARY ON DATABASE %I FROM PUBLIC/);
const ownershipGuardIndex = provision.indexOf('DO $runtime_ownership_guard$');
assert.ok(ownershipGuardIndex > provision.indexOf('BEGIN;'));
assert.ok(ownershipGuardIndex < provision.indexOf('DO $provision_roles$'));
assert.ok(ownershipGuardIndex < provision.indexOf('ALTER ROLE shweta_prod_migrator'));
assert.ok(ownershipGuardIndex < provision.indexOf('DO $revoke_memberships$'));
assert.ok(ownershipGuardIndex < provision.indexOf('DO $database_privileges$'));
assert.ok(provision.lastIndexOf('COMMIT;') > provision.indexOf('REVOKE ALL PRIVILEGES ON SCHEMA public'));
assert.match(provision, /pg_database/);
assert.match(provision, /pg_namespace/);
assert.match(provision, /pg_shdepend/);
assert.match(provision, /RAISE EXCEPTION/);
assert.doesNotMatch(provision, /DROP\s+(ROLE|DATABASE)|CREATE ROLE[^;]*PASSWORD|ALTER ROLE[^;]*PASSWORD/i);
assert.doesNotMatch(provision, /ALTER\s+(DATABASE|SCHEMA|TABLE|SEQUENCE|VIEW|FUNCTION|PROCEDURE)\s+[^;]*\s+OWNER\s+TO|REASSIGN OWNED/i);
const grants = read('db/production-runtime-grants.sql');
assert.match(grants, /GRANT SELECT, INSERT, UPDATE ON TABLE public\.inventory, public\.orders TO shweta_prod_app/);
assert.match(grants, /GRANT SELECT, INSERT ON TABLE public\.order_items, public\.payment_events TO shweta_prod_app/);
assert.doesNotMatch(grants, /DELETE|TRUNCATE|GRANT[^;]*schema_migrations|ALTER DEFAULT PRIVILEGES[^;]*GRANT/i);
assert.match(grants, /schema_migrations: no runtime privileges/);
assert.match(grants, /no SERIAL\/IDENTITY columns or sequences/);
assert.match(grants, /ALTER DEFAULT PRIVILEGES FOR ROLE shweta_prod_migrator\s+REVOKE ALL PRIVILEGES ON TABLES FROM PUBLIC, shweta_prod_app/);
assert.match(grants, /ALTER DEFAULT PRIVILEGES FOR ROLE shweta_prod_migrator\s+REVOKE ALL PRIVILEGES ON SEQUENCES FROM PUBLIC, shweta_prod_app/);
const verification = read('db/production-role-verification.sql');
for (const pattern of [/WITH RECURSIVE membership_paths/, /pg_auth_members/, /pg_shdepend/, /pg_identify_object/, /admin_option/, /'MEMBER'/,
  /'SET'/, /pg_get_userbyid/, /has_database_privilege/, /has_schema_privilege/, /has_table_privilege/, /has_sequence_privilege/, /pg_default_acl/]) {
  assert.match(verification, pattern);
}
assert.doesNotMatch(verification, /^\s*(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|SET ROLE)\b/im);

const migrationSource = read('scripts/db-migrate.js');
assert.match(migrationSource, /DATABASE_PROVIDER=neon/);
assert.match(migrationSource, /DATABASE_DRIVER=pg-native/);
assert.match(migrationSource, /resolveDeploymentEnvironment/);
assert.match(migrationSource, /productionDeployment\s+\?\s+process\.env\.MIGRATION_DATABASE_URL/);
assert.match(migrationSource, /MIGRATION_DATABASE_URL is required for production migrations/);
assert.match(migrationSource, /Production migrations cannot use staging test fixtures/);
assert.ok(migrationSource.indexOf('await import(\'../data/postgres-pool.js\')') >
  migrationSource.indexOf('if (!migrationUrl)'));

function migrationGuard(extra = {}) {
  const env = { ...process.env, NODE_ENV: 'production', STORAGE_BACKEND: 'postgres',
    DATABASE_PROVIDER: 'neon', DATABASE_DRIVER: 'pg-native',
    RENDER: 'false', ...extra };
  for (const key of Object.keys(env)) if (key.startsWith('STAGING_TEST_')) delete env[key];
  for (const key of ['DATABASE_URL', 'MIGRATION_DATABASE_URL', 'RENDER_SERVICE_NAME',
    'SHWETA_RUNTIME_MODE', 'SHWETA_STAGING_TEST_FIXTURE']) delete env[key];
  Object.assign(env, extra);
  return spawnSync(process.execPath, ['scripts/db-migrate.js'], {
    cwd: root, env, encoding: 'utf8', timeout: 10000
  });
}
const noIdentity = migrationGuard();
assert.equal(noIdentity.status, 1);
assert.match(noIdentity.stdout + noIdentity.stderr, /Deployment environment configuration is invalid/);
const noMigratorUrl = migrationGuard({ SHWETA_DEPLOYMENT_ENV: 'production' });
const guardOutput = noMigratorUrl.stdout + noMigratorUrl.stderr;
assert.equal(noMigratorUrl.status, 1);
assert.match(guardOutput, /MIGRATION_DATABASE_URL is required for production migrations/);
const noProductionDriver = migrationGuard({ SHWETA_DEPLOYMENT_ENV: 'production', DATABASE_DRIVER: undefined });
assert.equal(noProductionDriver.status, 1);
assert.match(noProductionDriver.stdout + noProductionDriver.stderr,
  /Production migrations require DATABASE_PROVIDER=neon and DATABASE_DRIVER=pg-native/);
for (const invalidProductionDbConfig of [
  { DATABASE_PROVIDER: undefined },
  { DATABASE_PROVIDER: 'render' },
  { DATABASE_DRIVER: undefined },
  { DATABASE_DRIVER: 'pg' }
]) {
  const rejected = migrationGuard({
    SHWETA_DEPLOYMENT_ENV: 'production', ...invalidProductionDbConfig
  });
  assert.equal(rejected.status, 1);
  assert.match(rejected.stdout + rejected.stderr,
    /Production migrations require DATABASE_PROVIDER=neon and DATABASE_DRIVER=pg-native/,
    'migration startup rejects missing or incorrect production database settings before loading an adapter');
  assert.doesNotMatch(rejected.stdout + rejected.stderr, /ERR_MODULE_NOT_FOUND|ECONNREFUSED|ENOTFOUND/);
}
const inconsistentMigrationEnv = migrationGuard({
  NODE_ENV: 'development', SHWETA_DEPLOYMENT_ENV: 'production',
  MIGRATION_DATABASE_URL: 'synthetic-migrator-url'
});
assert.equal(inconsistentMigrationEnv.status, 1);
assert.match(inconsistentMigrationEnv.stdout + inconsistentMigrationEnv.stderr,
  /Deployment environment configuration is invalid/);
assert.doesNotMatch(guardOutput, /ERR_MODULE_NOT_FOUND|ECONNREFUSED|ENOTFOUND/);

const docs = read('docs/backend-deployment.md');
assert.match(docs, /Treat production data status as unknown/);
assert.match(docs, /Do not create a fresh production database/);
assert.match(docs, /channel_binding=require/);
assert.match(docs, /restore drill/);
assert.match(docs, /approved base commit/i);
assert.match(docs, /final reviewed and approved commit/);
assert.match(docs, /Deploy a specific commit/i);
assert.match(docs, /branch configuration does not pin an immutable commit/i);
assert.match(docs, /Actual Neon role verification is still required/i);
assert.match(docs, /DATABASE_PROVIDER=neon/);
assert.match(docs, /DATABASE_DRIVER=pg-native/);
assert.match(docs, /NODE_ENV=production/);
assert.match(docs, /SHWETA_DEPLOYMENT_ENV=production/);
assert.match(docs, /MIGRATION_DATABASE_URL separate from DATABASE_URL/);
assert.match(docs, /production API hostname is unverified/i);
assert.match(docs, /Never route production traffic to the staging API/i);
assert.match(docs, /shweta-studio-api/);
assert.match(docs, /RENDER_SERVICE_NAME/);
console.log('Production readiness checks passed (local static and fail-closed checks only).');
