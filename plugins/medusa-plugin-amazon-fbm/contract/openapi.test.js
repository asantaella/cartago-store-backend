'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const contractPath = path.join(__dirname, 'openapi.json');
const readContract = () => JSON.parse(fs.readFileSync(contractPath, 'utf8'));

test('publishes an OpenAPI 3.0 Admin contract without production credentials', () => {
  const api = readContract();
  assert.equal(api.openapi, '3.0.3');
  assert.equal(api.servers[0].url, '/admin/amazon-fbm');
  assert.ok(api.info.title && api.info.version && api.info.description);
  assert.equal(api['x-implementation-status'], 'design-contract');
  assert.equal(api.servers.length, 1);
});

const expectedOperations = {
  'GET /overview': ['read'],
  'GET /orders': ['read'],
  'GET /orders/{id}': ['read'],
  'GET /orders/{id}/customer': ['read', 'pii'],
  'GET /products': ['read'],
  'PATCH /variants/{id}/buffer': ['manage'],
  'GET /incidents': ['read'],
  'POST /incidents/{id}/resolve': ['manage'],
  'GET /jobs': ['read'],
  'GET /jobs/{id}': ['read'],
  'POST /jobs': ['manage'],
  'POST /jobs/{id}/retry': ['manage'],
  'GET /settings': ['manage'],
  'PATCH /settings': ['manage'],
  'POST /connection/check': ['manage'],
  'POST /activation/preview': ['manage'],
  'POST /activation/confirm': ['manage'],
};

function resolve(api, value) {
  if (!value.$ref) return value;
  assert.match(value.$ref, /^#\//, 'references must remain local');
  const target = value.$ref.slice(2).split('/').reduce((node, key) => {
    assert.ok(node && Object.hasOwn(node, key), `unresolved reference: ${value.$ref}`);
    return node[key];
  }, api);
  return resolve(api, target);
}

function operations(api) {
  return Object.entries(api.paths).flatMap(([route, item]) =>
    Object.entries(item).filter(([method]) => ['get', 'post', 'patch'].includes(method))
      .map(([method, operation]) => [`${method.toUpperCase()} ${route}`, operation]));
}

test('covers every specified operation, explicit grant, security scheme and documented error', () => {
  const api = readContract();
  const actual = operations(api);
  assert.deepEqual(actual.map(([key]) => key).sort(), Object.keys(expectedOperations).sort());
  assert.equal(new Set(actual.map(([, op]) => op.operationId)).size, actual.length);
  assert.equal(api.components.securitySchemes.medusaAdminSession.in, 'cookie');
  assert.equal(api.components.securitySchemes.medusaAdminToken.scheme, 'bearer');
  for (const [key, op] of actual) {
    assert.deepEqual(op['x-required-grants'], expectedOperations[key].map(grant => `amazon_fbm.${grant}`), key);
    assert.equal(op['x-grants-denied-by-default'], true, key);
    assert.deepEqual(op.security, api.security, key);
    assert.ok(op.summary && op.description && op.operationId, key);
    for (const code of ['400', '401', '403', '404', '409', '429', '503']) {
      const response = resolve(api, op.responses[code]);
      assert.ok(response.description, `${key}: ${code}`);
      assert.equal(response.content['application/json'].schema.$ref, '#/components/schemas/Error');
    }
    const success = op.responses[key.startsWith('POST ') && key !== 'POST /connection/check' ? '202' : '200'];
    assert.ok(success, `${key}: expected success status`);
    assert.ok(success.content['application/json'].schema, `${key}: success schema`);
    for (const placeholder of key.matchAll(/\{([^}]+)\}/g)) {
      assert.ok(op.parameters.map(p => resolve(api, p)).some(p =>
        p.in === 'path' && p.name === placeholder[1] && p.required === true), `${key}: required path ID`);
    }
  }
  function walk(value) {
    if (!value || typeof value !== 'object') return;
    if (value.$ref) resolve(api, value);
    Object.values(value).forEach(walk);
  }
  walk(api);
});

