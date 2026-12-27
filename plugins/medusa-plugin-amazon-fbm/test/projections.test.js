const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { DataSource } = require("typeorm");
const postgres = require("./postgres");
const { Projections } = require("../src/projections");
const options = { environment: "mock", seller_id: "seller-test", marketplace_ids: ["market-1", "market-2"], default_buffer: 1, history_cutoff: "2026-11-25T00:00:00Z" };
const order = (id = "amazon-1", lines = [{ amazon_order_item_id: "item-1", seller_sku: "EXACT", ordered_units: 2, shipped_units: 0, confirmed_canceled_units: 0 }]) => ({ amazon_order_id: id, marketplace_id: "market-1", status: "pending", purchased_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-02T00:00:00Z", total: { amount: "20.00", currency: "EUR" }, lines });
const offer = (sku = "EXACT", market = "market-1") => ({ seller_sku: sku, marketplace_id: market, asin: "B-SYNTHETIC", price: { amount: "10.00", currency: "EUR" }, observed_quantity: 5 });
async function database(t) {
  const pg = postgres(t);
  const db = await new DataSource({ ...pg.options, migrations: [
    path.resolve(__dirname, "../dist/migrations/1760000000000-amazon-fbm-foundation.js"),
    path.resolve(__dirname, "../dist/migrations/1760000001000-amazon-fbm-projections.js"),
  ] }).initialize();
  t.after(() => db.destroy());
  await db.runMigrations();
  // Host legacy stock table seam; only the real columns the read adapter consumes.
  await db.query(`CREATE TABLE product_variant (id text PRIMARY KEY, sku text, inventory_quantity integer NOT NULL, deleted_at timestamptz)`);
  await db.query(`INSERT INTO product_variant VALUES ('variant-1','EXACT',5,NULL)`);
  return db;
}
const refresh = (db, payload, config = options) => db.transaction((manager) => new Projections(manager, config).refresh(payload));

test("durable read projections simulate a hold without applying stock, movements or personal fields", async (t) => {
  const db = await database(t);
  const input = { ...order(), buyer: { email: "PRIVATE@example.invalid" }, address: "PRIVATE-address" };
  input.lines[0].customer = "PRIVATE-line";
  await refresh(db, { orders: [input], offers: [offer()], marketplace_id: "market-1" });
  const p = new Projections(db.manager, options);
  const list = await p.orders({});
  assert.equal(list.count, 1);
  assert.equal(list.items[0].amazon_order_id, "amazon-1");
  const detail = await p.order(list.items[0].id);
  assert.equal(detail.lines[0].status, "pending");
  assert.equal(detail.lines[0].held_units, 0);
  assert.equal(detail.lines[0].debited_units, 0);
  assert.deepEqual(detail.movements, []);
  const products = await p.products({});
  assert.equal(products.items[0].variant_id, "variant-1");
  assert.equal(products.items[0].target_quantity, 2);
  assert.equal(products.items[0].sync_status, "never_synced");
  assert.equal((await db.query("SELECT inventory_quantity FROM product_variant"))[0].inventory_quantity, 5);
  const records = await db.query("SELECT data,state FROM amazon_fbm_projection");
  assert.equal(JSON.stringify(records).includes("PRIVATE"), false);
  const simulations = await db.query("SELECT proposed_effect,units FROM amazon_fbm_simulation");
  assert.deepEqual(simulations, [{ proposed_effect: "hold", units: 2 }]);
  await refresh(db, { orders: [input], marketplace_id: "market-1" });
  assert.equal((await p.orders({})).items[0].id, list.items[0].id);
  assert.equal((await p.order(list.items[0].id)).lines[0].id, detail.lines[0].id);
  assert.equal((await p.products({})).count, 1);
  assert.equal((await db.query("SELECT count(*)::int AS count FROM amazon_fbm_simulation"))[0].count, 1);
});

test("exact identity quarantines only failed lines, ignores deleted variants and requires manual recovery", async (t) => {
  const db = await database(t);
  await db.query(`INSERT INTO product_variant VALUES ('deleted','DELETED',9,clock_timestamp()),('a','AMBIGUOUS',2,NULL),('b','AMBIGUOUS',3,NULL)`);
  const lines = ["EXACT", "exact", "DELETED", "AMBIGUOUS"].map((seller_sku, i) => ({
    amazon_order_item_id: `line-${i}`, seller_sku, ordered_units: 1, shipped_units: 0, confirmed_canceled_units: 0,
  }));
  await refresh(db, { orders: [order("amazon-mixed", lines)], offers: lines.map((l) => offer(l.seller_sku)), marketplace_id: "market-1" });
  const p = new Projections(db.manager, options);
  const id = (await p.orders({})).items[0].id;
  const detail = await p.order(id);
  assert.deepEqual(detail.lines.map((l) => l.status), ["pending", "quarantined", "quarantined", "quarantined"]);
  assert.equal((await p.incidents({})).count, 3);
  const products = (await p.products({})).items;
  assert.equal(products.find((x) => x.seller_sku === "AMBIGUOUS").match_status, "ambiguous");
  assert.equal(products.find((x) => x.seller_sku === "DELETED").match_status, "missing");
  await db.query(`INSERT INTO product_variant VALUES ('recovered','exact',4,NULL)`);
  await refresh(db, { offers: [offer("exact")], marketplace_id: "market-1" });
  assert.equal((await p.order(id)).lines[1].status, "quarantined");
  assert.equal((await p.products({})).items.find((x) => x.seller_sku === "exact").sync_status, "blocked");
  assert.equal((await p.incidents({})).count, 3);
  await db.query(`UPDATE product_variant SET sku='RENAMED' WHERE id='variant-1'`);
  await db.query(`INSERT INTO product_variant VALUES ('replacement','EXACT',5,NULL)`);
  await refresh(db, { marketplace_id: "market-1" });
  assert.equal((await p.products({})).items.find((x) => x.seller_sku === "EXACT").match_status, "changed");
  assert.equal((await p.order(id)).lines[0].variant_id, null);
});

test("shared dry-run demand is counted once across markets and stale or missing observations never invent effects", async (t) => {
  const db = await database(t);
  await refresh(db, { orders: [order()], offers: [offer()], marketplace_id: "market-1" });
  const second = { ...order("amazon-2"), marketplace_id: "market-2" };
  second.lines[0].ordered_units = 1;
  await refresh(db, { orders: [second], offers: [offer("EXACT", "market-2")], marketplace_id: "market-2" });
  const p = new Projections(db.manager, options);
  assert.deepEqual((await p.products({})).items.map((x) => x.target_quantity), [1, 1]);
  const stale = order(); stale.updated_at = "2026-12-01T00:00:00Z"; stale.lines[0].ordered_units = 5;
  await refresh(db, { orders: [stale], marketplace_id: "market-1" });
  const id = (await p.orders({})).items.find((x) => x.amazon_order_id === "amazon-1").id;
  assert.equal((await p.order(id)).lines[0].ordered_units, 2);
  const conflict = order(); conflict.lines[0].ordered_units = 4;
  assert.equal((await refresh(db, { orders: [conflict], marketplace_id: "market-1" })).rejected_orders, 1);
  await refresh(db, { orders: [{ ...order(), updated_at: "2026-12-03T00:00:00Z", lines: [] }], marketplace_id: "market-1" });
  const detail = await p.order(id);
  assert.equal(detail.lines.length, 1);
  assert.equal(detail.lines[0].ordered_units, 2);
  assert.equal(detail.lines[0].status, "review_required");
  assert.ok(detail.lines[0].issues.some((x) => x.code === "missing_line"));
});

test("unknown pending quantities and closed history are informational or reviewed, never invented as applied", async (t) => {
  const db = await database(t);
  const incomplete = order("incomplete"); incomplete.total = null; incomplete.lines[0].ordered_units = null;
  const historical = { ...order("historical"), purchased_at: "2026-01-01T00:00:00Z", status: "unshipped" };
  const closed = { ...order("closed"), status: "shipped" };
  const result = await refresh(db, { orders: [incomplete, historical, closed], offers: [offer()], marketplace_id: "market-1" });
  const p = new Projections(db.manager, options);
  assert.equal((await p.orders({})).count, 2);
  const list = await p.orders({ from: "2026-01-01T00:00:00Z" });
  const unknown = await p.order(list.items.find((x) => x.amazon_order_id === "incomplete").id);
  assert.equal(unknown.order.total, null);
  assert.equal(unknown.lines[0].ordered_units, null);
  assert.equal(unknown.lines[0].status, "review_required");
  assert.equal(result.quarantined, 1);
  for (const id of ["historical", "closed"]) {
    const detail = await p.order(list.items.find((x) => x.amazon_order_id === id).id);
    assert.equal(detail.lines[0].status, "informational");
    assert.equal(detail.lines[0].debited_units, 0);
  }
  assert.equal((await p.products({})).items[0].sync_status, "blocked");
});

test("lists provide stable bounded filters and isolate seller, environment and enabled markets", async (t) => {
  const db = await database(t);
  await refresh(db, { orders: [order("amazon-b"), order("amazon-a")], offers: [offer("EXACT"), offer("MISSING")], marketplace_id: "market-1" });
  const p = new Projections(db.manager, options);
  const all = await p.orders({ sort: "purchased_at" });
  const ids = all.items.map((x) => x.id).sort();
  assert.deepEqual(all.items.map((x) => x.id), ids);
  const page = await p.orders({ limit: 1, offset: 1, sort: "purchased_at", status: "pending", sku: "EXACT", from: "2026-12-01T00:00:00Z", to: "2026-12-02T00:00:00Z" });
  assert.deepEqual({ count: page.count, limit: page.limit, offset: page.offset, id: page.items[0].id }, { count: 2, limit: 1, offset: 1, id: ids[1] });
  assert.equal((await p.orders({ sku: "exact" })).count, 0);
  assert.equal((await p.products({ match_status: "missing", sync_status: "blocked", sku: "MISSING" })).count, 1);
  assert.equal((await p.incidents({ type: "integrity", status: "open", sku: "MISSING" })).count, 1);
  assert.equal((await p.incidents({ type: "mapping", sku: "MISSING" })).count, 0);
  for (const q of [{ limit: 0 }, { limit: 101 }, { offset: -1 }, { sort: "id;DROP TABLE product_variant" }, { status: "invented" }, { marketplace_id: "outside" }, { from: "2026-12-02T00:00:00Z", to: "2026-12-01T00:00:00Z" }]) {
    await assert.rejects(() => p.orders(q), { status: 400 });
  }
  for (const config of [{ ...options, seller_id: "other" }, { ...options, environment: "live" }, { ...options, marketplace_ids: ["market-2"] }]) {
    const isolated = new Projections(db.manager, config);
    assert.equal((await isolated.orders({})).count, 0);
    assert.equal((await isolated.products({})).count, 0);
    assert.equal((await isolated.incidents({})).count, 0);
    await assert.rejects(() => isolated.order(ids[0]), { status: 404 });
  }
  const overview = await p.overview();
  assert.equal(overview.orders_count, 2);
  assert.equal(overview.open_incidents_count, 1);
  assert.equal(overview.pending_jobs_count, 0);
  assert.deepEqual(overview.polls.map((x) => [x.marketplace_id, x.status]), [["market-1", "healthy"], ["market-2", "never_run"]]);
  const schemas = require("../contract/openapi.json").components.schemas;
  for (const [value, schema] of [[overview, "Overview"], [all.items[0], "OrderSummary"], [(await p.products({})).items[0], "Offer"], [(await p.incidents({})).items[0], "Incident"]]) {
    assert.deepEqual(Object.keys(value).sort(), Object.keys(schemas[schema].properties).sort());
  }
});

test("complete offer reads quarantine disappearance without deleting identity, and refreshes are atomic", async (t) => {
  const db = await database(t);
  const p = new Projections(db.manager, options);
  await assert.rejects(() => p.refresh({ marketplace_id: "market-1" }), { code: "transaction_required" });
  await refresh(db, { offers: [offer()], marketplace_id: "market-1" });
  const original = (await p.products({})).items[0];
  await refresh(db, { offers: [], marketplace_id: "market-1" });
  const absent = (await p.products({})).items[0];
  assert.equal(absent.id, original.id);
  assert.equal(absent.target_quantity, 0);
  assert.ok(absent.blocks.some((x) => x.code === "offer_not_observed"));
  await refresh(db, { marketplace_id: "market-1" });
  assert.equal((await p.products({})).items[0].sync_status, "blocked");
  await refresh(db, { offers: [offer()], marketplace_id: "market-1" });
  assert.equal((await p.products({})).items[0].id, original.id);
  assert.equal((await p.products({})).items[0].sync_status, "never_synced");
  await assert.rejects(() => db.transaction(async (manager) => {
    await new Projections(manager, options).refresh({ orders: [order("rollback")], marketplace_id: "market-1" });
    throw new Error("synthetic rollback");
  }), /synthetic rollback/);
  assert.equal((await p.orders({})).count, 0);
  await Promise.all([
    refresh(db, { orders: [order("one")], offers: [offer()], marketplace_id: "market-1" }),
    refresh(db, { orders: [{ ...order("two"), marketplace_id: "market-2" }], offers: [offer("EXACT", "market-2")], marketplace_id: "market-2" }),
  ]);
  assert.equal((await p.orders({})).count, 2);
  assert.deepEqual((await p.products({})).items.map((x) => x.target_quantity), [0, 0]);
  assert.equal((await db.query("SELECT inventory_quantity FROM product_variant"))[0].inventory_quantity, 5);
});

test("debit and shortage reports remain proposals, not applied effects or live oversale incidents", async (t) => {
  const db = await database(t);
  const demand = { ...order("oversale-preview"), status: "unshipped" };
  demand.lines[0].ordered_units = 7;
  await refresh(db, { orders: [demand], offers: [offer()], marketplace_id: "market-1" });
  const p = new Projections(db.manager, options);
  const product = (await p.products({})).items[0];
  assert.equal(product.target_quantity, 0);
  assert.ok(product.blocks.some((x) => x.code === "simulated_shortage"));
  assert.equal(product.sync_status, "blocked");
  assert.equal((await p.incidents({ type: "oversale" })).count, 0);
  const line = (await p.order((await p.orders({})).items[0].id)).lines[0];
  assert.equal(line.debited_units, 0);
  assert.deepEqual(await db.query("SELECT proposed_effect,units FROM amazon_fbm_simulation"), [{ proposed_effect: "debit", units: 7 }]);
  assert.equal((await db.query("SELECT inventory_quantity FROM product_variant"))[0].inventory_quantity, 5);
});

test("a rejected order is skipped with a fixed issue while the rest of the batch is stored", async (t) => {
  const db = await database(t);
  await refresh(db, { orders: [order("changed")], marketplace_id: "market-1" });
  const malformed = order("malformed");
  malformed.lines[0].seller_sku = "";
  const changed = order("changed");
  changed.lines[0].ordered_units = 4;
  const result = await refresh(db, { orders: [malformed, changed, order("valid")], marketplace_id: "market-1" });
  assert.equal(result.rejected_orders, 2);
  assert.deepEqual(result.issues.filter((i) => i.code === "order_rejected"),
    [{ code: "order_rejected", message: "Some orders were rejected and not captured." }]);
  const p = new Projections(db.manager, options);
  const stored = (await p.orders({})).items;
  assert.deepEqual(stored.map((x) => x.amazon_order_id).sort(), ["changed", "valid"]);
  const kept = await p.order(stored.find((x) => x.amazon_order_id === "changed").id);
  assert.equal(kept.lines[0].ordered_units, 2);
});

test("an older offer observation committed later cannot overwrite a newer one", async (t) => {
  const db = await database(t);
  const observe = (observed_at, offers) => refresh(db, { offers, observed_at, marketplace_id: "market-1" });
  const stored = async () => (await new Projections(db.manager, options).products({})).items[0];
  const quantity = (observed_quantity) => [{ ...offer(), observed_quantity }];
  await observe("2026-12-03T00:00:00Z", quantity(9));
  await observe("2026-12-02T00:00:00Z", quantity(3));
  assert.equal((await stored()).observed_quantity, 9);
  assert.equal((await stored()).observed_at, "2026-12-03T00:00:00.000Z");
  await observe("2026-12-02T00:00:00Z", []);
  assert.equal((await stored()).blocks.some((x) => x.code === "offer_not_observed"), false);
  await observe("2026-12-03T00:00:00Z", quantity(8));
  assert.equal((await stored()).observed_quantity, 8);
  // A newer absence also outranks an older presence.
  await observe("2026-12-05T00:00:00Z", []);
  await observe("2026-12-04T00:00:00Z", quantity(1));
  assert.equal((await stored()).observed_quantity, 8);
  assert.ok((await stored()).blocks.some((x) => x.code === "offer_not_observed"));
});

test("the service rejects a default buffer that is not a nonnegative safe integer", () => {
  const AmazonFbm = require("..");
  const build = (default_buffer) => new AmazonFbm({ manager: {} }, { environment: "mock", seller_id: "seller-test", default_buffer });
  for (const value of [Number("abc"), -1, 1.5, "2", Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => build(value), { status: 400, code: "invalid_scope", message: /default_buffer/ });
  }
  assert.equal(build(undefined).fbmOptions.default_buffer, 0);
  assert.equal(build(3).fbmOptions.default_buffer, 3);
});

test("an open ledger oversale blocks the offer with its own review code, not a mapping review", async (t) => {
  const db = await database(t);
  const data = { id: "00000000-0000-4000-8000-000000000001", type: "oversale", status: "open", variant_id: "variant-1", seller_sku: "EXACT",
    marketplace_id: "market-1", shortage_units: 2, affected_lines: [], created_at: "2026-12-01T00:00:00Z", version: 1,
    resolved_at: null, resolved_by: null, resolution_reason: null };
  await db.query(`INSERT INTO amazon_fbm_projection(id,environment,seller_id,kind,identity,marketplace_id,data)
    VALUES($1,'mock','seller-test','incidents',$2,'market-1',$3::jsonb)`, [data.id, JSON.stringify(["oversale", "variant-1"]), JSON.stringify(data)]);
  await refresh(db, { orders: [], offers: [offer()], marketplace_id: "market-1" });
  const product = (await new Projections(db.manager, options).products({})).items[0];
  assert.deepEqual(product.blocks.map((x) => x.code), ["oversale_review_required"]);
  assert.equal(product.sync_status, "blocked");
});

test("a poll with rejected orders records issues and does not count as successful", async (t) => {
  const db = await database(t);
  const poll = async () => (await db.query("SELECT data FROM amazon_fbm_projection WHERE kind='polls'"))[0].data;
  await refresh(db, { orders: [order()], marketplace_id: "market-1" });
  const good = await poll();
  assert.deepEqual(good.issues, []);
  const malformed = order("malformed");
  malformed.lines[0].seller_sku = "";
  await new Promise((resolve) => setTimeout(resolve, 5));
  await refresh(db, { orders: [malformed], marketplace_id: "market-1" });
  assert.equal((await poll()).last_success_at, good.last_success_at);
  assert.deepEqual((await poll()).issues.map((x) => x.code), ["order_rejected"]);
  await refresh(db, { orders: [], marketplace_id: "market-1" });
  assert.ok((await poll()).last_success_at > good.last_success_at);
  assert.deepEqual((await poll()).issues, []);
});
