const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { DataSource } = require("typeorm");
const postgres = require("./postgres");

const options = { environment: "mock", seller_id: "seller-test", warehouse_id: "warehouse-1", mode: "active" };
const migrations = ["1760000000000-amazon-fbm-foundation", "1760000001000-amazon-fbm-projections", "1760000003000-amazon-fbm-ledger"]
  .map((name) => path.resolve(__dirname, `../dist/migrations/${name}.js`));

async function setup(t, stock = 5) {
  const pg = postgres(t);
  const config = { ...pg.options, migrations };
  const h = { db: await new DataSource(config).initialize() };
  t.after(() => h.db.destroy());
  await h.db.runMigrations();
  await h.db.query(`CREATE TABLE product_variant (id text PRIMARY KEY, sku text, inventory_quantity integer NOT NULL, deleted_at timestamptz)`);
  await h.db.query(`INSERT INTO product_variant VALUES ('variant-1','EXACT',$1,NULL)`, [stock]);
  const { Ledger } = require("../src/ledger");
  h.ledger = new Ledger(h.db.manager, options);
  h.apply = (input, ledger = h.ledger) => h.db.transaction((manager) => ledger.apply(manager, input));
  h.stock = async () => (await h.db.query("SELECT inventory_quantity AS q FROM product_variant WHERE id='variant-1'"))[0].q;
  h.moves = (id = "line-1") => h.ledger.movements(h.db.manager, id);
  h.line = async (id = "line-1") => (await h.db.query(
    "SELECT held_units,debited_units,shortage_units FROM amazon_fbm_ledger_line WHERE line_id=$1", [id]))[0];
  h.incidents = async () => (await h.db.query("SELECT identity,marketplace_id,data FROM amazon_fbm_projection WHERE kind='incidents' ORDER BY identity"));
  h.restart = async () => {
    await h.db.destroy();
    h.db = await new DataSource(config).initialize();
    h.ledger = new Ledger(h.db.manager, options);
  };
  return h;
}

const line = (order_status, revision, extra = {}) => ({
  order_id: "order-1", line_id: "line-1", variant_id: "variant-1", marketplace_id: "market-1", seller_sku: "EXACT",
  order_status, ordered_units: 2, shipped_units: 0, confirmed_canceled_units: 0,
  source_revision: `2026-12-0${revision}T00:00:00Z`, job_id: "job-1", ...extra,
});
const units = (m) => [m.sequence, m.held_units, m.debited_units, m.released_units, m.reason];

test("hold, confirm and ship consume stock exactly once", async (t) => {
  const h = await setup(t);
  assert.deepEqual(await h.apply(line("pending", 1)), { status: "applied", changed_variant_ids: ["variant-1"], shortage_units: 0 });
  assert.equal(await h.stock(), 3);
  assert.deepEqual(await h.line(), { held_units: 2, debited_units: 0, shortage_units: 0 });
  assert.deepEqual(await h.apply(line("unshipped", 2)), { status: "applied", changed_variant_ids: [], shortage_units: 0 });
  assert.equal(await h.stock(), 3);
  assert.deepEqual(await h.line(), { held_units: 0, debited_units: 2, shortage_units: 0 });
  assert.equal((await h.apply(line("shipped", 3, { shipped_units: 2 }))).status, "unchanged");
  assert.equal(await h.stock(), 3);
  const moves = await h.moves();
  assert.deepEqual(moves.map(units), [[1, 2, 0, 0, "hold"], [2, 0, 2, 0, "convert_hold"]]);
  const { id, created_at, ...first } = moves[0];
  assert.ok(id && /Z$/.test(created_at));
  assert.deepEqual(first, { line_id: "line-1", variant_id: "variant-1", warehouse_id: "warehouse-1", sequence: 1,
    held_units: 2, debited_units: 0, released_units: 0, reason: "hold", source_revision: "2026-12-01T00:00:00.000Z", job_id: "job-1" });
  assert.deepEqual(await h.incidents(), []);
});

