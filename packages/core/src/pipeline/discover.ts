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

import * as fs from 'node:fs';
import * as path from 'node:path';

import { AIPM_CONFIG_FILENAME, hasRepoConfig, loadRepoConfig } from './load-config.js';
import { hasErrorCode, inventoryAccess } from './output-path.js';

/** Result of resolving a `targetPath` to concrete plugin directories and a dist root. */
export interface Discovery {
  /** Absolute repo root (where the configured plugins/dist roots live). */
  repoRoot: string;
  /** Absolute dist output directory (the configured dist root under the repo root). */
  distDir: string;
  /** Absolute plugin directories to operate on (length 1 for single-plugin input). */
  pluginDirs: string[];
  pluginsRoot?: string;
}

/** True iff `dir` contains an `aipm.config.ts`. */
function hasConfig(dir: string): boolean {
  return fs.existsSync(path.join(dir, AIPM_CONFIG_FILENAME));
}

/** True iff `dir` exists and is a directory. */
function isDirectory(dir: string): boolean {
  return fs.existsSync(dir) && fs.statSync(dir).isDirectory();
}

/**
 * Target-manifest markers whose presence identifies a directory as plugin-shaped even without
 * `aipm.config.ts`. One entry per target's minimum-required manifest — mirrors `validate.ts`'s
 * `TARGET_MIN_REQUIRED` (§10.1). Intentionally kept as an independent list here rather than
 * imported from `validate.ts`, which itself imports `discoverPlugins` from this module — importing
 * back would create a module cycle. `vercel` has no manifest of its own (its shape marker is a
 * skill; see {@link hasSkills}), so it is not listed here.
 */
const PLUGIN_SHAPE_MANIFESTS = [
  '.claude-plugin/plugin.json',
  '.codex-plugin/plugin.json',
  '.cursor-plugin/plugin.json',
  'gemini-extension.json',
  'POWER.md',
  'plugin.json',
  // Pre-1.0 Open Plugins manifest. It no longer satisfies validation, but a directory carrying
  // only it is still a plugin missing its config, which validate and build must report.
  '.plugin/plugin.json',
];

/**
 * True iff `dir` contains at least one `skills/<name>/SKILL.md`. This is the Vercel target's shape
 * marker (Vercel has no manifest file of its own — a skill IS the artifact), and doubles as a
 * general "this directory has authored plugin content" signal for targets that ship skills
 * alongside a manifest.
 */
function hasSkills(dir: string): boolean {
  const skillsDir = path.join(dir, 'skills');
  if (!isDirectory(skillsDir)) return false;
  for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
    if (entry.isDirectory() && fs.existsSync(path.join(skillsDir, entry.name, 'SKILL.md'))) {
      return true;
    }
  }
  return false;
}

/**
 * True iff `dir` carries any target-manifest marker or a skill — i.e. it looks like an authored
 * plugin even though it may be missing `aipm.config.ts`. Distinguishes "broken plugin" (include in
 * discovery so validate/build can report it, #91) from "not a plugin at all" (silently excluded,
 * unchanged non-goal — an empty or unrelated directory under `plugins/` stays ignored).
 */
function isPluginShaped(dir: string): boolean {
  return PLUGIN_SHAPE_MANIFESTS.some((rel) => fs.existsSync(path.join(dir, rel))) || hasSkills(dir);
}

function scanPluginContainer(pluginsDir: string): string[] {
  if (!isDirectory(pluginsDir)) return [];
  const pluginDirs: string[] = [];
  for (const entry of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(pluginsDir, entry.name);
    // Include config-less plugin shapes so the loader can report their missing config.
    if (hasConfig(candidate) || isPluginShaped(candidate)) pluginDirs.push(candidate);
  }
  return pluginDirs.sort();
}