test('isolates personal detail and exposes enough snapshot data for explicit activation review', () => {
  const api = readContract();
  const customer = api.paths['/orders/{id}/customer'].get;
  assert.equal(customer['x-authorize-before-upstream'], true);
  assert.equal(customer['x-personal-data-storage'], 'forbidden');
  assert.deepEqual(customer['x-audit-fields'], ['actor', 'time', 'order_id', 'outcome']);
  for (const [status, response] of Object.entries(customer.responses)) {
    assert.deepEqual(resolve(api, response).headers['Cache-Control'].schema.enum, ['no-store'], status);
  }
  const snapshot = resolve(api, api.components.schemas.Job.properties.snapshot);
  for (const field of ['id', 'version', 'expires_at', 'cutoff', 'marketplace_ids', 'lines']) {
    assert.ok(snapshot.required.includes(field), `activation review snapshot: ${field}`);
  }
  const reviewLine = resolve(api, snapshot.properties.lines.items);
  for (const field of ['line_id', 'order_id', 'seller_sku', 'outstanding_units', 'already_accounted_units']) {
    assert.ok(reviewLine.required.includes(field), `activation review line: ${field}`);
  }
  assert.deepEqual(api.components.schemas.CustomerDetail.properties.billing_address.enum, [null]);
  const forbiddenPersonalKeys = new Set(['buyer', 'recipient', 'delivery_address', 'billing_address', 'email', 'phone', 'address']);
  for (const [key, op] of operations(api)) {
    if (key === 'GET /orders/{id}/customer') continue;
    function inspect(schema) {
      schema = resolve(api, schema);
      for (const [name, property] of Object.entries(schema.properties || {})) {
        assert.ok(!forbiddenPersonalKeys.has(name), `${key} leaks personal field ${name}`);
        inspect(property);
      }
      if (schema.items) inspect(schema.items);
    }
    for (const [status, response] of Object.entries(op.responses)) {
      if (status.startsWith('2')) inspect(resolve(api, response).content['application/json'].schema);
    }
  }
});

// A deliberately bounded validator for the OpenAPI 3.0 Schema Object subset
// used by this contract. Unknown keywords fail closed; this is not an OAS parser.
const schemaKeywords = new Set([
  '$ref', 'type', 'description', 'nullable', 'enum', 'properties', 'required',
  'additionalProperties', 'items', 'minItems', 'maxItems', 'uniqueItems',
  'minimum', 'maximum', 'minLength', 'maxLength', 'minProperties',
  'pattern', 'format', 'default',
]);

function validate(api, schema, value, location = '$') {
  schema = resolve(api, schema);
  for (const key of Object.keys(schema)) {
    assert.ok(schemaKeywords.has(key), `${location}: unsupported schema keyword ${key}`);
  }
  if (value === null) {
    assert.equal(schema.nullable, true, `${location}: null is not permitted`);
    if (schema.enum) assert.ok(schema.enum.includes(null), `${location}: null not in enum`);
    return;
  }
  const type = Array.isArray(value) ? 'array' : typeof value;
  assert.ok(schema.type === type || (schema.type === 'integer' && Number.isInteger(value)),
    `${location}: expected ${schema.type}, got ${type}`);
  if (schema.enum) assert.ok(schema.enum.includes(value), `${location}: unexpected enum value ${value}`);
  if (schema.type === 'object') {
    for (const key of schema.required || []) assert.ok(Object.hasOwn(value, key), `${location}: missing ${key}`);
    if (schema.minProperties !== undefined) assert.ok(Object.keys(value).length >= schema.minProperties, `${location}: too few properties`);
    for (const [key, entry] of Object.entries(value)) {
      if (schema.properties?.[key]) validate(api, schema.properties[key], entry, `${location}.${key}`);
      else assert.notEqual(schema.additionalProperties, false, `${location}: unexpected property ${key}`);
    }
  }
  if (schema.type === 'array') {
    if (schema.minItems !== undefined) assert.ok(value.length >= schema.minItems, `${location}: too few items`);
    if (schema.maxItems !== undefined) assert.ok(value.length <= schema.maxItems, `${location}: too many items`);
    if (schema.uniqueItems) assert.equal(new Set(value.map(x => JSON.stringify(x))).size, value.length, `${location}: duplicate items`);
    value.forEach((entry, index) => validate(api, schema.items, entry, `${location}[${index}]`));
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined) assert.ok(value.length >= schema.minLength, `${location}: string too short`);
    if (schema.maxLength !== undefined) assert.ok(value.length <= schema.maxLength, `${location}: string too long`);
    if (schema.pattern) assert.match(value, new RegExp(schema.pattern), `${location}: pattern mismatch`);
    if (schema.format === 'date-time') assert.ok(!Number.isNaN(Date.parse(value)), `${location}: invalid timestamp`);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined) assert.ok(value >= schema.minimum, `${location}: below minimum`);
    if (schema.maximum !== undefined) assert.ok(value <= schema.maximum, `${location}: above maximum`);
  }
}

