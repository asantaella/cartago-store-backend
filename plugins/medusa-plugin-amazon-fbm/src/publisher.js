const { randomUUID } = require('node:crypto');

const scope = service => [service.fbmOptions.environment, service.fbmOptions.seller_id];
const active = service => service.writesActive?.() === true;
// writesActive() reflects the settings this instance last loaded from the database.
const load = (service, manager) => service.loadSettings?.(manager);
const leaseLost = () => Object.assign(new Error('lease_lost'), { code: 'lease_lost' });
const LEASE_SECONDS = 300;
const ROW_LOCK_SECONDS = 240; // Shorter than the job lease, so a reclaimed job finds its rows free.
const BATCH = 50;
const MAX_ATTEMPTS = 6;
const RETRY_MS = 30000;
const DEFER_MS = 300000; // Order intake cadence.
const MAX_RETRY_MS = 900000;
const VERIFY_BEFORE_RESEND = 3;
const INTAKE_FRESH_MS = 900000;
const RETRY_OWNER = 'publication-retry';

const messages = {
  increase_deferred: 'The quantity increase waits for successful order intake and resolved incidents.',
  publication_unverified: 'Amazon has not shown the submitted quantity yet.',
  publication_rejected: 'Amazon rejected the availability update.',
  listing_issues: 'Amazon reports listing errors for the submitted quantity.',
  offer_not_found: 'The existing Amazon offer was not found.',
  fbm_availability_missing: 'The listing has no FBM availability to update.',
  amazon_not_authorized: 'Amazon refused the request authorization.',
  amazon_throttled: 'Amazon throttled the request.',
  amazon_unavailable: 'Amazon is temporarily unavailable.',
  amazon_timeout: 'Amazon did not answer in time.',
  amazon_invalid_response: 'Amazon returned an invalid response.',
  writes_inactive: 'Stock writes are not active; nothing was sent.',
};
const issue = code => ({ code, message: messages[code] || 'The publication could not be completed.' });

async function bufferFor(manager, service, variantId) {
  const [row] = await manager.query(`SELECT buffer,version FROM amazon_fbm_variant_buffer
    WHERE environment=$1 AND seller_id=$2 AND variant_id=$3`, [...scope(service), variantId]);
  const buffer_override = row?.buffer ?? null;
  return { buffer_override, effective_buffer: buffer_override ?? service.fbmOptions.default_buffer, version: row?.version ?? 1 };
}

// Keeps one claimable stock job. The share lock stops a worker from claiming it
// before the caller's changes commit; claimJob skips locked rows.
async function ensureJob(service, manager) {
  for (let step = 0; step < 100; step++) {
    const pending = await manager.query(`SELECT id FROM amazon_fbm_job
      WHERE environment=$1 AND seller_id=$2 AND kind='stock' AND status='pending' LIMIT 1 FOR SHARE`, scope(service));
    if (pending.length) return;
    const [{ count }] = await manager.query(`SELECT count(*)::int AS count FROM amazon_fbm_job
      WHERE environment=$1 AND seller_id=$2 AND kind='stock'`, scope(service));
    const inserted = await manager.query(`INSERT INTO amazon_fbm_job(id,environment,seller_id,kind,idempotency_key)
      VALUES($1,$2,$3,'stock',$4) ON CONFLICT (environment,seller_id,idempotency_key) DO NOTHING RETURNING id`,
    [randomUUID(), ...scope(service), `publication:${count + step}`]);
    if (inserted.length) return;
  }
  throw new Error('publication_job_unavailable');
}

// A delayed retry is a stock job parked as running until its time: claimJob
// picks it up when the lease expires.
async function park(service, manager, at) {
  const [updated] = await manager.query(`UPDATE amazon_fbm_job SET lease_expires_at=LEAST(lease_expires_at,$3::timestamptz)
    WHERE environment=$1 AND seller_id=$2 AND kind='stock' AND status='running' AND lease_owner=$4 RETURNING id`,
  [...scope(service), at, RETRY_OWNER]);
  if (updated.length) return;
  const id = randomUUID();
  await manager.query(`INSERT INTO amazon_fbm_job(id,environment,seller_id,kind,idempotency_key,status,lease_owner,lease_token,lease_expires_at)
    VALUES($1,$2,$3,'stock',$4,'running',$5,$6,$7)`,
  [id, ...scope(service), `publication-retry:${id}`, RETRY_OWNER, randomUUID(), at]);
}