test("confirmed cancellation releases applied unshipped units only, once", async (t) => {
  const h = await setup(t);
  await h.apply(line("pending", 1));
  const canceled = line("canceled", 2, { confirmed_canceled_units: 2 });
  assert.deepEqual(await h.apply(canceled), { status: "applied", changed_variant_ids: ["variant-1"], shortage_units: 0 });
  assert.equal((await h.apply(canceled)).status, "unchanged");
  assert.equal((await h.apply({ ...canceled, source_revision: "2026-12-03T00:00:00Z" })).status, "unchanged");
  assert.equal(await h.stock(), 5);
  assert.deepEqual(await h.line(), { held_units: 0, debited_units: 0, shortage_units: 0 });
  assert.deepEqual((await h.moves()).map(units), [[1, 2, 0, 0, "hold"], [2, 0, 0, 2, "cancel_release"]]);

  // Debit first seen without a hold; canceling after partial shipment never restores shipped units.
  const second = { line_id: "line-2", ordered_units: 3 };
  await h.apply(line("unshipped", 1, second));
  assert.equal(await h.stock(), 2);
  await h.apply(line("partially_shipped", 2, { ...second, shipped_units: 1 }));
  await h.apply(line("canceled", 3, { ...second, shipped_units: 1, confirmed_canceled_units: 2 }));
  assert.equal(await h.stock(), 4);
  assert.deepEqual(await h.line("line-2"), { held_units: 0, debited_units: 1, shortage_units: 0 });
  assert.deepEqual((await h.moves("line-2")).map(units), [[1, 0, 3, 0, "debit"], [2, 0, 0, 2, "cancel_release"]]);

  // Nothing applied means nothing restored.
  assert.equal((await h.apply(line("canceled", 1, { line_id: "line-3" }))).status, "unchanged");
  assert.equal(await h.stock(), 4);
});

test("retry after commit, restart or rollback has a single effect", async (t) => {
  const h = await setup(t);
  await assert.rejects(h.db.transaction(async (manager) => {
    await h.ledger.apply(manager, line("pending", 1));
    throw new Error("crash before commit");
  }), /crash before commit/);
  assert.equal(await h.stock(), 5);
  assert.deepEqual(await h.moves(), []);
  await h.apply(line("pending", 1));
  await h.restart();
  assert.equal((await h.apply(line("pending", 1))).status, "unchanged");
  assert.equal(await h.stock(), 3);
  assert.equal((await h.moves()).length, 1);
  await h.apply(line("unshipped", 2));
  await h.restart();
  assert.equal((await h.apply(line("unshipped", 2))).status, "unchanged");
  assert.equal(await h.stock(), 3);
  assert.equal((await h.moves()).length, 2);
});

test("stale snapshots are ignored and conflicting equal revisions or remapping rejected", async (t) => {
  const h = await setup(t);
  await h.apply(line("unshipped", 3));
  assert.deepEqual(await h.apply(line("canceled", 2)), { status: "stale", changed_variant_ids: [], shortage_units: 0 });
  await assert.rejects(h.apply(line("canceled", 3)), { status: 409, code: "source_revision_conflict" });
  // A shrinking order without a confirmed cancellation is not a release.
  await assert.rejects(h.apply(line("unshipped", 4, { ordered_units: 1 })), { status: 409, code: "allocation_review_required" });
  await assert.rejects(h.apply(line("unshipped", 4, { variant_id: "variant-2" })), { status: 409, code: "variant_conflict" });
  await assert.rejects(h.apply(line("unshipped", 4, { line_id: "line-2", variant_id: "missing" })), { status: 409, code: "variant_not_found" });
  assert.equal(await h.stock(), 3);
  assert.equal((await h.moves()).length, 1);
});

