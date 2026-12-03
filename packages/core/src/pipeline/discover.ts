/**
 * Plugin discovery: resolve a `targetPath` (plugin dir or repo root) to the list of plugin
 * directories to operate on plus the dist output root. Shared by the build (§5.2) and
 * validate (§5.3) orchestrators so they detect topology identically.
 *
 * Detection rules (§8.1 "Why one build signature"):
 * - **Repo root** — `targetPath` contains the configured plugins root (default `plugins/`), or an
 *   `aipm.repo.ts`. Every immediate subdirectory of the plugins root that either contains an
 *   `aipm.config.ts` OR is otherwise **plugin-shaped** (see {@link isPluginShaped}) is a plugin;
 *   generated bundles sit at the configured dist root (default `<root>/dist`). A plugin-shaped
 *   subdirectory missing `aipm.config.ts` is deliberately still included — see below — so it is
 *   never silently dropped from discovery (#91). A subdirectory with NEITHER a config NOR any
 *   plugin-shape marker is not a plugin at all and stays excluded (unchanged non-goal).
 * - **Single plugin** — otherwise `targetPath` is treated as a single plugin directory. The repo
 *   root is the plugin's grandparent (`repoRoot = dirname(dirname(pluginDir))`) and the dist root
 *   is resolved from that repo root's config. A missing `aipm.config.ts` is **not** a discovery
 *   error: it is deferred to the config loader so the validate orchestrator can report it as an
 *   `envelope-invalid` finding (§10.1 step 1) and the build orchestrator can throw a descriptive
 *   error.
 *
 * **Plugin-shaped-but-configless directories (#91).** Before this fix, a `plugins/*` subdirectory
 * that carried target manifests and/or skills but no `aipm.config.ts` was filtered out of
 * `pluginDirs` entirely — `aipm validate`/`aipm build` never saw it, so both silently reported
 * success (`validate` green, `build` "Built 0 plugin(s)") even though the directory was a broken,
 * unbuildable plugin. Now such a directory is included in `pluginDirs` like any other candidate;
 * the deferred-to-the-loader missing-config handling above then reports it exactly like a
 * single-plugin target missing its config would: `envelope-invalid` from validate, a thrown
 * `ConfigLoadError` from build.
 *
 * Repo-root detection is tried first so a real repo root is never misread as a single plugin.
 *
 * The plugins root and dist root are read from an optional `aipm.repo.ts` at the repo root
 * (embedded-marketplace support). Absent that file, they default to `plugins/` and `dist/`, so a
 * repo with no repo config behaves exactly as before.
 *
 * @see docs/specs/architecture.md §8.1, §3.2 (repository topology), §10.1 (validation order)
 */

import * as path from 'node:path';

import type { ValidatedPluginConfig } from '../config.js';
import { loadPluginConfig } from './load-config.js';
import type { InvocationRepositoryFs } from './repository-fs.js';

export { discoverRepositoryPlugins as discoverPlugins } from './repository-fs.js';

export interface Discovery {
  readonly repoRoot: string;
  readonly distDir: string;
  readonly pluginDirs: readonly string[];
}

export interface RegistryPluginInfo {
  readonly name: string;
  readonly source: string;
  readonly config: ValidatedPluginConfig;
}

export type RegistryPlugins = readonly RegistryPluginInfo[];

export async function loadRegistryPlugins(
  discovery: Discovery,
  repoRoot: string,
  fs: InvocationRepositoryFs,
): Promise<RegistryPlugins> {
  const plugins: RegistryPluginInfo[] = [];
  for (const dir of discovery.pluginDirs) {
    plugins.push({
      name: path.basename(dir),
      source: './' + path.relative(repoRoot, dir).split(path.sep).join('/'),
      config: await loadPluginConfig(dir, fs),
    });
  }
  return plugins;
}
