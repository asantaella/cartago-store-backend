# Read-only Admin routes and durable refresh jobs

Phase 2 exposes the read-only Amazon FBM dashboard interface when the existing `AMAZON_FBM_ENABLED` plugin registration is enabled. It never writes Amazon availability, changes Medusa inventory, creates Medusa orders or activates live mode.

## Available interface

All paths are relative to `/admin/amazon-fbm`. Medusa Admin authentication is mandatory. The router applies the project's `admin_cors` origins (with credentials) before authentication, because Medusa mounts plugin routers ahead of its core `/admin` router; other origins receive no CORS headers. The installed v1 Passport strategies establish either `userId` (session/bearer) or `id` (Admin API token); the router normalizes that identity before checking explicit grants. Request bodies cannot select an actor, seller, environment, credentials or destination.

| Method and path | Explicit grants | Result |
| --- | --- | --- |
| `GET /overview` | `amazon_fbm.read` | Scoped health projection |
| `GET /orders`, `GET /orders/{id}` | `amazon_fbm.read` | Nonpersonal summaries, lines and dry-run issues |
| `GET /orders/{id}/customer` | `amazon_fbm.read` and `amazon_fbm.pii` | Transient, allowlisted personal detail |
| `GET /products`, `GET /incidents` | `amazon_fbm.read` | Scoped, paginated projections |
| `GET /jobs`, `GET /jobs/{id}` | `amazon_fbm.read` | Sanitized durable progress and issues |
| `POST /jobs` | `amazon_fbm.manage` | 202 with the durable job ID and status |

List filters, limits, offsets and allowlisted sort values follow [`contract/openapi.json`](contract/openapi.json). Limits are 1–100, offsets are nonnegative integers and marketplace filters must be enabled. Invalid or repeated filters are rejected before projection access. Projection ordering always adds the local ID as a stable tie-break.

`POST /jobs` accepts only `{"kind":"orders","marketplace_id":"market-1"}`, `offers` or `reconciliation`, with a required `Idempotency-Key` header. The example market must be configured; it is not a production default. Identical retries return the same job. Reusing the key with a different payload returns 409. Keys are namespaced by authenticated actor and command before the foundation queue applies seller/environment isolation. Stock jobs, variant-scoped publication, activation, settings writes, incident resolution and job retry routes are intentionally not implemented in phase 2.

## Run and recover work

A request only enqueues work; no request-local timer or detached promise executes it. A host-owned worker or bounded scheduler invokes the same exported interface:

```js
const { runOnce } = require('./src/admin');
const result = await runOnce(amazonFbmService);
```

Each invocation claims at most one durable job. It reads complete paged data through the configured client, outside database locks, then captures each marketplace in a lease-fenced transaction. The capture, sanitized progress and checkpoint commit together. Successful completion reuses `finishJob` in that transaction. A lost or expired lease rolls capture back; the next invocation can reclaim expired work and skip already durable marketplace captures. The internal `lease_lost` result is not an HTTP job status.

`reconciliation` reads orders and existing offers; it publishes nothing. A marketplace failure does not discard other completed markets. Captured records requiring review produce `partially_completed`; wholly failed refreshes produce `failed`. Counts describe processed marketplaces, not applied stock units. The configured client owns bounded HTTP retries. After those are exhausted, failure is terminal and sanitized; operators may enqueue a fresh command with a new key. Expiry recovery is automatic on the next worker invocation, not an infinite retry loop.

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
