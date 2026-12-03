/**
 * {@link RuleContext} construction: the document cache and read-only workspace/envelope view
 * handed to every rule's `check()`.
 */

import { type Discovery } from '../pipeline/discover.js';
import { type InvocationRepositoryFs } from '../pipeline/repository-fs.js';
import { type ValidatedPluginConfig, type ValidatedWorkspaceConfig } from '../config.js';
import type { TargetId } from '../pipeline/types.js';
import { getRepositoryDocument } from './document.js';
import type { InternalRuleContext, PluginRuleContext } from './types.js';

interface RuleContextParams {
  pluginDir: string;
  repoRoot: string;
  distDir: string;
  envelope?: readonly TargetId[];
  allPluginDirs?: readonly string[];
  registryDiscovery?: Discovery;
  workspaceConfig: ValidatedWorkspaceConfig | undefined;
  ci: boolean;
  skipFreshness?: boolean;
  fs: InvocationRepositoryFs;
  /**
   * Shared across every `RuleContext` built for one `lint()` invocation. Every absolute path
   * successfully read via `getDocument()` (a real, readable file — L-D3's document layer) is
   * added here, regardless of parse outcome; this is `lint()`'s scan-scope record and backs the
   * `json` format's `summary.fileCount` (docs/specs/lint-engine.md §4.1). Callers that don't care
   * about scan tracking (most existing tests) may omit it — a throwaway `Set` is used instead.
   */
  scannedFiles?: Set<string>;
}

export function createRuleContext(
  params: RuleContextParams & { config: ValidatedPluginConfig },
): PluginRuleContext;
export function createRuleContext(params: RuleContextParams): InternalRuleContext;
export function createRuleContext(
  params: RuleContextParams & { config?: ValidatedPluginConfig },
): InternalRuleContext | PluginRuleContext {
  const { fs, config, workspaceConfig, scannedFiles } = params;

  const context: InternalRuleContext = {
    pluginDir: params.pluginDir,
    repoRoot: params.repoRoot,
    distDir: params.distDir,
    envelope: config === undefined ? (params.envelope ?? []) : config.targets,
    allPluginDirs: params.allPluginDirs ?? [params.pluginDir],
    workspace: workspaceConfig,
    workspaceConfig,
    registryDiscovery: params.registryDiscovery,
    ci: params.ci,
    skipFreshness: params.skipFreshness ?? false,
    fs,
    scannedFiles,
    getDocument: (absPath) => getRepositoryDocument(fs, absPath, scannedFiles),
  };
  return config === undefined ? context : { ...context, config };
}
