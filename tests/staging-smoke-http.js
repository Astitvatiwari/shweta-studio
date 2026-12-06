import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

function proxyToken(secret, siteUrl) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const claims = encode({ iss: 'netlify', site_url: siteUrl, exp: Math.floor(Date.now() / 1000) + 60 });
  const signed = encode({ alg: 'HS256' }) + '.' + claims;
  return signed + '.' + createHmac('sha256', secret).update(signed).digest('base64url');
}

export async function verifyStagingSmokeHttp(origin, env) {
  const secret = env.STAGING_TEST_NETLIFY_PROXY_SIGNING_SECRET;
  const site = env.STAGING_TEST_NETLIFY_SITE_URL;
  const signature = proxyToken(secret, site);
  const fetchRoute = (pathname, { method = 'GET', proxySignature, webhookSignature, payload } = {}) => {
    const headers = {};
    if (proxySignature) headers['x-nf-sign'] = proxySignature;
    if (webhookSignature) headers['x-razorpay-signature'] = webhookSignature;
    if (payload) headers['content-type'] = 'application/json';
    return fetch(origin + pathname, { method, headers, body: payload, redirect: 'error' });
  };

  assert.equal((await fetchRoute('/healthz')).status, 200);
  assert.equal((await fetchRoute('/api/inventory', { proxySignature: signature })).status, 200);
  assert.equal((await fetchRoute('/api/inventory')).status, 403);
  for (const invalid of [proxyToken('wrong-signing-key', site), proxyToken(secret, 'https://other.netlify.app')]) {
    assert.equal((await fetchRoute('/api/inventory', { proxySignature: invalid })).status, 403);
  }
  const quote = await fetchRoute('/api/checkout/quote', {
    method: 'POST',
    proxySignature: signature,
    payload: JSON.stringify({
      country: 'India',
      items: [{ inventoryCode: 'SS-STAGE-TEST-001', purchaseType: 'original', quantity: 1 }]
    })
  });
  assert.equal(quote.status, 200);
  assert.equal((await quote.json()).success, true);

  const webhook = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: 'synthetic' } } } });
  const webhookSignature = createHmac('sha256', env.RAZORPAY_WEBHOOK_SECRET).update(webhook).digest('hex');
  for (const pathname of [
    '/api/orders/original', '/api/orders/custom', '/api/checkout/create-order',
    '/api/checkout/verify-payment', '/api/payment/webhook', '/api/checkout/cancel-order', '/api/test/reset'
  ]) {
    for (const proxySignature of [undefined, signature]) {
      const response = await fetchRoute(pathname, { method: 'POST', proxySignature, webhookSignature, payload: webhook });
      assert.equal(response.status, 404, pathname);
      assert.match((await response.json()).error, /unavailable in the staging infrastructure fixture/);
    }
  }
  for (const pathname of ['/api', '/api/checkout/order-status', '/api/orders', '/api/inventory/item', '/api/unknown']) {
    assert.equal((await fetchRoute(pathname, { proxySignature: signature })).status, 404);
  }
  assert.equal((await fetchRoute('/api/inventory', { method: 'POST', proxySignature: signature, payload: '{}' })).status, 404);
  console.log('Staging runtime accepts signed inventory and quotation only and rejects direct and signed payment requests.');
}
