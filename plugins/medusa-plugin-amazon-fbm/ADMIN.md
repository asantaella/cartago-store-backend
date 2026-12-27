# Admin routes and durable jobs

The Amazon FBM dashboard interface is exposed when the existing `AMAZON_FBM_ENABLED` plugin registration is enabled. It starts in dry-run, where it changes no Medusa inventory and writes nothing to Amazon. Writes can be activated in the `mock` environment; activation in `live` is refused unless the seller-bound [live write authorization](README.md#live-write-authorization) is configured. It never creates Medusa orders.

## Available interface

All paths are relative to `/admin/amazon-fbm`. Medusa Admin authentication is mandatory. The router applies the project's `admin_cors` origins (with credentials) before authentication, because Medusa mounts plugin routers ahead of its core `/admin` router; other origins receive no CORS headers. The installed v1 Passport strategies establish either `userId` (session/bearer) or `id` (Admin API token); the router normalizes that identity before checking explicit grants. Request bodies cannot select an actor, seller, environment, credentials or destination.

| Method and path | Explicit grants | Result |
| --- | --- | --- |
| `GET /overview` | `amazon_fbm.read` | Scoped health projection |
| `GET /orders`, `GET /orders/{id}` | `amazon_fbm.read` | Nonpersonal summaries, lines and dry-run issues |
| `GET /orders/{id}/customer` | `amazon_fbm.read` and `amazon_fbm.pii` | Transient, allowlisted personal detail |
| `GET /products`, `GET /incidents` | `amazon_fbm.read` | Scoped, paginated projections |
| `GET /jobs`, `GET /jobs/{id}` | `amazon_fbm.read` | Sanitized durable progress and issues |
| `POST /jobs`, `POST /jobs/{id}/retry` | `amazon_fbm.manage` | 202 with the durable job ID and status |
| `GET /settings`, `PATCH /settings` | `amazon_fbm.manage` | Versioned operational settings |
| `POST /connection/check` | `amazon_fbm.manage` | 200 read capability status |
| `POST /activation/preview`, `POST /activation/confirm` | `amazon_fbm.manage` | 202 activation review jobs |
| `PATCH /variants/{id}/buffer` | contract grants | Buffer override (see [Publication](PUBLICATION.md)) |

List filters, limits, offsets and allowlisted sort values follow [`contract/openapi.json`](contract/openapi.json). Limits are 1–100, offsets are nonnegative integers and marketplace filters must be enabled. Invalid or repeated filters are rejected before projection access. Projection ordering always adds the local ID as a stable tie-break.

`POST /jobs` accepts only `{"kind":"orders","marketplace_id":"market-1"}`, `offers` or `reconciliation`, with a required `Idempotency-Key` header. The example market must be configured; it is not a production default. Identical retries return the same job. Reusing the key with a different payload returns 409. Keys are namespaced by authenticated actor and command before the foundation queue applies seller/environment isolation. Stock jobs are queued internally by publication, not through `POST /jobs`.

`POST /incidents/{id}/resolve` (manage) queues one `incident_review` job and returns 202 `{"id","status"}`; it requires an `Idempotency-Key` namespaced by actor, command and incident. Identical retries return the same job; a different body under the same key returns 409. The body is `{"reason","expected_version","line_decisions"}`. At queue time and again inside the worker's fenced transaction the incident must be open at `expected_version` (else 409 `stale_review` / `already_resolved`). `mapping` and `integrity` incidents need exactly one decision per affected line, with `already_accounted_units` no greater than its outstanding units; other types accept none (409 `invalid_line_decisions`). The worker resolves only when the SKU now has exactly one matching variant (else the job fails with `mapping_unresolved`), then records `resolved_by` (Admin identity), `resolved_at` and `resolution_reason` and increments the version. Resolving an oversale unblocks the variant but never restocks or compensates the deficit. Accounted units enter the ledger only when stock writes are active; in dry-run they are recorded with the review command (`amazon_fbm_resolution`) for activation. Conflicts end the job `failed` with a controlled issue and apply nothing.

## Settings

One row per environment and seller is seeded from the plugin options on first use and is authoritative afterwards: changing the environment variables does not override it. Defaults: order polls every 300 s, reconciliation every 1800 s, automation off, warehouse `default`, mode `dry_run`. `PATCH` requires `expected_version` (409 when stale) and at least one other field. The enabled write mode is reported as `live` (the contract name, also in the `mock` environment) and cannot be set here. Setting `mode: "dry_run"` while active stops new writes and increments `activation_revision`; changing markets, warehouse or history cutoff while active does the same, because a new review is required. A new `default_buffer` while active queues publication for every linked variant.

## Activation

1. `POST /activation/preview` with `{"cutoff","marketplace_ids"}` and an `Idempotency-Key`. The markets must be exactly the enabled set (409 otherwise) and the cutoff not in the future. The job refreshes mapping from already captured orders (it reads nothing from Amazon). Each market needs a clean capture from the last 30 minutes, otherwise the job fails with `capture_required`: run a reconciliation first and `GET /jobs/{id}` returns `snapshot`: every open line since the cutoff with units not yet applied, valid for 30 minutes. `already_accounted_units` is prefilled from completed dry-run incident reviews. Lines needing review appear as `review_required`.
2. `POST /activation/confirm` with `{"snapshot_id","expected_version","line_decisions"}`: exactly one decision per snapshot line, `already_accounted_units` no greater than outstanding and 0 for `review_required` lines. 409 when incomplete, stale (order, line, variant, stock or settings changed, or expired) or in the `live` environment without the live write authorization. The worker rechecks everything, including the requester's manage grant; a failed job carries `stale_review`, `invalid_line_decisions`, `forbidden` or the ledger conflict, and applies nothing.

A successful confirmation records the accounted units, applies the remaining units to checkout stock, sets the history cutoff, switches to active mode, increments `activation_revision`, marks the used review decisions consumed and queues publication. Simulation records are never executed. `review_required` lines are not applied; resolve their incidents and the next order intake picks them up. Lines already in the ledger keep following Amazon after a later re-activation cutoff, so a cancel still releases stock.

## Intake, scheduling and retry

While active, the read worker applies captured lines to the [ledger](LEDGER.md) in the same fenced transaction as the capture, after rechecking mode and `activation_revision`. Ledger conflicts (`allocation_review_required`, `stale`, `variant_conflict`) become job and poll issues without aborting other lines. Orders purchased before activation that are first seen already shipped or canceled have no stock effect. Reconciliation also requeues publication of every matched variant.

`dist/jobs/amazon-fbm-schedule.js` runs every minute. Only with `automation_enabled` it enqueues an `orders` job per market once `order_poll_seconds` passed since the last successful poll, and a `reconciliation` job once `reconciliation_seconds` passed since the last one was queued, without stacking unfinished jobs.

`POST /connection/check` calls the order and offer read methods for the first enabled market and returns `connected`, `degraded` or `unavailable`. Personal detail and shared marketplace stock are not probed and are reported false.

`POST /jobs/{id}/retry` (with `Idempotency-Key`, no body) creates a new job with the same kind and marketplace for a `failed` or `partially_completed` read or stock job. Retrying a stock job also requeues every variant whose publication is `failed`, with a fresh attempt budget. Reviewed commands (incident review, activation) return 409; submit a new review.

## Run and recover work

A request only enqueues work; no request-local timer or detached promise executes it. A host-owned worker or bounded scheduler invokes the same exported interface:

```js
const { runOnce } = require('./src/admin');
const result = await runOnce(amazonFbmService);
```

Each invocation claims at most one durable job; the scheduled consumer drains up to ten per minute. It reads complete paged data through the configured client, outside database locks, then captures each marketplace in a lease-fenced transaction. The capture, sanitized progress and checkpoint commit together. Successful completion reuses `finishJob` in that transaction. A lost or expired lease rolls capture back; the next invocation can reclaim expired work and skip already durable marketplace captures. The internal `lease_lost` result is not an HTTP job status.

`reconciliation` reads orders and existing offers; in dry-run it publishes nothing. A marketplace failure does not discard other completed markets. Captured records requiring review produce `partially_completed`; wholly failed refreshes produce `failed`. Counts describe processed marketplaces, not applied stock units. The configured client owns bounded HTTP retries. After those are exhausted, failure is terminal and sanitized; operators may enqueue a fresh command with a new key. Expiry recovery is automatic on the next worker invocation, not an infinite retry loop.

## Personal-data safeguards

- Authorize both grants **before** resolving the order or calling Amazon. Management never implies personal-data access.
- Return `Cache-Control: no-store`, including errors. Discard undeclared provider fields recursively and always return null billing address with `not_available` availability.
- Persist only environment/seller scope, generated audit ID, Admin actor, local order ID, timestamp and controlled outcome. No buyer, address, provider response, credentials or raw exception enters audits or jobs.
- Record denied, successful, missing-order and unavailable outcomes. If auditing fails, do not release personal detail.
- The consuming dashboard must not cache or persist personal responses. Production audit retention and access policy remain an operational prerequisite.

## Verification

```sh
node --test plugins/medusa-plugin-amazon-fbm/test/admin.test.js
```

These tests use loopback HTTP, injected synthetic dependencies and disposable PostgreSQL clusters. They prove grants, PII audit/no-store behavior, query validation, actor-scoped idempotency, job progress, failure isolation and rollback when a lease expires during projection capture. Parent integration checks cover the actual client and projections together.

Medusa 1.20.11's installed `dist/loaders/plugins.js`, `registerApi`, requires the plugin's `dist/api` default factory and mounts its returned router. [`dist/api/index.js`](dist/api/index.js) provides that entrypoint; it needs no build or second feature flag. [`dist/migrations/1760000002000-amazon-fbm-admin.js`](dist/migrations/1760000002000-amazon-fbm-admin.js) creates scoped audit storage and adds durable read-job progress/checkpoints.
