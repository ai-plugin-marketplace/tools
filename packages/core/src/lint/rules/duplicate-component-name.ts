/**
 * `correctness/duplicate-component-name` (§3.2, new rule) — colliding skill/agent/command names
 * within a unit (a plugin). Checked independently within each of the three component kinds
 * (two skills sharing a name is a collision; a skill and an agent sharing a name is not — they
 * are installed into distinct namespaces).
 *
 * A component's name is its frontmatter `name` field when present (the authored identity used by
 * the host), falling back to the directory/file basename when frontmatter carries no `name` (the
 * effective identity a host would key on regardless).
 */

import {
  getRepositoryDocument,
  repositoryDirent,
  repositoryPresence,
  repositoryListing,
} from '../../pipeline/repository-fs.js';
import * as path from 'node:path';
import { rangeForPath } from '../document.js';
import type { Diagnostic, InternalRuleContext, InternalRule } from '../types.js';
import { docsUrlFor } from './docs-url.js';

const RULE_ID = 'correctness/duplicate-component-name';

interface ComponentEntry {
  /** Repo-relative-to-plugin path, e.g. 'skills/foo/SKILL.md'. */
  rel: string;
  name: string;
}

/** Resolve a component's effective name: frontmatter `name` field, else the fallback basename. */
function resolveName(
  ctx: InternalRuleContext,
  rel: string,
  fallback: string,
): { name: string; hasNameField: boolean } {
  const absPath = path.join(ctx.pluginDir, rel);
  const doc = getRepositoryDocument(ctx.fs, absPath, ctx.scannedFiles);
  const value = doc?.value;
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const name = 'name' in value ? value.name : undefined;
    if (typeof name === 'string' && name.length > 0) return { name, hasNameField: true };
  }
  return { name: fallback, hasNameField: false };
}

function collectSkills(ctx: InternalRuleContext): ComponentEntry[] {
  const { fs } = ctx;
  const skillsDir = path.join(ctx.pluginDir, 'skills');
  if (!repositoryPresence(fs.existsSync(skillsDir))) return [];
  const out: ComponentEntry[] = [];
  for (const entry of repositoryListing(fs.readdirSync(skillsDir, { withFileTypes: true }))) {
    if (!repositoryDirent(entry).directory) continue;
    const rel = `skills/${repositoryDirent(entry).name}/SKILL.md`;
    if (!repositoryPresence(fs.existsSync(path.join(ctx.pluginDir, rel)))) continue;
    out.push({ rel, ...resolveName(ctx, rel, repositoryDirent(entry).name) });
  }
  return out;
}

function collectFlatMarkdown(
  ctx: InternalRuleContext,
  sub: 'agents' | 'commands',
): ComponentEntry[] {
  const { fs } = ctx;
  const dir = path.join(ctx.pluginDir, sub);
  if (!repositoryPresence(fs.existsSync(dir))) return [];
  const out: ComponentEntry[] = [];
  for (const entry of repositoryListing(fs.readdirSync(dir, { withFileTypes: true }))) {
    if (!repositoryDirent(entry).file || !repositoryDirent(entry).name.endsWith('.md')) continue;
    const rel = `${sub}/${repositoryDirent(entry).name}`;
    const fallback = repositoryDirent(entry).name.slice(0, -'.md'.length);
    out.push({ rel, ...resolveName(ctx, rel, fallback) });
  }
  return out;
}

function reportDuplicates(
  ctx: InternalRuleContext,
  kind: string,
  entries: ComponentEntry[],
): Diagnostic[] {
  const byName = new Map<string, ComponentEntry[]>();
  for (const entry of entries) {
    const group = byName.get(entry.name) ?? [];
    group.push(entry);
    byName.set(entry.name, group);
  }

  const diagnostics: Diagnostic[] = [];
  for (const [name, group] of byName) {
    if (group.length < 2) continue;
    for (const entry of group) {
      const others = group.filter((e) => e !== entry).map((e) => e.rel);
      const doc = getRepositoryDocument(
        ctx.fs,
        path.join(ctx.pluginDir, entry.rel),
        ctx.scannedFiles,
      );
      const range = doc !== undefined ? rangeForPath(doc, ['name']) : undefined;
      diagnostics.push({
        ruleId: RULE_ID,
        category: 'correctness',
        severity: 'error',
        message: `${entry.rel}: ${kind} name '${name}' collides with ${others.join(', ')}.`,
        file: entry.rel,
        docsUrl: docsUrlFor(RULE_ID),
        hint: `Rename this ${kind} (or the others) so every ${kind} name is unique within the plugin.`,
        ...(range !== undefined ? { range } : {}),
      });
    }
  }
  return diagnostics;
}

export const duplicateComponentNameRule: InternalRule = {
  meta: {
    id: RULE_ID,
    category: 'correctness',
    defaultSeverity: 'error',
    description: 'No two skills (or agents, or commands) within a plugin share the same name.',
    // Content-only (needs just the skills/agents/commands directories) — applies broadly.
    appliesTo: ['aipm-repo', 'claude-plugin', 'open-plugins', 'skills-dir', 'claude-user-config'],
  },
  check(ctx: InternalRuleContext): Diagnostic[] {
    return [
      ...reportDuplicates(ctx, 'skill', collectSkills(ctx)),
      ...reportDuplicates(ctx, 'agent', collectFlatMarkdown(ctx, 'agents')),
      ...reportDuplicates(ctx, 'command', collectFlatMarkdown(ctx, 'commands')),
    ];
  },
};
