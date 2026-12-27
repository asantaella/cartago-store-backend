const { randomUUID, createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');

const failure = (status, code) => Object.assign(new Error(code), { status, code });
const scope = service => [service.fbmOptions.environment, service.fbmOptions.seller_id];
const identifier = v => typeof v === 'string' && v.length > 0 && v.length <= 255;
const uuid = v => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const object = (body, keys) => body && typeof body === 'object' && !Array.isArray(body) && Object.keys(body).every(k => keys.includes(k));
const sameSet = (a, b) => a.length === b.length && a.every(v => b.includes(v));
const SNAPSHOT_MINUTES = 30;
const retryable = ['orders', 'offers', 'reconciliation', 'stock'];

function parsePreview(body) {
  if (!object(body, ['cutoff', 'marketplace_ids']) || typeof body.cutoff !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(body.cutoff) || !(Date.parse(body.cutoff) <= Date.now()) ||
      !Array.isArray(body.marketplace_ids) || !body.marketplace_ids.length || !body.marketplace_ids.every(identifier) ||
      new Set(body.marketplace_ids).size !== body.marketplace_ids.length) throw failure(400, 'invalid_input');
  return { cutoff: new Date(body.cutoff).toISOString(), marketplace_ids: body.marketplace_ids };
}

function parseConfirm(body) {
  if (!object(body, ['snapshot_id', 'expected_version', 'line_decisions']) || !identifier(body.snapshot_id) ||
      !Number.isSafeInteger(body.expected_version) || body.expected_version < 1 || !Array.isArray(body.line_decisions) ||
      body.line_decisions.some(d => !object(d, ['line_id', 'already_accounted_units', 'reason']) || !identifier(d.line_id) ||
        typeof d.reason !== 'string' || !d.reason.trim() || d.reason.length > 1000 ||
        !Number.isSafeInteger(d.already_accounted_units) || d.already_accounted_units < 0)) throw failure(400, 'invalid_input');
  return { snapshot_id: body.snapshot_id, expected_version: body.expected_version,
    line_decisions: body.line_decisions.map(d => ({ line_id: d.line_id, already_accounted_units: d.already_accounted_units, reason: d.reason })) };
}

// The outstanding eligible lines as they stand now, with a fingerprint of everything they depend on.
// Refreshes projections (matching against current variants); it applies no stock effect.
async function review(service, manager, { cutoff, marketplace_ids }, settings) {
  const entries = [];
  for (const marketplace_id of marketplace_ids) {
    const { intake } = await service.projections(manager).refresh({ marketplace_id });
    entries.push(...intake.map(entry => ({ ...entry, marketplace_id })));
  }
  const ledger = new Map((await manager.query(`SELECT line_id,held_units+debited_units+shortage_units AS units
    FROM amazon_fbm_ledger_line WHERE environment=$1 AND seller_id=$2`, scope(service))).map(r => [r.line_id, r.units]));
  // Decisions of completed dry-run incident reviews; the latest one per line wins.
  const reviews = await manager.query(`SELECT r.job_id,r.request FROM amazon_fbm_resolution r JOIN amazon_fbm_job j ON j.id=r.job_id
    WHERE r.environment=$1 AND r.seller_id=$2 AND j.status='completed' AND r.consumed_at IS NULL ORDER BY r.created_at,r.job_id`,
  scope(service));
  const accounted = new Map(reviews.flatMap(r => r.request.line_decisions.map(d => [d.line_id, d.already_accounted_units])));
  const lines = [], targets = [], state = [];
  entries.sort((a, b) => a.line_id < b.line_id ? -1 : 1);
  for (const { order_id, line_id, order, line, variant_id, blocks, marketplace_id } of entries) {
    if (order.purchased_at < cutoff || ['shipped', 'canceled'].includes(order.status)) continue;
    const ordered = line.ordered_units;
    const outstanding = ordered === null ? 0 : Math.max(0, ordered - line.confirmed_canceled_units - (ledger.get(line_id) || 0));
    if (ordered !== null && !outstanding) continue;
    const issues = [...blocks];
    if (!variant_id && !issues.length) issues.push({ code: 'sku_missing', message: 'Exact SKU mapping requires explicit manual review.' });
    const uncertain = ordered === null || line._missing || order.status === 'unknown' || line.shipped_units + line.confirmed_canceled_units > ordered;
    if (uncertain) issues.push({ code: 'uncertain_allocation', message: 'Authoritative allocation requires review.' });
    const applies = !issues.length;
    lines.push({ order_id, line_id, seller_sku: line.seller_sku || '(unknown)', outstanding_units: outstanding,
      already_accounted_units: applies && !ledger.has(line_id) ? Math.min(outstanding, accounted.get(line_id) || 0) : 0,
      proposed_effect: applies ? order.status === 'pending' ? 'hold' : 'debit' : 'review_required', issues });
    if (applies) targets.push({ order_id, line_id, variant_id, marketplace_id, order, line });
    state.push([order.amazon_order_id, order.updated_at, order.status, line, variant_id]);
  }
  const variants = [...new Set(targets.map(t => t.variant_id))].sort();
  const stock = variants.length ? await manager.query(
    'SELECT id,sku,inventory_quantity FROM product_variant WHERE id=ANY($1::text[]) ORDER BY id', [variants]) : [];
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([settings.version, cutoff, lines, state, stock.map(v => [v.id, v.sku, v.inventory_quantity])])).digest('hex');
  return { lines, targets, fingerprint, reviews };
}

