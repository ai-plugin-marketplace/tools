/**
 * The `lint()` public entry point (spec §4.1's engine half; the CLI surface and non-`aipm-repo`
 * discovery modes are follow-on issues, §6 "Sequencing" steps 2–3). Discovers plugins exactly as
 * `validate()` does (`aipm-repo` mode only — the only mode this issue's scope covers) and runs
 * every rule the engine knows about against each plugin, plus the repo-scoped rules once per
 * repo — replicating `pipeline/validate.ts`'s `runValidate` gating exactly (§10.1 step 4 / §10.3)
 * so `lint()` and `validate()` agree on when cross-target consistency rules fire.
 *
 * A plugin whose envelope fails to load contributes no diagnostics beyond what
 * `envelopeShapeRule` itself finds (mirroring `validate()`'s short-circuit on an unusable
 * envelope) — there is no envelope to run the other rules' `RuleContext` against.
 */

import * as path from 'node:path';

import { loadPluginConfig, loadWorkspaceConfig } from '../pipeline/load-config.js';
import { discoverPlugins } from '../pipeline/discover.js';
import { createValidationReader } from '../pipeline/repository-fs.js';
import { createRuleContext } from './context.js';
import {
  PER_PLUGIN_RULES,
  REPO_SCOPED_RULES,
  envelopeShapeRule,
  marketplaceRegistrationRule,
  mcpKeySyncRule,
  nameConsistencyRule,
  targetSchemaRule,
  versionConsistencyRule,
} from './rules/index.js';
import type { Diagnostic, LintOptions, LintResult } from './types.js';

/**
 * Lint a single plugin directory or a repo root (aipm-repo discovery mode). Runs every rule the
 * engine knows about and returns the combined, unfiltered diagnostics (no rule-config/severity
 * overrides or suppression — L-D6 configuration is CLI-issue scope, §6 step 2).
 *
 * @public
 */
export async function lint(targetPath: string, options?: LintOptions): Promise<LintResult> {
  const ci = options?.ci ?? false;
  const fs = createValidationReader();
  const discovery = await discoverPlugins(targetPath, fs);
  const { repoRoot, distDir, pluginDirs } = discovery;
  const workspace = await loadWorkspaceConfig(repoRoot, fs);
  // Registry generation opted in (aipm.workspace.ts present) — mirrors `runValidate`'s
  // `generatesRegistries`. When true, marketplace-registration is skipped below in favor of the
  // registry-freshness rule, which is what actually enforces registry correctness in that mode
  // (§10.1 step 4 comment in `pipeline/validate.ts`, "design spec, locked decision 2").
  const generatesRegistries = workspace !== undefined;

  const diagnostics: Diagnostic[] = [];
  // Accumulates every absolute path any rule actually reads via `RuleContext.getDocument()`
  // across the whole run (shared across all contexts below) — lint()'s scan-scope record, per
  // docs/specs/lint-engine.md §4.1.
  const scannedFiles = new Set<string>();

  for (const pluginDir of pluginDirs) {
    const shapeCtx = createRuleContext({
      pluginDir,
      repoRoot,
      distDir,
      envelope: [],
      allPluginDirs: pluginDirs,
      workspaceConfig: workspace,
      fs,
      ci,
      scannedFiles,
    });
    diagnostics.push(...(await envelopeShapeRule.check(shapeCtx)));

    let config;
    try {
      config = await loadPluginConfig(pluginDir, fs);
    } catch {
      // Unusable envelope: envelopeShapeRule ran first against this same pluginDir and has
      // already reported why (missing/unimportable/schema-violating aipm.config.ts), so this
      // failure is never silent; no other rule can run without a resolved envelope.
      continue;
    }

    const envelope = config.targets;
    const ctx = createRuleContext({
      pluginDir,
      repoRoot,
      distDir,
      envelope,
      config,
      allPluginDirs: pluginDirs,
      workspaceConfig: workspace,
      fs,
      ci,
      scannedFiles,
    });

    // Schema validation runs first and separately (not via PER_PLUGIN_RULES) so its diagnostics
    // determine `hasBlockingSchemaError`, exactly as `runValidate` computes it from
    // `targetSchemaRule`'s findings before deciding whether cross-target checks may run.
    const schemaDiagnostics = await targetSchemaRule.check(ctx);
    diagnostics.push(...schemaDiagnostics);
    const hasBlockingSchemaError = schemaDiagnostics.some((d) => d.severity === 'error');

    for (const rule of PER_PLUGIN_RULES) {
      diagnostics.push(...(await rule.check(ctx)));
    }

    // Cross-target consistency (§10.1 step 4: multi-target only; §10.3: schema errors block) —
    // matches `runValidate`'s `if (envelope.length > 1 && !hasBlockingSchemaError)` block exactly.
    if (envelope.length > 1 && !hasBlockingSchemaError) {
      diagnostics.push(...(await nameConsistencyRule.check(ctx)));
      diagnostics.push(...(await versionConsistencyRule.check(ctx)));
      diagnostics.push(...(await mcpKeySyncRule.check(ctx)));
      // When registries are generated, their correctness is enforced by registry-freshness
      // instead — skip the hand-authored-registry check to avoid double-reporting.
      if (!generatesRegistries) {
        diagnostics.push(...(await marketplaceRegistrationRule.check(ctx)));
      }
    }
  }

  // Repo-scoped rules run once, against a repo-level context (pluginDir is a placeholder — these
  // rules only read ctx.repoRoot/ctx.allPluginDirs/ctx.workspace).
  const repoCtx = createRuleContext({
    pluginDir: repoRoot,
    repoRoot,
    distDir,
    envelope: [],
    allPluginDirs: pluginDirs,
    registryDiscovery: discovery,
    workspaceConfig: workspace,
    fs,
    ci,
    scannedFiles,
  });
  for (const rule of REPO_SCOPED_RULES) {
    diagnostics.push(...(await rule.check(repoCtx)));
  }

  // Repo-relative, POSIX-separated, deduped, sorted for deterministic cross-platform output —
  // mirrors `Diagnostic.file`'s repo-relative, `/`-separated convention (L-D1; every rule builds
  // `file` from hand-written `/`-joined strings, never `path.join`/`path.relative` directly).
  // `path.relative` returns `path.sep`-separated segments (backslash on Windows), so it must be
  // normalized here rather than reused as-is.
  const scannedFilesList = [...scannedFiles]
    .map((abs) => path.relative(repoRoot, abs).split(path.sep).join('/'))
    .sort();

  return { diagnostics, scannedFiles: scannedFilesList };
}