test("exact sellout creates no incident; oversale consumes to zero and opens one incident per variant", async (t) => {
  const h = await setup(t);
  await h.apply(line("unshipped", 1, { ordered_units: 5 }));
  assert.equal(await h.stock(), 0);
  assert.deepEqual(await h.incidents(), []);
  assert.equal(await h.ledger.blocked(h.db.manager, "variant-1"), false);
  await h.apply(line("canceled", 2, { ordered_units: 5, confirmed_canceled_units: 5 }));

  const big = { line_id: "line-2", ordered_units: 7 };
  assert.deepEqual(await h.apply(line("pending", 1, big)), { status: "applied", changed_variant_ids: ["variant-1"], shortage_units: 2 });
  assert.equal(await h.stock(), 0);
  assert.deepEqual(await h.line("line-2"), { held_units: 5, debited_units: 0, shortage_units: 2 });
  assert.equal(await h.ledger.blocked(h.db.manager, "variant-1"), true);
  let [incident, ...rest] = await h.incidents();
  assert.equal(rest.length, 0);
  assert.equal(incident.identity, JSON.stringify(["oversale", "variant-1"]));
  assert.equal(incident.marketplace_id, "market-1");
  const { id, created_at, ...data } = incident.data;
  assert.ok(id && /Z$/.test(created_at));
  assert.deepEqual(data, { type: "oversale", status: "open", variant_id: "variant-1", seller_sku: "EXACT", marketplace_id: "market-1",
    shortage_units: 2, affected_lines: [{ order_id: "order-1", line_id: "line-2", outstanding_units: 7, shortage_units: 2 }],
    version: 1, resolved_at: null, resolved_by: null, resolution_reason: null });

  // Replenishment neither compensates the shortage nor clears the block; no retry of the deficit.
  await h.db.query("UPDATE product_variant SET inventory_quantity=10");
  assert.equal((await h.apply(line("unshipped", 2, big))).status, "applied");
  assert.equal((await h.apply(line("shipped", 3, { ...big, shipped_units: 7 }))).status, "unchanged");
  assert.equal(await h.stock(), 10);
  assert.deepEqual(await h.line("line-2"), { held_units: 0, debited_units: 5, shortage_units: 2 });
  assert.equal(await h.ledger.blocked(h.db.manager, "variant-1"), true);

  // A second market reuses the same incident.
  await h.apply(line("unshipped", 1, { order_id: "order-2", line_id: "line-3", ordered_units: 11, marketplace_id: "market-2" }));
  [incident, ...rest] = await h.incidents();
  assert.equal(rest.length, 0);
  assert.equal(incident.data.id, id);
  assert.equal(incident.data.marketplace_id, "market-1");
  assert.equal(incident.data.shortage_units, 3);
  assert.equal(incident.data.version, 2);
  assert.deepEqual(incident.data.affected_lines[1], { order_id: "order-2", line_id: "line-3", outstanding_units: 11, shortage_units: 1 });
});

test("cancellation reduces shortage before restoring consumed stock; incident stays open", async (t) => {
  const h = await setup(t);
  await h.apply(line("pending", 1, { ordered_units: 7 }));
  assert.deepEqual(await h.apply(line("pending", 2, { ordered_units: 7, confirmed_canceled_units: 1 })),
    { status: "applied", changed_variant_ids: ["variant-1"], shortage_units: 1 });
  assert.equal(await h.stock(), 0);
  await h.apply(line("canceled", 3, { ordered_units: 7, confirmed_canceled_units: 7 }));
  assert.equal(await h.stock(), 5);
  assert.deepEqual(await h.line(), { held_units: 0, debited_units: 0, shortage_units: 0 });
  assert.deepEqual((await h.moves()).map(units),
    [[1, 5, 0, 0, "hold"], [2, 0, 0, 0, "shortage_reduced"], [3, 0, 0, 5, "cancel_release"]]);
  const [{ data }] = await h.incidents();
  assert.equal(data.status, "open");
  assert.equal(data.shortage_units, 0);
  assert.deepEqual(data.affected_lines, [{ order_id: "order-1", line_id: "line-1", outstanding_units: 0, shortage_units: 0 }]);
});

test("a new oversale after resolution opens a new incident and keeps the resolved one", async (t) => {
  const h = await setup(t);
  await h.apply(line("unshipped", 1, { ordered_units: 6 }));
  await h.db.query(`UPDATE amazon_fbm_projection SET data=jsonb_set(data,'{status}','"resolved"')`);
  assert.equal(await h.ledger.blocked(h.db.manager, "variant-1"), false);
  await h.apply(line("unshipped", 1, { line_id: "line-2" }));
  const incidents = (await h.incidents()).map((r) => [r.data.status, r.data.shortage_units]);
  assert.deepEqual(incidents.sort(), [["open", 2], ["resolved", 1]]);
  assert.equal(await h.ledger.blocked(h.db.manager, "variant-1"), true);
});

// Both transactions are open before either writes.
const barrier = (parties) => { let release; const all = new Promise((r) => { release = r; });
  return () => { if (--parties === 0) release(); return all; }; };

test("concurrent applies of the same transition produce one effect", async (t) => {
  const h = await setup(t);
  const fence = barrier(2);
  const results = await Promise.all([1, 2].map(() => h.apply(line("pending", 1, { fence }))));
  assert.deepEqual(results.map((r) => r.status).sort(), ["applied", "unchanged"]);
  assert.equal(await h.stock(), 3);
  assert.equal((await h.moves()).length, 1);
});

