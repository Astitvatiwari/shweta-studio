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

Build the staging deployment workspace with `npm run build:staging -- <new-directory>`
after setting `STAGING_API_ORIGIN` to the exact verified dedicated Render HTTPS
origin. The workspace contains its own `netlify.toml`, an Edge Function that
enforces the method and path policy before signed redirects, and a four-file
`public/` directory. Require Netlify visitor access controls for approved
testers across all deploy contexts before publication. Deploy only from this
workspace to the new staging site ID. The root Netlify configuration is for
the existing site.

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

### Netlify Free and tester access

[Netlify variable scopes](https://docs.netlify.com/build/environment-variables/overview/#scopes)
are available on Pro and Enterprise. On credit-based Free, variables apply
to all scopes, including Builds and Runtime. A signed-proxy variable on Free
is therefore also a build-process exposure. Do not put its value in Git,
the publish archive, manifest, browser JavaScript, or build logs. An approved
Pro upgrade for Runtime scoping or an approved alternative secret-management
and proxy design is required before publishing this fixture. This phase
implements neither and sets no hosted credentials.

The inspected Free team has one member. On credit-based Free, a
[private project](https://docs.netlify.com/manage/security/secure-access-to-sites/project-visibility/)
is visible only to the Team Owner, and
[password protection](https://docs.netlify.com/manage/security/secure-access-to-sites/password-protection/)
is unavailable. Identify the intended testers before provisioning. Owner-only
testing can use private visibility after verification; other testers need the
appropriate paid plan or a separately approved access design. Verify the site
and every relevant deploy context deny unauthenticated access and allow an
approved tester. Robots rules, noindex directives and an unlisted hostname
are insufficient. Keep the fixture unpublished until this gate is satisfied.

### Render deployment gate

1. **Repository/CI:** Check the reviewed code, CI conclusions and artifact
   manifest. The approved deployment pin recorded for this plan is
   `5062a9504209e196523a5ecce54ad814fb1ece53`. Obtain explicit approval of
   any replacement SHA before deployment.
2. **Provider configuration:** Verify Render assigned
   `shweta-studio-checkout-fixture-api` the candidate HTTPS hostname
   `shweta-studio-checkout-fixture-api.onrender.com`. Confirm Singapore, Free,
   auto-deploy off, and the repository Dockerfile. Inspect the approved initial
   deployment path for automatic deployment on creation. Pin the exact SHA
   and verify the resulting deploy record. A mutable tag or unverified
   image is insufficient.
3. **Live verification:** Verify the hostname and TLS certificate before
   configuring Netlify routing. Startup must use the application credential,
   perform no migrations and expose healthy `/healthz` only after identity
   and privilege verification. Confirm signed inventory GET and quotation
   POST, rejection of other API paths and methods, and blocking of payment
   creation, verification, cancellation and webhooks. Verify tester access
   and the proxy against the actual hosted endpoints.

Provider configuration and live checks require separate Phase 4C
authorization. Passing CI establishes repository readiness.
