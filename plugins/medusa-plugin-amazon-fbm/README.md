# Amazon FBM: order intake, stock ledger and publication

Node 22, Medusa 1.20.11, TypeORM 0.3.20 and PostgreSQL. Local package, no build.
It starts in dry-run, writing only plugin records. After an
[activation review](ADMIN.md#activation) in the `mock` environment, order
intake adjusts checkout stock through the [stock ledger](LEDGER.md) and
[publication](PUBLICATION.md) updates Amazon availability. Activation in `live`
is refused unless [live writes are authorized](#live-write-authorization). No
native orders or dashboard UI. Operations: [runbook](RUNBOOK.md).

## Local quick start

1. Start the [synthetic mock](../../mock/amazon-fbm/README.md).
2. In an isolated host, set `AMAZON_FBM_ENABLED=true`, `AMAZON_FBM_ENVIRONMENT=mock`,
   `AMAZON_FBM_SELLER_ID=seller-test`, `AMAZON_FBM_MARKETPLACE_IDS=market-1`.
   Default endpoint: `http://127.0.0.1:4010`. Use a separate database for development.
3. Apply the seven plugin migrations via the host migration process. Provision only
   the required scoped Admin grants. To exercise matching, use an existing test variant
   with SKU `SKU-EXACT-1`. The plugin does not create missing products.
4. With Redis scheduling available, start Medusa and enqueue a reconciliation via
   [Admin](ADMIN.md). The scheduled consumer checks once per minute for one queued job.
   Without scheduling the host must invoke `runOnce` explicitly or jobs stay pending.
   Automatic polling is scheduled only when `automation_enabled` is set in
   [settings](ADMIN.md#settings).
5. Inspect [proposed effects and mapping incidents](PROJECTIONS.md).
   The [OpenAPI document](contract/openapi.json) also describes future operations;
   [Admin](ADMIN.md) lists the implemented subset.

Optional backend-only variables: `AMAZON_FBM_DEFAULT_BUFFER` (nonnegative units,
default 0), `AMAZON_FBM_HISTORY_CUTOFF` (UTC ISO timestamp, default 30 days back),
and `AMAZON_FBM_ENDPOINT`. For separately authorized live reads select `live`,
set seller, comma-separated marketplace IDs, a supported regional Amazon HTTPS
origin and `AMAZON_FBM_CLIENT_ID`, `AMAZON_FBM_CLIENT_SECRET`, `AMAZON_FBM_REFRESH_TOKEN`.
Never point live credentials at a mock. No live access is required for tests.

## Opt-in registration

The host does not load this package by default. `AMAZON_FBM_ENABLED=true` adds
its absolute local path to `medusa-config.js`. Configure
`AMAZON_FBM_ENVIRONMENT=mock` (default; `live` is a separate database scope) and
`AMAZON_FBM_SELLER_ID` before resolving `amazonFbmService`. Missing or invalid
scope fails closed. No existing plugins or inventory providers are replaced.
`DEV_MODE` is not supported by this package; use normal Medusa runtime mode.

`capabilities()` reports `mode: dry-run`, `inventory_writes: false`,
`amazon_writes: false` and `host_write_guarantees_unproven` until a confirmed
activation. Selecting `live` only names a scope; without the authorization below
it cannot activate writes. Explicit reads use the configured destination.

### Live write authorization

`AMAZON_FBM_LIVE_WRITES_AUTHORIZED_FOR` (option `live_writes_authorized_for`)
must equal `AMAZON_FBM_SELLER_ID` exactly for activation and writes in `live`.
Any other value, or none, keeps the refusal: confirmation returns 409 and a
settings row edited to `active` still writes nothing. The value permits writes;
the settings mode decides whether they happen. With settings in `dry_run` it
activates nothing until an [activation review](ADMIN.md#activation) is
confirmed, but with settings already `active` writes resume at startup without a
new review. It is ignored in `mock` and read only at startup. Return settings to
`dry_run` before removing or setting it, and set it only after the
[runbook](RUNBOOK.md) checklist is complete.

Medusa discovers the checked-in `dist/services/amazon-fbm.js` entry and
`dist/migrations/1760000000000-amazon-fbm-foundation.js` migration. The service
entry loads `src/amazon-fbm.js` directly. Migrations do not run on plugin load.
The host migration command will discover them only after opt-in. Applying
migrations to a real database is a separate operational decision; the tests
below apply them only to a newly created isolated cluster.

## Administrative grants

`authorize(authenticatedAdmin, requiredPermissions)` checks explicit rows in
`amazon_fbm_grant`. Call it only after Medusa Admin authentication, taking the
identity from the authenticated request, **never from its body**. This internal
interface is not itself an authentication mechanism. An absent identity returns
401; missing, unknown or empty permissions return 403. All required permissions
must exist for the exact environment, seller and admin identity. Management
does not imply read or personal-data access.

There is intentionally no grant-management route or default grant. Trusted
operators must provision grants out of band after an access-control decision.
Tests replace the Passport identity provider with a fixture; verify real sessions before deployment.
See ADMIN.md for the implemented routes.

## Durable job primitives

Only the job command's kind and optional marketplace ID are accepted; arbitrary
payload fields are rejected. No raw Amazon data, customer data or credentials
are stored. Admin callers use:

- `enqueueJob(admin, {kind, marketplace_id?}, idempotencyKey)` requires manage.
  A scoped unique key produces the same persisted job on identical retries;
  changing the kind or marketplace under that key returns 409.
- `getJob(admin, id)` requires read and returns no lease token. A malformed UUID
  returns controlled `400 invalid_job_id`, never a raw database error.

Internal workers may use `claimJob(owner, leaseSeconds?)`,
`renewJob(id, token, leaseSeconds?)` and `finishJob(id, token)`. Durations are
integer seconds from 1 through 300 (default 60). Claims atomically select with
`FOR UPDATE SKIP LOCKED`, use database-clock expiry and issue a new opaque token
on every claim. Expired work can be reclaimed after a restart. Only the current,
unexpired token can renew or complete the same scoped job. Expiry is checked
after obtaining the row lock, including time spent waiting for that lock. No
database lock is held across a remote call because the worker fetches before its capture transaction.

**Limit:** expiring leases cannot stop a suspended old process from waking up.
The token fences these database updates, not arbitrary future stock or HTTP
side effects. Later workers must recheck ownership/generation in the same
transaction as local effects and implement durable transition idempotency;
remote writes need their own serialization and reconciliation. Read jobs checkpoint each marketplace. The read
worker claims a 300-second lease and renews it before each remote fetch and
before capture; if renewal fails it stops with `lease_lost` without capturing.
It does not renew during a fetch, so a single fetch longer than the lease is
still lost. `incident_review`, activation and `stock` jobs share the queue and
are dispatched to their own workers (see [Admin](ADMIN.md)).

## Verification

From the repository root, with the installed host dependencies and an
unprivileged PostgreSQL user:

```sh
node --test plugins/medusa-plugin-amazon-fbm/{test,contract}/*.test.js
# Include the separate OpenAPI contract checks as well:
npm --prefix plugins/medusa-plugin-amazon-fbm test
```

Tests require `initdb` and `pg_ctl`, defaulting to
`/usr/lib/postgresql/18/bin`; override only that directory with
`FBM_TEST_PG_BIN`. They create their own cluster with synthetic `fbm_test`
identity and a private Unix socket, disable TCP listeners, ignore `DATABASE_URL`
and `PG*`, stop each cluster, and print scratch paths for the parent to remove.
No existing database or account is required. Do not combine a PostgreSQL
connection URL with a socket in `database_extra`: the driver's URL parsing can
override the socket host. Tests construct explicit socket-only datasource
options instead.

Observed compatibility checks use Medusa's real package resolver, service
registrar, migration discovery, TypeORM execution, repositories, variant
inventory module, cart module and staged event module, not stock mocks:

1. Package discovery and container registration work without a build; existing
   host configuration stays unchanged unless opted in.
2. Core and plugin migrations execute on a fresh PostgreSQL 18 cluster. A repeat
   migration run does nothing. This does not prove compatibility with an
   existing production schema or its data.
3. With the host's default inventory modules absent, holding 2 of 5 through
   `reserveQuantity` changes legacy quantity to 3; `confirmInventory(4)` is
   false and actual `cart.addLineItem` rejects 4. Releasing 2 restores quantity
   and `confirmInventory(5)`. A real variant-updated event is staged.
4. **Unsafe host primitives are also characterized:** releasing the same
   synthetic hold twice raises quantity to 7, and reserving 8 then permits -1.
   The legacy methods supply neither persistent hold identity nor an
   insufficient-stock guard. No native reservation is mixed into this probe.
5. Permission separation, scoped isolation, concurrent command deduplication,
   competing job claims, restart reclamation and stale-token rejection are
   exercised against real PostgreSQL.

These are in-process host checks, not a running storefront/payment checkout,
full application startup, real warehouse validation, native inventory-module
coverage, delivery of staged events, stock-concurrency proof, or end-to-end
Amazon acceptance. Phase 3 therefore adds plugin-guarded atomic stock effects
with idempotent hold, conversion and release in the [ledger](LEDGER.md),
bypassing the unsafe host primitives. Runtime stock writes open only through
the activation review, and only in `mock`.
