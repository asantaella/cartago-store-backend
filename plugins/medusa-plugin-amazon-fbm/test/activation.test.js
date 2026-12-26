const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const express = require('express');
const passport = require('passport');
const { Strategy } = require('passport-custom');
const { DataSource } = require('typeorm');
const postgres = require('./postgres');
const AmazonFbm = require('..');
const { runOnce } = require('../src/read-worker');
const { validate } = require('../contract/validate');
const api = require('../contract/openapi.json');

passport.use('admin-session', new Strategy((req, done) =>
  done(null, req.headers.authorization ? { userId: req.headers.authorization.slice(7) } : false)));
for (const name of ['admin-bearer', 'admin-api-token']) passport.use(name, new Strategy((_req, done) => done(null, false)));

const cutoff = '2026-11-25T00:00:00Z';
const day = offset => new Date(Date.now() - 3 * 86400000 + offset * 1000).toISOString();
const line = (id, extra = {}) => ({ amazon_order_item_id: id, seller_sku: 'EXACT', ordered_units: 2, shipped_units: 0, confirmed_canceled_units: 0, ...extra });
const order = (id, status, lines, extra = {}) => ({ amazon_order_id: id, marketplace_id: 'market-1', status,
  purchased_at: day(0), updated_at: day(1), total: null, lines, ...extra });

async function setup(t, { environment = 'mock', quantity = 20, ...extra } = {}) {
  const pg = postgres(t);
  const db = await new DataSource({ ...pg.options, migrations: [path.resolve(__dirname, '../dist/migrations/*.js')] }).initialize();
  t.after(() => db.destroy());
  await db.runMigrations();
  await db.query('CREATE TABLE product_variant (id text PRIMARY KEY, sku text, inventory_quantity integer NOT NULL, deleted_at timestamptz)');
  await db.query("INSERT INTO product_variant VALUES ('variant-1','EXACT',$1,NULL)", [quantity]);
  const service = new AmazonFbm({ manager: db.manager }, { environment, seller_id: 'seller-test', ...extra });
  service.fbmOptions = { environment, seller_id: 'seller-test', marketplace_ids: ['market-1'], history_cutoff: cutoff, default_buffer: 0 };
  for (const [actor, grant] of [['manager', 'manage'], ['manager', 'read'], ['reader', 'read']]) {
    await db.query('INSERT INTO amazon_fbm_grant VALUES ($1,$2,$3,$4)', [environment, 'seller-test', actor, `amazon_fbm.${grant}`]);
  }
  const amazon = { orders: [], offers: [{ seller_sku: 'EXACT', marketplace_id: 'market-1', asin: null, price: null, observed_quantity: 1 }] };
  service.fbmClient = { orders: async () => structuredClone(amazon.orders), offers: async () => structuredClone(amazon.offers) };
  const published = [];
  service.queuePublication = async (manager, variantIds, reason) => {
    assert.ok(manager.queryRunner.isTransactionActive, 'publication is queued inside the caller transaction');
    if (service.writesActive() && variantIds.length) published.push({ variants: [...variantIds], reason });
  };
  const app = express();
  app.use(passport.initialize());
  app.use((req, _res, next) => { req.scope = { resolve: () => service }; next(); });
  app.use(require('../src/admin').createRouter());
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  let keys = 0;
  const request = (method, route, body, { actor = 'manager', key = `key-${++keys}` } = {}) => new Promise((resolve, reject) => {
    const headers = { Authorization: `Bearer ${actor}`, ...(body ? { 'Content-Type': 'application/json' } : {}), ...(key ? { 'Idempotency-Key': key } : {}) };
    const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path: `/admin/amazon-fbm${route}`, headers }, res => {
      let text = '';
      res.on('data', chunk => text += chunk);
      res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });
  // Success bodies must match the declared contract response.
  const ok = async (method, route, contractPath, body, options) => {
    const response = await request(method, route, body, options);
    const status = Object.keys(api.paths[contractPath][method.toLowerCase()].responses)[0];
    assert.equal(response.status, Number(status), JSON.stringify(response.body));
    validate(api, api.paths[contractPath][method.toLowerCase()].responses[status].content['application/json'].schema, response.body);
    return response.body;
  };
  const job = id => ok('GET', `/jobs/${id}`, '/jobs/{id}');
  const read = async (kind = 'orders') => {
    await service.enqueueJob({ id: 'manager' }, { kind, marketplace_id: 'market-1' }, `read-${++keys}`);
    return runOnce(service);
  };
  const settings = () => ok('GET', '/settings', '/settings');
  const preview = async (body = { cutoff, marketplace_ids: ['market-1'] }) => {
    const queued = await ok('POST', '/activation/preview', '/activation/preview', body);
    assert.equal((await runOnce(service)).status, 'completed');
    return (await job(queued.id)).snapshot;
  };
  const decisions = (snapshot, accounted = {}) => snapshot.lines.map(l => ({ line_id: l.line_id,
    already_accounted_units: accounted[l.line_id] ?? l.already_accounted_units, reason: 'Reviewed.' }));
  const confirm = (snapshot, line_decisions = decisions(snapshot), options) => request('POST', '/activation/confirm',
    { snapshot_id: snapshot.id, expected_version: snapshot.version, line_decisions }, options);
  const activate = async () => {
    // Preview requires a recent clean capture of every enabled market.
    assert.equal((await read('reconciliation')).status, 'completed');
    const response = await confirm(await preview());
    assert.equal(response.status, 202, JSON.stringify(response.body));
    assert.equal((await runOnce(service)).status, 'completed');
  };
  const stock = async (id = 'variant-1') => (await db.query('SELECT inventory_quantity AS q FROM product_variant WHERE id=$1', [id]))[0].q;
  const movements = () => db.query('SELECT line_id,variant_id,held_units,debited_units,released_units,reason FROM amazon_fbm_movement ORDER BY created_at,id');
  const lineId = async (amazonOrder, item) => (await db.query(`SELECT data FROM amazon_fbm_projection WHERE kind='orders' AND identity=$1`, [amazonOrder]))[0]
    .data.lines.find(l => l.amazon_order_item_id === item).id;
  return { db, service, amazon, published, request, ok, job, read, settings, preview, decisions, confirm, activate, stock, movements, lineId };
}

