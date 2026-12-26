import assert from 'node:assert/strict';
import { createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';

import worker from '../staging/worker/index.js';
import { resolveStagingTestFixtureConfig } from '../data/staging-test-fixture.js';
import { verifyStagingWorkerRequest } from '../security/staging-worker-verifier.js';
import { resetGoogleJwksCacheForTests } from '../security/google-id-token.js';
import { WORKER_HEADERS } from '../security/staging-worker-contract.js';
import { signFixtureRequest } from './staging-smoke-http.js';

const config = JSON.parse(await readFile(new URL('../wrangler.staging.jsonc', import.meta.url), 'utf8'));
const [fixtureSite, inventory, quote] = ['https://fixture.example.invalid', '/api/inventory', '/api/checkout/quote'];
const clientId = '1234567890-fixture.apps.googleusercontent.com';
const secret = randomBytes(32).toString('hex');
const env = { ...config.vars, GOOGLE_CLIENT_ID: clientId, STAGING_WORKER_SIGNING_SECRET: secret };
const audience = env.STAGING_WORKER_AUDIENCE;
const origin = env.STAGING_API_ORIGIN;
const request = (path, options) => new Request(fixtureSite + path, options);
const keyPair = generateKeyPairSync('rsa', { modulusLength: 2048, publicExponent: 65537 });
const googleJwk = {
  ...keyPair.publicKey.export({ format: 'jwk' }),
  kid: 'staging-google-test-key',
  alg: 'RS256',
  use: 'sig'
};

function signGoogleCredential(email, options = {}) {
  const now = Math.floor(Date.now() / 1000);
  const audienceClaim = options.aud || clientId;
  const expires = now + (options.expOffset === undefined ? 3600 : options.expOffset);
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const header = encode({ alg: 'RS256', typ: 'JWT', kid: googleJwk.kid });
  const payload = encode({
    iss: 'https://accounts.google.com',
    aud: audienceClaim,
    sub: '108765432109876543210',
    email,
    email_verified: options.emailVerified === undefined ? true : options.emailVerified,
    iat: now,
    exp: expires
  });
  const input = header + '.' + payload;
  const signer = createSign('RSA-SHA256');
  signer.update(input);
  signer.end();
  return input + '.' + signer.sign(keyPair.privateKey).toString('base64url');
}

const folder = new URL('../staging/site/', import.meta.url);
const names = (await readdir(folder)).sort();
const files = new Map(await Promise.all(names.map(async name => [name, await readFile(new URL(name, folder), 'utf8')])));
const types = {
  'index.html': 'text/html; charset=utf-8',
  'login.html': 'text/html; charset=utf-8',
  'login.js': 'text/javascript; charset=utf-8',
  'login.css': 'text/css; charset=utf-8',
  'smoke.js': 'text/javascript; charset=utf-8',
  'robots.txt': 'text/plain; charset=utf-8',
  '404.html': 'text/html; charset=utf-8'
};
const ASSETS = { async fetch(req) {
  const path = new URL(req.url).pathname;
  const name = path === '/' ? 'index.html' : path.slice(1);
  const content = files.get(name);
  return content === undefined
    ? new Response(files.get('404.html'), { status: 404, headers: { 'Content-Type': types['404.html'] } })
    : new Response(content, { headers: { 'Content-Type': types[name] || 'application/octet-stream' } });
} };

function cookieFromResponse(response, name) {
  const entry = response.headers.getSetCookie().find(value => value.startsWith(name + '='));
  assert.ok(entry, name + ' cookie should be present');
  return entry.split(';', 1)[0];
}

async function loginForSession(t, email = 'astitvatiwariyash@gmail.com') {
  resetGoogleJwksCacheForTests();
  const network = { onUpstream: null };
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    if (String(input) === 'https://www.googleapis.com/oauth2/v3/certs') {
      return Response.json({ keys: [googleJwk] }, { headers: { 'Cache-Control': 'public, max-age=300' } });
    }
    if (network.onUpstream) return network.onUpstream(input, options);
    throw new Error('Unexpected outbound request');
  });
  const loginPage = await worker.fetch(request('/'), { ...env, ASSETS });
  assert.equal(loginPage.status, 200);
  const html = await loginPage.text();
  const csrfToken = html.match(/name="login-csrf-token" content="([a-f0-9]{64})"/)?.[1];
  assert.ok(csrfToken);
  const csrfCookie = cookieFromResponse(loginPage, '__Host-shweta_google_csrf');
  const credential = signGoogleCredential(email);
  const response = await worker.fetch(request('/auth/google', {
    method: 'POST',
    headers: {
      Origin: fixtureSite,
      'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/json',
      'X-SS-CSRF': csrfToken,
      Cookie: csrfCookie
    },
    body: JSON.stringify({ credential, csrfToken })
  }), { ...env, ASSETS });
  return { response, credential, network };
}