test('all request, response, parameter and header examples conform to their declared schemas', () => {
  const api = readContract();
  let checked = 0;
  function examples(value, location) {
    if (!value || typeof value !== 'object') return;
    if (value.schema && Object.hasOwn(value, 'example')) {
      validate(api, value.schema, value.example, location);
      checked++;
    }
    if (value.schema && value.examples) {
      for (const [name, entry] of Object.entries(value.examples)) {
        validate(api, value.schema, resolve(api, entry).value, `${location}.${name}`);
        checked++;
      }
    }
    for (const [key, entry] of Object.entries(value)) {
      if (key !== 'example' && key !== 'examples') examples(entry, `${location}.${key}`);
    }
  }
  examples(api, 'api');
  assert.ok(checked >= 50, `unexpectedly few validated examples: ${checked}`);
  for (const [key, op] of operations(api)) {
    for (const response of Object.values(op.responses)) {
      const media = resolve(api, response).content['application/json'];
      assert.ok(Object.hasOwn(media, 'example') || media.examples, `${key}: missing response example`);
    }
    if (op.requestBody) {
      assert.equal(op.requestBody.required, true, key);
      assert.ok(op.requestBody.content['application/json'].example, `${key}: missing request example`);
    }
  }
});

test('list boundaries, stable sorting and asynchronous retry contracts are explicit', () => {
  const api = readContract();
  assert.deepEqual(api.components.schemas.JobStatus.enum,
    ['pending', 'running', 'completed', 'partially_completed', 'failed']);
  for (const route of ['/orders', '/products', '/incidents', '/jobs']) {
    const op = api.paths[route].get;
    const params = op.parameters.map(param => resolve(api, param));
    const limit = params.find(param => param.name === 'limit');
    const offset = params.find(param => param.name === 'offset');
    const sort = params.find(param => param.name === 'sort');
    assert.equal(limit.schema.minimum, 1, route);
    assert.equal(limit.schema.maximum, 100, route);
    assert.equal(offset.schema.minimum, 0, route);
    assert.ok(sort.schema.enum.length > 0, route);
    assert.match(sort.description, /ID ascending.*stable tie-break/, route);
    assert.ok(params.some(param => param.name === 'marketplace_id'), route);
    const envelope = resolve(api, op.responses['200'].content['application/json'].schema);
    assert.deepEqual(envelope.required, ['items', 'count', 'limit', 'offset'], route);
    assert.throws(() => validate(api, limit.schema, 0), route);
    assert.throws(() => validate(api, limit.schema, 101), route);
    assert.throws(() => validate(api, offset.schema, -1), route);
    assert.throws(() => validate(api, sort.schema, 'arbitrary_sql'), route);
  }
  for (const [key, op] of operations(api)) {
    const async = Boolean(op.responses['202']);
    const idempotency = op.parameters.map(param => resolve(api, param)).find(param => param.name === 'Idempotency-Key');
    assert.equal(Boolean(idempotency), async, key);
    if (!async) continue;
    assert.equal(idempotency.required, true, key);
    assert.equal(idempotency.in, 'header', key);
    assert.equal(op['x-idempotency'].identical_retry, 'same_job', key);
    assert.equal(op['x-idempotency'].conflicting_payload, 409, key);
    assert.throws(() => validate(api, idempotency.schema, ''), key);
    validate(api, op.responses['202'].content['application/json'].schema, { id: 'job-1', status: 'pending' });
  }
  assert.equal(api.paths['/connection/check'].post.requestBody, undefined);
  assert.equal(api.paths['/connection/check'].post['x-request-body-forbidden'], true);
  assert.equal(api.paths['/jobs/{id}/retry'].post['x-request-body-forbidden'], true);
});

