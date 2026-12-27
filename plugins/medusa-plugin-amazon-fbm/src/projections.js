const { randomUUID } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { simulateLine, issue } = require("./simulation");
const failure = (status, code) => Object.assign(new Error(code), { status, code });
const identifier = (v) => typeof v === "string" && v.length > 0 && v.length <= 255;
const units = (v) => Number.isSafeInteger(v) && v >= 0 && v <= 2147483647;
const statuses = ["pending", "unshipped", "partially_shipped", "shipped", "canceled", "unknown"];
function timestamp(v) {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(v) ||
      !Number.isFinite(Date.parse(v)) || new Date(v).toISOString().slice(0, 19) !== v.slice(0, 19)) throw failure(400, "invalid_timestamp");
  return new Date(v).toISOString();
}
function money(v) {
  if (v == null) return null;
  if (typeof v.amount !== "string" || !/^\d+(?:\.\d+)?$/.test(v.amount) || !/^[A-Z]{3}$/.test(v.currency)) throw failure(400, "invalid_money");
  return { amount: v.amount, currency: v.currency };
}
function sourceOrder(raw) {
  if (!raw || !identifier(raw.amazon_order_id) || !identifier(raw.marketplace_id) || !statuses.includes(raw.status) || !Array.isArray(raw.lines)) throw failure(400, "invalid_order");
  const lines = raw.lines.map((l) => {
    if (!l || !identifier(l.amazon_order_item_id) || (l.seller_sku != null && !identifier(l.seller_sku)) ||
        (l.ordered_units != null && !units(l.ordered_units)) || !units(l.shipped_units) || !units(l.confirmed_canceled_units)) throw failure(400, "invalid_line");
    return { amazon_order_item_id: l.amazon_order_item_id, seller_sku: l.seller_sku ?? null, ordered_units: l.ordered_units ?? null,
      shipped_units: l.shipped_units, confirmed_canceled_units: l.confirmed_canceled_units };
  });
  if (new Set(lines.map((l) => l.amazon_order_item_id)).size !== lines.length) throw failure(400, "duplicate_line");
  lines.sort((a, b) => a.amazon_order_item_id < b.amazon_order_item_id ? -1 : a.amazon_order_item_id > b.amazon_order_item_id ? 1 : 0);
  return { amazon_order_id: raw.amazon_order_id, marketplace_id: raw.marketplace_id, status: raw.status,
    purchased_at: timestamp(raw.purchased_at), updated_at: timestamp(raw.updated_at), total: money(raw.total), lines };
}

