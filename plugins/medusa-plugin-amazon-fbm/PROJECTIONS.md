# Read projections and dry-run reports

Projections provide scoped, nonpersonal reads and, in dry-run, **proposals only**. This module does not
write host stock, create native orders, create movements, advance live cursors,
execute simulations, resolve incidents, or authorize publication/activation.

## Interface

```js
const { Projections } = require("./src/projections");
const options = {
  environment: "mock",
  seller_id: "seller-test",
  marketplace_ids: ["market-1"],
  default_buffer: 0,
  history_cutoff: "2026-11-25T00:00:00Z",
};
// Fetch every remote page before starting this database transaction.
await manager.transaction(async (transaction) => {
  const projections = new Projections(transaction, options);
  await projections.refresh({ marketplace_id: "market-1", orders, offers, observed_at });
});
```

Each `refresh` handles one enabled market and requires an active caller-owned
TypeORM transaction. Its scoped advisory transaction lock serializes projection
recalculation across markets for the same environment/seller. It does not lock
Medusa stock or prove that concurrent native checkout is safe. The caller must
also fence its own job lease inside this transaction. Never perform remote
requests while holding this lock.

Omitted `orders`/`offers` retains that source projection; both supplied arrays
must already be fully paged. Bounded order windows retain older durable rows.
Missing lines are retained and reviewed, never interpreted as cancellations.
An existing offer absent from a complete offer array retains its identity but
is blocked with `offer_not_observed`; observing it again clears that absence
flag, not independent mapping incidents. An empty refresh recalculates reads.

`observed_at` is the UTC time the offer read started (default: now). A read
older than the last one applied to an offer, including one that found it absent,
is ignored for that offer; equal or newer reads overwrite it.

Returns `{orders, offers, rejected_orders, quarantined, blocked_offers, issues}`. The first two
counts describe supplied records; `quarantined` counts current reviewed or
quarantined lines in the requested market; `blocked_offers` counts its blocked
offers. Issues contain controlled codes/messages, not provider payloads. A
malformed order, or changed content at an already stored revision, is skipped,
counted in `rejected_orders` and reported as `order_rejected`; the other orders
are stored and the read job ends `partially_completed`. A malformed refresh or
offer still raises a controlled error and the caller must roll back.
Mapping/quantity problems instead retain affected records without rejecting
unrelated lines.

`refresh` also returns `intake`, the matched or blocked lines of the market that
the read worker and activation review apply through the ledger. An oversale
incident blocks publication only; it does not quarantine lines. With
`writes_active`, demand already applied to checkout stock is not subtracted
again and lines carry no `dry_run_*` issues. `order(id)` overlays each line's
`held_units` and `debited_units` from the ledger and returns its immutable
`movements`; list views do not.

A capture with rejected orders keeps the previous `last_success_at` and stores
`issues` on the poll, as do intake conflicts, so publication does not raise
stock on it.

Read methods are `orders(query)`, `products(query)`, `incidents(query)`,
`order(localId)` and `overview(query)`. They return the corresponding OpenAPI
response shapes. List limits are parsed integers 1–100 (default 20), offsets
are nonnegative integers (default 0); this module does not parse HTTP strings.
Filters, enums and sort values are allowlisted; SQL values are parameterized.
Date ranges are UTC, from-inclusive/to-exclusive. Order lists default to the
configured history cutoff; an explicit `from` can inspect older retained rows.
This query default never expires replay protection. Local ID ascending is the
stable sorting tie-break. All reads restrict environment, seller and currently
enabled marketplaces. These methods are internal: Admin authentication and
explicit grants must be enforced before calling them.

## Identity and privacy

The migration creates `amazon_fbm_projection` (orders, offers, incidents and
read-poll health) and `amazon_fbm_simulation`. Orders retain stable local IDs
by seller/environment/Amazon order ID; lines retain IDs by Amazon item ID;
offers retain IDs by market/exact SKU. Unknown fields are discarded before
storage, including buyer/address data. Money uses decimal strings and currency;
unavailable totals remain null, never invented as zero. Unknown pending SKU
or quantity stays null. No customer fields or raw responses are stored.

Read-poll health is not an ingestion watermark or live cursor. Successful fully
paged order capture records a scoped observation time; overview marks it stale
after 15 minutes. Transport failures are reported by jobs, not automatically
recorded as failed polls by this module.

Exact matching reads only non-deleted `product_variant` records, without case
folding, whitespace normalization, aliases or ASIN fallback. Missing, ambiguous
or changed bindings create persistent `integrity` incidents. A restored
exact match remains blocked pending explicit manual review; this phase offers
no resolution command. Unknown quantities, missing lines and inconsistent
allocation create review work rather than invented units. Historical/closed
lines remain informational and never become applied stock state.

## Simulation semantics and limits

Eligible pending units propose holds; eligible unshipped/partially shipped
units propose cumulative debits, subtracting only confirmed canceled units.
Pre-cutoff and closed shipped/canceled observations are informational. No
release is proposed because this phase has no applied hold/debit to reverse.
Proposals are persisted separately by source revision/effect/units and are
idempotent on identical replay; earlier proposals are historical reports, not
work to execute. The latest order projection is the current report. Changed
content at the same source revision is rejected; older revisions cannot
replace newer observations.

Matched, unblocked offer targets show
`max(0, checkout quantity - total simulated eligible demand - default buffer)`.
Demand is aggregated once per variant across enabled markets, so every linked
market sees the same shared-pool target. This target describes a hypothetical
post-effect state, **not an instruction to send to Amazon**. Simulated shortage
reports target zero and a `simulated_shortage` block; it does not create an
actual oversale incident. Blocked offers (mapping incidents or disappeared
offers) report target 0. Real quantity and applied held/debited counts are unchanged.

Matched offers report the per-variant buffer override and its version, or
`buffer_version: 1`, a null override and the settings default. A default buffer that is not a nonnegative
safe integer (for example a non-numeric `AMAZON_FBM_DEFAULT_BUFFER`) makes the
service constructor fail with `invalid_scope`; unset or empty means 0. No historical manual accounting, native
inventory-module locations, production concurrency, event delivery or
activation baseline is proven by this read adapter. Recalculation currently scans tracked enabled-market rows inside the
transaction; production-volume sizing remains an operational follow-up.

## Verification

```sh
node --test plugins/medusa-plugin-amazon-fbm/test/projections.test.js
```

Tests use the shared isolated socket-only PostgreSQL helper, real migrations,
a synthetic table containing the exact legacy host stock columns consumed by
this read adapter, and public projection methods. Full Medusa checkout behavior
is separately characterized by `host.test.js`. Checks cover privacy, stable
IDs, exact/deleted/ambiguous/changed SKUs, manual recovery, stale/conflicting and
missing observations, shared demand, closed history, unknown quantities,
validated lists, scope isolation, rollback, concurrent refreshes, disappeared
offers and unapplied shortage/debit reports. Clusters are stopped; scratch
paths are printed for parent cleanup. No live database or account is used.