test('settings seed from plugin options, are versioned and can never enable writes directly', async t => {
  const h = await setup(t);
  const seeded = await h.settings();
  assert.deepEqual(seeded, { version: 1, marketplace_ids: ['market-1'], warehouse_id: 'default', order_poll_seconds: 300,
    reconciliation_seconds: 1800, automation_enabled: false, default_buffer: 0, mode: 'dry_run', activation_revision: 0,
    history_cutoff: '2026-11-25T00:00:00.000Z' });
  assert.equal(h.service.writesActive(), false);
  assert.equal((await h.request('GET', '/settings', null, { actor: 'reader' })).status, 403);
  assert.equal((await h.request('PATCH', '/settings', { expected_version: 1, automation_enabled: true }, { actor: 'reader' })).status, 403);
  for (const bad of [{ expected_version: 1 }, { expected_version: 1, mode: 'live' }, { expected_version: 1, order_poll_seconds: 10 },
    { expected_version: 1, default_buffer: -1 }, { expected_version: 1, seller_id: 'x' }, { expected_version: 1, history_cutoff: 'soon' }]) {
    assert.equal((await h.request('PATCH', '/settings', bad)).status, 400, JSON.stringify(bad));
  }
  const patched = await h.ok('PATCH', '/settings', '/settings', { expected_version: 1, default_buffer: 3, automation_enabled: true });
  assert.deepEqual([patched.version, patched.default_buffer, patched.automation_enabled, patched.mode, patched.activation_revision], [2, 3, true, 'dry_run', 0]);
  assert.equal((await h.request('PATCH', '/settings', { expected_version: 1, default_buffer: 9 })).status, 409);
  await h.read('offers');
  assert.equal((await h.db.query(`SELECT data FROM amazon_fbm_projection WHERE kind='offers'`))[0].data.target_quantity, 17);
  assert.equal((await h.db.query('SELECT count(*)::int AS n FROM amazon_fbm_settings'))[0].n, 1);
});

