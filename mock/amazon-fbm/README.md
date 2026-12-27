# Standalone Amazon FBM mock

Synthetic development server; never mount or import it into Medusa production routes.
Node 22+ is required. No package install is needed. It has no provider dependencies.

## Run locally

```sh
node mock/amazon-fbm/server.js
# Or, explicitly start the independent container:
docker compose -f mock/amazon-fbm/compose.yaml up -d
```

Compose may fetch `node:22-alpine` if absent. Its host port is loopback-only, it runs as
`node` with a read-only root filesystem, and a named volume at `/home/node` retains
synthetic state across container recreation. State is written under `/home/node/data`
(the pre-existing node-owned home lets fresh volumes remain writable without root).
Node execution defaults to `mock/amazon-fbm/data`; set `DATA_DIR` to use another path.
`state.json` is atomically replaced; a corrupt file stops startup rather than silently
resetting state. Run one server process per state directory. Existing data is not
migrated or deleted by restarting the server. No request/body/access-token logging.

Defaults: `http://127.0.0.1:4010`, seller `seller-test`, marketplace `market-1`.
The two seeded orders are `111-0000000-0000001` / `111-0000000-0000002`, each with
2 unshipped units; offers are `SKU-EXACT-1` / `SKU-UNMATCHED-1`, each quantity 10,
EUR 12.50. Order total is EUR 25.00. All buyer/address fields are invented.

## Client

`plugins/medusa-plugin-amazon-fbm/src/sp-api.js` exports `createClient(options)`.
It exposes `orders(marketplaceId, cutoffIso)`, `offers(marketplaceId)`,
`listing(marketplaceId, sku)`, `customer(amazonOrderId)` and one write,
`setQuantity(marketplaceId, sku, quantity, productType)`, all asynchronous. The same
code handles mock and live protocol shapes. The write patches only the FBM
availability of an existing listing and is never retried inside the client; there is
no order, catalog, or listing creation.

```js
const { createClient } = require('../../plugins/medusa-plugin-amazon-fbm/src/sp-api')
const client = createClient({ environment: 'mock', seller_id: 'seller-test' })
const orders = await client.orders('market-1', '2026-01-01T00:00:00Z')
```

Mock permits only HTTP loopback or Compose hostname `amazon-fbm-mock` and the fixed
synthetic credentials `mock-client`, `mock-secret`, `mock-refresh`; omit them to use
defaults. Nonmock credentials are rejected BEFORE any network request. Live requires
explicit `environment: 'live'`, seller/client credentials/refresh token and one exact
HTTPS SP-API endpoint: `sellingpartnerapi-{na,eu,fe}.amazon.com`. There is no live
fallback, arbitrary endpoint, configurable token destination, redirect following,
or environment selection from an Admin request. Selecting live does NOT authorize
live access: account access still requires separate permission outside this module.
The live token URL is fixed to `https://api.amazon.com/auth/o2/token`.

The client refreshes LWA access tokens, coalesces concurrent refreshes, renews once
on HTTP 401, follows opaque pagination tokens with all filters intact, de-duplicates
orders, limits pages, and rejects repeated tokens. It requests merchant fulfillment
and strips customer data from normalized summaries. Missing pending SKU, quantity
and total remain null; FBA orders are excluded. Totals/prices use decimal strings.
`CANCELLED` plus explicit `cancellationExecution` confirms remaining known unshipped
units only; a request, absent line, missing quantity, or ambiguous partial execution
NEVER invents canceled units. Unknown remote statuses map to `unknown`.

Settings for bounded reads: `request_timeout_ms` (5000, response and body),
`max_retries` (2; 429/500/502/503/504 and transport failures), `retry_base_ms` (100,
exponential plus jitter), `max_retry_delay_ms` (10000), `max_pages` (100).
`Retry-After` seconds/dates are respected; a delay beyond the budget fails rather
than retrying early. Permanent auth/validation errors are not retried. Errors expose
controlled codes/status and `Amazon read failed.`, never URLs, bodies, credentials,
fetch causes, or headers. No PII cache: each customer call fetches BUYER/RECIPIENT
anew, returns missing values explicitly, and always sets billing address to null.
The Admin module must authorize and audit BEFORE calling `customer`.

## Synthetic controls (test only)

