/**
 * Build orchestrator (§5.2).
 *
 * `runBuild` loads each plugin's envelope, dispatches to the per-target build steps, writes the
 * generated artifacts, and (per §5.4) runs validation before returning. The pipeline holds no
 * target-specific transformation logic — it dispatches to the per-target functions exported by
 * `@ai-plugin-marketplace/normalizer` (§7.2) and orchestrates all of them.
 *
 * **Sentinel scope (§4.3).** Only the in-plugin-dir generated hook files carry a sentinel:
 * `hooks/cursor.json` inline as a `_generated` JSON field, and `hooks/hooks.json` (Claude) in a
 * `hooks/hooks.json.generated` sidecar, because Claude hosts accept no extra keys in that file. The
 * `dist/**` bundle trees are
 * wholly-generated and stay sentinel-less so they remain byte-identical to the committed
 * template oracle; freshness for those is a whole-tree regeneration compare (§10.5).
 *
 * @see docs/specs/architecture.md §5.2 (build phase), §5.4 (phase invariants), §7.2, §10.5
 */

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';

import {
  CLAUDE_HOOKS_FILENAME,
  CLAUDE_HOOKS_SOURCES,
  CURSOR_SHIM_FILENAME,
  CURSOR_SHIM_RUNNER_SOURCE,
  PAYLOAD_ADAPTER_FILENAME,
  PAYLOAD_ADAPTER_SOURCE,
  bundleGeminiPlugin,
  bundleKiroPlugin,
  convertClaudeHooksYamlToCursorJson,
  cursorDocHasGatingHook,
  parseClaudeHooksYaml,
  serializeClaudeHooksJson,
} from '@ai-plugin-marketplace/normalizer';

import type { AipmWorkspace } from '../config.js';

import { BundleInputCollision, BundleSource } from './bundle-source.js';
import { discoverPlugins } from './discover.js';
import { sameEntry, SourceIdentityGuard } from './source-identity.js';
import type { Discovery } from './discover.js';
import { BUNDLE_HOSTS, inventoryOutputPaths, sourceOverlap } from './output-inventory.js';
import type { PluginSourcePath } from './output-inventory.js';
import {
  assertGeneratorNotDowngraded,
  getGeneratorVersion,
  type StampedArtifact,
} from './generator-version.js';
import {
  ConfigLoadError,
  createConfigCache,
  hasWorkspaceConfig,
  loadPluginConfig,
  loadWorkspaceConfig,
} from './load-config.js';
import type { ConfigCache } from './load-config.js';
import {
  containsPath,
  hasErrorCode,
  inventoryAccess,
  makeBuildTempDir,
  OutputPathResolver,
  pathsOverlap,
  protectTempInputs,
  SymlinkLoopError,
  withBuildTemp,
} from './output-path.js';
import type { OutputPath, PathEntry, StagedBundleEntry, StagedDirectories } from './output-path.js';
import {
  applyJsonSentinel,
  isToolkitSentinelFor,
  readSentinelVersion,
  sidecarContent,
  sidecarPath,
} from './sentinel.js';
import type { SentinelMode } from './sentinel.js';
import { runValidate } from './validate.js';
import type {
  BuildOptions,
  BuildResult,
  Finding,
  GeneratedFile,
  GeneratedFileTarget,
  TargetId,
} from './types.js';

// ---------------------------------------------------------------------------
// Shared generation primitives (consumed by build AND freshness — §10.5)
// ---------------------------------------------------------------------------

/**
 * A toolkit-generated file that lives **inside the plugin directory** and carries a sentinel.
 * Both the build (which writes `expectedContent`) and the freshness check (which compares the
 * on-disk bytes against `expectedContent`) derive these from one place so they cannot diverge.
 */
export interface PluginHookArtifact {
  /** Absolute path of the generated file. */
  absPath: string;
  /** Author-authored source path, relative to the plugin dir (recorded in the sentinel). */
  source: string;
  /** Sentinel carrier used for this artifact. */
  sentinelMode: SentinelMode;
  /** Which target's build step produced this file, or `'shared'` — see {@link GeneratedFileTarget}. */
  target: GeneratedFileTarget;
  /** Exact bytes the build writes (sentinel included). */
  expectedContent: string;
  /**
   * When `true`, the build sets the executable bit (`0o755`) on the written file. Reserved for
   * assets meant to be invoked directly (e.g. `hooks/payload-adapter` — spec §1/§11 document
   * calling it as `"${CLAUDE_PLUGIN_ROOT}/hooks/payload-adapter"`), never its `.generated`
   * sidecar or JSON artifacts. Omitted (not `false`) when not executable.
   */
  executable?: true;
}

/** First existing hooks YAML candidate (`claude.yaml`, then `claude.yml`), or `undefined`. */
function findHooksYaml(
  pluginDir: string,
  source: BundleSource,
): { absPath: string; source: string } | undefined {
  for (const name of ['claude.yaml', 'claude.yml']) {
    const absPath = path.join(pluginDir, 'hooks', name);
    if (source.exists(absPath)) {
      return { absPath, source: `hooks/${name}` };
    }
  }
  return undefined;
}

/**
 * Compute every in-plugin-dir generated hook JSON for a plugin given its envelope, **without
 * writing**. This is the single source of truth shared by `runBuild` and the freshness check.
 *
 * - A hooks YAML present AND declaring at least one hook event (i.e. `hooks:` is non-empty) →
 *   `hooks/payload-adapter` (the static cross-harness `sh`+`jq` payload-normalization filter,
 *   sidecar-carried sentinel) and its `hooks/payload-adapter.generated` sidecar
 *   (docs/specs/payload-adapter.md §11, D10). Emission does not depend on which target(s) the
 *   envelope declares — the adapter is useful to any handler, gating or not — but it IS skipped
 *   for a hooks YAML whose `hooks:` map is empty (`{}`): nothing could ever invoke it, so emitting
 *   the adapter would be dead weight (issue #58, nit 1).
 * - `claude` in envelope + a hooks YAML present → `hooks/hooks.json` (Claude JSON, sentinel-free)
 *   and its `hooks/hooks.json.generated` sidecar. Claude Code auto-loads `hooks/hooks.json`, so the
 *   manifest names no hooks file; the Claude desktop app refuses to sync a plugin to remote (SSH)
 *   hosts when its manifest has a `hooks` field, and drops `hooks/hooks.json` from the sync when it
 *   has any top-level key besides `$schema`, `description` and `hooks`
 *   (docs/specs/hooks-json-autoload-collision.md, Option 4b).
 * - `gemini` emits no in-plugin hook file: Gemini is emitted-installed and reads the
 *   `dist/gemini/<plugin>/hooks/hooks.json` its bundler writes (same doc, Option 4a).
 * - `cursor` in envelope + a hooks YAML present → `hooks/cursor.json` (Cursor JSON + sentinel), plus
 *   — when ≥1 gating-event hook is present — the fail-closed shim runner `hooks/cursor-shim.mjs`
 *   (static JS, sidecar-carried sentinel) and its `hooks/cursor-shim.mjs.generated` sidecar
 *   (cursor-controller-shim.md §3.3/§3.4).
 *
 * The JSON sentinel is applied to the **parsed object** so the on-disk file carries a top-level
 * `_generated` field (§4.3), serialized 2-space + trailing newline. The `.mjs` runner and the
 * payload adapter are pure executable scripts and carry no inline sentinel — their companion
 * `.generated` sidecars do.
 *
 * The `version` parameter is the `@ai-plugin-marketplace/core` version stamped into every
 * sentinel-carrying artifact (§4.3.1); it defaults to the installed core version. Both `runBuild`
 * (writing) and the freshness check (comparing) derive artifacts here, so the stamp cannot drift.
 *
 * @throws {Error} If the hooks YAML is malformed or fails the Claude hooks schema.
 */
export function computePluginHookArtifacts(
  pluginDir: string,
  envelope: readonly TargetId[],
  version: string = getGeneratorVersion(),
  source = new BundleSource(),
): PluginHookArtifact[] {
  const yaml = findHooksYaml(pluginDir, source);
  if (!yaml) return [];

  const envelopeSet = new Set(envelope);
  const artifacts: PluginHookArtifact[] = [];
  const yamlContent = source.readText(yaml.absPath);

  // Parsed+validated once, up front, regardless of envelope: `hooks/claude.yaml` is always
  // authored in the Claude Code dialect (this module's own doc), so this is the single source of
  // truth both for gating payload-adapter emission below (issue #58 nit 1) and, when 'claude' is
  // declared, for `hooks/hooks.json` — the YAML is never parsed twice.
  const parsed = parseClaudeHooksYaml(yamlContent);
  const hasHooks = Object.keys(parsed.hooks).length > 0;

  // Payload adapter (docs/specs/payload-adapter.md §11, D10): emitted whenever a plugin authors a
  // hooks YAML that declares at least one hook event, independent of the target envelope — any
  // handler, gating or not, benefits from the normalized cross-harness payload. A pure,
  // plugin-independent script, so it carries a sidecar sentinel (like the cursor shim) rather than
  // an inline one. No single target's build step owns it, so it is attributed to `'shared'` rather
  // than an arbitrary envelope member. Skipped entirely for a hooks YAML whose `hooks:` map is
  // empty (`{}`) — nothing could ever invoke it (issue #58, nit 1).
  if (hasHooks) {
    const payloadAdapterAbsPath = path.join(pluginDir, 'hooks', PAYLOAD_ADAPTER_FILENAME);
    artifacts.push({
      absPath: payloadAdapterAbsPath,
      source: yaml.source,
      sentinelMode: 'sidecar',
      target: 'shared',
      expectedContent: PAYLOAD_ADAPTER_SOURCE,
      // Spec §1/§11: the adapter is invoked directly (`"${CLAUDE_PLUGIN_ROOT}/hooks/payload-adapter"`),
      // so it needs the executable bit — unlike its `.generated` sidecar below, which is never run.
      executable: true,
    });
    artifacts.push({
      absPath: sidecarPath(payloadAdapterAbsPath),
      source: yaml.source,
      sentinelMode: 'sidecar',
      target: 'shared',
      expectedContent: sidecarContent(yaml.source, version),
    });
  }

  if (envelopeSet.has('claude')) {
    // Claude reads `hooks/hooks.json` with no manifest reference. The file holds only the parsed
    // hooks document; its sentinel lives in the sidecar, because the desktop app's remote plugin
    // sync drops a hooks.json that carries any other top-level key (such as `_generated`).
    const claudeHooksAbsPath = path.join(pluginDir, 'hooks', CLAUDE_HOOKS_FILENAME);
    // The sidecar goes first: if the build stops between the two writes, the sidecar still marks
    // the pair as toolkit-owned and the next build completes it.
    artifacts.push({
      absPath: sidecarPath(claudeHooksAbsPath),
      source: yaml.source,
      sentinelMode: 'sidecar',
      target: 'claude',
      expectedContent: sidecarContent(yaml.source, version),
    });
    artifacts.push({
      absPath: claudeHooksAbsPath,
      source: yaml.source,
      sentinelMode: 'sidecar',
      target: 'claude',
      // Only `hooks` is written: `schemaVersion` is a source-only key, and Claude hosts reject any
      // top-level key in this file beyond $schema, description and hooks.
      expectedContent: serializeClaudeHooksJson({ hooks: parsed.hooks }),
    });
  }

  if (envelopeSet.has('cursor')) {
    // The Cursor transform returns a serialized string; parse it back to an object so the
    // sentinel sits at the top level. applyJsonSentinel re-serializes 2-space + newline,
    // matching the transform's own format, so the body round-trips byte-for-byte.
    const cursorJson = convertClaudeHooksYamlToCursorJson(yamlContent);
    const cursorObj = JSON.parse(cursorJson) as unknown;
    // "Has a gating hook?" is derived from the just-parsed converted document (a non-empty gating
    // Cursor event key), so the source YAML is parsed exactly ONCE for Cursor — no redundant
    // re-parse (spec §3.3).
    const hasGatingHook = cursorDocHasGatingHook(cursorObj);
    artifacts.push({
      absPath: path.join(pluginDir, 'hooks', 'cursor.json'),
      source: yaml.source,
      sentinelMode: 'json-field',
      target: 'cursor',
      expectedContent: applyJsonSentinel(cursorObj, yaml.source, version),
    });

    // Controller-hook shim (cursor-controller-shim.md §3.3/§3.4): when ≥1 gating-event hook is
    // present, cursor.json's shimmed entries invoke `hooks/cursor-shim.mjs`, so emit that static
    // runner plus its `.generated` sidecar sentinel (the .mjs is pure executable JS — the strict
    // format can't host an inline sentinel, so the sidecar carrier holds it). Both are compared
    // byte-for-byte by the freshness check. No shim files when no gating-event hook exists.
    if (hasGatingHook) {
      const shimAbsPath = path.join(pluginDir, 'hooks', CURSOR_SHIM_FILENAME);
      artifacts.push({
        absPath: shimAbsPath,
        source: yaml.source,
        sentinelMode: 'sidecar',
        target: 'cursor',
        expectedContent: CURSOR_SHIM_RUNNER_SOURCE,
      });
      artifacts.push({
        absPath: sidecarPath(shimAbsPath),
        source: yaml.source,
        sentinelMode: 'sidecar',
        target: 'cursor',
        expectedContent: sidecarContent(yaml.source, version),
      });
    }
  }

  return artifacts;
}