// Records intent only, inside the caller's transaction. Never calls Amazon.
async function queuePublication(service, manager, variantIds, _reason) {
  const ids = [...new Set(variantIds)].filter(id => typeof id === 'string' && id).sort();
  if (!ids.length) return { queued: 0 };
  await load(service, manager);
  if (!active(service)) return { queued: 0 };
  const queue = async transaction => {
    for (const id of ids) {
      // A throttled variant keeps its Retry-After time.
      await transaction.query(`INSERT INTO amazon_fbm_publication AS p (environment,seller_id,variant_id) VALUES($1,$2,$3)
        ON CONFLICT (environment,seller_id,variant_id) DO UPDATE SET revision=p.revision+1,status='pending',attempts=0,
        next_attempt_at=CASE WHEN p.last_issue->>'code'='amazon_throttled' THEN p.next_attempt_at END,
        updated_at=clock_timestamp()`, [...scope(service), id]);
    }
    await ensureJob(service, transaction);
    return { queued: ids.length };
  };
  return manager.queryRunner?.isTransactionActive ? queue(manager) : manager.transaction(queue);
}

// Current target of every linked offer, from committed local state only.
async function compute(service, manager, variantId) {
  const [row] = await manager.query(`SELECT revision FROM amazon_fbm_publication
    WHERE environment=$1 AND seller_id=$2 AND variant_id=$3`, [...scope(service), variantId]);
  const [variant] = await manager.query('SELECT sku,inventory_quantity,deleted_at FROM product_variant WHERE id=$1', [variantId]);
  const { effective_buffer } = await bufferFor(manager, service, variantId);
  // Same test as Ledger#blocked, without requiring an active ledger.
  const oversold = (await manager.query(`SELECT 1 FROM amazon_fbm_projection WHERE environment=$1 AND seller_id=$2
    AND kind='incidents' AND identity=$3 AND data->>'status' <> 'resolved'`,
  [...scope(service), JSON.stringify(['oversale', variantId])])).length > 0;
  const rows = await manager.query(`SELECT marketplace_id,data FROM amazon_fbm_projection
    WHERE environment=$1 AND seller_id=$2 AND kind='offers' AND marketplace_id=ANY($3::text[])
    AND (state->>'binding'=$4 OR data->>'variant_id'=$4) ORDER BY marketplace_id,data->>'seller_sku'`,
  [...scope(service), service.fbmOptions.marketplace_ids, variantId]);
  const available = variant && !variant.deleted_at ? Math.max(0, variant.inventory_quantity - effective_buffer) : 0;
  return { revision: row?.revision, offers: rows.map(({ marketplace_id, data }) => ({
    market: marketplace_id, sku: data.seller_sku, captured: data.observed_quantity ?? null,
    target: oversold || data.match_status !== 'matched' || data.seller_sku !== variant?.sku ? 0 : available,
  })) };
}

// An increase needs no open incident and a successful, current order intake.
async function increaseAllowed(service, variantId, offer) {
  const manager = service.activeManager_;
  const incidents = await manager.query(`SELECT 1 FROM amazon_fbm_projection WHERE environment=$1 AND seller_id=$2
    AND kind='incidents' AND data->>'status' <> 'resolved'
    AND (data->>'variant_id'=$3 OR (marketplace_id=$4 AND data->>'seller_sku'=$5))`,
  [...scope(service), variantId, offer.market, offer.sku]);
  if (incidents.length) return false;
  const [poll] = await manager.query(`SELECT data FROM amazon_fbm_projection
    WHERE environment=$1 AND seller_id=$2 AND kind='polls' AND identity=$3`, [...scope(service), offer.market]);
  const data = poll?.data;
  if (!data || !(Date.now() - Date.parse(data.last_success_at) <= INTAKE_FRESH_MS)) return false;
  if (data.rejected_orders === undefined ? data.issues?.length > 0 : data.rejected_orders > 0) return false;
  const [latest] = await manager.query(`SELECT marketplace_results->$3 AS result FROM amazon_fbm_job
    WHERE environment=$1 AND seller_id=$2 AND kind IN ('orders','reconciliation') AND marketplace_results ? $3
    ORDER BY updated_at DESC LIMIT 1`, [...scope(service), offer.market]);
  return !latest || (latest.result.captured === true &&
    !latest.result.issues?.some(i => ['order_rejected', 'read_refresh_failed'].includes(i.code)));
}