test('preview and confirm apply only outstanding units, consume dry-run accounted units once and go active', async t => {
  const h = await setup(t);
  h.amazon.orders = [
    order('open-hold', 'pending', [line('a')]),
    order('open-debit', 'unshipped', [line('b', { seller_sku: 'LATER', ordered_units: 3 })]),
    order('closed', 'shipped', [line('c', { shipped_units: 2 })]),
    order('history', 'unshipped', [line('d')], { purchased_at: '2026-01-01T00:00:00Z' }),
  ];
  await h.read('reconciliation');
  await h.db.query("INSERT INTO product_variant VALUES ('variant-2','LATER',4,NULL)");
  await h.read();
  const [incident] = (await h.ok('GET', '/incidents', '/incidents')).items;
  const b = await h.lineId('open-debit', 'b');
  await h.ok('POST', `/incidents/${incident.id}/resolve`, '/incidents/{id}/resolve', { reason: 'Recovered.', expected_version: incident.version,
    line_decisions: [{ line_id: b, already_accounted_units: 1, reason: 'Recorded by hand.' }] });
  assert.equal((await runOnce(h.service)).status, 'completed');
  assert.equal((await h.movements()).length, 0);
  h.published.length = 0;

  const snapshot = await h.preview();
  const a = await h.lineId('open-hold', 'a');
  assert.deepEqual(Object.fromEntries(snapshot.lines.map(l => [l.line_id, [l.outstanding_units, l.already_accounted_units, l.proposed_effect]])),
    { [a]: [2, 0, 'hold'], [b]: [3, 1, 'debit'] });
  assert.equal((await h.stock()) + (await h.stock('variant-2')), 24, 'preview changes no stock');
  const good = h.decisions(snapshot);
  for (const bad of [good.slice(1), [...good, good[0]], [...good, { line_id: 'other', already_accounted_units: 0, reason: 'x' }],
    good.map(d => d.line_id === a ? { ...d, already_accounted_units: 3 } : d)]) {
    assert.equal((await h.confirm(snapshot, bad)).status, 409);
  }
  const queued = await h.confirm(snapshot, good, { key: 'confirm' });
  assert.equal(queued.status, 202);
  assert.deepEqual((await h.confirm(snapshot, good, { key: 'confirm' })).body, queued.body);
  assert.equal((await h.settings()).mode, 'dry_run', 'queuing alone activates nothing');
  assert.equal((await runOnce(h.service)).status, 'completed');
  assert.equal(await h.stock(), 18);
  assert.equal(await h.stock('variant-2'), 2);
  assert.deepEqual((await h.movements()).map(m => [m.line_id, m.held_units, m.debited_units, m.reason]).sort(),
    [[a, 2, 0, 'hold'], [b, 0, 1, 'already_accounted'], [b, 0, 2, 'debit']].sort());
  const after = await h.settings();
  assert.deepEqual([after.mode, after.activation_revision, after.version], ['live', 1, 2]);
  assert.equal(h.service.writesActive(), true);
  assert.equal(h.service.capabilities().amazon_writes, true);
  assert.equal(h.service.ledger.mode, 'active');
  assert.deepEqual(h.published.at(-1).variants.sort(), ['variant-1', 'variant-2']);
  assert.ok((await h.db.query('SELECT consumed_at FROM amazon_fbm_resolution'))[0].consumed_at);
  assert.equal((await h.db.query(`SELECT data FROM amazon_fbm_projection WHERE kind='offers'`))[0].data.target_quantity, 18,
    'applied demand is not subtracted twice');
  // A later intake of the same state, and a new preview, apply nothing again.
  await h.read();
  assert.equal((await h.movements()).length, 3);
  assert.equal(await h.stock(), 18);
  assert.deepEqual((await h.preview()).lines, []);
});

