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
`["shweta-staging-worker-v1", timestamp, method, pathname, audience, bodyHash]`.
Each element is a string. The timestamp is canonical Unix seconds, the
method and pathname are exact, and the body hash is lowercase hex SHA-256 of
the forwarded bytes, including the empty body for GET. Headers are
`X-Shweta-Worker-Timestamp`, `X-Shweta-Worker-Audience` and
`X-Shweta-Worker-Signature`. Render uses constant-time digest comparison and
allows 60 seconds of clock skew in either direction. A correctly signed
request can be replayed inside that window. The two operations create no
orders or payments. State-changing operations require a separately reviewed
anti-replay design.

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
database, commonly `neondb`. The script checks the exact starting database,
host and login over TLS. It creates the fixture database with connections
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

### Cloudflare Access and Free-tier prerequisites

Before exposing any deploy, configure Worker-level Cloudflare Access for
both production and preview traffic. Set one Allow policy matching the
owner's exact email address, with unmatched users denied. Protect the
`workers.dev` endpoint and all version, deployment or preview URLs that can
be reached. Preview URLs are disabled in the checked-in config. Keep them
disabled unless their Access protection is verified. Confirm both signed-out
denial and signed-in owner access on every reachable URL, including static
assets and the API. The platform-level Access policy is the authentication
gate. Static Assets Workers cannot use `ctx.access`. Robots and noindex
remain indexing controls.

Check [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/)
and [Zero Trust plans](https://www.cloudflare.com/plans/zero-trust-services/)
against the account before provisioning. Workers Free currently allows
100,000 Worker requests per day and 10 ms of CPU per invocation. Static asset
requests served without Worker execution are free and unlimited. Check that
the owner-only Access configuration fits the selected Zero Trust plan and
that upstream Render and Neon usages fit their Free allowances. Stop if a
paid upgrade would be needed.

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
