const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const express = require('express');
const passport = require('passport');
const { Strategy } = require('passport-custom');
const { DataSource } = require('typeorm');
const isolatedPostgres = require('./postgres');
const AmazonFbm = require('..');
const contract = require('../contract/openapi.json');

// Auth fixture implements the same identities the installed Medusa strategies
// emit; production createRouter must still call Passport, never trust headers.
passport.use('admin-session', new Strategy((req, done) =>
  done(null, req.headers.authorization === 'Bearer fixture-admin' ? { userId: 'admin-test' } : false)));
for (const name of ['admin-bearer', 'admin-api-token']) {
  passport.use(name, new Strategy((_req, done) => done(null, false)));
}

async function fixture(t) {
  const pg = isolatedPostgres(t);
  const db = await new DataSource({ ...pg.options, migrations: [path.resolve(__dirname, '../dist/migrations/*.js')] }).initialize();
  t.after(() => db.destroy());
  await db.runMigrations();
  const service = new AmazonFbm({ manager: db.manager }, { environment: 'mock', seller_id: 'seller-test' });
  service.fbmOptions = { environment: 'mock', seller_id: 'seller-test', marketplace_ids: ['market-1'], history_cutoff: '2026-11-25T00:00:00Z', default_buffer: 0 };
  const observed = { queries: [], customer: 0, refreshes: [], upstream: 0 };
  const detail = contract.paths['/orders/{id}'].get.responses[200].content['application/json'].examples.confirmed_line.value;
  service.projections = () => ({
    orders: async query => { observed.queries.push(query); return { items: [detail.order], count: 1, limit: query.limit, offset: query.offset }; },
    products: async query => { observed.queries.push(query); return { items: [], count: 0, limit: query.limit, offset: query.offset }; },
    incidents: async query => { observed.queries.push(query); return { items: [], count: 0, limit: query.limit, offset: query.offset }; },
    order: async id => { if (id !== 'order-1') throw Object.assign(new Error('missing'), { status: 404, code: 'not_found' }); return detail; },
    overview: async query => { observed.queries.push(query); return contract.paths['/overview'].get.responses[200].content['application/json'].example; },
    refresh: async input => { observed.refreshes.push(input); },
  });
  service.fbmClient = {
    customer: async () => { observed.customer++; const value = contract.paths['/orders/{id}/customer'].get.responses[200].content['application/json'].examples.available.value; return { ...value, billing_address: { name: 'Must not escape' }, provider_payload: 'SECRET' }; },
    orders: async () => { observed.upstream++; return []; },
    offers: async () => { observed.upstream++; return []; },
  };
  const { createRouter } = require('../src/admin');
  const app = express();
  app.use(passport.initialize());
  app.use((req, _res, next) => { req.scope = { resolve: () => service }; next(); });
  app.use(createRouter({ adminCors: 'http://localhost:7001' }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const request = (route, options = {}) => new Promise((resolve, reject) => {
    const headers = { ...(options.auth === false ? {} : { Authorization: 'Bearer fixture-admin' }), ...options.headers };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    const req = http.request({ host: '127.0.0.1', port: server.address().port, path: `/admin/amazon-fbm${route}`, method: options.method || 'GET', headers }, res => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, headers: res.headers, body: body ? JSON.parse(body) : null }); }
        catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.end(options.body === undefined ? undefined : JSON.stringify(options.body));
  });
  const grant = async (...permissions) => {
    for (const permission of permissions) await db.query(`INSERT INTO amazon_fbm_grant VALUES ('mock','seller-test','admin-test',$1) ON CONFLICT DO NOTHING`, [`amazon_fbm.${permission}`]);
  };
  return { db, service, observed, request, grant };
}

test('Admin reads require Medusa authentication and explicit grants before projections', async t => {
  const f = await fixture(t);
  assert.equal((await f.request('/orders', { auth: false })).status, 401);
  assert.equal((await f.request('/orders')).status, 403);
  assert.deepEqual(f.observed.queries, []);
  await f.grant('read');
  const response = await f.request('/orders?limit=5&offset=2&status=unshipped&marketplace_id=market-1');
  assert.equal(response.status, 200);
  assert.equal(response.body.items[0].id, 'order-1');
  assert.equal(response.body.limit, 5);
  assert.equal(response.body.offset, 2);
  assert.equal(f.observed.queries[0].limit, 5);
  assert.equal(f.observed.queries[0].offset, 2);
});

