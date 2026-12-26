const { randomUUID } = require('node:crypto');

const scope = service => [service.fbmOptions.environment, service.fbmOptions.seller_id];
const leaseLost = () => Object.assign(new Error('lease_lost'), { code: 'lease_lost' });
const LEASE_SECONDS = 300;
// Incident reviews share the queue and are dispatched to their own worker.
const sanitizedIssue = () => ({ code: 'read_refresh_failed', message: 'A marketplace refresh could not be completed.' });

const conflictIssue = code => ({ code, message: 'A stock transition could not be applied and requires review.' });
const transitions = ['pending', 'unshipped', 'partially_shipped', 'shipped', 'canceled'];

// Applies captured order lines to checkout stock inside the fenced capture transaction.
async function applyIntake(service, manager, job, marketplace, input, summary, settings) {
  const changed = new Set();
  const conflicts = new Map();
  for (const { order_id, line_id, order, line, variant_id, blocks } of input.orders ? summary?.intake || [] : []) {
    if (!variant_id || blocks.length || line._missing || line.ordered_units === null || !transitions.includes(order.status)) continue;
    // Before the cutoff, and closed at the activation baseline, only lines the
    // ledger already holds keep following Amazon (a later cancel still releases).
    const beforeCutoff = order.purchased_at < service.fbmOptions.history_cutoff;
    if (beforeCutoff || (['shipped', 'canceled'].includes(order.status) && Date.parse(order.purchased_at) < settings.activated_at.getTime())) {
      const [known] = await manager.query(`SELECT 1 FROM amazon_fbm_ledger_line
        WHERE environment=$1 AND seller_id=$2 AND line_id=$3`, [...scope(service), line_id]);
      if (!known) continue;
    }
    await manager.query('SAVEPOINT fbm_line');
    try {
      const result = await service.ledger.apply(manager, { order_id, line_id, variant_id, marketplace_id: marketplace,
        seller_sku: line.seller_sku, order_status: order.status, source_revision: order.updated_at, ordered_units: line.ordered_units,
        shipped_units: line.shipped_units, confirmed_canceled_units: line.confirmed_canceled_units, job_id: job.id });
      for (const id of result.changed_variant_ids) changed.add(id);
      if (result.status === 'stale') conflicts.set('stale', conflictIssue('stale'));
      await manager.query('RELEASE SAVEPOINT fbm_line');
    } catch (error) {
      if (!error.status || error.status >= 500) throw error;
      await manager.query('ROLLBACK TO SAVEPOINT fbm_line');
      conflicts.set(error.code, conflictIssue(error.code));
    }
  }
  const issues = [...conflicts.values()];
  // Recalculate offers from the stock just applied.
  if (changed.size) await service.projections(manager).refresh({ marketplace_id: marketplace });
  if (issues.length) {
    await manager.query(`UPDATE amazon_fbm_projection SET data=jsonb_set(data,'{issues}',coalesce(data->'issues','[]'::jsonb)||$4::jsonb)
      WHERE environment=$1 AND seller_id=$2 AND kind='polls' AND identity=$3`, [...scope(service), marketplace, JSON.stringify(issues)]);
  }
  // Increases held for this intake are retried now instead of at the next deferral tick.
  const deferred = await manager.query(`SELECT variant_id FROM amazon_fbm_publication WHERE environment=$1 AND seller_id=$2
    AND status='pending' AND last_issue->>'code'='increase_deferred'`, scope(service));
  for (const row of deferred) changed.add(row.variant_id);
  if (changed.size) await service.queuePublication(manager, [...changed], 'intake');
  // Reconciliation also repairs publications missed by events.
  if (job.kind === 'reconciliation') {
    const offers = await manager.query(`SELECT DISTINCT data->>'variant_id' AS id FROM amazon_fbm_projection
      WHERE environment=$1 AND seller_id=$2 AND kind='offers' AND marketplace_id=$3 AND data->>'variant_id' IS NOT NULL`,
    [...scope(service), marketplace]);
    if (offers.length) await service.queuePublication(manager, offers.map(offer => offer.id), 'reconciliation');
  }
  return issues;
}

