# Backend and database setup

The storefront remains a static Netlify site. The Node.js API and managed PostgreSQL database are configured separately on Render. These repository files do not create services. Applying `render.yaml` provisions billable Render resources, so do that only after approval.

## Staging configuration

1. Create a Render PostgreSQL database and Node web service in the same region. Keep the database private. Use a restricted runtime role for `DATABASE_URL` and the owner/migration connection only for `MIGRATION_DATABASE_URL`.
2. Set `ADMIN_API_KEY` to a randomly generated secret. Set the same high-entropy `NETLIFY_PROXY_SIGNING_SECRET` in Netlify and Render. Set `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, and `RAZORPAY_WEBHOOK_SECRET` to Razorpay **test-mode** values only. Keep `ALLOW_DEMO_CHECKOUT=false` when exercising Razorpay sandbox checkout.
3. Configure the backend custom domain `api.shwetastudio.com`, then set the Razorpay test webhook URL to `https://api.shwetastudio.com/api/payment/webhook` after staging is available.
4. Configure the Netlify site environment separately. Set `NETLIFY_PROXY_SIGNING_SECRET` with Runtime scope and add the deployed site origin to `STOREFRONT_ORIGINS`. `netlify.toml` signs and proxies `/api/*` through the custom API domain; DNS and service-domain activation are external setup steps. Razorpay webhooks bypass that proxy signature and must pass the independent Razorpay HMAC check.
5. Render runs `npm run db:migrate` before starting the service. Migrations are transactional and recorded in `schema_migrations`. The API explicitly selects PostgreSQL with `STORAGE_BACKEND=postgres`; production refuses to start if that mode or its database URL is missing. Netlify builds set `STORAGE_BACKEND=catalog` and compile from public `artworks.js` only; JSON files remain a development/test adapter only.

The schema stores order/customer documents as JSONB to preserve current response shapes, with indexed idempotency/payment identifiers, item rows, and payment event IDs. Inventory rows expose the reservation fields used by transactional `SELECT ... FOR UPDATE` operations.

## Environment variables

| Variable | Required | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | Yes | Managed PostgreSQL connection string; keep private. |
| `MIGRATION_DATABASE_URL` | Yes for hosted migration command | DDL-capable managed PostgreSQL URL, separate from the runtime role. |
| `PGSSLMODE` | Existing staging Render database only | Preserve the verified staging TLS configuration. Production Neon connections use strict sslmode=verify-full, sslrootcert=system, and channel_binding=require; do not set PGSSLMODE for production. |
| `PORT` | Supplied by Render | HTTP listener port. |
| `NODE_ENV` | Yes | Use `production` on the hosted API. |
| `CHECKOUT_RESERVATION_TTL_MS` | No | Checkout hold duration; defaults to 900000 ms. |
| `API_RATE_LIMIT_PER_PROXY` | No | Backend request ceiling per observed proxy IP per minute; configure edge-level per-visitor controls separately. |
| `ALLOW_DEMO_CHECKOUT` | No | Keep `false` in staging when validating Razorpay test checkout and in production. |
| `ADMIN_API_KEY` | Yes | Protects the existing administrative orders endpoint. |
| `NETLIFY_PROXY_SIGNING_SECRET` | Yes | Shared secret for Netlify's signed proxy and backend JWS verification. |
| `STOREFRONT_ORIGINS` | Yes | Comma-separated exact browser origins permitted by CORS. |
| `NETLIFY_SITE_URL` | No | Optional expected `site_url` claim for proxy-signature validation. |
| `RAZORPAY_KEY_ID` | For sandbox checkout | Razorpay test key ID. |
| `RAZORPAY_KEY_SECRET` | For sandbox checkout | Server-side payment signature and order secret. |
| `RAZORPAY_WEBHOOK_SECRET` | For webhook tests | Secret configured on the Razorpay test webhook. |

Do not place secrets in Netlify client variables or commit them. Netlify needs no database or Razorpay secret; its API rule is a same-origin proxy. Do not use local JSON files as the deployed transaction store.

## Migrations and rollback

Migrations are append-only and run in lexical order. `001_initial_schema.sql` is applied in a transaction; its filename is recorded only after successful DDL. Add a new numbered migration for future schema changes rather than editing an already-applied migration.

The destructive rollback is in `db/rollback/001_initial_schema.down.sql`. Before rollback, stop checkout traffic, make and verify a database backup, export orders and payment-event data, and confirm a restore has been tested. Run the down SQL manually only against the intended database; it drops inventory, orders, order items, and payment events. Rollback is not automatic and must not replace restoring a backup.

The existing staging runtime database role policy remains unchanged. Production uses the separate privilege matrix below, which excludes DELETE and keeps the migration connection out of the API service.

Render documents point-in-time recovery for paid Postgres instances, rather than scheduled daily logical backups. The repository does not create an external backup bucket or backup job. For a daily offsite copy, configure a scheduled `pg_dump` job to private object storage, alert on failures, and run a restore drill before handling real orders. PITR and offsite exports require the selected database plan and any storage service to be configured separately.