test('all read routes reject invalid filters before data access and keep local IDs', async t => {
  const f = await fixture(t);
  await f.grant('read');
  for (const route of ['/overview', '/products', '/incidents', '/orders/order-1']) assert.equal((await f.request(route)).status, 200, route);
  assert.equal((await f.request('/orders/missing')).status, 404);
  const before = f.observed.queries.length;
  for (const query of ['limit=0', 'limit=101', 'offset=-1', 'limit=1.5', 'limit=1&limit=2', 'sort=unsafe', 'marketplace_id=other', 'status=unsafe', 'unknown=x', 'from=2026-02-31T00:00:00Z', 'from=2026-12-25T00:00:00Z&to=2026-12-01T00:00:00Z']) {
    assert.equal((await f.request(`/orders?${query}`)).status, 400, query);
  }
  assert.equal(f.observed.queries.length, before);
});

test('customer reads authorize before upstream, never cache, sanitize and audit only controlled metadata', async t => {
  const f = await fixture(t);
  let response = await f.request('/orders/order-1/customer', { auth: false });
  assert.equal(response.status, 401);
  assert.equal(response.headers['cache-control'], 'no-store');
  await f.grant('read', 'manage');
  response = await f.request('/orders/order-1/customer');
  assert.equal(response.status, 403);
  assert.equal(f.observed.customer, 0);
  await f.grant('pii');
  response = await f.request('/orders/order-1/customer');
  assert.equal(response.status, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.body.order_id, 'order-1');
  assert.equal(response.body.billing_address, null);
  assert.equal(response.body.availability.billing_address, 'not_available');
  assert.equal(response.body.provider_payload, undefined);
  assert.equal(f.observed.customer, 1);
  const audit = await f.db.query('SELECT actor, order_id, outcome FROM amazon_fbm_admin_audit ORDER BY occurred_at, id');
  assert.deepEqual(audit.map(row => row.outcome), ['denied', 'denied', 'success']);
  assert.deepEqual(audit.map(row => row.actor), [null, 'admin-test', 'admin-test']);
  assert.ok(audit.every(row => row.order_id === 'order-1'));
  assert.ok(!JSON.stringify(await f.db.query('SELECT * FROM amazon_fbm_admin_audit')).includes('Synthetic'));
  f.service.fbmClient.customer = async () => { throw Object.assign(new Error('SECRET BUYER payload'), { status: 503, body: 'SECRET' }); };
  response = await f.request('/orders/order-1/customer');
  assert.equal(response.status, 503);
  assert.ok(!JSON.stringify(response.body).includes('SECRET'));
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal((await f.db.query('SELECT outcome FROM amazon_fbm_admin_audit ORDER BY occurred_at DESC LIMIT 1'))[0].outcome, 'unavailable');
});

test('read-only jobs validate commands, deduplicate and expose sanitized progress through HTTP', async t => {
  const f = await fixture(t);
  await f.grant('read');
  const command = { kind: 'orders', marketplace_id: 'market-1' };
  const options = { method: 'POST', headers: { 'Idempotency-Key': 'orders-1' }, body: command };
  assert.equal((await f.request('/jobs', options)).status, 403);
  await f.grant('manage');
  for (const body of [{ ...command, kind: 'stock' }, { ...command, endpoint: 'forbidden' }, { kind: 'orders' }, { ...command, marketplace_id: 'other' }]) {
    assert.equal((await f.request('/jobs', { ...options, body })).status, 400);
  }
  assert.equal((await f.request('/jobs', { ...options, headers: {} })).status, 400);
  const first = await f.request('/jobs', options);
  assert.equal(first.status, 202);
  assert.equal(first.body.status, 'pending');
  assert.equal((await f.request('/jobs', options)).body.id, first.body.id);
  assert.equal((await f.request('/jobs', { ...options, body: { ...command, kind: 'offers' } })).status, 409);
  const { runOnce } = require('../src/admin');
  assert.equal((await runOnce(f.service)).status, 'completed');
  const job = await f.request(`/jobs/${first.body.id}`);
  assert.equal(job.status, 200);
  assert.equal(job.body.status, 'completed');
  assert.deepEqual(job.body.progress, { processed: 1, succeeded: 1, failed: 0, total: 1 });
  assert.equal(job.body.lease_token, undefined);
  assert.equal(job.body.idempotency_key, undefined);
  assert.equal(f.observed.upstream, 1);
  const page = await f.request('/jobs?kind=orders&limit=1&offset=0');
  assert.equal(page.status, 200);
  assert.equal(page.body.count, 1);
  assert.equal(page.body.items[0].id, first.body.id);
  assert.equal(await runOnce(f.service), null);
});