test('a stale snapshot is rejected at request time and again inside the worker', async t => {
  const h = await setup(t);
  h.amazon.orders = [order('open', 'unshipped', [line('a')])];
  await h.read();
  let snapshot = await h.preview();
  await h.db.query('UPDATE product_variant SET inventory_quantity=19');
  assert.equal((await h.confirm(snapshot)).status, 409, 'variant changed');
  snapshot = await h.preview();
  await h.ok('PATCH', '/settings', '/settings', { expected_version: 1, default_buffer: 1 });
  assert.equal((await h.confirm(snapshot)).status, 409, 'settings changed');
  snapshot = await h.preview();
  const queued = await h.confirm(snapshot);
  assert.equal(queued.status, 202);
  h.amazon.orders = [order('open', 'unshipped', [line('a', { ordered_units: 4 })], { updated_at: day(5) })];
  await h.db.query("UPDATE amazon_fbm_job SET created_at=clock_timestamp()+interval '1 hour' WHERE id=$1", [queued.body.id]);
  await h.read();
  assert.equal((await runOnce(h.service)).status, 'failed');
  assert.deepEqual((await h.job(queued.body.id)).issues.map(i => i.code), ['stale_review']);
  assert.equal((await h.movements()).length, 0);
  assert.equal((await h.settings()).mode, 'dry_run');
});

test('activation is refused in the live environment', async t => {
  const h = await setup(t, { environment: 'live' });
  h.amazon.orders = [order('open', 'unshipped', [line('a')])];
  await h.read();
  const response = await h.confirm(await h.preview());
  assert.equal(response.status, 409);
  assert.equal((await h.settings()).mode, 'dry_run');
  await h.db.query("UPDATE amazon_fbm_settings SET mode='active'");
  await h.settings();
  assert.equal(h.service.writesActive(), false, 'even a tampered row never enables live writes');
  assert.equal(h.service.capabilities().amazon_writes, false);
});

test('live activation opens only with an authorization naming the configured seller', async t => {
  for (const live_writes_authorized_for of ['other-seller', ' seller-test', true, 'SELLER-TEST']) {
    const h = await setup(t, { environment: 'live', live_writes_authorized_for });
    await h.read('reconciliation');
    const response = await h.confirm(await h.preview());
    assert.equal(response.status, 409, JSON.stringify(live_writes_authorized_for));
    await h.db.query("UPDATE amazon_fbm_settings SET mode='active'");
    await h.settings();
    assert.equal(h.service.writesActive(), false, 'a non-matching authorization never enables live writes');
    h.service.fbmOptions.environment = 'mock';
    assert.equal(h.service.writesActive(), false, 'relabeling a live instance as mock grants nothing');
  }
  const h = await setup(t, { environment: 'live', live_writes_authorized_for: 'seller-test' });
  assert.equal(h.service.writesActive(), false);
  assert.equal((await h.settings()).mode, 'dry_run', 'the authorization alone activates nothing');
  assert.equal(h.service.capabilities().amazon_writes, false);
  await h.activate();
  assert.equal((await h.settings()).mode, 'live');
  assert.equal(h.service.writesActive(), true);
  assert.deepEqual(h.service.capabilities(), { mode: 'active', inventory_writes: true, amazon_writes: true, reason: null });
  h.service.fbmOptions.seller_id = 'other-seller';
  assert.equal(h.service.writesActive(), false, 'the authorization covers only its own seller scope');
});

test('changing plugin options after construction cannot open live writes', () => {
  const options = { environment: 'live', seller_id: 'seller-test' };
  const service = new AmazonFbm({ manager: {} }, options);
  service.settings_ = { mode: 'active' };
  Object.assign(options, { environment: 'mock', live_writes_authorized_for: 'seller-test' });
  assert.equal(service.writesActive(), false);
});

test('with settings already active, the live authorization resumes writes without a new review (runbook)', async t => {
  const h = await setup(t, { environment: 'live', live_writes_authorized_for: 'seller-test' });
  await h.read('reconciliation');
  await h.db.query("UPDATE amazon_fbm_settings SET mode='active', activated_at=clock_timestamp()-interval '10 days'");
  h.amazon.orders = [order('o', 'pending', [line('a')])];
  await h.read('orders');
  assert.equal(h.service.writesActive(), true);
  assert.equal(await h.stock(), 18);
});

test('a cancellation seen during a rollback is applied by the ledger after re-activation (runbook)', async t => {
  const h = await setup(t);
  await h.activate();
  const now = () => new Date().toISOString();
  h.amazon.orders = [order('o', 'pending', [line('a')], { purchased_at: now(), updated_at: now() })];
  await h.read('orders');
  assert.equal(await h.stock(), 18);
  const { version } = await h.settings();
  await h.ok('PATCH', '/settings', '/settings', { expected_version: version, mode: 'dry_run' });
  h.amazon.orders = [order('o', 'canceled', [line('a', { confirmed_canceled_units: 2 })], { purchased_at: h.amazon.orders[0].purchased_at, updated_at: now() })];
  await h.read('reconciliation');
  assert.equal(await h.stock(), 18, 'dry-run changes no stock');
  await h.activate();
  await h.read('reconciliation');
  assert.equal(await h.stock(), 20, 'released once by the ledger; a manual correction would double it');
});

