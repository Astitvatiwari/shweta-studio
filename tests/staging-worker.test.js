import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';

import worker from '../staging/worker/index.js';
import { resolveStagingTestFixtureConfig } from '../data/staging-test-fixture.js';
import { verifyStagingWorkerRequest } from '../security/staging-worker-verifier.js';
import { WORKER_HEADERS } from '../security/staging-worker-contract.js';
import { signFixtureRequest } from './staging-smoke-http.js';

const config = JSON.parse(await readFile(new URL('../wrangler.staging.jsonc', import.meta.url), 'utf8'));
const [fixtureSite, inventory, quote] = ['https://fixture.example.invalid', '/api/inventory', '/api/checkout/quote'];
const secret = randomBytes(32).toString('hex');
const env = { ...config.vars, STAGING_WORKER_SIGNING_SECRET: secret };
const audience = env.STAGING_WORKER_AUDIENCE;
const origin = env.STAGING_API_ORIGIN;
const request = (path, options) => new Request(fixtureSite + path, options);

test('the asset binding serves only the four smoke files and handles 404', async () => {
  assert.deepEqual(config.assets, {
    directory: './staging/site', binding: 'ASSETS', run_worker_first: ['/api', '/api/*'], not_found_handling: '404-page'
  });
  assert.equal(config.workers_dev, false);
  assert.equal(config.preview_urls, false);
  assert.equal(config.routes, undefined);
  assert.deepEqual(config.secrets.required, ['STAGING_WORKER_SIGNING_SECRET']);
  assert.deepEqual(Object.keys(config.vars).sort(), ['STAGING_API_ORIGIN', 'STAGING_WORKER_AUDIENCE']);
  const folder = new URL('../staging/site/', import.meta.url);
  const names = (await readdir(folder)).sort();
  assert.deepEqual(names, ['404.html', 'index.html', 'robots.txt', 'smoke.js']);
  const files = new Map(await Promise.all(names.map(async name => [name, await readFile(new URL(name, folder), 'utf8')])));
  const ASSETS = { fetch(req) {
    const path = new URL(req.url).pathname;
    const content = files.get(path === '/' ? 'index.html' : path.slice(1));
    return content === undefined
      ? new Response(files.get('404.html'), { status: 404 }) : new Response(content);
  } };
  for (const [path, name] of [['/', 'index.html'], ['/robots.txt', 'robots.txt'], ['/smoke.js', 'smoke.js']]) {
    assert.equal(await (await worker.fetch(request(path), { ASSETS })).text(), files.get(name));
  }
  assert.equal((await worker.fetch(request('/missing'), { ASSETS })).status, 404);
  for (const page of files.values()) assert.doesNotMatch(page, /shwetastudio\.com|razorpay|googletagmanager|netlify\.app|STAGING_WORKER_SIGNING_SECRET/i);
});

test('Worker validates and signs exact bytes, drops incoming credentials, and sanitizes upstream responses', async t => {
  const intercepted = t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = new URL(url).pathname;
    assert.equal(new URL(url).origin, origin);
    assert.equal(options.redirect, 'error');
    const headers = new Headers(options.headers);
    const fields = Object.values(WORKER_HEADERS);
    if (options.method === 'POST') fields.push('content-type');
    assert.deepEqual([...headers.keys()].sort(), fields.sort());
    assert.equal(verifyStagingWorkerRequest({
      headers: Object.fromEntries(headers), method: options.method, pathname: path,
      body: options.body ?? '', secret, audience
    }), true);
    return Response.json(path === inventory ? { success: true, inventory: {}, diagnostic: secret }
      : { success: true, currency: 'INR', totalNumeric: 100, diagnostic: secret });
  });
  const foreign = { cookie: 'browser', authorization: 'Bearer browser', 'cf-access-jwt-assertion': 'browser',
    [WORKER_HEADERS.signature]: 'browser', 'x-custom': 'browser' };
  for (const [path, options, expected, raw] of [
    [inventory, { headers: foreign }, { success: true, inventory: {} }],
    [quote, { method: 'POST', body: '{ "note": "आ" }', headers: { ...foreign, 'content-type': 'application/json' } },
      { success: true, currency: 'INR', totalNumeric: 100 }, '{ "note": "आ" }']
  ]) {
    const response = await worker.fetch(request(path, options), env);
    const call = intercepted.mock.calls.at(-1).arguments[1];
    if (raw) assert.equal(new TextDecoder().decode(call.body), raw);
    else assert.equal(call.body, undefined);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), expected);
  }
  for (const [path, options, configuration, status] of [
    ['/api', {}, env, 404], [inventory, { method: 'HEAD' }, env, 404], [quote, {}, env, 404],
    ['/api/payment/webhook', { method: 'POST' }, env, 404],
    ['/api/checkout/create-order', { method: 'POST' }, env, 404],
    [inventory + '?x=1', {}, env, 400], [inventory + '?', {}, env, 400],
    [inventory, {}, { ...env, STAGING_API_ORIGIN: origin + '.invalid' }, 503],
    [inventory, {}, { ...env, STAGING_WORKER_AUDIENCE: 'wrong' }, 503],
    [inventory, {}, { ...env, STAGING_WORKER_SIGNING_SECRET: undefined }, 503],
    [quote, { method: 'POST', body: '{}' }, env, 415],
    [quote, { method: 'POST', body: '{', headers: { 'content-type': 'application/json' } }, env, 400],
    [quote, { method: 'POST', body: ' '.repeat(50001), headers: { 'content-type': 'application/json' } }, env, 413]
  ]) assert.equal((await worker.fetch(request(path, options), configuration)).status, status);
  assert.equal(intercepted.mock.callCount(), 2);
});

test('redirects and upstream failures expose no diagnostic or signing values', async t => {
  let status = 302;
  const upstream = t.mock.method(globalThis, 'fetch', async (_url, options) => {
    assert.equal(options.redirect, 'error');
    return new Response(secret, { status, headers: { location: 'https://other.example.invalid/' } });
  });
  for (const code of [302, 503, 400]) {
    status = code;
    const response = await worker.fetch(request(inventory), env);
    assert.equal(response.status, code === 400 ? 400 : 502);
    assert.equal(response.headers.get('location'), null);
    assert.ok(!(await response.text()).includes(secret));
  }
  assert.equal(upstream.mock.callCount(), 3);
});

test('Render configuration fails closed and the verifier binds both clock boundaries', () => {
  const render = { RENDER: 'true', RENDER_SERVICE_NAME: 'shweta-studio-checkout-fixture-api',
    SHWETA_RUNTIME_MODE: 'staging-fixture', SHWETA_STAGING_TEST_FIXTURE: 'enabled',
    NODE_ENV: 'production', STORAGE_BACKEND: 'postgres' };
  assert.throws(() => resolveStagingTestFixtureConfig(render), /Cloudflare Worker proxy/);
  const now = 1800000000;
  for (const [offset, expected] of [[-61, false], [-60, true], [60, true], [61, false]]) {
    const headers = signFixtureRequest('GET', inventory, '', secret, audience, String(now + offset));
    assert.equal(verifyStagingWorkerRequest({
      headers, method: 'GET', pathname: inventory, body: '', secret, audience, nowSeconds: now
    }), expected);
  }
});
