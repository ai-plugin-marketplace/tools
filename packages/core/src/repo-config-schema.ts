import * as path from 'node:path';

import { z } from 'zod';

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

export const aipmRepoConfigSchema = z
  .object({
    pluginsRoot: repoRelativePath.default('plugins'),
    distDir: repoRelativePath.default('dist'),
  })
  .strict();

/**
 * Read the plugins root without inspecting the other repo config fields.
 *
 * @internal
 */
export function parsePluginsRoot(config: unknown): string {
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    throw new TypeError('Expected a repo config object');
  }
  return aipmRepoConfigSchema.shape.pluginsRoot.parse(Reflect.get(config, 'pluginsRoot'));
}
