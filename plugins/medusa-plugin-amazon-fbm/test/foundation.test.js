const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { DataSource } = require("typeorm");
const isolatedPostgres = require("./postgres");
const AmazonFbm = require("..");

async function database(t) {
  const pg = isolatedPostgres(t);
  const db = await new DataSource({ ...pg.options, migrations: [
    path.resolve(__dirname, "../dist/migrations/*.js"),
  ] }).initialize();
  t.after(() => db.destroy());
  await db.runMigrations();
  return db;
}
const options = { environment: "mock", seller_id: "seller-test" };
const admin = { id: "admin-test" };

test("explicit grants deny by default and isolate seller, environment and personal access", async (t) => {
  const db = await database(t);
  const service = new AmazonFbm({ manager: db.manager }, options);
  await assert.rejects(() => service.authorize(null, ["amazon_fbm.read"]), { status: 401 });
  await assert.rejects(() => service.authorize(admin, ["amazon_fbm.manage"]), { status: 403 });
  await db.query(`INSERT INTO amazon_fbm_grant VALUES ('mock','seller-test','admin-test','amazon_fbm.manage')`);
  assert.equal(await service.authorize(admin, ["amazon_fbm.manage"]), true);
  await assert.rejects(() => service.authorize(admin, ["amazon_fbm.read", "amazon_fbm.pii"]), { status: 403 });
  for (const scope of [{ ...options, seller_id: "other" }, { ...options, environment: "live" }]) {
    await assert.rejects(() => new AmazonFbm({ manager: db.manager }, scope).authorize(admin, ["amazon_fbm.manage"]), { status: 403 });
  }
  await db.query(`INSERT INTO amazon_fbm_grant VALUES ('mock','seller-test','admin-test','amazon_fbm.read'), ('mock','seller-test','admin-test','amazon_fbm.pii')`);
  assert.equal(await service.authorize(admin, ["amazon_fbm.read", "amazon_fbm.pii"]), true);
});

test("durable jobs deduplicate commands and fence concurrent and expired owners", async (t) => {
  const db = await database(t);
  const a = new AmazonFbm({ manager: db.manager }, options);
  const b = new AmazonFbm({ manager: db.manager }, options);
  await db.query(`INSERT INTO amazon_fbm_grant VALUES ('mock','seller-test','admin-test','amazon_fbm.manage'), ('mock','seller-test','admin-test','amazon_fbm.read')`);
  const command = { kind: "orders", marketplace_id: "market-1" };
  await assert.rejects(() => a.enqueueJob({ id: "unknown" }, command, "key-1"), { status: 403 });
  const [first, repeated] = await Promise.all([
    a.enqueueJob(admin, command, "key-1"), b.enqueueJob(admin, command, "key-1"),
  ]);
  assert.equal(first.id, repeated.id);
  assert.equal(first.status, "pending");
  await assert.rejects(() => a.enqueueJob(admin, { kind: "stock" }, "key-1"), { status: 409 });
  await assert.rejects(() => a.enqueueJob(admin, { ...command, marketplace_id: "market-2" }, "key-1"), { status: 409 });
  const [claimedA, claimedB] = await Promise.all([a.claimJob("worker-a", 60), b.claimJob("worker-b", 60)]);
  assert.equal([claimedA, claimedB].filter(Boolean).length, 1);
  const claim = claimedA || claimedB;
  assert.equal(claim.id, first.id);
  assert.equal(claim.attempts, 1);
  const unrelated = new AmazonFbm({ manager: db.manager }, { ...options, seller_id: "other" });
  assert.equal(await unrelated.claimJob("worker-other", 60), null);
  assert.equal(await unrelated.finishJob(claim.id, claim.lease_token), false);
  const live = new AmazonFbm({ manager: db.manager }, { ...options, environment: "live" });
  assert.equal(await live.claimJob("worker-live", 60), null);
  assert.equal(await live.finishJob(claim.id, claim.lease_token), false);
  assert.equal(await b.finishJob(claim.id, "00000000-0000-0000-0000-000000000000"), false);
  assert.equal(await a.renewJob(claim.id, claim.lease_token, 60), true);
  assert.equal(await b.claimJob("worker-c", 60), null);
  // Simulate process downtime using an expired database lease, not a local clock.
  await db.query("UPDATE amazon_fbm_job SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE id = $1", [claim.id]);
  assert.equal(await a.renewJob(claim.id, claim.lease_token, 60), false);
  const restarted = new AmazonFbm({ manager: db.manager }, options);
  const recovered = await restarted.claimJob("worker-restarted", 60);
  assert.equal(recovered.id, first.id);
  assert.equal(recovered.attempts, 2);
  assert.notEqual(recovered.lease_token, claim.lease_token);
  assert.equal(await a.finishJob(claim.id, claim.lease_token), false);
  assert.equal(await restarted.finishJob(recovered.id, recovered.lease_token), true);
  assert.equal((await a.getJob(admin, first.id)).status, "completed");
  assert.equal(await a.claimJob("worker-last", 60), null);
  let rolledBackId;
  await assert.rejects(() => db.transaction(async (manager) => {
    rolledBackId = (await a.withTransaction(manager).enqueueJob(admin, command, "rollback-key")).id;
    throw new Error("synthetic rollback");
  }), /synthetic rollback/);
  await assert.rejects(() => a.getJob(admin, rolledBackId), { status: 404 });
});

for (const operation of ["finishJob", "renewJob"]) {
  test(`${operation} rejects a lease that expires while waiting for its row lock`, async (t) => {
    const db = await database(t);
    const a = new AmazonFbm({ manager: db.manager }, options);
    await db.query(`INSERT INTO amazon_fbm_grant VALUES ('mock','seller-test','admin-test','amazon_fbm.manage')`);
    await a.enqueueJob(admin, { kind: "orders" }, "blocked-key");
    const job = await a.claimJob("worker", 1);
    const hold = db.createQueryRunner();
    await hold.startTransaction();
    let waiting;
    try {
      await hold.query("SELECT id FROM amazon_fbm_job WHERE id=$1 FOR UPDATE", [job.id]);
      waiting = a[operation](job.id, job.lease_token);
      await hold.query("SELECT pg_sleep(1.2)");
    } finally {
      await hold.rollbackTransaction();
      await hold.release();
    }
    assert.equal(await waiting, false);
    assert.equal((await a.claimJob("recovery")).id, job.id);
  });
}

test("getJob returns a controlled validation error for malformed job IDs", async (t) => {
  const db = await database(t);
  const a = new AmazonFbm({ manager: db.manager }, options);
  await db.query(`INSERT INTO amazon_fbm_grant VALUES ('mock','seller-test','admin-test','amazon_fbm.read')`);
  for (const id of ["job-1", undefined, null, 123]) {
    await assert.rejects(() => a.getJob(admin, id), { status: 400, code: "invalid_job_id", message: "invalid_job_id" });
  }
});