test('the live authorization has no effect in the mock environment', async t => {
  const h = await setup(t, { live_writes_authorized_for: 'other-seller' });
  await h.activate();
  assert.equal(h.service.writesActive(), true);
});

test('active intake applies hold, shipment and cancellation, and returning to dry-run stops writes', async t => {
  const h = await setup(t);
  h.amazon.orders = [order('old', 'shipped', [line('old', { shipped_units: 2 })])];
  await h.activate();
  h.amazon.orders.push(order('ships', 'pending', [line('a')]), order('cancels', 'pending', [line('b', { ordered_units: 3 })]));
  h.published.length = 0;
  assert.equal((await h.read()).status, 'completed');
  assert.equal(await h.stock(), 15, 'the shipment closed before the baseline has no effect');
  assert.deepEqual(h.published.map(p => p.variants), [['variant-1']]);
  h.amazon.orders = [order('ships', 'shipped', [line('a', { shipped_units: 2 })], { updated_at: day(10) }),
    order('cancels', 'canceled', [line('b', { ordered_units: 3, confirmed_canceled_units: 3 })], { updated_at: day(10) })];
  assert.equal((await h.read()).status, 'completed');
  assert.equal(await h.stock(), 18);
  assert.deepEqual((await h.movements()).map(m => m.reason).sort(), ['cancel_release', 'convert_hold', 'hold', 'hold']);

  // Ledger conflicts are reported and do not abort other lines.
  h.amazon.orders = [order('broken', 'shipped', [line('x', { shipped_units: 2, confirmed_canceled_units: 1 })],
    { purchased_at: new Date().toISOString(), updated_at: new Date().toISOString() }),
    order('fine', 'unshipped', [line('y', { ordered_units: 1 })])];
  const conflicted = await h.read();
  assert.equal(conflicted.status, 'partially_completed');
  assert.ok((await h.job(conflicted.id)).issues.some(i => i.code === 'allocation_review_required'));
  assert.equal(await h.stock(), 17);
  assert.ok((await h.db.query(`SELECT data FROM amazon_fbm_projection WHERE kind='polls'`))[0].data.issues.length);

  const current = await h.settings();
  const paused = await h.ok('PATCH', '/settings', '/settings', { expected_version: current.version, mode: 'dry_run' });
  assert.deepEqual([paused.mode, paused.activation_revision], ['dry_run', 2]);
  assert.equal(h.service.writesActive(), false);
  assert.equal(h.service.ledger, undefined);
  h.published.length = 0;
  h.amazon.orders = [order('paused', 'unshipped', [line('z')])];
  await h.read();
  assert.equal(await h.stock(), 17);
  assert.deepEqual(h.published, []);
});

test('mode changed while orders were being fetched applies nothing', async t => {
  const h = await setup(t);
  await h.activate();
  h.service.fbmClient.orders = async () => {
    await h.db.query("UPDATE amazon_fbm_settings SET mode='dry_run',activation_revision=activation_revision+1");
    return [order('late', 'unshipped', [line('a')])];
  };
  await h.read();
  assert.equal(await h.stock(), 20);
});

test('an oversold variant keeps taking intake so cancellations still release and reconciliation requeues it', async t => {
  const h = await setup(t, { quantity: 1 });
  await h.activate();
  h.amazon.orders = [order('big', 'unshipped', [line('a')])];
  await h.read();
  assert.equal(await h.stock(), 0);
  h.amazon.orders.push(order('more', 'unshipped', [line('b', { ordered_units: 1 })]));
  await h.read();
  const [oversale] = (await h.ok('GET', '/incidents', '/incidents')).items;
  assert.equal(oversale.shortage_units, 2);
  h.amazon.orders = [order('big', 'canceled', [line('a', { confirmed_canceled_units: 2 })], { updated_at: day(10) })];
  await h.read();
  assert.equal((await h.db.query("SELECT shortage_units AS n FROM amazon_fbm_ledger_line ORDER BY shortage_units DESC LIMIT 1"))[0].n, 1);
  h.published.length = 0;
  await h.read('reconciliation');
  assert.ok(h.published.some(p => p.reason === 'reconciliation' && p.variants.includes('variant-1')));
});

