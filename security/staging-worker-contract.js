export const WORKER_AUDIENCE = 'shweta-studio-checkout-fixture';
export const WORKER_MAX_BODY_BYTES = 50000;
export const WORKER_SIGNATURE_WINDOW_SECONDS = 60;
export const WORKER_HEADERS = Object.freeze({
  timestamp: 'x-shweta-worker-timestamp',
  audience: 'x-shweta-worker-audience',
  nonce: 'x-shweta-worker-nonce',
  signature: 'x-shweta-worker-signature'
});

export function hasWorkerSigningSecret(secret) {
  return typeof secret === 'string' && secret.trim() === secret && secret.length >= 32;
}

export function isWorkerJson(contentType) {
  return /^application\/json\s*(?:;\s*charset\s*=\s*(?:utf-8|"utf-8")\s*)?$/i.test(contentType ?? '');
}

export function workerSigningPayload(timestamp, method, pathname, audience, bodyHash, nonce) {
  return JSON.stringify(['shweta-staging-worker-v2', timestamp, method, pathname, audience, bodyHash, nonce]);
}
