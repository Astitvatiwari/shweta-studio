import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { isStagingSmokeRoute } from './staging-smoke-routes.js';
import {
  hasWorkerSigningSecret, workerSigningPayload, WORKER_AUDIENCE, WORKER_HEADERS, WORKER_SIGNATURE_WINDOW_SECONDS
} from './staging-worker-contract.js';

export function verifyStagingWorkerRequest({ headers, method, pathname, body, secret, audience,
  nowSeconds = Math.floor(Date.now() / 1000) }) {
  if (!isStagingSmokeRoute(method, pathname) || !hasWorkerSigningSecret(secret) ||
      audience !== WORKER_AUDIENCE || headers[WORKER_HEADERS.audience] !== audience) return false;

  const timestamp = headers[WORKER_HEADERS.timestamp];
  const signature = headers[WORKER_HEADERS.signature];
  const nonce = headers[WORKER_HEADERS.nonce];
  if (typeof timestamp !== 'string' || !/^[1-9][0-9]{9}$/.test(timestamp) ||
      Math.abs(nowSeconds - Number(timestamp)) > WORKER_SIGNATURE_WINDOW_SECONDS ||
      typeof nonce !== 'string' || !/^[0-9a-f]{64}$/.test(nonce) ||
      typeof signature !== 'string' || !/^[0-9a-f]{64}$/.test(signature)) return false;

  const bodyHash = createHash('sha256').update(body).digest('hex');
  const expected = createHmac('sha256', secret)
    .update(workerSigningPayload(timestamp, method, pathname, audience, bodyHash, nonce)).digest();
  return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}