// Staleness, then exactly one decision per reviewed line within its outstanding units.
function check(found, current, request, settings, fingerprint) {
  if (request.expected_version !== found.snapshot.version || settings.version !== found.snapshot.version ||
      Date.parse(found.snapshot.expires_at) <= Date.now() || fingerprint !== found.fingerprint) throw failure(409, 'stale_review');
  const lines = new Map(current.map(l => [l.line_id, l]));
  const seen = new Set();
  for (const d of request.line_decisions) {
    const line = lines.get(d.line_id);
    // Units cannot be recorded against a line that has no usable variant mapping.
    if (!line || seen.has(d.line_id) || d.already_accounted_units > (line.proposed_effect === 'review_required' ? 0 : line.outstanding_units)) {
      throw failure(409, 'invalid_line_decisions');
    }
    seen.add(d.line_id);
  }
  if (seen.size !== lines.size) throw failure(409, 'invalid_line_decisions');
}

async function findSnapshot(service, manager, id) {
  const [found] = uuid(id) ? await manager.query(`SELECT a.snapshot,a.fingerprint FROM amazon_fbm_activation a
    JOIN amazon_fbm_job j ON j.id=a.job_id WHERE a.environment=$1 AND a.seller_id=$2 AND a.snapshot_id=$3 AND j.status='completed'`,
  [...scope(service), id]) : [];
  if (!found) throw failure(409, 'stale_review');
  return found;
}

const lockScope = (service, manager) => manager.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))', scope(service));

// Queues one durable preview or confirmation. Identical retries return the same job.
async function enqueueActivation(service, actor, kind, body, scopedKey) {
  const confirming = kind === 'activation_confirm';
  const request = confirming ? parseConfirm(body) : parsePreview(body);
  return service.activeManager_.transaction(async manager => {
    await lockScope(service, manager);
    const [existing] = await manager.query(`SELECT a.request,j.id,j.status FROM amazon_fbm_job j JOIN amazon_fbm_activation a ON a.job_id=j.id
      WHERE j.environment=$1 AND j.seller_id=$2 AND j.idempotency_key=$3`, [...scope(service), scopedKey]);
    if (existing) {
      if (!isDeepStrictEqual(existing.request, request)) throw failure(409, 'idempotency_conflict');
      return { id: existing.id, status: existing.status };
    }
    const settings = await service.loadSettings(manager, 'FOR SHARE');
    if (confirming) {
      if (service.fbmOptions.environment === 'live') throw failure(409, 'live_activation_not_authorized');
      const found = await findSnapshot(service, manager, request.snapshot_id);
      const current = await review(service, manager, found.snapshot, settings);
      check(found, current.lines, request, settings, current.fingerprint);
    } else if (!sameSet(request.marketplace_ids, settings.marketplace_ids)) {
      throw failure(409, 'marketplace_mismatch');
    }
    const id = randomUUID();
    const [inserted] = await manager.query(`INSERT INTO amazon_fbm_job(id,environment,seller_id,kind,idempotency_key)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT (environment,seller_id,idempotency_key) DO NOTHING RETURNING id`,
    [id, ...scope(service), kind, scopedKey]);
    if (!inserted) throw failure(409, 'idempotency_conflict');
    await manager.query(`INSERT INTO amazon_fbm_activation(job_id,environment,seller_id,actor,request)
      VALUES($1,$2,$3,$4,$5::jsonb)`, [id, ...scope(service), actor.id, JSON.stringify(request)]);
    return { id, status: 'pending' };
  });
}

