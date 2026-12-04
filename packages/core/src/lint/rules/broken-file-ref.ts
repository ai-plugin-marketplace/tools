/**
 * `correctness/broken-file-ref` (§3.2, new rule) — manifest and frontmatter references to files
 * that don't exist.
 *
 * Scans every manifest/frontmatter document a plugin may author (the native targets' `plugin.json`s,
 * `gemini-extension.json`, `POWER.md`, and every `skills/<name>/SKILL.md`, `agents/*.md`,
 * `commands/*.md`) for string field values shaped like a relative reference (`./...`, the
 * convention every target schema already uses for `skills`/`agents`/`commands`/`hooks` fields —
 * see `targets/claude/schemas.ts`), and reports any that don't resolve to a real path relative to
 * the plugin directory. Diagnostics carry a range resolved from the source document via the
 * document layer (L-D3) whenever the owning field can be located.
 *
 * Collection is scoped to {@link PATH_BEARING_KEYS} — the specific top-level manifest fields that
 * the target schemas actually type as file/directory references — rather than walking the whole
 * parsed value. A prose field like `description` is never inspected, even when its value happens
 * to start with `./` (e.g. "./scripts contains helper code"); only `hooks`/`commands`/`agents`/
 * `skills` are.
 */

import {
  getRepositoryDocument,
  requireRepositoryReader,
  repositoryDirent,
  repositoryPresence,
  repositoryListing,
  type InvocationRepositoryFs,
} from '../../pipeline/repository-fs.js';
import * as path from 'node:path';
import type { Diagnostic, InternalRuleContext, InternalRule } from '../types.js';
import { rangeForPath } from '../document.js';
import { docsUrlFor } from './docs-url.js';

const RULE_ID = 'correctness/broken-file-ref';

/** A file-ref-shaped string value found while walking a parsed document, with its JSON/YAML path. */
export interface FoundRef {
  path: (string | number)[];
  ref: string;
}

/**
 * Top-level manifest keys the target schemas type as genuine `./`-prefixed file/directory
 * references (see `hooks`/`commands`/`agents`/`skills` in `targets/claude/schemas.ts`, mirrored
 * across the other targets' schemas). Only these keys are walked for ref collection — a prose
 * field such as `description` or `argument-hint` is never inspected, regardless of its value.
 */
const PATH_BEARING_KEYS: ReadonlySet<string> = new Set(['hooks', 'commands', 'agents', 'skills']);

/** The reference shape this rule checks: the `./`-prefixed form every target schema uses. */
function isDotSlashRef(value: string): boolean {
  return value.startsWith('./');
}

/** Recursively collect every string value accepted by `isRef` within an already-scoped subtree. */
function collectRefs(
  value: unknown,
  pathSoFar: (string | number)[],
  out: FoundRef[],
  isRef: (value: string) => boolean,
): void {
  if (typeof value === 'string') {
    if (isRef(value)) out.push({ path: pathSoFar, ref: value });
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => {
      collectRefs(v, [...pathSoFar, i], out, isRef);
    });
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) collectRefs(v, [...pathSoFar, k], out, isRef);
  }
}

/**
 * Collect refs only from {@link PATH_BEARING_KEYS} top-level fields of a parsed
 * manifest/frontmatter value — never from prose fields like `description`. `isRef` decides which
 * string values count as a reference; it defaults to this rule's `./`-prefixed shape. Shared with
 * `correctness/plugin-self-containment`, which inspects the same fields for a wider set of shapes.
 */
export function collectTopLevelRefs(
  value: unknown,
  out: FoundRef[],
  isRef: (value: string) => boolean = isDotSlashRef,
): void {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return;
  for (const [key, v] of Object.entries(value)) {
    if (!PATH_BEARING_KEYS.has(key)) continue;
    collectRefs(v, [key], out, isRef);
  }
}

/**
 * Candidate manifest/frontmatter files a plugin may author, relative to the plugin directory.
 * The reference sites `correctness/broken-file-ref` and `correctness/plugin-self-containment` scan.
 *
 * The Open Plugins manifest (root `plugin.json`) is deliberately absent. Agent Plugins 1.0.0 fixes
 * component locations (§6) and has no path-bearing manifest fields; a leftover `skills`/`agents`
 * field there is ignored by hosts and reported by target validation as an unknown field, so it
 * must not also be reported as a broken reference.
 * @see https://github.com/agentplugins/agent-plugins-spec/blob/v1.0.0/spec/1.0.0.md
 */
export function candidateRelPaths(pluginDir: string, fs: InvocationRepositoryFs): string[] {
  requireRepositoryReader(fs);
  const rel: string[] = [
    '.claude-plugin/plugin.json',
    '.codex-plugin/plugin.json',
    '.cursor-plugin/plugin.json',
    'gemini-extension.json',
    'POWER.md',
  ];

  const skillsDir = path.join(pluginDir, 'skills');
  if (repositoryPresence(fs.existsSync(skillsDir))) {
    for (const entry of repositoryListing(fs.readdirSync(skillsDir, { withFileTypes: true }))) {
      if (repositoryDirent(entry).directory)
        rel.push(`skills/${repositoryDirent(entry).name}/SKILL.md`);
    }
  }
  for (const sub of ['agents', 'commands'] as const) {
    const dir = path.join(pluginDir, sub);
    if (!repositoryPresence(fs.existsSync(dir))) continue;
    for (const entry of repositoryListing(fs.readdirSync(dir, { withFileTypes: true }))) {
      if (repositoryDirent(entry).file && repositoryDirent(entry).name.endsWith('.md'))
        rel.push(`${sub}/${repositoryDirent(entry).name}`);
    }
  }

  return rel;
}

export const brokenFileRefRule: InternalRule = {
  meta: {
    id: RULE_ID,
    category: 'correctness',
    defaultSeverity: 'error',
    description: 'Manifest and frontmatter references to files that do not exist.',
    // Content-only (needs just the manifest/frontmatter file) — applies wherever one can appear.
    appliesTo: ['aipm-repo', 'claude-plugin', 'open-plugins', 'skills-dir', 'claude-user-config'],
  },
  check(ctx: InternalRuleContext): Diagnostic[] {
    const { fs } = ctx;
    const diagnostics: Diagnostic[] = [];

    for (const rel of candidateRelPaths(ctx.pluginDir, fs)) {
      const absPath = path.join(ctx.pluginDir, rel);
      if (!repositoryPresence(fs.existsSync(absPath))) continue;
      const doc = getRepositoryDocument(ctx.fs, absPath, ctx.scannedFiles);
      if (doc?.value === undefined) continue;

      const refs: FoundRef[] = [];
      collectTopLevelRefs(doc.value, refs);

      for (const { path: refPath, ref } of refs) {
        const target = path.join(ctx.pluginDir, ref.slice(2));
        if (repositoryPresence(fs.existsSync(target))) continue;
        const range = rangeForPath(doc, refPath);
        const diagnostic: Diagnostic = {
          ruleId: RULE_ID,
          category: 'correctness',
          severity: 'error',
          message: `${rel}: reference '${ref}' at '${refPath.join('.')}' does not resolve to an existing file.`,
          file: rel,
          docsUrl: docsUrlFor(RULE_ID),
          hint: `Create '${ref}' relative to the plugin directory, or remove the reference from ${rel}.`,
        };
        if (range !== undefined) diagnostic.range = range;
        diagnostics.push(diagnostic);
      }
    }

    return diagnostics;
  },
};