/** Include directory aliases for ownership checks while preserving build discovery order. */
export function discoverPhysicalPlugins(pluginsDir: string): string[] {
  if (!inventoryAccess(pluginsDir, () => physicalDirectory(pluginsDir))) return [];
  const names = inventoryAccess(pluginsDir, () => fs.readdirSync(pluginsDir));
  return names
    .sort()
    .map((name) => path.join(pluginsDir, name))
    .filter((dir) =>
      inventoryAccess(dir, () => {
        if (!physicalDirectory(dir)) return false;
        fs.accessSync(dir, fs.constants.X_OK);
        if (
          [AIPM_CONFIG_FILENAME, ...PLUGIN_SHAPE_MANIFESTS].some(
            (rel) => physicalStat(path.join(dir, rel)) !== undefined,
          )
        )
          return true;
        const skills = path.join(dir, 'skills');
        return (
          physicalDirectory(skills) &&
          fs
            .readdirSync(skills, { withFileTypes: true })
            .some(
              (entry) =>
                entry.isDirectory() &&
                physicalStat(path.join(skills, entry.name, 'SKILL.md')) !== undefined,
            )
        );
      }),
    );
}

function physicalDirectory(file: string): boolean {
  return physicalStat(file)?.isDirectory() ?? false;
}

function physicalStat(file: string): fs.Stats | undefined {
  try {
    return fs.statSync(file, { throwIfNoEntry: false });
  } catch (error) {
    if (!hasErrorCode(error, 'ENOENT', 'ENOTDIR', 'ELOOP')) throw error;
    return undefined;
  }
}

/**
 * Resolve `targetPath` to the plugins to build/validate and the dist root.
 *
 * @param targetPath - Absolute path to a single plugin directory or a repo root.
 * @returns The resolved discovery.
 * @throws {Error} If `targetPath` does not exist.
 * @throws {ConfigLoadError} If a present `aipm.repo.ts` cannot be imported or fails validation.
 */
export async function discoverPlugins(targetPath: string): Promise<Discovery> {
  const resolved = path.resolve(targetPath);

  if (inventoryAccess(resolved, () => physicalStat(resolved)) === undefined) {
    throw new Error(`Path '${targetPath}' does not exist.`);
  }

  // ── Repo-root input (tried first) ─────────────────────────────────────────
  // A path is a repo root when it does NOT itself carry a plugin config but either declares an
  // `aipm.repo.ts` or contains the configured plugins root. (A plugin directory that happens to
  // contain a `plugins/` subfolder is vanishingly unlikely and would be a layout error; carrying
  // its own `aipm.config.ts` disambiguates it as a plugin.)
  if (!hasConfig(resolved)) {
    const repoConfig = await loadRepoConfig(resolved);
    const pluginsDir = path.join(resolved, repoConfig.pluginsRoot);
    // An explicit `aipm.repo.ts` marks a repo root even before its plugins dir exists, so a
    // freshly-initialised embedded repo still resolves as a repo root rather than a single plugin.
    if (
      hasRepoConfig(resolved) ||
      inventoryAccess(pluginsDir, () => physicalDirectory(pluginsDir))
    ) {
      return {
        repoRoot: resolved,
        distDir: path.join(resolved, repoConfig.distDir),
        pluginDirs: inventoryAccess(pluginsDir, () => scanPluginContainer(pluginsDir)),
        pluginsRoot: pluginsDir,
      };
    }
  }

  // ── Single-plugin input ───────────────────────────────────────────────────
  // Whether or not it carries a config: a missing config is deferred to the loader so validate
  // can emit `envelope-invalid` and build can throw a descriptive error (§10.1 step 1). The dist
  // root is resolved from the repo root's config so a relocated dist root is still honored.
  const grandparent = path.dirname(path.dirname(resolved));
  const { distDir, pluginsRoot } = await loadRepoConfig(grandparent);
  let container = path.join(grandparent, pluginsRoot);
  if (!hasRepoConfig(grandparent)) {
    const parent = path.dirname(resolved);
    for (let dir = path.dirname(grandparent); dir !== grandparent; dir = path.dirname(dir)) {
      if (hasRepoConfig(dir)) {
        const config = await loadRepoConfig(dir);
        const configured = path.join(dir, config.pluginsRoot);
        if (
          configured === parent ||
          inventoryAccess(
            configured,
            () =>
              physicalDirectory(configured) &&
              fs.realpathSync.native(configured) === fs.realpathSync.native(parent),
          )
        ) {
          container = configured;
          break;
        }
      }
      if (dir === path.dirname(dir)) break;
    }
  }
  return {
    repoRoot: grandparent,
    distDir: path.join(grandparent, distDir),
    pluginDirs: [resolved],
    ...(inventoryAccess(container, () => physicalDirectory(container)) || hasRepoConfig(grandparent)
      ? { pluginsRoot: container }
      : {}),
  };
}
