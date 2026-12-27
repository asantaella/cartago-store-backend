# Amazon FBM for Medusa 1.20.11 — technical specification

**Status:** MVP design, not an installed integration. Medusa owns stock. Amazon owns orders and fulfillment. The plugin reads Amazon sales, adjusts Medusa inventory once per line transition and publishes safe availability to existing FBM offers. It never creates a Medusa order.

Review [host compatibility](#host-compatibility) before enabling writes, [inventory rules](#inventory-rules) before implementing workers, and [the Admin contract](#admin-contract) before building the separate dashboard. Names, storage layout and HTTP shapes below are proposed implementation contracts, not existing endpoints.

## Scope and ownership

- Backend: reusable local package `plugins/medusa-plugin-amazon-fbm`, registered in [Medusa configuration](../medusa-config.js), with its own migrations, repositories, jobs, subscribers, HTTP routes and tests. No Cartago imports or npm publication.
- Admin: separate thread in `~/workspaces/cartago-ecommerce`. Overview, Orders, Products, Sync Logs and Settings consume the same OpenAPI contract. No UI work in this repository.
- One seller, multiple enabled marketplaces, one configured warehouse. One common pool, no quotas by country. Amazon's catalog is a subset of Medusa's. No FBA, SQS, native orders, payments, fulfillment commands, product creation/deletion, content edits, price writes or scheduled catalog refresh.
- The standalone mock runs outside the plugin. No mock controls or fixtures in production.

## Host compatibility

Static evidence from this checkout; no live account, database or installed runtime was tested.

| Evidence | Implication |
| --- | --- |
| [Package manifest](../package.json) declares Medusa ^1.20.10; [Yarn lock](../yarn.lock) resolves that selector to 1.20.11. Local PayPal and Bizum plugins have separate build commands. | Test against 1.20.11; build the package before loading it. Do not copy payment-specific behavior. |
| [Module registration](../medusa-config.js) selects Redis event bus/cache when REDIS_URL is set, otherwise local/in-memory. It does not explicitly configure inventory and stock-location modules. | Durable jobs and idempotency must not depend on process memory or Redis availability. Verify the actual runtime providers. |
| [Variant query](../src/api/admin/cartago/variants/route.ts) reads variant.inventory_quantity. The [stock subscriber](../src/subscribers/variant-stock-update.ts) reloads variants for back-in-stock notifications. | A quantity field alone proves neither location support nor checkout-visible reservations. Keep notifications independent; do not copy timers or raw payload logging. |
| [Test command](../package.json) invokes Jest. | Add package coverage to test discovery and prove isolation with a disposable database. |

**Write gate:** verify the configured stock source, atomic adjustments, storefront checkout availability, event coverage and release semantics on the host. A single legacy quantity may represent one logical warehouse only if explicitly mapped and proven to be the checkout authority. A pending hold must reduce checkout availability, not just a plugin counter. If using a reversible quantity decrement for a hold, confirmation converts it without a second decrement. Never mix that approach with a native reservation for the same units. If these guarantees cannot be met, keep dry-run active and report the missing capability. Installing location modules or migrating existing inventory requires a separate decision.

## Modules and data flow

1. **Amazon adapter** uses the same HTTP client for mock and live. Keep seller ID, endpoint, client credentials and refresh token in backend environment only. Select the destination at startup, never from an Admin request. Isolate mock credentials and data from live. Redact headers and bodies from diagnostics.
2. **Order intake** polls updated FBM orders every five minutes by default. Page through a bounded time window with overlap, retain marketplace identity, process every line and checkpoint only after durable capture. Replay interrupted pages safely. Refresh stale or ambiguous records from Amazon before applying changes.
3. **Inventory module** owns exact matching, holds, debits, reversals, incidents and publication decisions. The host adapter reads and changes checkout-visible stock for one warehouse. Never infer a sale from a remote quantity delta.
4. **Publisher** schedules recalculation after committed inventory changes. Listen to verified variant changes and, where supported, level and reservation events. Track affected IDs before deletion or reconcile when an event cannot be resolved. Do not call Amazon in a checkout transaction.
5. **Reconciler** checks linked offers every 30 minutes by default and repairs missed events. This is not a catalog import. Offer discovery and price/status lookup run on demand or during initial validation. Manual sync uses the same workers and guards.
6. **Admin module** reads projections, authorizes commands and fetches personal detail transiently. It never bypasses stock rules.

See the [versioned Medusa event list](https://github.com/medusajs/medusa/blob/v1.20.11/www/apps/docs/content/development/events/events-list.md). Treat events as invalidations, not reliable quantity deltas.

## Persistence

Use plugin-owned tables with an `amazon_fbm_` prefix. Scope records by environment and seller. Store UTC timestamps, integer units, decimal monetary amounts with currency, and sanitized error codes. No raw Amazon responses.

| Record | Identity and minimum state |
| --- | --- |
| settings | Version, enabled marketplaces, warehouse, schedules, automation, default buffer, mode and activation revision |
| offer | Marketplace + exact seller SKU; variant reference, ASIN for display only, last observed/target quantities, observation time, sync status. Store per-variant buffer override once across markets. |
| order / line | Seller + Amazon order ID; marketplace, status, timestamps, totals. Unique line per order + Amazon order item ID; SKU, ordered, shipped and confirmed canceled units, source revision and applied state. No customer fields. |
| movement | Immutable line transition, local sequence, variant, warehouse, held/debited/released units, reason, source revision and job. Unique transition key; compensations append, never rewrite history. |
| incident | Type, variant or unmatched SKU, originating market, affected lines, shortage, status, resolution actor/time/reason. One active oversale incident per variant across markets. |
| job / outbox / cursor | Scope, kind, idempotency key, progress, lease, attempts, retry time, sanitized result; durable publication intent per variant revision; order watermark per market. |
| simulation / review | Proposed changes, snapshot revision, outstanding lines and operator decisions. Never mark simulated changes as applied. |
| grant / audit | Admin identity and explicit permissions; actor, action, resource ID, time, outcome and controlled reason. Never record buyer details. |

Index order time/status, exact SKU, unresolved incidents and due jobs. Keep movement identities across historical refreshes. The 30-day history default is a query window, not a deduplication expiry. Define retention and audit access before production; do not purge unresolved work or replay protection.

## Inventory rules

### Identity and scope

Require exactly one identical Medusa variant SKU for every seller SKU. No aliases, normalization, ASIN fallback or manual cross-SKU links. A unit is one unit; a pack needs its own stocked SKU. Missing, ambiguous or changed mappings quarantine only affected lines/offers. Raise an integrity incident and keep other lines moving. Revalidate identity before writes. Do not create a replacement offer if one disappears.

On exact match recovery, list outstanding sales and require explicit confirmation of which units were already accounted for. Apply only outstanding effects, recompute availability and resume. Do not replay all historical lines or transfer old movements to a new variant silently.

### Order transitions

Derive the desired cumulative effect from the latest authoritative line, not the number of notifications. Lock the line and affected stock in stable order. Compare desired versus applied effects; commit stock, ledger, incident and outbox atomically. Reject stale snapshots and re-fetch conflicts. Retrying a committed transition must have zero additional effect.

| Observation | Effect on eligible post-cutover units |
| --- | --- |
| Pending | Hold known units once when SKU and quantity are available. Flag unknown quantities for review; do not invent a hold. |
| Unshipped | Convert the hold to a debit or debit directly if first seen here. No second availability reduction. |
| Partially shipped / shipped | Preserve debits; apply only confirmed missing effects if intermediate states were skipped. Never debit shipped units twice. |
| Confirmed cancellation | Release held or restore previously debited, unshipped canceled units only. A request is not confirmation. Never restore more than applied. |
| Return | No automatic increase. Require receipt and resale eligibility confirmation before any manual restock. |

Do not infer canceled quantities from missing lines. If allocation is uncertain, block increases and request review. A historical closed order is informational even if first observed as shipped.

### Availability and oversales

Target = max(0, checkout-available units − effective safety buffer). Use the variant override, otherwise the global buffer (default 0). Do not subtract holds already reflected in availability. Apply the buffer once, not once per market. With 10 available and buffer 2, the shared target is 8; selling 3 makes it 5 everywhere.

An exact sellout is normal. If confirmed demand exceeds available units, consume only available units, preserve unrelated reservations, record the deficit and target zero across all linked markets. Never allow negative stock or cancel Amazon orders. Track the shortage as reviewed work, not a debit to retry. Replenishment remains usable in Medusa; it neither compensates the deficit nor clears the incident. Only explicit audited resolution unblocks the variant. Recalculate rather than restore a previous target.

### Publication and ordering

- Serialize inventory effects by variant across markets. Coalesce pending sends, serialize writes for each remote stock pool and recompute from current state before every attempt. Do not assume marketplaces have independent remote quantities; verify shared SKU behavior for the seller before enabling multiple markets.
- Prioritize reductions, especially zero. Compare against observed live availability, not the last submitted value. If Amazon shows 7 after a sale and Medusa changes from 10 to 9, writing 9 is an **increase**. Hold it, process the sale of 3, then recompute 6.
- Permit increases only after successful current order intake, explained differences, resolved blocking incidents and a fresh stock read. On failed polling, unknown remote state or unexplained differences, defer increases and alert. No manual bypass. Never import Seller Central quantity edits into Medusa.
- Use [Listings Items](https://developer-docs.amazon/sp-api/docs/listings-items-api) to patch only FBM availability on existing offers. Preserve unrelated channels. ACCEPTED means processing, not completion. Verify via live fulfillmentAvailability and issues. On timeout, read back before retrying. Recheck local revision after remote calls; queue a new computation if superseded.
- Local locks cannot prevent concurrent sales on Amazon. Polling, buffers and verification reduce exposure but do not guarantee simultaneous cross-channel consistency.

### Jobs and activation

Use durable database jobs with expiring leases, bounded exponential backoff and jitter, respecting throttling. Retry transient errors; surface permanent validation or authorization failures. Never hold a database lock during HTTP. Resume expired work from checkpoints. Isolate failed lines and expose partial progress. Publication failures retry publication, not the sale.

Start in dry-run. Read and log proposed effects without modifying either inventory, live cursors or applied movements. At activation, refresh both sides, review open orders and manually accounted sales, and confirm a versioned baseline. Reject stale confirmation. Closed history (default 30 days, configurable cutoff) has no stock effect. Never execute simulation records. Recheck mode and generation immediately before side effects. Returning to dry-run stops new writes; verify any already submitted requests.

## Admin contract

Target OpenAPI 3.0 under `/admin/amazon-fbm`. This is the design for the shared schema, not a generated client. Require Medusa Admin authentication plus explicit server-side grants, denied by default. R = amazon_fbm.read, P = amazon_fbm.pii, M = amazon_fbm.manage. Management alone never grants personal data access.

| Method and relative path | Grant | Request → response |
| --- | --- | --- |
| GET /overview | R | Marketplace/date filters → counts, last successful polls, blocked variants, sync health |
| GET /orders | R | Status, marketplace, date, SKU → paged nonpersonal summaries |
| GET /orders/{id} | R | Local ID → summary, lines, available nonpersonal tracking status, movements and issues |
| GET /orders/{id}/customer | R + P | Local ID → live buyer, recipient, delivery address, nullable billing address and availability indicators |
| GET /products | R | SKU, marketplace, match/sync status → paged offers, prices, ASIN, observed and target stock, buffer and blocks |
| PATCH /variants/{id}/buffer | M | Nonnegative integer or null to inherit, expected version → effective buffer |
| GET /incidents | R | Type, status, SKU, market → paged incidents with affected lines |
| POST /incidents/{id}/resolve | M | Reason, expected version and applicable line decisions → audited resolution or review job |
| GET /jobs, GET /jobs/{id} | R | Kind/status filters or ID → progress, counts, attempts, sanitized sync log |
| POST /jobs, POST /jobs/{id}/retry | M | Kind and scope or failed job ID → asynchronous job |
| GET /settings, PATCH /settings | M | Read or versioned operational patch → sanitized settings. Cannot enable live writes directly. |
| POST /connection/check | M | No credentials in request → connection and capability status |
| POST /activation/preview | M | Cutoff and market scope → review job with versioned snapshot |
| POST /activation/confirm | M | Snapshot ID, version, reviewed line decisions → activation job |

List envelope: items, count, limit, offset. Use bounded positive limits, nonnegative offsets, allowlisted sort keys with stable ID tie-break, ISO 8601 UTC timestamps and marketplace filters. Jobs support orders, offers, stock and reconciliation. Require Idempotency-Key for asynchronous commands; identical retries return the same job, conflicting payloads return 409.

Example: POST /jobs with `{"kind":"orders","marketplace_id":"market-1"}` → 202 `{"id":"job-1","status":"pending"}`. States: pending, running, completed, partially_completed, failed. Return completed reads/edits as 200. Error example: 409 `{"code":"stale_review","message":"Refresh the preview.","request_id":"req-1"}`. Document 400 invalid input, 401 unauthenticated, 403 forbidden, 404 unknown resource, 409 conflict, 429 throttled and 503 upstream unavailable. No provider payloads in errors.

**Personal detail:** authorize before fetching. Audit actor, time, order ID and outcome only. Use [Orders v2026-01-01](https://github.com/amzn/selling-partner-api-models/blob/main/models/orders-api-model/orders_2026-01-01.json) buyer/recipient data subject to [Amazon restricted roles and order eligibility](https://developer-docs.amazon/sp-api/docs/access-orders-pii). Request only authorized fields for a permitted purpose. No separate billing address in this contract: return null and show “No disponible”; never infer it from delivery. Use Cache-Control: no-store. Exclude personal data from tables, jobs, traces, HTTP logs, caches and error reporting. The dashboard must not persist it. Lack of provider access must not break summary reads.

## Mock and verification

Run a standalone Docker Compose mock with persistent seeded synthetic state, reset and test-only controls. Emulate auth, paged order reads, on-demand buyer detail, existing offer reads, availability patches and delayed publication. Simulate sales, cancellations, missing fields, stale reads, duplicate pages, throttling, server errors and timeouts before or after acceptance. Never connect test credentials to production.

| Acceptance scenario | Observable result |
| --- | --- |
| Repeat a page, crash after commit, restart workers | One movement per transition; no native order, duplicate debit or lost pending send |
| Hold 2 of 5, confirm, ship; separately cancel before shipment | Availability 3 throughout confirmation/shipment; cancellation path returns to 5 once |
| Three lines, middle SKU absent | Two applied, one quarantined; recovery requires review and only applies missing effects |
| Sell 5 of 5 vs 7 of 5 | First replenishes normally; second creates one deficit of 2 and blocks all markets even after restock |
| Simultaneous checkout and Amazon sale; poll fails | No negative local stock; no unexplained increase; reconcile after recovery |
| Dry-run, old history, stale activation snapshot | No stock effects, no simulation replay; stale snapshot rejected |
| Unauthorized personal read; permitted detail; missing billing | No unauthorized upstream call; audit without buyer data; no-store and null billing |
| Delayed acceptance, timeout, 429, 500 | Verify live quantity, respect bounded retries and expose partial failures |

## Delivery sequence

1. **Compatibility and contract:** prove host inventory and checkout behavior, plugin loading, migration discovery, permission grants and job ownership. Publish the machine-readable OpenAPI 3.0 file locally with schemas, examples and contract tests before dashboard integration.
2. **Read-only path:** build the mock and adapter, projections, exact matching, history, guarded customer detail and dry-run reports.
3. **Local stock:** implement transition ledger, reservations, oversale blocks and manual review. Run Jest and isolated database concurrency/restart tests.
4. **Publication:** add subscribers, polling, reconciliation, safe writes and activation. Exercise the acceptance table end to end against the mock.
5. **Operational handoff:** confirm seller permissions, marketplace stock sharing, baseline and audit retention. Real account access, deployment and live activation require separate authorization. Roll back by disabling writes, draining outstanding requests and reconciling; never erase the movement ledger or replay simulations.
