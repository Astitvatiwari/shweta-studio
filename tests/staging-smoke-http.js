import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { workerSigningPayload, WORKER_HEADERS } from '../security/staging-worker-contract.js';

export function signFixtureRequest(method, pathname, body, secret, audience, timestamp = String(Math.floor(Date.now() / 1000)), nonce = randomBytes(32).toString('hex')) {
  const hash = createHash('sha256').update(body ?? '').digest('hex');
  return {
    [WORKER_HEADERS.timestamp]: timestamp,
    [WORKER_HEADERS.audience]: audience,
    [WORKER_HEADERS.nonce]: nonce,
    [WORKER_HEADERS.signature]: createHmac('sha256', secret)
      .update(workerSigningPayload(timestamp, method, pathname, audience, hash, nonce)).digest('hex')
  };
}

export async function verifyStagingSmokeHttp(origin, env) {
  const secret = env.STAGING_TEST_CLOUDFLARE_PROXY_SIGNING_SECRET;
  const audience = env.STAGING_TEST_CLOUDFLARE_WORKER_AUDIENCE;
  const sign = (method, path, body, key = secret, target = audience, time) =>
    signFixtureRequest(method, path, body, key, target, time);
  const fetchRoute = (path, method = 'GET', body, signature = {}) => fetch(origin + path, {
    method, body, headers: { ...(body !== undefined && { 'Content-Type': 'application/json' }), ...signature },
    redirect: 'error'
  });

  const inventory = '/api/inventory';
  const quote = '/api/checkout/quote';
  const payload = '{ "country":"India", "note":"आ", "items":[{"inventoryCode":"SS-STAGE-TEST-001","purchaseType":"original","quantity":1}] }';
  const quoteSignature = sign('POST', quote, payload);
  assert.equal((await fetchRoute('/healthz')).status, 200);
  assert.equal((await fetchRoute(inventory, 'GET', undefined, sign('GET', inventory))).status, 200);
  assert.equal((await fetchRoute(inventory)).status, 403);
  assert.equal((await fetchRoute(quote, 'POST', payload, quoteSignature)).status, 200);
  assert.equal((await fetchRoute(quote, 'POST', payload, quoteSignature)).status, 403, 'repeated signed request is rejected');
  const simultaneous = sign('GET', inventory);
  const attempts = await Promise.all(Array.from({ length: 5 }, () => fetchRoute(inventory, 'GET', undefined, simultaneous)));
  assert.deepEqual(attempts.map(r => r.status).sort(), [200, 403, 403, 403, 403], 'only one concurrent use succeeds');
  const now = Math.floor(Date.now() / 1000);
  for (const invalid of [
    sign('POST', quote, payload, 'wrong'),
    sign('POST', quote, payload, secret, 'other-audience'),
    sign('POST', quote, payload, secret, audience, String(now - 61)),
    sign('POST', quote, payload, secret, audience, String(now + 90)),
    sign('GET', quote, payload),
    sign('POST', inventory, payload),
    { ...quoteSignature, [WORKER_HEADERS.signature]: 'f'.repeat(64) },
    { ...quoteSignature, [WORKER_HEADERS.signature]: 'x'.repeat(64) },
    { ...quoteSignature, [WORKER_HEADERS.timestamp]: 'invalid' },
    { ...quoteSignature, [WORKER_HEADERS.nonce]: randomBytes(32).toString('hex') },
    { ...quoteSignature, [WORKER_HEADERS.nonce]: '' }
  ]) assert.equal((await fetchRoute(quote, 'POST', payload, invalid)).status, 403);
  assert.equal((await fetchRoute(quote, 'POST', payload + ' ', quoteSignature)).status, 403);
  for (const [body, status] of [['', 400], ['{', 400], ['x'.repeat(50001), 413]]) {
    assert.equal((await fetchRoute(quote, 'POST', body, sign('POST', quote, body))).status, status);
  }
  assert.equal((await fetchRoute(inventory + '?test=1', 'GET', undefined, sign('GET', inventory))).status, 400);

  for (const path of [
    '/api/orders/original', '/api/orders/custom', '/api/checkout/create-order',
    '/api/checkout/verify-payment', '/api/payment/webhook', '/api/checkout/cancel-order', '/api/test/reset'
  ]) {
    for (const signature of [{}, sign('POST', path, payload)]) {
      const response = await fetchRoute(path, 'POST', payload, signature);
      assert.equal(response.status, 404, path);
      assert.match((await response.json()).error, /unavailable in the staging infrastructure fixture/);
    }
  }
  for (const path of ['/api', '/api/checkout/order-status', '/api/orders', '/api/inventory/item', '/api/unknown']) {
    assert.equal((await fetchRoute(path, 'GET', undefined, sign('GET', path))).status, 404);
  }
  assert.equal((await fetchRoute(inventory, 'OPTIONS')).status, 404);
  assert.equal((await fetchRoute(inventory, 'POST', '{}', sign('POST', inventory, '{}'))).status, 404);
  console.log('Staging runtime accepts signed inventory and quotation only and rejects direct and signed payment requests.');
}
