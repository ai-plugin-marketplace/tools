/**
 * Pipeline orchestration for scaffolding and compatibility-assist (§6.4).
 *
 * Three orchestrators perform filesystem I/O around the per-target *pure* scaffold functions:
 *
 *   - `runScaffold`     — create a brand-new plugin (the `aipm scaffold` surface).
 *   - `runAddTarget`    — add one target's skeleton to an existing plugin (`aipm add-target`).
 *   - `runCheckSupport` — report declared-but-incomplete and plausibly-addable targets
 *                          (`aipm check-support`).
 *
 * Per §3.4/§12.4 the pipeline layer is the orchestration boundary and MAY import each target's
 * `scaffold.ts`; the per-target scaffold modules themselves never import one another.
 *
 * Envelope reading (§6.1): loading and executing a TypeScript `aipm.config.ts` from disk is the
 * build orchestrator's job and is not yet built. `runCheckSupport`/`runAddTarget` therefore read
 * the declared targets *pragmatically* — by extracting the `targets: [...]` array literal out of
 * the config source text (see `parseDeclaredTargets`). This tolerates the canonical
 * `defineConfig({ ... })` form this module emits and common hand-authored variants, but it is a
 * lexical heuristic, not a TS evaluation. Documented limitation: a config that computes `targets`
 * dynamically (spread, variable reference, conditional) is not understood and yields an error.
 *
 * @see docs/specs/architecture.md §6 (support envelope)
 * @see docs/specs/architecture.md §6.4 (compatibility-assist tooling)
 * @see docs/specs/architecture.md §10.1 (validation contract — artifact tables reused here)
 * @see docs/specs/architecture.md §12.5 (per-target scaffold.ts)
 */

import * as os from 'node:os';
import {
  repositoryFs as fs,
  createValidationReader,
  repositoryDirent,
  repositoryListing,
  repositoryPresence,
  repositoryText,
  repositoryOptional,
  repositoryPath,
  repositoryStat,
  parseRepositoryJson,
  type RepositoryText,
} from './repository-fs.js';
import { isRepositoryObject } from './repository-input.js';
import * as path from 'node:path';

import {
  INITIAL_PLUGIN_VERSION,
  scaffoldClaudeFiles,
  scaffoldCodexFiles,
  scaffoldCursorFiles,
  scaffoldGeminiFiles,
  scaffoldKiroFiles,
  scaffoldOpenPluginsFiles,
  scaffoldVercelFiles,
} from '@ai-plugin-marketplace/normalizer';
import type { ScaffoldedFile, TargetScaffoldOptions } from '@ai-plugin-marketplace/normalizer';
import { DEFAULT_SCAFFOLD_TARGETS, TARGET_IDS } from './types.js';
import type {
  AddTargetOutcome,
  Finding,
  ScaffoldOptions,
  SupportReport,
  TargetId,
} from './types.js';
import { loadPluginConfig } from './load-config.js';
import {
  TARGET_MIN_REQUIRED,
  validateTargetDirectory,
  hasMinRequiredArtifact,
} from './validate.js';

// ---------------------------------------------------------------------------
// Per-target scaffold dispatch
// ---------------------------------------------------------------------------

/** Map a target ID to its pure scaffold function. */
const TARGET_SCAFFOLDERS: Record<
  TargetId,
  (pluginName: string, opts?: TargetScaffoldOptions) => ScaffoldedFile[]
> = {
  claude: scaffoldClaudeFiles,
  codex: scaffoldCodexFiles,
  cursor: scaffoldCursorFiles,
  gemini: scaffoldGeminiFiles,
  kiro: scaffoldKiroFiles,
  'open-plugins': scaffoldOpenPluginsFiles,
  vercel: scaffoldVercelFiles,
};

const md = String.raw;
const ts = String.raw;

// ---------------------------------------------------------------------------
// Name validation (mirrors the slug rules enforced by the manifest schemas)
// ---------------------------------------------------------------------------

/**
 * Validate a plugin name against the canonical slug rules shared by every manifest schema:
 * lowercase, starts with a letter, `[a-z0-9-]` only, no consecutive hyphens, no trailing hyphen.
 *
 * @throws Error with a clear message when the name is invalid.
 */
export function validatePluginName(name: string): void {
  if (name === '') {
    throw new Error('Plugin name is required.');
  }
  if (!/^[a-z][a-z0-9-]*$/.test(name)) {
    throw new Error(
      `Invalid plugin name: "${name}". Names must be lowercase, start with a letter, and contain only letters, digits, and hyphens.`,
    );
  }
  if (name.includes('--')) {
    throw new Error(`Invalid plugin name: "${name}". Names must not contain consecutive hyphens.`);
  }
  if (name.endsWith('-')) {
    throw new Error(`Invalid plugin name: "${name}". Names must not end with a hyphen.`);
  }
}

// ---------------------------------------------------------------------------
// aipm.config.ts generation + parsing
// ---------------------------------------------------------------------------

