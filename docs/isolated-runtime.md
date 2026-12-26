# Isolated API packaging and two-role fixture

This is an undeployed candidate. Do not apply render.yaml (paid resources).

Build: `docker build -t shweta-runtime .`. The image uses Node 24.22.1,
Debian bookworm and libpq 18.7. It compiles the locked native addon, checks
Pool/Client loading and linkage, and runs as `node`. CMD starts the API;
it never migrates. PORT is supplied by the host. /healthz remains liveness;
fixture identity and privilege verification precede listening. SIGTERM drains
HTTP and closes the shared pool with a 15-second failure deadline.

Provisioning, performed separately only after approval, must create a NEW empty
shweta_studio_checkout_test database owned by a provisioning identity. Neither
operational role owns the database. Revoke PUBLIC database CREATE/TEMP/CONNECT;
grant CONNECT to two distinct NOINHERIT logins with no memberships or elevated
role attributes. Set their database-local search_path to public. Revoke PUBLIC
schema CREATE; transfer public schema ownership to the migration role and grant
USAGE to the app. Provisioner owns shweta_fixture_meta.database_identity and its
immutable checkout_fixture_database marker; both operational roles get only
schema USAGE and marker SELECT. Do not clone customer or artwork data.

For the migration role's future objects in public, default privileges grant
app SELECT/INSERT/UPDATE on tables and USAGE/SELECT on sequences; no DELETE,
TRUNCATE, REFERENCES or TRIGGER. Migration tracking is explicitly reduced to
SELECT for app by db-migrate. Migration ownership includes DDL on public only.
No operational role receives database CREATE or TEMP. Review every future
migration's grants; tables outside this schema receive no default grant.

Configuration: existing isolated fixture gates and STAGING_TEST_DATABASE_* names
remain. Add STAGING_TEST_ROLE_MODE=separate and STAGING_TEST_MIGRATION_USER.
Only migration processes receive STAGING_TEST_MIGRATION_URL. The application
URL and migration URL must match the exact approved hostname, port and database
and have different configured users. Both processes use the same immutable
identity marker. Run initialize-staging-test-db.js to verify provisioning, then
run db-migrate.js separately. Remove migration URL before launching the API.
Runtime starts with the app credential only; the migration username is not a
credential. In Neon mode both URL paths retain native TLS and channel binding
requirements. The legacy single-role JS fixture remains for compatibility;
Neon fixture mode requires separation and never falls back to it.

Actual Neon access and Render deployment are NOT part of these tests. CI uses
loopback PostgreSQL and temporary certificates, including a Neon-shaped alias.
Never copy that alias or CA into a hosted configuration. Native system trust,
mandatory channel binding and verify-full remain enabled.

Orders, reservations and webhook event state reside in PostgreSQL. Retries are
handled by existing verified payment paths; this change does not add an external
reconciliation worker. A delayed captured payment after cancellation/expiry
requires separate operational review. Render Free sleep can exceed Razorpay's
webhook deadline. Test retry recovery and ambiguous payments before live use.
The image and RSS measurements are CI evidence only, not Render compatibility.
Do not use filesystem persistence, migrate on startup, or add keepalive traffic
as a substitute for an availability plan. Export and restore-test independent
backups before retaining any hosted data. Keep credentials outside Git/images.

Next approval: exact new Free Render service and empty Neon project, reviewed
provisioning SQL, separate credentials and spend controls. Then database-only
TLS/identity/permissions/startup checks; Test Mode checkout requires its own
approval. No real payment or deployment is authorized by this document.

## Dedicated infrastructure smoke fixture

Use the reserved staging identity `shweta-studio-checkout-fixture-api`.
This identity requires both fixture gates and serves only signed
`GET /api/inventory` and `POST /api/checkout/quote`, plus `GET /healthz`.
The API rejects all other API paths and methods, including direct payment
webhooks. This service identity is for infrastructure checks only.

One Cloudflare Worker, `shweta-studio-checkout-fixture`, serves the four
existing smoke-site files through Workers Static Assets. The dedicated
`wrangler.staging.jsonc` configuration binds `ASSETS`, uses a real 404 page,
and runs the Worker before routing `/api` and `/api/*`. Legacy staging
configuration and its tests remain for existing Netlify deployments.

