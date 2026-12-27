const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const express = require('express');
const { DataSource } = require('typeorm');
const postgres = require('./postgres');
const AmazonFbm = require('..');
const { createClient } = require('../src/sp-api');
const { createServer } = require('../../../mock/amazon-fbm/server');
const { queuePublication, runPublication } = require('../src/publisher');
const { validate } = require('../contract/validate');
const api = require('../contract/openapi.json');

const SKU = 'SKU-EXACT-1';
const markets = ['market-1', 'market-2'];

async function setup(t, { inventory = 10, buffer = 2 } = {}) {
  const pg = postgres(t);
  const db = await new DataSource({ ...pg.options, migrations: [path.resolve(__dirname, '../dist/migrations/*.js')] }).initialize();
  t.after(() => db.destroy());
  await db.runMigrations();
  await db.query('CREATE TABLE product_variant (id text PRIMARY KEY, sku text, inventory_quantity integer NOT NULL, deleted_at timestamptz)');
  await db.query("INSERT INTO product_variant VALUES ('v1',$1,$2,NULL)", [SKU, inventory]);
  const server = createServer({ dataDir: path.join(pg.scratch, 'mock') });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  let patches = 0;
  server.on('request', req => { if (req.method === 'PATCH') patches++; });
  const control = async (action, body) => {
    const response = await fetch(`${endpoint}/__mock/${action}`, { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-mock-control-key': 'mock-control' }, body: JSON.stringify(body) });
    assert.equal(response.status, 200);
  };
  await control('publication', { delay_ms: 0 });
  await control('listing', { seller_sku: SKU, marketplace_id: 'market-2', quantity: 10 });

  const scope = { environment: 'mock', seller_id: 'seller-test' };
  const service = new AmazonFbm({ manager: db.manager }, scope);
  service.fbmOptions = { ...scope, marketplace_ids: markets, default_buffer: buffer, publication_retry_ms: 0 };
  // Activation is covered by activation.test.js; keep this fixture's options.
  service.loadSettings = async () => {};
  service.writesActive = () => true;
  const client = createClient({ endpoint, retry_base_ms: 1, request_timeout_ms: 100 });
  const writes = [];
  service.fbmClient = {
    listing: (...args) => client.listing(...args),
    setQuantity: (market, sku, quantity, type) => { writes.push([market, sku, quantity]); return client.setQuantity(market, sku, quantity, type); },
  };

  const project = async (kind, identity, market, data, state = {}) => {
    await db.query(`INSERT INTO amazon_fbm_projection(id,environment,seller_id,kind,identity,marketplace_id,data,state)
      VALUES($1,'mock','seller-test',$2,$3,$4,$5::jsonb,$6::jsonb) ON CONFLICT(environment,seller_id,kind,identity)
      DO UPDATE SET data=EXCLUDED.data,state=EXCLUDED.state`,
    [randomUUID(), kind, identity, market, JSON.stringify(data), JSON.stringify(state)]);
  };
  const offer = (market, sku = SKU, variant = 'v1', extra = {}) => project('offers', JSON.stringify([market, sku]), market,
    { seller_sku: sku, marketplace_id: market, variant_id: variant, match_status: 'matched', ...extra }, { binding: variant });
  for (const market of markets) await offer(market);
  const polled = async (data = {}) => {
    for (const market of markets) await project('polls', market, market, { last_success_at: new Date().toISOString(), ...data });
  };
  const incident = (type, extra = {}) => project('incidents',
    type === 'oversale' ? JSON.stringify(['oversale', 'v1']) : JSON.stringify(['market-1', SKU, type]), 'market-1',
    { id: randomUUID(), type, status: 'open', variant_id: 'v1', seller_sku: SKU, marketplace_id: 'market-1', ...extra });
  const stock = n => db.query("UPDATE product_variant SET inventory_quantity=$1 WHERE id='v1'", [n]);
  const queue = (ids = ['v1']) => db.manager.transaction(manager => queuePublication(service, manager, ids, 'test'));
  // With zero backoff a retry is due at once, even if the wall clock just stepped back
  // (WSL steps it back by up to a second under load). Same rule as acceptance.test.js.
  const run = async () => {
    await db.query(`UPDATE amazon_fbm_job SET lease_expires_at=clock_timestamp()-interval '1 second'
      WHERE lease_owner='publication-retry' AND status='running' AND lease_expires_at < clock_timestamp()+interval '20 seconds'`);
    await db.query(`UPDATE amazon_fbm_publication SET next_attempt_at=NULL WHERE next_attempt_at < clock_timestamp()+interval '20 seconds'`);
    const job = await service.claimJob('publisher-test', 300);
    return job && runPublication(service, job);
  };
  const publish = async () => { await queue(); return run(); };
  const quantity = async (market, sku = SKU) => (await client.listing(market, sku)).quantity;
  const quantities = async () => [await quantity('market-1'), await quantity('market-2')];
  const remote = async (value, market) => {
    for (const each of market ? [market] : markets) await control('listing', { seller_sku: SKU, marketplace_id: each, quantity: value });
  };
  const outbox = async (variant = 'v1') => (await db.query(
    'SELECT * FROM amazon_fbm_publication WHERE variant_id=$1', [variant]))[0];
  const jobs = () => db.query("SELECT id,status,issues,progress,lease_owner FROM amazon_fbm_job WHERE kind='stock' ORDER BY created_at,id");
  const issues = async id => (await db.query('SELECT issues FROM amazon_fbm_job WHERE id=$1', [id]))[0].issues.map(i => i.code);
  return { db, service, client, control, offer, project, polled, incident, stock, queue, run, publish, quantity, quantities,
    remote, outbox, jobs, issues, writes, endpoint, patches: () => patches };
}

test('writes inactive: nothing is queued and Amazon is never called', async t => {
  const s = await setup(t);
  delete s.service.writesActive;
  assert.deepEqual(await s.queue(), { queued: 0 });
  assert.equal(await s.outbox(), undefined);
  assert.equal((await s.jobs()).length, 0);
  assert.equal(s.patches(), 0);
});

test('the persisted mode is loaded before deciding whether writes are active', async t => {
  const s = await setup(t);
  let loaded = false;
  s.service.writesActive = () => loaded;
  s.service.loadSettings = async () => { loaded = true; };
  assert.deepEqual(await s.queue(), { queued: 1 });
  loaded = false;
  await s.run();
  assert.equal(s.patches(), 2);
});

test('queueing coalesces into one outbox row with a rising revision and one pending job', async t => {
  const s = await setup(t);
  await Promise.all([s.queue(), s.queue(), s.queue(['v1', 'v1'])]);
  assert.equal(Number((await s.outbox()).revision), 3);
  assert.equal((await s.jobs()).length, 1);
  assert.equal(s.patches(), 0);
});

test('10 available with buffer 2 publishes 8 in every market; a sale of 3 publishes 5 everywhere', async t => {
  const s = await setup(t);
  await s.polled();
  const first = await s.publish();
  assert.equal(first.status, 'completed');
  assert.deepEqual(await s.quantities(), [8, 8]);
  assert.equal(s.patches(), 2);
  await s.stock(7);
  await s.publish();
  assert.deepEqual(await s.quantities(), [5, 5]);
  assert.equal(s.patches(), 4);
  const row = await s.outbox();
  assert.deepEqual([row.status, row.last_submitted_quantity, row.last_issue], ['verified', 5, null]);
});

test('an unchanged live quantity is verified without a write', async t => {
  const s = await setup(t);
  await s.remote(8);
  await s.publish();
  assert.equal(s.patches(), 0);
  assert.equal((await s.outbox()).status, 'verified');
});

test('an open oversale incident publishes zero in all markets', async t => {
  const s = await setup(t);
  await s.incident('oversale');
  await s.publish();
  assert.deepEqual(await s.quantities(), [0, 0]);
});

test('an offer whose mapping is no longer matched publishes zero', async t => {
  const s = await setup(t);
  await s.polled();
  await s.offer('market-2', SKU, 'v1', { match_status: 'changed', variant_id: null });
  await s.publish();
  assert.deepEqual(await s.quantities(), [8, 0]);
});

test('reductions across variants are written before any increase', async t => {
  const s = await setup(t);
  await s.polled();
  await s.db.query("INSERT INTO product_variant VALUES ('v0','LOW',5,NULL)");
  for (const market of markets) {
    await s.control('listing', { seller_sku: 'LOW', marketplace_id: market, quantity: 1 });
    await s.offer(market, 'LOW', 'v0');
  }
  await s.queue(['v0', 'v1']);
  await s.run();
  assert.deepEqual(s.writes.map(w => w[2]), [8, 8, 3, 3]);
});

test('a quantity above the live one is an increase, deferred until intake succeeds, then recomputed', async t => {
  const s = await setup(t, { inventory: 9, buffer: 0 });
  await s.remote(7);
  const deferred = await s.publish();
  assert.equal(s.patches(), 0);
  assert.deepEqual(await s.issues(deferred.id), ['increase_deferred']);
  assert.deepEqual([(await s.outbox()).status, (await s.outbox()).last_observed_quantity], ['pending', 7]);
  await s.polled({ rejected_orders: 1 });
  await s.run();
  assert.equal(s.patches(), 0);
  // The sale of 3 is captured before intake succeeds.
  await s.stock(6);
  await s.polled();
  await s.run();
  assert.deepEqual(await s.quantities(), [6, 6]);
});

for (const [name, block] of [
  ['a never polled market', async () => {}],
  ['a stale poll', s => s.polled({ last_success_at: '2020-01-01T00:00:00.000Z' })],
  ['a poll with issues', s => s.polled({ issues: [{ code: 'order_rejected', message: 'x' }] })],
  ['a latest intake job with a failed read', async s => {
    await s.polled();
    await s.db.query(`INSERT INTO amazon_fbm_job(id,environment,seller_id,kind,idempotency_key,status,marketplace_results)
      VALUES($1,'mock','seller-test','orders','poll','failed',$2::jsonb)`,
    [randomUUID(), JSON.stringify(Object.fromEntries(markets.map(m => [m, { captured: false, issues: [{ code: 'read_refresh_failed' }] }])))]);
  }],
  ['a blocking incident', async s => { await s.polled(); await s.incident('allocation'); }],
]) {
  test(`${name} defers increases but not reductions`, async t => {
    const s = await setup(t);
    await s.remote(3, 'market-1');
    await s.remote(12, 'market-2');
    await block(s);
    await s.publish();
    assert.deepEqual(await s.quantities(), [3, 8]);
    assert.equal((await s.outbox()).last_issue.code, 'increase_deferred');
  });
}

test('delayed acceptance is verified by read-back without sending again', async t => {
  const s = await setup(t);
  await s.control('publication', { delay_ms: 400 });
  const first = await s.publish();
  assert.deepEqual(await s.issues(first.id), ['publication_unverified']);
  assert.equal((await s.outbox()).status, 'pending');
  assert.equal(s.patches(), 2);
  await s.run(); // Still not visible: read again, do not resend.
  assert.equal(s.patches(), 2);
  // The mock publishes on its wall clock, which can step back: poll instead of a fixed sleep.
  for (let i = 0; i < 25 && (await s.outbox()).status !== 'verified'; i++) {
    await new Promise(resolve => setTimeout(resolve, 200));
    await s.run();
  }
  assert.equal((await s.outbox()).status, 'verified');
  assert.equal(s.patches(), 2);
  assert.deepEqual(await s.quantities(), [8, 8]);
});

test('timeout after acceptance is settled by an immediate read-back', async t => {
  const s = await setup(t);
  await s.control('scenario', { kind: 'timeout_after_acceptance', count: 1, delay_ms: 300 });
  assert.equal((await s.publish()).status, 'completed');
  assert.equal(s.patches(), 2);
  assert.equal((await s.outbox()).status, 'verified');
});

test('timeout after acceptance reads back before retrying and does not write twice', async t => {
  const s = await setup(t);
  await s.control('publication', { delay_ms: 600 });
  await s.control('scenario', { kind: 'timeout_after_acceptance', count: 1, delay_ms: 300 });
  await s.publish();
  assert.equal(s.patches(), 2);
  await s.run();
  assert.equal(s.patches(), 2);
  // Wait for the delayed publication without a fixed sleep; never a third write.
  for (let i = 0; i < 20 && (await s.outbox()).status !== 'verified'; i++) {
    await new Promise(resolve => setTimeout(resolve, 200));
    await s.run();
    assert.equal(s.patches(), 2);
  }
  assert.equal((await s.outbox()).status, 'verified');
  assert.deepEqual(await s.quantities(), [8, 8]);
});

test('timeout before acceptance is resent only after repeated read-backs', async t => {
  const s = await setup(t);
  await s.control('scenario', { kind: 'timeout', method: 'PATCH', count: 1, delay_ms: 300 });
  await s.publish();
  for (let i = 0; i < 6 && (await s.outbox()).status === 'pending'; i++) await s.run();
  assert.equal((await s.outbox()).status, 'verified');
  assert.equal(s.patches(), 3);
  assert.deepEqual(await s.quantities(), [8, 8]);
});

for (const [kind, code] of [['throttle', 'amazon_throttled'], ['server_error', 'amazon_unavailable']]) {
  test(`${kind}: retried through the job queue with bounded attempts and no leaked bodies`, async t => {
    const s = await setup(t);
    await s.control('scenario', { kind, method: 'PATCH', count: 2 });
    const first = await s.publish();
    assert.deepEqual(await s.issues(first.id), [code]);
    await s.run();
    assert.equal((await s.outbox()).status, 'verified');
    assert.deepEqual(await s.quantities(), [8, 8]);
    assert.equal(s.patches(), 4);

    await s.stock(5);
    await s.control('scenario', { kind, method: 'PATCH', count: 100 });
    await s.publish();
    for (let i = 0; i < 10; i++) await s.run();
    const row = await s.outbox();
    assert.deepEqual([row.status, row.attempts, row.last_issue.code], ['failed', 6, code]);
    assert.equal(s.patches(), 4 + 12);
    assert.doesNotMatch(JSON.stringify([row, await s.jobs()]), /DO_NOT_LEAK|mock-secret|mock-access|synthetic@/);
  });
}

test('Retry-After delays the next attempt, even when the variant changes again', async t => {
  const s = await setup(t);
  await s.control('scenario', { kind: 'throttle', method: 'PATCH', count: 2, retry_after: 60 });
  await s.publish();
  await s.publish();
  assert.equal(s.patches(), 2);
  assert.ok((await s.outbox()).next_attempt_at - Date.now() > 50000);
  const parked = (await s.jobs()).filter(j => j.status === 'running');
  assert.equal(parked.length, 1);
});

test('permanent rejections are not retried', async t => {
  const s = await setup(t);
  s.service.fbmClient.setQuantity = async () => { throw Object.assign(new Error('x'), { code: 'amazon_not_authorized', status: 403 }); };
  const result = await s.publish();
  assert.equal(result.status, 'failed');
  assert.deepEqual(await s.issues(result.id), ['amazon_not_authorized']);
  assert.equal((await s.outbox()).status, 'failed');
  assert.equal(await s.run(), null);
});

test('a permanent rejection fails the variant even when another offer is deferred', async t => {
  const s = await setup(t);
  await s.remote(10, 'market-1');
  await s.remote(2, 'market-2');
  const write = s.service.fbmClient.setQuantity;
  s.service.fbmClient.setQuantity = async (market, ...rest) => {
    if (market === 'market-1') throw Object.assign(new Error('x'), { code: 'amazon_not_authorized', status: 403 });
    return write(market, ...rest);
  };
  const result = await s.publish();
  assert.deepEqual((await s.issues(result.id)).sort(), ['amazon_not_authorized', 'increase_deferred']);
  assert.equal((await s.outbox()).status, 'failed');
  assert.equal(await s.run(), null);
});

test('a listing without FBM availability is never turned into one', async t => {
  const s = await setup(t);
  await s.control('listing', { seller_sku: SKU, marketplace_id: 'market-1', quantity: null, other_channels: [{ fulfillmentChannelCode: 'AMAZON_EU', quantity: 4 }] });
  const result = await s.publish();
  assert.deepEqual(await s.issues(result.id), ['fbm_availability_missing']);
  assert.deepEqual(s.writes, [['market-2', SKU, 8]]);
});

test('a superseded revision is not written; a new computation is queued', async t => {
  const s = await setup(t);
  const listing = s.service.fbmClient.listing;
  let once = true;
  s.service.fbmClient.listing = async (...args) => {
    const live = await listing(...args);
    if (once) { once = false; await s.stock(6); await s.queue(); }
    return live;
  };
  await s.publish();
  assert.equal(s.patches(), 0);
  assert.equal((await s.outbox()).status, 'pending');
  await s.run();
  assert.deepEqual(await s.quantities(), [4, 4]);
  assert.ok(s.writes.every(w => w[2] === 4));
});

test('deactivation during a job stops the next write', async t => {
  const s = await setup(t);
  let active = true;
  s.service.writesActive = () => active;
  const setQuantity = s.service.fbmClient.setQuantity;
  s.service.fbmClient.setQuantity = (...args) => { active = false; return setQuantity(...args); };
  await s.publish();
  assert.equal(s.patches(), 1);
});

test('no database lock is held while Amazon is called', async t => {
  const s = await setup(t);
  const setQuantity = s.service.fbmClient.setQuantity;
  s.service.fbmClient.setQuantity = async (...args) => {
    await s.db.transaction(async manager => {
      await manager.query("SET LOCAL lock_timeout='500ms'");
      await manager.query('SELECT 1 FROM amazon_fbm_publication FOR UPDATE NOWAIT');
      await manager.query("SELECT 1 FROM amazon_fbm_job WHERE status='running' FOR UPDATE NOWAIT");
      await manager.query('SELECT 1 FROM product_variant FOR UPDATE NOWAIT');
    });
    return setQuantity(...args);
  };
  assert.equal((await s.publish()).status, 'completed');
});

test('PATCH buffer sets a shared override with optimistic versions and queues publication', async t => {
  const s = await setup(t);
  await s.polled();
  const app = express();
  app.use(express.json());
  const { registerBufferRoute } = require('../src/buffer-route');
  const failure = (status, code) => Object.assign(new Error(code), { status, code });
  registerBufferRoute((method, expressPath, contractPath, handler) => {
    assert.deepEqual([method, expressPath, contractPath], ['patch', '/variants/:id/buffer', '/variants/{id}/buffer']);
    app[method](expressPath, (req, res) => {
      req.fbmService = s.service;
      handler(req).then(result => res.json(result), error => res.status(error.status || 500).json({ code: error.code }));
    });
  }, failure);
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const patch = async (id, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/variants/${id}/buffer`,
      { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return [response.status, await response.json()];
  };
  const [status, result] = await patch('v1', { buffer: 5, expected_version: 1 });
  assert.equal(status, 200);
  validate(api, api.components.schemas.BufferResult, result);
  assert.deepEqual(result, { variant_id: 'v1', buffer_override: 5, effective_buffer: 5, version: 2 });
  await s.run();
  assert.deepEqual(await s.quantities(), [5, 5]);

  assert.equal((await patch('v1', { buffer: 1, expected_version: 1 }))[0], 409);
  assert.equal((await patch('v1', { buffer: 1, expected_version: 3 }))[0], 409);
  assert.equal((await patch('nope', { buffer: 1, expected_version: 1 }))[0], 404);
  for (const body of [{}, { buffer: -1, expected_version: 2 }, { buffer: 1.5, expected_version: 2 }, { buffer: 1, expected_version: 0 }, { buffer: 1, expected_version: 2, extra: 1 }]) {
    assert.equal((await patch('v1', body))[0], 400, JSON.stringify(body));
  }
  assert.deepEqual(await patch('v1', { buffer: null, expected_version: 2 }),
    [200, { variant_id: 'v1', buffer_override: null, effective_buffer: 2, version: 3 }]);
  await s.run();
  assert.deepEqual(await s.quantities(), [8, 8]);
  // Zero is an override, not "inherit".
  await patch('v1', { buffer: 0, expected_version: 3 });
  await s.run();
  assert.deepEqual(await s.quantities(), [10, 10]);
});

test('variant events queue publication through the Medusa subscriber without calling Amazon', async t => {
  const s = await setup(t);
  const Subscriber = require('../dist/subscribers/amazon-fbm-variant').default;
  const handlers = {};
  const eventBusService = { subscribe(name, handler) { handlers[name] = handler; return this; } };
  new Subscriber({ eventBusService, amazonFbmService: s.service });
  assert.deepEqual(Object.keys(handlers), ['product-variant.updated', 'product-variant.deleted']);
  await handlers['product-variant.updated']({ id: 'v1', fields: ['inventory_quantity'] });
  assert.equal(Number((await s.outbox()).revision), 1);
  assert.equal((await s.jobs()).length, 1);
  assert.equal(s.patches(), 0);
  // The plugin may be disabled: resolving the service throws in the container.
  new Subscriber({ eventBusService, get amazonFbmService() { throw new Error('not registered'); } });
  await handlers['product-variant.updated']({ id: 'v1' });
  assert.equal(Number((await s.outbox()).revision), 1);
});

test('the publication migration reverts only its own tables', async t => {
  const s = await setup(t);
  const { AmazonFbmPublication1760000005000: Migration } = require('../dist/migrations/1760000005000-amazon-fbm-publication');
  const runner = s.db.createQueryRunner();
  t.after(() => runner.release());
  await new Migration().down(runner);
  const tables = (await s.db.query("SELECT tablename FROM pg_tables WHERE tablename LIKE 'amazon_fbm_%'")).map(r => r.tablename);
  assert.ok(!tables.includes('amazon_fbm_publication') && !tables.includes('amazon_fbm_variant_buffer'));
  assert.ok(tables.includes('amazon_fbm_job') && tables.includes('amazon_fbm_projection'));
});
