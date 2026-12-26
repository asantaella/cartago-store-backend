const { randomUUID } = require('node:crypto');

const failure = (status, code) => Object.assign(new Error(code), { status, code });
const scope = service => [service.fbmOptions.environment, service.fbmOptions.seller_id];
const identifier = v => typeof v === 'string' && v.trim().length > 0 && v.length <= 255;
const integer = minimum => v => Number.isSafeInteger(v) && v >= minimum && v <= 2147483647;
const timestamp = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(v) &&
  Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0, 19) === v.slice(0, 19);

const patchable = {
  marketplace_ids: v => Array.isArray(v) && v.length > 0 && v.every(identifier) && new Set(v).size === v.length,
  warehouse_id: identifier,
  order_poll_seconds: integer(60),
  reconciliation_seconds: integer(60),
  automation_enabled: v => typeof v === 'boolean',
  default_buffer: integer(0),
  mode: v => v === 'dry_run',
  history_cutoff: timestamp,
};
// Changing the stock source, markets or baseline needs a new activation review.
const revalidated = ['marketplace_ids', 'warehouse_id', 'history_cutoff'];

// One row per environment and seller, seeded from the plugin options on first use.
async function readSettings(service, manager, lock = '') {
  const options = service.fbmOptions;
  const select = () => manager.query(`SELECT * FROM amazon_fbm_settings WHERE environment=$1 AND seller_id=$2 ${lock}`, scope(service));
  let [row] = await select();
  if (row) return row;
  await manager.query(`INSERT INTO amazon_fbm_settings
    (environment,seller_id,warehouse_id,default_buffer,marketplace_ids,history_cutoff)
    VALUES($1,$2,$3,$4,$5::jsonb,$6) ON CONFLICT DO NOTHING`,
  [...scope(service), options.warehouse_id || 'default', options.default_buffer, JSON.stringify(options.marketplace_ids), options.history_cutoff]);
  [row] = await select();
  return row;
}

// The contract names the enabled write mode "live"; it is stored as "active".
const publicSettings = row => ({
  version: row.version, marketplace_ids: row.marketplace_ids, warehouse_id: row.warehouse_id,
  order_poll_seconds: row.order_poll_seconds, reconciliation_seconds: row.reconciliation_seconds,
  automation_enabled: row.automation_enabled, default_buffer: row.default_buffer,
  mode: row.mode === 'active' ? 'live' : 'dry_run', activation_revision: row.activation_revision,
  history_cutoff: row.history_cutoff.toISOString(),
});

async function updateSettings(service, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || !integer(1)(body.expected_version)) throw failure(400, 'invalid_input');
  const changes = Object.entries(body).filter(([key]) => key !== 'expected_version');
  if (!changes.length || changes.some(([key, value]) => !patchable[key]?.(value))) throw failure(400, 'invalid_input');
  const updated = await service.activeManager_.transaction(async manager => {
    const row = await readSettings(service, manager, 'FOR UPDATE');
    if (row.version !== body.expected_version) throw failure(409, 'stale_version');
    const next = { ...row, ...body };
    const stops = row.mode === 'active' && (body.mode === 'dry_run' || changes.some(([key]) => revalidated.includes(key)));
    if (stops) Object.assign(next, { mode: 'dry_run', activation_revision: row.activation_revision + 1 });
    else next.mode = row.mode;
    await manager.query(`UPDATE amazon_fbm_settings SET version=version+1,mode=$3,activation_revision=$4,warehouse_id=$5,
      order_poll_seconds=$6,reconciliation_seconds=$7,automation_enabled=$8,default_buffer=$9,marketplace_ids=$10::jsonb,
      history_cutoff=$11 WHERE environment=$1 AND seller_id=$2`,
    [...scope(service), next.mode, next.activation_revision, next.warehouse_id, next.order_poll_seconds, next.reconciliation_seconds,
      next.automation_enabled, next.default_buffer, JSON.stringify(next.marketplace_ids), next.history_cutoff]);
    // A new global buffer changes the target of every variant without an override.
    if (next.mode === 'active' && next.default_buffer !== row.default_buffer) {
      const offers = await manager.query(`SELECT DISTINCT data->>'variant_id' AS id FROM amazon_fbm_projection
        WHERE environment=$1 AND seller_id=$2 AND kind='offers' AND data->>'variant_id' IS NOT NULL`, scope(service));
      if (offers.length) await service.queuePublication(manager, offers.map(offer => offer.id), 'buffer');
    }
    return readSettings(service, manager);
  });
  service.applySettings(updated);
  return publicSettings(updated);
}