test("concurrent lines on one variant never oversell stock below zero", async (t) => {
  const h = await setup(t);
  const fence = barrier(2);
  const results = await Promise.all(["line-1", "line-2"].map((line_id) =>
    h.apply(line("unshipped", 1, { line_id, ordered_units: 3, fence }))));
  assert.equal(await h.stock(), 0);
  assert.equal(results.reduce((n, r) => n + r.shortage_units, 0), 1);
  const lines = [await h.line("line-1"), await h.line("line-2")];
  assert.equal(lines.reduce((n, l) => n + l.debited_units, 0), 5);
  const incidents = await h.incidents();
  assert.equal(incidents.length, 1);
  assert.equal(incidents[0].data.shortage_units, 1);
});

test("dry-run, fence, missing transaction and invalid input write nothing", async (t) => {
  const h = await setup(t);
  const { Ledger } = require("../src/ledger");
  for (const mode of ["dry-run", undefined]) {
    await assert.rejects(h.apply(line("pending", 1), new Ledger(h.db.manager, { ...options, mode })), { status: 409, code: "dry_run" });
  }
  await assert.rejects(h.apply(line("pending", 1, { fence: async () => { throw new Error("lease_lost"); } })), /lease_lost/);
  await assert.rejects(h.ledger.apply(h.db.manager, line("pending", 1)), { status: 500, code: "transaction_required" });
  for (const bad of [{ order_status: "returned" }, { order_status: "unknown" }, { ordered_units: null }, { shipped_units: -1 },
    { confirmed_canceled_units: 3 }, { source_revision: "yesterday" }, { line_id: "" }, { order_id: undefined }]) {
    await assert.rejects(h.apply(line("pending", 1, bad)), { status: 400 });
  }
  for (const bad of [{ environment: "prod" }, { seller_id: "" }, { warehouse_id: undefined }, { mode: "live" }]) {
    assert.throws(() => new Ledger(h.db.manager, { ...options, ...bad }), { status: 400, code: "invalid_scope" });
  }
  assert.equal(await h.stock(), 5);
  for (const table of ["amazon_fbm_ledger_line", "amazon_fbm_movement", "amazon_fbm_projection"]) {
    assert.equal((await h.db.query(`SELECT count(*)::int AS n FROM ${table}`))[0].n, 0, table);
  }
});

test("migration down removes only the ledger tables", async (t) => {
  const h = await setup(t);
  await h.db.undoLastMigration();
  const rows = await h.db.query(`SELECT tablename FROM pg_tables WHERE tablename LIKE 'amazon_fbm_%' ORDER BY 1`);
  const names = rows.map((r) => r.tablename);
  assert.equal(names.includes("amazon_fbm_ledger_line") || names.includes("amazon_fbm_movement"), false);
  assert.equal(names.includes("amazon_fbm_projection"), true);
});

test("manually accounted units are recorded once without stock change; later transitions apply only the outstanding units", async (t) => {
  const h = await setup(t);
  const account = (input) => h.db.transaction((manager) => h.ledger.account(manager, input));
  const decision = { order_id: "order-1", line_id: "line-1", variant_id: "variant-1", units: 1, job_id: "job-r" };
  await account(decision);
  assert.equal(await h.stock(), 5);
  assert.deepEqual(await h.line(), { held_units: 0, debited_units: 1, shortage_units: 0 });
  await assert.rejects(account(decision), { status: 409, code: "line_already_applied" });
  await h.apply(line("unshipped", 1));
  assert.equal(await h.stock(), 4);
  assert.deepEqual((await h.moves()).map(units), [[1, 0, 1, 0, "already_accounted"], [2, 0, 1, 0, "debit"]]);
  await assert.rejects(account({ ...decision, line_id: "line-2", variant_id: "missing" }), { status: 409, code: "variant_not_found" });
  await assert.rejects(account({ ...decision, units: -1 }), { status: 400 });
  await assert.rejects(h.db.transaction((manager) => new (require("../src/ledger").Ledger)(h.db.manager, { ...options, mode: "dry-run" })
    .account(manager, { ...decision, line_id: "line-3" })), { status: 409, code: "dry_run" });
});

test("shipped plus confirmed canceled units above ordered requires review and never increases stock", async (t) => {
  const h = await setup(t, 10);
  await h.apply(line("unshipped", 1, { ordered_units: 5 }));
  assert.equal(await h.stock(), 5);
  await assert.rejects(h.apply(line("partially_shipped", 2, { ordered_units: 5, shipped_units: 3, confirmed_canceled_units: 3 })),
    { status: 409, code: "allocation_review_required" });
  assert.equal(await h.stock(), 5);
  assert.equal((await h.moves()).length, 1);
});
