# Live activation and rollback runbook

How to take a seller from dry-run to live writes and back again. Every step that touches the real
Amazon account, credentials or a deployment needs separate authorization from the account owner.
Rehearse the whole sequence in `mock` first; nothing here was exercised against Amazon.

## 1. Before you start

Complete every item and record who confirmed it and when.

**Seller account and SP-API access**

- [ ] The SP-API application is authorized for this seller and gives a refresh token for the
      region of every enabled marketplace.
- [ ] Roles, to be confirmed in the developer profile: listings read and write (Listings Items
      2021-08-01: offers, `fulfillmentAvailability`, quantity patch), order read (Orders
      2026-01-01), and the restricted buyer and recipient role, which is needed only for on-demand
      customer detail.
- [ ] Find out whether Amazon requires a Restricted Data Token for the `BUYER,RECIPIENT` detail
      read. The client does not request one today, so without it customer detail would be
      unavailable in `live`.
- [ ] Every Amazon SKU matches exactly one Medusa variant SKU. Amazon's catalog is a subset of
      Medusa's.

**Marketplace stock sharing**

- [ ] Every enabled marketplace receives the same published quantity, so oversale blocks apply
      to all of them. Confirm that pooling across marketplaces in Seller Central matches this
      model. If Amazon shares one quantity across markets, enable those markets together or not
      at all.
- [ ] Choose `default_buffer` and any per-variant buffers. The published quantity is checkout
      availability minus the buffer, floored at 0.

**Baseline**

- [ ] Medusa stock in the configured warehouse is counted and correct. Medusa is the source of
      truth, and quantities shown in Seller Central are never imported.
- [ ] Choose the activation `cutoff`. Amazon orders still open since then are reviewed line by
      line, while closed history is never debited.
- [ ] Know which recent Amazon sales you have already deducted by hand. You will enter them as
      `already_accounted_units` during review.

**Retention and access** (owner decision: there is no purge job today)

- [ ] `amazon_fbm_movement` and `amazon_fbm_ledger_line` are the stock audit trail. Keep them for
      the life of the integration and never delete or rewrite them.
- [ ] `amazon_fbm_admin_audit` records who opened customer detail. It holds no buyer data.
      Choose its retention period and who may read it.
- [ ] Choose retention for `amazon_fbm_job`, `amazon_fbm_resolution`, `amazon_fbm_activation`
      and `amazon_fbm_simulation`. Clean them up only when no job is running, and keep
      resolutions for as long as their incidents matter.
- [ ] List the Admin users who hold `amazon_fbm.read`, `amazon_fbm.pii` and
      `amazon_fbm.manage`. Grant the PII permission to as few people as possible.

## 2. Activate

1. Deploy with `AMAZON_FBM_ENVIRONMENT=live`, the seller, marketplaces, regional endpoint and
   credentials, still **without** `AMAZON_FBM_LIVE_WRITES_AUTHORIZED_FOR`. The integration stays
   in dry-run.
2. Run in dry-run for a while and compare its reports and incidents with Seller Central. Resolve
   the open incidents.
3. Check that `GET /settings` reports `mode: dry_run`. Then set
   `AMAZON_FBM_LIVE_WRITES_AUTHORIZED_FOR` to exactly the seller ID and restart. With settings in
   dry-run this activates nothing by itself. With settings already `live`, writes would resume
   without a review (see the [README](README.md#live-write-authorization)).
4. Queue a `reconciliation` job (`POST /jobs`) and wait until it completes cleanly for every
   market.
5. Within 30 minutes, run `POST /activation/preview` with the cutoff and the enabled markets,
   then review the snapshot.
6. Run `POST /activation/confirm` with one decision per line. Check that `GET /settings` reports
   `mode: live` and that `POST /connection/check` reports
   `availability_writes: true`.
7. Watch the first publication cycle and compare Seller Central quantities with the target
   (see [publication](PUBLICATION.md)).

## 3. Roll back

1. **Disable writes:** `PATCH /settings` with `{"mode":"dry_run","expected_version":…}` **first**.
   New stock and Amazon writes stop at once. To block writes even if a settings row is changed by
   hand, then remove `AMAZON_FBM_LIVE_WRITES_AUTHORIZED_FOR` and restart. Removing the variable
   alone leaves settings `live`, and adding it back would resume writes without a review.
2. **Outstanding requests:** in dry-run the publisher sends nothing and reads nothing back, so a
   write already accepted by Amazon may still land. Wait for Amazon to finish processing it
   (minutes), then check the affected SKUs in Seller Central.
3. **Amazon keeps selling:** Amazon still lists the last published quantity, and in dry-run new
   Amazon orders no longer change Medusa stock. To stop sales, set the quantity to 0 or close
   the listings in Seller Central. The plugin has no command for this.
4. **Reconcile:** queue `orders` and `reconciliation` jobs, then compare their reports with Medusa
   stock. Correct stock by hand only for orders the ledger never held, meaning orders first seen
   after the rollback. Do **not** hand-correct a cancellation or shipment of an order the ledger
   already holds (it has movements): after re-activation the ledger applies that change itself,
   and a manual correction would count it twice.
5. **Never** delete ledger lines or movements, never edit `amazon_fbm_settings` by hand, and never
   replay simulation records.

## 4. Re-activate after a rollback

Follow section 2 from step 4. Use a cutoff at or before the rollback, so that orders received
while in dry-run show up as review lines. Count units you already corrected by hand as
`already_accounted_units`. Orders that were placed and closed (shipped or cancelled) while in
dry-run are not lines and are never debited: correct their stock by hand before you confirm.
Orders the ledger already held are not review lines either. Their changes during dry-run are
applied after re-activation, so leave them alone (see section 3, step 4). A
new activation starts a new baseline: earlier observations of
Amazon quantities are discarded, while writes still in flight are read back.