/**
 * Render the canonical `aipm.config.ts` source for a plugin with the given targets.
 *
 * Emits a `defineConfig({ version, targets })` literal importing from the public package root
 * (§8.1 — the only public subpath). Deterministic: stable target ordering, no timestamps.
 *
 * `version` is {@link INITIAL_PLUGIN_VERSION} — the same starter literal every per-target
 * scaffold module writes into its manifest's `version` field, so a freshly-scaffolded plugin is
 * `version-consistency`-clean out of the box (not `SCHEMA_VERSION`, which is a distinct,
 * unrelated manifest-schema-version concept).
 */
export function renderAipmConfig(targets: readonly TargetId[]): string {
  const ordered = orderTargets(targets);
  const targetList = ordered.map((t) => `'${t}'`).join(', ');
  return ts`import { defineConfig } from '@ai-plugin-marketplace/core';

export default defineConfig({
  version: '${INITIAL_PLUGIN_VERSION}',
  targets: [${targetList}],
});
`;
}

/**
 * Extract the declared targets from `aipm.config.ts` source text.
 *
 * Lexical heuristic (see module doc): finds the first `targets:` key and parses the immediately
 * following `[...]` array of single/double-quoted string literals. Only IDs in `TARGET_IDS` are
 * returned; unknown IDs are ignored (the shape validator surfaces those separately).
 *
 * @returns Declared target IDs in canonical order, deduplicated.
 * @throws Error when no `targets: [...]` array literal can be located.
 */
export function parseDeclaredTargets(configSource: RepositoryText): TargetId[] {
  // Match `targets` followed by optional whitespace, a colon, then a bracketed list.
  const match = /targets\s*:\s*\[([^\]]*)\]/.exec(repositoryText(configSource));
  if (!match) {
    throw new Error(
      'Could not locate a `targets: [...]` array literal in aipm.config.ts. ' +
        'Dynamically-computed targets are not supported by the lexical envelope reader.',
    );
  }
  const inner = match[1] ?? '';
  const ids = [...inner.matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1] ?? '');
  const known = new Set<string>(TARGET_IDS);
  const declared = ids.filter((id): id is TargetId => known.has(id));
  return orderTargets([...new Set(declared)]);
}

/** Order a target set by the canonical `TARGET_IDS` ordering. Deterministic output. */
function orderTargets(targets: readonly TargetId[]): TargetId[] {
  const present = new Set(targets);
  return TARGET_IDS.filter((t) => present.has(t));
}

// ---------------------------------------------------------------------------
// Marketplace registration (§4.4, §10.1.4)
// ---------------------------------------------------------------------------

/** A plugin entry in a string-source registry (Claude/Cursor): `{ name, source: string }`. */
interface StringSourceEntry {
  name: string;
  source: string;
}

/**
 * A plugin entry in the Codex object-source registry: `{ name, source: { source, path }, … }`
 * with `policy`/`category` defaults. Matches the shape at
 * developers.openai.com/codex/plugins/build.
 */
interface CodexEntry {
  name: string;
  source: { source: string; path: string };
  policy: { installation: string; authentication: string };
  category: string;
}

/** A descriptor for a registry-backed target: where its marketplace lives and how to build an entry. */
interface MarketplaceRegistryDescriptor {
  target: TargetId;
  /** Path segments under the repo root locating this registry's marketplace.json. */
  marketplaceRel: string[];
  /** Build the plugin entry to append, given the plugin name and its repo-relative `source`. */
  makeEntry: (pluginName: string, source: string) => StringSourceEntry | CodexEntry;
}

/**
 * The canonical `source` value for a plugin's registry entry: the plugin directory's path
 * relative to the repo root, `./`-prefixed and POSIX-separated (§4.4). For the default topology
 * this is `./plugins/<name>`; for an embedded marketplace with a relocated `pluginsRoot` it is
 * e.g. `./agent-plugins/<name>`. Hosts resolve `source` relative to the repo root, and this must
 * match what `validateMarketplaceRegistration` expects (it computes the same relative path).
 */
function marketplaceSource(repoRoot: string, pluginDir: string): string {
  return `./${path.relative(repoRoot, pluginDir).split(path.sep).join('/')}`;
}

/**
 * The template-level marketplace registries a plugin must be registered in, keyed by the target
 * whose presence in the envelope requires registration (§4.4). All registries live at the **repo
 * root**, not inside any plugin. Claude/Cursor use a string `source`; Codex uses an object
 * `source` plus `policy`/`category` defaults at `.agents/plugins/marketplace.json`.
 *
 * Mirrors `validateMarketplaceRegistration` in `validate.ts`: same targets, same paths, same
 * entry shapes.
 *
 * @see https://developers.openai.com/codex/plugins/build
 */
const MARKETPLACE_REGISTRIES: MarketplaceRegistryDescriptor[] = [
  {
    target: 'claude',
    marketplaceRel: ['.claude-plugin', 'marketplace.json'],
    makeEntry: (name, source) => ({ name, source }),
  },
  {
    target: 'cursor',
    marketplaceRel: ['.cursor-plugin', 'marketplace.json'],
    makeEntry: (name, source) => ({ name, source }),
  },
  {
    target: 'codex',
    marketplaceRel: ['.agents', 'plugins', 'marketplace.json'],
    makeEntry: (name, source) => ({
      name,
      source: { source: 'local', path: source },
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      category: 'Productivity',
    }),
  },
  {
    // Open Plugins: string-source entry `{ name, source }` at the repo-root marketplace.json (spec
    // §2.4 lookup position 1). Note the spec's plugin-entry override field is `keywords`, not the
    // Claude/Cursor `tags`; the scaffolder emits only `{ name, source }`, deferring richer metadata
    // to the generated registry (`buildOpenPluginsRegistry`).
    target: 'open-plugins',
    marketplaceRel: ['marketplace.json'],
    makeEntry: (name, source) => ({ name, source }),
  },
];

