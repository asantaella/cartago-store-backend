const { mkdtempSync, writeFileSync, existsSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

// Own cluster, explicit identity, Unix socket only: never inspect DATABASE_URL or PG*.
module.exports = function isolatedPostgres(t) {
  const scratch = mkdtempSync(path.join(tmpdir(), "fbm-pg-"));
  const bin = process.env.FBM_TEST_PG_BIN || "/usr/lib/postgresql/18/bin";
  const env = { PATH: process.env.PATH, LANG: "C", HOME: scratch };
  const run = (command, args) => execFileSync(path.join(bin, command), args, {
    env, stdio: "pipe", timeout: 90000,
  });
  run("initdb", ["-D", `${scratch}/data`, "-U", "fbm_test", "-A", "trust", "--no-locale"]);
  t.after(() => {
    if (existsSync(`${scratch}/data/postmaster.pid`)) {
      run("pg_ctl", ["-D", `${scratch}/data`, "-m", "immediate", "-w", "stop"]);
    }
    t.diagnostic(`Stopped cluster scratch (parent may remove): ${scratch}`);
  });
  run("pg_ctl", ["-D", `${scratch}/data`, "-l", `${scratch}/postgres.log`, "-o",
    `-h '' -k ${scratch} -p 5432 -F`, "-w", "start"]);
  writeFileSync(`${scratch}/medusa-config.js`, `module.exports = {plugins: [{resolve: ${JSON.stringify(path.resolve(__dirname, ".."))}}]};`);
  return { scratch, options: { type: "postgres", host: scratch, port: 5432,
    username: "fbm_test", database: "postgres" } };
};
