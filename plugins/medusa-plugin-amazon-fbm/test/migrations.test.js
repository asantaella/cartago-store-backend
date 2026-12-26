const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { DataSource } = require('typeorm');
const postgres = require('./postgres');

const dir = path.resolve(__dirname, '../dist/migrations');
const column = async db => (await db.query(`SELECT 1 FROM information_schema.columns
  WHERE table_name='amazon_fbm_publication' AND column_name='observations'`)).length === 1;

// A database that applied the publication migration before observations existed
// must still receive the column from a later migration.
test('a database migrated through 1760000006000 gains publication observations', async t => {
  const pg = postgres(t);
  const early = await new DataSource({ ...pg.options, migrations: [`${dir}/176000000[0-6]000-*.js`] }).initialize();
  t.after(() => early.destroy());
  await early.runMigrations();
  assert.equal(await column(early), false, 'the publication migration was edited in place');
  const all = await new DataSource({ ...pg.options, migrations: [`${dir}/*.js`] }).initialize();
  t.after(() => all.destroy());
  await all.runMigrations();
  assert.equal(await column(all), true);
  await all.undoLastMigration();
  assert.equal(await column(all), false);
});
