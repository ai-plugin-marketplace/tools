import { createRequire } from 'node:module';
import { runBuild } from './build.js';
import { findNamedPlugin } from './find-named-plugin.js';
import { runAddTarget, runCheckSupport } from './scaffold.js';
import type { BuildOptions, TargetId } from './types.js';
import { runValidate } from './validate.js';

function trackSelection(argument: unknown, select: (path: string) => void) {
  const lookup = findNamedPlugin(argument);
  if (typeof lookup === 'string') {
    select(lookup);
    return lookup;
  }
  return lookup?.then((selected) => {
    if (selected !== undefined) select(selected);
    return selected;
  });
}

function buildForCli(targetPath: string, opts: BuildOptions, select: (path: string) => void) {
  return runBuild(targetPath, opts, (argument) => trackSelection(argument, select));
}

function checkSupportForCli(pluginDir: string, argument: string) {
  return runCheckSupport(pluginDir, () => findNamedPlugin(argument));
}

function addTargetForCli(
  pluginDir: string,
  target: TargetId,
  argument: string,
  select: (path: string) => void,
) {
  return runAddTarget(pluginDir, target, () => trackSelection(argument, select));
}

function validateBuiltPath(targetPath: string) {
  return runValidate(targetPath, {
    skipPublishedSurfaceBoundary: true,
    ci: Boolean(process.env['CI']),
  });
}

const require = createRequire(import.meta.url);
const cliBridge = require('./cli-bridge.cjs') as typeof import('./cli-bridge.cjs');
cliBridge.registerCliOperations({
  buildForCli,
  checkSupportForCli,
  addTargetForCli,
  validateBuiltPath,
});
