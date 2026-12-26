const { randomUUID } = require("node:crypto");

const failure = (status, code) => Object.assign(new Error(code), { status, code });
const identifier = (v) => typeof v === "string" && v.length > 0 && v.length <= 255;
const units = (v) => Number.isSafeInteger(v) && v >= 0 && v <= 2147483647;
const statuses = ["pending", "unshipped", "partially_shipped", "shipped", "canceled"];
function timestamp(v) {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(v) ||
      !Number.isFinite(Date.parse(v)) || new Date(v).toISOString().slice(0, 19) !== v.slice(0, 19)) throw failure(400, "invalid_timestamp");
  return new Date(v).toISOString();
}
function validate(input) {
  const ids = ["order_id", "line_id", "variant_id", "marketplace_id", "seller_sku", "job_id"];
  const counts = ["ordered_units", "shipped_units", "confirmed_canceled_units"];
  if (!input || !ids.every((k) => identifier(input[k])) || !counts.every((k) => units(input[k])) ||
      !statuses.includes(input.order_status) || input.shipped_units > input.ordered_units ||
      input.confirmed_canceled_units > input.ordered_units ||
      (input.fence !== undefined && typeof input.fence !== "function")) throw failure(400, "invalid_line");
  return timestamp(input.source_revision);
}

// Legacy product_variant.inventory_quantity is the only stock source. Callers own the transaction.
class Ledger {
  constructor(manager, options) {
    const mode = options?.mode ?? "dry-run";
    if (!manager || !options || !["mock", "live"].includes(options.environment) || !identifier(options.seller_id) ||
        !identifier(options.warehouse_id) || !["dry-run", "active"].includes(mode)) throw failure(400, "invalid_scope");
    this.scope = [options.environment, options.seller_id];
    this.warehouse = options.warehouse_id;
    this.mode = mode;
  }