// True once the intake requested for the unexplained drop, or a later one,
// captured the market cleanly, so any sale behind that drop is already in
// Medusa stock. Anchored on the requested job, not on wall-clock order alone.
async function intakeAfter(service, market, intakeId) {
  const rows = await service.activeManager_.query(`SELECT 1 FROM amazon_fbm_job j, amazon_fbm_job r
    WHERE r.id=$4 AND j.environment=$1 AND j.seller_id=$2 AND (j.id=r.id OR j.created_at > r.created_at)
    AND j.kind IN ('orders','reconciliation') AND j.status IN ('completed','partially_completed')
    AND (j.marketplace_results->$3->>'captured')::boolean IS TRUE
    AND NOT coalesce(j.marketplace_results->$3->'issues' @> '[{"code":"order_rejected"}]', false)
    AND NOT coalesce(j.marketplace_results->$3->'issues' @> '[{"code":"read_refresh_failed"}]', false) LIMIT 1`,
  [...scope(service), market, intakeId]);
  return rows.length > 0;
}

// Queues one orders read for the market per unexplained drop (idempotent key)
// and returns its job id.
async function requestIntake(service, market, since) {
  const key = `publication-intake:${market}:${since}`;
  await service.activeManager_.query(`INSERT INTO amazon_fbm_job(id,environment,seller_id,kind,marketplace_id,idempotency_key)
    VALUES($1,$2,$3,'orders',$4,$5) ON CONFLICT (environment,seller_id,idempotency_key) DO NOTHING`,
  [randomUUID(), ...scope(service), market, key]);
  const [job] = await service.activeManager_.query(`SELECT id FROM amazon_fbm_job
    WHERE environment=$1 AND seller_id=$2 AND idempotency_key=$3`, [...scope(service), key]);
  return job.id;
}

function classify(error) {
  const code = messages[error.code] ? error.code : 'amazon_unavailable';
  if (error.status === 404) return { kind: 'permanent', code: 'offer_not_found' };
  if (error.status >= 400 && error.status < 500 && error.status !== 429) {
    return { kind: 'permanent', code: code === 'amazon_not_authorized' ? code : 'publication_rejected' };
  }
  return { kind: 'retry', code, retryAfter: error.retry_after_ms };
}