test('the scheduler enqueues only when automation is enabled and intervals elapsed', async t => {
  const h = await setup(t);
  const tick = require('../dist/jobs/amazon-fbm-schedule');
  assert.equal(tick.config.schedule, '* * * * *');
  const run = () => tick.default({ container: { resolve: () => h.service } });
  const jobs = () => h.db.query('SELECT kind,marketplace_id,status FROM amazon_fbm_job ORDER BY kind');
  await run();
  assert.deepEqual(await jobs(), []);
  await h.ok('PATCH', '/settings', '/settings', { expected_version: 1, automation_enabled: true });
  await run();
  await run();
  assert.deepEqual(await jobs(), [{ kind: 'orders', marketplace_id: 'market-1', status: 'pending' }, { kind: 'reconciliation', marketplace_id: 'market-1', status: 'pending' }]);
  while (await runOnce(h.service));
  const { enqueueDue } = require('../src/settings');
  assert.equal((await enqueueDue(h.service, Date.now() + 1000)).length, 0, 'recent successful poll');
  assert.deepEqual((await enqueueDue(h.service, Date.now() + 301000)).map(j => j.kind), ['orders']);
  while (await runOnce(h.service));
  assert.deepEqual((await enqueueDue(h.service, Date.now() + 1801000)).map(j => j.kind).sort(), ['orders', 'reconciliation']);
});

test('the read job drains several queued jobs per tick and dispatches stock jobs to the publisher', async t => {
  const h = await setup(t);
  const ran = [];
  h.service.runPublication = async job => { ran.push(job.kind); await h.service.finishJob(job.id, job.lease_token); return { id: job.id, status: 'completed' }; };
  await h.service.enqueueJob({ id: 'manager' }, { kind: 'stock' }, 'stock-1');
  await h.service.enqueueJob({ id: 'manager' }, { kind: 'orders', marketplace_id: 'market-1' }, 'orders-1');
  await require('../dist/jobs/amazon-fbm-read').default({ container: { resolve: () => h.service } });
  assert.deepEqual(ran, ['stock']);
  assert.equal((await h.db.query("SELECT count(*)::int AS n FROM amazon_fbm_job WHERE status='completed'"))[0].n, 2);
});

test('connection check reports reads without credentials or server errors', async t => {
  const h = await setup(t);
  const check = () => h.ok('POST', '/connection/check', '/connection/check');
  const good = await check();
  assert.equal(good.status, 'connected');
  assert.deepEqual([good.capabilities.order_reads, good.capabilities.offer_reads, good.capabilities.availability_writes], [true, true, false]);
  h.service.fbmClient.offers = async () => { throw Object.assign(new Error('SECRET token'), { code: 'amazon_throttled', status: 429 }); };
  assert.equal((await check()).status, 'degraded');
  h.service.fbmClient.orders = async () => { throw new Error('SECRET'); };
  const down = await check();
  assert.equal(down.status, 'unavailable');
  assert.ok(down.issues.length);
  assert.ok(!JSON.stringify(down).includes('SECRET'));
  assert.equal((await h.request('POST', '/connection/check', null, { actor: 'reader' })).status, 403);
});

test('only failed or partially completed read jobs can be retried, idempotently', async t => {
  const h = await setup(t);
  h.service.fbmClient.orders = async () => { throw new Error('down'); };
  const failed = await h.read();
  assert.equal(failed.status, 'failed');
  const retry = (id, options) => h.request('POST', `/jobs/${id}/retry`, null, options);
  assert.equal((await retry(failed.id, { actor: 'reader' })).status, 403);
  assert.equal((await retry(failed.id, { key: null })).status, 400);
  assert.equal((await retry('00000000-0000-4000-8000-000000000000')).status, 404);
  const first = await h.ok('POST', `/jobs/${failed.id}/retry`, '/jobs/{id}/retry', null, { key: 'again' });
  assert.notEqual(first.id, failed.id);
  assert.deepEqual((await retry(failed.id, { key: 'again' })).body, first);
  const copy = await h.job(first.id);
  assert.deepEqual([copy.kind, copy.marketplace_id, copy.status], ['orders', 'market-1', 'pending']);
  assert.equal((await retry(first.id)).status, 409, 'pending');
  h.service.fbmClient.orders = async () => [];
  await runOnce(h.service);
  assert.equal((await retry(first.id)).status, 409, 'completed');
});

