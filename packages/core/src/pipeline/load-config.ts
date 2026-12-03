/**
 * Runtime loader for a plugin's `aipm.config.ts` envelope (§6.1, P6).
 *
 * `aipm.config.ts` is authored in TypeScript and imports `defineConfig` from
 * `@ai-plugin-marketplace/core`. The build (§5.2) and validate (§5.3) orchestrators need to
 * evaluate that module at runtime to read its `default` export. We use {@link https://github.com/unjs/jiti | jiti}
 * to transpile-and-import the TS module on the fly, then re-run it through defineConfig
 * so the pipeline receives a {@link ValidatedPluginConfig} regardless of how the module
 * constructed its default export.
 *
 * **Module resolution.** A plugin's `aipm.config.ts` can live anywhere on disk (including a
 * temp dir during tests), so a bare `import '@ai-plugin-marketplace/core'` would not resolve
 * by walking up from the config file. We register a jiti `alias` mapping the package specifier
 * to this package's own entrypoint, derived from {@link import.meta.url}. The alias is
 * extension-less so jiti resolves `index.ts` when running from source (vitest) and `index.js`
 * when running from the compiled `dist/` (production) — both verified working.
 *
 * @see docs/specs/architecture.md §6.1 (envelope declaration), P6 (TypeScript end-to-end)
 * @see docs/specs/architecture.md §5.2, §5.3 (build/validate consume the loaded envelope)
 */

import {
  repositoryPresence,
  type RepositoryPresence,
  repositoryInvocation,
  isObservingRepositoryReader,
  type InvocationRepositoryFs,
} from './repository-fs.js';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createJiti } from 'jiti';

import type {
  ValidatedPluginConfig,
  ValidatedRepoConfig,
  ValidatedWorkspaceConfig,
} from '../config.js';
import {
  validatePluginConfig,
  validateRepoConfig,
  validateWorkspaceConfig,
} from '../config-validation.js';

/** The canonical config filename every plugin must provide (§6.1). */
export const AIPM_CONFIG_FILENAME = 'aipm.config.ts';

/**
 * Optional repo-level config filename. When present at a repo root it relocates the plugins/dist
 * roots (embedded-marketplace support); when absent the toolkit uses the historical defaults.
 * Module-private — callers use {@link hasRepoConfig}/{@link loadRepoConfig} rather than the name.
 */
const AIPM_REPO_CONFIG_FILENAME = 'aipm.repo.ts';

/**
 * Optional workspace-level config filename. Its presence at a repo root opts the repo into
 * marketplace-registry generation; absence preserves the historical hand-authored-registry
 * behavior. Module-private — callers use {@link hasWorkspaceConfig}/{@link loadWorkspaceConfig}
 * rather than the name (mirrors {@link AIPM_REPO_CONFIG_FILENAME}).
 */
const AIPM_WORKSPACE_CONFIG_FILENAME = 'aipm.workspace.ts';

/** The npm specifier a plugin's `aipm.config.ts` imports `defineConfig` from. */
const CORE_PACKAGE_SPECIFIER = '@ai-plugin-marketplace/core';

/**
 * Error thrown when a plugin's `aipm.config.ts` cannot be located, imported, or validated.
 * The build orchestrator surfaces this as a thrown error; the validate orchestrator catches it
 * and converts it into an `envelope-invalid` finding (§10.1 step 1).
 */
export class ConfigLoadError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ConfigLoadError';
  }
}

/**
 * Absolute path (extension-less) that the config-file `import '@ai-plugin-marketplace/core'`
 * specifier is aliased to when jiti loads a config. Resolves to `<src|dist>/config`, derived from
 * this module's location; jiti's resolver appends `.ts` from source (vitest) or `.js` from the
 * compiled `dist/` (production).
 *
 * **Why `config`, not `index`.** Config files only import the `define*` functions, which all live
 * in `config.ts` (which loads only the config schemas and their helpers). Aliasing to the package
 * `index` would instead drag the *entire* source graph — `operations` → `build`/`validate` →
 * all six target modules + `yaml` — through jiti's on-the-fly transpiler on **every** config load.
 * With one fresh jiti instance per load, that meant re-transpiling the whole package hundreds of
 * times across the test suite, blocking the vitest worker long enough to trip its `onTaskUpdate`
 * RPC timeout intermittently on slow CI. Pointing the alias at the minimal `config` module keeps
 * each load's transpile graph tiny. (Production is unaffected either way — `dist/*.js` is already
 * compiled, so jiti loads it without transpiling.)
 */