test('rejects unsafe settings, invalid buffer units and incomplete versioned decisions', () => {
  const api = readContract();
  const s = api.components.schemas;
  validate(api, s.BufferPatch, { buffer: null, expected_version: 1 });
  validate(api, s.BufferPatch, { buffer: 0, expected_version: 1 });
  for (const value of [-1, 0.5, '2']) {
    assert.throws(() => validate(api, s.BufferPatch, { buffer: value, expected_version: 1 }));
  }
  assert.throws(() => validate(api, s.BufferPatch, { buffer: 1 }));
  assert.throws(() => validate(api, s.SettingsPatch, { expected_version: 1, mode: 'live' }));
  assert.throws(() => validate(api, s.SettingsPatch, { expected_version: 1 }));
  validate(api, s.SettingsPatch, { expected_version: 1, mode: 'dry_run' });
  for (const credential of ['seller_id', 'endpoint', 'refresh_token', 'client_secret', 'environment']) {
    assert.throws(() => validate(api, s.SettingsPatch, { expected_version: 1, [credential]: 'forbidden' }));
    assert.throws(() => validate(api, s.JobRequest, { kind: 'orders', marketplace_id: 'market-1', [credential]: 'forbidden' }));
  }
  const confirm = { snapshot_id: 'snapshot-1', expected_version: 1, line_decisions: [] };
  validate(api, s.ActivationConfirm, confirm);
  for (const field of ['snapshot_id', 'expected_version', 'line_decisions']) {
    const incomplete = { ...confirm };
    delete incomplete[field];
    assert.throws(() => validate(api, s.ActivationConfirm, incomplete));
  }
  assert.throws(() => validate(api, s.LineDecision, { line_id: 'line-1', already_accounted_units: -1, reason: 'Reviewed.' }));
  assert.throws(() => validate(api, s.LineDecision, { line_id: 'line-1', already_accounted_units: 1, reason: '' }));
  assert.throws(() => validate(api, s.Money, { amount: 29.95, currency: 'EUR' }));
  assert.throws(() => validate(api, s.Money, { amount: '29.95', currency: 'eur' }));
  assert.throws(() => validate(api, s.ActivationPreview, { cutoff: '2026-12-25T10:00:00+01:00', marketplace_ids: ['market-1'] }));
  assert.throws(() => validate(api, s.ActivationPreview, { cutoff: '2026-12-25T10:00:00Z', marketplace_ids: [] }));
  assert.throws(() => validate(api, s.ActivationPreview, { cutoff: '2026-12-25T10:00:00Z', marketplace_ids: ['market-1', 'market-1'] }));
  assert.throws(() => validate(api, s.CustomerDetail.properties.billing_address, { line1: 'Inferred billing' }));
});

test('schema definitions use valid local OpenAPI 3.0 constructs with closed payloads', () => {
  const api = readContract();
  assert.deepEqual(api.security, [{ medusaAdminSession: [] }, { medusaAdminToken: [] }]);
  assert.equal(api['x-admin-grants'].combination, 'all');
  assert.equal(api['x-admin-grants'].inheritance, 'none');
  function inspect(input, name) {
    if (input.$ref) {
      assert.deepEqual(Object.keys(input), ['$ref'], `${name}: OAS 3.0 ignores reference siblings`);
      resolve(api, input);
      return;
    }
    for (const keyword of Object.keys(input)) assert.ok(schemaKeywords.has(keyword), `${name}: ${keyword}`);
    assert.ok(['object', 'array', 'string', 'integer', 'number', 'boolean'].includes(input.type), `${name}: schema type`);
    if (input.type === 'object') {
      assert.equal(input.additionalProperties, false, `${name}: payload must be closed`);
      for (const key of input.required || []) assert.ok(input.properties[key], `${name}: undeclared required ${key}`);
      for (const [key, schema] of Object.entries(input.properties || {})) inspect(schema, `${name}.${key}`);
    }
    if (input.type === 'array') {
      assert.ok(input.items, `${name}: missing item schema`);
      inspect(input.items, `${name}[]`);
    }
    if (input.pattern) assert.doesNotThrow(() => new RegExp(input.pattern), `${name}: invalid pattern`);
    if (Object.hasOwn(input, 'default')) validate(api, input, input.default, `${name}.default`);
    if (input.enum) input.enum.forEach(value => validate(api, input, value, `${name}.enum`));
  }
  Object.entries(api.components.schemas).forEach(([name, schema]) => inspect(schema, name));
  for (const [key, op] of operations(api)) {
    const names = new Set();
    for (const input of op.parameters) {
      const param = resolve(api, input);
      assert.ok(!names.has(`${param.in}:${param.name}`), `${key}: duplicate parameter`);
      names.add(`${param.in}:${param.name}`);
      inspect(param.schema, `${key}.${param.name}`);
    }
  }
});