// Preview reads no Amazon data itself: an order never captured would be missing
// from the reviewed lines and debited unreviewed after activation.
async function requireCapture(service, manager, marketplace_ids, cutoff) {
  for (const market of marketplace_ids) {
    const [poll] = await manager.query(`SELECT data FROM amazon_fbm_projection
      WHERE environment=$1 AND seller_id=$2 AND kind='polls' AND identity=$3`, [...scope(service), market]);
    const data = poll?.data;
    const fresh = data && Date.now() - Date.parse(data.last_success_at) <= SNAPSHOT_MINUTES * 60000;
    const clean = data && (data.rejected_orders === undefined ? !data.issues?.length : data.rejected_orders === 0);
    const covered = data?.history_cutoff && Date.parse(data.history_cutoff) <= Date.parse(cutoff);
    if (!fresh || !clean || !covered) throw failure(409, 'capture_required');
  }
}

async function preview(service, manager, job, command, settings) {
  if (!sameSet(command.request.marketplace_ids, settings.marketplace_ids)) throw failure(409, 'stale_review');
  await requireCapture(service, manager, command.request.marketplace_ids, command.request.cutoff);
  const { lines, fingerprint } = await review(service, manager, command.request, settings);
  const snapshot = { id: randomUUID(), version: settings.version, expires_at: new Date(Date.now() + SNAPSHOT_MINUTES * 60000).toISOString(),
    cutoff: command.request.cutoff, marketplace_ids: command.request.marketplace_ids, lines };
  await manager.query('UPDATE amazon_fbm_activation SET snapshot_id=$2,snapshot=$3::jsonb,fingerprint=$4 WHERE job_id=$1',
    [job.id, snapshot.id, JSON.stringify(snapshot), fingerprint]);
}

async function confirm(service, manager, job, command, settings) {
  if (service.fbmOptions.environment === 'live') throw failure(409, 'live_activation_not_authorized');
  const found = await findSnapshot(service, manager, command.request.snapshot_id);
  const current = await review(service, manager, found.snapshot, settings);
  check(found, current.lines, command.request, settings, current.fingerprint);
  await manager.query(`UPDATE amazon_fbm_settings SET mode='active',activation_revision=activation_revision+1,version=version+1,
    activated_at=clock_timestamp(),history_cutoff=$3 WHERE environment=$1 AND seller_id=$2`, [...scope(service), found.snapshot.cutoff]);
  await service.loadSettings(manager);
  // Remote observations from an earlier active period are not a baseline for this one.
  // Submissions stay: a write still in flight must be read back and overridden.
  await manager.query(`UPDATE amazon_fbm_publication SET observations='{}'::jsonb
    WHERE environment=$1 AND seller_id=$2`, scope(service));
  const decisions = new Map(command.request.line_decisions.map(d => [d.line_id, d.already_accounted_units]));
  const changed = new Set();
  // Only the reviewed lines, from their latest captured state. Simulation records are never read.
  for (const { order_id, line_id, variant_id, marketplace_id, order, line } of current.targets) {
    const units = decisions.get(line_id);
    if (units) {
      await service.ledger.account(manager, { order_id, line_id, variant_id, units, job_id: job.id });
      changed.add(variant_id);
    }
    const result = await service.ledger.apply(manager, { order_id, line_id, variant_id, marketplace_id, seller_sku: line.seller_sku,
      order_status: order.status, source_revision: order.updated_at, ordered_units: line.ordered_units,
      shipped_units: line.shipped_units, confirmed_canceled_units: line.confirmed_canceled_units, job_id: job.id });
    for (const id of result.changed_variant_ids) changed.add(id);
  }
  const applied = new Set(current.targets.map(t => t.line_id));
  const consumed = current.reviews.filter(r => r.request.line_decisions.some(d => applied.has(d.line_id))).map(r => r.job_id);
  if (consumed.length) await manager.query('UPDATE amazon_fbm_resolution SET consumed_at=clock_timestamp() WHERE job_id=ANY($1::uuid[])', [consumed]);
  for (const marketplace_id of found.snapshot.marketplace_ids) await service.projections(manager).refresh({ marketplace_id });
  // The new baseline is published for every matched offer, not only the variants whose stock moved.
  const offers = await manager.query(`SELECT DISTINCT data->>'variant_id' AS id FROM amazon_fbm_projection
    WHERE environment=$1 AND seller_id=$2 AND kind='offers' AND data->>'variant_id' IS NOT NULL`, scope(service));
  for (const offer of offers) changed.add(offer.id);
  if (changed.size) await service.queuePublication(manager, [...changed], 'activation');
}