function coreConfigEntrypoint(): string {
  const here = fileURLToPath(import.meta.url);
  // here = <pkgRoot>/<src|dist>/pipeline/load-config.<ts|js>; config.ts sits two levels up.
  return path.join(path.dirname(here), '..', 'config');
}

/** Absolute path to a plugin's `aipm.config.ts`, given the plugin directory. */
function configPathFor(pluginDir: string): string {
  return path.join(pluginDir, AIPM_CONFIG_FILENAME);
}

function createConfigLoader() {
  return createJiti(import.meta.url, {
    alias: { [CORE_PACKAGE_SPECIFIER]: coreConfigEntrypoint() },
    // Disable the default↔namespace interop so a config with no `default` export reads as a
    // genuinely-absent default rather than jiti synthesizing one from the namespace.
    interopDefault: false,
    // `moduleCache: false` so a config rewritten in-process (tests, freshness re-reads) is
    // re-evaluated rather than served stale from jiti's in-memory, path-keyed module cache.
    moduleCache: false,
    // `fsCache: true` (jiti's default) caches the expensive *transpile* on disk, keyed by a hash
    // of the source — so it is correctness-safe across rewrites (changed content → new key →
    // recompile) while letting the many identical config loads in one run skip re-transpiling.
    // This is the dominant per-load cost; caching it keeps the (jiti-heavy) test suite from
    // pegging a worker long enough to trip vitest's birpc heartbeat ("Timeout calling onTaskUpdate").
    fsCache: true,
  });
}

/**
 * Transpile-import a config module's `default` export via jiti, with the core package specifier
 * aliased to this package's entrypoint (so a bare `import '@ai-plugin-marketplace/core'` resolves
 * regardless of where the config file lives). Shared by {@link loadPluginConfig},
 * {@link loadRepoConfig}, and {@link loadWorkspaceConfig} — all in-module callers, so this is not
 * exported (the `schema/envelope-shape` lint rule that used to call it directly now goes through
 * {@link loadPluginConfig} instead, per the shared config cache fix for the double-transpile it
 * used to cause).
 *
 * @throws {ConfigLoadError} If the module fails to import or has no usable default export.
 */
async function importDefaultExport(
  configPath: string,
  filename: string,
  recordImportFailure: (error: unknown) => void,
): Promise<unknown> {
  const jiti = createConfigLoader();

  let mod: Record<string, unknown>;
  try {
    mod = await jiti.import<Record<string, unknown>>(configPath);
  } catch (error) {
    recordImportFailure(error);
    const message = error instanceof Error ? error.message : String(error);
    throw new ConfigLoadError(`Failed to import ${filename}: ${message}`, { cause: error });
  }

  const defaultExport = mod['default'];
  if (defaultExport === undefined || defaultExport === null) {
    throw missingConfigDefault(configPath, filename);
  }
  return defaultExport;
}

function missingConfigDefault(configPath: string, filename: string): ConfigLoadError {
  return new ConfigLoadError(
    `${filename} at ${configPath} has no default export. Export the result of the matching \`define*({...})\` call as default.`,
  );
}

async function loadConfig<Config>(
  configPath: string,
  filename: string,
  fs: InvocationRepositoryFs,
  validate: (input: unknown) => Config,
): Promise<Config> {
  let defaultExport: unknown;
  const importStatus = { recorded: false };
  try {
    defaultExport = await importDefaultExport(configPath, filename, (error) => {
      fs.recordConfigError(configPath, error);
      importStatus.recorded = true;
    });
  } catch (error) {
    if (importStatus.recorded) fs.noteConfigError(error);
    else fs.recordConfigError(configPath, error);
    throw error;
  }

  let config: Config;
  try {
    config = validate(defaultExport);
  } catch (cause) {
    return fs.throwConfigError(configPath, cause, () => {
      const message = cause instanceof Error ? cause.message : String(cause);
      return new ConfigLoadError(`Invalid ${filename}: ${message}`, { cause });
    });
  }
  // The repo schema applies defaults to undefined, including a promise that resolves to it.
  if (defaultExport === undefined && isObservingRepositoryReader(fs)) {
    fs.recordConfigError(configPath, missingConfigDefault(configPath, filename));
  }
  return config;
}

