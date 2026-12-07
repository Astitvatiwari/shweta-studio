import { STAGING_CHECKOUT_FIXTURE_RENDER_SERVICE_NAME } from '../../security/deployment-environment.js';
import { isStagingSmokeRoute } from '../../security/staging-smoke-routes.js';
import {
  hasWorkerSigningSecret, isWorkerJson, workerSigningPayload, WORKER_AUDIENCE, WORKER_HEADERS, WORKER_MAX_BODY_BYTES
} from '../../security/staging-worker-contract.js';

const origin = 'https://' + STAGING_CHECKOUT_FIXTURE_RENDER_SERVICE_NAME + '.onrender.com';
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const hex = bytes => Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
const json = (body, status = 200) => Response.json(body, { status, headers: {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow'
} });
const failure = (status, error) => json({ success: false, error }, status);

async function readBody(stream) {
  const chunks = [];
  let size = 0;
  if (stream) {
    const reader = stream.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > WORKER_MAX_BODY_BYTES) {
          await reader.cancel();
          return null;
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { method } = request;
    const { pathname } = url;
    if (pathname !== '/api' && !pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    if (!isStagingSmokeRoute(method, pathname)) return failure(404, 'Not found');
    if (url.href.includes('?')) return failure(400, 'Query strings are not supported');
    const secret = env.STAGING_WORKER_SIGNING_SECRET;
    if (env.STAGING_API_ORIGIN !== origin || env.STAGING_WORKER_AUDIENCE !== WORKER_AUDIENCE ||
        !hasWorkerSigningSecret(secret)) return failure(503, 'Staging proxy unavailable');
    if (request.headers.has('content-encoding') ||
        (method === 'POST' ? !isWorkerJson(request.headers.get('content-type')) : request.headers.has('content-type'))) {
      return failure(415, 'Unsupported content type or encoding');
    }

    let bytes;
    try {
      bytes = await readBody(request.body);
      if (!bytes) return failure(413, 'Request body too large');
      if (method === 'POST') {
        const value = JSON.parse(decoder.decode(bytes));
        if (!value || typeof value !== 'object' || Array.isArray(value)) return failure(400, 'Expected a JSON object');
      } else if (bytes.length) return failure(400, 'GET body is not supported');
    } catch {
      return failure(400, 'Malformed request body');
    }

    try {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const bodyHash = hex(await crypto.subtle.digest('SHA-256', bytes));
      const payload = workerSigningPayload(timestamp, method, pathname, WORKER_AUDIENCE, bodyHash);
      const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      const signature = hex(await crypto.subtle.sign('HMAC', key, encoder.encode(payload)));
      const headers = {
        [WORKER_HEADERS.timestamp]: timestamp,
        [WORKER_HEADERS.audience]: WORKER_AUDIENCE,
        [WORKER_HEADERS.signature]: signature
      };
      if (method === 'POST') headers['Content-Type'] = 'application/json';
      const response = await fetch(origin + pathname, {
        method, headers, body: method === 'POST' ? bytes : undefined, redirect: 'error'
      });
      if (!response.ok) {
        await response.body?.cancel();
        return response.status >= 400 && response.status < 500
          ? failure(response.status, 'Staging request rejected') : failure(502, 'Staging backend unavailable');
      }
      const result = JSON.parse(decoder.decode(await readBody(response.body)));
      if (result?.success === true) {
        // The fixture SKU is deliberately hidden from public inventory.
        if (method === 'GET' && result.inventory && Object.getPrototypeOf(result.inventory) === Object.prototype &&
            Object.keys(result.inventory).length === 0) return json({ success: true, inventory: {} });
        if (method === 'POST' && ['INR', 'USD'].includes(result.currency) && Number.isFinite(result.totalNumeric)) {
          return json({ success: true, currency: result.currency, totalNumeric: result.totalNumeric });
        }
      }
    } catch {
      // Provider/network errors and response bodies are never exposed.
    }
    return failure(502, 'Staging backend unavailable');
  }
};
