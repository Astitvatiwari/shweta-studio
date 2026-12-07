const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
let cachedKeys = null;
let cachedKeysUntil = 0;

function decodeBase64Url(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('Invalid base64url');
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - normalized.length % 4) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

function decodeJsonSegment(value) {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decodeBase64Url(value)));
}

async function loadGoogleKeys(fetchImpl) {
  const response = await fetchImpl(GOOGLE_JWKS_URL, { headers: { Accept: 'application/json' } });
  if (!response.ok) throw new Error('Google public keys unavailable');
  const document = await response.json();
  if (!Array.isArray(document.keys)) throw new Error('Invalid Google public key set');
  const cacheControl = response.headers.get('cache-control') || '';
  const maxAge = Number(cacheControl.match(/(?:^|,)\s*max-age=(\d+)/i)?.[1] || 300);
  const seconds = Number.isFinite(maxAge) ? Math.min(86400, Math.max(30, maxAge)) : 300;
  cachedKeys = document.keys;
  cachedKeysUntil = Date.now() + seconds * 1000;
  return cachedKeys;
}

async function findGoogleKey(kid, fetchImpl) {
  let keys = cachedKeys && Date.now() < cachedKeysUntil ? cachedKeys : await loadGoogleKeys(fetchImpl);
  let key = keys.find(candidate => candidate.kid === kid && candidate.kty === 'RSA' &&
    candidate.alg === 'RS256' && candidate.use === 'sig');
  if (!key) {
    keys = await loadGoogleKeys(fetchImpl);
    key = keys.find(candidate => candidate.kid === kid && candidate.kty === 'RSA' &&
      candidate.alg === 'RS256' && candidate.use === 'sig');
  }
  return key || null;
}

/**
 * Verify Google's RS256 ID token and return only the claims required for a
 * short-lived, single-account staging session. Invalid tokens return null.
 */
export async function verifyGoogleIdToken(token, {
  clientId,
  allowedEmail,
  nowSeconds = Math.floor(Date.now() / 1000),
  fetchImpl = globalThis.fetch
} = {}) {
  try {
    if (typeof token !== 'string' || token.length < 100 || token.length > 12000 ||
        typeof clientId !== 'string' || !clientId.endsWith('.apps.googleusercontent.com') ||
        typeof allowedEmail !== 'string' || typeof fetchImpl !== 'function') return null;

    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const encodedHeader = parts[0];
    const encodedPayload = parts[1];
    const encodedSignature = parts[2];
    const header = decodeJsonSegment(encodedHeader);
    const claims = decodeJsonSegment(encodedPayload);

    if (header.alg !== 'RS256' || header.typ !== 'JWT' || typeof header.kid !== 'string' ||
        header.crit !== undefined) return null;
    if (claims.iss !== 'https://accounts.google.com' && claims.iss !== 'accounts.google.com') return null;
    if (claims.aud !== clientId || (claims.azp !== undefined && claims.azp !== clientId)) return null;
    if (!Number.isFinite(claims.exp) || claims.exp <= nowSeconds ||
        !Number.isFinite(claims.iat) || claims.iat > nowSeconds + 60 ||
        (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf > nowSeconds + 60))) return null;
    if (claims.email_verified !== true || typeof claims.email !== 'string' ||
        claims.email.trim().toLowerCase() !== allowedEmail.toLowerCase() ||
        typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 255) return null;

    const jwk = await findGoogleKey(header.kid, fetchImpl);
    if (!jwk) return null;
    const publicKey = await crypto.subtle.importKey(
      'jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']
    );
    const signature = decodeBase64Url(encodedSignature);
    const signingInput = new TextEncoder().encode(encodedHeader + '.' + encodedPayload);
    const valid = await crypto.subtle.verify(
      { name: 'RSASSA-PKCS1-v1_5' }, publicKey, signature, signingInput
    );
    if (!valid) return null;
    return { email: claims.email.trim().toLowerCase(), sub: claims.sub, exp: claims.exp };
  } catch {
    return null;
  }
}

export function resetGoogleJwksCacheForTests() {
  cachedKeys = null;
  cachedKeysUntil = 0;
}
