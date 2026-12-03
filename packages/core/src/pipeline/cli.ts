import { runBuild } from './build.js';
import { findNamedPlugin } from './find-named-plugin.js';
import { validatePath } from './operations.js';
import { runAddTarget, runCheckSupport } from './scaffold.js';
import type { BuildOptions, TargetId } from './types.js';

type SelectPlugin = (path: string) => void;

function findPlugin(argument: string, select: SelectPlugin) {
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

export function buildForCli(argument: string, opts: BuildOptions, select: SelectPlugin) {
  return runBuild(argument, opts, () => findPlugin(argument, select));
}

export function validateAfterBuild(pluginPath: string) {
  return validatePath(pluginPath, { skipPublishedSurfaceBoundary: true });
}

export function checkSupportForCli(pluginDir: string, argument: string) {
  return runCheckSupport(pluginDir, () => findNamedPlugin(argument));
}

export function addTargetForCli(
  pluginDir: string,
  target: TargetId,
  argument: string,
  select: SelectPlugin,
) {
  return runAddTarget(pluginDir, target, () => findPlugin(argument, select));
}
