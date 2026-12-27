const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const express = require('express');
const passport = require('passport');
const { Strategy } = require('passport-custom');
const { DataSource } = require('typeorm');
const postgres = require('./postgres');
const AmazonFbm = require('..');
const { Ledger } = require('../src/ledger');
const { runOnce } = require('../src/read-worker');
const { validate } = require('../contract/validate');
const api = require('../contract/openapi.json');

passport.use('admin-session', new Strategy((req, done) =>
  done(null, req.headers.authorization ? { userId: req.headers.authorization.slice(7) } : false)));
for (const name of ['admin-bearer', 'admin-api-token']) passport.use(name, new Strategy((_req, done) => done(null, false)));

const scope = { environment: 'mock', seller_id: 'seller-test' };
const now = '2026-12-20T00:00:00.000Z';

async function setup(t) {
  const pg = postgres(t);
  const db = await new DataSource({ ...pg.options, migrations: [path.resolve(__dirname, '../dist/migrations/*.js')] }).initialize();
  t.after(() => db.destroy());
  await db.runMigrations();
  await db.query('CREATE TABLE product_variant (id text PRIMARY KEY, sku text, inventory_quantity integer NOT NULL, deleted_at timestamptz)');
  await db.query("INSERT INTO product_variant VALUES ('variant-1','EXACT',5,NULL)");
  const service = new AmazonFbm({ manager: db.manager }, scope);
  service.fbmOptions = { ...scope, marketplace_ids: ['market-1'], history_cutoff: '2026-11-25T00:00:00Z', default_buffer: 0 };
  for (const [actor, grant] of [['manager', 'manage'], ['manager', 'read'], ['reader', 'read']]) {
    await db.query("INSERT INTO amazon_fbm_grant VALUES ('mock','seller-test',$1,$2)", [actor, `amazon_fbm.${grant}`]);
  }
  const incident = async (type, extra = {}) => {
    const id = randomUUID();
    const data = { id, type, status: 'open', variant_id: type === 'oversale' ? 'variant-1' : null, seller_sku: extra.sku || 'EXACT',
      marketplace_id: 'market-1', shortage_units: type === 'oversale' ? 2 : 0, affected_lines: extra.lines || [], created_at: now,
      version: 1, resolved_at: null, resolved_by: null, resolution_reason: null };
    const identity = type === 'oversale' ? JSON.stringify(['oversale', 'variant-1']) : JSON.stringify(['market-1', data.seller_sku, null]);
    await db.query(`INSERT INTO amazon_fbm_projection(id,environment,seller_id,kind,identity,marketplace_id,data)
      VALUES($1,'mock','seller-test','incidents',$2,'market-1',$3::jsonb)`, [id, identity, JSON.stringify(data)]);
    return id;
  };
  const read = async id => (await db.query("SELECT data FROM amazon_fbm_projection WHERE id=$1", [id]))[0].data;
  const job = async id => (await db.query('SELECT status,issues,kind FROM amazon_fbm_job WHERE id=$1', [id]))[0];
  const app = express();
  app.use(passport.initialize());
  app.use((req, _res, next) => { req.scope = { resolve: () => service }; next(); });
  app.use(require('../src/admin').createRouter());
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const post = (id, body, { actor = 'manager', key = 'key-1' } = {}) => new Promise((resolve, reject) => {
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${actor}`, ...(key ? { 'Idempotency-Key': key } : {}) };
    const req = http.request({ host: '127.0.0.1', port: server.address().port, method: 'POST',
      path: `/admin/amazon-fbm/incidents/${id}/resolve`, headers }, res => {
      let text = '';
      res.on('data', chunk => text += chunk);
      res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
  return { db, service, incident, read, job, post };
}

const body = (extra = {}) => ({ reason: 'Shortage reviewed with the warehouse.', expected_version: 1, line_decisions: [], ...extra });

test('resolution requests are authorized, validated, idempotent and conflict on stale or out-of-scope input', async t => {
  const h = await setup(t);
  const id = await h.incident('oversale');
  assert.equal((await h.post(id, body(), { actor: 'reader' })).status, 403);
  for (const bad of [{ reason: '' }, { expected_version: 0 }, { line_decisions: 'x' }, { extra: true },
    { line_decisions: [{ line_id: 'line-1', already_accounted_units: -1, reason: 'x' }] }]) {
    assert.equal((await h.post(id, body(bad))).status, 400, JSON.stringify(bad));
  }
  assert.equal((await h.post(id, body(), { key: null })).status, 400);
  assert.equal((await h.post(randomUUID(), body())).status, 404);
  assert.equal((await h.post(id, body({ expected_version: 2 }))).status, 409);
  assert.equal((await h.post(id, body({ line_decisions: [{ line_id: 'line-1', already_accounted_units: 0, reason: 'x' }] }))).status, 409);
  const first = await h.post(id, body());
  assert.equal(first.status, 202);
  validate(api, api.paths['/incidents/{id}/resolve'].post.responses[202].content['application/json'].schema, first.body);
  assert.deepEqual((await h.post(id, body())).body, first.body);
  assert.equal((await h.post(id, body({ reason: 'Different reason.' }))).status, 409);
  assert.equal((await h.job(first.body.id)).kind, 'incident_review');
  assert.equal((await h.read(id)).status, 'open', 'queuing alone resolves nothing');
});

test('the worker resolves an oversale with actor, time and reason, unblocks the variant and changes no stock', async t => {
  const h = await setup(t);
  const id = await h.incident('oversale');
  const ledger = new Ledger(h.db.manager, { ...scope, warehouse_id: 'warehouse-1', mode: 'active' });
  assert.equal(await ledger.blocked(h.db.manager, 'variant-1'), true);
  const { body: queued } = await h.post(id, body());
  assert.deepEqual(await runOnce(h.service), { id: queued.id, status: 'completed' });
  const resolved = await h.read(id);
  assert.equal(resolved.status, 'resolved');
  assert.equal(resolved.resolved_by, 'manager');
  assert.equal(resolved.resolution_reason, 'Shortage reviewed with the warehouse.');
  assert.ok(Date.parse(resolved.resolved_at) > Date.parse(now));
  assert.equal(resolved.version, 2);
  assert.equal(resolved.shortage_units, 2, 'the deficit is history, not compensated');
  validate(api, api.components.schemas.Incident, resolved);
  assert.equal(await ledger.blocked(h.db.manager, 'variant-1'), false);
  assert.equal((await h.db.query("SELECT inventory_quantity AS q FROM product_variant"))[0].q, 5);
  assert.equal(await runOnce(h.service), null, 'a completed review is not replayed');
  assert.equal((await h.post(id, body(), { key: 'key-2' })).status, 409, 'already resolved');
});

test('a review whose incident changed after queuing fails as stale and leaves the incident open', async t => {
  const h = await setup(t);
  const id = await h.incident('oversale');
  const { body: queued } = await h.post(id, body());
  await h.db.query("UPDATE amazon_fbm_projection SET data=jsonb_set(data,'{version}','2') WHERE id=$1", [id]);
  assert.deepEqual(await runOnce(h.service), { id: queued.id, status: 'failed' });
  assert.deepEqual((await h.job(queued.id)).issues.map(issue => issue.code), ['stale_review']);
  assert.equal((await h.read(id)).status, 'open');
});

test('SKU recovery needs an exact match and one decision per affected line; decisions record accounted units', async t => {
  const h = await setup(t);
  const lines = [{ order_id: 'order-1', line_id: 'line-1', outstanding_units: 2, shortage_units: 0 }];
  const id = await h.incident('integrity', { sku: 'LATER', lines });
  const decisions = [{ line_id: 'line-1', already_accounted_units: 1, reason: 'Recorded manually in Medusa.' }];
  assert.equal((await h.post(id, body())).status, 409, 'missing decision');
  assert.equal((await h.post(id, body({ line_decisions: [...decisions, ...decisions] }))).status, 409, 'duplicate decision');
  assert.equal((await h.post(id, body({ line_decisions: [{ ...decisions[0], line_id: 'other' }] }))).status, 409, 'out of scope');
  assert.equal((await h.post(id, body({ line_decisions: [{ ...decisions[0], already_accounted_units: 3 }] }))).status, 409, 'exceeds outstanding');
  const { body: early } = await h.post(id, body({ line_decisions: decisions }), { key: 'early' });
  assert.deepEqual(await runOnce(h.service), { id: early.id, status: 'failed' });
  assert.deepEqual((await h.job(early.id)).issues.map(issue => issue.code), ['mapping_unresolved']);
  assert.equal((await h.read(id)).status, 'open');

  await h.db.query("INSERT INTO product_variant VALUES ('variant-2','LATER',4,NULL)");
  h.service.ledger = new Ledger(h.db.manager, { ...scope, warehouse_id: 'warehouse-1', mode: 'active' });
  const { body: queued } = await h.post(id, body({ line_decisions: decisions }), { key: 'late' });
  assert.deepEqual(await runOnce(h.service), { id: queued.id, status: 'completed' });
  assert.equal((await h.read(id)).status, 'resolved');
  const moves = await h.service.ledger.movements(h.db.manager, 'line-1');
  assert.deepEqual(moves.map(m => [m.variant_id, m.debited_units, m.reason]), [['variant-2', 1, 'already_accounted']]);
  assert.equal((await h.db.query("SELECT inventory_quantity AS q FROM product_variant WHERE id='variant-2'"))[0].q, 4);
  const stored = (await h.db.query('SELECT actor,request FROM amazon_fbm_resolution WHERE job_id=$1', [queued.id]))[0];
  assert.equal(stored.actor, 'manager');
  assert.deepEqual(stored.request.line_decisions, decisions);
});

test('in dry-run the review records decisions without ledger effects', async t => {
  const h = await setup(t);
  await h.db.query("INSERT INTO product_variant VALUES ('variant-2','LATER',4,NULL)");
  const lines = [{ order_id: 'order-1', line_id: 'line-1', outstanding_units: 2, shortage_units: 0 }];
  const id = await h.incident('integrity', { sku: 'LATER', lines });
  const { body: queued } = await h.post(id, body({ line_decisions: [{ line_id: 'line-1', already_accounted_units: 2, reason: 'Counted.' }] }));
  assert.deepEqual(await runOnce(h.service), { id: queued.id, status: 'completed' });
  assert.equal((await h.read(id)).status, 'resolved');
  assert.equal((await h.db.query('SELECT count(*)::int AS n FROM amazon_fbm_movement'))[0].n, 0);
  assert.equal((await h.db.query('SELECT count(*)::int AS n FROM amazon_fbm_ledger_line'))[0].n, 0);
});

test('a review whose requester lost the manage grant before it runs fails as forbidden and changes nothing', async t => {
  const h = await setup(t);
  const id = await h.incident('oversale');
  const { body: queued } = await h.post(id, body());
  await h.db.query("DELETE FROM amazon_fbm_grant WHERE admin_id='manager' AND permission='amazon_fbm.manage'");
  assert.deepEqual(await runOnce(h.service), { id: queued.id, status: 'failed' });
  assert.deepEqual((await h.job(queued.id)).issues.map(issue => issue.code), ['forbidden']);
  assert.equal((await h.read(id)).status, 'open');
});