/**
 * Register `pluginName` in the registry file at `registryPath`, creating it if absent. The entry
 * shape is supplied by the caller (string-source for Claude/Cursor, object-source for Codex).
 *
 * Idempotent: if an entry whose `name` already matches `pluginName` exists, the file is left
 * untouched (no duplicate, no source rewrite — repairing a wrong source is the validator's job to
 * report, not the scaffolder's to silently mutate). Output is 2-space JSON with a trailing newline.
 *
 * Existing entries and any extra top-level keys are preserved.
 */
function registerInMarketplace(
  registryPath: string,
  pluginName: string,
  entry: StringSourceEntry | CodexEntry,
): void {
  let registry: Record<string, unknown>;
  if (repositoryPresence(fs.existsSync(registryPath))) {
    const raw: unknown = parseRepositoryJson(fs.readFileSync(registryPath, 'utf-8'));
    // Tolerate a missing/!object/!plugins file by normalizing to a registry with a plugins array.
    registry = isRepositoryObject(raw) ? raw : { plugins: [] };
  } else {
    registry = { plugins: [] };
  }

  const plugins: unknown[] = Array.isArray(registry['plugins']) ? registry['plugins'] : [];
  if (
    plugins.some((plugin) => {
      if (plugin === null) throw new TypeError("Cannot read properties of null (reading 'name')");
      return isRepositoryObject(plugin) && plugin['name'] === pluginName;
    })
  ) {
    return; // already registered — idempotent no-op
  }

  registry['plugins'] = [...plugins, entry];

  writeFileEnsuringDir(registryPath, `${JSON.stringify(registry, null, 2)}\n`);
}

/**
 * Register a plugin in every marketplace registry implied by its envelope (§4.4).
 *
 * For each registry-backed target present in `targets`, create-or-append the plugin's entry in
 * the corresponding `<repoRoot>/<marketplaceRel>`. Targets not in the envelope get no entry, so
 * the scaffold→validate happy path stays clean (the validator forbids registration for
 * undeclared targets).
 */
function registerPluginInMarketplaces(
  repoRoot: string,
  pluginDir: string,
  targets: readonly TargetId[],
): void {
  const pluginName = path.basename(pluginDir);
  const source = marketplaceSource(repoRoot, pluginDir);
  const envelope = new Set(targets);
  for (const { target, marketplaceRel, makeEntry } of MARKETPLACE_REGISTRIES) {
    if (!envelope.has(target)) continue;
    registerInMarketplace(
      path.join(repoRoot, ...marketplaceRel),
      pluginName,
      makeEntry(pluginName, source),
    );
  }
}

// ---------------------------------------------------------------------------
// Filesystem helpers
// ---------------------------------------------------------------------------

/** Write `content` to `filePath`, creating parent directories. Does not check for existence. */
function writeFileEnsuringDir(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf-8');
}

/**
 * Canonical top-level files every scaffolded plugin gets, independent of targets (§4 layout).
 * Deterministic: no clock/env reads — the LICENSE year is intentionally omitted.
 */
function canonicalRootFiles(pluginName: string, description: string): ScaffoldedFile[] {
  const readme = md`# ${pluginName}

${description}

## Installation

Install this plugin by copying it into your AI assistant's plugin directory.

## License

ISC
`;

  const license = `ISC License

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
`;

  return [
    { path: 'README.md', content: readme },
    { path: 'LICENSE', content: license },
  ];
}

// ---------------------------------------------------------------------------
// runScaffold
// ---------------------------------------------------------------------------

/**
 * Create a brand-new plugin under `pluginsDir/<name>/`.
 *
 * Writes `aipm.config.ts` (via the `defineConfig` literal), each declared target's skeleton
 * files, and the canonical `README.md` / `LICENSE`. Default targets are
 * {@link DEFAULT_SCAFFOLD_TARGETS} when `opts.targets` is absent — every known target ID except
 * `vercel`, which requires an author-authored `skills/<name>/SKILL.md` the scaffold does not seed
 * and so would ship as a silent no-op target (issue #94). `vercel` remains fully addable via
 * `aipm add-target`.
 *
 * Also registers the plugin in the template-level marketplace registries (§4.4) for each of
 * Claude/Cursor in the envelope (`repoRoot = dirname(pluginsDir)`), so the scaffolded plugin
 * passes `validate`'s `marketplace-registration` check (§10.1.4) out of the box.
 *
 * @throws Error when `name` is invalid or the plugin directory already exists.
 */