test('publishes completed review and unavailable personal-detail examples for dashboard consumers', () => {
  const api = readContract();
  const jobs = api.paths['/jobs/{id}'].get.responses['200'].content['application/json'];
  const review = jobs.examples?.activation_review?.value;
  assert.ok(review, 'a completed activation preview must show its review snapshot');
  assert.equal(review.kind, 'activation_preview');
  assert.equal(review.status, 'completed');
  assert.equal(review.snapshot.lines[0].line_id, 'line-1');
  assert.equal(review.snapshot.lines[0].outstanding_units, 2);
  const customers = api.paths['/orders/{id}/customer'].get.responses['200'].content['application/json'];
  const unavailable = customers.examples?.unavailable?.value;
  assert.ok(unavailable, 'show how provider ineligibility differs from missing Admin grants');
  assert.equal(unavailable.buyer, null);
  assert.equal(unavailable.delivery_address, null);
  assert.equal(unavailable.billing_address, null);
  assert.equal(unavailable.availability.buyer, 'not_eligible');
});

test('product reads expose the buffer version needed for a safe edit and null for unmatched offers', () => {
  const api = readContract();
  const s = api.components.schemas;
  const page = api.paths['/products'].get.responses['200'].content['application/json'].example;
  const item = page.items[0];
  assert.ok(s.Offer.required.includes('buffer_version'));
  validate(api, s.BufferPatch, { buffer: 2, expected_version: item.buffer_version });
  const unmatched = page.items.find(offer => offer.match_status === 'missing');
  assert.ok(unmatched, 'publish an unmatched offer example without an editable variant version');
  assert.equal(unmatched.variant_id, null);
  assert.equal(unmatched.buffer_version, null);
  validate(api, s.Offer, unmatched);
  assert.throws(() => validate(api, s.Offer.properties.buffer_version, 0));
  const incomplete = { ...item };
  delete incomplete.buffer_version;
  assert.throws(() => validate(api, s.Offer, incomplete));
});

test('pending order lines can expose unknown SKU and quantity without inventing inventory effects', () => {
  const api = readContract();
  const s = api.components.schemas;
  validate(api, s.OrderLine.properties.seller_sku, null);
  validate(api, s.OrderLine.properties.ordered_units, null);
  const examples = api.paths['/orders/{id}'].get.responses['200'].content['application/json'].examples;
  const pending = examples?.pending_unknown_line?.value;
  assert.ok(pending, 'publish an actionable pending-line example with unknown upstream fields');
  assert.equal(pending.order.status, 'pending');
  assert.equal(pending.lines[0].seller_sku, null);
  assert.equal(pending.lines[0].ordered_units, null);
  assert.equal(pending.lines[0].held_units, 0);
  assert.equal(pending.lines[0].debited_units, 0);
  assert.equal(pending.lines[0].status, 'review_required');
  validate(api, s.OrderDetail, pending);
  validate(api, s.OrderLine.properties.seller_sku, 'SKU-EXACT-1');
  validate(api, s.OrderLine.properties.ordered_units, 2);
  assert.throws(() => validate(api, s.OrderLine.properties.ordered_units, -1));
  assert.throws(() => validate(api, s.OrderLine.properties.ordered_units, 0.5));
});
