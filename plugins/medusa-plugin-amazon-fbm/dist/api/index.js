// Medusa v1 registerApi calls dist/api's default factory with the project root
// and mounts its router; admin_cors comes from the project's medusa-config.
const { getConfigFile } = require('medusa-core-utils');

module.exports.default = rootDirectory => {
  const { configModule } = getConfigFile(rootDirectory, 'medusa-config');
  return require('../../src/admin').createRouter({ adminCors: configModule?.projectConfig?.admin_cors });
};