/**
 * The host and destination of a sentinel-less `dist/**` bundle (§10.5).
 */
export interface DistBundle {
  target: 'gemini' | 'kiro';
  /** Absolute destination directory under `dist/`. */
  destDir: string;
}

/**
 * Compute the `dist/**` bundles a plugin's envelope produces for build and freshness checks.
 */
export function computeDistBundles(
  pluginDir: string,
  distDir: string,
  envelope: readonly TargetId[],
): DistBundle[] {
  const pluginName = path.basename(pluginDir);
  const envelopeSet = new Set(envelope);
  const bundles: DistBundle[] = [];

  if (envelopeSet.has('gemini')) {
    bundles.push({
      target: 'gemini',
      destDir: path.join(distDir, 'gemini', pluginName),
    });
  }

  if (envelopeSet.has('kiro')) {
    bundles.push({
      target: 'kiro',
      destDir: path.join(distDir, 'kiro', pluginName),
    });
  }

  return bundles;
}

/** Entries created for a build on the output filesystem or in system temporary storage. */
class StagingDirectory {
  private readonly entries = new Map<string, fs.BigIntStats>();

  constructor(
    readonly directory: string,
    private readonly guard: SourceIdentityGuard,
  ) {
    this.entries.set(directory, fs.lstatSync(directory, { bigint: true }));
  }

  record(file: string, stat: fs.BigIntStats): void {
    this.entries.set(file, stat);
  }

  remove(): void {
    this.guard.removeTree(this.directory, this.entries);
  }
}

/** Keep the bundler's input and output inside an exclusively allocated directory. */
function transformBundle(
  repoRoot: string,
  prefix: string,
  guard: SourceIdentityGuard,
  regenerate: (directory: string) => void,
): { output: string; remove: () => void } {
  const run = (parents?: string[]): { output: string; remove: () => void } => {
    const stage = new StagingDirectory(makeBuildTempDir(repoRoot, prefix, parents), guard);
    const output = path.join(stage.directory, 'output');
    try {
      regenerate(output);
      return {
        output,
        remove: () => {
          stage.remove();
        },
      };
    } catch (error) {
      stage.remove();
      throw error;
    }
  };
  try {
    return run();
  } catch (error) {
    if (!(error instanceof BundleInputCollision) || process.platform === 'win32') throw error;
    const parents = ['/tmp', ...(process.platform === 'linux' ? ['/dev/shm'] : [])];
    const alternatives = parents.filter((parent) => parent !== os.tmpdir());
    if (alternatives.length === 0) throw error;
    return run(alternatives);
  }
}

function regenerateStagedBundle(
  source: BundleSource,
  pluginDir: string,
  output: string,
  target: 'gemini' | 'kiro',
  guard: SourceIdentityGuard,
): void {
  const input = source.materialize(pluginDir, path.join(path.dirname(output), 'source'), target);
  guard.check(output);
  if (fs.lstatSync(output, { throwIfNoEntry: false }) !== undefined) {
    throw new Error(
      `Build output collision at '${output}': the bundle staging entry already exists.`,
    );
  }
  const bundle = target === 'gemini' ? bundleGeminiPlugin : bundleKiroPlugin;
  bundle(input, output);
}

// TODO(spec §4.3): sidecar sentinels for strict-schema dist artifacts (Gemini
// `gemini-extension.json`, Kiro `.kiro/agents/*.json`) are deferred to preserve dist byte-parity
// with the committed oracle. Adding them requires regenerating the oracle in the template repo.

// ---------------------------------------------------------------------------
// Marketplace registry generation (§4.4, design spec "Marketplace registries")
// ---------------------------------------------------------------------------

/**
 * One discovered plugin's contribution to registry generation. The repo-level
 * {@link computeRegistryArtifacts} step assembles these (loading each plugin's `aipm.config.ts`
 * for `description`/`keywords` and its envelope) so the registry generator never re-reads disk.
 */
export interface RegistryPluginInfo {
  /** Plugin directory basename (the registry entry `name`). */
  name: string;
  /**
   * The plugin directory relative to the repo root, `./`-prefixed and POSIX-separated (e.g.
   * `./plugins/<name>`). This is the registry entry's `source` (string for Claude/Cursor, the
   * `source.path` for Codex). Honors a relocated `pluginsRoot`.
   */
  source: string;
  /** The plugin's declared support envelope (`config.targets`). */
  envelope: readonly TargetId[];
  /** Optional one-line description from `aipm.config.ts`; maps to the entry `description`/`tags` host. */
  description?: string;
  /** Optional keywords from `aipm.config.ts`; maps to the entry `tags` (Claude/Cursor). */
  keywords?: readonly string[];
}

/**
 * A generated marketplace registry file. Like `dist/` bundles, registries are **sentinel-less**:
 * the host schemas are strict and there is no companion sidecar, so freshness is a whole-file
 * regenerate-and-byte-compare against `expectedContent`. Both `runBuild` (which writes the bytes)
 * and the freshness check (which compares disk to the bytes) derive these from one place.
 */
export interface RegistryArtifact {
  /** The registry-backed target this file serves. */
  target: TargetId;
  /** Absolute path of the registry file (always at the repo root). */
  absPath: string;
  /** Exact bytes the build writes (2-space JSON + trailing newline). */
  expectedContent: string;
}

/** The registry-backed targets, ordered. Open Plugins' registry lives at the **repo root** (spec
 *  §2.4 lookup position 1); the native targets' registries live in vendor subdirectories. */
const REGISTRY_TARGETS = ['claude', 'cursor', 'codex', 'open-plugins'] as const;
type RegistryTarget = (typeof REGISTRY_TARGETS)[number];

/** Where each registry-backed target's `marketplace.json` lives, relative to the repo root. */
const REGISTRY_REL_PATHS: Record<RegistryTarget, readonly string[]> = {
  claude: ['.claude-plugin', 'marketplace.json'],
  cursor: ['.cursor-plugin', 'marketplace.json'],
  codex: ['.agents', 'plugins', 'marketplace.json'],
  'open-plugins': ['marketplace.json'],
};

/**
 * Registry-backed targets whose `marketplace.json` sits at the **repo root** rather than in a
 * vendor subdirectory. A repo-root registry is a repo-root path the toolkit writes, so — unlike the
 * vendor-dir registries — it is collision-guarded via the generated-root sidecar (OP-D5, VT-4): a
 * pre-existing foreign root `marketplace.json` must never be overwritten or orphan-removed. Routing
 * these through {@link planRootArtifacts} / the sidecar (option (a)) unifies "repo-root files the
 * toolkit owns" under one tracked set.
 */
const ROOT_REGISTRY_TARGETS = ['open-plugins'] as const satisfies readonly RegistryTarget[];

/** Whether a registry-backed target's `marketplace.json` lives at the repo root (collision-guarded). */
export function isRootRegistryTarget(target: TargetId): boolean {
  return (ROOT_REGISTRY_TARGETS as readonly TargetId[]).includes(target);
}

/**
 * Absolute paths of every registry the toolkit MANAGES under a repo root (one per registry-backed
 * target), regardless of whether the current envelope produces it. Used to detect **orphaned**
 * registries — a committed `marketplace.json` for a target no longer declared by any plugin —
 * which `runBuild` removes and the validator flags as stale. Shared so build and validate agree
 * on exactly which files generation owns (and never touch anything else).
 *
 * NOTE: the repo-root registries ({@link ROOT_REGISTRY_TARGETS}) are included here for
 * identity/discovery uses, but their orphan removal and collision protection run through the
 * generated-root sidecar path, NOT the blanket vendor-registry orphan sweep — callers that
 * orphan-remove must skip {@link isRootRegistryTarget} paths.
 */
export function managedRegistryPaths(repoRoot: string): string[] {
  return Object.values(REGISTRY_REL_PATHS).map((rel) => path.join(repoRoot, ...rel));
}

/** Absolute paths of the vendor-subdirectory registries only (excludes repo-root registries). */
export function managedVendorRegistryPaths(repoRoot: string): string[] {
  return REGISTRY_TARGETS.filter((t) => !isRootRegistryTarget(t)).map((t) =>
    path.join(repoRoot, ...REGISTRY_REL_PATHS[t]),
  );
}

/** Default Codex plugin category when none is otherwise specified (design spec §"Codex"). */
const CODEX_DEFAULT_CATEGORY = 'Productivity';

/**
 * Serialize a registry object as 2-space JSON with a trailing newline — byte-stable with the
 * `registerInMarketplace`/dist serialization so freshness compares cleanly.
 */
function serializeRegistry(obj: unknown): string {
  return `${JSON.stringify(obj, null, 2)}\n`;
}

/**
 * Build a Claude/Cursor (string-source) registry object from the workspace metadata and the
 * plugins whose envelope includes `target`. Entry shape:
 * `{ name, source, description?, tags? }` — `description`/`tags` keys are omitted when absent
 * (never serialized as `undefined`).
 */
function buildStringSourceRegistry(
  workspace: AipmWorkspace,
  plugins: readonly RegistryPluginInfo[],
): Record<string, unknown> {
  const { marketplace } = workspace;
  const registry: Record<string, unknown> = { name: marketplace.name };
  if (marketplace.owner !== undefined) {
    registry['owner'] = marketplace.owner;
  }
  if (marketplace.description !== undefined) {
    registry['metadata'] = { description: marketplace.description };
  }
  registry['plugins'] = plugins.map((p) => {
    const entry: Record<string, unknown> = { name: p.name, source: p.source };
    if (p.description !== undefined) entry['description'] = p.description;
    if (p.keywords !== undefined) entry['tags'] = [...p.keywords];
    return entry;
  });
  return registry;
}

/**
 * Build the Codex (object-source) registry object. Entry shape:
 * `{ name, source: { source: 'local', path }, policy: { installation, authentication }, category }`.
 * `interface.displayName` defaults to `marketplace.name`; `category` defaults to
 * `'Productivity'` (design spec §"Codex").
 */
function buildCodexRegistry(
  workspace: AipmWorkspace,
  plugins: readonly RegistryPluginInfo[],
): Record<string, unknown> {
  const { marketplace } = workspace;
  return {
    name: marketplace.name,
    interface: { displayName: marketplace.name },
    plugins: plugins.map((p) => ({
      name: p.name,
      source: { source: 'local', path: p.source },
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      category: CODEX_DEFAULT_CATEGORY,
    })),
  };
}

/**
 * Build the Open Plugins (string-source) repo-root registry object (spec §2.4). Entry shape:
 * `{ name, source, description?, keywords? }` — note the Open Plugins spec field is `keywords`, NOT
 * the Claude/Cursor `tags`. Carries the workspace `name` and optional `owner`; `metadata.pluginRoot`
 * stays at its default `"."` (omitted) because each entry's `source` is the full repo-root-relative
 * path (OP-D4).
 */
function buildOpenPluginsRegistry(
  workspace: AipmWorkspace,
  plugins: readonly RegistryPluginInfo[],
): Record<string, unknown> {
  const { marketplace } = workspace;
  const registry: Record<string, unknown> = { name: marketplace.name };
  if (marketplace.owner !== undefined) {
    registry['owner'] = marketplace.owner;
  }
  registry['plugins'] = plugins.map((p) => {
    const entry: Record<string, unknown> = { name: p.name, source: p.source };
    if (p.description !== undefined) entry['description'] = p.description;
    if (p.keywords !== undefined) entry['keywords'] = [...p.keywords];
    return entry;
  });
  return registry;
}

/**
 * Compute the generated marketplace registries for a repo, **without writing**. The single source
 * of truth shared by `runBuild` (which writes `expectedContent`) and the freshness check (which
 * compares the on-disk bytes against it).
 *
 * A registry file is produced for each registry-backed target (`claude` → `.claude-plugin/`,
 * `cursor` → `.cursor-plugin/`, `codex` → `.agents/plugins/`, `open-plugins` → repo-root
 * `marketplace.json`) that appears in **at least one** plugin's envelope. Each registry lists
 * exactly the plugins whose envelope includes that target, in the order given (callers pass plugins
 * sorted by discovery). Registries are sentinel-less.
 *
 * The repo-root Open Plugins registry is byte-computed here like any other, but its WRITING is
 * routed through the collision-guarded generated-root sidecar path (OP-D5/VT-4) by the callers.
 *
 * @param repoRoot - Absolute repo root (where the registries live).
 * @param plugins - Discovered plugins with name/source/envelope/description/keywords.
 * @param workspace - The validated `aipm.workspace.ts` metadata.
 */
export function computeRegistryArtifacts(
  repoRoot: string,
  plugins: readonly RegistryPluginInfo[],
  workspace: AipmWorkspace,
): RegistryArtifact[] {
  const artifacts: RegistryArtifact[] = [];

  for (const target of REGISTRY_TARGETS) {
    const members = plugins.filter((p) => p.envelope.includes(target));
    if (members.length === 0) continue; // no plugin declares this target → no registry file

    const obj =
      target === 'codex'
        ? buildCodexRegistry(workspace, members)
        : target === 'open-plugins'
          ? buildOpenPluginsRegistry(workspace, members)
          : buildStringSourceRegistry(workspace, members);

    artifacts.push({
      target,
      absPath: path.join(repoRoot, ...REGISTRY_REL_PATHS[target]),
      expectedContent: serializeRegistry(obj),
    });
  }

  return artifacts;
}

