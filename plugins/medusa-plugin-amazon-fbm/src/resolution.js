const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');

const failure = (status, code) => Object.assign(new Error(code), { status, code });
const text = v => typeof v === 'string' && v.trim().length > 0 && v.length <= 1000;
const uuid = v => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const scope = service => [service.fbmOptions.environment, service.fbmOptions.seller_id];
const accounting = ['mapping', 'integrity'];

function parse(body) {
  const keys = ['reason', 'expected_version', 'line_decisions'];
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => !keys.includes(k)) ||
      !text(body.reason) || !Number.isSafeInteger(body.expected_version) || body.expected_version < 1 ||
      !Array.isArray(body.line_decisions) || body.line_decisions.length > 1000) throw failure(400, 'invalid_input');
  const decisions = body.line_decisions.map(d => {
    if (!d || typeof d !== 'object' || Object.keys(d).some(k => !['line_id', 'already_accounted_units', 'reason'].includes(k)) ||
        typeof d.line_id !== 'string' || !d.line_id || d.line_id.length > 255 || !text(d.reason) ||
        !Number.isSafeInteger(d.already_accounted_units) || d.already_accounted_units < 0) throw failure(400, 'invalid_input');
    return { line_id: d.line_id, already_accounted_units: d.already_accounted_units, reason: d.reason };
  });
  return { reason: body.reason, expected_version: body.expected_version, line_decisions: decisions };
}

// Shared by enqueue and the worker: the incident must still be open at the
// expected version, and decisions must cover exactly its affected lines.
function check(incident, request) {
  if (incident.status === 'resolved') throw failure(409, 'already_resolved');
  if (incident.version !== request.expected_version) throw failure(409, 'stale_review');
  const affected = new Map(accounting.includes(incident.type) ? incident.affected_lines.map(l => [l.line_id, l]) : []);
  const seen = new Set();
  for (const d of request.line_decisions) {
    const line = affected.get(d.line_id);
    if (!line || seen.has(d.line_id) || d.already_accounted_units > line.outstanding_units) throw failure(409, 'invalid_line_decisions');
    seen.add(d.line_id);
  }
  if (seen.size !== affected.size) throw failure(409, 'invalid_line_decisions');
}

async function lockIncident(service, manager, id) {
  const [row] = await manager.query(`SELECT id,data FROM amazon_fbm_projection
    WHERE environment=$1 AND seller_id=$2 AND kind='incidents' AND id=$3 FOR UPDATE`, [...scope(service), id]);
  if (!row) throw failure(404, 'not_found');
  return row;
}

// The reviewed exact match becomes the binding for this market's offers and
// order lines with that SKU, so the next refresh no longer reports a change.
async function rebind(service, manager, incident, variant) {
  await manager.query(`UPDATE amazon_fbm_projection SET state=jsonb_set(state,'{binding}',to_jsonb($5::text))
    WHERE environment=$1 AND seller_id=$2 AND kind='offers' AND marketplace_id=$3 AND data->>'seller_sku'=$4`,
  [...scope(service), incident.marketplace_id, incident.seller_sku, variant]);
  const orders = await manager.query(`SELECT id,data,state FROM amazon_fbm_projection
    WHERE environment=$1 AND seller_id=$2 AND kind='orders' AND marketplace_id=$3`, [...scope(service), incident.marketplace_id]);
  for (const row of orders) {
    const bindings = { ...(row.state.bindings || {}) };
    let changed = false;
    for (const line of row.data.lines || []) {
      if (line.seller_sku === incident.seller_sku && line.id in bindings && bindings[line.id] !== variant) { bindings[line.id] = variant; changed = true; }
    }
    if (changed) await manager.query(`UPDATE amazon_fbm_projection SET state=jsonb_set(state,'{bindings}',$2::jsonb) WHERE id=$1`,
      [row.id, JSON.stringify(bindings)]);
  }
}

// Queues one durable review. Identical retries return the same job; a different
// incident or request under the same scoped key conflicts.
async function enqueueResolution(service, actor, incidentId, body, scopedKey) {
  await service.authorize(actor, ['amazon_fbm.manage']);
  const request = parse(body);
  if (!uuid(incidentId)) throw failure(404, 'not_found');
  return service.activeManager_.transaction(async manager => {
    const replay = async () => {
      const [existing] = await manager.query(`SELECT r.incident_id,r.request,j.id,j.status FROM amazon_fbm_job j
        JOIN amazon_fbm_resolution r ON r.job_id=j.id
        WHERE j.environment=$1 AND j.seller_id=$2 AND j.idempotency_key=$3`, [...scope(service), scopedKey]);
      if (existing && (existing.incident_id !== incidentId || !isDeepStrictEqual(existing.request, request))) throw failure(409, 'idempotency_conflict');
      return existing && { id: existing.id, status: existing.status };
    };
    const earlier = await replay();
    if (earlier) return earlier;
    const incident = await lockIncident(service, manager, incidentId);
    // Concurrent identical retries serialize on the incident lock; the winner's
    // committed job is visible to this fresh read.
    const raced = await replay();
    if (raced) return raced;
    check(incident.data, request);
    const id = randomUUID();
    const [inserted] = await manager.query(`INSERT INTO amazon_fbm_job(id,environment,seller_id,kind,idempotency_key)
      VALUES($1,$2,$3,'incident_review',$4) ON CONFLICT (environment,seller_id,idempotency_key) DO NOTHING RETURNING id`,
    [id, ...scope(service), scopedKey]);
    if (!inserted) throw failure(409, 'idempotency_conflict');
    await manager.query(`INSERT INTO amazon_fbm_resolution(job_id,environment,seller_id,incident_id,actor,request)
      VALUES($1,$2,$3,$4,$5,$6::jsonb)`, [id, ...scope(service), incidentId, actor.id, JSON.stringify(request)]);
    return { id, status: 'pending' };
  });
}

