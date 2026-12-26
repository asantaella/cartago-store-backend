# Availability publication

Runs only while `writesActive()` is true (activated, mock environment). Otherwise
nothing is queued or sent.

## Flow

1. A variant event, ledger change, reconciliation or buffer edit calls
   `queuePublication`: one row per variant in `amazon_fbm_publication` with a rising
   revision, plus one pending `stock` job. No Amazon call.
2. The job reads each linked offer live, writes reductions first, then increases.
3. Every write is read back. `ACCEPTED` alone is not success.

## Rules

| Rule | Behavior |
| --- | --- |
| Target | `max(0, inventory_quantity - buffer)`, the same in every enabled market |
| Buffer | Variant override, otherwise the global default |
| Zero | Open oversale incident, offer not `matched`, changed SKU or deleted variant |
| Increase | Above the live (or in-flight) quantity. Needs no open incident and a successful order intake from the last 15 minutes; otherwise `increase_deferred`, retried every 5 minutes |
| Superseded | A newer revision or target is never overwritten; it is recomputed |
| Missing FBM channel | Reported, never created |

## Retries

| Failure | Behavior |
| --- | --- |
| 429, 5xx | Job retry, 30s doubling to 15 min with jitter, `Retry-After` honored |
| Timeout | Read back first; resend only after 3 more read-backs show the old value |
| Other 4xx | Permanent issue, no retry until the variant is queued again |

After 6 attempts the variant is `failed` until it is queued again (`POST /jobs/{id}/retry` on the stock job does that). A delayed retry
appears as a `stock` job in `running` state whose lease expires at the retry time.

Issues carry only a code and a fixed message: no credentials, headers or bodies.

## Unexplained drops

Each verified write records the quantity left on Amazon; before the first one,
the baseline is the quantity captured with the last offer read. When a later live
read is lower than that (or than an in-flight write), the drop time is stored and
the publisher queues an `orders` intake for that market at once, keyed
`publication-intake:<market>:<drop time>`. Increases stay deferred until that
intake, or one created after it, completes cleanly; the anchor is the job, so a
wall-clock step cannot let an earlier poll count. If the intake fails, the same
key is not requeued: the next scheduled or operator poll clears the drop. A
clean intake requeues every deferred increase at once. Reductions are never held
back.

## Residual risk

A sale on Amazon after the last order intake that leaves the live quantity
unchanged (for example, our in-flight write lands after it) is not visible: an
increase can overstate stock until the next intake lowers it.

## Check

```sh
node --test plugins/medusa-plugin-amazon-fbm/test/publisher.test.js plugins/medusa-plugin-amazon-fbm/test/sp-api.test.js
```