/**
 * Assemble the {@link RegistryPluginInfo} for every discovered plugin under `repoRoot`, loading
 * each plugin's `aipm.config.ts` for its envelope, description, and keywords. Shared by `runBuild`
 * and the freshness check so both feed `computeRegistryArtifacts` identical input.
 *
 * @param repoRoot - Absolute repo root (the base for the `./`-prefixed `source`).
 * @param pluginDirs - Absolute plugin directories (already discovery-sorted).
 */
export async function collectRegistryPlugins(
  repoRoot: string,
  pluginDirs: readonly string[],
  cache?: ConfigCache,
): Promise<RegistryPluginInfo[]> {
  const infos: RegistryPluginInfo[] = [];
  for (const pluginDir of pluginDirs) {
    const config = await loadPluginConfig(pluginDir, cache);
    const source = `./${path.relative(repoRoot, pluginDir).split(path.sep).join('/')}`;
    infos.push({
      name: path.basename(pluginDir),
      source,
      envelope: config.targets,
      ...(config.description !== undefined ? { description: config.description } : {}),
      ...(config.keywords !== undefined ? { keywords: config.keywords } : {}),
    });
  }
  return infos;
}

// ---------------------------------------------------------------------------
// Single-artifact-host repo-root native emission (Gemini / Kiro)
// ---------------------------------------------------------------------------

/**
 * The hosts that have NO multi-plugin marketplace concept: each installs exactly ONE
 * extension/power per repo, read from the **repo root**. `gemini extensions install <git>` reads a
 * root `gemini-extension.json`; Kiro "Add from GitHub" reads a root `plugin.json` or legacy `POWER.md`. Because the repo
 * root has a single slot per host, at most one plugin may declare each — see the N=1 gate below.
 */
const SINGLE_ARTIFACT_HOSTS = BUNDLE_HOSTS;

/** A single-artifact host (`gemini` | `kiro`). */
type SingleArtifactHost = (typeof SINGLE_ARTIFACT_HOSTS)[number];

/** Repo-root-relative path of the sidecar that tracks the toolkit-generated root file set. */
const ROOT_MANIFEST_REL = ['.aipm', 'generated-root.json'] as const;

/** Absolute path of the generated-root sidecar manifest under `repoRoot`. */
export function rootManifestPath(repoRoot: string): string {
  return path.join(repoRoot, ...ROOT_MANIFEST_REL);
}

/**
 * A single repo-root file the toolkit generates. `relPath` is the path relative to the repo root
 * (POSIX-separated, the tracked-set form); `content` is the exact bytes. `owner` is the target the
 * file belongs to — a single-artifact host (`gemini`/`kiro`) or a repo-root registry target
 * (`open-plugins`). Collision suppression and sidecar attribution key on `owner`.
 */
interface RootArtifactFile {
  /** Repo-root-relative POSIX path (e.g. `gemini-extension.json`, `commands/foo.toml`, `marketplace.json`). */
  relPath: string;
  /** The target this file belongs to (a single-artifact host or a repo-root registry target). */
  owner: TargetId;
  /** Source plugin for native root output. Registries represent the workspace. */
  plugin?: string;
  /** Exact bytes to write at the repo root. */
  content: Buffer;
}

/**
 * Result of {@link computeRootArtifacts}: the repo-root files to emit (across all single-artifact
 * hosts that passed the N=1 gate) and any
 * `single-artifact-host` findings for hosts that more than one plugin declared (whose root artifact
 * is suppressed).
 */
export interface RootArtifacts {
  /** Files to write at the repo root (empty if no host is emittable). */
  files: RootArtifactFile[];
  /** Hard findings for ambiguous host declarations or conflicting planned bytes. */
  findings: Finding[];
}

/**
 * Derive the repo-root registry files ({@link ROOT_REGISTRY_TARGETS}) from already-computed registry
 * artifacts, as {@link RootArtifactFile}s. These flow through the same collision-guarded sidecar
 * path as the single-artifact-host root files (OP-D5/VT-4), so a pre-existing foreign root
 * `marketplace.json` raises `root-artifact-collision` and is never overwritten or orphan-removed.
 */
export function rootRegistryArtifactFiles(
  repoRoot: string,
  registries: readonly RegistryArtifact[],
): RootArtifactFile[] {
  return registries
    .filter((r) => isRootRegistryTarget(r.target))
    .map((r) => ({
      relPath: path.relative(repoRoot, r.absPath).split(path.sep).join('/'),
      owner: r.target,
      content: Buffer.from(r.expectedContent, 'utf-8'),
    }));
}

/** Describe the contributor to a planned repo-root file. */
function rootArtifactSource(file: RootArtifactFile): string {
  return file.plugin === undefined
    ? `the ${file.owner} registry`
    : `plugin '${file.plugin}' (${file.owner})`;
}

/**
 * Build a hard `single-artifact-host` finding. Repo-scoped (no owning plugin): the ambiguity is a
 * property of the whole repo's plugin set, not any one plugin.
 */
function singleArtifactHostFinding(
  host: SingleArtifactHost,
  declarers: readonly string[],
): Finding {
  const list = [...declarers].sort().join(', ');
  return {
    severity: 'hard',
    code: 'single-artifact-host',
    message:
      `Host '${host}' installs ONE extension/power per repo from the repo root, but ${String(declarers.length)} plugins declare it: [${list}]. ` +
      `Its root artifact is NOT emitted while this ambiguity stands.`,
    hint: `Remove '${host}' from all but one plugin's targets in aipm.config.ts so a single plugin owns the repo-root ${host} artifact.`,
  };
}

/**
 * Compute the repo-root native artifacts for the single-artifact hosts (`gemini`, `kiro`),
 * **without writing**. The single source of truth shared by `runBuild` (which writes the files,
 * applies the collision guard and removes orphans) and the freshness check (which compares disk to
 * these bytes). Bundling happens into a throwaway temp dir — the repo root is never passed to a
 * bundler, so the bundlers' `rmSync(destDir)` can never touch repo-root state.
 *
 * **N=1 gate (`single-artifact-host`).** For each host, count the plugins whose envelope declares
 * it. Exactly one declarer → emit that plugin's bundled files at the repo root. More than one →
 * emit a hard `single-artifact-host` finding and emit NOTHING for that host (the toolkit can't pick
 * which plugin owns the single root slot). Zero → nothing to emit (and no finding). The two hosts
 * are independent: a repo where plugin A declares `gemini` and plugin B declares `kiro` emits both
 * (a root `gemini-extension.json` and a root Kiro manifest).
 *
 * @param repoRoot - Absolute repo root (where the artifacts live). Accepted for signature
 *   parallelism with {@link computeRegistryArtifacts}; the bundlers read only the plugin dir.
 * @param plugins - Discovered plugins with name/source/envelope (the registry plugin infos already
 *   collected for {@link computeRegistryArtifacts}). Each `source` resolves the plugin dir.
 */
export function computeRootArtifacts(
  repoRoot: string,
  plugins: readonly RegistryPluginInfo[],
  source?: BundleSource,
  allowEmpty = false,
  guard?: SourceIdentityGuard,
): RootArtifacts {
  const files: RootArtifactFile[] = [];
  const findings: Finding[] = [];

  for (const host of SINGLE_ARTIFACT_HOSTS) {
    const declarers = plugins.filter((p) => p.envelope.includes(host));
    if (declarers.length === 0) continue; // no plugin declares this host → nothing to emit
    if (declarers.length > 1) {
      // N>1 gate: ambiguous owner. Suppress emission and flag.
      findings.push(
        singleArtifactHostFinding(
          host,
          declarers.map((p) => p.name),
        ),
      );
      continue;
    }

    // Exactly one declarer: bundle it into temp, then capture its files as repo-root artifacts.
    const declarer = declarers[0];
    if (declarer === undefined) continue; // unreachable (length === 1), satisfies noUncheckedIndexedAccess
    // `source` is `./<rel>` POSIX from the repo root; resolve to the absolute plugin dir.
    const pluginDir = path.resolve(repoRoot, declarer.source);

    const stagingGuard = (guard ??= new SourceIdentityGuard(
      plugins.map(({ source }) => path.resolve(repoRoot, source)),
    ));
    const { output: bundleDir, remove } = transformBundle(
      repoRoot,
      `aipm-root-${host}-`,
      stagingGuard,
      (bundleDir) => {
        try {
          regenerateStagedBundle(
            source ?? new BundleSource(),
            pluginDir,
            bundleDir,
            host,
            stagingGuard,
          );
        } catch (error) {
          // An unbuilt plugin may have no resources for a host under consideration.
          if (
            !allowEmpty ||
            !hasErrorCode(error, 'ENOENT') ||
            (error as NodeJS.ErrnoException).path !== bundleDir
          ) {
            throw error;
          }
        }
      },
    );
    try {
      for (const rel of collectFilesRelative(bundleDir)) {
        // Tracked set is POSIX-separated (stable across platforms; the freshness oracle and
        // sidecar compare against this exact form).
        const relPosix = rel.split(path.sep).join('/');
        files.push({
          relPath: relPosix,
          owner: host,
          plugin: declarer.name,
          content: fs.readFileSync(path.join(bundleDir, rel)),
        });
      }
    } finally {
      remove();
    }
  }

  return { files, findings };
}

/**
 * Build a hard `root-artifact-collision` finding for a repo-root path the toolkit would generate
 * but which is already occupied by a file it does NOT track as previously-generated (so the file
 * belongs to the host software / the author). Repo-scoped — names the offending path and its owning
 * target (a single-artifact host or a repo-root registry target such as `open-plugins`).
 */
function rootCollisionFinding(owner: TargetId, relPath: string): Finding {
  return {
    severity: 'hard',
    code: 'root-artifact-collision',
    message:
      `Cannot emit the repo-root '${owner}' artifact: '${relPath}' already exists and is not toolkit-generated. ` +
      `Generation refuses to overwrite repo-root state it does not own.`,
    hint: `Move or remove '${relPath}' (or, if it is stale toolkit output, add it to ${ROOT_MANIFEST_REL.join('/')}) and re-run \`aipm build\`.`,
  };
}

/** Check the entry reached through the output's parent directories. */
function assertOutputParents(
  repoRoot: string,
  file: string,
  paths: OutputPathResolver,
  guard: SourceIdentityGuard,
): void {
  const relative = path.relative(repoRoot, file);
  if (
    relative === '' ||
    relative === '..' ||
    relative.startsWith('..' + path.sep) ||
    path.isAbsolute(relative)
  ) {
    throw new Error(`Cannot use build output '${file}': it is outside the repository.`);
  }
  const { entry, links } = inventoryAccess(file, () => paths.locate(file, false));
  if (links.length > 0 && guard.overlaps(entry)) {
    const parent = links.at(-1)?.path ?? path.dirname(file);
    throw new Error(
      `Cannot use build output '${file}': parent '${parent}' leads to plugin source.`,
    );
  }
}

interface PlannedRootFile extends RootArtifactFile {
  locations: OutputPath[];
  trackedPaths: string[];
}