test('read worker sanitizes terminal failures and preserves partial marketplace progress', async t => {
  const f = await fixture(t);
  await f.grant('read', 'manage');
  const { runOnce } = require('../src/admin');
  // Settings are seeded from these options on first use, so both markets are configured up front.
  f.service.fbmOptions.marketplace_ids.push('market-2');
  f.service.fbmClient.orders = async () => { throw Object.assign(new Error('SECRET BUYER provider payload'), { status: 503 }); };
  const failed = await f.request('/jobs', { method: 'POST', headers: { 'Idempotency-Key': 'failed-1' }, body: { kind: 'orders', marketplace_id: 'market-1' } });
  assert.equal((await runOnce(f.service)).status, 'failed');
  const failure = await f.request(`/jobs/${failed.body.id}`);
  assert.equal(failure.body.status, 'failed');
  assert.deepEqual(failure.body.progress, { processed: 1, succeeded: 0, failed: 1, total: 1 });
  assert.ok(!JSON.stringify(failure.body).includes('SECRET'));
  assert.equal(await f.service.claimJob('another-worker'), null);
  f.service.fbmClient.orders = async market => { if (market === 'market-2') throw new Error('SECRET'); return []; };
  const multi = await f.service.enqueueJob({ id: 'admin-test' }, { kind: 'reconciliation' }, 'internal-markets');
  assert.equal((await runOnce(f.service)).status, 'partially_completed');
  const partial = await f.request(`/jobs/${multi.id}`);
  assert.deepEqual(partial.body.progress, { processed: 2, succeeded: 1, failed: 1, total: 2 });
});

test('expired read owners cannot capture projections and a fresh invocation recovers the durable job', async t => {
  const f = await fixture(t);
  await f.grant('read', 'manage');
  const { runOnce } = require('../src/admin');
  const pending = await f.request('/jobs', { method: 'POST', headers: { 'Idempotency-Key': 'recover-1' }, body: { kind: 'orders', marketplace_id: 'market-1' } });
  f.service.fbmClient.orders = async () => {
    await f.db.query(`UPDATE amazon_fbm_job SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1`, [pending.body.id]);
    return [];
  };
  assert.equal((await runOnce(f.service)).status, 'lease_lost');
  assert.equal(f.observed.refreshes.length, 0);
  assert.equal((await f.request(`/jobs/${pending.body.id}`)).body.status, 'running');
  f.service.fbmClient.orders = async () => [];
  assert.equal((await runOnce(f.service)).status, 'completed');
  const completed = await f.request(`/jobs/${pending.body.id}`);
  assert.equal(completed.body.attempts, 2);
  assert.equal(completed.body.status, 'completed');
});

test('expiry during capture rolls back persisted projection effects before a new owner recovers', async t => {
  const f = await fixture(t);
  await f.grant('read', 'manage');
  const { runOnce } = require('../src/admin');
  await f.db.query('CREATE TABLE fixture_projection_capture (id text PRIMARY KEY)');
  const pending = await f.request('/jobs', { method: 'POST', headers: { 'Idempotency-Key': 'rollback-1' }, body: { kind: 'orders', marketplace_id: 'market-1' } });
  const renewJob = f.service.renewJob;
  const original = f.service.projections;
  let delay = true;
  f.service.renewJob = async (...args) => {
    const renewed = await renewJob.apply(f.service, args);
    if (delay) await f.db.query(`UPDATE amazon_fbm_job SET lease_expires_at=clock_timestamp()+interval '250 milliseconds' WHERE id=$1`, [pending.body.id]);
    return renewed;
  };
  f.service.projections = (manager = f.service.activeManager_) => ({
    ...original(manager),
    refresh: async () => {
      await manager.query(`INSERT INTO fixture_projection_capture VALUES ('captured')`);
      if (delay) await manager.query('SELECT pg_sleep(0.3)');
    },
    orders: async query => {
      const rows = await manager.query('SELECT id FROM fixture_projection_capture');
      return { items: rows, count: rows.length, limit: query.limit, offset: query.offset };
    },
  });
  assert.equal((await runOnce(f.service)).status, 'lease_lost');
  assert.equal((await f.request('/orders')).body.count, 0);
  f.service.fbmClient.orders = async () => [];
  delay = false;
  assert.equal((await runOnce(f.service)).status, 'completed');
  assert.equal((await f.request('/orders')).body.count, 1);
});

test('customer route casing cannot bypass the personal-data audit', async t => {
  const f = await fixture(t);
  await f.grant('read');
  for (const route of ['/orders/order-1/customer', '/orders/order-1/Customer']) assert.equal((await f.request(route)).status, 403, route);
  await f.grant('pii');
  assert.equal((await f.request('/Orders/order-1/CUSTOMER')).status, 200);
  assert.equal(f.observed.customer, 1);
  const audit = await f.db.query('SELECT actor, order_id, outcome FROM amazon_fbm_admin_audit ORDER BY occurred_at, id');
  assert.deepEqual(audit.map(row => [row.actor, row.order_id, row.outcome]),
    [['admin-test', 'order-1', 'denied'], ['admin-test', 'order-1', 'denied'], ['admin-test', 'order-1', 'success']]);
});