The Worker proxies only `GET /api/inventory` and `POST /api/checkout/quote`,
without query strings, to the fixed candidate Render HTTPS origin. It
rejects other API methods and routes with 404. Quotation accepts a JSON
object up to 50,000 bytes. Inventory uses an empty request body. The proxy
rebuilds outbound headers, refuses redirects, and returns a small public
response with no-store caching and no upstream error details. Render
independently applies the same route restrictions and verifies the signature
before using the raw signed bytes to parse JSON.

The signature is lowercase hex HMAC-SHA256 over the UTF-8 JSON serialization
of the ordered array
`["shweta-staging-worker-v2", timestamp, method, pathname, audience, bodyHash, nonce]`.
Each element is a string. The timestamp is canonical Unix seconds, the
method and pathname are exact, and the body hash is lowercase hex SHA-256 of
the forwarded bytes, including the empty body for GET. Headers are
`X-Shweta-Worker-Timestamp`, `X-Shweta-Worker-Audience` and
`X-Shweta-Worker-Signature` and `X-Shweta-Worker-Nonce`. Each request uses 32 random bytes encoded as lowercase hex. Render validates the signature and timestamp before atomically claiming the nonce in its fixture-only PostgreSQL ledger. Claims persist across restarts, expire after the acceptance window, and are capped at 4096 live entries. Duplicate or expired claims are rejected; unavailable replay storage fails closed. The two operations create no orders or payments. Mutating routes remain forbidden.

| Target | Configuration |
|---|---|
| Worker variables | `STAGING_API_ORIGIN` is the exact verified Render origin. `STAGING_WORKER_AUDIENCE` is `shweta-studio-checkout-fixture`. |
| Worker secret | `STAGING_WORKER_SIGNING_SECRET` |
| Render variables and secret | `STAGING_TEST_CLOUDFLARE_WORKER_AUDIENCE` is the same audience. `STAGING_TEST_CLOUDFLARE_PROXY_SIGNING_SECRET` holds the same secret. |

Only the dedicated Render fixture identity uses this Worker contract. It
requires both staging gates, separate database logins and the expected
database identity. Hosted connections require the native Neon driver with
TLS and channel binding. No Razorpay credentials are needed by this fixture.
Legacy service and production authentication continue to use their existing
configuration. Phase 4C must supply the shared secret through the provider
secret stores, outside repository files, assets, build output and logs.

After separate provisioning authorization, use
`db/staging-checkout-provisioning.sql` with psql on the new empty project.
The provisioner supplies the expected hostname, provisioner role name,
maintenance database name, two distinct client-generated SCRAM verifiers and
the marker through the script's documented environment names. Use the direct Neon endpoint and enforce
libpq system trust, hostname verification and required channel binding.
Set `STAGING_PROVISION_MAINTENANCE_DB` to the independently verified starting
database, commonly `neondb`. The script reconnects explicitly with libpq `sslmode=verify-full`, required channel binding and (for Neon) `sslrootcert=system`, before permitting any mutation. Conventional PostgreSQL additionally checks server-side TLS; Neon terminates TLS at its proxy so client verification is authoritative. It checks the exact starting database, host and login. It creates the fixture database with connections
disabled, removes its PUBLIC privileges, then enables connections for the
owner. It configures roles, schema privileges and the marker in a separate
transaction. The script writes no ACLs to the maintenance database.

If any step fails, record the failing step and inspect the target's owner,
`datallowconn`, ACL, roles, schema and marker using the provisioner. Database
creation and its initial ACL statements are outside the transaction, so a
failed run can leave a database behind even though roles, default privileges
and the marker rolled back. The script refuses an existing target. Keep the
partial database for review. Authorize recovery or a fresh disposable target
separately before retrying. Do not drop the database or weaken grants
automatically. Use the separate migration runner for the initializer and
migrations described above. Neither operational
credential belongs in the repository or image. Never pass the migration
credential to the API.

`npm run test:staging-provisioning` rehearses the actual SQL on a disposable
loopback PostgreSQL peer.

### Neon ownership and connection boundaries