/** Plugin configs are evaluated once per build or validation phase. */
const pluginConfigs = new WeakMap<object, Map<string, ValidatedPluginConfig>>();

export async function loadPluginConfig(
  pluginDir: string,
  fs: InvocationRepositoryFs,
): Promise<ValidatedPluginConfig> {
  const invocation = repositoryInvocation(fs);
  let configs = pluginConfigs.get(invocation);
  if (configs === undefined) {
    configs = new Map();
    pluginConfigs.set(invocation, configs);
  }
  const cached = configs.get(pluginDir);
  if (cached !== undefined) return cached;

  const config = await readPluginConfig(pluginDir, fs);
  configs.set(pluginDir, config);
  return config;
}

async function readPluginConfig(
  pluginDir: string,
  fs: InvocationRepositoryFs,
): Promise<ValidatedPluginConfig> {
  const configPath = configPathFor(pluginDir);

  if (!repositoryPresence(fs.existsSync(configPath))) {
    const error = new ConfigLoadError(
      `No ${AIPM_CONFIG_FILENAME} found in ${pluginDir}. Every plugin must declare a support envelope (spec §6.1).`,
    );
    fs.recordConfigError(configPath, error);
    throw error;
  }

  return loadConfig(configPath, AIPM_CONFIG_FILENAME, fs, validatePluginConfig);
}

/** True iff `repoRoot` contains an `aipm.repo.ts`. */
export function hasRepoConfig(repoRoot: string, fs: InvocationRepositoryFs): RepositoryPresence {
  return fs.discoveryPresence(path.join(repoRoot, AIPM_REPO_CONFIG_FILENAME));
}

/**
 * Load the optional `aipm.repo.ts` at `repoRoot`, returning the resolved plugins/dist roots.
 *
 * When the file is **absent**, returns the schema defaults — so a repo with no repo
 * config is byte-identical to the historical behavior. When **present**, the module's `default`
 * export is re-validated through `defineRepoConfig` (applying defaults, rejecting absolute/`..`
 * paths and unknown keys).
 *
 * @param repoRoot - Absolute path to the repo root.
 * @returns The resolved repo config.
 * @throws {ConfigLoadError} If the file exists but cannot be imported or fails validation.
 */
export async function loadRepoConfig(
  repoRoot: string,
  fs: InvocationRepositoryFs,
): Promise<ValidatedRepoConfig> {
  const configPath = path.join(repoRoot, AIPM_REPO_CONFIG_FILENAME);
  if (!repositoryPresence(fs.discoveryPresence(configPath))) {
    return validateRepoConfig();
  }

  return loadConfig(configPath, AIPM_REPO_CONFIG_FILENAME, fs, validateRepoConfig);
}

/** True iff `repoRoot` contains an `aipm.workspace.ts` (i.e. registry generation is opted in). */
export function hasWorkspaceConfig(
  repoRoot: string,
  fs: InvocationRepositoryFs,
): RepositoryPresence {
  return fs.existsSync(path.join(repoRoot, AIPM_WORKSPACE_CONFIG_FILENAME));
}

/**
 * Load the optional `aipm.workspace.ts` at `repoRoot`, returning the validated, branded
 * {@link ValidatedWorkspaceConfig}.
 *
 * When the file is **absent**, returns `undefined` — the signal that this repo has NOT opted into
 * registry generation (the toolkit then leaves the hand-authored registries alone). When
 * **present**, the module's `default` export is re-validated through `defineWorkspace` so the
 * result provably passed the canonical schema.
 *
 * @param repoRoot - Absolute path to the repo root.
 * @returns The validated workspace config, or `undefined` when no `aipm.workspace.ts` exists.
 * @throws {ConfigLoadError} If the file exists but cannot be imported or fails validation.
 */
export async function loadWorkspaceConfig(
  repoRoot: string,
  fs: InvocationRepositoryFs,
): Promise<ValidatedWorkspaceConfig | undefined> {
  const configPath = path.join(repoRoot, AIPM_WORKSPACE_CONFIG_FILENAME);
  if (!repositoryPresence(fs.existsSync(configPath))) {
    return undefined;
  }

  return loadConfig(configPath, AIPM_WORKSPACE_CONFIG_FILENAME, fs, validateWorkspaceConfig);
}
