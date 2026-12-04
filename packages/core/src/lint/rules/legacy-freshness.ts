/**
 * `correctness/freshness` (§10.5) and its two repo-scoped siblings (registry freshness, repo-root
 * artifact freshness — the latter also the source of the `single-artifact-host` and
 * `root-artifact-collision` legacy codes). Each wraps the corresponding existing
 * `pipeline/validate.ts` function, which already bakes the CI/local severity distinction into the
 * `Finding` it returns (hard in CI, soft locally) — `findingToDiagnostic` carries that straight
 * through to `error`/`warn`.
 *
 * @see docs/specs/architecture.md §10.5
 */

import { isObservingRepositoryReader } from '../../pipeline/repository-fs.js';
import {
  checkFreshness,
  checkPluginFreshness,
  checkRegistryFreshness,
  checkRootArtifactFreshness,
} from '../../pipeline/validate.js';
import { findingToDiagnostic } from '../diagnostic.js';
import type { PluginRuleContext, Diagnostic, InternalRuleContext, InternalRule } from '../types.js';
import { docsUrlFor } from './docs-url.js';

const FRESHNESS_ID = 'correctness/freshness';

/** Plugin-scoped freshness: in-plugin generated hook JSONs and `dist/**` bundle trees. */
export const pluginFreshnessRule = {
  meta: {
    id: FRESHNESS_ID,
    category: 'correctness',
    defaultSeverity: 'error',
    description:
      'Generated files (hook JSONs, dist bundles) match what `aipm build` would currently produce.',
    // Freshness needs the aipm workspace model (build-derived expected bytes) — aipm-repo only.
    appliesTo: ['aipm-repo'],
  },
  check(ctx: PluginRuleContext): Diagnostic[] {
    if (ctx.skipFreshness) return [];
    const { fs } = ctx;
    const findings = isObservingRepositoryReader(fs)
      ? checkFreshness(ctx.pluginDir, ctx.distDir, ctx.config, ctx.ci, fs)
      : checkPluginFreshness(ctx.pluginDir, ctx.distDir, ctx.config, ctx.ci, fs);
    return findings.map((f) =>
      findingToDiagnostic(f, FRESHNESS_ID, 'correctness', docsUrlFor(FRESHNESS_ID)),
    );
  },
} satisfies InternalRule<PluginRuleContext>;

/** Repo-scoped freshness: the generated marketplace registries. Requires `ctx.workspaceConfig`. */
export const registryFreshnessRule = {
  meta: {
    id: FRESHNESS_ID,
    category: 'correctness',
    defaultSeverity: 'error',
    description:
      'Generated marketplace registries match what `aipm build` would currently produce.',
    // Requires ctx.workspaceConfig (aipm.workspace.ts) — repo-scoped, aipm-repo only.
    appliesTo: ['aipm-repo'],
  },
  async check(ctx: InternalRuleContext): Promise<Diagnostic[]> {
    if (
      ctx.registryDiscovery === undefined ||
      ctx.workspaceConfig === undefined ||
      ctx.skipFreshness
    )
      return [];
    const findings = await checkRegistryFreshness(
      ctx.repoRoot,
      ctx.registryDiscovery,
      ctx.workspaceConfig,
      ctx.ci,
      ctx.fs,
    );
    return findings.map((f) =>
      findingToDiagnostic(f, FRESHNESS_ID, 'correctness', docsUrlFor(FRESHNESS_ID)),
    );
  },
} satisfies InternalRule;

const ROOT_ARTIFACT_ID = 'correctness/root-artifact-freshness';

/**
 * Repo-scoped: single-artifact-host root artifacts (gemini/kiro). Surfaces
 * `single-artifact-host` (always hard/error), `root-artifact-collision` (always hard/error), and
 * `freshness` (CI/local, via the wrapped function) findings — each finding's own `code` becomes
 * the diagnostic's `legacyCode`. Requires `ctx.workspaceConfig`.
 */
export const rootArtifactFreshnessRule = {
  meta: {
    id: ROOT_ARTIFACT_ID,
    category: 'correctness',
    defaultSeverity: 'error',
    description:
      'Single-artifact-host (gemini/kiro) repo-root artifacts are unambiguous, collision-free, and fresh.',
    // Requires ctx.workspaceConfig (aipm.workspace.ts) — repo-scoped, aipm-repo only.
    appliesTo: ['aipm-repo'],
  },
  async check(ctx: InternalRuleContext): Promise<Diagnostic[]> {
    if (ctx.registryDiscovery === undefined || ctx.workspaceConfig === undefined) return [];
    const findings = await checkRootArtifactFreshness(
      ctx.repoRoot,
      ctx.registryDiscovery,
      ctx.workspaceConfig,
      ctx.ci,
      ctx.skipFreshness,
      ctx.fs,
    );
    return findings.map((f) =>
      findingToDiagnostic(f, ROOT_ARTIFACT_ID, 'correctness', docsUrlFor(ROOT_ARTIFACT_ID)),
    );
  },
} satisfies InternalRule;
