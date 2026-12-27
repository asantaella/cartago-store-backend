const express = require('express');
const passport = require('passport');
const cors = require('cors');
const { parseCorsOrigins } = require('medusa-core-utils');
const { randomUUID, createHash } = require('node:crypto');
const contract = require('../contract/openapi.json');
const { enqueueResolution } = require('./resolution');
const { publicSettings, updateSettings, checkConnection } = require('./settings');
const { enqueueActivation, jobSnapshot, retryJob } = require('./activation');

const failure = (status, code) => Object.assign(new Error(code), { status, code });
const scope = service => [service.fbmOptions.environment, service.fbmOptions.seller_id];
const resolve = schema => schema.$ref ? schema.$ref.slice(2).split('/').reduce((value, key) => value[key], contract) : schema;
const controlledErrors = {
  400: ['invalid_input', 'Check the request fields.'], 401: ['unauthenticated', 'Admin authentication is required.'],
  403: ['forbidden', 'The required grant is missing.'], 404: ['not_found', 'The resource was not found.'],
  409: ['conflict', 'Refresh the resource or use a different idempotency key.'],
  429: ['throttled', 'Retry after the indicated delay.'], 503: ['upstream_unavailable', 'The service is temporarily unavailable.'],
};

function queryFor(req, route, service) {
  const parameters = contract.paths[route].get.parameters.map(resolve).filter(p => p.in === 'query');
  if (Object.keys(req.query).some(name => !parameters.some(p => p.name === name))) throw failure(400, 'invalid_input');
  const result = {};
  for (const parameter of parameters) {
    const schema = resolve(parameter.schema);
    let value = req.query[parameter.name];
    if (value === undefined) {
      if (schema.default !== undefined) value = schema.default;
      else if (parameter.name === 'sort') value = schema.enum[0];
      else continue;
    } else if (typeof value !== 'string') throw failure(400, 'invalid_input');
    if (schema.type === 'integer') {
      if (!/^\d+$/.test(String(value))) throw failure(400, 'invalid_input');
      value = Number(value);
      if (!Number.isSafeInteger(value) || value < schema.minimum || (schema.maximum !== undefined && value > schema.maximum)) throw failure(400, 'invalid_input');
    } else {
      if ((schema.minLength && value.length < schema.minLength) || (schema.maxLength && value.length > schema.maxLength) ||
          (schema.enum && !schema.enum.includes(value)) || (schema.pattern && !new RegExp(schema.pattern).test(value))) throw failure(400, 'invalid_input');
      if (schema.format === 'date-time' && (!Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 19) !== value.slice(0, 19))) throw failure(400, 'invalid_input');
    }
    result[parameter.name] = value;
  }
  if (result.marketplace_id && !service.fbmOptions.marketplace_ids.includes(result.marketplace_id)) throw failure(400, 'invalid_input');
  if (result.from && result.to && Date.parse(result.from) > Date.parse(result.to)) throw failure(400, 'invalid_input');
  return result;
}

async function auditCustomer(req, outcome) {
  req.fbmAuditAttempted = true;
  await req.fbmService.activeManager_.query(`INSERT INTO amazon_fbm_admin_audit
    (id,environment,seller_id,actor,order_id,outcome) VALUES ($1,$2,$3,$4,$5,$6)`,
  [randomUUID(), ...scope(req.fbmService), req.fbmActor?.id || null, req.fbmCustomerOrder, outcome]);
}

// Discard all undeclared provider fields recursively, then fail closed on an
// incomplete or malformed personal response. No raw payload reaches errors.
function personalProjection(input, definition) {
  const schema = resolve(definition);
  if (input === null && schema.nullable) return null;
  if (schema.type === 'object') {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw failure(503, 'unavailable');
    const result = {};
    for (const [key, property] of Object.entries(schema.properties || {})) {
      if (input[key] !== undefined) result[key] = personalProjection(input[key], property);
      else if (schema.required?.includes(key)) throw failure(503, 'unavailable');
    }
    return result;
  }
  if (typeof input !== schema.type || (schema.enum && !schema.enum.includes(input)) ||
      (schema.pattern && !new RegExp(schema.pattern).test(input)) ||
      (schema.maxLength && input.length > schema.maxLength) ||
      (schema.format === 'date-time' && (!Number.isFinite(Date.parse(input)) || new Date(input).toISOString().slice(0, 19) !== input.slice(0, 19)))) throw failure(503, 'unavailable');
  return input;
}

