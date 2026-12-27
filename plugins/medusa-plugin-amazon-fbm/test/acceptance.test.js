// Acceptance table of docs/amazon-fbm-spec.md "Mock and verification", one test per row.
// Driven through the Admin router, the job workers, the variant subscriber and the standalone mock.
// Test-only liberties: checkout is a direct product_variant update, elapsed leases are simulated by
// expiring them, a crash is injected at the database manager, and retry backoff is set to zero.
// Nothing depends on wall-clock sleeps, because some hosts (WSL2) step the clock backwards.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const express = require('express');
const passport = require('passport');
const { Strategy } = require('passport-custom');
const { DataSource } = require('typeorm');
const { createServer } = require('../../../mock/amazon-fbm/server');
const postgres = require('./postgres');
const AmazonFbm = require('..');
const { runOnce } = require('../src/read-worker');
const { createClient } = require('../src/sp-api');
const { validate } = require('../contract/validate');
const api = require('../contract/openapi.json');

passport.use('admin-session', new Strategy((req, done) =>
  done(null, req.headers.authorization ? { userId: req.headers.authorization.slice(7) } : false)));
for (const name of ['admin-bearer', 'admin-api-token']) passport.use(name, new Strategy((_req, done) => done(null, false)));

const SKU = 'SKU-EXACT-1';
const DAY = 86400000;
const cutoff = new Date(Date.now() - 7 * DAY).toISOString();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(done) {
  for (let i = 0; i < 300; i++) {
    if (await done()) return;
    await sleep(100);
  }
  assert.fail('condition never became true');
}

async function listen(t, server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return `http://127.0.0.1:${server.address().port}`;
}