export async function runScaffold(
  name: string,
  pluginsDir: string,
  opts: ScaffoldOptions = {},
): Promise<void> {
  validatePluginName(name);

  const pluginDir = path.join(pluginsDir, name);
  if (repositoryPresence(fs.existsSync(pluginDir))) {
    throw new Error(`Plugin directory already exists: ${pluginDir}`);
  }

  const targets = orderTargets(opts.targets ?? DEFAULT_SCAFFOLD_TARGETS);
  const description = opts.description ?? `A plugin for ${name}`;
  const targetOpts: TargetScaffoldOptions = { description };

  const files: ScaffoldedFile[] = [
    { path: 'aipm.config.ts', content: renderAipmConfig(targets) },
    ...canonicalRootFiles(name, description),
  ];

  for (const target of targets) {
    files.push(...TARGET_SCAFFOLDERS[target](name, targetOpts));
  }

  fs.mkdirSync(pluginDir, { recursive: true });
  for (const file of mergeSharedScaffoldFiles(files)) {
    writeFileEnsuringDir(path.join(pluginDir, file.path), file.content);
  }

  // Register in the repo-root marketplace registries (§4.4). repoRoot is the parent of pluginsDir,
  // so a relocated `pluginsRoot` yields a matching repo-relative `source` (e.g. ./agent-plugins/x).
  registerPluginInMarketplaces(path.dirname(pluginsDir), pluginDir, targets);

  return Promise.resolve();
}

function parseScaffoldJson(content: string): Record<string, unknown> {
  const value: unknown = JSON.parse(content);
  if (!isRepositoryObject(value) || Array.isArray(value)) {
    throw new Error('Expected a scaffolded JSON object.');
  }
  return value;
}

/**
 * Combine scaffolded files that two targets both write. Kiro and Open Plugins both scaffold the
 * root `plugin.json` (the Agent Plugins manifest), and Kiro requires fields Open Plugins leaves
 * optional, so the JSON objects are merged: the first writer's fields stay as written and later
 * writers add the fields it lacks. Any other repeated path is a toolkit bug.
 */
function mergeSharedScaffoldFiles(files: readonly ScaffoldedFile[]): ScaffoldedFile[] {
  const byPath = new Map<string, ScaffoldedFile>();
  for (const file of files) {
    const earlier = byPath.get(file.path);
    if (earlier === undefined) {
      byPath.set(file.path, file);
      continue;
    }
    if (!file.path.endsWith('.json')) {
      throw new Error(`Two targets scaffold ${file.path}; this is a toolkit bug.`);
    }
    const merged = {
      ...parseScaffoldJson(file.content),
      ...parseScaffoldJson(earlier.content),
    };
    byPath.set(file.path, { path: file.path, content: `${JSON.stringify(merged, null, 2)}\n` });
  }
  return [...byPath.values()];
}

/**
 * Whether every number literal in `json` survives a parse-and-serialize round trip unchanged.
 * Rewriting a file with one that does not (an integer beyond 2^53, `1e400`, `1e-400`, `1.0`)
 * would change the author's value, so such a file is never rewritten.
 */
function numbersRoundTrip(json: string): boolean {
  const token = /"(?:[^"\\]|\\.)*"|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
  for (const match of json.matchAll(token)) {
    const literal = match[1];
    if (literal !== undefined && JSON.stringify(Number(literal)) !== literal) return false;
  }
  return true;
}

/** Whether a shared manifest lacks a top-level `version` that the scaffold would supply. */
export function lacksScaffoldVersion(existingJson: RepositoryText, scaffoldJson: string): boolean {
  const text = repositoryText(existingJson);
  try {
    const existing: unknown = JSON.parse(text);
    const scaffold: unknown = JSON.parse(scaffoldJson);
    const has = (v: unknown): boolean =>
      typeof v === 'object' && v !== null && !Array.isArray(v) && 'version' in v;
    return (
      typeof existing === 'object' &&
      existing !== null &&
      !Array.isArray(existing) &&
      !has(existing) &&
      has(scaffold)
    );
  } catch {
    return false;
  }
}

/** Scaffolded JSON files that more than one target can write into the same plugin. */
const SHARED_SCAFFOLD_FILES: ReadonlySet<string> = new Set([
  'plugin.json',
  'mcp.json',
  '.mcp.json',
]);

/**
 * Add the fields of `scaffoldJson` that `existingJson` lacks, one object level deep (so a present
 * `author` without `name` gains the placeholder name), and return the result; `'unchanged'` when
 * nothing is missing or either side is not a JSON object; or `'lossy'` when fields are missing
 * but rewriting the file would change one of its numbers (see {@link numbersRoundTrip}).
 * Existing values are never changed. A missing `version`
 * takes `version` (the version the plugin's config resolves to), never the scaffold's starter.
 */