  async apply(manager, input) {
    if (this.mode !== "active") throw failure(409, "dry_run");
    if (!manager?.queryRunner?.isTransactionActive) throw failure(500, "transaction_required");
    const revision = validate(input);
    // Shipped plus confirmed canceled above ordered is uncertain allocation: review, never restore.
    if (input.shipped_units + input.confirmed_canceled_units > input.ordered_units) throw failure(409, "allocation_review_required");
    await input.fence?.(manager);
    const key = [...this.scope, input.line_id];

    // Lock order: line state row, then its variant row. The insert makes first sight lockable.
    await manager.query(`INSERT INTO amazon_fbm_ledger_line(environment,seller_id,line_id,variant_id)
      VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [...key, input.variant_id]);
    const [state] = await manager.query(`SELECT * FROM amazon_fbm_ledger_line
      WHERE environment=$1 AND seller_id=$2 AND line_id=$3 FOR UPDATE`, key);
    const applied = state.source_revision?.toISOString();
    const result = (status, changed = false, shortage = state.shortage_units) =>
      ({ status, changed_variant_ids: changed ? [state.variant_id] : [], shortage_units: shortage });
    if (applied && revision < applied) return result("stale");
    if (state.variant_id !== input.variant_id) throw failure(409, "variant_conflict");

    const { ordered_units: ordered, shipped_units: shipped, order_status: status } = input;
    const accounted = state.held_units + state.debited_units + state.shortage_units;
    // Shipped units are never released. A canceled order needs nothing beyond them.
    const desired = Math.max(shipped, status === "canceled" ? 0 : ordered - input.confirmed_canceled_units);
    if (status !== "canceled" && accounted > ordered) throw failure(409, "allocation_review_required");

    // Cancellation reduces the never-consumed shortage first, then held, then unshipped debits.
    const excess = Math.max(0, accounted - desired);
    const unshortened = Math.min(excess, state.shortage_units);
    const releasable = Math.max(0, state.held_units + state.debited_units - shipped);
    const released = Math.min(excess - unshortened, releasable);
    let held = state.held_units - Math.min(released, state.held_units);
    let debited = state.debited_units - Math.max(0, released - state.held_units);
    const converted = status === "pending" ? 0 : held;
    held -= converted;
    debited += converted;
    const demand = Math.max(0, desired - accounted);
    const changes = demand || released || unshortened || converted;
    if (applied === revision) {
      if (changes) throw failure(409, "source_revision_conflict");
      return result("unchanged");
    }

    let consumed = 0;
    if (demand || released || unshortened) {
      const [variant] = await manager.query(
        "SELECT inventory_quantity,deleted_at FROM product_variant WHERE id=$1 FOR UPDATE", [state.variant_id]);
      if (!variant || (demand && variant.deleted_at)) throw failure(409, "variant_not_found");
      consumed = Math.min(demand, Math.max(0, variant.inventory_quantity));
      if (consumed) {
        const [rows] = await manager.query(`UPDATE product_variant SET inventory_quantity=inventory_quantity-$2
          WHERE id=$1 AND inventory_quantity >= $2 RETURNING id`, [state.variant_id, consumed]);
        if (!rows.length) throw failure(409, "stock_conflict");
      }
      if (released) await manager.query(
        "UPDATE product_variant SET inventory_quantity=inventory_quantity+$2 WHERE id=$1", [state.variant_id, released]);
    }
    const newHold = status === "pending" && !debited ? consumed : 0;
    const newDebit = consumed - newHold;
    held += newHold;
    debited += newDebit;
    const shortageDelta = demand - consumed - unshortened;
    const shortage = state.shortage_units + shortageDelta;

    await manager.query(`UPDATE amazon_fbm_ledger_line SET held_units=$4,debited_units=$5,shortage_units=$6,
      source_revision=$7,version=version+1 WHERE environment=$1 AND seller_id=$2 AND line_id=$3`,
    [...key, held, debited, shortage, revision]);
    if (!changes) return result("unchanged");
    if (shortageDelta) await this.recordShortage(manager, input, shortageDelta, desired);

    const reason = released ? "cancel_release" : converted ? "convert_hold" : newDebit ? "debit" :
      newHold ? "hold" : shortageDelta > 0 ? "shortage" : "shortage_reduced";
    // No ON CONFLICT: a duplicate transition must abort the stock change with it.
    await manager.query(`INSERT INTO amazon_fbm_movement(id,environment,seller_id,transition_key,line_id,variant_id,
        warehouse_id,sequence,held_units,debited_units,released_units,reason,source_revision,job_id)
      SELECT $1,$2,$3,$4,$5,$6,$7,coalesce(max(sequence),0)+1,$8,$9,$10,$11,$12,$13 FROM amazon_fbm_movement
      WHERE environment=$2 AND seller_id=$3 AND line_id=$5`,
    [randomUUID(), ...this.scope, JSON.stringify([input.line_id, revision]), input.line_id, state.variant_id,
      this.warehouse, newHold, newDebit + converted, released, reason, revision, input.job_id]);
    return result("applied", consumed || released || shortageDelta, shortage);
  }

  // Records units an operator confirmed were already deducted outside the plugin
  // (SKU recovery review). No stock change; later transitions apply only the rest.
  async account(manager, input) {
    if (this.mode !== "active") throw failure(409, "dry_run");
    if (!manager?.queryRunner?.isTransactionActive) throw failure(500, "transaction_required");
    if (!input || !["order_id", "line_id", "variant_id", "job_id"].every((k) => identifier(input[k])) ||
        !units(input.units) || input.units === 0) throw failure(400, "invalid_decision");
    const key = [...this.scope, input.line_id];
    const [variant] = await manager.query("SELECT id FROM product_variant WHERE id=$1 AND deleted_at IS NULL", [input.variant_id]);
    if (!variant) throw failure(409, "variant_not_found");
    await manager.query(`INSERT INTO amazon_fbm_ledger_line(environment,seller_id,line_id,variant_id)
      VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [...key, input.variant_id]);
    const [state] = await manager.query(`SELECT * FROM amazon_fbm_ledger_line
      WHERE environment=$1 AND seller_id=$2 AND line_id=$3 FOR UPDATE`, key);
    if (state.variant_id !== input.variant_id) throw failure(409, "variant_conflict");
    if (state.held_units || state.debited_units || state.shortage_units || state.source_revision) throw failure(409, "line_already_applied");
    await manager.query(`UPDATE amazon_fbm_ledger_line SET debited_units=$4,version=version+1
      WHERE environment=$1 AND seller_id=$2 AND line_id=$3`, [...key, input.units]);
    await manager.query(`INSERT INTO amazon_fbm_movement(id,environment,seller_id,transition_key,line_id,variant_id,
        warehouse_id,sequence,held_units,debited_units,released_units,reason,source_revision,job_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,1,0,$8,0,'already_accounted',clock_timestamp(),$9)`,
    [randomUUID(), ...this.scope, JSON.stringify([input.line_id, "already_accounted"]), input.line_id,
      input.variant_id, this.warehouse, input.units, input.job_id]);
  }

