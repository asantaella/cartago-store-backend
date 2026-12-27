# Local stock ledger

`src/ledger.js` applies Amazon order lines to `product_variant.inventory_quantity`.
It is **not wired into the runtime**, which stays dry-run.

```js
const ledger = new Ledger(manager, { environment, seller_id, warehouse_id, mode: "active" });
await dataSource.transaction((tx) => ledger.apply(tx, {
  order_id, line_id, variant_id, marketplace_id, seller_sku, order_status,
  ordered_units, shipped_units, confirmed_canceled_units, source_revision, job_id, fence,
}));
```

`mode` defaults to `dry-run`, where `apply` throws 409 `dry_run`.
Apply one line per transaction, or order lines by variant, to avoid deadlocks.

## Effects

| Latest observation | Effect |
| --- | --- |
| `pending` | Hold `ordered - canceled` once |
| `unshipped`, `partially_shipped`, `shipped` | Debit; an existing hold converts without moving stock |
| `canceled` | Release everything not shipped |

- Cancellation removes shortage first (never consumed), then restores applied,
  unshipped units. There is no automatic increase for returns.
- Older `source_revision`: `stale`. Same revision with a different effect: 409
  `source_revision_conflict`. Same effect: `unchanged`.
- Other 409 codes: `variant_conflict` (line remapped), `variant_not_found`,
  `allocation_review_required` (order shrank without a confirmed cancellation),
  `stock_conflict`.

## Oversales

Only available units are consumed, so stock stops at 0. The shortage is stored on
the line and in one open `oversale` incident per variant across markets. It is
never retried or compensated by replenishment. `blocked(manager, variant_id)`
stays true until the incident is resolved. A cancellation lowers the recorded
shortage but leaves the incident open. A later oversale after resolution opens a
new incident.

## Result and history

`apply` returns `{ status, changed_variant_ids, shortage_units }`;
`shortage_units` is the line's current recorded shortage.
`movements(manager, line_id)` returns immutable rows. Unit fields are the deltas
of that transition (`debited_units` includes converted holds).

Lock order: line state row, then variant row. Direct SQL emits **no Medusa
variant events**: callers must emit or queue publication after commit (phase 4).

## Manually accounted units

`account(manager, {order_id, line_id, variant_id, units, job_id})` records units
an operator confirmed were already deducted outside the plugin (SKU recovery
review). It changes no stock, refuses a line that already has applied state
(409 `line_already_applied`) and appends one `already_accounted` movement. Later
transitions treat those units as debited and consume only the outstanding rest.
Like `apply`, it refuses in dry-run.