test('Worker routes all requests through auth middleware and keeps the public login shell minimal', async () => {
  assert.deepEqual(config.assets, {
    directory: './staging/site', binding: 'ASSETS', run_worker_first: true, not_found_handling: '404-page'
  });
  assert.equal(config.workers_dev, false);
  assert.equal(config.preview_urls, false);
  assert.equal(config.routes, undefined);
  assert.equal(config.vars.GOOGLE_CLIENT_ID, '885637224681-s9060orpolhsdbuapo4gnbg5gd96b9k4.apps.googleusercontent.com');
  assert.deepEqual(Object.keys(config.vars).sort(), ['GOOGLE_CLIENT_ID', 'STAGING_API_ORIGIN', 'STAGING_WORKER_AUDIENCE']);
  assert.equal(config.secrets, undefined);
  assert.deepEqual(names, ['404.html', 'index.html', 'login.css', 'login.html', 'login.js', 'robots.txt', 'smoke.js']);

  const login = await worker.fetch(request('/'), { ...env, ASSETS });
  assert.equal(login.status, 200);
  assert.match(login.headers.get('set-cookie'), /__Host-shweta_google_csrf=/);
  assert.match(login.headers.get('set-cookie'), /HttpOnly/);
  assert.match(login.headers.get('content-security-policy'), /accounts\.google\.com\/gsi\/client/);
  assert.ok((await login.text()).includes(clientId));
  for (const [path, type] of [['/login.js', 'text/javascript'], ['/login.css', 'text/css'], ['/robots.txt', 'text/plain']]) {
    const response = await worker.fetch(request(path), { ...env, ASSETS });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), new RegExp(type));
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  }
  for (const path of ['/index.html', '/smoke.js', '/404.html']) {
    const response = await worker.fetch(request(path), { ...env, ASSETS });
    assert.equal(response.status, 302, path + ' must redirect to login without a valid session');
    assert.equal(response.headers.get('location'), fixtureSite + '/');
    assert.match(response.headers.get('set-cookie') || '', /Max-Age=0/);
  }
  const api = await worker.fetch(request(inventory), { ...env, ASSETS });
  assert.equal(api.status, 401);
  assert.deepEqual(await api.json(), { success: false, error: 'Sign-in required' });
});

test('Google login validates CSRF, issuer, audience, signature, verified email and creates an HttpOnly session', async t => {
  const { response, credential } = await loginForSession(t);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, redirect: '/index.html' });
  const sessionCookie = cookieFromResponse(response, '__Host-shweta_google_session');
  const sessionHeader = response.headers.getSetCookie().find(value => value.startsWith('__Host-shweta_google_session='));
  assert.match(sessionHeader, /HttpOnly; SameSite=Strict/);
  assert.match(sessionHeader, /Secure/);
  assert.equal(sessionCookie.split('=')[1], credential);

  const page = await worker.fetch(request('/index.html', { headers: { Cookie: sessionCookie } }), { ...env, ASSETS });
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('cache-control'), 'private, no-store');
  assert.equal(await page.text(), files.get('index.html'));

  const smoke = await worker.fetch(request('/smoke.js', { headers: { Cookie: sessionCookie } }), { ...env, ASSETS });
  assert.equal(smoke.status, 200);
  assert.match(await smoke.text(), /api\/inventory/);
});

test('wrong Google account, mismatched CSRF and cross-origin login requests are denied', async t => {
  resetGoogleJwksCacheForTests();
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ keys: [googleJwk] }, { headers: { 'Cache-Control': 'public, max-age=300' } })
  );
  const loginPage = await worker.fetch(request('/'), { ...env, ASSETS });
  const html = await loginPage.text();
  const csrfToken = html.match(/name="login-csrf-token" content="([a-f0-9]{64})"/)?.[1];
  const csrfCookie = cookieFromResponse(loginPage, '__Host-shweta_google_csrf');

  const badCsrf = await worker.fetch(request('/auth/google', {
    method: 'POST',
    headers: { Origin: fixtureSite, 'Content-Type': 'application/json', 'X-SS-CSRF': 'wrong', Cookie: csrfCookie },
    body: JSON.stringify({ credential: signGoogleCredential('astitvatiwariyash@gmail.com'), csrfToken })
  }), { ...env, ASSETS });
  assert.equal(badCsrf.status, 403);

  const wrongOrigin = await worker.fetch(request('/auth/google', {
    method: 'POST',
    headers: { Origin: 'https://attacker.example', 'Content-Type': 'application/json', 'X-SS-CSRF': csrfToken, Cookie: csrfCookie },
    body: JSON.stringify({ credential: signGoogleCredential('astitvatiwariyash@gmail.com'), csrfToken })
  }), { ...env, ASSETS });
  assert.equal(wrongOrigin.status, 403);

  const wrongEmail = await worker.fetch(request('/auth/google', {
    method: 'POST',
    headers: { Origin: fixtureSite, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json', 'X-SS-CSRF': csrfToken, Cookie: csrfCookie },
    body: JSON.stringify({ credential: signGoogleCredential('someone-else@gmail.com'), csrfToken })
  }), { ...env, ASSETS });
  assert.equal(wrongEmail.status, 401);
});

