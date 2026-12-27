# Amazon FBM: phase 1 foundation

Local, private JavaScript package for **Medusa 1.20.11 / TypeORM 0.3.20**.
No build, publication, Amazon connection, HTTP routes, subscribers, background
workers or stock-changing adapter is included. This is not a working FBM sync.
See [the specification](../../docs/amazon-fbm-spec.md) for subsequent phases.

## Opt-in registration

The host does not load this package by default. `AMAZON_FBM_ENABLED=true` adds
its absolute local path to `medusa-config.js`. Configure
`AMAZON_FBM_ENVIRONMENT=mock` (default; `live` is a separate database scope) and
`AMAZON_FBM_SELLER_ID` before resolving `amazonFbmService`. Missing or invalid
scope fails closed. No existing plugins or inventory providers are replaced.
`DEV_MODE` is not supported by this package; use normal Medusa runtime mode.

`capabilities()` always reports `mode: dry-run`, `inventory_writes: false`,
`amazon_writes: false`, and `host_write_guarantees_unproven`. No environment
variable or job can open this gate. Selecting `live` only names a scope; it
neither connects to Amazon nor activates writes.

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
HTTP enforcement and authenticated-route integration tests belong to the phase
that installs routes; this phase does not claim endpoint authorization coverage.
The separate OpenAPI contract is a future contract, not executable routes.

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
database lock is held across a remote call because this package makes none.

**Limit:** expiring leases cannot stop a suspended old process from waking up.
The token fences these database updates, not arbitrary future stock or HTTP
side effects. Later workers must recheck ownership/generation in the same
transaction as local effects and implement durable transition idempotency;
remote writes need their own serialization and reconciliation. Retry policy,
checkpoints, audit records and an actual scheduler are not implemented yet.
There is no production job execution loop.

## Verification

From the repository root, with the installed host dependencies and an
unprivileged PostgreSQL user:

```sh
node --test plugins/medusa-plugin-amazon-fbm/test/*.test.js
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
Amazon acceptance. Therefore stock writes remain closed. Phase 3 must supply
atomic guarded stock effects and idempotent release/conversion before any
activation decision. A hold-to-debit conversion is not implemented here.