class Projections {
  constructor(manager, options) {
    if (!manager || !options || !["mock", "live"].includes(options.environment) || !identifier(options.seller_id) ||
        !Array.isArray(options.marketplace_ids) || !options.marketplace_ids.length || !options.marketplace_ids.every(identifier) ||
        !units(options.default_buffer)) throw failure(400, "invalid_scope");
    this.manager = manager;
    this.scope = [options.environment, options.seller_id];
    this.markets = [...new Set(options.marketplace_ids)];
    this.buffer = options.default_buffer;
    this.active = options.writes_active === true;
    this.cutoff = timestamp(options.history_cutoff);
  }
  async rows(kind) {
    return this.manager.query(`SELECT * FROM amazon_fbm_projection WHERE environment=$1 AND seller_id=$2
      AND kind=$3 AND marketplace_id=ANY($4::text[])`, [...this.scope, kind, this.markets]);
  }
  async put(kind, identity, marketplace, data, state = {}, id = randomUUID()) {
    const [row] = await this.manager.query(`INSERT INTO amazon_fbm_projection(id,environment,seller_id,kind,identity,marketplace_id,data,state)
      VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb) ON CONFLICT(environment,seller_id,kind,identity)
      DO UPDATE SET data=EXCLUDED.data,state=EXCLUDED.state RETURNING *`,
    [id, ...this.scope, kind, identity, marketplace, JSON.stringify(data), JSON.stringify(state)]);
    return row;
  }
  async incident(market, sku, bound, code, affected) {
    const identity = JSON.stringify([market, sku, sku === null ? affected?.line_id : null]);
    const all = await this.rows("incidents");
    let old = all.find((r) => r.identity === identity);
    // A line already covered by a resolved allocation review is not reopened by
    // later refreshes. Any SKU identity problem after resolution is new work.
    if (affected && !code.startsWith("sku_") && all.some((r) => r.marketplace_id === market && r.data.seller_sku === sku &&
        r.data.status === "resolved" && r.data.affected_lines.some((l) => isDeepStrictEqual(l, affected)))) return;
    if (old?.data.status === "resolved") {
      // Keep the audited resolution as history and free the active identity.
      await this.manager.query("UPDATE amazon_fbm_projection SET identity=$2 WHERE id=$1",
        [old.id, JSON.stringify([...JSON.parse(identity), old.id])]);
      old = undefined;
    }
    const id = old?.id || randomUUID();
    const lines = [...(old?.data.affected_lines || [])];
    if (affected) {
      const index = lines.findIndex((l) => l.line_id === affected.line_id);
      if (index < 0) lines.push(affected); else lines[index] = affected;
    }
    const data = old?.data || { id, type: code.startsWith("sku_") ? "integrity" : "allocation", status: "open",
      variant_id: bound || null, seller_sku: sku, marketplace_id: market, shortage_units: 0,
      affected_lines: [], created_at: new Date().toISOString(), version: 1,
      resolved_at: null, resolved_by: null, resolution_reason: null };
    const version = old && !isDeepStrictEqual(lines, old.data.affected_lines) ? data.version + 1 : data.version;
    await this.put("incidents", identity, market, { ...data, affected_lines: lines, version }, { reason_code: code }, id);
  }
  async match(sku, bound, market, affected) {
    const candidates = sku === null ? [] : await this.manager.query(
      "SELECT id,inventory_quantity FROM product_variant WHERE sku=$1 AND deleted_at IS NULL", [sku]);
    const variant = candidates.length === 1 ? candidates[0] : null;
    const status = candidates.length > 1 ? "ambiguous" : bound && variant?.id !== bound ? "changed" : variant ? "matched" : "missing";
    if (status !== "matched") await this.incident(market, sku, bound, `sku_${status}`, affected);
    const open = (await this.rows("incidents")).filter((r) => r.data.seller_sku === sku && r.data.status !== "resolved" &&
      (!affected || r.data.type !== "allocation" || r.data.affected_lines.some((l) => l.line_id === affected.line_id)));
    // An oversale blocks publication only, so any other open incident is reported first.
    const existing = open.find((r) => r.data.type !== "oversale") || open[0];
    return { variant, status, bound: bound || variant?.id || null, blocks: existing || status !== "matched" ?
      [status === "matched" && existing?.data.type === "oversale" ? issue("oversale_review_required", "An oversale incident blocks publication until manually resolved.") :
      issue(status === "matched" ? existing?.data.type === "allocation" ? "allocation_review_required" : "mapping_review_required" : `sku_${status}`, "Exact SKU mapping requires explicit manual review.")] : [] };
  }
  async putOrder(raw, marketplace_id) {
    const source = sourceOrder(raw);
    if (source.marketplace_id !== marketplace_id) throw failure(400, "invalid_marketplace");
    const [old] = await this.manager.query(`SELECT * FROM amazon_fbm_projection
      WHERE environment=$1 AND seller_id=$2 AND kind='orders' AND identity=$3`, [...this.scope, source.amazon_order_id]);
    if (old && old.marketplace_id !== marketplace_id) throw failure(409, "order_marketplace_conflict");
    if (old && source.updated_at < old.state.input.updated_at) return;
    if (old && source.updated_at === old.state.input.updated_at && !isDeepStrictEqual(source, old.state.input)) {
      throw failure(409, "source_revision_conflict");
    }
    const input = JSON.parse(JSON.stringify(source));
    for (const previous of old?.state.source.lines || []) {
      if (!source.lines.some((l) => l.amazon_order_item_id === previous.amazon_order_item_id)) source.lines.push({ ...previous, _missing: true });
    }
    const id = old?.id || randomUUID();
    await this.put("orders", source.amazon_order_id, marketplace_id, old?.data || {},
      { ...old?.state, source, input }, id);
  }
  async refresh({ orders, offers, marketplace_id, observed_at }) {
    if (!this.manager.queryRunner?.isTransactionActive) throw failure(500, "transaction_required");
    if (!this.markets.includes(marketplace_id) || (orders !== undefined && !Array.isArray(orders)) ||
        (offers !== undefined && !Array.isArray(offers))) throw failure(400, "invalid_refresh");
    await this.manager.query("SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))", this.scope);
    let rejected = 0;
    for (const raw of orders || []) {
      // Controlled rejections happen before the order's only write, so skipping
      // one leaves the batch transaction intact; storage errors still propagate.
      try { await this.putOrder(raw, marketplace_id); }
      catch (error) {
        if (!error.status) throw error;
        rejected++;
      }
    }
    // When the offer read began. A read older than the last one applied to an
    // offer is discarded for it, whichever commits last.
    const observedAt = observed_at === undefined ? new Date().toISOString() : timestamp(observed_at);
    const outdated = (row) => (row?.state.observed_at || row?.data.observed_at) > observedAt;
    if (offers !== undefined) for (const row of await this.rows("offers")) {
      if (row.marketplace_id === marketplace_id && !outdated(row) && !offers.some((o) => o?.seller_sku === row.data.seller_sku)) {
        await this.put("offers", row.identity, row.marketplace_id, row.data,
          { ...row.state, observation_missing: true, observed_at: observedAt }, row.id);
      }
    }
    for (const raw of offers || []) {
      if (!raw || !identifier(raw.seller_sku) || raw.marketplace_id !== marketplace_id ||
          (raw.observed_quantity != null && !units(raw.observed_quantity)) || (raw.asin != null && !identifier(raw.asin))) throw failure(400, "invalid_offer");
      const identity = JSON.stringify([marketplace_id, raw.seller_sku]);
      const old = (await this.rows("offers")).find((r) => r.identity === identity);
      if (outdated(old)) continue;
      const id = old?.id || randomUUID();
      await this.put("offers", identity, marketplace_id, { id, marketplace_id, seller_sku: raw.seller_sku,
        variant_id: null, asin: raw.asin ?? null, price: money(raw.price), match_status: "missing",
        sync_status: "never_synced", observed_quantity: raw.observed_quantity ?? null, target_quantity: null,
        observed_at: observedAt, buffer_version: null, buffer_override: null, effective_buffer: this.buffer, blocks: [],
      }, { ...old?.state, observation_missing: false, observed_at: observedAt }, id);
    }
    const demand = new Map();
    const intake = [];
    for (const row of await this.rows("orders")) {
      const source = row.state.source;
      const bindings = row.state.bindings || {};
      const lines = [];
      for (const line of source.lines) {
        const localId = row.data.lines?.find((l) => l.amazon_order_item_id === line.amazon_order_item_id)?.id || randomUUID();
        const mapping = await this.match(line.seller_sku, bindings[localId], row.marketplace_id, {
          order_id: row.id, line_id: localId, outstanding_units: Math.max(0, (line.ordered_units || 0) - line.confirmed_canceled_units), shortage_units: 0,
        });
        bindings[localId] = mapping.bound;
        let proposal = simulateLine(source, line, this.cutoff);
        const blocks = mapping.blocks.filter((b) => b.code !== "oversale_review_required");
        if (blocks.length && proposal.effect !== "informational") proposal = { effect: "review_required", units: 0,
          status: blocks[0].code === "allocation_review_required" ? "review_required" : "quarantined", issues: blocks };
        if (proposal.status === "review_required") await this.incident(row.marketplace_id, line.seller_sku, mapping.bound, proposal.issues[0].code, {
          order_id: row.id, line_id: localId, outstanding_units: Math.max(0, (line.ordered_units || 0) - line.confirmed_canceled_units), shortage_units: 0,
        });
        if (row.marketplace_id === marketplace_id) intake.push({ order_id: row.id, line_id: localId, order: source, line,
          variant_id: mapping.status === "matched" ? mapping.variant.id : null, blocks });
        // Active demand is already applied to checkout stock and must not be subtracted again.
        if (!this.active && mapping.variant && ["hold", "debit"].includes(proposal.effect)) demand.set(mapping.variant.id, (demand.get(mapping.variant.id) || 0) + proposal.units);
        const { _missing, ...publicLine } = line;
        lines.push({ id: localId, ...publicLine, variant_id: mapping.status === "matched" ? mapping.variant.id : null,
          held_units: 0, debited_units: 0, status: proposal.status,
          issues: this.active ? proposal.issues.filter((i) => !i.code.startsWith("dry_run_")) : proposal.issues });
        await this.manager.query(`INSERT INTO amazon_fbm_simulation(id,environment,seller_id,line_id,source_revision,proposed_effect,units)
          VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
        [randomUUID(), ...this.scope, localId, source.updated_at, proposal.effect, proposal.units]);
      }
      const { lines: ignored, ...summary } = source;
      const issues = lines.flatMap((l) => l.issues.filter((i) => !i.code.startsWith("dry_run_")));
      await this.put("orders", row.identity, row.marketplace_id, {
        order: { id: row.id, ...summary, line_count: lines.length, issues }, lines,
        tracking: { status: "unavailable", observed_at: null }, movements: [], issues,
      }, { ...row.state, bindings }, row.id);
    }
    const overrides = await this.buffers();
    for (const row of await this.rows("offers")) {
      const mapping = await this.match(row.data.seller_sku, row.state.binding, row.marketplace_id);
      const blocks = [...mapping.blocks, ...(row.state.observation_missing ? [issue("offer_not_observed", "Existing offer was absent from the complete offer read.")] : [])];
      const unsafe = blocks.length > 0;
      if (mapping.variant && (demand.get(mapping.variant.id) || 0) > mapping.variant.inventory_quantity) {
        blocks.push(issue("simulated_shortage", "Dry-run demand exceeds checkout stock; no oversale applied."));
      }
      const override = mapping.status === "matched" ? overrides.get(mapping.variant.id) : undefined;
      const effective = override?.buffer ?? this.buffer;
      const data = { ...row.data, buffer_override: override?.buffer ?? null, effective_buffer: effective, variant_id: mapping.status === "matched" ? mapping.variant.id : null,
        match_status: mapping.status, sync_status: blocks.length ? "blocked" : "never_synced", blocks,
        buffer_version: mapping.status === "matched" ? override?.version ?? 1 : null,
        target_quantity: unsafe ? 0 : Math.max(0, mapping.variant.inventory_quantity - (demand.get(mapping.variant.id) || 0) - effective) };
      await this.put("offers", row.identity, row.marketplace_id, data, { ...row.state, binding: mapping.bound }, row.id);
    }
    // A capture that rejected orders is not a successful poll: publication must not raise stock on it.
    if (orders !== undefined) await this.recordPoll(marketplace_id,
      rejected ? [issue("order_rejected", "Some orders were rejected and not captured.")] : []);
    const requested = (await this.rows("orders")).filter((r) => r.marketplace_id === marketplace_id);
    const quarantined = requested.flatMap((r) => r.data.lines).filter((l) => ["quarantined", "review_required"].includes(l.status));
    const blockedOffers = (await this.rows("offers")).filter((r) => r.marketplace_id === marketplace_id && r.data.sync_status === "blocked");
    const issues = [...new Map([...quarantined.flatMap((l) => l.issues), ...blockedOffers.flatMap((r) => r.data.blocks),
      ...(rejected ? [issue("order_rejected", "Some orders were rejected and not captured.")] : [])].map((i) => [i.code, i])).values()];
    return { orders: orders?.length || 0, offers: offers?.length || 0, rejected_orders: rejected, quarantined: quarantined.length, blocked_offers: blockedOffers.length, issues, intake };
  }
  // Per-variant overrides, once the publication migration has created them.
  async buffers() {
    const [{ present }] = await this.manager.query("SELECT to_regclass('amazon_fbm_variant_buffer') IS NOT NULL AS present");
    const rows = present ? await this.manager.query(
      "SELECT variant_id,buffer,version FROM amazon_fbm_variant_buffer WHERE environment=$1 AND seller_id=$2", this.scope) : [];
    return new Map(rows.map((r) => [r.variant_id, r]));
  }
  async recordPoll(marketplace_id, issues) {
    const old = (await this.rows("polls")).find((r) => r.identity === marketplace_id);
    const last_success_at = issues.length ? old?.data.last_success_at ?? null : new Date().toISOString();
    // The cutoff the successful capture read from, so a review cannot reach back past it.
    const history_cutoff = issues.length ? old?.data.history_cutoff ?? null : this.cutoff;
    await this.put("polls", marketplace_id, marketplace_id, { last_success_at, history_cutoff, issues });
  }
  async page(kind, query, sorts, enums = {}, dates = false) {
    if (!query || typeof query !== "object" || Array.isArray(query)) throw failure(400, "invalid_query");
    const allowed = ["marketplace_id", "sku", "limit", "offset", "sort", ...Object.keys(enums), ...(dates ? ["from", "to"] : [])];
    const limit = query.limit ?? 20, offset = query.offset ?? 0;
    if (Object.keys(query).some((k) => !allowed.includes(k)) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isSafeInteger(offset) || offset < 0 || !sorts.includes(query.sort ?? sorts[0])) throw failure(400, "invalid_query");
    const params = [...this.scope, kind, this.markets];
    const where = ["environment=$1", "seller_id=$2", "kind=$3", "marketplace_id=ANY($4::text[])"];
    const field = (name) => kind === "orders" ? `data->'order'->>'${name}'` : `data->>'${name}'`;
    const add = (sql, value) => { params.push(value); where.push(sql.replace("?", `$${params.length}`)); };
    if (query.marketplace_id !== undefined) {
      if (!this.markets.includes(query.marketplace_id)) throw failure(400, "invalid_marketplace");
      add("marketplace_id=?", query.marketplace_id);
    }
    if (query.sku !== undefined) {
      if (!identifier(query.sku)) throw failure(400, "invalid_query");
      add(kind === "orders" ? "EXISTS(SELECT 1 FROM jsonb_array_elements(data->'lines') AS line WHERE line->>'seller_sku'=?)" : "data->>'seller_sku'=?", query.sku);
    }
    for (const [key, values] of Object.entries(enums)) {
      if (query[key] === undefined) continue;
      if (!values.includes(query[key])) throw failure(400, "invalid_query");
      add(`${field(key)}=?`, query[key]);
    }
    const from = query.from === undefined ? null : timestamp(query.from);
    const to = query.to === undefined ? null : timestamp(query.to);
    if (from && to && from > to) throw failure(400, "invalid_query");
    if (from) add(`${field("purchased_at")}>=?`, from);
    if (to) add(`${field("purchased_at")}<?`, to);
    const [{ count }] = await this.manager.query(`SELECT count(*)::int AS count FROM amazon_fbm_projection WHERE ${where.join(" AND ")}`, params);
    const sort = query.sort ?? sorts[0];
    const name = sort.replace(/^-/, "");
    const ordering = name === "id" ? "id ASC" : `${field(name)} ${sort.startsWith("-") ? "DESC" : "ASC"},id ASC`;
    const rows = await this.manager.query(`SELECT data FROM amazon_fbm_projection WHERE ${where.join(" AND ")}
      ORDER BY ${ordering} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, limit, offset]);
    return { items: rows.map((r) => kind === "orders" ? r.data.order : r.data), count, limit, offset };
  }
  orders(query = {}) {
    if (!query || typeof query !== "object" || Array.isArray(query)) return Promise.reject(failure(400, "invalid_query"));
    return this.page("orders", { from: this.cutoff, ...query }, ["-purchased_at", "purchased_at", "-updated_at", "updated_at", "id"], { status: statuses }, true);
  }
  products(query = {}) { return this.page("offers", query, ["seller_sku", "-seller_sku", "id"], {
    match_status: ["matched", "missing", "ambiguous", "changed"], sync_status: ["never_synced", "pending", "processing", "verified", "blocked", "failed"],
  }); }
  incidents(query = {}) { return this.page("incidents", query, ["-created_at", "created_at", "id"], {
    type: ["oversale", "mapping", "integrity", "allocation", "publication"], status: ["open", "reviewing", "resolved"],
  }); }
  async overview(query = {}) {
    if (!query || typeof query !== "object" || Array.isArray(query) || Object.keys(query).some((k) => !["marketplace_id", "from", "to"].includes(k))) throw failure(400, "invalid_query");
    const orders = await this.orders({ ...query, limit: 1 });
    const markets = query.marketplace_id ? [query.marketplace_id] : this.markets;
    const from = query.from === undefined ? null : timestamp(query.from), to = query.to === undefined ? null : timestamp(query.to);
    const incidents = (await this.rows("incidents")).map((r) => r.data).filter((r) => markets.includes(r.marketplace_id) &&
      r.status !== "resolved" && (!from || r.created_at >= from) && (!to || r.created_at < to));
    const blocked = new Set(incidents.map((r) => r.variant_id).filter(Boolean));
    for (const { data } of await this.rows("offers")) if (markets.includes(data.marketplace_id) && data.sync_status === "blocked" && data.variant_id) blocked.add(data.variant_id);
    const [{ count }] = await this.manager.query(`SELECT count(*)::int AS count FROM amazon_fbm_job WHERE environment=$1 AND seller_id=$2
      AND marketplace_id=ANY($3::text[]) AND status IN ('pending','running')`, [...this.scope, markets]);
    const observed = await this.rows("polls");
    const polls = markets.map((marketplace_id) => {
      const row = observed.find((r) => r.marketplace_id === marketplace_id);
      const last_success_at = row?.data.last_success_at || null;
      return { marketplace_id, last_success_at, status: !last_success_at ? "never_run" : Date.now() - Date.parse(last_success_at) > 900000 ? "stale" : "healthy" };
    });
    return { orders_count: orders.count, open_incidents_count: incidents.length, blocked_variants_count: blocked.size,
      pending_jobs_count: count, polls, sync_health: incidents.length ? "blocked" : polls.some((p) => p.status !== "healthy") ? "degraded" : "healthy",
      generated_at: new Date().toISOString() };
  }
  // Detail overlays the ledger's applied state and immutable movements; both
  // are empty while stock writes have never been active for these lines.
  async order(id) {
    const row = (await this.rows("orders")).find((r) => r.id === id);
    if (!row) throw failure(404, "order_not_found");
    const ids = (row.data.lines || []).map((l) => l.id);
    const states = await this.manager.query(`SELECT line_id,held_units,debited_units FROM amazon_fbm_ledger_line
      WHERE environment=$1 AND seller_id=$2 AND line_id=ANY($3::text[])`, [...this.scope, ids]);
    const movements = await this.manager.query(`SELECT id,line_id,variant_id,warehouse_id,sequence,held_units,debited_units,
        released_units,reason,source_revision,job_id,created_at FROM amazon_fbm_movement
      WHERE environment=$1 AND seller_id=$2 AND line_id=ANY($3::text[]) ORDER BY line_id,sequence`, [...this.scope, ids]);
    const applied = new Map(states.map((r) => [r.line_id, r]));
    return { ...row.data,
      lines: row.data.lines.map((l) => ({ ...l, held_units: applied.get(l.id)?.held_units ?? 0, debited_units: applied.get(l.id)?.debited_units ?? 0 })),
      movements: movements.map((m) => ({ ...m, source_revision: m.source_revision.toISOString(), created_at: m.created_at.toISOString() })) };
  }
}
module.exports = { Projections };