All controls are POST JSON requests with `x-mock-control-key: mock-control`.
Set `AMAZON_FBM_MOCK_CONTROL_KEY` for Compose or `MOCK_CONTROL_KEY` for Node to
change this local test key. It is not a production authentication mechanism.

```sh
curl -sS -X POST http://127.0.0.1:4010/__mock/sale \
  -H 'content-type: application/json' -H 'x-mock-control-key: mock-control' \
  -d '{"seller_sku":"SKU-EXACT-1","units":3,"order_id":"111-0000000-0000003"}'
```

- `/__mock/reset`: `{}` resets ONLY synthetic data and invalidates mock tokens/cursors.
- `/__mock/sale`: `seller_sku`, positive integer `units`, optional `marketplace_id`
  and `order_id`. Adds an unshipped sale and reduces the synthetic remote offer.
- `/__mock/cancel`: `order_id`, `confirmed` boolean. False adds only a request;
  true adds execution and CANCELLED status, retaining known shipped quantities.
- `/__mock/order`: `{"order": <Orders v2026-01-01 shape>}` replaces/adds an invented
  order for multi-line, missing-field, status and marketplace scenarios.
- `/__mock/expire-tokens`: `{}` invalidates all mock access tokens.
- `/__mock/scenario`: `kind`, optional `count` (default 1), `delay_ms` and
  `retry_after` (seconds). Kinds: `throttle`, `server_error`, `timeout` (before read),
  `timeout_after_acceptance` (mock PATCH only), `missing_fields`, `stale_reads`,
  `duplicate_pages`, `pii_denied`, `pii_ineligible`. Null clears the scenario.
  Transient faults consume count; shape/PII/stale/duplicate modes last until cleared.
  Stale reads freeze orders at activation; duplicate pages deliberately repeat a
  token, demonstrating bounded failure. The state and active scenario survive restart.
  Optional `method` (`GET` or `PATCH`) limits `throttle`, `server_error` and `timeout`
  to that method; `timeout` with `PATCH` is a timeout before acceptance.
- `/__mock/publication`: `delay_ms` (default 100) before accepted quantities are visible.
- `/__mock/listing`: `seller_sku`, `quantity` (null omits the FBM channel), optional
  `marketplace_id` and `other_channels`. Adds or replaces one synthetic listing.

The mock implements LWA `/auth/o2/token`, Orders `/orders/2026-01-01/orders` and
`/{orderId}`, Listings `/listings/2021-08-01/items/seller-test`. Access tokens are
required for provider routes. `GET /health` is public. HTTP responses use `no-store`.
Mock pages contain one record to exercise pagination even with the default seed.
Only explicit GET requests including `BUYER` or `RECIPIENT` expose those synthetic
personal fields; the client uses the individual customer read, never bulk PII.
PII denial does not affect nonpersonal summary reads.

The mock also serves `GET` and `PATCH` for one listing. `PATCH` accepts a single
`/attributes/fulfillment_availability` replace patch, answers `ACCEPTED` and applies
it after the publication delay on a later request, preserving other channels. A
timeout after acceptance still persists the send.

## Checks and verified source shapes

```sh
node --test plugins/medusa-plugin-amazon-fbm/test/sp-api.test.js
docker compose -f mock/amazon-fbm/compose.yaml config -q
```

Tests use isolated `mkdtemp` directories outside the checkout and report their exact
paths for the parent runner to remove. No test needs Amazon, Docker, real credentials,
or a database. Container start is a separate manual operation, not a test side effect.

Protocol checked against official public models:
- [Orders 2026-01-01 model](https://github.com/amzn/selling-partner-api-models/blob/main/models/orders-api-model/orders_2026-01-01.json)
- [Listings Items 2021-08-01 model](https://github.com/amzn/selling-partner-api-models/blob/main/models/listings-items-api-model/listingsItems_2021-08-01.json)
- [Orders includedData and pagination](https://developer-docs.amazon/sp-api/docs/get-orders-with-filtering-criteria)
- [PII role/eligibility restrictions](https://developer-docs.amazon/sp-api/docs/access-orders-pii)

These mocks implement a documented subset, not Amazon conformance certification.
No live credentials or account were accessed. Real role/PII entitlement, regional
eligibility and provider-specific omissions remain subject to a separately authorized
live validation. Never use fixture success as proof of live permission or stock safety.