// Runs a claimed incident_review job in one fenced transaction. Expected
// conflicts end the job as failed with a controlled issue; nothing is applied.
async function runResolution(service, job) {
  return service.activeManager_.transaction(async manager => {
    const fence = async () => {
      const locked = await manager.query(`WITH locked AS MATERIALIZED (
        SELECT id,lease_expires_at FROM amazon_fbm_job WHERE environment=$1 AND seller_id=$2 AND id=$3
        AND lease_token=$4 AND status='running' FOR UPDATE
      ) SELECT id FROM locked WHERE lease_expires_at > clock_timestamp()`, [...scope(service), job.id, job.lease_token]);
      if (!locked.length) throw Object.assign(new Error('lease_lost'), { code: 'lease_lost' });
    };
    await fence();
    // Same lock as projection refresh, so a concurrent refresh cannot overwrite the resolution.
    await manager.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))', scope(service));
    const [command] = await manager.query(`SELECT incident_id,actor,request FROM amazon_fbm_resolution
      WHERE environment=$1 AND seller_id=$2 AND job_id=$3`, [...scope(service), job.id]);
    let issue;
    await manager.query('SAVEPOINT fbm_review');
    try {
      if (!command) throw failure(409, 'review_missing');
      // The requester must still hold manage when the review runs, and the mode
      // is re-read inside this transaction before any ledger effect.
      await service.withTransaction(manager).authorize({ id: command.actor }, ['amazon_fbm.manage']);
      await service.loadSettings?.(manager, 'FOR SHARE');
      const row = await lockIncident(service, manager, command.incident_id);
      const incident = row.data;
      check(incident, command.request);
      let variant = null;
      if (accounting.includes(incident.type)) {
        const candidates = incident.seller_sku === null ? [] : await manager.query(
          'SELECT id FROM product_variant WHERE sku=$1 AND deleted_at IS NULL', [incident.seller_sku]);
        if (candidates.length !== 1) throw failure(409, 'mapping_unresolved');
        variant = candidates[0].id;
        await rebind(service, manager, incident, variant);
      }
      // Accounted units become ledger state only when stock writes are active.
      if (service.ledger?.mode === 'active' && variant) {
        for (const d of command.request.line_decisions) {
          if (!d.already_accounted_units) continue;
          const line = incident.affected_lines.find(l => l.line_id === d.line_id);
          await service.ledger.account(manager, { order_id: line.order_id, line_id: d.line_id, variant_id: variant,
            units: d.already_accounted_units, job_id: job.id });
        }
      }
      const resolved = { ...incident, status: 'resolved', resolved_at: new Date().toISOString(), resolved_by: command.actor,
        resolution_reason: command.request.reason, version: incident.version + 1 };
      await manager.query('UPDATE amazon_fbm_projection SET data=$2::jsonb WHERE id=$1', [row.id, JSON.stringify(resolved)]);
    } catch (error) {
      if (!error.status || error.status >= 500) throw error;
      await manager.query('ROLLBACK TO SAVEPOINT fbm_review');
      issue = { code: error.code, message: 'The incident review could not be applied; refresh and review again.' };
    }
    if (!await service.withTransaction(manager).finishJob(job.id, job.lease_token)) throw Object.assign(new Error('lease_lost'), { code: 'lease_lost' });
    const progress = { processed: 1, succeeded: issue ? 0 : 1, failed: issue ? 1 : 0, total: 1 };
    await manager.query(`UPDATE amazon_fbm_job SET status=$4,progress=$5::jsonb,issues=$6::jsonb
      WHERE environment=$1 AND seller_id=$2 AND id=$3`,
    [...scope(service), job.id, issue ? 'failed' : 'completed', JSON.stringify(progress), JSON.stringify(issue ? [issue] : [])]);
    return { id: job.id, status: issue ? 'failed' : 'completed' };
  }).catch(error => {
    if (error.code === 'lease_lost') return { id: job.id, status: 'lease_lost' };
    throw error;
  });
}

module.exports = { enqueueResolution, runResolution };
