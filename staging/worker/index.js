import { STAGING_CHECKOUT_FIXTURE_RENDER_SERVICE_NAME } from '../../security/deployment-environment.js';
import { isStagingSmokeRoute } from '../../security/staging-smoke-routes.js';
import { verifyGoogleIdToken } from '../../security/google-id-token.js';
import {
  hasWorkerSigningSecret, isWorkerJson, workerSigningPayload, WORKER_AUDIENCE, WORKER_HEADERS, WORKER_MAX_BODY_BYTES
} from '../../security/staging-worker-contract.js';

const origin = 'https://' + STAGING_CHECKOUT_FIXTURE_RENDER_SERVICE_NAME + '.onrender.com';
const ALLOWED_EMAIL = 'astitvatiwariyash@gmail.com';
const SESSION_COOKIE = '__Host-shweta_google_session';
const CSRF_COOKIE = '__Host-shweta_google_csrf';
const GOOGLE_CLIENT_ID_PATTERN = /^[A-Za-z0-9-]+\.apps\.googleusercontent\.com$/;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const hex = bytes => Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');

function secureHeaders(extra = {}) {
  return {
    'Cache-Control': 'private, no-store',
    'Content-Security-Policy': [
      "default-src 'self'",
      "base-uri 'none'",
      "object-src 'none'",
      "frame-ancestors 'none'",
      "form-action 'self'",
      "script-src 'self' https://accounts.google.com/gsi/client",
      "style-src 'self' https://accounts.google.com/gsi/style",
      "frame-src https://accounts.google.com/gsi/",
      "connect-src 'self' https://accounts.google.com/gsi/",
      "img-src 'self' data:"
    ].join('; '),
    'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'X-Robots-Tag': 'noindex, nofollow',
    ...extra
  };
}

const json = (body, status = 200, extraHeaders = {}) => Response.json(body, {
  status,
  headers: secureHeaders(extraHeaders)
});
const failure = (status, error) => json({ success: false, error }, status);

function appendSecureHeaders(response) {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(secureHeaders())) headers.set(name, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function redirectTo(path, requestUrl, clearSession = false) {
  const headers = new Headers(secureHeaders({ Location: new URL(path, requestUrl).toString() }));
  if (clearSession) headers.append('Set-Cookie',
    SESSION_COOKIE + '=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0');
  return new Response(null, { status: 302, headers });
}

function cookieValue(request, name) {
  const header = request.headers.get('cookie') || '';
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim();
  }
  return '';
}

function makeRandomToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return hex(bytes);
}

function clientIdIsConfigured(value) {
  return typeof value === 'string' && GOOGLE_CLIENT_ID_PATTERN.test(value);
}

function sameOriginPost(request, url) {
  if (request.headers.get('origin') !== url.origin) return false;
  const fetchSite = request.headers.get('sec-fetch-site');
  return !fetchSite || fetchSite === 'same-origin';
}