/** Plan one write per filesystem destination, preserving every eligible contributor. */
export function planRootArtifacts(
  repoRoot: string,
  artifacts: RootArtifacts,
  registryFiles: readonly RootArtifactFile[],
  priorTracked: readonly string[],
  paths = new OutputPathResolver(),
): {
  files: PlannedRootFile[];
  findings: Finding[];
  conflicts: Finding[];
  conflictingLocations: OutputPath[];
  records: RootArtifactFile[];
} {
  const priorEntries = new Set(
    priorTracked.map((rel) => paths.locate(path.join(repoRoot, rel), false).entry.identity),
  );
  const findings = [...artifacts.findings];
  const conflicts: Finding[] = [];
  const groups = new Map<string, { file: RootArtifactFile; location: OutputPath }[]>();
  const collidedOwners = new Set<TargetId>();
  const physicalFiles = new Map<string, RootArtifactFile>();
  const conflictingFiles = new Set<RootArtifactFile>();

  const compare = (
    names: Map<string, RootArtifactFile>,
    key: string,
    file: RootArtifactFile,
  ): void => {
    const first = names.get(key);
    if (first === undefined) {
      names.set(key, file);
    } else if (!first.content.equals(file.content) && !conflictingFiles.has(file)) {
      conflictingFiles.add(first);
      conflictingFiles.add(file);
      conflicts.push({
        severity: 'hard',
        code: 'root-artifact-collision',
        message: `Cannot emit '${first.relPath}': ${rootArtifactSource(first)} and ${rootArtifactSource(file)} produce different bytes.`,
      });
    }
  };

  for (const file of [...artifacts.files, ...registryFiles]) {
    const location = paths.locate(path.join(repoRoot, file.relPath));
    const key = location.destination.identity;
    const group = groups.get(key) ?? [];
    compare(physicalFiles, key, file);
    group.push({ file, location });
    groups.set(key, group);
  }

  for (const group of groups.values()) {
    // Equivalent spellings can address the same tracked entry.
    const tracked = group.some(
      ({ location }) =>
        priorEntries.has(location.destination.identity) ||
        priorEntries.has(location.entry.identity),
    );
    if (tracked) continue;
    for (const { file, location } of group) {
      if (location.entry.stat === undefined || collidedOwners.has(file.owner)) continue;
      findings.push(rootCollisionFinding(file.owner, file.relPath));
      collidedOwners.add(file.owner);
    }
  }

  // A repo-root file that hosts read in preference to one we emit shadows it: Kiro loads a root
  // plugin.json before POWER.md, so a generated legacy power under a foreign plugin.json is dead.
  const emitted = new Set(artifacts.files.map((f) => f.relPath));
  for (const file of artifacts.files) {
    if (collidedOwners.has(file.owner)) continue;
    const shadow = ROOT_SHADOWED_BY[file.relPath];
    if (shadow === undefined || emitted.has(shadow)) continue;
    const shadowEntry = paths.locate(path.join(repoRoot, shadow));
    if (
      priorEntries.has(shadowEntry.entry.identity) ||
      priorEntries.has(shadowEntry.destination.identity)
    )
      continue;
    if (shadowEntry.destination.stat !== undefined) {
      findings.push({
        severity: 'hard',
        code: 'root-artifact-collision',
        message:
          `Cannot emit the repo-root '${file.owner}' artifact '${file.relPath}': '${shadow}' already exists, is not toolkit-generated, ` +
          `and takes precedence over it, so the host would load '${shadow}' instead.`,
        hint: `Move or remove '${shadow}', or migrate the plugin to the layout that uses '${shadow}', and re-run \`aipm build\`.`,
      });
      collidedOwners.add(file.owner);
    }
  }

  const files: PlannedRootFile[] = [];
  const conflictingLocations: OutputPath[] = [];
  for (const group of groups.values()) {
    if (group.some(({ file }) => conflictingFiles.has(file))) {
      conflictingLocations.push(...group.map(({ location }) => location));
      continue;
    }
    const eligible = group.filter(({ file }) => !collidedOwners.has(file.owner));
    const writer = eligible[0];
    if (writer === undefined) continue;
    const { file } = writer;
    files.push({
      ...file,
      locations: eligible.map(({ location }) => location),
      trackedPaths: eligible.map(({ file: contribution }) => contribution.relPath),
    });
  }
  const records = [...artifacts.files, ...registryFiles].filter(
    (file) => !collidedOwners.has(file.owner) && !conflictingFiles.has(file),
  );
  return { files, findings, conflicts, conflictingLocations, records };
}

/**
 * Repo-root paths a host reads in preference to the generated path they are keyed by. Kiro uses a
 * root `plugin.json` (Agent Plugins layout) over `POWER.md` (legacy power).
 */
const ROOT_SHADOWED_BY: Readonly<Record<string, string>> = { 'POWER.md': 'plugin.json' };

/**
 * Serialize the generated-root sidecar manifest. Shape: `{ version: 1, paths: string[] }` where
 * `paths` is the sorted set of repo-root-relative POSIX paths the toolkit generated (the sidecar
 * itself is NOT listed — it is tracked separately and always lives at {@link rootManifestPath}).
 * 2-space JSON + trailing newline, byte-stable so the freshness compare is exact.
 */
export function serializeRootManifest(trackedPaths: readonly string[]): string {
  // Keep the manifest byte-stable across callers.
  return `${JSON.stringify({ version: 1, paths: [...new Set(trackedPaths)].sort() }, null, 2)}\n`;
}

/**
 * Read the prior generated-root sidecar manifest, returning the tracked-path set it recorded.
 * Returns an empty array when the sidecar is absent or unparseable — a missing/corrupt sidecar is
 * treated as "nothing tracked yet" (a clean first build), and the collision guard then protects any
 * pre-existing root files. POSIX-separated paths are returned as-is.
 */
export function readRootManifestPaths(repoRoot: string, checkAccess = false): string[] {
  const manifestPath = rootManifestPath(repoRoot);
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as unknown;
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'paths' in parsed &&
      Array.isArray((parsed as { paths: unknown }).paths)
    ) {
      const { paths } = parsed as { paths: unknown[] };
      return paths.filter((p): p is string => typeof p === 'string');
    }
  } catch (error) {
    if (checkAccess && hasErrorCode(error, 'EACCES', 'EPERM')) throw error;
    // A missing or corrupt sidecar leaves the collision guard in charge of existing files.
  }
  return [];
}

/** Collect every file path under `dir`, relative to `dir`. Returns `[]` if `dir` is absent. */
export function collectFilesRelative(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      for (const sub of collectFilesRelative(path.join(dir, entry.name))) {
        out.push(path.join(entry.name, sub));
      }
    } else {
      out.push(entry.name);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Build one plugin
// ---------------------------------------------------------------------------

/** Write a file ensuring its parent directory exists. */
function writeFileEnsuringDir(absPath: string, content: string): void {
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, content, 'utf-8');
}

/**
 * Refuse to write a hook artifact anywhere but a regular file inside the plugin: through a
 * `hooks/` directory that resolves outside it, or to a path that is a symbolic link or other
 * non-file entry. Writing there would change a file the plugin does not own.
 *
 * @throws {Error} If any planned hook artifact would be written outside a regular in-plugin file.
 */
function assertHookArtifactsInsidePlugin(
  pluginDir: string,
  hookArtifacts: readonly PluginHookArtifact[],
): void {
  const plugin = path.basename(pluginDir);
  // `.native` returns the on-disk spelling, so case-insensitive aliases compare equal.
  const realPlugin = fs.realpathSync.native(pluginDir);
  for (const dir of new Set(hookArtifacts.map((a) => path.dirname(a.absPath)))) {
    if (!fs.existsSync(dir)) continue;
    const rel = path.relative(realPlugin, fs.realpathSync.native(dir));
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new Error(
        `${plugin}: ${path.relative(pluginDir, dir)}/ resolves outside the plugin directory, so ` +
          `aipm build will not write into it. Replace the link with a real directory and rebuild.`,
      );
    }
  }
  for (const { absPath } of hookArtifacts) {
    const stat = fs.lstatSync(absPath, { throwIfNoEntry: false });
    if (stat !== undefined && !stat.isFile()) {
      throw new Error(
        `${plugin}: ${path.relative(pluginDir, absPath)} is not a regular file, so aipm build will ` +
          `not write to it. Replace it with a regular file (or remove it) and rebuild.`,
      );
    }
  }
}