const jobColumns = 'id,kind,marketplace_id,status,attempts,created_at,updated_at,progress,issues';
function jobProjection(job) {
  return { id: job.id, kind: job.kind, marketplace_id: job.marketplace_id, status: job.status,
    progress: job.progress, attempts: job.attempts, next_retry_at: null,
    created_at: new Date(job.created_at).toISOString(), updated_at: new Date(job.updated_at).toISOString(),
    issues: job.issues, snapshot: null };
}

async function listJobs(req) {
  const service = req.fbmService;
  const query = queryFor(req, '/jobs', service);
  const values = scope(service);
  const filters = ['environment=$1', 'seller_id=$2'];
  for (const key of ['marketplace_id', 'kind', 'status']) {
    if (query[key] !== undefined) { values.push(query[key]); filters.push(`${key}=$${values.length}`); }
  }
  const where = filters.join(' AND ');
  const [count] = await service.activeManager_.query(`SELECT count(*) AS count FROM amazon_fbm_job WHERE ${where}`, values);
  const order = query.sort === 'id' ? 'id ASC' : `created_at ${query.sort.startsWith('-') ? 'DESC' : 'ASC'}, id ASC`;
  const rows = await service.activeManager_.query(`SELECT ${jobColumns} FROM amazon_fbm_job
    WHERE ${where} ORDER BY ${order} LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
  [...values, query.limit, query.offset]);
  return { items: rows.map(jobProjection), count: Number(count.count), limit: query.limit, offset: query.offset };
}

// Medusa mounts plugin routers before its core /admin router, so admin_cors
// must be applied here, ahead of authentication, for preflights to succeed.
function createRouter({ adminCors } = {}) {
  const root = express.Router();
  const router = express.Router();
  root.use('/admin/amazon-fbm', cors({ origin: parseCorsOrigins(adminCors || ''), credentials: true }), router);
  router.use((req, res, next) => {
    req.fbmRequestId = randomUUID();
    res.set('Cache-Control', 'no-store');
    const match = req.path.match(/^\/orders\/([^/]+)\/customer\/?$/i);
    if (match) {
      try { req.fbmCustomerOrder = decodeURIComponent(match[1]); }
      catch { return next(failure(400, 'invalid_input')); }
    }
    try { req.fbmService = req.scope.resolve('amazonFbmService'); } catch { return next(failure(503, 'unavailable')); }
    // These are the installed Medusa v1 Admin strategies. A preexisting req.user
    // is never trusted, and the Medusa v2 middleware bypass is not applicable.
    passport.authenticate(['admin-session', 'admin-bearer', 'admin-api-token'], { session: false }, (error, identity) => {
      const id = identity && (identity.userId || identity.id);
      if (error || typeof id !== 'string' || !id) return next(failure(401, 'unauthenticated'));
      req.user = identity;
      req.fbmActor = { id };
      next();
    })(req, res, next);
  });
  // Activation reviews carry one decision per outstanding line.
  router.use('/activation/confirm', express.json({ limit: '1mb' }));
  router.use(express.json({ limit: '16kb' }));
  function route(method, path, contractPath, handler) {
    router[method](path, (req, res, next) => Promise.resolve().then(async () => {
      const required = contract.paths[contractPath][method]['x-required-grants'];
      await req.fbmService.authorize(req.fbmActor, required);
      if (req.params.id && req.params.id.length > 255) throw failure(400, 'invalid_input');
      await req.fbmService.loadSettings();
      const result = await handler(req);
      res.status(Number(Object.keys(contract.paths[contractPath][method].responses)[0])).json(result);
    }).catch(next));
  }
  for (const [path, name] of [['/overview', 'overview'], ['/orders', 'orders'], ['/products', 'products'], ['/incidents', 'incidents']]) {
    route('get', path, path, req => req.fbmService.projections()[name](queryFor(req, path, req.fbmService)));
  }
  route('get', '/orders/:id', '/orders/{id}', req => req.fbmService.projections().order(req.params.id));
  route('get', '/orders/:id/customer', '/orders/{id}/customer', async req => {
    const service = req.fbmService;
    const detail = await service.projections().order(req.params.id);
    let value;
    try { value = await service.fbmClient.customer(detail.order.amazon_order_id); }
    catch (error) { throw failure(error.status === 429 ? 429 : 503, 'upstream_unavailable'); }
    const customer = personalProjection({ ...value, order_id: req.params.id, billing_address: null,
      availability: { ...value?.availability, billing_address: 'not_available' } }, contract.components.schemas.CustomerDetail);
    await auditCustomer(req, 'success');
    return customer;
  });
  route('get', '/jobs', '/jobs', listJobs);
  route('get', '/jobs/:id', '/jobs/{id}', async req => {
    await req.fbmService.getJob(req.fbmActor, req.params.id);
    const [job] = await req.fbmService.activeManager_.query(`SELECT ${jobColumns} FROM amazon_fbm_job
      WHERE environment=$1 AND seller_id=$2 AND id=$3`, [...scope(req.fbmService), req.params.id]);
    if (!job) throw failure(404, 'not_found');
    return { ...jobProjection(job), snapshot: await jobSnapshot(req.fbmService, job) };
  });
  route('post', '/jobs', '/jobs', async req => {
    const command = req.body;
    const key = req.get('Idempotency-Key');
    if (!command || typeof command !== 'object' || Array.isArray(command) ||
        Object.keys(command).some(name => !['kind', 'marketplace_id'].includes(name)) ||
        !['orders', 'offers', 'reconciliation'].includes(command.kind) ||
        !req.fbmService.fbmOptions.marketplace_ids.includes(command.marketplace_id) ||
        typeof key !== 'string' || !/^[A-Za-z0-9._:-]{1,255}$/.test(key)) throw failure(400, 'invalid_input');
    // The foundation queue already scopes seller/environment. Namespace its key
    // by authenticated actor and command without exposing that identity in jobs.
    const scopedKey = createHash('sha256').update(JSON.stringify([req.fbmActor.id, 'create_job', key])).digest('hex');
    const job = await req.fbmService.enqueueJob(req.fbmActor, command, scopedKey);
    return { id: job.id, status: job.status };
  });
  const actorKey = (req, ...command) => {
    const key = req.get('Idempotency-Key');
    if (typeof key !== 'string' || !/^[A-Za-z0-9._:-]{1,255}$/.test(key)) throw failure(400, 'invalid_input');
    return createHash('sha256').update(JSON.stringify([req.fbmActor.id, ...command, key])).digest('hex');
  };
  route('get', '/settings', '/settings', async req => publicSettings(await req.fbmService.loadSettings()));
  route('patch', '/settings', '/settings', req => updateSettings(req.fbmService, req.body));
  route('post', '/connection/check', '/connection/check', req => checkConnection(req.fbmService));
  for (const [path, kind] of [['/activation/preview', 'activation_preview'], ['/activation/confirm', 'activation_confirm']]) {
    route('post', path, path, req => enqueueActivation(req.fbmService, req.fbmActor, kind, req.body, actorKey(req, kind)));
  }
  route('post', '/jobs/:id/retry', '/jobs/{id}/retry', req => retryJob(req.fbmService, req.fbmActor, req.params.id,
    actorKey(req, 'retry_job', req.params.id)));
  require('./buffer-route').registerBufferRoute(route, failure);
  route('post', '/incidents/:id/resolve', '/incidents/{id}/resolve', async req => {
    const key = req.get('Idempotency-Key');
    if (typeof key !== 'string' || !/^[A-Za-z0-9._:-]{1,255}$/.test(key)) throw failure(400, 'invalid_input');
    const scopedKey = createHash('sha256').update(JSON.stringify([req.fbmActor.id, 'resolve_incident', req.params.id, key])).digest('hex');
    return enqueueResolution(req.fbmService, req.fbmActor, req.params.id, req.body, scopedKey);
  });
  router.use((_req, _res, next) => next(failure(404, 'not_found')));
  router.use((error, req, res, _next) => {
    const respond = status => {
      const [code, message] = controlledErrors[status];
      if (status === 429) res.set('Retry-After', '30');
      res.status(status).json({ code, message, request_id: req.fbmRequestId });
    };
    const status = controlledErrors[error.status] ? error.status : 503;
    Promise.resolve().then(async () => {
      if (req.fbmCustomerOrder && req.fbmService && !req.fbmAuditAttempted) {
        await auditCustomer(req, status === 401 || status === 403 ? 'denied' : status === 404 ? 'not_found' : 'unavailable');
      }
      respond(status);
    }).catch(() => respond(503));
  });
  return root;
}

module.exports = { createRouter, runOnce: require('./read-worker').runOnce };