// Runs a claimed activation job in one fenced transaction. Expected conflicts
// end the job as failed with a controlled issue; nothing is applied.
async function runActivation(service, job) {
  const lost = () => Object.assign(new Error('lease_lost'), { code: 'lease_lost' });
  try {
    return await service.activeManager_.transaction(async manager => {
      const locked = await manager.query(`WITH locked AS MATERIALIZED (
        SELECT id,lease_expires_at FROM amazon_fbm_job WHERE environment=$1 AND seller_id=$2 AND id=$3
        AND lease_token=$4 AND status='running' FOR UPDATE
      ) SELECT id FROM locked WHERE lease_expires_at > clock_timestamp()`, [...scope(service), job.id, job.lease_token]);
      if (!locked.length) throw lost();
      await lockScope(service, manager);
      const settings = await service.loadSettings(manager, 'FOR UPDATE');
      const [command] = await manager.query(`SELECT actor,request FROM amazon_fbm_activation
        WHERE environment=$1 AND seller_id=$2 AND job_id=$3`, [...scope(service), job.id]);
      let issue;
      await manager.query('SAVEPOINT fbm_activation');
      try {
        if (!command) throw failure(409, 'review_missing');
        // The grant may have been revoked since the command was queued.
        await service.withTransaction(manager).authorize({ id: command.actor }, ['amazon_fbm.manage']);
        await (job.kind === 'activation_confirm' ? confirm : preview)(service, manager, job, command, settings);
      } catch (error) {
        if (!error.status || error.status >= 500) throw error;
        await manager.query('ROLLBACK TO SAVEPOINT fbm_activation');
        await service.loadSettings(manager);
        issue = { code: error.code, message: 'The activation step could not be applied; preview and review again.' };
      }
      if (!await service.withTransaction(manager).finishJob(job.id, job.lease_token)) throw lost();
      const status = issue ? 'failed' : 'completed';
      await manager.query(`UPDATE amazon_fbm_job SET status=$4,progress=$5::jsonb,issues=$6::jsonb
        WHERE environment=$1 AND seller_id=$2 AND id=$3`, [...scope(service), job.id, status,
        JSON.stringify({ processed: 1, succeeded: issue ? 0 : 1, failed: issue ? 1 : 0, total: 1 }), JSON.stringify(issue ? [issue] : [])]);
      return { id: job.id, status };
    });
  } catch (error) {
    // A rolled back transaction must not leave this instance believing it is active.
    await service.loadSettings(service.activeManager_);
    if (error.code === 'lease_lost') return { id: job.id, status: 'lease_lost' };
    throw error;
  }
}

async function jobSnapshot(service, job) {
  if (job.kind !== 'activation_preview' || job.status !== 'completed') return null;
  const [row] = await service.activeManager_.query(`SELECT snapshot FROM amazon_fbm_activation
    WHERE environment=$1 AND seller_id=$2 AND job_id=$3`, [...scope(service), job.id]);
  return row?.snapshot || null;
}

// A new job repeating the failed read or publication. Reviewed commands need a new review instead.
async function retryJob(service, actor, id, scopedKey) {
  if (!uuid(id)) throw failure(404, 'not_found');
  const [previous] = await service.activeManager_.query(`SELECT kind,marketplace_id,status FROM amazon_fbm_job
    WHERE environment=$1 AND seller_id=$2 AND id=$3`, [...scope(service), id]);
  if (!previous) throw failure(404, 'not_found');
  if (!retryable.includes(previous.kind) || !['failed', 'partially_completed'].includes(previous.status)) throw failure(409, 'not_retryable');
  const command = { kind: previous.kind, ...(previous.marketplace_id ? { marketplace_id: previous.marketplace_id } : {}) };
  if (previous.kind === 'stock') {
    // The publisher only picks pending rows: failed ones get a fresh revision and attempt budget.
    await service.activeManager_.transaction(async manager => {
      const failed = await manager.query(`SELECT variant_id FROM amazon_fbm_publication
        WHERE environment=$1 AND seller_id=$2 AND status='failed' FOR UPDATE`, scope(service));
      if (failed.length) await service.queuePublication(manager, failed.map(row => row.variant_id), 'retry');
    });
  }
  const job = await service.enqueueJob(actor, command, scopedKey);
  return { id: job.id, status: job.status };
}

module.exports = { enqueueActivation, runActivation, jobSnapshot, retryJob };