A new Neon project's default database, commonly `neondb`, belongs to its
default role. Review the [Neon role model](https://neon.com/docs/manage/roles),
[database ownership](https://neon.com/docs/manage/databases), and
[privilege guidance](https://neon.com/docs/manage/database-access). The
provisioner needs the provider-supported ability to create a database and
SQL roles, grant and revoke temporary SET permission, and transfer the
fixture's public schema. Reject provisioning if those checks fail. Create the
operational logins through SQL. The Console and API can grant
`neon_superuser`; neither login may hold that or any other role membership.
PostgreSQL may keep a creator's ADMIN-only record over the created roles.
It must confer neither SET nor inheritance rights.

The rehearsal proves three different outcomes:

- An application session connects to the intended database, but an incorrect
  marker rejects startup before the server listens.
- With the synthetic maintenance database's default PUBLIC CONNECT, the
  app can connect. Fixture identity, object ownership, schema CREATE and
  access to protected data are independently rejected.
- In the CI-owned maintenance model only, removing PUBLIC CONNECT results in
  a connection-time server denial with SQLSTATE `42501`. A REVOKE from the
  app role alone leaves its effective PUBLIC CONNECT intact.

This is evidence for PostgreSQL's grant model. The actual Neon maintenance
database remains provider-dependent. In the independently authorized new
project, test connections separately from identity and privilege checks for
both operational logins. If a maintenance connection succeeds, verify the
absence of ownership, schema CREATE, protected DML and privileged membership
using synthetic records only. Record the observed outcome. Do not revoke
PUBLIC CONNECT or TEMP from the hosted maintenance database without an impact
review covering every affected provider and project role and separate approval.
If strict session-level isolation is required and cannot be demonstrated
safely, stop Phase 4C and record the blocker.

## Google sign-in and single-account enforcement

Cloudflare Zero Trust is not part of this staging authentication design. The
Worker uses Google Identity Services (Sign in with Google) and accepts only
the exact account `astitvatiwariyash@gmail.com`. The Google identity gate is
enforced by the Worker on every request; browser-side visibility checks are
not an access control.

The public root path serves only the minimal sign-in page and its sign-in
JavaScript/CSS. The staging dashboard, smoke JavaScript, 404 asset and API
routes require a valid Google ID token in the HttpOnly session cookie.
The login flow issues a random, HttpOnly, Secure, SameSite=Strict CSRF cookie,
places the matching one-time value in the no-store login HTML, and requires
the same value in the POST body and header. The Worker also validates the
same-origin Origin and Fetch Metadata headers. It never enables cross-origin
CORS.

The Worker validates the Google ID token's RS256 signature using Google's
rotating public JWK keys, cached according to the returned Cache-Control
max-age. It checks the exact OAuth client ID audience, accepted Google issuer,
expiration, issue time, verified email and stable subject. Only the allowlisted
email is accepted. The original Google ID token is stored only as an HttpOnly,
Secure, SameSite=Strict cookie with a maximum one-hour lifetime. It is never
returned in Worker responses, logged, stored in the repository or exposed to
browser JavaScript after the credential callback. Signing out clears the
session cookie. Expired sessions must sign in again.

The Google Client ID is public, not a client secret. `wrangler.staging.jsonc`
is configured with the Web application OAuth Client ID created for the
Personal-mode app. Treat this as public configuration, not a credential. The
current GIS ID-token flow does not exchange authorization codes and does not
need a Google OAuth client secret. A client secret was rotated during setup;
the old exposed secret was disabled and deleted. The replacement secret is not
used by this flow and must not be placed in Git, Wrangler vars or browser assets.
Do not request Google Drive, Gmail, Calendar or other Google API scopes; the
authentication-only identity claims are sufficient.

Create the Google Auth Platform application in **Personal mode** while signed
in as `astitvatiwariyash@gmail.com`. Personal mode is intended for this
single-account private staging use and is restricted to the Google account
that creates the app. This audience setting is one-time and cannot later be
converted to External or Internal; verify the creator account before selecting
it. Create a Web application OAuth Client ID and add only the final exact
`workers.dev` origin as an Authorized JavaScript origin. Do not add a redirect
URI because the popup JavaScript callback is used. If Google refuses the
Cloudflare origin because it is not an owned/verified domain, stop; do not
substitute the production domain, create DNS records or broaden the origin.
Do not publish the app or request sensitive scopes.

The Worker signs requests to the separate Render fixture only after a valid
Google session. The HMAC secret `STAGING_WORKER_SIGNING_SECRET` is optional
at Worker deployment time and required at runtime for the two API routes.
Without it, the API fails closed with 503; static staging sign-in and page
access can still be verified. Before the backend is connected, store the
exact shared HMAC secret in an approved password manager and configure the
same value in Cloudflare and the separately authorized Render service. Never
put it in Git, Wrangler vars, browser assets or logs.

`GET /api/inventory` and `POST /api/checkout/quote` remain the only signed
backend operations. Neither creates an order, reservation or payment.
State-changing operations require a separately reviewed anti-replay design.

## Cost and deployment constraints

Workers Free is the only permitted Cloudflare plan. The static asset router
is configured to run the Worker first for every request, so static page, CSS
and JavaScript requests now invoke the Worker and count against the Free
request allowance rather than using the unlimited static-asset-only path.
The published Free allowance is 100,000 Worker requests per day; if exceeded,
Free-tier requests can receive 429 responses. Do not upgrade or enable paid
overages. Verify actual account plan and usage before deployment and stop if
any payment method, paid plan or billing change is required. Google Identity
Services authentication must use the single-account Personal mode without
enabling paid Google Cloud products or associating a billing account.

### Dark deployment sequence

1. Confirm Workers Free remains active and no payment method or paid feature
   is enabled. Do not attempt Zero Trust enrollment.
2. Confirm Google Cloud Console is signed in as the exact allowlisted personal
   Gmail. Create the Google Auth Platform app in Personal mode only after
   re-confirming that creator identity. If Personal mode is unavailable, stop;
   do not choose External or Internal as a substitute.
3. The Google Auth Platform app has been created in Personal mode under the
   allowlisted account. Its Web application OAuth Client ID is configured with
   the planned exact `workers.dev` origin as its Authorized JavaScript origin;
   redirect URIs and additional Google API scopes are not used.
4. The public `GOOGLE_CLIENT_ID` is now populated in
   `wrangler.staging.jsonc` and asserted by the staging Worker test. Never
   include the generated Google OAuth client secret in source, build output,
   browser assets or logs.
5. Deploy only the reviewed feature-branch commit, only after separate
   deployment authorization. Keep `workers_dev: false` and
   `preview_urls: false`. Do not configure public routes, custom domains,
   preview URLs or automatic deployment.
6. Test the Worker Google login gate in its dark state if the platform allows
   it. If the dashboard requires publishing a URL before a useful
   authentication test is possible, stop and seek separate approval for the
   next exposure step; do not temporarily enable a public URL.
7. Only in a later separately authorized repository change may
   `workers_dev: true` be enabled. Keep `preview_urls: false`, verify the
   exact account origin and confirm the Google identity gate covers every
   request before deployment.

### Render deployment gate

1. **Repository/CI:** Check the reviewed code, CI conclusions and artifact
   configuration. Approve the exact Worker and Render commit before
   deployment. The previous Netlify-era pin does not support this contract.
2. **Provider configuration:** Verify Render assigned
   `shweta-studio-checkout-fixture-api` the candidate HTTPS hostname
   `shweta-studio-checkout-fixture-api.onrender.com`. Confirm Singapore, Free,
   auto-deploy off, and the repository Dockerfile. Inspect the approved initial
   deployment path for automatic deployment on creation. Pin the exact SHA
   and verify the resulting deploy record. A mutable tag or unverified
   image is insufficient.
3. **Live verification:** Verify the hostname and TLS certificate before
   configuring the Worker origin. Startup must use the application credential,
   perform no migrations and expose healthy `/healthz` only after identity
   and privilege verification. Confirm signed inventory GET and quotation
   POST, rejection of other API paths and methods, and blocking of payment
   creation, verification, cancellation and webhooks. Verify Cloudflare Access for every reachable URL and the proxy against
   the actual hosted endpoints. Confirm unsigned direct Render API requests
   fail and that the signed requests still cannot reach payment handlers.

Provider configuration and live checks require separate Phase 4C
authorization. Passing CI establishes repository readiness.
