/* global module */

/**
 * @typedef {import('./types.js').BuildOptions} BuildOptions
 * @typedef {import('./types.js').TargetId} TargetId
 * @typedef {(path: string) => void} SelectPlugin
 * @typedef {object} CliOperations
 * @property {(path: string, opts: BuildOptions, select: SelectPlugin) => Promise<import('./types.js').BuildResult[]>} buildForCli
 * @property {(path: string, argument: string) => Promise<import('./types.js').SupportReport>} checkSupportForCli
 * @property {(path: string, target: TargetId, argument: string, select: SelectPlugin) => Promise<import('./types.js').AddTargetOutcome>} addTargetForCli
 * @property {(path: string) => Promise<import('./types.js').ValidationResult>} validateBuiltPath
 */

/** @type {CliOperations} */
let cliOperations;

/** @param {CliOperations} operations */
function registerCliOperations(operations) {
  cliOperations = operations;
}

function getCliOperations() {
  return cliOperations;
}

module.exports = { registerCliOperations, getCliOperations };