test('a manage grant revoked before the worker runs fails activation jobs as forbidden', async t => {
  const h = await setup(t);
  h.amazon.orders = [order('open', 'unshipped', [line('a')])];
  await h.read();
  const snapshot = await h.preview();
  const queued = await h.confirm(snapshot);
  const previewed = await h.ok('POST', '/activation/preview', '/activation/preview', { cutoff, marketplace_ids: ['market-1'] });
  await h.db.query("DELETE FROM amazon_fbm_grant WHERE admin_id='manager' AND permission='amazon_fbm.manage'");
  for (const id of [queued.body.id, previewed.id]) {
    assert.equal((await runOnce(h.service)).status, 'failed');
    assert.deepEqual((await h.job(id)).issues.map(i => i.code), ['forbidden']);
  }
  assert.equal((await h.movements()).length, 0);
  assert.equal((await h.db.query('SELECT mode FROM amazon_fbm_settings'))[0].mode, 'dry_run');
});

test('preview rejects markets that are not the enabled set and future cutoffs', async t => {
  const h = await setup(t);
  const post = body => h.request('POST', '/activation/preview', body);
  assert.equal((await post({ cutoff, marketplace_ids: ['other'] })).status, 409);
  assert.equal((await post({ cutoff: '2999-01-01T00:00:00Z', marketplace_ids: ['market-1'] })).status, 400);
  assert.equal((await post({ cutoff })).status, 400);
});

test('the publisher sees persisted mode on a fresh instance and nothing is sent once writes stop', async t => {
  const h = await setup(t);
  await h.activate();
  const sent = [];
  const fresh = new AmazonFbm({ manager: h.db.manager }, { environment: 'mock', seller_id: 'seller-test', endpoint: 'http://127.0.0.1:1' });
  await h.db.manager.transaction(manager => fresh.queuePublication(manager, ['variant-1'], 'variant_event'));
  assert.equal((await h.db.query('SELECT count(*)::int AS n FROM amazon_fbm_publication'))[0].n, 1);
  await h.db.query("UPDATE amazon_fbm_settings SET mode='dry_run'");
  await assert.rejects(async () => sent.push(await fresh.fbmClient.setQuantity('market-1', 'EXACT', 1)), { code: 'writes_inactive' });
  assert.deepEqual(sent, []);
});

test('offer projections follow the per-variant buffer override', async t => {
  const h = await setup(t);
  await h.ok('PATCH', '/variants/variant-1/buffer', '/variants/{id}/buffer', { buffer: 4, expected_version: 1 });
  await h.read('offers');
  const [offer] = (await h.ok('GET', '/products', '/products')).items;
  assert.deepEqual([offer.buffer_override, offer.effective_buffer, offer.buffer_version, offer.target_quantity], [4, 4, 2, 16]);
});

test('reconciliation waits a full interval since the last one even across a time-bucket boundary', async t => {
  const h = await setup(t);
  await h.ok('PATCH', '/settings', '/settings', { expected_version: 1, automation_enabled: true });
  const { enqueueDue } = require('../src/settings');
  const boundary = Math.ceil(Date.now() / 1800000) * 1800000;
  const first = await enqueueDue(h.service, Date.now());
  assert.ok(first.some(j => j.kind === 'reconciliation'));
  while (await runOnce(h.service));
  // One second past the next 30-minute bucket boundary, well under 30 minutes after the last one.
  const crossing = Math.max(boundary + 1000, Date.now() + 1000);
  if (crossing - Date.now() < 1800000) {
    assert.deepEqual((await enqueueDue(h.service, crossing)).filter(j => j.kind === 'reconciliation'), []);
  }
});
