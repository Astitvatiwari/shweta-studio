# Isolated API packaging and two-role fixture

This is an undeployed candidate. Do not apply render.yaml (paid resources).

Build: docker build -t shweta-runtime .. The image uses Node 24.22.1,
Debian bookworm and libpq 18.7. It compiles the locked native addon, checks
Pool/Client loading and linkage, and runs as node. CMD starts the API; it
never migrates. PORT is supplied by the host. /healthz remains liveness;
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

Use the reserved staging identity shweta-studio-checkout-fixture-api.
This identity requires both fixture gates and serves only signed
GET /api/inventory and POST /api/checkout/quote, plus GET /healthz.
The API rejects all other API paths and methods, including direct payment
webhooks. This service identity is for infrastructure checks only.

One Cloudflare Worker, shweta-studio-checkout-fixture, serves the existing
smoke-site files through Workers Static Assets. The dedicated
wrangler.staging.jsonc configuration binds ASSETS, uses a real 404 page,
and sets run_worker_first: true so every request reaches the Worker before
static asset delivery. This is required: the Worker must authenticate HTML,
JavaScript, CSS, robots and API requests rather than allowing asset matches
to bypass authentication.

## Google sign-in and single-account enforcement

Cloudflare Zero Trust is not part of this staging authentication design. The
Worker uses Google Identity Services (Sign in with Google) and accepts only
the exact account astitvatiwariyash@gmail.com. The Google identity gate is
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

The Google Client ID is public, not a client secret. The checked-in
GOOGLE_CLIENT_ID value is a configuration placeholder that must be replaced
with the actual Web OAuth Client ID before deployment. This GIS ID-token flow
does not exchange authorization codes and does not need a Google OAuth client
secret. Do not request Google Drive, Gmail, Calendar or other Google API scopes;
the authentication-only identity claims are sufficient.

Create the Google Auth Platform application in Personal mode while signed
in as astitvatiwariyash@gmail.com. Personal mode is intended for this
single-account private staging use and is restricted to the Google account
that creates the app. This audience setting is one-time and cannot later be
converted to External or Internal; verify the creator account before selecting
it. Create a Web application OAuth Client ID and add only the final exact
workers.dev origin as an Authorized JavaScript origin. Do not add a redirect
URI because the popup JavaScript callback is used. If Google refuses the
Cloudflare origin because it is not an owned/verified domain, stop; do not
substitute the production domain, create DNS records or broaden the origin.
Do not publish the app or request sensitive scopes.

The Worker signs requests to the separate Render fixture only after a valid
Google session. The HMAC secret STAGING_WORKER_SIGNING_SECRET is optional
at Worker deployment time and required at runtime for the two API routes.
Without it, the API fails closed with 503; static staging sign-in and page
access can still be verified. Before the backend is connected, store the
exact shared HMAC secret in an approved password manager and configure the
same value in Cloudflare and the separately authorized Render service. Never
put it in Git, Wrangler vars, browser assets or logs.

GET /api/inventory and POST /api/checkout/quote remain the only signed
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
3. Find the account's configured Cloudflare workers.dev subdomain. Create a
   Web application OAuth Client ID and register only the exact planned Worker
   origin as its Authorized JavaScript origin. No redirect URIs or additional
   Google API scopes are needed. If the domain cannot be authorized, stop
   without using production DNS or another domain.
4. Replace the public GOOGLE_CLIENT_ID placeholder in
   wrangler.staging.jsonc with the created client ID through a separate
   reviewed branch commit. The ID is public; never include the generated
   Google OAuth client secret.
5. Deploy only the reviewed feature-branch commit, only after separate
   deployment authorization. Keep workers_dev: false and preview_urls: false.
   Do not configure public routes, custom domains, preview URLs or automatic
   deployment.
6. Test the Worker Google login gate in its dark state if the platform allows
   it. If the dashboard requires publishing a URL before a useful
   authentication test is possible, stop and seek separate approval for the
   next exposure step; do not temporarily enable a public URL.
7. Only in a later separately authorized repository change may workers_dev:
   true be enabled. Keep preview_urls: false, verify the exact account origin
   and confirm the Google identity gate covers every request before deployment.

### Render deployment gate

1. Repository/CI: Check the reviewed code, CI conclusions and artifact
   configuration. Approve the exact Worker and Render commit before
   deployment. The previous Netlify-era pin does not support this contract.
2. Provider configuration: Verify Render assigned
   shweta-studio-checkout-fixture-api the candidate HTTPS hostname
   shweta-studio-checkout-fixture-api.onrender.com. Confirm Singapore, Free,
   auto-deploy off, and the repository Dockerfile. Inspect the approved initial
   deployment path for automatic deployment on creation. Pin the exact SHA
   and verify the resulting deploy record. A mutable tag or unverified
   image is insufficient.
3. Live verification: Verify the hostname and TLS certificate before
   configuring the Worker origin. Startup must use the application credential,
   perform no migrations and expose healthy /healthz only after identity
   and privilege verification. Confirm signed inventory GET and quotation
   POST, rejection of other API paths and methods, and blocking of payment
   creation, verification, cancellation and webhooks. Verify the Google
   identity gate and the proxy against actual hosted endpoints. Confirm
   unsigned direct Render API requests fail and signed requests still cannot
   reach payment handlers.

Provider configuration and live checks require separate Phase 4C
authorization.
