const { TransactionBaseService } = require("@medusajs/medusa/dist/interfaces/transaction-base-service");
const { randomUUID } = require("node:crypto");

const { Projections } = require("./projections");
const { createClient } = require("./sp-api");
const { Ledger } = require("./ledger");
const { readSettings } = require("./settings");

const permissions = ["amazon_fbm.read", "amazon_fbm.pii", "amazon_fbm.manage"];
function failure(status, code) {
  return Object.assign(new Error(code), { status, code });
}
function leaseDuration(seconds) {
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 300) {
    throw failure(400, "invalid_lease_duration");
  }
  return seconds;
}
const jobProjection = "id, kind, marketplace_id, status, attempts, created_at, updated_at";

class AmazonFbmService extends TransactionBaseService {
  constructor(container, options = {}) {
    super(container, options);
    if (!["mock", "live"].includes(options.environment) ||
        typeof options.seller_id !== "string" || !options.seller_id.trim()) {
      throw failure(400, "invalid_scope");
    }
    const buffer = options.default_buffer ?? 0;
    if (!Number.isSafeInteger(buffer) || buffer < 0) {
      throw Object.assign(failure(400, "invalid_scope"),
        { message: "invalid_scope: default_buffer (AMAZON_FBM_DEFAULT_BUFFER) must be a nonnegative integer" });
    }
    this.scope_ = [options.environment, options.seller_id];
    // Live writes need an explicit authorization that names this exact seller. It is held
    // outside fbmOptions so no settings row or option refresh can grant it.
    // Decided once: later changes to the options object grant nothing.
    const permitted = options.environment === "mock" ||
      (options.environment === "live" && options.live_writes_authorized_for === options.seller_id);
    this.authorizedAtConstruction_ = () => permitted;
    this.fbmOptions = {
      environment: options.environment,
      seller_id: options.seller_id,
      marketplace_ids: options.marketplace_ids ?? (options.environment === "mock" ? ["market-1"] : []),
      history_cutoff: options.history_cutoff || new Date(Date.now() - 30 * 86400000).toISOString(),
      default_buffer: buffer,
      warehouse_id: options.warehouse_id || "default",
      writes_active: false,
    };
    // A grant check or a local summary read must not need provider credentials.
    let client;
    const provider = () => client ??= createClient(options);
    this.fbmClient = {
      orders: (...args) => provider().orders(...args),
      offers: (...args) => provider().offers(...args),
      customer: (...args) => provider().customer(...args),
      listing: (...args) => provider().listing(...args),
      // The only Amazon write: mode is rechecked against the database right before it.
      setQuantity: async (...args) => {
        await this.loadSettings();
        if (!this.writesActive()) throw failure(409, "writes_inactive");
        return provider().setQuantity(...args);
      },
    };
  }

  // Loads the persisted settings and makes this instance follow them.
  async loadSettings(manager = this.activeManager_, lock = "") {
    const row = await readSettings(this, manager, lock);
    this.applySettings(row);
    return row;
  }

  applySettings(row) {
    this.settings_ = row;
    const active = this.writesActive();
    Object.assign(this.fbmOptions, { marketplace_ids: row.marketplace_ids, default_buffer: row.default_buffer,
      history_cutoff: row.history_cutoff.toISOString(), warehouse_id: row.warehouse_id, writes_active: active });
    if (active) {
      this.ledger = this.ledger_ = new Ledger(this.activeManager_, { environment: this.fbmOptions.environment,
        seller_id: this.fbmOptions.seller_id, warehouse_id: row.warehouse_id, mode: "active" });
    } else if (this.ledger && this.ledger === this.ledger_) {
      this.ledger = undefined;
    }
  }

  // Reflects the settings last loaded by this instance. In live, writes also need the
  // seller-bound authorization given at construction.
  writesActive() {
    return this.settings_?.mode === "active" && this.writesPermitted();
  }

  writesPermitted() {
    // The construction-time decision applies only to the scope it was made for: fbmOptions is
    // mutable (tests and loaders replace it), so a relabeled environment or seller grants nothing.
    return this.authorizedAtConstruction_() && this.fbmOptions.environment === this.scope_[0] && this.fbmOptions.seller_id === this.scope_[1];
  }

  async queuePublication(manager, variantIds, reason) {
    await this.loadSettings(manager);
    return require("./publisher").queuePublication(this, manager, variantIds, reason);
  }

  async runPublication(job) {
    return require("./publisher").runPublication(this, job);
  }

  projections(manager = this.activeManager_) {
    return new Projections(manager, this.fbmOptions);
  }

  // The caller must pass the identity established by Medusa Admin authentication,
  // never a request body. There are deliberately no HTTP routes in phase 1.
  async authorize(actor, required) {
    if (!actor || typeof actor.id !== "string" || !actor.id) {
      throw failure(401, "unauthenticated");
    }
    if (!Array.isArray(required) || !required.length ||
        required.some((permission) => !permissions.includes(permission))) {
      throw failure(403, "forbidden");
    }
    const granted = await this.activeManager_.query(`SELECT permission FROM amazon_fbm_grant
      WHERE environment = $1 AND seller_id = $2 AND admin_id = $3`, [...this.scope_, actor.id]);
    if (!required.every((permission) => granted.some((row) => row.permission === permission))) {
      throw failure(403, "forbidden");
    }
    return true;
  }

