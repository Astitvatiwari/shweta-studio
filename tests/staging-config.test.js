import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { resolveStagingTestFixtureConfig } from '../data/staging-test-fixture.js';
import { resolveDeploymentEnvironment, STAGING_CHECKOUT_FIXTURE_RENDER_SERVICE_NAME } from '../security/deployment-environment.js';

const identity = {
  NODE_ENV: 'production',
  RENDER: 'true',
  RENDER_SERVICE_NAME: STAGING_CHECKOUT_FIXTURE_RENDER_SERVICE_NAME,
  SHWETA_DEPLOYMENT_ENV: 'staging'
};
assert.equal(resolveDeploymentEnvironment(identity), 'staging');
assert.throws(() => resolveDeploymentEnvironment({ ...identity, RENDER_SERVICE_NAME: 'unapproved-checkout-api' }), /not a verified/);
assert.throws(() => resolveDeploymentEnvironment({ ...identity, SHWETA_DEPLOYMENT_ENV: 'production' }), /conflicts/);
assert.throws(() => resolveDeploymentEnvironment({ ...identity, RENDER_SERVICE_NAME: 'shweta-studio-production-api' }), /requires/);
assert.throws(() => resolveStagingTestFixtureConfig(identity), /both explicit staging-fixture gates/);

const rootConfig = await readFile(new URL('../netlify.toml', import.meta.url), 'utf8');
assert.match(rootConfig, /from = "\/api\/\*"\s+to = "https:\/\/shweta-studio-staging-api\.onrender\.com\/api\/:splat"/);
assert.match(rootConfig, /signed = "NETLIFY_PROXY_SIGNING_SECRET"/);

const temp = await mkdtemp(path.join(tmpdir(), 'shweta-staging-build-'));
const output = path.join(temp, 'site');
const build = origin => spawnSync(process.execPath, ['scripts/build-staging.js', output], {
  env: { ...process.env, STAGING_API_ORIGIN: origin }, encoding: 'utf8'
});
const origin = 'https://' + STAGING_CHECKOUT_FIXTURE_RENDER_SERVICE_NAME + '.onrender.com';
try {
  for (const wrongOrigin of ['', 'https://shweta-studio-staging-api.onrender.com', origin + '/api', origin + '.example.invalid']) {
    assert.notEqual(build(wrongOrigin).status, 0);
    assert.deepEqual(await readdir(temp), [], 'invalid origin must not produce a deploy workspace');
  }
  const stagedBuild = build(origin);
  assert.equal(stagedBuild.status, 0, stagedBuild.stderr);
  assert.notEqual(build(origin).status, 0, 'cannot reuse a publish directory containing old files');
  const config = await readFile(path.join(output, 'netlify.toml'), 'utf8');
  assert.match(config, /publish = "public"/);
  assert.match(config, /X-Robots-Tag = "noindex, nofollow"/);
  assert.match(config, /path = "\/api\/\*"\s+function = "staging-api-guard"/);
  for (const pattern of ['/data/*', '/db/*', '/tests/*', '/docs/*', '/.env*', '/server.js']) {
    const block = config.split('[[redirects]]').find(rule => rule.includes('from = "' + pattern + '"'));
    assert.match(block, /status = 404/);
  }
  const apiRules = config.split('[[redirects]]')
    .map(rule => rule.match(/from = "(\/api\/[^"]+)"\s+to = "([^"]+)"\s+status = (\d+)[\s\S]*?(signed = "[^"]+")?$/))
    .filter(Boolean);
  assert.deepEqual(apiRules.map(rule => rule.slice(1, 4)), [
    ['/api/inventory', origin + '/api/inventory', '200'],
    ['/api/checkout/quote', origin + '/api/checkout/quote', '200'],
    ['/api/*', '/404.html', '404']
  ]);
  assert.equal(config.match(/signed = "NETLIFY_PROXY_SIGNING_SECRET"/g)?.length, 2);
  for (const route of ['/api/inventory', '/api/checkout/quote']) {
    const rule = config.split('[[redirects]]').find(block => block.includes('from = "' + route + '"'));
    assert.match(rule, /signed = "NETLIFY_PROXY_SIGNING_SECRET"/);
  }

  const publicFiles = (await readdir(path.join(output, 'public'))).sort();
  assert.deepEqual(publicFiles, ['404.html', 'index.html', 'robots.txt', 'smoke.js']);
  for (const name of publicFiles) {
    const content = await readFile(path.join(output, 'public', name), 'utf8');
    assert.doesNotMatch(content, /googletagmanager|google-analytics|razorpay|shwetastudio\.com|canonical|sitemap|<form\b|DATABASE_URL|postgres:\/\//i);
    if (name.endsWith('.html')) assert.match(content, /name="robots" content="noindex, nofollow"/);
  }
  assert.equal(await readFile(path.join(output, 'public', 'robots.txt'), 'utf8'), 'User-agent: *\nDisallow: /\n');

  const { default: guard } = await import(pathToFileURL(path.join(output, 'edge-functions/staging-api-guard.js')));
  const route = (method, pathname) => guard(new Request('https://fixture.example.invalid' + pathname, { method }));
  assert.equal(route('GET', '/api/inventory'), undefined);
  assert.equal(route('POST', '/api/checkout/quote'), undefined);
  for (const [method, pathname] of [
    ['POST', '/api/inventory'], ['GET', '/api/checkout/quote'], ['GET', '/api'],
    ['GET', '/api/inventory/'], ['GET', '/api/inventory/item'], ['GET', '/api/unknown'],
    ['POST', '/api/checkout/create-order'], ['POST', '/api/checkout/verify-payment'], ['POST', '/api/payment/webhook']
  ]) {
    const denied = route(method, pathname);
    assert.equal(denied.status, 404);
    assert.equal(denied.headers.get('x-robots-tag'), 'noindex, nofollow');
  }
} finally {
  await rm(temp, { recursive: true, force: true });
}
console.log('Staging identity, static artifact and exact signed proxy route configuration passed.');