async function setup(t, { inventory = 5, listing = inventory } = {}) {
  const pg = postgres(t);
  const db = await new DataSource({ ...pg.options, migrations: [path.resolve(__dirname, '../dist/migrations/*.js')] }).initialize();
  t.after(() => db.destroy());
  await db.runMigrations();
  await db.query('CREATE TABLE product_variant (id text PRIMARY KEY, sku text, inventory_quantity integer NOT NULL, deleted_at timestamptz)');
  await db.query('CREATE TABLE "order" (id text PRIMARY KEY)'); // Stands for the native Medusa order table.
  await db.query("INSERT INTO product_variant VALUES ('v1',$1,$2,NULL)", [SKU, inventory]);
  for (const [actor, grant] of [['operator', 'manage'], ['operator', 'read'], ['operator', 'pii'], ['reader', 'read']]) {
    await db.query("INSERT INTO amazon_fbm_grant VALUES ('mock','seller-test',$1,$2)", [actor, `amazon_fbm.${grant}`]);
  }

  const mock = createServer({ dataDir: path.join(pg.scratch, 'mock') });
  const endpoint = await listen(t, mock);
  const upstream = [];
  mock.on('request', req => { if (!req.url.startsWith('/__mock/')) upstream.push({ method: req.method, url: req.url }); });
  const control = async (action, body) => {
    const response = await fetch(`${endpoint}/__mock/${action}`, { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-mock-control-key': 'mock-control' }, body: JSON.stringify(body) });
    assert.equal(response.status, 200, action);
  };

  // Orders in the Orders v2026-01-01 shape. lines: [itemId, sku, ordered, shipped]
  // Revisions are strictly increasing and earlier than the mock's own "now" stamps.
  let revision = 0;
  const createdAt = new Map();
  const order = (orderId, status, lines, { purchased, market = 'market-1', fulfilledBy = 'MERCHANT' } = {}) =>
    control('order', { order: { orderId,
      createdTime: createdAt.get(orderId) || createdAt.set(orderId, purchased || new Date(Date.now() - 60000).toISOString()).get(orderId),
      lastUpdatedTime: new Date(revision = Math.max(Date.now() - 60000, revision + 1)).toISOString(),
      salesChannel: { channelName: 'AMAZON', marketplaceId: market }, fulfillment: { fulfilledBy, fulfillmentStatus: status },
      proceeds: { grandTotal: { amount: '25.00', currencyCode: 'EUR' } },
      buyer: { buyerName: 'Synthetic Buyer', buyerEmail: 'synthetic@example.invalid' },
      recipient: { deliveryAddress: { name: 'Synthetic Recipient', addressLine1: '1 Example Road', city: 'Madrid', postalCode: '28001', countryCode: 'ES', phone: '+34000000000' } },
      orderItems: lines.map(([orderItemId, sellerSku, ordered, shipped = 0]) => ({ orderItemId, quantityOrdered: ordered,
        product: { sellerSku }, fulfillment: { quantityFulfilled: shipped, quantityUnfulfilled: ordered - shipped } })) } });
  // Hide the two seeded orders so each test owns its demand.
  for (const n of [1, 2]) await order(`111-0000000-000000${n}`, 'SHIPPED', [[`item-${n}`, SKU, 1, 1]], { fulfilledBy: 'AMAZON' });
  await control('publication', { delay_ms: 0 });
  const remote = (quantity, market = 'market-1', sku = SKU) => control('listing', { seller_sku: sku, marketplace_id: market, quantity });
  await remote(listing);

  // A new instance is a restarted process over the same database and mock.
  const boot = (manager = db.manager) => {
    const service = new AmazonFbm({ manager }, { environment: 'mock', seller_id: 'seller-test', endpoint,
      marketplace_ids: ['market-1'], history_cutoff: cutoff, retry_base_ms: 1, request_timeout_ms: 250 });
    service.fbmOptions.publication_retry_ms = 0;
    return service;
  };
  const h = { db, control, order, remote, upstream, boot, service: boot() };
  const container = { resolve: () => h.service };
  const app = express();
  app.use(passport.initialize());
  app.use((req, _res, next) => { req.scope = container; next(); });
  app.use(require('../src/admin').createRouter());
  const base = await listen(t, http.createServer(app));

  let keys = 0;
  h.request = async (method, route, body, { actor = 'operator' } = {}) => {
    const response = await fetch(`${base}/admin/amazon-fbm${route}`, { method, body: body && JSON.stringify(body),
      headers: { ...(actor ? { Authorization: `Bearer ${actor}` } : {}), 'Content-Type': 'application/json', 'Idempotency-Key': `key-${++keys}` } });
    return { status: response.status, cache: response.headers.get('cache-control'), body: await response.json() };
  };
  h.ok = async (method, route, contractPath, body) => {
    const response = await h.request(method, route, body);
    const responses = api.paths[contractPath][method.toLowerCase()].responses;
    const status = Object.keys(responses)[0];
    assert.equal(response.status, Number(status), JSON.stringify(response.body));
    validate(api, responses[status].content['application/json'].schema, response.body);
    return response.body;
  };
  h.job = id => h.ok('GET', `/jobs/${id}`, '/jobs/{id}');
  // With zero backoff a retry is due at once, even if the wall clock just stepped back.
  h.run = async () => {
    await db.query(`UPDATE amazon_fbm_job SET lease_expires_at=clock_timestamp()-interval '1 second'
      WHERE lease_owner='publication-retry' AND status='running' AND lease_expires_at < clock_timestamp()+interval '20 seconds'`);
    await db.query(`UPDATE amazon_fbm_publication SET next_attempt_at=NULL WHERE next_attempt_at < clock_timestamp()+interval '20 seconds'`);
    return runOnce(h.service);
  };
  // Runs queued work; bounded because a deferred increase stays due with zero backoff.
  h.drain = async (max = 10) => {
    const results = [];
    for (let i = 0; i < max; i++) {
      const result = await h.run();
      if (!result) break;
      results.push(result);
    }
    return results;
  };
  h.runJob = async id => {
    for (let i = 0; i < 20; i++) {
      const result = await h.run();
      assert.ok(result, `job ${id} was never claimed`);
      if (result.id === id) return result;
    }
    assert.fail(`job ${id} was never claimed`);
  };
  h.queueRead = (kind = 'orders', market = 'market-1') => h.ok('POST', '/jobs', '/jobs', { kind, marketplace_id: market });
  h.read = async (kind, market) => h.runJob((await h.queueRead(kind, market)).id);
  h.preview = async (markets = ['market-1']) => {
    const queued = await h.ok('POST', '/activation/preview', '/activation/preview', { cutoff, marketplace_ids: markets });
    assert.equal((await h.runJob(queued.id)).status, 'completed');
    return (await h.job(queued.id)).snapshot;
  };
  h.confirm = snapshot => h.request('POST', '/activation/confirm', { snapshot_id: snapshot.id, expected_version: snapshot.version,
    line_decisions: snapshot.lines.map(l => ({ line_id: l.line_id, already_accounted_units: l.already_accounted_units, reason: 'Reviewed.' })) });
  h.activate = async (markets = ['market-1']) => {
    for (const market of markets) await h.read('reconciliation', market);
    const response = await h.confirm(await h.preview(markets));
    assert.equal(response.status, 202, JSON.stringify(response.body));
    assert.equal((await h.runJob(response.body.id)).status, 'completed');
    await h.drain();
    assert.equal((await h.ok('GET', '/settings', '/settings')).mode, 'live');
  };
  const observer = createClient({ endpoint, retry_base_ms: 1 });
  h.quantity = async (market = 'market-1', sku = SKU) => (await observer.listing(market, sku)).quantity;
  h.stock = async (id = 'v1') => (await db.query('SELECT inventory_quantity AS q FROM product_variant WHERE id=$1', [id]))[0].q;
  h.movements = async () => (await db.query('SELECT reason,held_units,debited_units,released_units FROM amazon_fbm_movement ORDER BY created_at,id'))
    .map(m => [m.reason, m.held_units, m.debited_units, m.released_units]);
  h.patches = () => upstream.filter(r => r.method === 'PATCH').length;
  h.count = async table => (await db.query(`SELECT count(*)::int AS n FROM ${table}`))[0].n;
  // The real variant subscriber, fed through a minimal event bus.
  const handlers = {};
  const Subscriber = require('../dist/subscribers/amazon-fbm-variant').default;
  new Subscriber({ get amazonFbmService() { return h.service; },
    eventBusService: { subscribe: (event, handler) => { handlers[event] = handler; } } });
  h.checkout = async quantity => {
    await db.query("UPDATE product_variant SET inventory_quantity=$1 WHERE id='v1'", [quantity]);
    await handlers['product-variant.updated']({ id: 'v1' });
  };
  h.expireLeases = async () => {
    await db.query("UPDATE amazon_fbm_job SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE status='running'");
    await db.query("UPDATE amazon_fbm_publication SET locked_until=clock_timestamp()-interval '1 second' WHERE locked_until IS NOT NULL");
  };
  return h;
}

test('row 1: repeated pages, a crash after commit and restarted workers move stock once and lose no send', async t => {
  const h = await setup(t);
  await h.activate();
  await h.order('A', 'UNSHIPPED', [['a', SKU, 2]]);
  await h.order('B', 'PENDING', [['b', SKU, 1]]);

  // A provider page loop is bounded and applies nothing.
  await h.control('scenario', { kind: 'duplicate_pages' });
  assert.equal((await h.read()).status, 'failed');
  await h.control('scenario', { kind: null });
  assert.equal(await h.stock(), 5);
  assert.deepEqual(await h.movements(), []);

  // The process dies right after the intake transaction commits.
  let armed = false, dead = false;
  const manager = Object.create(h.db.manager);
  manager.transaction = async work => {
    if (dead) throw new Error('process_dead');
    const result = await h.db.manager.transaction(work);
    if (armed && (await h.db.query('SELECT 1 FROM amazon_fbm_movement LIMIT 1')).length) {
      dead = true;
      throw new Error('process_dead');
    }
    return result;
  };
  await h.queueRead();
  h.service = h.boot(manager);
  await h.service.loadSettings();
  armed = true;
  await assert.rejects(h.drain(), /process_dead/);
  assert.equal(await h.stock(), 2);
  assert.equal(await h.quantity(), 5, 'the send is still pending');
  assert.ok((await h.db.query("SELECT 1 FROM amazon_fbm_publication WHERE status='pending'")).length, 'the send survived');

  // Restart through the Medusa job loader, then die again between the send and its bookkeeping.
  let tick;
  const Loader = require('@medusajs/medusa/dist/loaders/helpers/jobs').default;
  await new Loader(path.resolve(__dirname, '../dist/jobs'), { resolve: name => name === 'jobSchedulerService' ?
    { create: async (job, _data, _schedule, handler) => { if (job === 'amazon-fbm-read') tick = handler; } } : h.service }).load();
  let sending = false;
  const second = Object.create(h.db.manager);
  second.transaction = async work => {
    if (sending && h.patches()) throw new Error('process_dead');
    return h.db.manager.transaction(work);
  };
  h.service = h.boot(second);
  await h.service.loadSettings();
  sending = true;
  await tick().catch(() => {}); // The scheduler may surface or swallow the death.
  assert.equal(h.patches(), 1);

  h.service = h.boot();
  await h.expireLeases();
  await tick();
  assert.equal(await h.quantity(), 2);
  assert.equal(h.patches(), 1, 'the unconfirmed send is verified by read-back, not repeated');

  // Re-reading the same pages is idempotent.
  await h.read();
  await h.read('reconciliation');
  await h.drain();
  assert.equal(await h.stock(), 2);
  assert.deepEqual((await h.movements()).sort(), [['debit', 0, 2, 0], ['hold', 1, 0, 0]]);
  assert.equal(await h.count('amazon_fbm_ledger_line'), 2);
  assert.equal(await h.count('"order"'), 0, 'no native order');
  assert.equal(await h.count("amazon_fbm_publication WHERE status<>'verified'"), 0);
});

test('row 2: hold, confirm and ship keep availability at 3; cancellation before shipment returns to 5 once', async t => {
  const shipped = await setup(t);
  await shipped.activate();
  for (const [status, units] of [['PENDING', 0], ['UNSHIPPED', 0], ['SHIPPED', 2]]) {
    await shipped.order('A', status, [['a', SKU, 2, units]]);
    assert.equal((await shipped.read()).status, 'completed');
    await shipped.drain();
    assert.equal(await shipped.stock(), 3, status);
    assert.equal(await shipped.quantity(), 3, status);
  }
  assert.deepEqual(await shipped.movements(), [['hold', 2, 0, 0], ['convert_hold', 0, 2, 0]]);

  const canceled = await setup(t);
  await canceled.activate();
  await canceled.order('C', 'PENDING', [['c', SKU, 2]]);
  await canceled.read();
  await canceled.drain();
  assert.deepEqual([await canceled.stock(), await canceled.quantity()], [3, 3]);
  await canceled.control('cancel', { order_id: 'C', confirmed: false });
  await canceled.read();
  await canceled.drain();
  assert.deepEqual([await canceled.stock(), await canceled.quantity()], [3, 3], 'a request is not a confirmation');
  await canceled.control('cancel', { order_id: 'C', confirmed: true });
  for (let i = 0; i < 2; i++) {
    assert.equal((await canceled.read()).status, 'completed');
    await canceled.drain();
    assert.deepEqual([await canceled.stock(), await canceled.quantity()], [5, 5]);
  }
  assert.deepEqual(await canceled.movements(), [['hold', 2, 0, 0], ['cancel_release', 0, 0, 2]]);

  // Contract: GET /orders/{id} returns the order's movements.
  const [summary] = (await canceled.ok('GET', '/orders', '/orders')).items;
  const detail = await canceled.ok('GET', `/orders/${summary.id}`, '/orders/{id}');
  assert.equal(detail.movements.length, 2, 'order detail exposes the applied movements');
});

test('row 3: a missing middle SKU quarantines one line and recovery applies only it, after review', async t => {
  const h = await setup(t, { inventory: 10 });
  await h.db.query("INSERT INTO product_variant VALUES ('v3','SKU-THREE',10,NULL)");
  await h.activate();
  await h.order('M', 'UNSHIPPED', [['one', SKU, 2], ['two', 'SKU-ABSENT', 3], ['three', 'SKU-THREE', 1]]);
  const first = await h.read();
  assert.equal(first.status, 'partially_completed');
  assert.ok((await h.job(first.id)).issues.length);
  const stocks = async () => [await h.stock(), await h.stock('v3')];
  assert.deepEqual(await stocks(), [8, 9]);
  assert.equal((await h.movements()).length, 2);
  const [summary] = (await h.ok('GET', '/orders', '/orders')).items;
  const lines = (await h.ok('GET', `/orders/${summary.id}`, '/orders/{id}')).lines;
  assert.deepEqual(lines.map(l => [l.seller_sku, l.status === 'quarantined']).sort(),
    [['SKU-ABSENT', true], ['SKU-EXACT-1', false], ['SKU-THREE', false]].sort());

  // The variant appearing is not enough: nothing is applied without the review.
  await h.db.query("INSERT INTO product_variant VALUES ('v2','SKU-ABSENT',10,NULL)");
  await h.read();
  assert.equal(await h.stock('v2'), 10);
  const incidents = async () => (await h.ok('GET', '/incidents?sku=SKU-ABSENT', '/incidents')).items;
  const [incident] = await incidents();
  assert.equal(incident.status, 'open');
  assert.equal(incident.affected_lines.length, 1);
  const queued = await h.ok('POST', `/incidents/${incident.id}/resolve`, '/incidents/{id}/resolve', { reason: 'SKU created.',
    expected_version: incident.version, line_decisions: [{ line_id: incident.affected_lines[0].line_id, already_accounted_units: 1, reason: 'One recorded by hand.' }] });
  assert.equal((await h.runJob(queued.id)).status, 'completed');
  assert.equal((await incidents())[0].status, 'resolved');
  for (let i = 0; i < 2; i++) assert.equal((await h.read()).status, 'completed');
  assert.equal(await h.stock('v2'), 8, 'only the two units not already accounted');
  assert.deepEqual(await stocks(), [8, 9], 'applied lines are not repeated');
  assert.equal((await h.movements()).length, 4);
});

test('row 4: an exact sellout replenishes; an oversale records one deficit of 2 and holds zero everywhere', async t => {
  const twoMarkets = async () => {
    const h = await setup(t);
    await h.remote(5, 'market-2');
    await h.ok('PATCH', '/settings', '/settings', { expected_version: 1, marketplace_ids: ['market-1', 'market-2'] });
    await h.activate(['market-1', 'market-2']);
    return h;
  };
  const readAll = async h => { await h.read('orders', 'market-1'); await h.read('orders', 'market-2'); };
  const quantities = async h => [await h.quantity('market-1'), await h.quantity('market-2')];
  const oversales = async h => (await h.ok('GET', '/incidents?type=oversale', '/incidents')).items;

  const exact = await twoMarkets();
  await exact.control('sale', { seller_sku: SKU, units: 5, order_id: 'S5' });
  await readAll(exact);
  await exact.drain();
  assert.equal(await exact.stock(), 0);
  assert.deepEqual(await quantities(exact), [0, 0]);
  assert.deepEqual(await oversales(exact), []);
  await exact.checkout(10);
  await readAll(exact);
  await exact.drain();
  assert.deepEqual(await quantities(exact), [10, 10]);

  const over = await twoMarkets();
  await over.control('sale', { seller_sku: SKU, units: 7, order_id: 'S7' });
  await readAll(over);
  await readAll(over);
  await over.drain();
  assert.equal(await over.stock(), 0);
  assert.deepEqual(await quantities(over), [0, 0]);
  let incidents = await oversales(over);
  assert.deepEqual(incidents.map(i => [i.status, i.shortage_units]), [['open', 2]]);
  await over.checkout(10);
  await readAll(over);
  await over.drain();
  assert.equal(await over.stock(), 10, 'replenishment does not compensate the deficit');
  assert.deepEqual(await quantities(over), [0, 0]);
  incidents = await oversales(over);
  assert.deepEqual(incidents.map(i => [i.status, i.shortage_units]), [['open', 2]]);

  const queued = await over.ok('POST', `/incidents/${incidents[0].id}/resolve`, '/incidents/{id}/resolve',
    { reason: 'Handled with the buyer.', expected_version: incidents[0].version, line_decisions: [] });
  assert.equal((await over.runJob(queued.id)).status, 'completed');
  await over.read('reconciliation', 'market-1');
  await over.read('reconciliation', 'market-2');
  await over.drain();
  assert.deepEqual(await quantities(over), [10, 10]);
});

test('row 5: a checkout and an Amazon sale with failed polling never go negative or raise unexplained stock', async t => {
  const h = await setup(t);
  await h.activate();
  // Amazon sells 4 (listing 5 -> 1) while a checkout leaves 3 locally; the sale is not polled yet.
  await h.control('sale', { seller_sku: SKU, units: 4, order_id: 'S4' });
  await h.checkout(3);
  // Spec "Publication and ordering": with 1 live and 3 local, writing 3 is an increase to hold
  // until the sale behind the difference is processed. The publisher queues that orders read.
  const [first] = await h.drain(1);
  assert.equal(first.status, 'partially_completed');
  assert.ok((await h.job(first.id)).issues.some(i => i.code === 'increase_deferred'));
  assert.equal(await h.quantity(), 1, 'unexplained increase published before the sale was polled');
  assert.equal(await h.count("amazon_fbm_job WHERE kind='orders' AND status='pending'"), 1);

  // Every Amazon read now fails: the queued intake and publication retries cannot proceed.
  await h.control('scenario', { kind: 'server_error', method: 'GET', count: 100 });
  const failing = await h.drain(4);
  assert.ok(failing.some(r => r.status === 'failed'), 'the queued orders read failed');
  await h.control('scenario', { kind: null });
  assert.equal(await h.stock(), 3, 'no local effect without a successful poll');
  assert.equal(await h.quantity(), 1, 'no increase after a failed poll');
  await h.drain(3);
  assert.equal(await h.quantity(), 1, 'a failed intake does not explain the drop');

  // Recovery: a successful poll captures the sale; stock never goes negative.
  assert.equal((await h.read()).status, 'completed');
  await h.drain();
  assert.equal(await h.stock(), 0);
  assert.equal(await h.quantity(), 0);
  const incidents = (await h.ok('GET', '/incidents?type=oversale', '/incidents')).items;
  assert.deepEqual(incidents.map(i => i.shortage_units), [1]);
});

test('row 6: dry-run, closed history and stale activation snapshots have no stock effect', async t => {
  const h = await setup(t, { inventory: 10 });
  await h.order('OPEN', 'UNSHIPPED', [['open', SKU, 2]]);
  await h.order('CLOSED', 'SHIPPED', [['closed', SKU, 1, 1]]);
  await h.order('OLD', 'UNSHIPPED', [['old', SKU, 3]], { purchased: new Date(Date.now() - 40 * DAY).toISOString() });
  await h.order('LATER', 'UNSHIPPED', [['later', SKU, 4]]);
  await h.read('reconciliation');
  await h.read('reconciliation');
  await h.checkout(10);
  await h.drain();
  assert.equal(await h.stock(), 10);
  assert.deepEqual(await h.movements(), []);
  assert.equal(await h.count('amazon_fbm_publication'), 0);
  assert.equal(h.patches(), 0);
  assert.ok(await h.count("amazon_fbm_simulation WHERE proposed_effect='debit'") >= 2);

  // LATER was simulated as a debit, then ships before activation.
  await h.order('LATER', 'SHIPPED', [['later', SKU, 4, 4]]);
  await h.read();
  let snapshot = await h.preview();
  assert.deepEqual(snapshot.lines.map(l => [l.outstanding_units, l.proposed_effect]), [[2, 'debit']]);

  await h.checkout(9);
  const rejected = await h.confirm(snapshot);
  assert.equal(rejected.status, 409);

  snapshot = await h.preview();
  const queued = await h.confirm(snapshot);
  assert.equal(queued.status, 202);
  await h.checkout(8); // Changes after the request but before the worker.
  assert.equal((await h.runJob(queued.body.id)).status, 'failed');
  assert.deepEqual((await h.job(queued.body.id)).issues.map(i => i.code), ['stale_review']);
  assert.equal((await h.ok('GET', '/settings', '/settings')).mode, 'dry_run');
  assert.equal(await h.stock(), 8);
  assert.deepEqual(await h.movements(), []);
  assert.equal(h.patches(), 0);

  await h.activate();
  await h.read();
  await h.drain();
  assert.equal(await h.stock(), 6);
  assert.deepEqual(await h.movements(), [['debit', 0, 2, 0]]);
});

test('row 7: personal detail is authorized before any upstream read, audited without data and never cached', async t => {
  const h = await setup(t);
  await h.order('P', 'UNSHIPPED', [['p', SKU, 1]]);
  await h.read();
  const [summary] = (await h.ok('GET', '/orders', '/orders')).items;
  const route = `/orders/${summary.id}/customer`;
  const personalReads = () => h.upstream.filter(r => /BUYER|RECIPIENT/.test(r.url)).length;

  const before = h.upstream.length;
  for (const [actor, status] of [[null, 401], ['reader', 403], ['stranger', 403]]) {
    const denied = await h.request('GET', route, undefined, { actor });
    assert.equal(denied.status, status);
    assert.equal(denied.cache, 'no-store');
    assert.doesNotMatch(JSON.stringify(denied.body), /Synthetic|example/);
  }
  assert.equal(h.upstream.length, before, 'no upstream call at all');

  const permitted = await h.request('GET', route);
  assert.equal(permitted.status, 200, JSON.stringify(permitted.body));
  validate(api, api.paths['/orders/{id}/customer'].get.responses['200'].content['application/json'].schema, permitted.body);
  assert.equal(permitted.cache, 'no-store');
  assert.equal(permitted.body.buyer.email, 'synthetic@example.invalid');
  assert.equal(permitted.body.billing_address, null);
  assert.equal(permitted.body.availability.billing_address, 'not_available');
  assert.equal(personalReads(), 1);

  const audit = await h.db.query('SELECT actor,order_id,outcome FROM amazon_fbm_admin_audit');
  assert.deepEqual(audit.map(a => [a.actor, a.order_id, a.outcome]).sort(), [
    [null, summary.id, 'denied'], ['reader', summary.id, 'denied'], ['stranger', summary.id, 'denied'], ['operator', summary.id, 'success'],
  ].sort());
  const tables = await h.db.query("SELECT tablename FROM pg_tables WHERE tablename LIKE 'amazon\\_fbm\\_%'");
  assert.ok(tables.length > 5);
  for (const { tablename } of tables) {
    assert.doesNotMatch(JSON.stringify(await h.db.query(`SELECT * FROM ${tablename}`)),
      /Synthetic Buyer|Synthetic Recipient|synthetic@example|Example Road|\+34000000000/, tablename);
  }
});

test('row 8: delayed acceptance, timeouts, 429 and 500 are read back, retried within bounds and reported', async t => {
  const h = await setup(t, { inventory: 20 });
  await h.activate();
  const issues = async id => (await h.job(id)).issues.map(i => i.code);
  const sent = () => h.patches();

  // ACCEPTED is not completion.
  await h.control('publication', { delay_ms: 3000 });
  await h.checkout(19);
  let count = sent();
  let result = await h.run();
  assert.equal(result.status, 'partially_completed');
  assert.deepEqual(await issues(result.id), ['publication_unverified']);
  assert.equal(await h.quantity(), 20);
  await waitFor(async () => await h.quantity() === 19);
  await h.drain();
  assert.equal(sent() - count, 1);
  await h.control('publication', { delay_ms: 0 });

  // Timeout after acceptance: the read-back confirms it without a second write.
  await h.control('scenario', { kind: 'timeout_after_acceptance', delay_ms: 800 });
  await h.checkout(18);
  count = sent();
  await h.run();
  // Let the accepted write land before the read-backs, so a loaded machine cannot exhaust them first.
  await waitFor(async () => await h.quantity() === 18);
  await h.drain();
  assert.equal(await h.quantity(), 18);
  assert.equal(sent() - count, 1);

  // Timeout before acceptance: read back first, then resend once.
  await h.control('scenario', { kind: 'timeout', method: 'PATCH', delay_ms: 800 });
  await h.checkout(17);
  count = sent();
  const calls = h.upstream.length;
  result = await h.run();
  assert.equal(result.status, 'partially_completed');
  assert.deepEqual(await issues(result.id), ['amazon_timeout']);
  assert.match(h.upstream.slice(calls).map(r => r.method).join(' '), /PATCH GET/);
  await h.drain();
  assert.equal(await h.quantity(), 17);
  assert.equal(sent() - count, 2);

  // 429 waits for Retry-After.
  await h.control('scenario', { kind: 'throttle', method: 'PATCH', retry_after: 120 });
  await h.checkout(16);
  count = sent();
  result = await h.run();
  assert.deepEqual(await issues(result.id), ['amazon_throttled']);
  await h.drain();
  assert.equal(sent() - count, 1, 'nothing is sent before Retry-After');
  assert.equal(await h.quantity(), 17);
  const [{ waiting }] = await h.db.query(`SELECT extract(epoch FROM next_attempt_at-clock_timestamp()) AS waiting
    FROM amazon_fbm_publication WHERE variant_id='v1'`);
  assert.ok(waiting > 100 && waiting < 140, `Retry-After not kept: ${waiting}s`);
  // The delay elapses.
  await h.db.query('UPDATE amazon_fbm_publication SET next_attempt_at=NULL');
  await h.expireLeases();
  await h.drain();
  assert.equal(await h.quantity(), 16);
  assert.equal(sent() - count, 2);

  // 500 on one of two variants is a partial failure.
  await h.db.query("INSERT INTO product_variant VALUES ('v2','SKU-UNMATCHED-1',10,NULL)");
  const [incident] = (await h.ok('GET', '/incidents?sku=SKU-UNMATCHED-1', '/incidents')).items;
  const review = await h.ok('POST', `/incidents/${incident.id}/resolve`, '/incidents/{id}/resolve',
    { reason: 'SKU created.', expected_version: incident.version, line_decisions: [] });
  assert.equal((await h.runJob(review.id)).status, 'completed');
  await h.read('reconciliation');
  await h.drain();
  assert.equal(await h.quantity('market-1', 'SKU-UNMATCHED-1'), 10);
  await h.control('scenario', { kind: 'server_error', method: 'PATCH' });
  await h.db.query("UPDATE product_variant SET inventory_quantity=9 WHERE id='v2'");
  await h.checkout(15);
  await h.db.transaction(manager => h.service.queuePublication(manager, ['v1', 'v2'], 'test'));
  result = await h.run();
  assert.equal(result.status, 'partially_completed');
  const partial = await h.job(result.id);
  assert.deepEqual([partial.progress.total, partial.progress.succeeded, partial.progress.failed], [2, 1, 1]);
  assert.deepEqual(partial.issues.map(i => i.code), ['amazon_unavailable']);
  await h.drain();
  assert.deepEqual([await h.quantity(), await h.quantity('market-1', 'SKU-UNMATCHED-1')], [15, 9]);

  // A persistent 500 stops after the attempt limit.
  await h.control('scenario', { kind: 'server_error', method: 'PATCH', count: 100 });
  await h.checkout(14);
  count = sent();
  const attempts = await h.drain(30);
  assert.ok(attempts.length < 30, 'retries end');
  assert.equal(sent() - count, 6);
  assert.deepEqual(await issues(attempts.at(-1).id), ['amazon_unavailable']);
  assert.equal(await h.quantity(), 15);
});

// Regression rows from the independent phase 4 verification.
test('preview refuses without a recent clean capture, so uncaptured orders are never debited unreviewed', async t => {
  const h = await setup(t);
  await h.order('A', 'UNSHIPPED', [['a', SKU, 2]]);
  const queued = await h.ok('POST', '/activation/preview', '/activation/preview', { cutoff, marketplace_ids: ['market-1'] });
  assert.equal((await h.runJob(queued.id)).status, 'failed');
  assert.deepEqual((await h.job(queued.id)).issues.map(i => i.code), ['capture_required']);
  assert.equal((await h.ok('GET', '/settings', '/settings')).mode, 'dry_run');
  assert.equal(await h.stock(), 5);
});
test('an Amazon sale between capture and the first publication holds the increase', async t => {
  const h = await setup(t);
  await h.read('reconciliation');
  const snap = await h.preview();
  await h.order('A', 'UNSHIPPED', [['a', SKU, 2]]);
  await h.remote(3); // Amazon already deducted the unpolled sale
  const res = await h.confirm(snap);
  assert.equal((await h.runJob(res.body.id)).status, 'completed');
  await h.drain();
  assert.equal(await h.quantity(), 3, 'raised Amazon over an unpolled sale');
});

test('retrying a failed stock job republishes failed variants', async t => {
  const h = await setup(t);
  await h.activate();
  await h.control('scenario', { kind: 'server_error', method: 'PATCH', count: 100 });
  await h.checkout(2);
  let failed;
  for (let i = 0; i < 12; i++) { const r = await h.run(); if (!r) break; if (r.status !== 'completed') failed = r; }
  await h.control('scenario', { kind: null });
  const retry = await h.ok('POST', `/jobs/${failed.id}/retry`, '/jobs/{id}/retry');
  await h.runJob(retry.id); await h.drain();
  assert.equal(await h.quantity(), 2);
});

test('a cancel after re-activation with a later cutoff still restores ledger stock', async t => {
  const h = await setup(t);
  await h.activate();
  await h.order('A', 'PENDING', [['a', SKU, 2]]);
  await h.read(); await h.drain();
  assert.equal(await h.stock(), 3);
  const s = await h.ok('GET', '/settings', '/settings');
  await h.ok('PATCH', '/settings', '/settings', { expected_version: s.version, mode: 'dry_run' });
  await h.read('reconciliation');
  const q = await h.ok('POST', '/activation/preview', '/activation/preview', { cutoff: new Date().toISOString(), marketplace_ids: ['market-1'] });
  await h.runJob(q.id);
  const snap = (await h.job(q.id)).snapshot;
  const res = await h.confirm(snap);
  assert.equal((await h.runJob(res.body.id)).status, 'completed');
  await h.drain();
  await h.order('A', 'PENDING', [['a', SKU, 2]]);
  await h.control('cancel', { order_id: 'A', confirmed: true });
  assert.equal((await h.read()).status, 'completed'); await h.drain();
  assert.equal(await h.stock(), 5);
});

test('an unresolved allocation conflict holds increases', async t => {
  const h = await setup(t, { inventory: 10 });
  await h.activate();
  await h.order('A', 'UNSHIPPED', [['a', SKU, 3]]);
  await h.read(); await h.drain();
  await h.order('A', 'UNSHIPPED', [['a', SKU, 1]]); // quantity lowered, no confirmed cancel
  assert.equal((await h.read()).status, 'partially_completed'); await h.drain();
  await h.checkout(9); await h.drain();
  assert.equal(await h.quantity(), 7, 'increase published despite unresolved allocation conflict');
});

test('a global buffer change is published', async t => {
  const h = await setup(t);
  await h.activate();
  const s = await h.ok('GET', '/settings', '/settings');
  await h.ok('PATCH', '/settings', '/settings', { expected_version: s.version, default_buffer: 4 });
  await h.drain();
  assert.equal(await h.quantity(), 1);
});

test('manage routes refuse read-only actors and live mode cannot be set', async t => {
  const h = await setup(t);
  for (const [m, p, b] of [['GET','/settings'],['PATCH','/settings',{expected_version:1,default_buffer:1}],['PATCH','/variants/v1/buffer',{buffer:1,expected_version:1}],
    ['POST','/connection/check'],['POST','/activation/preview',{}],['POST','/activation/confirm',{}],['POST','/jobs/00000000-0000-0000-0000-000000000000/retry']]) {
    assert.equal((await h.request(m, p, b, { actor: 'reader' })).status, 403, m + p);
  }
  assert.equal((await h.request('PATCH', '/settings', { expected_version: 1, mode: 'live' })).status, 400);
});

test('preview cannot reach back past the cutoff the capture read from', async t => {
  const h = await setup(t);
  await h.read('reconciliation');
  const queued = await h.ok('POST', '/activation/preview', '/activation/preview',
    { cutoff: new Date(Date.now() - 20 * DAY).toISOString(), marketplace_ids: ['market-1'] });
  assert.equal((await h.runJob(queued.id)).status, 'failed');
  assert.deepEqual((await h.job(queued.id)).issues.map(i => i.code), ['capture_required']);
});

test('re-activation holds the increase over an unpolled sale despite observations from the earlier active period', async t => {
  const h = await setup(t);
  await h.activate();
  await h.checkout(2); await h.drain();
  const s = await h.ok('GET', '/settings', '/settings');
  await h.ok('PATCH', '/settings', '/settings', { expected_version: s.version, mode: 'dry_run' });
  await h.checkout(5); await h.remote(5);
  await h.read('reconciliation');
  const snapshot = await h.preview();
  await h.order('A', 'UNSHIPPED', [['a', SKU, 2]]);
  await h.remote(3);
  const response = await h.confirm(snapshot);
  assert.equal((await h.runJob(response.body.id)).status, 'completed');
  await h.drain();
  assert.equal(await h.quantity(), 3);
});

test('re-activation still overrides a write in flight from the earlier active period', async t => {
  const h = await setup(t, { inventory: 2 });
  await h.activate();
  await h.control('publication', { delay_ms: 5000 });
  await h.checkout(5); await h.run();
  const s = await h.ok('GET', '/settings', '/settings');
  await h.ok('PATCH', '/settings', '/settings', { expected_version: s.version, mode: 'dry_run' });
  await h.checkout(2);
  await h.read('reconciliation');
  const response = await h.confirm(await h.preview());
  assert.equal((await h.runJob(response.body.id)).status, 'completed');
  await h.drain(4);
  // Both delayed writes land in order: the stale 5, then the overriding 2.
  await sleep(9000);
  assert.equal(await h.quantity(), 2);
});