  // Every shortage change happens after the variant row lock, which serializes this incident.
  async recordShortage(manager, input, delta, outstanding) {
    const identity = JSON.stringify(["oversale", input.variant_id]);
    const where = [...this.scope, identity];
    let [row] = await manager.query(`SELECT id,data FROM amazon_fbm_projection
      WHERE environment=$1 AND seller_id=$2 AND kind='incidents' AND identity=$3 FOR UPDATE`, where);
    if (row?.data.status === "resolved") {
      if (delta < 0) return;
      // Keep the resolved incident as history and free the active identity.
      await manager.query("UPDATE amazon_fbm_projection SET identity=$2 WHERE id=$1",
        [row.id, JSON.stringify(["oversale", input.variant_id, row.id])]);
      row = undefined;
    }
    if (!row && delta < 0) return;
    const id = row?.id || randomUUID();
    const data = row?.data || { id, type: "oversale", status: "open", variant_id: input.variant_id,
      seller_sku: input.seller_sku, marketplace_id: input.marketplace_id, shortage_units: 0, affected_lines: [],
      created_at: new Date().toISOString(), version: 0, resolved_at: null, resolved_by: null, resolution_reason: null };
    const lines = [...data.affected_lines];
    const index = lines.findIndex((l) => l.line_id === input.line_id);
    const before = lines[index]?.shortage_units || 0;
    const after = Math.max(0, before + delta);
    if (after === before) return;
    lines[index < 0 ? lines.length : index] = { order_id: input.order_id, line_id: input.line_id,
      outstanding_units: outstanding, shortage_units: after };
    const next = { ...data, affected_lines: lines, shortage_units: data.shortage_units + after - before, version: data.version + 1 };
    await manager.query(`INSERT INTO amazon_fbm_projection(id,environment,seller_id,kind,identity,marketplace_id,data)
      VALUES($1,$2,$3,'incidents',$4,$5,$6::jsonb)
      ON CONFLICT(environment,seller_id,kind,identity) DO UPDATE SET data=EXCLUDED.data`,
    [id, ...where, data.marketplace_id, JSON.stringify(next)]);
  }

  async blocked(manager, variant_id) {
    const rows = await manager.query(`SELECT 1 FROM amazon_fbm_projection WHERE environment=$1 AND seller_id=$2
      AND kind='incidents' AND identity=$3 AND data->>'status' <> 'resolved'`,
    [...this.scope, JSON.stringify(["oversale", variant_id])]);
    return rows.length > 0;
  }

  async movements(manager, line_id) {
    const rows = await manager.query(`SELECT id,line_id,variant_id,warehouse_id,sequence,held_units,debited_units,
        released_units,reason,source_revision,job_id,created_at FROM amazon_fbm_movement
      WHERE environment=$1 AND seller_id=$2 AND line_id=$3 ORDER BY sequence`, [...this.scope, line_id]);
    return rows.map((r) => ({ ...r, source_revision: r.source_revision.toISOString(), created_at: r.created_at.toISOString() }));
  }
}
module.exports = { Ledger };
