// Regressions found by independent verification of phase 3: incident
// recurrence, SKU rebinding, refresh/resolution races and concurrent retries.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { DataSource } = require('typeorm');
const postgres = require('./postgres');
const AmazonFbm = require('..');
const { enqueueResolution } = require('../src/resolution');
const { runOnce } = require('../src/read-worker');

const scope = { environment: 'mock', seller_id: 'seller-test' };
const offers = [{ marketplace_id: 'market-1', seller_sku: 'EXACT', asin: null, price: null, observed_quantity: 1 }];

async function setup(t) {
  const pg = postgres(t);
  const db = await new DataSource({ ...pg.options, migrations: [path.resolve(__dirname, '../dist/migrations/*.js')] }).initialize();
  t.after(() => db.destroy());
  await db.runMigrations();
  await db.query('CREATE TABLE product_variant (id text PRIMARY KEY, sku text, inventory_quantity integer NOT NULL, deleted_at timestamptz)');
  await db.query("INSERT INTO product_variant VALUES ('v1','EXACT',10,NULL)");
  await db.query("INSERT INTO amazon_fbm_grant VALUES ('mock','seller-test','admin-1','amazon_fbm.manage')");
  const service = new AmazonFbm({ manager: db.manager }, scope);
  service.fbmOptions = { ...scope, marketplace_ids: ['market-1'], history_cutoff: '2026-11-25T00:00:00Z', default_buffer: 0 };
  const order = (id, lineOverrides = {}) => ({ amazon_order_id: id, marketplace_id: 'market-1', status: 'unshipped',
    purchased_at: '2026-12-20T00:00:00Z', updated_at: '2026-12-20T00:00:00Z', total: null,
    lines: [{ amazon_order_item_id: 'i1', seller_sku: 'EXACT', ordered_units: 2, shipped_units: 0, confirmed_canceled_units: 0, ...lineOverrides }] });
  const refresh = orders => db.transaction(m => service.projections(m).refresh({ marketplace_id: 'market-1', orders, offers }));
  const incidents = async () => (await db.query("SELECT id,data FROM amazon_fbm_projection WHERE kind='incidents' ORDER BY data->>'created_at', id")).map(r => r.data);
  const offer = async () => (await db.query("SELECT data FROM amazon_fbm_projection WHERE kind='offers'"))[0].data;
  const resolve = (incident, key = 'k1') => enqueueResolution(service, { id: 'admin-1' }, incident.id, { reason: 'Reviewed.',
    expected_version: incident.version,
    line_decisions: ['mapping', 'integrity'].includes(incident.type) ? incident.affected_lines.map(l => ({ line_id: l.line_id, already_accounted_units: 0, reason: 'None.' })) : [] }, key);
  return { db, service, order, refresh, incidents, offer, resolve };
}

test('an integrity problem that recurs after resolution opens a new incident and blocks until reviewed again', async t => {
  const h = await setup(t);
  await h.db.query("UPDATE product_variant SET sku='OTHER'");
  await h.refresh([h.order('o1')]);
  await h.db.query("UPDATE product_variant SET sku='EXACT'");
  const [first] = await h.incidents();
  await h.resolve(first);
  assert.equal((await runOnce(h.service)).status, 'completed');
  await h.refresh([]);
  assert.equal((await h.offer()).sync_status !== 'blocked', true);
  await h.db.query("UPDATE product_variant SET sku='OTHER'");
  await h.refresh([h.order('o2')]);
  const after = await h.incidents();
  assert.deepEqual(after.map(i => i.status), ['resolved', 'open']);
  assert.equal(after[0].resolved_by, 'admin-1', 'resolved history is kept unchanged');
  await h.db.query("UPDATE product_variant SET sku='EXACT'");
  await h.refresh([]);
  assert.equal((await h.offer()).sync_status, 'blocked', 'recovery needs a new manual review');
});

test('a resolved allocation incident is not reopened by the same line but a new uncertain line opens a new one', async t => {
  const h = await setup(t);
  const uncertain = id => h.order(id, { shipped_units: 2, confirmed_canceled_units: 1 });
  await h.refresh([uncertain('o1')]);
  const [first] = await h.incidents();
  assert.equal(first.type, 'allocation');
  await h.resolve(first);
  assert.equal((await runOnce(h.service)).status, 'completed');
  await h.refresh([uncertain('o1')]);
  assert.deepEqual((await h.incidents()).map(i => i.status), ['resolved']);
  await h.refresh([uncertain('o2')]);
  const after = await h.incidents();
  // created_at comes from the wall clock, which can step back under load: compare without order.
  assert.deepEqual(after.map(i => [i.status, i.affected_lines.length]).sort(), [['open', 1], ['resolved', 1]]);
  assert.equal((await h.offer()).sync_status, 'blocked');
});

test('resolving a changed SKU binding rebinds offers and lines to the reviewed variant', async t => {
  const h = await setup(t);
  await h.refresh([h.order('o1')]);
  await h.db.query("UPDATE product_variant SET deleted_at=now()");
  await h.db.query("INSERT INTO product_variant VALUES ('v2','EXACT',4,NULL)");
  await h.refresh([]);
  const [changed] = await h.incidents();
  await h.resolve(changed);
  assert.equal((await runOnce(h.service)).status, 'completed');
  await h.refresh([]);
  const offer = await h.offer();
  assert.equal(offer.match_status, 'matched');
  assert.equal(offer.variant_id, 'v2');
  assert.notEqual(offer.sync_status, 'blocked');
  const [orderRow] = await h.db.query("SELECT state FROM amazon_fbm_projection WHERE kind='orders'");
  assert.deepEqual(Object.values(orderRow.state.bindings), ['v2']);
});

test('a refresh running concurrently with the resolution worker cannot undo the resolution', async t => {
  const h = await setup(t);
  await h.refresh([h.order('o1', { shipped_units: 2, confirmed_canceled_units: 1 })]);
  const [incident] = await h.incidents();
  await h.resolve(incident);
  let release, reached;
  const gate = new Promise(r => { release = r; });
  const paused = new Promise(r => { reached = r; });
  const refreshing = h.db.transaction(async m => {
    const p = h.service.projections(m);
    const put = p.put.bind(p);
    p.put = async (...args) => { if (args[0] === 'incidents') { reached(); await gate; } return put(...args); };
    await p.refresh({ marketplace_id: 'market-1', orders: [], offers });
  });
  await paused;
  const working = runOnce(h.service);
  await new Promise(r => setTimeout(r, 300));
  release();
  await refreshing;
  assert.equal((await working).status, 'completed');
  const [final] = await h.incidents();
  assert.deepEqual([final.status, final.resolved_by, final.version], ['resolved', 'admin-1', incident.version + 1]);
});

test('identical concurrent resolution retries all return the same job', async t => {
  const h = await setup(t);
  await h.db.query("UPDATE product_variant SET sku='OTHER'");
  await h.refresh([h.order('o1')]);
  const [incident] = await h.incidents();
  const results = await Promise.all([1, 2, 3, 4].map(() => h.resolve(incident, 'same')));
  assert.equal(new Set(results.map(r => r.id)).size, 1);
});