// One offer: read live, decide, write at most once, read back. No transaction
// is open across any Amazon call.
async function publishOffer(service, context, item, phase) {
  const { row, offer } = item;
  const client = service.fbmClient;
  const key = JSON.stringify([offer.market, offer.sku]);
  const sent = row.submissions[key];
  const save = async () => {
    const [rows] = await service.activeManager_.query(`UPDATE amazon_fbm_publication SET submissions=$5::jsonb,last_submitted_quantity=$6,
      observations=$7::jsonb WHERE environment=$1 AND seller_id=$2 AND variant_id=$3 AND locked_token=$4 RETURNING variant_id`,
    [...scope(service), row.variant_id, context.token, JSON.stringify(row.submissions), row.last_submitted_quantity,
      JSON.stringify(row.observations)]);
    if (!rows.length) throw leaseLost();
  };
  // A verified own write is the new remote baseline for drop detection.
  const verified = async () => {
    delete row.submissions[key];
    row.observations = row.observations || {};
    const drop = row.observations[key];
    row.observations[key] = { quantity: offer.target, drop_at: drop?.drop_at ?? null, intake_id: drop?.intake_id ?? null };
    await save();
    return { kind: 'verified' };
  };

  await context.renew();
  let live;
  try { live = await client.listing(offer.market, offer.sku); }
  catch (error) { return classify(error); }
  if (live.quantity === null) return { kind: 'permanent', code: 'fbm_availability_missing' };
  item.observed = live.quantity;
  // A live quantity below what was last seen or sent, with no own write to
  // explain it, is an unpolled Amazon sale: remember when it was first seen.
  row.observations = row.observations || {};
  const seen = row.observations[key];
  // Before any own write the baseline is the quantity captured with the last offer read.
  const expected = seen ? (sent ? sent.quantity : seen.quantity) : offer.captured;
  let dropAt = seen?.drop_at || null;
  let intakeId = seen?.intake_id || null;
  if (expected !== undefined && expected !== null && live.quantity < expected && !dropAt) {
    dropAt = (await service.activeManager_.query('SELECT clock_timestamp() AS now'))[0].now.toISOString();
  }
  // The intake is requested when the drop is first seen, so it is causally after it.
  if (dropAt && !intakeId) intakeId = await requestIntake(service, offer.market, dropAt);
  row.observations[key] = { quantity: live.quantity, drop_at: dropAt, intake_id: intakeId };
  if (dropAt && await intakeAfter(service, offer.market, intakeId)) {
    row.observations[key].drop_at = dropAt = null;
    row.observations[key].intake_id = intakeId = null;
  }
  await save();
  if (live.quantity === offer.target && (!sent || sent.quantity === offer.target)) return verified();
  if (sent && sent.quantity === offer.target && !sent.resend && sent.checks < VERIFY_BEFORE_RESEND) {
    sent.checks++;
    await save();
    return { kind: 'retry', code: 'publication_unverified' };
  }
  // A write still in flight may yet apply, so the lower value is the baseline.
  if (offer.target > Math.min(live.quantity, sent?.quantity ?? live.quantity)) {
    if (phase === 'reduce') return { kind: 'increase' };
    if (dropAt) return { kind: 'deferred', code: 'increase_deferred' };
    if (!await increaseAllowed(service, row.variant_id, offer)) return { kind: 'deferred', code: 'increase_deferred' };
  }

  await context.renew();
  await load(service);
  if (!active(service)) return { kind: 'inactive', code: 'writes_inactive' };
  const current = await compute(service, service.activeManager_, row.variant_id);
  if (current.revision !== row.revision ||
      current.offers.find(o => o.market === offer.market && o.sku === offer.sku)?.target !== offer.target) {
    return { kind: 'superseded' };
  }
  // Recorded before sending, so a crash or timeout leads to a read-back.
  const submission = row.submissions[key] = { quantity: offer.target, checks: 0, resend: false };
  row.last_submitted_quantity = offer.target;
  await save();
  let failed;
  try {
    const response = await client.setQuantity(offer.market, offer.sku, offer.target, live.product_type);
    if (response.status !== 'ACCEPTED') {
      delete row.submissions[key];
      await save();
      return { kind: 'permanent', code: 'publication_rejected' };
    }
  } catch (error) {
    // The service also refuses writes itself once deactivated: nothing was sent.
    if (error.code === 'writes_inactive') {
      delete row.submissions[key];
      await save();
      return { kind: 'inactive', code: 'writes_inactive' };
    }
    failed = classify(error);
    if (error.code !== 'amazon_timeout') {
      // Throttled and rejected requests were not accepted. Other failures may
      // have been: keep the record, but resending the same value is safe.
      if (failed.kind === 'permanent' || error.status === 429) delete row.submissions[key];
      else submission.resend = true;
      await save();
      return failed;
    }
  }
  await context.renew();
  let after;
  try { after = await client.listing(offer.market, offer.sku); }
  catch (error) { return failed || classify(error); }
  item.observed = after.quantity;
  if (after.quantity === offer.target) return verified();
  if (after.issues?.some(i => i.severity === 'ERROR')) return { kind: 'retry', code: 'listing_issues' };
  return failed || { kind: 'retry', code: 'publication_unverified' };
}

async function saveRow(service, manager, token, row, outcomes, observed) {
  const has = (...kinds) => outcomes.find(o => kinds.includes(o.kind));
  const base = service.fbmOptions.publication_retry_ms ?? RETRY_MS;
  let status = 'verified', attempts = 0, delay = null, first = null;
  if (has('superseded', 'inactive')) { status = 'pending'; attempts = row.attempts; first = has('inactive'); }
  else if ((first = has('retry'))) {
    attempts = row.attempts + 1;
    status = attempts >= MAX_ATTEMPTS ? 'failed' : 'pending';
    if (status === 'pending') {
      const backoff = Math.min(MAX_RETRY_MS, base * 2 ** (attempts - 1) + Math.floor(Math.random() * base));
      delay = Math.max(backoff, ...outcomes.map(o => o.retryAfter || 0));
    }
  } else if ((first = has('permanent'))) status = 'failed';
  // A permanent rejection wins over a deferral: otherwise the rejected write is resent every cycle.
  else if ((first = has('deferred'))) { status = 'pending'; attempts = row.attempts; delay = service.fbmOptions.publication_retry_ms ?? DEFER_MS; }
  await manager.query(`UPDATE amazon_fbm_publication SET locked_token=NULL,locked_until=NULL,
    last_observed_quantity=coalesce($5,last_observed_quantity)
    WHERE environment=$1 AND seller_id=$2 AND variant_id=$3 AND locked_token=$4`,
  [...scope(service), row.variant_id, token, observed]);
  // A newer revision keeps its own pending state.
  await manager.query(`UPDATE amazon_fbm_publication SET status=$5,attempts=$6,
    next_attempt_at=clock_timestamp() + $7::double precision * interval '1 millisecond',last_issue=$8::jsonb,updated_at=clock_timestamp()
    WHERE environment=$1 AND seller_id=$2 AND variant_id=$3 AND revision=$4`,
  [...scope(service), row.variant_id, row.revision, status, attempts, delay, first ? JSON.stringify(issue(first.code)) : null]);
}

