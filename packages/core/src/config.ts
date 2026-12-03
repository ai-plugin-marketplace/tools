/**
 * Plugin author configuration — `aipm.config.ts`.
 *
 * Per §6.1 of the architecture spec, `defineConfig` takes an `AipmConfigInput` and returns a
 * branded `AipmConfig`. The brand symbol is module-private (never exported); consumers see
 * `AipmConfig` as `AipmConfigInput` plus a structural marker proving `defineConfig` validated
 * the value.
 */

import {
  validatePluginConfig,
  validateRepoConfig,
  validateWorkspaceConfig,
} from './config-validation.js';
import type { TargetId } from './pipeline/types.js';

/**
 * Raw input shape accepted by `defineConfig`. Plugin authors type their config literal against
 * `AipmConfigInput` implicitly via `defineConfig`'s parameter.
 *
 * @public
 */
export interface AipmConfigInput {
  /** Semver string identifying the plugin author's release. See §9.5 of the spec. */
  version: string;
  /** Targets this plugin supports. See §6 of the spec. */
  targets: readonly TargetId[];
  /**
   * Optional one-line description of the plugin. When the repo opts into registry generation (an
   * `aipm.workspace.ts` is present), this becomes the plugin entry's `description` (Claude/Cursor)
   * in the generated `marketplace.json`. Optional so existing configs stay valid.
   */
  description?: string;
  /**
   * Optional discovery keywords for the plugin. When the repo opts into registry generation, these
   * become the plugin entry's `tags` (Claude/Cursor) in the generated `marketplace.json`. Optional
   * so existing configs stay valid.
   */
  keywords?: readonly string[];
}

/**
 * Module-private brand marker. Intentionally never exported (§8.1: "The brand symbol is
 * module-private"). Marked `@internal` so API Extractor does not flag `AipmConfig`'s reference
 * to it as `ae-forgotten-export`; the symbol carries no runtime value and does not appear in the
 * trimmed public rollup.
 *
 * @internal
 */
declare const aipmConfigBrand: unique symbol;

/**
 * Validated plugin configuration. Structurally identical to `AipmConfigInput` but carries a
 * module-private brand indicating `defineConfig` validated it at runtime.
 *
 * @public
 */
export type AipmConfig = AipmConfigInput & {
  readonly [aipmConfigBrand]: 'AipmConfig';
};

/**
 * Validate and brand a plugin configuration. Throws a `ZodError` on invalid input.
 *
 * @public
 */
export function defineConfig(config: AipmConfigInput): AipmConfig {
  return validatePluginConfig(config);
}

// ---------------------------------------------------------------------------
// Repo-level configuration — `aipm.repo.ts` (embedded-marketplace support)
// ---------------------------------------------------------------------------

/**
 * Raw input shape accepted by `defineRepoConfig`. Authored as `aipm.repo.ts` at the **repo
 * root** of a project that hosts a marketplace inside a larger software repo. The file is
 * optional: when absent, the toolkit behaves as if `defineRepoConfig({})` was used, reproducing
 * the historical "repo root == marketplace root, fixed `plugins/`" topology.
 *
 * Both paths are repo-root-relative and must stay within the repo (no absolute paths, no `..`
 * segments), because host platforms resolve a plugin's `source` relative to the repo root.
 *
 * @public
 */
export interface AipmRepoConfigInput {
  /**
   * Directory (relative to the repo root) that holds plugin folders. Relocate this when the host
   * software already owns a top-level `plugins/` directory. Default: `'plugins'`.
   */
  pluginsRoot?: string;
  /**
   * Directory (relative to the repo root) for generated `dist/` bundles. Relocate this when the
   * host software already owns a top-level `dist/`. Default: `'dist'`.
   */
  distDir?: string;
}

/**
 * Module-private brand marker for {@link AipmRepoConfig}. Never exported.
 *
 * @internal
 */
declare const aipmRepoConfigBrand: unique symbol;

/**
 * Validated repo configuration. Carries a module-private brand indicating `defineRepoConfig`
 * validated it; unlike the input, both fields are always present (defaults applied).
 *
 * @public
 */
export type AipmRepoConfig = {
  readonly pluginsRoot: string;
  readonly distDir: string;
} & { readonly [aipmRepoConfigBrand]: 'AipmRepoConfig' };

/**
 * Validate and brand a repo configuration, applying defaults for any omitted field. Throws a
 * `ZodError` on invalid input (unknown keys, absolute paths, `..` escapes).
 *
 * @public
 */
export function defineRepoConfig(config: AipmRepoConfigInput = {}): AipmRepoConfig {
  return validateRepoConfig(config);
}

// ---------------------------------------------------------------------------
// Workspace-level configuration — `aipm.workspace.ts` (registry generation)
// ---------------------------------------------------------------------------

/**
 * Raw input shape accepted by `defineWorkspace`. Authored as `aipm.workspace.ts` at the **repo
 * root**. Its presence opts the repo into **marketplace-registry generation**: the toolkit
 * generates the per-target `marketplace.json` registries from this workspace metadata plus the
 * discovered plugins, commits them, and freshness-checks them. When the file is **absent**, the
 * toolkit behaves exactly as before (registries are hand-authored and `validateMarketplaceRegistration`
 * runs).
 *
 * @public
 */
export interface AipmWorkspaceInput {
  /** Marketplace-level metadata shared across all generated registries. */
  marketplace: {
    /** Marketplace name — the registry's top-level `name`. */
    name: string;
    /**
     * Optional owner block written to the Claude/Cursor registries' top-level `owner`. The Codex
     * registry has no owner concept, so this is ignored there.
     */
    owner?: {
      name: string;
      email?: string;
    };
    /**
     * Optional marketplace description. For Claude/Cursor it becomes `metadata.description`; for
     * Codex it is currently unused (the Codex registry has no marketplace-level description field).
     */
    description?: string;
  };
}

/**
 * Module-private brand marker for {@link AipmWorkspace}. Never exported.
 *
 * @internal
 */
declare const aipmWorkspaceBrand: unique symbol;

/**
 * Validated workspace configuration. Structurally identical to {@link AipmWorkspaceInput} but
 * carries a module-private brand indicating `defineWorkspace` validated it at runtime.
 *
 * @public
 */
export type AipmWorkspace = AipmWorkspaceInput & {
  readonly [aipmWorkspaceBrand]: 'AipmWorkspace';
};

/**
 * Validate and brand a workspace configuration. Throws a `ZodError` on invalid input (unknown
 * keys, missing `marketplace.name`).
 *
 * @public
 */
export function defineWorkspace(config: AipmWorkspaceInput): AipmWorkspace {
  return validateWorkspaceConfig(config);
}

// The config schema is shared by authored configs and the config loader.
/** @internal */
export type ValidatedPluginConfig = AipmConfig;
/** @internal */
export type ValidatedRepoConfig = AipmRepoConfig;
/** @internal */
export type ValidatedWorkspaceConfig = AipmWorkspace;