Render terminates HTTPS for its service domains and custom domains; Netlify should publish only HTTPS URLs. The API adds HSTS to production responses. Validate HTTPS and certificate behavior on the staging domains before launch.

## Local checks

Run `npm run test:all` for the available route, schema/store, and production-security suites. `npm run test:db-concurrency` uses a disposable schema inside a dedicated database configured by `TEST_DATABASE_URL`; never point it at production. Without that variable it reports a skip. The embedded test does not prove multi-connection locking behavior; the actual PostgreSQL concurrency suite is required before staging is considered verified.

### Disposable Render database for real concurrency tests

No database is created by this repository. To run the multi-connection test without paying for a database:

1. In Render Dashboard choose **New + → PostgreSQL**. Name it `shweta-studio-concurrency-test`, set database name to `shweta_studio_test`, choose the **Free** plan, and choose a region. Do not apply the paid Render blueprint.
2. The free database is temporary: Render documents 1 GB storage, 30-day expiration, and no backups. Use it only for synthetic tests, never for customer orders or production. If your workspace already has a free Render Postgres instance, do not create a second one; Render allows only one active free database per workspace.
3. In the database **Info → Networking** section, restrict external access to the public IPv4 address of the computer running the test as a `/32` CIDR. In **Connect**, copy the **External Database URL**; do not paste it into chat or commit it.
4. In PowerShell in the project directory, set the URL for this terminal session and run the concurrency suite:

   ```powershell
   $env:TEST_DATABASE_URL = "<paste the External Database URL here>"
   $env:PGSSLMODE = "require"
   npm run test:db-concurrency
   ```

   The test refuses database names that do not end in `_test`, creates a random isolated schema, exercises concurrent reservation, duplicate request, payment replay, and expiry behavior, then drops that schema. It does not change the database's other schemas.
5. Clear the terminal variable when finished with `Remove-Item Env:TEST_DATABASE_URL`. Delete the disposable database from Render when the test work is complete.

For any later Render-hosted API staging environment, use the database's **Internal Database URL** only in the backend service, and keep a separate least-privilege runtime role from the migration role. The free test instance must never be promoted to the production database.


## Production launch preparation

### Release and first-deployment verification

Commit 6e2fee694652439174359802d6ea1eaa9d40733a is the approved base commit, not the production deployment target. Pass 1 and Pass 2 changes remain local until reviewed and approved; the eventual deployment must use the final reviewed and approved commit containing those changes. The Blueprint's repository branch (fix/staging-webhook-isolation) is mutable, and branch configuration does not pin an immutable commit.

Before the first deployment, verify the final approved full commit SHA exists on that branch and matches the reviewed working tree. In Render, use Manual Deploy > Deploy a specific commit, enter that exact approved full SHA, and check the deploy details show the same commit. Keep auto-deploy off. After startup, verify RENDER_GIT_COMMIT matches the approved SHA before exposing the API through production Netlify routing. Do not sync the Blueprint as a substitute for this manual commit check.

This production configuration is separate from the staging service. The production Render blueprint is render.production.yaml; it is a local declaration only and must not be synced until production data is reconciled and the region and launch approvals are confirmed. Render assigns the API hostname after service creation; verify its HTTPS health endpoint before changing Netlify routing. The blueprint deliberately has no domain, database resource, migration URL, staging fixture setting, or PGSSLMODE entry. Automatic deploys are off.

