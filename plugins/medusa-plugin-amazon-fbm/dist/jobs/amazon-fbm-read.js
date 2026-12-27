Object.defineProperty(exports, "__esModule", { value: true });
// Drain explicit Admin commands only. No recurring Amazon poll or stock writes.
const { runOnce } = require("../../src/read-worker");
module.exports.config = { name: "amazon-fbm-read", schedule: "* * * * *" };
module.exports.default = async ({ container }) => runOnce(container.resolve("amazonFbmService"));
