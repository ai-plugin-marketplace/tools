import * as path from 'node:path';
import { performance } from 'node:perf_hooks';

import { discoverPhysicalPlugins, type Discovery } from './discover.js';
import {
  containsPath,
  hasErrorCode,
  inventoryAccess,
  OutputPathResolver,
  pathsOverlap,
  protectTempInputs,
  SymlinkLoopError,
  type OutputPath,
  type PathEntry,
} from './output-path.js';

export const BUNDLE_HOSTS = ['gemini', 'kiro'] as const;

export type PluginSourcePath = OutputPath & { dir: string; durationMs: number };

/** Find a source directory or a path component that an output would replace. */
export function sourceOverlap(
  sources: readonly PluginSourcePath[],
  entries: readonly PathEntry[],
  ownSource?: PathEntry,
): { source: PluginSourcePath; step?: PathEntry } | undefined {
  for (const source of sources) {
    if (ownSource?.identity === source.destination.identity) continue;
    if (entries.some((entry) => pathsOverlap(source.destination, entry))) return { source };
    const step = [...source.links, ...source.ascendedDirectories].find((step) =>
      entries.some((entry) => containsPath(entry, step)),
    );
    if (step !== undefined) return { source, step };
  }
  return undefined;
}

export function inventoryOutputPaths({ pluginDirs, pluginsRoot, distDir }: Discovery): {
  sources: PluginSourcePath[];
  bundles: ReadonlyMap<string, OutputPath>;
} {
  const paths = new OutputPathResolver();
  const candidates = pluginsRoot === undefined ? [] : discoverPhysicalPlugins(pluginsRoot);
  const sources = [...new Set([...pluginDirs, ...candidates])].map((dir) => {
    const start = performance.now();
    const location = inventoryAccess(dir, () => paths.locate(dir));
    return { ...location, dir, durationMs: performance.now() - start };
  });
  protectTempInputs(sources.map(({ destination }) => destination));
  const bundles = new Map<string, OutputPath>();
  for (const target of BUNDLE_HOSTS) {
    const host = path.join(distDir, target);
    for (const { dir } of sources) {
      const candidate = path.join(host, path.basename(dir));
      try {
        bundles.set(
          candidate,
          inventoryAccess(candidate, () => paths.locate(candidate)),
        );
      } catch (error) {
        if (
          !(error instanceof SymlinkLoopError) &&
          !hasErrorCode(error, 'ENOTDIR', 'ENOENT', 'ELOOP')
        )
          throw error;
      }
    }
  }
  return { sources, bundles };
}