async function readBody(stream, maximumBytes) {
  const chunks = [];
  let size = 0;
  if (stream) {
    const reader = stream.getReader();
    try {
      while (true) {
        const item = await reader.read();
        if (item.done) break;
        size += item.value.byteLength;
        if (size > maximumBytes) {
          await reader.cancel();
          return null;
        }
        chunks.push(item.value);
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

async function getSession(request, env) {
  const token = cookieValue(request, SESSION_COOKIE);
  if (!token || !clientIdIsConfigured(env.GOOGLE_CLIENT_ID)) return null;
  return verifyGoogleIdToken(token, {
    clientId: env.GOOGLE_CLIENT_ID,
    allowedEmail: ALLOWED_EMAIL
  });
}

async function serveLogin(request, env) {
  const session = await getSession(request, env);
  if (session) return redirectTo('/index.html', request.url);
  const asset = await env.ASSETS.fetch(new Request(new URL('/login.html', request.url)));
  if (!asset.ok) return failure(503, 'Staging sign-in unavailable');

  const csrfToken = makeRandomToken();
  const clientId = clientIdIsConfigured(env.GOOGLE_CLIENT_ID) ? env.GOOGLE_CLIENT_ID : '';
  const template = await asset.text();
  if (!template.includes('@@GOOGLE_CLIENT_ID@@') || !template.includes('@@LOGIN_CSRF_TOKEN@@')) {
    return failure(503, 'Staging sign-in unavailable');
  }
  const html = template.replace('@@GOOGLE_CLIENT_ID@@', clientId)
    .replace('@@LOGIN_CSRF_TOKEN@@', csrfToken);
  const headers = secureHeaders({ 'Content-Type': 'text/html; charset=utf-8' });
  headers['Set-Cookie'] = CSRF_COOKIE + '=' + csrfToken +
    '; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=600';
  return new Response(html, { status: 200, headers });
}

async function handleGoogleLogin(request, env, url) {
  if (!sameOriginPost(request, url)) return failure(403, 'Request rejected');
  if (!isWorkerJson(request.headers.get('content-type')) || request.headers.has('content-encoding')) {
    return failure(415, 'Unsupported content type');
  }
  if (!clientIdIsConfigured(env.GOOGLE_CLIENT_ID)) return failure(503, 'Google sign-in is not configured');

  let bytes;
  let body;
  try {
    bytes = await readBody(request.body, 16000);
    if (!bytes) return failure(413, 'Request body too large');
    body = JSON.parse(decoder.decode(bytes));
  } catch {
    return failure(400, 'Malformed sign-in request');
  }

  const csrfCookie = cookieValue(request, CSRF_COOKIE);
  if (!csrfCookie || typeof body.csrfToken !== 'string' || body.csrfToken.length !== 64 ||
      body.csrfToken !== csrfCookie || request.headers.get('x-ss-csrf') !== csrfCookie) {
    return failure(403, 'Request rejected');
  }
  if (typeof body.credential !== 'string' || body.credential.length > 12000) {
    return failure(400, 'Invalid sign-in response');
  }

  const identity = await verifyGoogleIdToken(body.credential, {
    clientId: env.GOOGLE_CLIENT_ID,
    allowedEmail: ALLOWED_EMAIL
  });
  if (!identity) return failure(401, 'Google account not authorized');

  const maxAge = Math.max(1, Math.min(3600, identity.exp - Math.floor(Date.now() / 1000)));
  const headers = new Headers(secureHeaders());
  headers.append('Set-Cookie', SESSION_COOKIE + '=' + body.credential +
    '; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=' + maxAge);
  headers.append('Set-Cookie', CSRF_COOKIE + '=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0');
  return new Response(JSON.stringify({ success: true, redirect: '/index.html' }), { status: 200, headers });
}

async function handleLogout(request, url) {
  if (!sameOriginPost(request, url)) return failure(403, 'Request rejected');
  const headers = new Headers(secureHeaders());
  headers.append('Set-Cookie', SESSION_COOKIE + '=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0');
  headers.append('Set-Cookie', CSRF_COOKIE + '=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0');
  return new Response(JSON.stringify({ success: true }), { status: 200, headers });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { method } = request;
    const { pathname } = url;

    if (pathname === '/' && method === 'GET') return serveLogin(request, env);

    if (['/login.js', '/login.css', '/robots.txt'].includes(pathname) && ['GET', 'HEAD'].includes(method)) {
      return appendSecureHeaders(await env.ASSETS.fetch(request));
    }

    if (pathname === '/auth/google') {
      if (method !== 'POST') return failure(405, 'Method not allowed');
      return handleGoogleLogin(request, env, url);
    }
    if (pathname === '/auth/logout') {
      if (method !== 'POST') return failure(405, 'Method not allowed');
      return handleLogout(request, url);
    }

    const isApi = pathname === '/api' || pathname.startsWith('/api/');
    const identity = await getSession(request, env);
    if (!identity) {
      if (isApi) return failure(401, 'Sign-in required');
      if (method === 'GET' || method === 'HEAD') return redirectTo('/', request.url, true);
      return failure(401, 'Sign-in required');
    }

    if (!isApi) return appendSecureHeaders(await env.ASSETS.fetch(request));

    if (!isStagingSmokeRoute(method, pathname)) return failure(404, 'Not found');
    if (url.href.includes('?')) return failure(400, 'Query strings are not supported');
    if (method === 'POST' && !sameOriginPost(request, url)) return failure(403, 'Request rejected');

    const secret = env.STAGING_WORKER_SIGNING_SECRET;
    if (env.STAGING_API_ORIGIN !== origin || env.STAGING_WORKER_AUDIENCE !== WORKER_AUDIENCE ||
        !hasWorkerSigningSecret(secret)) return failure(503, 'Staging proxy unavailable');
    if (request.headers.has('content-encoding') ||
        (method === 'POST' ? !isWorkerJson(request.headers.get('content-type')) : request.headers.has('content-type'))) {
      return failure(415, 'Unsupported content type or encoding');
    }

    let bytes;
    try {
      bytes = await readBody(request.body, WORKER_MAX_BODY_BYTES);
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
      const nonce = makeRandomToken();
      const payload = workerSigningPayload(timestamp, method, pathname, WORKER_AUDIENCE, bodyHash, nonce);
      const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      const signature = hex(await crypto.subtle.sign('HMAC', key, encoder.encode(payload)));
      const headers = {
        [WORKER_HEADERS.timestamp]: timestamp,
        [WORKER_HEADERS.audience]: WORKER_AUDIENCE,
        [WORKER_HEADERS.nonce]: nonce,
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
      const upstreamBody = await readBody(response.body, WORKER_MAX_BODY_BYTES);
      if (!upstreamBody) return failure(502, 'Staging backend unavailable');
      const result = JSON.parse(decoder.decode(upstreamBody));
      if (result?.success === true) {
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
