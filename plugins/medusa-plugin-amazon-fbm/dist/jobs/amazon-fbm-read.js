Object.defineProperty(exports, "__esModule", { value: true });
// Drains queued commands, a bounded number per tick.
const { runOnce } = require("../../src/read-worker");
module.exports.config = { name: "amazon-fbm-read", schedule: "* * * * *" };
module.exports.default = async ({ container }) => {
  const service = container.resolve("amazonFbmService");
  const seen = new Set();
  for (let count = 0; count < 10; count++) {
    const result = await runOnce(service);
    // A job handed back to the queue waits for the next tick.
    if (!result || seen.has(result.id)) return;
    seen.add(result.id);
  }
};