/** Publish the ownership marker before the hook body. */
function writeHookMarker(
  absPath: string,
  content: string,
  existing: fs.BigIntStats | undefined,
  makeStagingDirectory: () => StagingDirectory,
  guard: SourceIdentityGuard,
  hookPaths: readonly string[],
): void {
  if (existing === undefined) {
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    const fd = fs.openSync(absPath, 'wx');
    try {
      const created = fs.fstatSync(fd, { bigint: true });
      try {
        fs.writeFileSync(fd, content, 'utf-8');
      } catch (error) {
        guard.removeFile(absPath, created);
        throw error;
      }
    } finally {
      fs.closeSync(fd);
    }
    return;
  }

  const assertSameEntry = (entry: fs.BigIntStats | undefined): void => {
    if (!sameEntry(entry, existing)) {
      throw new Error(`Build output collision at '${absPath}': the Claude hook marker changed.`);
    }
  };
  const stage = makeStagingDirectory();
  const file = path.join(stage.directory, 'hook-marker-' + randomUUID());
  const mode = Number(existing.mode);
  const stagedFd = fs.openSync(file, 'wx', mode);
  try {
    stage.record(file, fs.fstatSync(stagedFd, { bigint: true }));
    fs.writeFileSync(stagedFd, content);
    fs.fchmodSync(stagedFd, mode);
  } finally {
    fs.closeSync(stagedFd);
  }
  assertSameEntry(fs.lstatSync(absPath, { bigint: true, throwIfNoEntry: false }));
  guard.check(absPath, absPath);
  try {
    fs.renameSync(file, absPath);
    return;
  } catch (error) {
    if (!hasErrorCode(error, 'EXDEV', 'EACCES', 'EPERM', 'EROFS')) throw error;
  }

  for (const file of hookPaths) {
    if (
      file !== absPath &&
      sameEntry(fs.lstatSync(file, { bigint: true, throwIfNoEntry: false }), existing)
    ) {
      throw new Error(
        `Build output collision at '${absPath}': both '${absPath}' and '${file}' name the same entry.`,
      );
    }
  }
  const fd = fs.openSync(absPath, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW);
  try {
    assertSameEntry(fs.fstatSync(fd, { bigint: true }));
    assertSameEntry(fs.lstatSync(absPath, { bigint: true, throwIfNoEntry: false }));
    guard.check(absPath, absPath);
    fs.writeFileSync(fd, content);
    fs.ftruncateSync(fd, Buffer.byteLength(content));
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Refuse to overwrite a `hooks/hooks.json` or its sidecar that the toolkit did not write.
 *
 * `hooks/hooks.json` is a host-native default (Claude Code, Codex and Open Plugins all read it), so
 * a plugin may carry a hand-authored one, and its `.generated` name may be taken by another tool.
 * The build only replaces the pair when it is provably toolkit-owned:
 * - a sidecar, if present, must carry this toolkit's sentinel for the hooks YAML. The build writes
 *   the sidecar before the body, so a build interrupted between the two still owns the pair;
 * - with no sidecar, the body must carry the inline `_generated` sentinel that earlier toolkit
 *   versions wrote on the in-plugin Gemini copy.
 * ({@link assertHookArtifactsInsidePlugin} has already refused links and non-file paths.) Anything
 * else would be silently discarded, so the build fails and the author ports it into
 * `hooks/claude.yaml`.
 *
 * @throws {Error} If the build would replace a file it cannot prove it owns.
 */
function assertClaudeHooksFileOwned(
  pluginDir: string,
  hookArtifacts: readonly PluginHookArtifact[],
): void {
  const hooksJson = path.join(pluginDir, 'hooks', CLAUDE_HOOKS_FILENAME);
  if (!hookArtifacts.some((a) => a.absPath === hooksJson)) return;
  const sidecar = sidecarPath(hooksJson);
  const plugin = path.basename(pluginDir);
  if (fs.existsSync(sidecar)) {
    if (isToolkitSentinelFor(fs.readFileSync(sidecar, 'utf-8'), 'sidecar', CLAUDE_HOOKS_SOURCES)) {
      return;
    }
    throw new Error(
      `${plugin}: hooks/hooks.json.generated exists and was not written by aipm, so building would ` +
        `overwrite it. Remove or rename it, then rebuild.`,
    );
  }
  if (!fs.existsSync(hooksJson)) return;
  if (
    isToolkitSentinelFor(fs.readFileSync(hooksJson, 'utf-8'), 'json-field', CLAUDE_HOOKS_SOURCES)
  ) {
    return;
  }
  throw new Error(
    `${plugin}: hooks/hooks.json exists and was not generated by aipm, so building would overwrite ` +
      `it. Port its hooks into hooks/claude.yaml, check the rebuilt file, and only then delete the original.`,
  );
}

interface Writer {
  contributor: string;
  locations: readonly OutputPath[];
  plugin?: PlannedPlugin;
}

interface BundleWriter extends Writer {
  kind: 'bundle';
  reserved?: true;
}

interface FileWriter extends Writer {
  kind: 'hook' | 'workspace';
  content: Buffer;
  emit: (path: string) => void;
  unchanged?: true;
  replacement?: true;
}

type PlannedWriter = BundleWriter | FileWriter;

function differentOutput(first: FileWriter, second: FileWriter): boolean {
  return !first.content.equals(second.content);
}

interface StagedBundle {
  output: string | undefined;
  location: OutputPath;
  writer: BundleWriter;
}

interface StagedHook {
  content: string;
  mode: number | undefined;
}

interface PlannedPlugin {
  pluginDir: string;
  bundles: DistBundle[];
  hooks: PluginHookArtifact[];
  targets: readonly TargetId[];
  durationMs: number;
}

/** Recursive cleanup must never descend into a mounted filesystem. */
function checkBundleMounts(file: Buffer, stat: fs.BigIntStats, device: bigint): void {
  if (!stat.isDirectory()) return;
  if (stat.dev !== device) {
    throw new Error(
      "Cannot remove bundle directory '" + file.toString() + "' on a mounted filesystem.",
    );
  }
  const prefix = Buffer.concat([file, Buffer.from(path.sep)]);
  for (const name of fs.readdirSync(file, { encoding: 'buffer' })) {
    const child = Buffer.concat([prefix, name]);
    checkBundleMounts(child, fs.lstatSync(child, { bigint: true }), device);
  }
}

function assertOutsidePluginSources(
  writer: PlannedWriter,
  { path: outputPath, entry, destination }: OutputPath,
  sources: readonly PluginSourcePath[],
): void {
  const overlap = sourceOverlap(
    sources,
    writer.kind === 'bundle' ? [entry] : [entry, destination],
    writer.kind === 'hook'
      ? sources.find(({ dir }) => dir === writer.plugin?.pluginDir)?.destination
      : undefined,
  );
  if (overlap === undefined) return;
  const { source, step } = overlap;
  const kind =
    writer.kind === 'bundle'
      ? 'Bundle'
      : writer.kind === 'hook'
        ? 'Hook output'
        : 'Workspace output';
  if (step === undefined) {
    throw new Error(
      `${kind} destination '${outputPath}' overlaps plugin source directory '${source.dir}' (${writer.contributor}).`,
    );
  }
  const component = step.stat?.isSymbolicLink() ? 'symlink' : 'directory';
  throw new Error(
    `${writer.kind === 'bundle' ? 'Bundle cleanup' : kind} at '${entry.path}' (${writer.contributor}) overlaps ${component} '${step.path}' used by plugin source '${source.dir}'.`,
  );
}

/** Check all repository writes together, then select the directory entries to unlink. */
function planOutputCleanup(
  repoRoot: string,
  writers: readonly PlannedWriter[],
  orphans: readonly string[],
  sources: readonly PluginSourcePath[],
  guard: SourceIdentityGuard,
  bundleInputs: readonly OutputPath[],
  paths: OutputPathResolver,
  staged: StagedDirectories,
  sharedMembers = new Map<FileWriter, Set<string>>(),
): string[] {
  const linkedInputs = bundleInputs.filter(({ links }) => links.length > 0);
  const survivesBundleCleanup = (input: PathEntry, spelling: string): boolean => {
    if (input.stat === undefined || input.stat.isSymbolicLink()) return false;
    const { entry, blockedBy } = paths.locate(input.path, false, staged);
    const replacement = entry.staged;
    if (blockedBy !== undefined || replacement == null) return false;
    if (input.stat.isDirectory()) return replacement.directory !== undefined;
    return (
      replacement.directory === undefined &&
      fs.readFileSync(spelling).equals(fs.readFileSync(replacement.source))
    );
  };
  const removedInput = (entry: PathEntry, replacingBundle = false): OutputPath | undefined =>
    linkedInputs.find(({ path, destination, links, ascendedDirectories }) =>
      [destination, ...links, ...ascendedDirectories].some(
        (input) =>
          input.staged === undefined &&
          !input.virtualDirectory &&
          containsPath(entry, input) &&
          !(replacingBundle && survivesBundleCleanup(input, path)),
      ),
    );
  const filePaths = new Map<string, { entry: PathEntry; writer: FileWriter }>();
  const destinations = new Map<string, FileWriter>();
  const inPlaceWrites = new Map<string, FileWriter>();
  const usedEntries = new Map<PathEntry, Set<PlannedWriter>>();
  const errors = new Set<string>();
  const trees: { entry: PathEntry; writer: BundleWriter }[] = [];
  const conflict = (first: PlannedWriter, second: PlannedWriter, at: string): void => {
    errors.add(
      `Build output collision at '${at}': ${first.contributor} and ${second.contributor}.`,
    );
  };
  const check = (operation: () => void): void => {
    try {
      operation();
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      errors.add(error.message);
    }
  };

  for (const writer of writers) {
    const start = performance.now();
    for (const location of writer.locations) {
      const {
        path: outputPath,
        entry,
        destination,
        links,
        ascendedDirectories,
        blockedBy,
      } = location;
      if (writer.kind === 'bundle' ? !writer.reserved : !writer.unchanged) {
        check(() => {
          assertOutsidePluginSources(writer, location, sources);
        });
      }

      const usedLinks =
        writer.kind === 'bundle' && !writer.reserved
          ? paths.locate(location.path, false)
          : { links, ascendedDirectories };
      for (const step of [...usedLinks.links, ...usedLinks.ascendedDirectories]) {
        const users = usedEntries.get(step) ?? new Set<PlannedWriter>();
        users.add(writer);
        usedEntries.set(step, users);
      }
      if (writer.kind === 'bundle') {
        if (writer.reserved) {
          trees.push({ entry, writer });
          if (destination.identity !== entry.identity) {
            trees.push({ entry: destination, writer });
          }
          continue;
        }
        if (entry.stat?.isDirectory()) {
          const stat = entry.stat;
          inventoryAccess(outputPath, () => {
            const device = fs.statSync(path.dirname(outputPath), { bigint: true }).dev;
            checkBundleMounts(Buffer.from(outputPath), stat, device);
          });
        }
        const input = removedInput(entry, true);
        if (input !== undefined) {
          errors.add(
            `Bundle cleanup at '${entry.path}' would remove an entry used by bundle input '${input.path}'.`,
          );
        }
        for (const tree of trees) {
          if (tree.writer !== writer && pathsOverlap(tree.entry, entry)) {
            conflict(tree.writer, writer, entry.path);
          }
        }
        trees.push({ entry, writer });
      } else {
        const stat = destination.stat;
        if (writer.kind === 'workspace' && !writer.unchanged) {
          const content = writer.content;
          check(() => {
            for (const input of bundleInputs) {
              const read = input.destination;
              if (!read.stat?.isFile() || read.staged != null) continue;
              const sameFile =
                read.identity === destination.identity ||
                (read.stat.dev === stat?.dev && read.stat.ino === stat.ino);
              if (sameFile && !fs.readFileSync(input.path).equals(content)) {
                errors.add(
                  `${writer.contributor} at '${outputPath}' would change bundle input '${input.path}'.`,
                );
              }
            }
          });
        }
        if (stat?.isFile() && stat.nlink > 1n && writer.replacement === undefined) {
          const inode = `${String(stat.dev)}:${String(stat.ino)}`;
          const previous = inPlaceWrites.get(inode);
          if (previous !== undefined && differentOutput(previous, writer)) {
            conflict(previous, writer, destination.path);
          }
          if (previous === undefined) inPlaceWrites.set(inode, writer);
        }
        const key = destination.identity;
        const previous = destinations.get(key);
        if (previous !== undefined && previous !== writer) {
          if (differentOutput(previous, writer)) conflict(previous, writer, destination.path);
        }
        if (previous === undefined) destinations.set(key, writer);
        for (const file of [entry, destination]) {
          filePaths.set(file.identity, { entry: file, writer });
        }
      }

      if (blockedBy !== undefined) {
        errors.add(
          `Cannot emit ${writer.contributor} at '${outputPath}': '${blockedBy}' is not a directory.`,
        );
      }
      if (
        (writer.kind !== 'bundle' &&
          !sharedMembers.get(writer)?.has(destination.identity) &&
          ((destination.stat !== undefined && !destination.stat.isFile()) ||
            (entry.stat?.isSymbolicLink() &&
              destination.stat === undefined &&
              !fs.existsSync(path.dirname(destination.path))))) ||
        (writer.kind === 'bundle' && entry.stat?.isSymbolicLink() && destination.stat === undefined)
      ) {
        errors.add(
          `Cannot emit ${writer.contributor} at '${outputPath}': incompatible existing entry.`,
        );
      }
    }
    if (writer.plugin !== undefined) writer.plugin.durationMs += performance.now() - start;
  }

  for (const { entry, writer } of filePaths.values()) {
    const start = performance.now();
    for (const parent of entry.ancestors) {
      const ancestor = filePaths.get(parent);
      if (ancestor !== undefined) conflict(ancestor.writer, writer, ancestor.entry.path);
    }
    for (const tree of trees) {
      if (pathsOverlap(tree.entry, entry) && !sharedMembers.get(writer)?.has(entry.identity)) {
        conflict(tree.writer, writer, entry.path);
      }
    }
    if (writer.plugin !== undefined) writer.plugin.durationMs += performance.now() - start;
  }
  for (const tree of trees) {
    const start = performance.now();
    for (const [step, users] of usedEntries) {
      if (!containsPath(tree.entry, step)) continue;
      for (const writer of users) {
        if (
          writer !== tree.writer &&
          !(writer.kind === 'bundle' && writer.reserved && tree.writer.reserved)
        ) {
          conflict(tree.writer, writer, step.path);
        }
      }
    }
    const plan = tree.writer.plugin;
    if (plan !== undefined) plan.durationMs += performance.now() - start;
  }

  const cleanup = new Map<string, string>();
  for (const orphan of orphans) {
    check(() => {
      const { entry, links, ascendedDirectories } = paths.locate(orphan, false);
      if (
        entry.stat === undefined ||
        filePaths.has(entry.identity) ||
        [...usedEntries.keys()].some((step) => step.identity === entry.identity) ||
        trees.some(
          (tree) =>
            pathsOverlap(tree.entry, entry) ||
            [...links, ...ascendedDirectories].some((step) => containsPath(tree.entry, step)),
        )
      ) {
        return;
      }
      assertOutputParents(repoRoot, orphan, paths, guard);
      const overlap = sourceOverlap(sources, [entry]);
      if (overlap !== undefined) {
        throw new Error(
          `Workspace cleanup at '${orphan}' overlaps plugin source '${overlap.source.dir}'.`,
        );
      }
      const input = removedInput(entry);
      if (input !== undefined) {
        throw new Error(
          `Workspace cleanup at '${orphan}' would remove an entry used by bundle input '${input.path}'.`,
        );
      }
      if (entry.stat.isDirectory()) {
        throw new Error(`Cannot unlink workspace output '${orphan}': it is a directory.`);
      }
      cleanup.set(entry.identity, orphan);
    });
  }
  if (errors.size > 0) throw new Error([...errors].join('\n'));
  return [...cleanup.values()];
}

/** Install bundle members in an empty directory on the output filesystem. */
function stageBundle(
  output: string,
  destination: string,
  location: OutputPath,
  contributor: string,
): string[] {
  const contributors = new Map<bigint, string>();
  const files: string[] = [];
  const copy = (directory: string, parent: string): void => {
    for (const member of fs.readdirSync(directory, { withFileTypes: true })) {
      const source = path.join(directory, member.name);
      const into = path.join(parent, member.name);
      const relative = path.relative(output, source);
      try {
        if (member.isDirectory()) fs.mkdirSync(into);
        else fs.copyFileSync(source, into, fs.constants.COPYFILE_EXCL);
        contributors.set(fs.lstatSync(into, { bigint: true }).ino, relative);
      } catch (error) {
        if (!hasErrorCode(error, 'EEXIST')) throw error;
        const existing = fs.lstatSync(into, { bigint: true });
        const first = contributors.get(existing.ino);
        if (first === undefined) throw error;
        const conflict = () =>
          new Error(
            `Build output collision at '${path.join(location.path, first)}': ${contributor} contains '${first}' and '${relative}'.`,
          );
        if (member.isDirectory() !== existing.isDirectory()) throw conflict();
        if (!member.isDirectory()) {
          if (!fs.readFileSync(into).equals(fs.readFileSync(source))) throw conflict();
        }
      }
      if (member.isDirectory()) copy(source, into);
      else files.push(relative);
    }
  };
  copy(output, destination);
  return files;
}

/** Compare staged entries using native lookups in both trees. */
function equalBundleTrees(first: string, second: string): boolean {
  const names = fs.readdirSync(first, { withFileTypes: true });
  return (
    names.length === fs.readdirSync(second).length &&
    names.every((member) => {
      const left = path.join(first, member.name);
      const right = path.join(second, member.name);
      const entry = fs.lstatSync(right, { throwIfNoEntry: false });
      if (member.isDirectory())
        return entry?.isDirectory() === true && equalBundleTrees(left, right);
      return entry?.isFile() === true && fs.readFileSync(left).equals(fs.readFileSync(right));
    })
  );
}

/** Describe a bundle using its staged directory entries and native lookups. */
function installedBundle(source: string, name: string): StagedBundleEntry {
  if (!fs.lstatSync(source).isDirectory()) return { source, name };
  return {
    source,
    name,
    directory: {
      names: () => fs.readdirSync(source),
      lookup: (child) => {
        const file = path.join(source, child);
        return fs.lstatSync(file, { throwIfNoEntry: false }) === undefined
          ? undefined
          : installedBundle(file, child);
      },
    },
  };
}

function copyBundle(
  output: string,
  destination: string,
  contributor: string,
  guard: SourceIdentityGuard,
): void {
  const collision = (file: string): never => {
    throw Object.assign(new Error(`Build output collision at '${file}': ${contributor}.`), {
      code: 'EEXIST',
    });
  };
  const copy = (directory: string, destination: string): void => {
    const existing = fs.lstatSync(destination, { throwIfNoEntry: false });
    if (existing !== undefined && !existing.isDirectory()) collision(destination);
    if (existing === undefined) {
      guard.checkCreateParent(path.dirname(destination));
      fs.mkdirSync(destination, { recursive: true });
    }
    for (const member of fs.readdirSync(directory, { withFileTypes: true })) {
      const stagedPath = path.join(directory, member.name);
      const file = path.join(destination, member.name);
      if (member.isDirectory()) {
        copy(stagedPath, file);
        continue;
      }
      const source = stagedPath;
      const entry = fs.lstatSync(file, { throwIfNoEntry: false });
      if (entry === undefined) {
        guard.checkCreateParent(path.dirname(file));
        fs.copyFileSync(source, file, fs.constants.COPYFILE_EXCL);
      } else if (!entry.isFile() || !fs.readFileSync(file).equals(fs.readFileSync(source))) {
        collision(file);
      }
    }
  };

  if (fs.existsSync(output)) copy(output, destination);
}

function emitBundle(
  { output, location, writer: { contributor } }: StagedBundle,
  guard: SourceIdentityGuard,
  repoRoot: string,
  paths: OutputPathResolver,
): void {
  assertOutputParents(repoRoot, location.path, paths, guard);
  if (fs.lstatSync(location.path, { throwIfNoEntry: false }) !== undefined) {
    if (location.entry.stat === undefined) {
      throw new Error(`Build output collision at '${location.path}': ${contributor}.`);
    }
    guard.checkTree(location.path);
    guard.removeTree(location.path);
  }
  if (output !== undefined) copyBundle(output, location.path, contributor, guard);
}

/** Record the installed hook artifacts and bundles in build order. */
function buildOnePlugin(
  { pluginDir, bundles, hooks, durationMs }: PlannedPlugin,
  bundleMembers: ReadonlyMap<DistBundle, readonly string[]>,
): BuildResult {
  const start = performance.now();
  const pluginName = path.basename(pluginDir);
  const artifacts: GeneratedFile[] = [];

  for (const hookArtifact of hooks) {
    artifacts.push({
      path: hookArtifact.absPath,
      source: `${pluginName}/${hookArtifact.source}`,
      target: hookArtifact.target,
    });
  }

  // ── dist/** bundle trees (sentinel-less, byte-parity with oracle) ──────────
  for (const bundle of bundles) {
    for (const rel of bundleMembers.get(bundle) ?? []) {
      artifacts.push({
        path: path.join(bundle.destDir, rel),
        source: pluginName,
        target: bundle.target,
      });
    }
  }

  // codex / vercel emit no mechanical build output — nothing to do. (cursor's hooks/cursor.json
  // is emitted above via computePluginHookArtifacts; it has no dist bundle.)

  return {
    plugin: pluginName,
    pluginDir,
    artifacts,
    durationMs: durationMs + (performance.now() - start),
  };
}

// ---------------------------------------------------------------------------
// Generator-version downgrade guard (§4.3.1)
// ---------------------------------------------------------------------------

/** Read stamps from the existing hook files this build is about to replace. */
function collectStampedArtifacts(
  repoRoot: string,
  pluginDir: string,
  artifacts: readonly PluginHookArtifact[],
): StampedArtifact[] {
  const stamped: StampedArtifact[] = [];
  for (const artifact of artifacts) {
    if (!fs.existsSync(artifact.absPath)) continue;
    const onDisk = fs.readFileSync(artifact.absPath, 'utf-8');
    const version = readSentinelVersion(onDisk, artifact.sentinelMode);
    if (version !== undefined) {
      stamped.push({ path: path.relative(repoRoot, artifact.absPath), version });
    }
  }
  // The old in-plugin Gemini hooks file carried an inline stamp.
  const hooksJson = path.join(pluginDir, 'hooks', CLAUDE_HOOKS_FILENAME);
  if (artifacts.some((a) => a.absPath === hooksJson) && fs.existsSync(hooksJson)) {
    const onDisk = fs.readFileSync(hooksJson, 'utf-8');
    const version = isToolkitSentinelFor(onDisk, 'json-field', CLAUDE_HOOKS_SOURCES)
      ? readSentinelVersion(onDisk, 'json-field')
      : undefined;
    if (version !== undefined) {
      stamped.push({ path: path.relative(repoRoot, hooksJson), version });
    }
  }
  return stamped;
}

interface WorkspaceOutput {
  files: FileWriter[];
  manifest: FileWriter | undefined;
  orphans: string[];
  findings: Finding[];
  conflicts: Finding[];
  conflictingLocations: OutputPath[];
  artifacts: GeneratedFile[];
}

/** Plan workspace output using the installed plugin artifacts and loaded workspace config. */
function planWorkspaceOutput(
  repoRoot: string,
  plugins: readonly RegistryPluginInfo[],
  paths: OutputPathResolver,
  workspace: AipmWorkspace,
  guard: SourceIdentityGuard,
  priorTracked: readonly string[],
  rootArtifacts: RootArtifacts = computeRootArtifacts(repoRoot, plugins, undefined, false, guard),
): WorkspaceOutput {
  const registryFiles = computeRegistryArtifacts(repoRoot, plugins, workspace).map((registry) => ({
    owner: registry.target,
    relPath: path.relative(repoRoot, registry.absPath).split(path.sep).join('/'),
    content: Buffer.from(registry.expectedContent),
  }));
  for (const { relPath } of [...rootArtifacts.files, ...registryFiles]) {
    assertOutputParents(repoRoot, path.join(repoRoot, relPath), paths, guard);
  }
  for (const rel of priorTracked) {
    assertOutputParents(repoRoot, path.join(repoRoot, rel), paths, guard);
  }
  const root = planRootArtifacts(
    repoRoot,
    rootArtifacts,
    registryFiles.filter(({ owner }) => isRootRegistryTarget(owner)),
    priorTracked,
    paths,
  );
  const files: FileWriter[] = [];
  const artifacts: GeneratedFile[] = [];
  const add = (
    file: RootArtifactFile,
    contributor: string,
    target: GeneratedFileTarget,
    locations: OutputPath[],
  ): void => {
    files.push(workspaceWriter(contributor, locations, file.content));
    artifacts.push({ path: path.join(repoRoot, file.relPath), target });
  };
  for (const file of registryFiles) {
    if (isRootRegistryTarget(file.owner)) continue;
    add(file, 'the ' + file.owner + ' registry', file.owner, [
      paths.locate(path.join(repoRoot, file.relPath)),
    ]);
  }
  for (const file of root.files) {
    files.push(workspaceWriter(rootArtifactSource(file), file.locations, file.content));
  }
  for (const { relPath, owner } of root.records) {
    artifacts.push({ path: path.join(repoRoot, relPath), target: owner });
  }
  const manifestPath = rootManifestPath(repoRoot);
  const writeManifest = root.files.length > 0 || fs.existsSync(manifestPath);
  if (writeManifest) assertOutputParents(repoRoot, manifestPath, paths, guard);
  const manifest = writeManifest
    ? workspaceWriter(
        'the generated-root manifest',
        [paths.locate(manifestPath)],
        Buffer.from(serializeRootManifest(root.files.flatMap(({ trackedPaths }) => trackedPaths))),
      )
    : undefined;
  if (root.files.length > 0) artifacts.push({ path: manifestPath, target: 'shared' });
  return {
    files,
    manifest,
    artifacts,
    findings: root.findings,
    conflicts: root.conflicts,
    conflictingLocations: root.conflictingLocations,
    orphans: [
      ...priorTracked.map((rel) => path.join(repoRoot, rel)),
      ...managedVendorRegistryPaths(repoRoot),
    ],
  };
}

function workspaceWriter(
  contributor: string,
  locations: OutputPath[],
  content: Buffer,
): FileWriter {
  return {
    kind: 'workspace',
    contributor,
    locations,
    content,
    emit: (file) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const flag = fs.existsSync(file) ? 'w' : 'wx';
      fs.writeFileSync(file, content, { flag });
    },
  };
}

function assertBuildValidation(findings: Finding[]): void {
  const hard = findings.filter(({ severity }) => severity === 'hard');
  if (hard.length === 0) return;
  const summary = hard
    .map((f) => '  [' + (f.plugin ?? '?') + '] ' + f.code + ': ' + f.message)
    .join('\n');
  throw Object.assign(
    new Error('Build produced ' + String(hard.length) + ' hard validation finding(s):\n' + summary),
    { code: 'AIPM_BUILD_VALIDATION', findings },
  );
}

function workspacePathOverlapsBundle(location: OutputPath, bundle: PathEntry): boolean {
  return (
    [location.entry, location.destination].some((entry) => pathsOverlap(bundle, entry)) ||
    [...location.links, ...location.ascendedDirectories].some((step) => containsPath(bundle, step))
  );
}

/**
 * A workspace artifact can reach a bundle through a symlink or a relocated dist directory.
 * Check the managed output directories before replacing bundles. Unrelated bundles are
 * installed before evaluating workspace config, which can read their files.
 */
function bundlesReachedFromWorkspace(
  repoRoot: string,
  paths: OutputPathResolver,
  bundles: readonly OutputPath[],
  nativeFiles: readonly RootArtifactFile[] | undefined,
  projectNativeFiles: () => readonly RootArtifactFile[],
): { native: Set<string>; registries: Set<string> } {
  const native = new Set<string>();
  const registries = new Set<string>();
  const visit = (
    file: string,
    overlaps: Set<string>,
    directory: boolean,
    ancestors: readonly string[] = [],
  ): void => {
    let location: OutputPath;
    try {
      location = inventoryAccess(file, () => paths.locate(file));
    } catch (error) {
      if (
        error instanceof SymlinkLoopError ||
        hasErrorCode(error, 'ENOENT', 'ENOTDIR', 'ELOOP', 'ENAMETOOLONG')
      )
        return;
      throw error;
    }
    const { destination } = location;
    for (const bundle of bundles) {
      if (workspacePathOverlapsBundle(location, bundle.entry)) overlaps.add(bundle.path);
    }
    if (!directory || !destination.stat?.isDirectory() || ancestors.includes(destination.identity))
      return;
    // A link inside this directory can reach a different bundle.
    const names = inventoryAccess(file, () => fs.readdirSync(file));
    for (const name of names)
      visit(path.join(file, name), overlaps, true, [...ancestors, destination.identity]);
  };
  for (const file of [...managedRegistryPaths(repoRoot), rootManifestPath(repoRoot)]) {
    visit(file, registries, false);
  }
  const visitFiles = (files: readonly RootArtifactFile[]): void => {
    for (const { relPath } of files) visit(path.join(repoRoot, relPath), native, false);
  };
  if (nativeFiles !== undefined) {
    visitFiles(nativeFiles);
  } else if (bundles.length > 0) {
    // An unbuilt plugin envelope may read installed output. Resolve possible native files only
    // when the workspace paths could affect a bundle, keeping the envelope load after emission.
    let inaccessible: Error | undefined;
    try {
      for (const file of [
        'GEMINI.md',
        'gemini-extension.json',
        'POWER.md',
        'mcp.json',
        'hooks/hooks.json',
      ]) {
        visit(path.join(repoRoot, file), native, false);
      }
      for (const dir of ['agents', 'commands', 'skills', 'steering', '.kiro/agents']) {
        visit(path.join(repoRoot, dir), native, true);
      }
    } catch (error) {
      if (!(error instanceof Error) || !hasErrorCode(error.cause, 'EACCES', 'EPERM')) throw error;
      inaccessible = error;
    }
    if (native.size > 0 || inaccessible !== undefined) {
      let possibleFiles: readonly RootArtifactFile[] | undefined;
      try {
        possibleFiles = projectNativeFiles();
      } catch {
        if (inaccessible !== undefined) throw inaccessible;
      }
      if (possibleFiles !== undefined) {
        native.clear();
        visitFiles(possibleFiles);
      }
    }
  }
  return { native, registries };
}

function matchesBundleMember(
  content: Buffer,
  location: OutputPath,
  paths: OutputPathResolver,
  staged: StagedDirectories,
): boolean {
  const { destination: member } = paths.locate(location.path, true, staged);
  return (
    member.stat?.isFile() === true &&
    content.equals(fs.readFileSync(member.staged?.source ?? location.path))
  );
}

function sharedBundleMembers(
  files: readonly FileWriter[],
  bundles: readonly PlannedWriter[],
  paths: OutputPathResolver,
  staged: StagedDirectories,
): Map<FileWriter, Set<string>> {
  const shared = new Map<FileWriter, Set<string>>();
  for (const writer of files) {
    for (const location of writer.locations) {
      const tree = bundles.find(
        (bundle) =>
          bundle.kind === 'bundle' &&
          bundle.locations.some(
            ({ entry, destination }) =>
              containsPath(entry, location.destination) ||
              containsPath(destination, location.destination),
          ),
      );
      if (tree === undefined) continue;
      if (matchesBundleMember(writer.content, location, paths, staged)) {
        const entries = shared.get(writer) ?? new Set<string>();
        entries.add(location.destination.identity);
        shared.set(writer, entries);
      }
    }
  }
  return shared;
}

function createOutputStage(parent: string, guard: SourceIdentityGuard): StagingDirectory {
  const directory = path.join(parent, '.aipm-stage-' + randomUUID());
  fs.mkdirSync(directory, { mode: 0o700 });
  return new StagingDirectory(directory, guard);
}

/** Mirror pending destinations under their nearest existing directory. */
class OutputStaging {
  private readonly roots = new Map<string, StagingDirectory>();

  constructor(
    private readonly repoRoot: string,
    private readonly paths: OutputPathResolver,
    private readonly guard: SourceIdentityGuard,
  ) {}

  file(file: string, claimDirectory?: (file: string) => void): string {
    assertOutputParents(this.repoRoot, file, this.paths, this.guard);
    const parts = [path.basename(file)];
    let parent = this.paths.locate(path.dirname(file)).destination;
    while (parent.stat === undefined) {
      parts.unshift(path.basename(parent.path));
      parent = this.paths.locate(path.dirname(parent.path)).destination;
    }
    let root = this.roots.get(parent.identity);
    if (root === undefined) {
      this.guard.checkCreateParent(parent.path);
      root = createOutputStage(parent.path, this.guard);
      this.roots.set(parent.identity, root);
    }
    let directory = root.directory;
    for (const part of parts.slice(0, -1)) {
      directory = path.join(directory, part);
      if (claimDirectory !== undefined) claimDirectory(directory);
      else fs.mkdirSync(directory, { recursive: true });
    }
    return path.join(directory, parts.at(-1) ?? '');
  }

  isStage(file: string): boolean {
    if (!path.basename(file).startsWith('.aipm-stage-')) return false;
    const parent = this.paths.locate(path.dirname(file)).destination;
    return path.basename(this.roots.get(parent.identity)?.directory ?? '') === path.basename(file);
  }

  remove(): void {
    const failures: unknown[] = [];
    for (const root of this.roots.values()) {
      try {
        root.remove();
      } catch (error) {
        failures.push(error);
      }
    }
    this.roots.clear();
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) {
      throw new AggregateError(failures, failures.map(String).join('\n'));
    }
  }
}