test('signed-in Worker proxies only permitted fixture routes and rejects payment routes', async t => {
  const { response, network } = await loginForSession(t);
  assert.equal(response.status, 200);
  const sessionCookie = cookieFromResponse(response, '__Host-shweta_google_session');
  const usedNonces = new Set();
  network.onUpstream = async (input, options) => {
    const target = new URL(String(input));
    assert.equal(target.origin, origin);
    assert.equal(options.redirect, 'error');
    const headers = new Headers(options.headers);
    const nonce = headers.get(WORKER_HEADERS.nonce);
    assert.match(nonce, /^[0-9a-f]{64}$/);
    assert.equal(usedNonces.has(nonce), false);
    usedNonces.add(nonce);
    const fields = Object.values(WORKER_HEADERS);
    if (options.method === 'POST') fields.push('content-type');
    assert.deepEqual([...headers.keys()].sort(), fields.sort());
    assert.equal(verifyStagingWorkerRequest({
      headers: Object.fromEntries(headers), method: options.method, pathname: target.pathname,
      body: options.body ?? '', secret, audience
    }), true);
    return Response.json(target.pathname === inventory
      ? { success: true, inventory: {}, diagnostic: secret }
      : { success: true, currency: 'INR', totalNumeric: 100, diagnostic: secret });
  };

  const get = await worker.fetch(request(inventory, { headers: { Cookie: sessionCookie } }), { ...env, ASSETS });
  assert.equal(get.status, 200);
  assert.deepEqual(await get.json(), { success: true, inventory: {} });

  const post = await worker.fetch(request(quote, {
    method: 'POST',
    headers: { Cookie: sessionCookie, Origin: fixtureSite, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
    body: JSON.stringify({ country: 'India', items: [] })
  }), { ...env, ASSETS });
  assert.equal(post.status, 200);
  assert.deepEqual(await post.json(), { success: true, currency: 'INR', totalNumeric: 100 });

  for (const [path, options, expected] of [
    ['/api/payment/webhook', { method: 'POST', headers: { Cookie: sessionCookie, Origin: fixtureSite } }, 404],
    ['/api/checkout/create-order', { method: 'POST', headers: { Cookie: sessionCookie, Origin: fixtureSite } }, 404],
    [inventory + '?x=1', { headers: { Cookie: sessionCookie } }, 400],
    [quote, { method: 'POST', headers: { Cookie: sessionCookie, Origin: 'https://attacker.example', 'Content-Type': 'application/json' }, body: '{}' }, 403],
    [inventory, { headers: { Cookie: sessionCookie }, method: 'HEAD' }, 404]
  ]) assert.equal((await worker.fetch(request(path, options), { ...env, ASSETS })).status, expected);
});

test('logout clears the short-lived session and missing API signing secret fails closed', async t => {
  const { response } = await loginForSession(t);
  const sessionCookie = cookieFromResponse(response, '__Host-shweta_google_session');

  const logout = await worker.fetch(request('/auth/logout', {
    method: 'POST',
    headers: { Cookie: sessionCookie, Origin: fixtureSite, 'Sec-Fetch-Site': 'same-origin' }
  }), { ...env, ASSETS });
  assert.equal(logout.status, 200);
  assert.match(logout.headers.getSetCookie().find(value => value.startsWith('__Host-shweta_google_session=')), /Max-Age=0/);

  const noSecretEnv = { ...env, STAGING_WORKER_SIGNING_SECRET: undefined };
  const unavailable = await worker.fetch(request(inventory, { headers: { Cookie: sessionCookie } }), { ...noSecretEnv, ASSETS });
  assert.equal(unavailable.status, 503);
});

test('Render fixture identity remains separate and v2 signature contract enforces timestamp and nonce', () => {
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
