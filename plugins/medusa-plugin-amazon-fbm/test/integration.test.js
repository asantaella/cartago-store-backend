const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');
const passport = require('passport');
const { Strategy } = require('passport-custom');
const { DataSource } = require('typeorm');
const { createServer } = require('../../../mock/amazon-fbm/server');
const { validate } = require('../contract/validate');
const api = require('../contract/openapi.json');
const AmazonFbm = require('..');

async function listen(t, server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}

test('Admin reconciliation reads the standalone mock without applying stock or persisting customer detail', async t => {
  const pg = require('./postgres')(t);
  const db = await new DataSource({ ...pg.options, migrations: [path.resolve(__dirname, '../dist/migrations/*.js')] }).initialize();
  t.after(() => db.destroy());
  await db.runMigrations();
  await db.query("CREATE TABLE product_variant (id text PRIMARY KEY, sku text, inventory_quantity integer, deleted_at timestamptz)");
  await db.query("INSERT INTO product_variant VALUES ('v1','SKU-EXACT-1',8,NULL)");
  for (const grant of ['manage','read','pii']) {
    await db.query("INSERT INTO amazon_fbm_grant VALUES ('mock','seller-test','operator',$1)", ['amazon_fbm.' + grant]);
  }
  const endpoint = await listen(t, createServer({ dataDir: path.join(pg.scratch, 'mock') }));
  const service = new AmazonFbm({ manager: db.manager }, {
    environment: 'mock', seller_id: 'seller-test', endpoint, marketplace_ids: ['market-1'], default_buffer: 1
  });
  let tick;
  const container = { resolve(name) {
    if (name === 'jobSchedulerService') return {
      create: async (name, data, schedule, handler) => { if (name === 'amazon-fbm-read') tick = handler; }
    };
    assert.equal(name, 'amazonFbmService');
    return service;
  } };
  const Loader = require('@medusajs/medusa/dist/loaders/helpers/jobs').default;
  await new Loader(path.resolve(__dirname, '../dist/jobs'), container).load();
  assert.equal(typeof tick, 'function');
  passport.use('admin-session', new Strategy((_req, done) => done(null, { userId: 'operator' })));
  const app = express();
  app.use(passport.initialize());
  app.use((req, res, next) => { req.scope = container; next(); });
  // Medusa calls the API factory with the project root; give it a minimal config.
  const root = require('node:fs').mkdtempSync(path.join(require('node:os').tmpdir(), 'amazon-fbm-root-'));
  t.after(() => require('node:fs').rmSync(root, { recursive: true, force: true }));
  require('node:fs').writeFileSync(path.join(root, 'medusa-config.js'), "module.exports = { projectConfig: { admin_cors: 'http://localhost:7001' } };");
  app.use(require('../dist/api').default(root));
  const base = await listen(t, require('node:http').createServer(app));
  async function request(route, id, body) {
    const method = body ? 'post' : 'get';
    const response = await fetch(base + '/admin/amazon-fbm' + route.replace('{id}', id), body && {
      method, headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'first' }, body: JSON.stringify(body)
    });
    const data = await response.json();
    assert.equal(response.status, body ? 202 : 200, JSON.stringify(data));
    validate(api, api.paths[route][method].responses[response.status].content['application/json'].schema, data);
    return data;
  }
  const job = await request('/jobs', null, { kind: 'reconciliation', marketplace_id: 'market-1' });
  await tick();
  const result = await request('/jobs/{id}', job.id);
  assert.notEqual(result.status, 'failed');
  const orders = await request('/orders');
  assert.equal(orders.count, 2);
  const id = orders.items[0].id;
  assert.deepEqual((await request('/orders/{id}', id)).movements, []);
  const customer = await request('/orders/{id}/customer', id);
  assert.equal(customer.buyer.email, 'synthetic@example.invalid');
  const products = await request('/products');
  assert.equal(products.items.find(item => item.variant_id === 'v1').target_quantity, 5);
  assert.ok((await request('/incidents')).count > 0);
  assert.equal((await request('/overview')).orders_count, 2);
  assert.equal((await request('/jobs')).count, 1);
  assert.deepEqual(await db.query('SELECT inventory_quantity FROM product_variant'), [{ inventory_quantity: 8 }]);
  for (const table of ['projection', 'simulation', 'admin_audit', 'job']) {
    assert.doesNotMatch(JSON.stringify(await db.query('SELECT * FROM amazon_fbm_' + table)), /Synthetic Buyer|synthetic@example|Example Road/);
  }
});