/** Stage plugin outputs and check their ownership before emission. */
async function buildWithPreflight(
  targetPath: string,
  discovery: Discovery,
  inventory: ReturnType<typeof inventoryOutputPaths>,
  configCache: ConfigCache,
  makeStagingDirectory: () => StagingDirectory,
  bundlesOnDisk: OutputStaging,
  guard: SourceIdentityGuard,
  opts: BuildOptions | undefined,
): Promise<BuildResult[]> {
  const { repoRoot, pluginDirs, distDir } = discovery;
  const pluginBuilds: PlannedPlugin[] = [];
  for (const pluginDir of pluginDirs) {
    const start = performance.now();
    const { targets } = await loadPluginConfig(pluginDir, configCache);
    const bundles = computeDistBundles(pluginDir, distDir, targets);
    pluginBuilds.push({
      pluginDir,
      hooks: [],
      bundles,
      targets,
      durationMs:
        performance.now() -
        start +
        (inventory.sources.find(({ dir }) => dir === pluginDir)?.durationMs ?? 0),
    });
  }
  const paths = new OutputPathResolver();
  protectTempInputs(
    pluginBuilds.flatMap(({ bundles }) =>
      bundles.map(({ destDir }) => {
        assertOutputParents(repoRoot, destDir, paths, guard);
        return inventoryAccess(destDir, () => paths.locate(destDir).destination);
      }),
    ),
  );
  const workspaceCandidate = hasWorkspaceConfig(repoRoot, false);
  const manifestPath = rootManifestPath(repoRoot);
  const priorTracked = workspaceCandidate
    ? inventoryAccess(manifestPath, () => readRootManifestPaths(repoRoot, true))
    : [];
  if (priorTracked.length > 0) assertOutputParents(repoRoot, manifestPath, paths, guard);
  for (const rel of priorTracked) {
    const file = path.join(repoRoot, rel);
    assertOutputParents(repoRoot, file, paths, guard);
  }
  const selective = path.resolve(targetPath) !== repoRoot;
  const single = selective ? pluginBuilds[0] : undefined;
  const { sources } = inventory;
  const writers: PlannedWriter[] = [];

  const files = new Map<PluginHookArtifact, FileWriter>();
  const registerFile = (file: Parameters<typeof files.set>[0], writer: FileWriter): void => {
    files.set(file, writer);
    writers.push(writer);
  };

  const bundleInputs: OutputPath[] = [];
  const stagedHooks = new Map<string, StagedHook>();
  const staged = {
    parents: new Map<string, Set<string>>(),
    bundles: new Map<string, StagedBundleEntry | null>(),
  };
  const stageName = (absPath: string): void => {
    let child = absPath;
    while (child !== path.dirname(child)) {
      const parent = paths.locate(path.dirname(child)).destination;
      const names = staged.parents.get(parent.identity) ?? new Set<string>();
      names.add(path.basename(child));
      staged.parents.set(parent.identity, names);
      if (parent.stat !== undefined) break;
      child = parent.path;
    }
  };
  let currentBundle: { location: OutputPath; output: string } | undefined;
  const source = new BundleSource(
    (src, optional) => {
      let location: OutputPath;
      try {
        location = paths.locate(src, true, staged);
      } catch (error) {
        if (
          optional &&
          !fs.existsSync(src) &&
          (error instanceof SymlinkLoopError ||
            hasErrorCode(error, 'EACCES', 'EPERM', 'ENAMETOOLONG', 'ENOTDIR', 'ELOOP'))
        )
          return undefined;
        throw error;
      }
      if (!optional) bundleInputs.push(location);
      const { destination, blockedBy, entry } = location;
      if (currentBundle !== undefined && containsPath(currentBundle.location.entry, destination)) {
        const relative = path.relative(currentBundle.location.entry.path, destination.path);
        return { path: path.join(currentBundle.output, relative), pending: true };
      }
      if (blockedBy !== undefined) {
        if (optional) return undefined;
        return { path: src };
      }
      const hook = stagedHooks.get(destination.identity);
      return {
        path:
          destination.staged === null
            ? path.join(makeStagingDirectory().directory, 'missing')
            : (destination.staged?.source ?? src),
        ...(entry.staged === null && staged.bundles.has(entry.identity) ? { removed: true } : {}),
        ...(destination.virtualDirectory ? { directory: [] } : {}),
        ...(destination.staged?.directory === undefined
          ? {}
          : {
              directory: [...destination.staged.directory.names()],
            }),
        ...(hook === undefined ? {} : { hook }),
      };
    },
    (dir) => {
      const destination = paths.locate(dir, true, staged).destination;
      return destination.staged === undefined
        ? (staged.parents.get(destination.identity) ?? [])
        : [];
    },
    (file) => bundlesOnDisk.isStage(file),
  );

  const hookPaths: string[] = [];
  const bundleClaims = new Map<string, StagedBundle>();
  const stagedBundles = new Map<DistBundle, StagedBundle>();
  const bundleMembers = new Map<DistBundle, string[]>();
  const stamped: StampedArtifact[] = [];
  const version = getGeneratorVersion();
  for (const plan of pluginBuilds) {
    const start = performance.now();
    const { pluginDir, targets, bundles } = plan;
    const plugin = path.basename(pluginDir);
    const hooks = computePluginHookArtifacts(pluginDir, targets, version, source);
    assertHookArtifactsInsidePlugin(pluginDir, hooks);
    assertClaudeHooksFileOwned(pluginDir, hooks);
    stamped.push(...collectStampedArtifacts(repoRoot, pluginDir, hooks));
    plan.hooks = hooks;
    for (const hook of hooks) {
      hookPaths.push(hook.absPath);
      const location = paths.locate(hook.absPath);
      const { destination } = location;
      stageName(destination.path);
      stagedHooks.set(destination.identity, {
        content: hook.expectedContent,
        mode: hook.executable
          ? 0o755
          : destination.stat === undefined
            ? undefined
            : Number(destination.stat.mode),
      });
      const sidecar =
        hook.absPath === sidecarPath(path.join(pluginDir, 'hooks', CLAUDE_HOOKS_FILENAME));
      const unchanged =
        sidecar &&
        destination.stat !== undefined &&
        fs.readFileSync(destination.path, 'utf-8') === hook.expectedContent;
      const replacement = sidecar && !unchanged;
      registerFile(hook, {
        kind: 'hook',
        ...(unchanged ? { unchanged: true } : {}),
        ...(replacement ? { replacement: true } : {}),
        plugin: plan,
        content: Buffer.from(hook.expectedContent),
        emit: () => {
          if (unchanged) return;
          if (replacement) {
            writeHookMarker(
              hook.absPath,
              hook.expectedContent,
              destination.stat,
              makeStagingDirectory,
              guard,
              hookPaths,
            );
          } else {
            writeFileEnsuringDir(hook.absPath, hook.expectedContent);
          }
          if (hook.executable) fs.chmodSync(hook.absPath, 0o755);
        },
        contributor: `${hook.target} hook output from plugin '${plugin}'`,
        locations: [location],
      });
    }
    for (const bundle of bundles) {
      const location = paths.locate(bundle.destDir);
      const contributor = `${bundle.target} bundle from plugin '${plugin}'`;
      const writer: BundleWriter = {
        kind: 'bundle',
        plugin: plan,
        contributor,
        locations: [location],
      };
      assertOutsidePluginSources(writer, location, sources);
      if (location.blockedBy !== undefined) {
        throw new Error(
          `Cannot emit ${contributor} at '${location.path}': '${location.blockedBy}' is not a directory.`,
        );
      }
      const name = path.basename(location.entry.path);
      if (!staged.bundles.has(location.entry.identity)) {
        staged.bundles.set(location.entry.identity, null);
      }
      const transform = transformBundle(repoRoot, 'aipm-build-', guard, (into) => {
        currentBundle = { location, output: into };
        try {
          regenerateStagedBundle(source, pluginDir, into, bundle.target, guard);
        } finally {
          currentBundle = undefined;
        }
      });
      const publication: StagedBundle = { output: undefined, location, writer };
      let owner = publication;
      try {
        if (fs.existsSync(transform.output)) {
          assertOutputParents(repoRoot, bundle.destDir, paths, guard);
          const parent = path.dirname(bundle.destDir);
          if (!fs.existsSync(parent)) {
            guard.checkCreateParent(parent);
            fs.mkdirSync(parent, { recursive: true });
          }
          const entry = paths.locate(bundle.destDir, false).entry;
          const local = bundlesOnDisk.file(bundle.destDir);
          try {
            fs.mkdirSync(local);
          } catch (error) {
            if (!hasErrorCode(error, 'EEXIST')) throw error;
            const first = bundleClaims.get(paths.locate(local).entry.identity);
            if (first?.output === undefined) throw error;
            const comparison = createOutputStage(path.dirname(local), guard);
            try {
              bundleMembers.set(
                bundle,
                stageBundle(transform.output, comparison.directory, location, contributor),
              );
              if (!equalBundleTrees(first.output, comparison.directory)) {
                throw new Error(
                  `Build output collision at '${location.path}': ${first.writer.contributor} and ${contributor}.`,
                );
              }
              owner = first;
              owner.writer.locations = [...owner.writer.locations, location];
            } finally {
              comparison.remove();
            }
          }
          if (owner === publication) {
            bundleMembers.set(bundle, stageBundle(transform.output, local, location, contributor));
            publication.output = local;
            bundleClaims.set(paths.locate(local).entry.identity, publication);
          }
          const members = installedBundle(local, name);
          staged.bundles.set(location.entry.identity, members);
          staged.bundles.set(entry.identity, members);
          stageName(location.entry.path);
        }
      } finally {
        transform.remove();
      }
      if (owner === publication) {
        writers.push(writer);
        stagedBundles.set(bundle, publication);
      }
    }
    plan.durationMs += performance.now() - start;
  }

  assertGeneratorNotDowngraded(version, stamped, opts?.forceDowngrade);

  const siblingDiscoveryStart = performance.now();
  const siblingDirs = (dirs: readonly string[]): string[] => {
    if (single === undefined) return [];
    const selected = paths.locate(single.pluginDir).destination.identity;
    return dirs.filter(
      (dir) => dir !== single.pluginDir && paths.locate(dir).destination.identity !== selected,
    );
  };
  const reserve = (pluginDir: string, bundle: DistBundle, location: OutputPath): BundleWriter => ({
    kind: 'bundle',
    reserved: true,
    contributor: `${bundle.target} bundle from plugin '${path.basename(pluginDir)}'`,
    locations: [location],
  });
  const selectedLocations = writers.flatMap((writer) =>
    writer.kind === 'bundle' ? writer.locations : [],
  );
  for (const pluginDir of siblingDirs(sources.map(({ dir }) => dir))) {
    const candidates = computeDistBundles(pluginDir, distDir, SINGLE_ARTIFACT_HOSTS).flatMap(
      (bundle) => {
        const location = inventory.bundles.get(bundle.destDir);
        if (location === undefined) return [];
        const overlaps = selectedLocations.some(
          ({ entry }) =>
            pathsOverlap(entry, location.entry) ||
            pathsOverlap(entry, location.destination) ||
            [...location.links, ...location.ascendedDirectories].some((step) =>
              containsPath(entry, step),
            ),
        );
        return overlaps ? [{ bundle, location }] : [];
      },
    );
    if (candidates.length === 0) continue;
    // This read is only for bundle ownership. Workspace collection loads sibling configs
    // against installed artifacts using the build's config cache.
    const { targets } = await loadPluginConfig(pluginDir, createConfigCache()).catch(
      (error: unknown) => {
        if (!(error instanceof ConfigLoadError)) throw error;
        return { targets: SINGLE_ARTIFACT_HOSTS };
      },
    );
    writers.unshift(
      ...candidates
        .filter(({ bundle }) => targets.some((target) => target === bundle.target))
        .map(({ bundle, location }) => reserve(pluginDir, bundle, location)),
    );
  }
  if (single !== undefined) single.durationMs += performance.now() - siblingDiscoveryStart;

  planOutputCleanup(repoRoot, writers, [], sources, guard, bundleInputs, paths, staged);
  for (const { location } of stagedBundles.values()) guard.checkTree(location.path);

  // Look up each spelling again once earlier writers have created their entries.
  const emitted = new Map<string, FileWriter>();
  const emit = (writer: FileWriter | undefined, resolver = paths): void => {
    if (writer === undefined) return;
    for (const location of writer.locations) {
      if (writer.kind === 'workspace')
        assertOutputParents(repoRoot, location.path, resolver, guard);
      const { destination, entry } = resolver.locate(location.path);
      if (destination.stat !== undefined) {
        const previous = emitted.get(destination.identity);
        if (previous !== undefined) {
          if (!differentOutput(previous, writer)) continue;
          throw new Error(
            `Build output collision at '${location.path}': ${previous.contributor} and ${writer.contributor}.`,
          );
        }
        if (location.destination.stat === undefined) {
          throw new Error(`Build output collision at '${location.path}': ${writer.contributor}.`);
        }
      }
      guard.check(location.path, writer.kind === 'hook' ? location.path : undefined);
      if (entry.stat?.isSymbolicLink()) guard.check(destination.path);
      if (writer.kind !== 'hook') guard.checkCreateParent(path.dirname(location.path));
      writer.emit(location.path);
      emitted.set(resolver.locate(location.path).destination.identity, writer);
    }
  };
  const plannedBundles = [...stagedBundles.values()].flatMap(({ writer }) => writer.locations);
  let stagedRoot: RootArtifacts | undefined;
  let workspaceDirs: string[] = [];
  if (workspaceCandidate) {
    workspaceDirs = selective ? (await discoverPlugins(repoRoot)).pluginDirs : pluginDirs;
    if (workspaceDirs.every((dir) => configCache.has(dir))) {
      stagedRoot = computeRootArtifacts(
        repoRoot,
        await collectRegistryPlugins(repoRoot, workspaceDirs, configCache),
        source,
        false,
        guard,
      );
    }
  }
  for (const { relPath } of stagedRoot?.files ?? []) {
    assertOutputParents(repoRoot, path.join(repoRoot, relPath), paths, guard);
  }
  const deferredPaths = workspaceCandidate
    ? bundlesReachedFromWorkspace(repoRoot, paths, plannedBundles, stagedRoot?.files, () => {
        const inputs = bundleInputs.length;
        try {
          return workspaceDirs.flatMap(
            (dir) =>
              computeRootArtifacts(
                repoRoot,
                [
                  {
                    name: path.basename(dir),
                    source: path.relative(repoRoot, dir),
                    envelope: configCache.get(dir)?.targets ?? SINGLE_ARTIFACT_HOSTS,
                  },
                ],
                source,
                true,
                guard,
              ).files,
          );
        } finally {
          // Actual workspace contributors will be resolved when their envelopes are loaded.
          bundleInputs.length = inputs;
        }
      })
    : { native: new Set<string>(), registries: new Set<string>() };
  const deferred = new Set(
    [...stagedBundles.values()].filter(({ writer }) =>
      writer.locations.some(
        ({ path: file }) => deferredPaths.native.has(file) || deferredPaths.registries.has(file),
      ),
    ),
  );
  const nativeRoot = deferredPaths.native.size > 0 ? stagedRoot : undefined;
  if (nativeRoot !== undefined) {
    // An agreeing member can be installed before loading workspace config, which may read it.
    const native = planRootArtifacts(repoRoot, nativeRoot, [], priorTracked, paths);
    if (native.conflicts.length === 0) {
      for (const bundle of deferred) {
        if (bundle.writer.locations.some(({ path: file }) => deferredPaths.registries.has(file))) {
          continue;
        }
        const entry = bundle.location.entry;
        const compatible = native.files.every((file) =>
          file.locations.every(
            (location) =>
              !workspacePathOverlapsBundle(location, entry) ||
              (containsPath(entry, location.destination) &&
                ![...location.links, ...location.ascendedDirectories].some((step) =>
                  containsPath(entry, step),
                ) &&
                matchesBundleMember(file.content, location, paths, staged)),
          ),
        );
        if (compatible) deferred.delete(bundle);
      }
    }
  }
  for (const plan of pluginBuilds) {
    const start = performance.now();
    for (const hook of plan.hooks) emit(files.get(hook));
    for (const bundle of plan.bundles) {
      const stagedBundle = stagedBundles.get(bundle);
      if (stagedBundle === undefined || deferred.has(stagedBundle)) continue;
      emitBundle(stagedBundle, guard, repoRoot, paths);
      for (const { entry } of stagedBundle.writer.locations) staged.bundles.delete(entry.identity);
    }
    plan.durationMs += performance.now() - start;
  }
  stagedHooks.clear();
  if (deferred.size === 0) bundlesOnDisk.remove();
  let workspaceArtifacts: GeneratedFile[] = [];
  const workspace = await loadWorkspaceConfig(repoRoot);
  if (workspace !== undefined) {
    const installedPaths = new OutputPathResolver();
    const installedPluginDirs = selective
      ? (await discoverPlugins(repoRoot)).pluginDirs
      : pluginDirs;
    const installedPlugins = await collectRegistryPlugins(
      repoRoot,
      installedPluginDirs,
      configCache,
    );
    const output = planWorkspaceOutput(
      repoRoot,
      installedPlugins,
      installedPaths,
      workspace,
      guard,
      priorTracked,
      nativeRoot ??
        (deferred.size === 0
          ? undefined
          : computeRootArtifacts(repoRoot, installedPlugins, source, false, guard)),
    );
    const workspaceOnDisk = new OutputStaging(repoRoot, installedPaths, guard);
    const existingClaims = new Map<string, string>();
    const claimExistingOutput = (location: OutputPath, error: unknown): boolean => {
      if (!hasErrorCode(error, 'EACCES', 'EPERM', 'EROFS')) return false;
      const entry = fs.lstatSync(location.path, { bigint: true, throwIfNoEntry: false });
      if (!entry?.isFile()) return false;
      guard.check(location.path);
      const parent = installedPaths.locate(path.dirname(location.path)).destination;
      const key = `${parent.identity}/${String(entry.dev)}:${String(entry.ino)}`;
      const first = existingClaims.get(key);
      if (first !== undefined && path.basename(first) !== path.basename(location.path)) {
        throw new Error(
          `Build output collision at '${first}': both '${first}' and '${location.path}' name the same entry.`,
        );
      }
      existingClaims.set(key, location.path);
      return true;
    };
    if (output.conflicts.length > 0) {
      try {
        for (const location of output.conflictingLocations) {
          if (!location.entry.stat?.isFile()) continue;
          try {
            workspaceOnDisk.file(location.path);
          } catch (error) {
            if (hasErrorCode(error, 'EACCES', 'EPERM', 'EROFS')) {
              claimExistingOutput(location, error);
            }
          }
        }
      } finally {
        workspaceOnDisk.remove();
      }
    }
    assertBuildValidation([...output.conflicts, ...(opts?.failFast ? output.findings : [])]);
    const installedWriters: PlannedWriter[] = writers.flatMap((writer): PlannedWriter[] => {
      if (writer.kind === 'bundle' && writer.reserved) return [];
      const locations = writer.locations.map(({ path }) => installedPaths.locate(path));
      return [
        writer.kind === 'bundle'
          ? { ...writer, locations, reserved: true }
          : { ...writer, locations, unchanged: true },
      ];
    });
    const installedSiblings = new Set(siblingDirs(installedPluginDirs));
    for (const plugin of installedPlugins) {
      const pluginDir = path.resolve(repoRoot, plugin.source);
      if (!installedSiblings.has(pluginDir)) continue;
      for (const bundle of computeDistBundles(pluginDir, distDir, plugin.envelope)) {
        try {
          installedWriters.push(reserve(pluginDir, bundle, installedPaths.locate(bundle.destDir)));
        } catch (error) {
          if (!(error instanceof SymlinkLoopError) && !hasErrorCode(error, 'ENOTDIR', 'ENOENT'))
            throw error;
        }
      }
    }
    const workspaceWriters = [
      ...output.files,
      ...(output.manifest === undefined ? [] : [output.manifest]),
    ];
    const shared = sharedBundleMembers(workspaceWriters, installedWriters, installedPaths, staged);
    const cleanup = planOutputCleanup(
      repoRoot,
      [...installedWriters, ...workspaceWriters],
      output.orphans,
      sources,
      guard,
      bundleInputs,
      installedPaths,
      staged,
      shared,
    );
    const duplicates = new Set<OutputPath>();
    try {
      const claimed = new Map<string, { writer: FileWriter; location: OutputPath }>();
      const identity = (file: string): string => installedPaths.locate(file).entry.identity;
      for (const writer of workspaceWriters) {
        for (const location of writer.locations) {
          if (shared.get(writer)?.has(location.destination.identity)) continue;
          const directoryConflict = (file: string): never => {
            const first = claimed.get(identity(file));
            throw new Error(
              `Build output collision at '${first?.location.path ?? location.path}': ${first?.writer.contributor ?? 'output directory'} and ${writer.contributor}.`,
            );
          };
          let stagedFile: string;
          try {
            stagedFile = workspaceOnDisk.file(location.path, (directory) => {
              try {
                fs.mkdirSync(directory);
                claimed.set(identity(directory), { writer, location });
              } catch (error) {
                if (!hasErrorCode(error, 'EEXIST')) throw error;
                if (!fs.lstatSync(directory).isDirectory()) directoryConflict(directory);
              }
            });
          } catch (error) {
            if (!claimExistingOutput(location, error)) throw error;
            continue;
          }
          try {
            fs.writeFileSync(stagedFile, writer.content, { flag: 'wx' });
            claimed.set(identity(stagedFile), { writer, location });
          } catch (error) {
            if (!hasErrorCode(error, 'EEXIST', 'EISDIR')) throw error;
            if (fs.lstatSync(stagedFile).isDirectory()) directoryConflict(stagedFile);
            const first = claimed.get(identity(stagedFile));
            if (first === undefined) throw error;
            if (differentOutput(first.writer, writer)) {
              const rel = path.relative(repoRoot, first.location.path).split(path.sep).join('/');
              assertBuildValidation([
                {
                  severity: 'hard',
                  code: 'root-artifact-collision',
                  message: `Cannot emit '${rel}': ${first.writer.contributor} and ${writer.contributor} produce different bytes.`,
                },
              ]);
            }
            duplicates.add(location);
          }
        }
      }
    } finally {
      workspaceOnDisk.remove();
    }
    for (const bundle of deferred) emitBundle(bundle, guard, repoRoot, paths);

    const emitWorkspace = (writer: FileWriter | undefined): void => {
      if (writer === undefined) return;
      const entries = shared.get(writer);
      const locations = writer.locations.filter(
        (location) => !entries?.has(location.destination.identity) && !duplicates.has(location),
      );
      emit({ ...writer, locations }, installedPaths);
    };
    for (const writer of output.files) emitWorkspace(writer);
    for (const orphan of cleanup) {
      assertOutputParents(repoRoot, orphan, installedPaths, guard);
      guard.removeFile(orphan);
    }
    emitWorkspace(output.manifest);
    workspaceArtifacts = output.artifacts;
  } else {
    for (const bundle of deferred) emitBundle(bundle, guard, repoRoot, paths);
  }
  const results = pluginBuilds.map((plugin) => buildOnePlugin(plugin, bundleMembers));
  for (const result of results) result.artifacts.push(...workspaceArtifacts);
  const validation = await runValidate(
    targetPath,
    {
      skipFreshness: true,
      skipPublishedSurfaceBoundary: true,
    },
    discovery,
    guard,
  );
  if (opts?.failFast) assertBuildValidation(validation.findings);
  return results;
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/**
 * Build one plugin or every plugin under a repo root (§8.1). `targetPath` is detected as a single
 * plugin directory (contains `aipm.config.ts`) or a repo root (contains a `plugins/` directory).
 *
 * When `opts.failFast` is set, throws an Error summarizing hard validation findings.
 * Validation runs against installed output.
 * By default, validation findings do not reject the build.
 *
 * @param targetPath - Absolute path to a plugin directory or repo root.
 * @param opts - Build options.
 * @returns One `BuildResult` per built plugin (length-1 for single-plugin input).
 * @throws {Error} If `targetPath` is neither a plugin nor a repo root, a config fails to load,
 *   a transform fails, outputs conflict with each other or with a plugin source, or (when `failFast`)
 *   validation reports hard findings.
 */
export async function runBuild(targetPath: string, opts?: BuildOptions): Promise<BuildResult[]> {
  return withBuildTemp(async () => {
    const discovery = await discoverPlugins(targetPath);
    const { repoRoot } = discovery;
    const inventory = inventoryOutputPaths(discovery);
    const guard = inventoryAccess(
      repoRoot,
      () => new SourceIdentityGuard(inventory.sources.map(({ dir }) => dir)),
    );

    const configCache = createConfigCache();
    let stagingDirectory: StagingDirectory | undefined;
    const bundlesOnDisk = new OutputStaging(repoRoot, new OutputPathResolver(), guard);
    try {
      return await buildWithPreflight(
        targetPath,
        discovery,
        inventory,
        configCache,
        () =>
          (stagingDirectory ??= new StagingDirectory(
            makeBuildTempDir(repoRoot, 'aipm-build-'),
            guard,
          )),
        bundlesOnDisk,
        guard,
        opts,
      );
    } finally {
      try {
        bundlesOnDisk.remove();
      } finally {
        stagingDirectory?.remove();
      }
    }
  });
}

/**
 * Regenerate a dist bundle into a fresh temp directory. The caller is responsible for calling
 * the returned cleanup function. Used by the freshness check (§10.5) to byte-compare against the
 * on-disk bundle without disturbing it.
 */
export function regenerateBundleToTemp(
  bundle: DistBundle,
  pluginDir: string,
  repoRoot: string,
  guard: SourceIdentityGuard,
): { output: string; remove: () => void } {
  return transformBundle(repoRoot, 'aipm-freshness-', guard, (output) => {
    regenerateStagedBundle(new BundleSource(), pluginDir, output, bundle.target, guard);
  });
}
