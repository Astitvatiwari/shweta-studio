import assert from 'node:assert/strict';
import pg from 'pg';
import { STAGING_CHECKOUT_FIXTURE_RENDER_SERVICE_NAME } from '../security/deployment-environment.js';
import { verifyStagingSmokeHttp, signFixtureRequest } from './staging-smoke-http.js';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { postgresConnectionOptions } from '../data/postgres-connection.js';
import { createPostgresPool } from '../data/postgres-pool.js';
import { resolveStagingTestFixtureConfig, verifyStagingTestDatabaseIdentity } from '../data/staging-test-fixture.js';
// libpq connection failures may omit SQLSTATE; accept only this disposable peer's
// exact password rejection, never generic transport/TLS errors or another role.
function isPasswordRejection(error, nativeDriver) {
  if (error.code === '28P01') return true;
  return nativeDriver && error.code === undefined &&
    /^connection to server at "phase6-main\.neon\.tech" \(127\.0\.0\.1\), port 5433 failed: FATAL:\s+password authentication failed for user "shweta_two_app"\s*$/.test(error.message);
}
const nativePasswordError = { message: 'connection to server at "phase6-main.neon.tech" (127.0.0.1), port 5433 failed: FATAL:  password authentication failed for user "shweta_two_app"\n' };
assert.equal(isPasswordRejection({ code: '28P01' }, false), true);
assert.equal(isPasswordRejection(nativePasswordError, true), true);
assert.equal(isPasswordRejection(nativePasswordError, false), false);
for (const error of [
  { code: 'ENOTFOUND' }, { code: 'ECONNREFUSED' }, { code: 'ERR_TLS_CERT_ALTNAME_INVALID' },
  { message: 'certificate verify failed' }, { message: 'connection timeout' },
  { ...nativePasswordError, code: '08006' },
  { message: nativePasswordError.message.replace('shweta_two_app', 'unexpected_role') },
  { message: nativePasswordError.message.replace('phase6-main.neon.tech', 'unexpected.neon.tech') }
]) assert.equal(isPasswordRejection(error, true), false);
console.log('Password rejection predicate positive and negative checks passed.');
const adminUrl = process.env.TEST_DATABASE_URL;
if (!adminUrl) { if (process.env.CI) throw Error('Disposable database required'); console.log('SKIP two-role integration: no disposable database'); process.exit(0); }
const u = new URL(adminUrl);
assert.ok(['localhost','127.0.0.1'].includes(u.hostname) && u.pathname.endsWith('_test') && process.env.CI === 'true');
const db = 'shweta_studio_checkout_test', app = 'shweta_two_app', mig = 'shweta_two_migration';
const pw = randomBytes(24).toString('hex'), marker = randomBytes(24).toString('hex');
const admin = new pg.Pool({...postgresConnectionOptions(adminUrl,{production:true}),max:1});
let provision, appPool, migrationPool, createdDb=false;
const createdRoles=[];
const native = process.env.PG_NATIVE_ADAPTER_CI === 'true';
const roleUrl = role => { const url=new URL(u);url.pathname='/'+db;url.username=role;url.password=pw;if(native){url.hostname='phase6-main.neon.tech';url.searchParams.set('channel_binding','require');}return url.toString(); };
const env={...process.env,NODE_ENV:'production',RENDER:'true',RENDER_SERVICE_NAME:STAGING_CHECKOUT_FIXTURE_RENDER_SERVICE_NAME,STORAGE_BACKEND:'postgres',SHWETA_RUNTIME_MODE:'staging-fixture',SHWETA_STAGING_TEST_FIXTURE:'enabled',STAGING_TEST_ROLE_MODE:'separate',STAGING_TEST_DATABASE_URL:roleUrl(app),STAGING_TEST_DATABASE_HOST:native?'phase6-main.neon.tech':u.hostname,STAGING_TEST_DATABASE_NAME:db,STAGING_TEST_DATABASE_USER:app,STAGING_TEST_MIGRATION_USER:mig,STAGING_TEST_DATABASE_IDENTITY:marker,STAGING_TEST_CLOUDFLARE_WORKER_AUDIENCE:'shweta-studio-checkout-fixture',STAGING_TEST_CLOUDFLARE_PROXY_SIGNING_SECRET:randomBytes(32).toString('hex'),RAZORPAY_KEY_ID:'rzp_test_fixture',RAZORPAY_KEY_SECRET:'synthetic-only',RAZORPAY_WEBHOOK_SECRET:'synthetic-only'};
for(const k of ['DATABASE_URL','MIGRATION_DATABASE_URL','STAGING_TEST_MIGRATION_URL','NETLIFY_SITE_URL','NETLIFY_PROXY_SIGNING_SECRET','STOREFRONT_ORIGINS']) delete env[k];
const migrationEnv={...env,STAGING_TEST_MIGRATION_URL:roleUrl(mig)};
const run = (script,e=env) => spawnSync(process.execPath,[script],{env:e,encoding:'utf8',timeout:30000});
try {
  assert.equal((await admin.query('SELECT 1 FROM pg_database WHERE datname=$1',[db])).rowCount,0);
  for(const role of [app,mig]) { await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${pw}' NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);createdRoles.push(role); }
  await admin.query(`CREATE DATABASE ${db}`);createdDb=true;
  const target=new URL(u);target.pathname='/'+db;
  provision=new pg.Pool({...postgresConnectionOptions(target.toString(),{production:true}),max:1});
  await provision.query(`REVOKE ALL ON DATABASE ${db} FROM PUBLIC; GRANT CONNECT ON DATABASE ${db} TO ${app},${mig}; REVOKE ALL ON SCHEMA public FROM PUBLIC; ALTER SCHEMA public OWNER TO ${mig}; GRANT USAGE ON SCHEMA public TO ${app}; CREATE SCHEMA shweta_fixture_meta; CREATE TABLE shweta_fixture_meta.database_identity(identity_key text PRIMARY KEY,identity_value text NOT NULL); GRANT USAGE ON SCHEMA shweta_fixture_meta TO ${app},${mig}; GRANT SELECT ON shweta_fixture_meta.database_identity TO ${app},${mig}; ALTER ROLE ${app} IN DATABASE ${db} SET search_path=public; ALTER ROLE ${mig} IN DATABASE ${db} SET search_path=public`);
  await provision.query('INSERT INTO shweta_fixture_meta.database_identity VALUES ($1,$2)',['checkout_fixture_database',marker]);
  const provisioning = readFileSync(new URL('../db/staging-checkout-provisioning.sql', import.meta.url), 'utf8');
  const ledger = provisioning.split('-- BEGIN WORKER NONCE LEDGER\n')[1]?.split('-- END WORKER NONCE LEDGER')[0];
  assert.ok(ledger, 'use the same staging-only nonce ledger as hosted provisioning');
  await provision.query(ledger.replaceAll('shweta_checkout_fixture_app', app));
  // Grants belong to the object creator. PUBLIC receives no application rights.
  await provision.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${mig} IN SCHEMA public GRANT SELECT,INSERT,UPDATE ON TABLES TO ${app}; ALTER DEFAULT PRIVILEGES FOR ROLE ${mig} IN SCHEMA public GRANT USAGE,SELECT ON SEQUENCES TO ${app}`);
  const config=resolveStagingTestFixtureConfig(env);
  assert.throws(()=>resolveStagingTestFixtureConfig(env,{purpose:'migration'}),/migration credentials/);
  assert.throws(()=>resolveStagingTestFixtureConfig(migrationEnv),/absent at runtime/);
  assert.throws(()=>resolveStagingTestFixtureConfig({...migrationEnv,STAGING_TEST_MIGRATION_URL:roleUrl(app)},{purpose:'migration'}),/same approved/);
  assert.throws(()=>resolveStagingTestFixtureConfig({...env,STAGING_TEST_DATABASE_NAME:'other_test'}),/dedicated fixture/);
  migrationPool=createPostgresPool(roleUrl(mig),{max:1},{env});
  appPool=createPostgresPool(roleUrl(app),{max:5},{env});
  await verifyStagingTestDatabaseIdentity(appPool.query.bind(appPool),config);
  const init=run('scripts/initialize-staging-test-db.js',migrationEnv);assert.equal(init.status,0,init.stderr);
  const migration=run('scripts/db-migrate.js',migrationEnv);assert.equal(migration.status,0,migration.stderr);
  await verifyStagingTestDatabaseIdentity(appPool.query.bind(appPool),config,{requireFixtureOnlyData:true});
  const testNonce = randomBytes(32).toString('hex');
  const seconds = Math.floor(Date.now()/1000);
  const claim = (pool, nonce, at) => pool.query(
    'SELECT shweta_fixture_meta.claim_worker_nonce($1::text,$2::bigint) AS claimed', [nonce, at]
  ).then(r => r.rows[0].claimed);
  const concurrently = await Promise.all(Array.from({length:5}, () => claim(appPool,testNonce,seconds)));
  assert.equal(concurrently.filter(Boolean).length,1,'one atomic concurrent claim');
  const freshPool = createPostgresPool(roleUrl(app),{max:1},{env});
  try { assert.equal(await claim(freshPool,testNonce,seconds),false,'claim persists across new sessions'); }
  finally { await freshPool.end(); }
  assert.equal(await claim(appPool,randomBytes(32).toString('hex'),seconds-90),false);
  assert.equal(await claim(appPool,randomBytes(32).toString('hex'),seconds+90),false);
  assert.equal(await claim(appPool,'bad-nonce',seconds),false);
  await assert.rejects(appPool.query('DELETE FROM shweta_fixture_meta.worker_nonces'),{code:'42501'});
  await assert.rejects(migrationPool.query('SELECT shweta_fixture_meta.claim_worker_nonce($1,$2)',[testNonce,seconds]),{code:'42501'});
  const expiredNonce = randomBytes(32).toString('hex');
  await provision.query('INSERT INTO shweta_fixture_meta.worker_nonces VALUES ($1,$2)',[expiredNonce,seconds-1]);
  assert.equal(await claim(appPool,randomBytes(32).toString('hex'),seconds),true);
  assert.equal((await provision.query('SELECT 1 FROM shweta_fixture_meta.worker_nonces WHERE nonce=$1',[expiredNonce])).rowCount,0);
  // Capacity is bounded, and saturation fails closed; only the test owner
  // can clear this synthetic fixture ledger before the other HTTP checks.
  await provision.query('TRUNCATE shweta_fixture_meta.worker_nonces');
  await provision.query('INSERT INTO shweta_fixture_meta.worker_nonces SELECT lpad(i::text,64,\'0\'), $1 FROM generate_series(1,4096) i',[seconds+60]);
  assert.equal(await claim(appPool,randomBytes(32).toString('hex'),seconds),false);
  await provision.query('TRUNCATE shweta_fixture_meta.worker_nonces');
  await assert.rejects(verifyStagingTestDatabaseIdentity(appPool.query.bind(appPool),{...config,identity:'wrong'}),/marker/);
  for(const sql of ['CREATE TABLE public.forbidden(id int)','CREATE SCHEMA forbidden','CREATE DATABASE forbidden_test','CREATE ROLE forbidden','ALTER ROLE shweta_two_app CREATEDB','SET ROLE shweta_two_migration','ALTER TABLE inventory ADD COLUMN forbidden int','UPDATE shweta_fixture_meta.database_identity SET identity_value=\'wrong\'']) {
    await assert.rejects(appPool.query(sql),e=>e.code==='42501',sql);
  }
  await assert.rejects(appPool.query("UPDATE schema_migrations SET version='forbidden'"),e=>e.code==='42501');
  await migrationPool.query('CREATE TABLE public.future_object(id integer PRIMARY KEY, value text)');
  await appPool.query("INSERT INTO future_object VALUES (1,'before')");
  await appPool.query("UPDATE future_object SET value='after' WHERE id=1");
  assert.equal((await appPool.query('SELECT value FROM future_object')).rows[0].value,'after');
  await assert.rejects(appPool.query('DELETE FROM future_object'),e=>e.code==='42501');
  await migrationPool.query('DROP TABLE future_object');
  const migrationClient = await migrationPool.connect();
  let transactionOpen = false;
  try {
    await migrationClient.query('BEGIN');
    transactionOpen = true;
    const before = await migrationClient.query('SELECT pg_backend_pid() AS pid');
    await migrationClient.query('CREATE TABLE rollback_probe(id int)');
    await assert.rejects(migrationClient.query('SELECT undefined_migration_function()'), error => error.code === '42883');
    await assert.rejects(migrationClient.query('SELECT 1'), error => error.code === '25P02', 'the same session must be in failed transaction state');
    await migrationClient.query('ROLLBACK');
    transactionOpen = false;
    const after = await migrationClient.query("SELECT pg_backend_pid() AS pid, to_regclass('public.rollback_probe') AS probe");
    assert.equal(after.rows[0].pid, before.rows[0].pid);
    assert.equal(after.rows[0].probe, null);
  } finally {
    try { if (transactionOpen) await migrationClient.query('ROLLBACK'); }
    finally { migrationClient.release(); }
  }
  assert.equal((await migrationPool.query("SELECT to_regclass('rollback_probe') AS name")).rows[0].name,null);
  const maintenanceName = decodeURIComponent(u.pathname.slice(1));
  const wrongDatabase = new URL(roleUrl(app));
  wrongDatabase.pathname = u.pathname;
  const maintenancePool = createPostgresPool(wrongDatabase.toString(), { max: 1 }, { env });
  try {
    const session = await maintenancePool.connect();
    try {
      assert.deepEqual((await session.query('SELECT current_database() AS database, current_user AS role')).rows[0],
        { database: maintenanceName, role: app });
      await assert.rejects(verifyStagingTestDatabaseIdentity(session.query.bind(session), config),
        /does not match the dedicated fixture database/);
    } finally {
      session.release();
    }
  } finally {
    await maintenancePool.end();
  }
  const wrong=new URL(roleUrl(app));wrong.password='incorrect';const rejected=createPostgresPool(wrong.toString(),{max:1},{env});try{await assert.rejects(rejected.query('SELECT 1'),error => isPasswordRejection(error, native));}finally{await rejected.end();}
  if(process.env.RUNTIME_IMAGE) {
    const name='shweta-runtime-check-'+process.pid, file='/tmp/shweta-runtime-'+process.pid+'.env';
    const dockerEnv={...env,DATABASE_PROVIDER:'neon',DATABASE_DRIVER:'pg-native',PORT:'3099',SSL_CERT_FILE:'/run/ci/ca-bundle.crt'};
    const url=new URL(roleUrl(app));url.hostname='phase6-main.neon.tech';url.searchParams.set('channel_binding','require');dockerEnv.STAGING_TEST_DATABASE_URL=url.toString();dockerEnv.STAGING_TEST_DATABASE_HOST=url.hostname;
    const keys=Object.keys(dockerEnv).filter(k=>k.startsWith('STAGING_TEST_')||k.startsWith('SHWETA_')||k.startsWith('RAZORPAY_')||['NODE_ENV','RENDER','RENDER_SERVICE_NAME','STORAGE_BACKEND','DATABASE_PROVIDER','DATABASE_DRIVER','PORT','SSL_CERT_FILE'].includes(k));
    writeFileSync(file,keys.map(k=>`${k}=${dockerEnv[k]}`).join('\n'),{mode:0o600});
    const docker=(...args)=>{const r=spawnSync('docker',args,{encoding:'utf8',timeout:60000});assert.equal(r.status,0,r.stderr);return r.stdout.trim();};
    const failed=spawnSync('docker',['run','--rm','--network','host','--add-host','phase6-main.neon.tech:127.0.0.1','--env-file',file,'--env','STAGING_TEST_DATABASE_IDENTITY=00000000000000000000000000000000','-v',`${process.env.RUNTIME_CERT_DIR}/ca-bundle.crt:/run/ci/ca-bundle.crt:ro`,process.env.RUNTIME_IMAGE],{encoding:'utf8',timeout:30000});
    assert.equal(failed.status,1,'wrong identity must exit safely');
    const start=Date.now();
    try {
      docker('run','-d','--name',name,'--network','host','--add-host','phase6-main.neon.tech:127.0.0.1','--env-file',file,'-v',`${process.env.RUNTIME_CERT_DIR}/ca-bundle.crt:/run/ci/ca-bundle.crt:ro`,process.env.RUNTIME_IMAGE);
      let ready=false;for(let i=0;i<30;i++){try{ready=(await fetch('http://127.0.0.1:3099/healthz')).status===200;}catch{}if(ready)break;await new Promise(r=>setTimeout(r,1000));}assert.ok(ready,'actual runtime health after identity verification');
      await verifyStagingSmokeHttp('http://127.0.0.1:3099', dockerEnv);
      await provision.query('REVOKE EXECUTE ON FUNCTION shweta_fixture_meta.claim_worker_nonce(text,bigint) FROM '+app);
      try {
        const path='/api/inventory';
        const signed=signFixtureRequest('GET',path,'',dockerEnv.STAGING_TEST_CLOUDFLARE_PROXY_SIGNING_SECRET,dockerEnv.STAGING_TEST_CLOUDFLARE_WORKER_AUDIENCE);
        assert.equal((await fetch('http://127.0.0.1:3099'+path,{headers:signed})).status,503,'database replay unavailability fails closed');
      } finally {
        await provision.query('GRANT EXECUTE ON FUNCTION shweta_fixture_meta.claim_worker_nonce(text,bigint) TO '+app);
      }
      assert.notEqual(docker('exec',name,'id','-u'),'0');
      console.log(`Runtime startup ${Date.now()-start} ms; image bytes ${docker('image','inspect','--format','{{.Size}}',process.env.RUNTIME_IMAGE)}`);
      console.log(docker('exec',name,'sh','-c',"grep VmRSS /proc/1/status"));
      docker('stop','--time','20',name);assert.equal(docker('inspect','--format','{{.State.ExitCode}}',name),'0','graceful shutdown');
    } finally {spawnSync('docker',['rm','-f',name]);unlinkSync(file);}
  }
  console.log('Two-role fixture: migration, runtime identity, DML, DDL rejection, marker and transaction rollback passed.');
} finally {
  await appPool?.end();await migrationPool?.end();await provision?.end();
  // Pools close their sockets before PostgreSQL necessarily finishes ending the sessions.
  // A normal drop waits for that teardown and fails if a connection is still in use.
  if(createdDb) await admin.query(`DROP DATABASE ${db}`);
  for(const role of createdRoles) await admin.query(`DROP ROLE ${role}`);
  await admin.end();
}