export function fillMissingJsonFields(
  existingJson: RepositoryText,
  scaffoldJson: string,
  version: string | undefined,
): { readonly content: string } | 'unchanged' | 'lossy' {
  const text = repositoryText(existingJson);
  const isObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);
  let existing: unknown;
  let scaffold: unknown;
  try {
    existing = JSON.parse(text);
    scaffold = JSON.parse(scaffoldJson);
  } catch {
    return 'unchanged';
  }
  if (!isObject(existing) || !isObject(scaffold)) return 'unchanged';
  if ('version' in scaffold) {
    if (version === undefined) delete scaffold['version'];
    else scaffold['version'] = version;
  }
  let changed = false;
  const merged: Record<string, unknown> = { ...existing };
  for (const [key, value] of Object.entries(scaffold)) {
    const current = merged[key];
    if (current === undefined) {
      merged[key] = value;
      changed = true;
    } else if (isObject(current) && isObject(value)) {
      const missing = Object.entries(value).filter(([k]) => current[k] === undefined);
      if (missing.length > 0) {
        merged[key] = { ...current, ...Object.fromEntries(missing) };
        changed = true;
      }
    }
  }
  if (!changed) return 'unchanged';
  return numbersRoundTrip(text) ? { content: `${JSON.stringify(merged, null, 2)}\n` } : 'lossy';
}

/**
 * Top-level directories no target validator reads. The pre-write check's copy links to them
 * instead of copying them.
 */
const UNCOPIED_DIRS: ReadonlySet<string> = new Set(['node_modules', '.git']);

/**
 * The first part of `rel` under `pluginDir` that is a symlink, or the file itself when it exists
 * and is not a regular file; `undefined` when writing `rel` can only create or replace a regular
 * file inside the plugin.
 */
function unsafeWritePath(pluginDir: string, rel: string): string | undefined {
  const parts = rel.split('/');
  for (let i = 1; i <= parts.length; i++) {
    const sub = parts.slice(0, i).join('/');
    const stat = repositoryOptional(fs.lstatSync(path.join(pluginDir, sub)));
    if (stat === undefined) return undefined;
    if (repositoryStat(stat).symbolicLink || (i === parts.length && !repositoryStat(stat).file))
      return sub;
  }
  return undefined;
}

/**
 * Re-point every link copied from `from` into `to` (except the linked top-level directories) so
 * it resolves to the same place: a target inside the plugin becomes the same path inside the
 * copy, and a target outside the plugin stays where it is. Links that escape the plugin and links
 * within it therefore look to a validator exactly as they do in the plugin.
 */
function retargetLinks(dir: string, from: string, to: string): void {
  for (const result of repositoryListing(fs.readdirSync(dir, { withFileTypes: true }))) {
    const entry = repositoryDirent(result);
    const abs = path.join(dir, entry.name);
    if (dir === to && UNCOPIED_DIRS.has(entry.name)) continue;
    if (entry.symbolicLink) {
      // Resolve through the real filesystem (so `link/..` means what the OS makes it mean).
      const original = path.join(from, path.relative(to, abs));
      let resolved: string;
      try {
        resolved = repositoryPath(fs.realpathSync(original));
      } catch {
        resolved = path.resolve(path.dirname(original), repositoryPath(fs.readlinkSync(abs))); // dangling
      }
      const realFrom = repositoryPath(fs.realpathSync(from));
      const rel = [realFrom, from]
        .map((base) => path.relative(base, resolved))
        .find((r) => r === '' || (!r.startsWith('..') && !path.isAbsolute(r)));
      fs.unlinkSync(abs);
      fs.symlinkSync(rel !== undefined ? path.join(to, rel) : resolved, abs);
    } else if (entry.directory) {
      retargetLinks(abs, from, to);
    }
  }
}

/**
 * The hard findings `target`'s validator would report because of the shared files (root
 * `plugin.json`, `mcp.json`, `.mcp.json`) as `runAddTarget` would leave them. The plugin is
 * copied (links as links) to a temporary directory with `toWrite` applied and validated, then validated again with
 * each shared file replaced by the target's own scaffold (or removed when the target scaffolds
 * none). Findings present only in the first run come from the shared files' existing content.
 * Both runs use the same path, so findings that name a path compare equal.
 */