Production routing blocker: the production API hostname is unverified. The checked-in netlify.toml currently sends /api/* to the staging API. Never route production traffic to the staging API. Keep netlify.toml and netlify.staging.toml unchanged until the production Render hostname is verified and a separate reviewed production proxy change is ready.

### Staging service identity gate

The root render.yaml declares the service identity shweta-studio-api. The deployment-environment.js allowlist currently rejects that identity. Verify the actual Render platform value RENDER_SERVICE_NAME for the active service before changing the allowlist; the Blueprint name alone is not proof of the deployed identity. Keep unknown identities rejected until that check is complete.

### Production data gate

Historical production orders, inventory states, customer records, and payment events have not been reconciled across the production site history, repository history, administrative exports, and backup metadata. Treat production data status as unknown. Do not create a fresh production database, run migrations, or seed inventory until those sources have been reconciled and an authorized record-preservation decision is documented.

The canonical catalogue is artworks.js: 38 artworks with 28 Available, 9 Available on Inquiry, and 1 Reserved. PostgreSQL catalogue seeding maps those canonical statuses, uses zero quantity and a manual-studio reservation for Reserved, and inserts with ON CONFLICT DO NOTHING. Available on Inquiry and Reserved items are not eligible for direct purchase. The seed is reached through the existing inventory read path; after the data gate is cleared, initialize and verify canonical inventory before routing customers to the production API. Never copy staging orders, payment events, or staging inventory statuses.

### Production environment variables

Set runtime values on the production Render API only, except the Netlify signing secret which must also be set as a Netlify Runtime secret for the production signed proxy. Do not place secrets in frontend build variables.

| Variable | Location | Requirement |
| --- | --- | --- |
| SHWETA_DEPLOYMENT_ENV | Render API | production; enables production-only startup checks |
| NODE_ENV | Render API | production |
| STORAGE_BACKEND | Render API | postgres |
| DATABASE_PROVIDER | Render API | neon; selects the strict Neon adapter |
| DATABASE_DRIVER | Render API | pg-native; required with DATABASE_PROVIDER=neon |
| DATABASE_URL | Render API | Neon pooled runtime connection using the shweta_prod_app role |
| STOREFRONT_ORIGINS | Render API | https://shwetastudio.com |
| ALLOW_DEMO_CHECKOUT | Render API | false |
| CHECKOUT_RESERVATION_TTL_MS | Render API | 900000 |
| API_RATE_LIMIT_PER_PROXY | Render API | 600 |
| ADMIN_API_KEY | Render API | restricted production administration key |
| NETLIFY_PROXY_SIGNING_SECRET | Render API and Netlify Runtime | same high-entropy secret on both services |
| RAZORPAY_KEY_ID | Render API | Razorpay Live Mode key; startup rejects non-live key IDs |
| RAZORPAY_KEY_SECRET | Render API | Live Mode API secret |
| RAZORPAY_WEBHOOK_SECRET | Render API | secret configured for the Live Mode webhook |
| MIGRATION_DATABASE_URL | Operator migration process only | direct Neon connection using the separate shweta_prod_migrator role |

The Neon runtime and migration connection strings must both retain sslmode=verify-full, sslrootcert=system, and channel_binding=require. Use the Neon-issued hostname so verify-full can validate it. Do not add PGSSLMODE; the existing adapter enforces the connection-string TLS options. The production Render service must set DATABASE_PROVIDER=neon and DATABASE_DRIVER=pg-native so sslmode=verify-full, sslrootcert=system, and channel_binding=require are enforced by libpq. Keep the runtime and migration role credentials separate. The runtime role must not own tables, have DDL privileges, or inherit the migrator role. The migrator role is used only for reviewed schema migrations.

The migration process must also set DATABASE_PROVIDER=neon and DATABASE_DRIVER=pg-native; otherwise the production guard or driver selection rejects the migration instead of falling back to node-postgres. Migration 002 adds the `refund_required` payment state for provider-confirmed captures that cannot fulfill an expired or unavailable reservation. It is append-only schema evolution and must be reviewed and applied through the controlled production migration process; it has not been run against any external database.

### Migration, grants, and inventory initialization

After historical data is reconciled and the production database is explicitly approved and provisioned:

1. After data reconciliation, create the dedicated production database through the approved Neon process. Run db/production-role-provisioning.sql as an authorized Neon administrator, then assign separate role passwords through the approved secure Neon credential workflow; no passwords belong in SQL files. Keep the runtime role restricted and the migration role separate.
2. In a controlled migration environment, set NODE_ENV=production and SHWETA_DEPLOYMENT_ENV=production, then provide MIGRATION_DATABASE_URL using the separate shweta_prod_migrator role. Keep MIGRATION_DATABASE_URL separate from DATABASE_URL and out of the API service. Run npm run db:migrate. Production migration execution refuses to fall back to DATABASE_URL and refuses enabled staging fixtures.
3. Apply db/production-runtime-grants.sql as shweta_prod_migrator. Runtime privileges are: inventory and orders SELECT/INSERT/UPDATE; order_items and payment_events SELECT/INSERT; schema_migrations no runtime privileges. The initial schema has no SERIAL/IDENTITY sequences. The script removes PUBLIC/runtime privileges first and sets global and public-schema default privileges for tables/sequences created by the migrator.
4. Run db/production-role-verification.sql read-only against the actual Neon production database with an authorized auditor. Verify role attributes, direct/indirect memberships, SET ROLE, object ownership, and effective privileges; actual Neon role verification is still required before launch. Then start the API with DATABASE_URL set only to the runtime role. The first inventory read seeds only the canonical artwork catalogue using the existing idempotent insert path. Verify all 38 codes and their canonical statuses through the API before changing the storefront route.
5. Keep the verified production API hostname out of Netlify configuration until Render has created the service and its HTTPS health endpoint has been confirmed. Then make a separate reviewed change to the production /api proxy; keep netlify.staging.toml pointed at staging.

### Backup and rollback gate

The repository does not configure a production backup job or prove that a restore has been tested. Before accepting real orders, confirm the selected Neon plan and project have an adequate recovery window, configure encrypted offsite logical backups, alert on backup failures, and complete a restore drill without overwriting production. Retain the approved code release and the last known-good deploy identifiers.

For an application rollback, stop new checkout traffic at the storefront route, roll back the API and frontend to their last known-good deploys, then verify order and payment-event reconciliation before reopening checkout. Keep schema changes additive and migrations append-only. Do not use the existing destructive down migration as a routine rollback; restoring from a verified Neon recovery point or tested backup is the data rollback path.