// Enqueues due polls. Time-bucketed keys make overlapping or repeated ticks idempotent.
async function enqueueDue(service, now = Date.now()) {
  const manager = service.activeManager_;
  const settings = await service.loadSettings(manager);
  if (!settings.automation_enabled) return [];
  const created = [];
  for (const market of settings.marketplace_ids) {
    const [poll] = await manager.query(`SELECT data FROM amazon_fbm_projection
      WHERE environment=$1 AND seller_id=$2 AND kind='polls' AND identity=$3`, [...scope(service), market]);
    const last = Date.parse(poll?.data.last_success_at || 0);
    // Reconciliation is due a full interval after the last one was queued, not at
    // every time-bucket boundary.
    const [reconciled] = await manager.query(`SELECT max(created_at) AS at FROM amazon_fbm_job
      WHERE environment=$1 AND seller_id=$2 AND kind='reconciliation' AND marketplace_id=$3`, [...scope(service), market]);
    const lastReconciliation = reconciled?.at ? reconciled.at.getTime() : 0;
    for (const [kind, seconds, due] of [
      ['orders', settings.order_poll_seconds, now - last >= settings.order_poll_seconds * 1000],
      ['reconciliation', settings.reconciliation_seconds, now - lastReconciliation >= settings.reconciliation_seconds * 1000],
    ]) {
      if (!due) continue;
      const key = `schedule:${kind}:${market}:${seconds}:${Math.floor(now / (seconds * 1000))}`;
      // An unfinished job of the same kind already covers this poll.
      const [job] = await manager.query(`INSERT INTO amazon_fbm_job(id,environment,seller_id,kind,marketplace_id,idempotency_key)
        SELECT $1,$2,$3,$4,$5,$6 WHERE NOT EXISTS (SELECT 1 FROM amazon_fbm_job WHERE environment=$2 AND seller_id=$3
          AND kind=$4 AND marketplace_id=$5 AND status IN ('pending','running'))
        ON CONFLICT (environment,seller_id,idempotency_key) DO NOTHING RETURNING id,kind,marketplace_id`,
      [randomUUID(), ...scope(service), kind, market, key]);
      if (job) created.push(job);
    }
  }
  return created;
}

// Read-only probe through the existing client; provider errors never leave this function.
async function checkConnection(service) {
  const settings = await service.loadSettings(service.activeManager_);
  const market = settings.marketplace_ids[0];
  const issues = [];
  const probe = async (read, code, message) => {
    try { await read(); return true; }
    catch { issues.push({ code, message }); return false; }
  };
  const orders = await probe(() => service.fbmClient.orders(market, new Date(Date.now() - 300000).toISOString()),
    'order_read_failed', 'Orders could not be read.');
  const offers = await probe(() => service.fbmClient.offers(market), 'offer_read_failed', 'Offers could not be read.');
  return {
    status: orders && offers ? 'connected' : orders || offers ? 'degraded' : 'unavailable',
    checked_at: new Date().toISOString(),
    // Personal detail and shared marketplace stock are not probed, so not claimed.
    capabilities: { order_reads: orders, offer_reads: offers, availability_writes: service.writesActive(),
      personal_detail: false, checkout_inventory: true, shared_marketplace_stock_verified: false },
    issues,
  };
}

module.exports = { readSettings, publicSettings, updateSettings, enqueueDue, checkConnection };