// Runs a claimed stock job: reductions first, then increases.
async function runPublication(service, job) {
  const token = randomUUID();
  const renew = async () => {
    if (!await service.renewJob(job.id, job.lease_token, LEASE_SECONDS)) throw leaseLost();
    await service.activeManager_.query(`UPDATE amazon_fbm_publication SET locked_until=clock_timestamp() + $4 * interval '1 second'
      WHERE environment=$1 AND seller_id=$2 AND locked_token=$3`, [...scope(service), token, ROW_LOCK_SECONDS]);
  };
  try {
    await load(service);
    const rows = !active(service) ? [] : (await service.activeManager_.query(`WITH due AS (
        SELECT variant_id FROM amazon_fbm_publication WHERE environment=$1 AND seller_id=$2 AND status='pending'
        AND (next_attempt_at IS NULL OR next_attempt_at <= clock_timestamp())
        AND (locked_until IS NULL OR locked_until <= clock_timestamp())
        ORDER BY updated_at,variant_id FOR UPDATE SKIP LOCKED LIMIT ${BATCH}
      ) UPDATE amazon_fbm_publication AS p SET locked_token=$3,locked_until=clock_timestamp() + $4 * interval '1 second'
      FROM due WHERE p.environment=$1 AND p.seller_id=$2 AND p.variant_id=due.variant_id RETURNING p.*`,
    [...scope(service), token, ROW_LOCK_SECONDS]))[0];

    const items = [];
    const results = new Map();
    for (const row of rows) {
      results.set(row.variant_id, []);
      const state = await compute(service, service.activeManager_, row.variant_id);
      row.revision = state.revision;
      for (const offer of state.offers) items.push({ row, offer });
    }
    items.sort((a, b) => a.offer.target - b.offer.target);

    const context = { token, renew };
    const increases = [];
    for (const [phase, queue] of [['reduce', items], ['increase', increases]]) {
      for (const item of queue) {
        const outcomes = results.get(item.row.variant_id);
        if (outcomes.some(o => ['superseded', 'inactive'].includes(o.kind))) continue;
        const outcome = await publishOffer(service, context, item, phase);
        if (outcome.kind === 'increase') increases.push(item);
        else outcomes.push(outcome);
      }
    }

    return await service.activeManager_.transaction(async manager => {
      if (!await service.withTransaction(manager).finishJob(job.id, job.lease_token)) throw leaseLost();
      let succeeded = 0, permanent = 0;
      for (const row of [...rows].sort((a, b) => a.variant_id < b.variant_id ? -1 : 1)) {
        const outcomes = results.get(row.variant_id);
        const observed = items.filter(i => i.row === row && i.observed != null).map(i => i.observed);
        await saveRow(service, manager, token, row, outcomes, observed.length ? Math.max(...observed) : null);
        if (outcomes.every(o => o.kind === 'verified')) succeeded++;
        if (outcomes.some(o => o.kind === 'permanent') && outcomes.every(o => ['permanent', 'verified'].includes(o.kind))) permanent++;
      }
      const codes = [...results.values()].flat().map(o => o.code).filter(Boolean);
      if (!active(service)) codes.push('writes_inactive');
      const issues = [...new Set(codes)].map(issue);
      const status = !issues.length ? 'completed' : permanent && permanent === rows.length ? 'failed' : 'partially_completed';
      const progress = { processed: rows.length, succeeded, failed: rows.length - succeeded, total: rows.length };
      await manager.query(`UPDATE amazon_fbm_job SET status=$4,progress=$5::jsonb,issues=$6::jsonb
        WHERE environment=$1 AND seller_id=$2 AND id=$3`,
      [...scope(service), job.id, status, JSON.stringify(progress), JSON.stringify(issues)]);
      if (active(service)) {
        const [waiting] = await manager.query(`SELECT min(next_attempt_at) AS at,
          bool_or(next_attempt_at IS NULL AND locked_token IS NULL) AS now
          FROM amazon_fbm_publication WHERE environment=$1 AND seller_id=$2 AND status='pending'`, scope(service));
        if (waiting.now) await ensureJob(service, manager);
        if (waiting.at) await park(service, manager, waiting.at);
      }
      return { id: job.id, status };
    });
  } catch (error) {
    if (error.code === 'lease_lost') return { id: job.id, status: 'lease_lost' };
    throw error; // Storage failures retain the lease for durable expiry recovery.
  }
}

module.exports = { queuePublication, runPublication, bufferFor };
