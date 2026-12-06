import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { STAGING_CHECKOUT_FIXTURE_RENDER_SERVICE_NAME } from '../security/deployment-environment.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const expectedOrigin = 'https://' + STAGING_CHECKOUT_FIXTURE_RENDER_SERVICE_NAME + '.onrender.com';
const origin = process.env.STAGING_API_ORIGIN;
if (origin !== expectedOrigin) {
  throw new Error('STAGING_API_ORIGIN must exactly match the dedicated checkout fixture HTTPS origin.');
}

const output = path.resolve(process.argv[2] || path.join(root, 'staging-build'));
const template = await readFile(path.join(root, 'netlify.staging.toml'), 'utf8');
// A fresh output directory prevents old files from leaking into the publish set.
await mkdir(output);
await mkdir(path.join(output, 'public'));
await mkdir(path.join(output, 'edge-functions', '_shared'), { recursive: true });
for (const name of ['404.html', 'index.html', 'robots.txt', 'smoke.js']) {
  await copyFile(path.join(root, 'staging/site', name), path.join(output, 'public', name));
}
await copyFile(path.join(root, 'staging/edge-functions/staging-api-guard.js'),
  path.join(output, 'edge-functions/staging-api-guard.js'));
await copyFile(path.join(root, 'security/staging-smoke-routes.js'),
  path.join(output, 'edge-functions/_shared/staging-smoke-routes.js'));
await writeFile(path.join(output, 'netlify.toml'), template.replaceAll('__STAGING_API_ORIGIN__', origin));
console.log('Prepared staging publish workspace at ' + output);