// One durable claim per invocation. HTTP reads happen before the transaction;
// the database lease fences projection capture, checkpointing and completion.
async function runOnce(service) {
  const job = await service.claimJob(`fbm-read-${randomUUID()}`, LEASE_SECONDS);
  if (!job) return null;
  // Every worker follows the persisted settings, including the ledger mode.
  const { activation_revision: revision } = await service.loadSettings(service.activeManager_);
  if (job.kind === 'incident_review') return require('./resolution').runResolution(service, job);
  if (job.kind.startsWith('activation_')) return require('./activation').runActivation(service, job);
  if (job.kind === 'stock') return service.runPublication(job);
  const options = service.fbmOptions;
  const markets = job.marketplace_id ? [job.marketplace_id] : options.marketplace_ids;
  const results = { ...(job.marketplace_results || {}) };
  let terminal;
  // Renewed between remote phases only; an expired or stolen lease stops the run.
  const renew = async () => {
    if (!await service.renewJob(job.id, job.lease_token, LEASE_SECONDS)) throw leaseLost();
  };
  async function capture(marketplace, input, readError, last) {
    return service.activeManager_.transaction(async manager => {
      const locked = await manager.query(`WITH locked AS MATERIALIZED (
        SELECT id,lease_expires_at FROM amazon_fbm_job
        WHERE environment=$1 AND seller_id=$2 AND id=$3 AND lease_token=$4 AND status='running' FOR UPDATE
      ) SELECT id FROM locked WHERE lease_expires_at > clock_timestamp()`,
      [...scope(service), job.id, job.lease_token]);
      if (!locked.length) throw leaseLost();
      let summary;
      const captureIssues = [];
      if (!readError) {
        // Same lock order as activation: projections first, then the settings row.
        await manager.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))', scope(service));
        const settings = await service.loadSettings(manager, 'FOR SHARE');
        summary = await service.projections(manager).refresh(input);
        // Mode and generation are rechecked here, immediately before any side effect.
        if (service.writesActive() && settings.activation_revision === revision) {
          captureIssues.push(...await applyIntake(service, manager, job, marketplace, input, summary, settings));
        }
      }
      if (summary?.rejected_orders > 0) captureIssues.push({ code: 'order_rejected', message: 'Some orders were rejected and not captured.' });
      if (summary?.quarantined > 0) captureIssues.push({ code: 'projection_review_required', message: 'Some captured lines or offers require review.' });
      results[marketplace] = { captured: !readError, issues: readError ? [sanitizedIssue()] : captureIssues };
      const entries = markets.map(market => results[market]).filter(Boolean);
      const issues = entries.flatMap(result => result.issues);
      const succeeded = entries.filter(result => result.captured && !result.issues.length).length;
      const progress = { processed: entries.length, succeeded, failed: entries.length - succeeded, total: markets.length };
      const [rows] = await manager.query(`UPDATE amazon_fbm_job SET marketplace_results=$5::jsonb,
        progress=$6::jsonb,issues=$7::jsonb,updated_at=clock_timestamp()
        WHERE environment=$1 AND seller_id=$2 AND id=$3 AND lease_token=$4
        AND status='running' AND lease_expires_at > clock_timestamp() RETURNING id`,
      [...scope(service), job.id, job.lease_token, JSON.stringify(results), JSON.stringify(progress), JSON.stringify(issues)]);
      if (!rows.length) throw leaseLost();
      if (last) {
        terminal = issues.length ? entries.some(result => result.captured) ? 'partially_completed' : 'failed' : 'completed';
        // Reuse the foundation's post-lock wall-clock completion fence. Clearing
        // ownership and setting the terminal failure state are one transaction.
        if (!await service.withTransaction(manager).finishJob(job.id, job.lease_token)) throw leaseLost();
        if (terminal !== 'completed') await manager.query(`UPDATE amazon_fbm_job SET status=$4
          WHERE environment=$1 AND seller_id=$2 AND id=$3`, [...scope(service), job.id, terminal]);
      }
    });
  }
  try {
    const pending = markets.filter(market => !results[market]?.captured);
    // A previous owner may have captured every market before crashing. Finish
    // under the new lease without repeating the already durable captures.
    if (!pending.length) {
      return await service.activeManager_.transaction(async manager => {
        const state = Object.values(results).some(result => result.issues.length) ? 'partially_completed' : 'completed';
        if (!await service.withTransaction(manager).finishJob(job.id, job.lease_token)) throw leaseLost();
        if (state !== 'completed') await manager.query(`UPDATE amazon_fbm_job SET status=$4
          WHERE environment=$1 AND seller_id=$2 AND id=$3`, [...scope(service), job.id, state]);
        return { id: job.id, status: state };
      });
    }
    for (const [index, market] of pending.entries()) {
      const input = { marketplace_id: market };
      let error;
      try {
        if (!['orders', 'offers', 'reconciliation'].includes(job.kind) || !options.marketplace_ids.includes(market)) throw new Error('unsupported_read');
        if (job.kind !== 'offers') {
          await renew();
          input.orders = await service.fbmClient.orders(market, options.history_cutoff);
          if (!Array.isArray(input.orders)) throw new Error('invalid_orders');
        }
        if (job.kind !== 'orders') {
          await renew();
          input.observed_at = new Date().toISOString();
          input.offers = await service.fbmClient.offers(market);
          if (!Array.isArray(input.offers)) throw new Error('invalid_offers');
        }
      } catch (caught) {
        if (caught.code === 'lease_lost') throw caught;
        error = caught;
      }
      await renew();
      try { await capture(market, input, error, index === pending.length - 1); }
      catch (caught) {
        if (caught.code === 'lease_lost') throw caught;
        // A structural projection error rolls back that market only. Record a
        // controlled failure through a fresh fenced transaction, then continue.
        await capture(market, null, caught, index === pending.length - 1);
      }
    }
    return { id: job.id, status: terminal };
  } catch (error) {
    if (error.code === 'lease_lost') return { id: job.id, status: 'lease_lost' };
    throw error; // Storage failures retain the lease for durable expiry recovery.
  }
}

module.exports = { runOnce };
