import * as path from 'node:path';

import { z } from 'zod';

import type { AipmConfig, AipmRepoConfig, AipmWorkspace } from './config.js';
import { TARGET_IDS } from './pipeline/types.js';

/**
 * Zod schema used for runtime validation. Uses `.strict()` to reject unknown keys.
 *
 * `version` must parse as semver. `targets` must be a non-empty subset of known target IDs and
 * must not contain duplicates.
 */
const semverPattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const aipmConfigSchema = z
  .object({
    version: z.string().regex(semverPattern, 'version must be a valid semver string'),
    targets: z
      .array(z.enum(TARGET_IDS))
      .min(1, 'targets must contain at least one target')
      .refine((arr) => new Set(arr).size === arr.length, 'targets must not contain duplicates'),
    description: z.string().optional(),
    keywords: z.array(z.string()).optional(),
  })
  .strict();

/**
 * A repo-relative path that is safe to join onto the repo root: non-empty, not absolute, and
 * containing no `..` segment that could escape the repo. Host platforms resolve plugin `source`
 * paths relative to the repo root, so an escaping root would be unrepresentable.
 */
const repoRelativePath = z
  .string()
  .min(1, 'path must not be empty')
  .refine((p) => !path.isAbsolute(p), 'path must be relative to the repo root, not absolute')
  .refine(
    (p) => !p.split(/[\\/]/).includes('..'),
    "path must not contain a '..' segment (it must stay within the repo root)",
  );

const aipmRepoConfigSchema = z
  .object({
    pluginsRoot: repoRelativePath.default('plugins'),
    distDir: repoRelativePath.default('dist'),
  })
  .strict();

const aipmWorkspaceSchema = z
  .object({
    marketplace: z
      .object({
        name: z.string().min(1, 'marketplace.name must not be empty'),
        owner: z
          .object({
            name: z.string().min(1, 'marketplace.owner.name must not be empty'),
            email: z.string().optional(),
          })
          .strict()
          .optional(),
        description: z.string().optional(),
      })
      .strict(),
  })
  .strict();

/** @internal */
export function validatePluginConfig(config: unknown): AipmConfig;
/** @internal */
export function validatePluginConfig(config: unknown): unknown {
  return aipmConfigSchema.parse(config);
}

/** @internal */
export function validateRepoConfig(config?: unknown): AipmRepoConfig;
/** @internal */
export function validateRepoConfig(config: unknown = {}): unknown {
  return aipmRepoConfigSchema.parse(config);
}

/** @internal */
export function validateWorkspaceConfig(config: unknown): AipmWorkspace;
/** @internal */
export function validateWorkspaceConfig(config: unknown): unknown {
  return aipmWorkspaceSchema.parse(config);
}
