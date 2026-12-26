Object.defineProperty(exports, "__esModule", { value: true });
// Enqueues due order polls and reconciliations only while automation is enabled.
const { enqueueDue } = require("../../src/settings");
module.exports.config = { name: "amazon-fbm-schedule", schedule: "* * * * *" };
module.exports.default = async ({ container }) => enqueueDue(container.resolve("amazonFbmService"));