function sharedFileHardFindings(
  pluginDir: string,
  target: TargetId,
  scaffold: readonly ScaffoldedFile[],
  toWrite: readonly ScaffoldedFile[],
): Finding[] {
  const stageRoot = repositoryPath(fs.mkdtempSync(path.join(os.tmpdir(), 'aipm-add-target-')));
  try {
    const staged = path.join(stageRoot, path.basename(pluginDir));
    // Links are copied as links, so the validator judges the copy as it judges the plugin.
    // runAddTarget refuses before this when a write would pass through a link, so every write
    // below lands inside the copy.
    try {
      fs.mkdirSync(staged, { recursive: true });
      for (const entry of repositoryListing(fs.readdirSync(pluginDir))) {
        const from = path.join(pluginDir, entry);
        const to = path.join(staged, entry);
        if (UNCOPIED_DIRS.has(entry)) fs.symlinkSync(from, to);
        else fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true });
      }
      retargetLinks(staged, path.resolve(pluginDir), staged);
    } catch (e) {
      throw new Error(
        `Cannot add target '${target}': the plugin could not be copied to check it for ` +
          `'${target}' (${e instanceof Error ? e.message : String(e)}).`,
      );
    }
    for (const file of toWrite) writeFileEnsuringDir(path.join(staged, file.path), file.content);
    const hardFindings = (): Finding[] =>
      validateTargetDirectory(staged, target).filter((f) => f.severity === 'hard');
    const asLeft = hardFindings();
    if (asLeft.length === 0) return [];

    for (const shared of SHARED_SCAFFOLD_FILES) {
      const abs = path.join(staged, shared);
      const own = scaffold.find((f) => f.path === shared);
      // Remove first, so a link is replaced rather than written through.
      fs.rmSync(abs, { recursive: true, force: true });
      if (own !== undefined) writeFileEnsuringDir(abs, own.content);
    }
    const key = (f: Finding): string => `${f.code}\0${f.message}`;
    const baseline = new Set(hardFindings().map(key));
    return asLeft.filter((f) => !baseline.has(key(f)));
  } finally {
    fs.rmSync(stageRoot, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// runAddTarget
// ---------------------------------------------------------------------------

/**
 * Scaffold one target's skeleton files into an existing plugin (§6.4 `aipm add-target`).
 *
 * Manifest fields are emitted as placeholders for the author to complete. **Preserve-or-warn,
 * never destructive** (issue #90): an existing file this target would write is NEVER
 * overwritten — it is left untouched and reported in `preserved`. The one exception is a JSON
 * manifest several targets share (root `plugin.json`, `mcp.json`, `.mcp.json`): fields this target
 * needs and the file lacks are added (reported in `written`), and existing values never change. A
 * legacy Kiro power (`POWER.md` without `plugin.json`) is left as it is. Only files that don't yet
 * exist are written, reported in `written`. When every one of the target's files already exists,
 * the call is a friendly no-op (`status: 'already-present'`) rather than a thrown error — a
 * target that's already materialized is not a conflict to refuse, it's the desired end state
 * already reached.
 *
 * The plugin's `aipm.config.ts` is updated to include `target` in its `targets` array (even on
 * the `'already-present'` no-op path, so the envelope and the filesystem never drift) when the
 * lexical reader can locate the array (see module doc). Limitation: if the array cannot be parsed
 * (dynamic/computed targets), the config is left untouched and the error message instructs the
 * author to add the target manually — the function never leaves the envelope silently
 * inconsistent.
 *
 * When `target` is Claude or Cursor, the plugin is also registered in the corresponding
 * repo-root marketplace registry (§4.4) so adding the target keeps `validate` green. repoRoot is
 * the plugin's grandparent (`<repoRoot>/plugins/<name>`), matching `discoverPlugins`. This is
 * idempotent and safe to run even on the no-op path.
 *
 * Not safe to run concurrently on one plugin: two overlapping calls read and rewrite the same
 * shared manifest and config, and the later write wins. The CLI runs one call per process; library
 * callers must serialize calls per plugin.
 *
 * Before anything is written, the target's own validator runs on a temporary copy of the plugin as
 * the call would leave it. If the shared files (root `plugin.json`, `mcp.json`, `.mcp.json`) give
 * it a hard finding they would not give with this target's own scaffold, the call is refused.
 *
 * @throws Error when `pluginDir` does not exist, the config's targets array cannot be located
 * for the update, a shared manifest needs a version and `aipm.config.ts` cannot be loaded, or
 * the shared files would not be valid for `target`.
 */
export async function runAddTarget(pluginDir: string, target: TargetId): Promise<AddTargetOutcome> {
  if (!repositoryPresence(fs.existsSync(pluginDir))) {
    throw new Error(`Plugin directory does not exist: ${pluginDir}`);
  }

  // The shared files are what the pre-write check judges, so it must see exactly what the
  // target's validator sees: on every path (a legacy Kiro power included), refuse, changing
  // nothing, when one is a link or not a regular file.
  for (const shared of SHARED_SCAFFOLD_FILES) {
    const stat = repositoryOptional(fs.lstatSync(path.join(pluginDir, shared)));
    if (stat !== undefined && !repositoryStat(stat).file) {
      throw new Error(
        `Cannot add target '${target}': ${shared} is a symlink or not a regular file, so it ` +
          `cannot be checked for '${target}'. Replace it with a regular file, then add the ` +
          'target again.',
      );
    }
  }

  const pluginName = path.basename(pluginDir);
  const files = TARGET_SCAFFOLDERS[target](pluginName, { placeholder: true });

  // A legacy Kiro power (POWER.md, no plugin.json) is already a Kiro plugin. Writing a root
  // plugin.json would switch Kiro to the Agent Plugins layout, shadow POWER.md and invalidate the
  // power's legacy-shape mcp.json, so leave it exactly as it is.
  const legacyKiroPower =
    target === 'kiro' &&
    !repositoryPresence(fs.existsSync(path.join(pluginDir, 'plugin.json'))) &&
    repositoryPresence(fs.existsSync(path.join(pluginDir, 'POWER.md')));

  // The reverse: a new root plugin.json (Open Plugins) beside a legacy power would become the
  // file Kiro reads, without Kiro's fields and with the power's legacy-shape mcp.json, and the
  // two layouts cannot both hold. Refuse before writing anything.
  if (
    target !== 'kiro' &&
    files.some((f) => f.path === 'plugin.json') &&
    !repositoryPresence(fs.existsSync(path.join(pluginDir, 'plugin.json'))) &&
    repositoryPresence(fs.existsSync(path.join(pluginDir, 'POWER.md')))
  ) {
    throw new Error(
      `Cannot add target '${target}': its root plugin.json would replace this plugin's legacy ` +
        'Kiro power (POWER.md) for Kiro. Migrate the power to a root plugin.json first (move the ' +
        'POWER.md frontmatter into plugin.json with author.name and keywords, convert mcp.json to ' +
        'the Agent Plugins shape, delete POWER.md), then add the target again.',
    );
  }

  // A version filled into an existing manifest must equal the one the plugin's config resolves
  // to (what version-consistency checks), so it comes from evaluating aipm.config.ts, and the
  // call is refused when the config cannot be loaded.
  let envelopeVersion: string | undefined;
  const resolveEnvelopeVersion = async (manifest: string): Promise<string> => {
    if (envelopeVersion === undefined) {
      try {
        envelopeVersion = (await loadPluginConfig(pluginDir, createValidationReader())).version;
      } catch (e) {
        throw new Error(
          `Cannot add target '${target}': ${manifest} has no version, and aipm.config.ts could ` +
            `not be loaded to supply it (${e instanceof Error ? e.message : String(e)}). Fix the ` +
            'config, or add the version to the manifest yourself, then add the target again.',
        );
      }
    }
    return envelopeVersion;
  };

  const preserved: string[] = [];
  const toWrite: ScaffoldedFile[] = [];
  for (const file of files) {
    const abs = path.join(pluginDir, file.path);
    if (legacyKiroPower) {
      preserved.push(file.path === 'plugin.json' ? 'POWER.md' : file.path);
      continue;
    }
    if (!repositoryPresence(fs.existsSync(abs))) {
      toWrite.push(file);
      continue;
    }
    // A manifest another target already wrote (root plugin.json shared by Kiro and Open
    // Plugins, say) gets the fields this target needs and lacks; existing values never change.
    let filled: { readonly content: string } | 'unchanged' | 'lossy' = 'unchanged';
    if (SHARED_SCAFFOLD_FILES.has(file.path)) {
      const existing = fs.readFileSync(abs, 'utf-8');
      const version = lacksScaffoldVersion(existing, file.content)
        ? await resolveEnvelopeVersion(file.path)
        : undefined;
      filled = fillMissingJsonFields(existing, file.content, version);
    }
    if (filled === 'lossy') {
      // Declaring the target over a manifest that lacks its fields would leave it invalid, so
      // refuse with nothing changed.
      throw new Error(
        `Cannot add target '${target}': ${file.path} lacks fields this target needs, and rewriting ` +
          'it would change one of its numbers (a value JSON tools cannot carry exactly). Add the ' +
          `missing fields to ${file.path} yourself, then add the target again.`,
      );
    }
    if (filled === 'unchanged') preserved.push(file.path);
    else toWrite.push({ path: file.path, content: filled.content });
  }

  // Every write must create or replace a regular file inside the plugin, never go through a
  // link (a shared manifest that links elsewhere is the author's to merge), so refuse first.
  for (const file of toWrite) {
    const unsafe = unsafeWritePath(pluginDir, file.path);
    if (unsafe !== undefined) {
      throw new Error(
        `Cannot add target '${target}': it would write ${file.path}, but ${unsafe} is a symlink ` +
          'or not a regular file. Replace it with a regular file or directory, or make the ' +
          'change yourself, then add the target again.',
      );
    }
  }

  // Declare the target only when the shared files, as this call leaves them, are valid for it
  // (another target's mcp.json can hold servers Kiro rejects, say). Refuse with nothing changed.
  if (!legacyKiroPower) {
    const conflicts = sharedFileHardFindings(pluginDir, target, files, toWrite);
    if (conflicts.length > 0) {
      throw new Error(
        `Cannot add target '${target}': files this plugin already shares with its other targets ` +
          `would not be valid for '${target}':\n` +
          conflicts.map((f) => `  - ${f.message}${f.hint ? ` (${f.hint})` : ''}`).join('\n') +
          '\nFix them so they suit every target, then add the target again.',
      );
    }
  }

  // Update the envelope BEFORE writing skeleton files, so a config we cannot parse aborts the
  // whole operation rather than leaving orphan files with an unchanged envelope. Also run this
  // on the already-present no-op path so the declared envelope never drifts from disk.
  updateConfigTargets(pluginDir, target);

  for (const file of toWrite) {
    writeFileEnsuringDir(path.join(pluginDir, file.path), file.content);
  }

  // Register in the repo-root marketplace registry when adding a registry-backed target
  // (§4.4). repoRoot = dirname(dirname(pluginDir)) — the `<repoRoot>/<pluginsRoot>/<name>`
  // grandparent. Idempotent (registerInMarketplace no-ops on an existing entry), so safe on
  // every path.
  registerPluginInMarketplaces(path.dirname(path.dirname(pluginDir)), pluginDir, [target]);

  const written = toWrite.map((f) => f.path);
  const status: AddTargetOutcome['status'] =
    written.length === 0 ? 'already-present' : preserved.length === 0 ? 'added' : 'partially-added';

  return { target, status, written, preserved };
}

/**
 * Add `target` to the `targets` array in `pluginDir/aipm.config.ts`, rewriting the file.
 *
 * Idempotent: if `target` is already declared, the file is left byte-for-byte unchanged.
 * Always re-renders the array in canonical order. Throws (rather than silently skipping) when the
 * config is missing or the array cannot be located, so the caller never proceeds with an
 * inconsistent envelope.
 */
function updateConfigTargets(pluginDir: string, target: TargetId): void {
  const configPath = path.join(pluginDir, 'aipm.config.ts');
  if (!repositoryPresence(fs.existsSync(configPath))) {
    throw new Error(
      `Cannot add target '${target}': no aipm.config.ts found at ${configPath}. ` +
        'Create one declaring the support envelope first.',
    );
  }

  const source = fs.readFileSync(configPath, 'utf-8');
  const declared = parseDeclaredTargets(source); // throws if no array literal located
  if (declared.includes(target)) {
    return; // already declared — nothing to do
  }

  const next = orderTargets([...declared, target]);
  const targetList = next.map((t) => `'${t}'`).join(', ');
  const rewritten = repositoryText(source).replace(
    /targets\s*:\s*\[[^\]]*\]/,
    `targets: [${targetList}]`,
  );
  fs.writeFileSync(configPath, rewritten, 'utf-8');
}

// ---------------------------------------------------------------------------
// runCheckSupport
// ---------------------------------------------------------------------------

/**
 * Report a plugin's support posture (§6.4 `aipm check-support`).
 *
 * Reads the declared envelope from `aipm.config.ts` (lexically — see module doc), then:
 *   - `missingArtifacts`: for each declared target, the `TARGET_MIN_REQUIRED` files absent on disk
 *     (Vercel's "at least one SKILL.md under a skills subdirectory" rule is applied specially,
 *     mirroring the
 *     validator). Only targets with at least one missing artifact appear.
 *   - `suggestions`: each undeclared known target, with `wouldNeed` = that target's min-required
 *     files (the concrete list of files the author would write to add it).
 *
 * Reuses the validator's `TARGET_MIN_REQUIRED` table so "missing" stays consistent with
 * `aipm validate`.
 *
 * @throws Error when `pluginDir` or its `aipm.config.ts` is missing, or the envelope is unreadable.
 */
export async function runCheckSupport(pluginDir: string): Promise<SupportReport> {
  if (!repositoryPresence(fs.existsSync(pluginDir))) {
    throw new Error(`Plugin directory does not exist: ${pluginDir}`);
  }
  const configPath = path.join(pluginDir, 'aipm.config.ts');
  if (!repositoryPresence(fs.existsSync(configPath))) {
    throw new Error(`No aipm.config.ts found at ${configPath}.`);
  }

  const source = fs.readFileSync(configPath, 'utf-8');
  const declared = parseDeclaredTargets(source);
  const declaredSet = new Set(declared);

  const missingArtifacts: SupportReport['missingArtifacts'] = [];
  for (const target of declared) {
    const missing = missingMinRequired(pluginDir, target);
    if (missing.length > 0) {
      missingArtifacts.push({ target, missing });
    }
  }

  const suggestions: SupportReport['suggestions'] = TARGET_IDS.filter(
    (t) => !declaredSet.has(t),
  ).map((target) => ({ target, wouldNeed: wouldNeedArtifacts(target) }));

  return Promise.resolve({
    plugin: path.basename(pluginDir),
    declared,
    missingArtifacts,
    suggestions,
  });
}

/**
 * The min-required artifacts for `target` that are absent under `pluginDir`.
 *
 * Vercel has no entry in `TARGET_MIN_REQUIRED` (its requirement is "at least one
 * a SKILL.md under a skills subdirectory", a directory-scan rule), so it is handled specially to
 * match the validator.
 */
function missingMinRequired(pluginDir: string, target: TargetId): string[] {
  if (target === 'vercel') {
    return hasAnyVercelSkill(pluginDir) ? [] : ['skills/<skill-name>/SKILL.md'];
  }
  return TARGET_MIN_REQUIRED[target].filter(
    (rel) => !hasMinRequiredArtifact(pluginDir, target, rel, fs),
  );
}

/** The concrete files an author would write to add `target` (mirrors `missingMinRequired`). */
function wouldNeedArtifacts(target: TargetId): string[] {
  if (target === 'vercel') {
    return ['skills/<skill-name>/SKILL.md'];
  }
  return [...TARGET_MIN_REQUIRED[target]];
}

/** True iff at least one `skills/<dir>/SKILL.md` exists one level under `pluginDir/skills`. */
function hasAnyVercelSkill(pluginDir: string): boolean {
  const skillsDir = path.join(pluginDir, 'skills');
  if (!repositoryPresence(fs.existsSync(skillsDir))) return false;
  try {
    for (const entry of repositoryListing(fs.readdirSync(skillsDir, { withFileTypes: true }))) {
      const dirent = repositoryDirent(entry);
      if (
        dirent.directory &&
        repositoryPresence(fs.existsSync(path.join(skillsDir, dirent.name, 'SKILL.md')))
      ) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}