  async enqueueJob(actor, command, idempotencyKey) {
    await this.authorize(actor, ["amazon_fbm.manage"]);
    if (!command || !["orders", "offers", "stock", "reconciliation"].includes(command.kind) ||
        Object.keys(command).some((key) => !["kind", "marketplace_id"].includes(key)) ||
        (command.marketplace_id !== undefined &&
          (typeof command.marketplace_id !== "string" || !command.marketplace_id || command.marketplace_id.length > 255)) ||
        typeof idempotencyKey !== "string" || !idempotencyKey.trim() || idempotencyKey.length > 255) {
      throw failure(400, "invalid_job");
    }
    const enqueue = async (manager) => {
      await manager.query(`INSERT INTO amazon_fbm_job
        (id, environment, seller_id, kind, marketplace_id, idempotency_key)
        VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (environment,seller_id,idempotency_key) DO NOTHING`,
      [randomUUID(), ...this.scope_, command.kind, command.marketplace_id ?? null, idempotencyKey]);
      const [job] = await manager.query(`SELECT ${jobProjection} FROM amazon_fbm_job
        WHERE environment = $1 AND seller_id = $2 AND idempotency_key = $3`, [...this.scope_, idempotencyKey]);
      if (job.kind !== command.kind || job.marketplace_id !== (command.marketplace_id ?? null)) {
        throw failure(409, "idempotency_conflict");
      }
      return job;
    };
    // Preserve an injected Medusa transaction. Otherwise use a fresh TypeORM
    // transaction without mutating this service's transactionManager_ across calls.
    return this.transactionManager_ ? enqueue(this.activeManager_) : this.activeManager_.transaction(enqueue);
  }

  async getJob(actor, id) {
    await this.authorize(actor, ["amazon_fbm.read"]);
    if (typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      throw failure(400, "invalid_job_id");
    }
    const [job] = await this.activeManager_.query(`SELECT ${jobProjection} FROM amazon_fbm_job
      WHERE environment = $1 AND seller_id = $2 AND id = $3`, [...this.scope_, id]);
    if (!job) throw failure(404, "job_not_found");
    return job;
  }

  // Internal worker interface only. One statement atomically selects and leases.
  // Tokens fence database completion, NOT remote requests or host stock writes.
  async claimJob(owner, seconds = 60) {
    leaseDuration(seconds);
    if (typeof owner !== "string" || !owner.trim() || owner.length > 255) {
      throw failure(400, "invalid_owner");
    }
    const [[job]] = await this.activeManager_.query(`WITH candidate AS (
      SELECT id FROM amazon_fbm_job WHERE environment = $1 AND seller_id = $2
      AND (status = 'pending' OR (status = 'running' AND lease_expires_at <= clock_timestamp()))
      ORDER BY created_at, id FOR UPDATE SKIP LOCKED LIMIT 1
    ) UPDATE amazon_fbm_job AS job SET status = 'running', lease_owner = $3,
      lease_token = $4, lease_expires_at = clock_timestamp() + $5 * interval '1 second',
      attempts = attempts + 1, updated_at = clock_timestamp()
      FROM candidate WHERE job.id = candidate.id RETURNING job.*`,
    [...this.scope_, owner, randomUUID(), seconds]);
    return job || null;
  }

  async renewJob(id, token, seconds = 60) {
    leaseDuration(seconds);
    // Materialization keeps the wall-clock expiry predicate after row locking:
    // a token can expire while this statement is blocked by another transaction.
    const [rows] = await this.activeManager_.query(`WITH locked AS MATERIALIZED (
      SELECT id, lease_expires_at FROM amazon_fbm_job
      WHERE environment = $1 AND seller_id = $2 AND id = $3 AND lease_token = $4
      AND status = 'running' FOR UPDATE
    ) UPDATE amazon_fbm_job AS job
      SET lease_expires_at = clock_timestamp() + $5 * interval '1 second', updated_at = clock_timestamp()
      FROM locked WHERE job.id = locked.id AND locked.lease_expires_at > clock_timestamp() RETURNING job.id`,
    [...this.scope_, id, token, seconds]);
    return rows.length === 1;
  }

  async finishJob(id, token) {
    const [rows] = await this.activeManager_.query(`WITH locked AS MATERIALIZED (
      SELECT id, lease_expires_at FROM amazon_fbm_job
      WHERE environment = $1 AND seller_id = $2 AND id = $3 AND lease_token = $4
      AND status = 'running' FOR UPDATE
    ) UPDATE amazon_fbm_job AS job SET status = 'completed',
      lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, updated_at = clock_timestamp()
      FROM locked WHERE job.id = locked.id AND locked.lease_expires_at > clock_timestamp() RETURNING job.id`,
    [...this.scope_, id, token]);
    return rows.length === 1;
  }

  capabilities() {
    const active = this.writesActive();
    return {
      mode: active ? "active" : "dry-run", inventory_writes: active, amazon_writes: active,
      reason: active ? null : "host_write_guarantees_unproven",
    };
  }
}

module.exports = AmazonFbmService;
