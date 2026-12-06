import { isStagingSmokeRoute } from './_shared/staging-smoke-routes.js';

export default function guardStagingApi(request) {
  if (isStagingSmokeRoute(request.method, new URL(request.url).pathname)) return;
  return new Response('Not found', {
    status: 404,
    headers: { 'X-Robots-Tag': 'noindex, nofollow' }
  });
}