test('Admin routes answer CORS preflight for configured admin origins only', async t => {
  const f = await fixture(t);
  const allowed = await f.request('/orders', { method: 'OPTIONS', auth: false, headers: { Origin: 'http://localhost:7001', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization' } });
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers['access-control-allow-origin'], 'http://localhost:7001');
  assert.equal(allowed.headers['access-control-allow-credentials'], 'true');
  const foreign = await f.request('/orders', { method: 'OPTIONS', auth: false, headers: { Origin: 'http://evil.test', 'Access-Control-Request-Method': 'GET' } });
  assert.equal(foreign.headers['access-control-allow-origin'], undefined);
  assert.equal((await f.request('/orders', { auth: false, headers: { Origin: 'http://localhost:7001' } })).status, 401);
});

test('read leases are renewed so fetches that together outlast one lease still complete', async t => {
  const f = await fixture(t);
  await f.grant('read', 'manage');
  const { runOnce } = require('../src/admin');
  f.service.fbmOptions.marketplace_ids.push('market-2');
  const job = await f.service.enqueueJob({ id: 'admin-test' }, { kind: 'reconciliation' }, 'long-read');
  // Simulated clock: every fetch consumes 200 s of the 300 s lease.
  const slow = async () => {
    await f.db.query(`UPDATE amazon_fbm_job SET lease_expires_at=lease_expires_at-interval '200 seconds' WHERE id=$1`, [job.id]);
    return [];
  };
  f.service.fbmClient.orders = slow;
  f.service.fbmClient.offers = slow;
  assert.equal((await runOnce(f.service)).status, 'completed');
  assert.equal((await f.request(`/jobs/${job.id}`)).body.attempts, 1);
});

test('a rejected order leaves the read job partially completed with a sanitized issue', async t => {
  const f = await fixture(t);
  await f.grant('read', 'manage');
  const { runOnce } = require('../src/admin');
  await f.db.query('CREATE TABLE product_variant (id text PRIMARY KEY, sku text, inventory_quantity integer NOT NULL, deleted_at timestamptz)');
  delete f.service.projections;
  const order = (id, sku) => ({ amazon_order_id: id, marketplace_id: 'market-1', status: 'pending',
    purchased_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-02T00:00:00Z', total: null,
    lines: [{ amazon_order_item_id: 'item', seller_sku: sku, ordered_units: 1, shipped_units: 0, confirmed_canceled_units: 0 }] });
  f.service.fbmClient.orders = async () => [order('SECRET-BAD', ''), order('good', 'SKU')];
  const job = await f.service.enqueueJob({ id: 'admin-test' }, { kind: 'orders', marketplace_id: 'market-1' }, 'bad-order');
  assert.equal((await runOnce(f.service)).status, 'partially_completed');
  const read = (await f.request(`/jobs/${job.id}`)).body;
  assert.ok(read.issues.some(issue => issue.code === 'order_rejected'));
  assert.ok(!JSON.stringify(read).includes('SECRET'));
  assert.deepEqual((await f.request('/orders')).body.items.map(item => item.amazon_order_id), ['good']);
});

test('a slower offer job that started first cannot overwrite the newer observed quantity', async t => {
  const f = await fixture(t);
  await f.grant('read', 'manage');
  const { runOnce } = require('../src/admin');
  await f.db.query('CREATE TABLE product_variant (id text PRIMARY KEY, sku text, inventory_quantity integer NOT NULL, deleted_at timestamptz)');
  delete f.service.projections;
  const offers = observed_quantity => [{ seller_sku: 'SKU', marketplace_id: 'market-1', asin: null, price: null, observed_quantity }];
  let started, release;
  const fetching = new Promise(resolve => { started = resolve; });
  const released = new Promise(resolve => { release = resolve; });
  f.service.fbmClient.offers = async () => { started(); await released; return offers(3); };
  const enqueue = key => f.service.enqueueJob({ id: 'admin-test' }, { kind: 'offers', marketplace_id: 'market-1' }, key);
  await enqueue('older');
  const older = runOnce(f.service);
  await fetching;
  await new Promise(resolve => setTimeout(resolve, 5));
  f.service.fbmClient.offers = async () => offers(9);
  await enqueue('newer');
  await runOnce(f.service);
  release();
  await older;
  assert.equal((await f.request('/products')).body.items[0].observed_quantity, 9);
});
