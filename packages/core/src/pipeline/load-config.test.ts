/**
 * Tests for the runtime `aipm.config.ts` loader (jiti-based, §6.1, P6).
 *
 * These verify the loader can import a TypeScript config that imports `defineConfig` from
 * `@ai-plugin-marketplace/core` (resolved via the jiti alias), re-validate it into a branded
 * `AipmConfig`, and surface every failure mode as a `ConfigLoadError`.
 *
 * @see docs/specs/architecture.md §6.1 (envelope declaration), P6 (TypeScript end-to-end)
 */

import { createValidationReader, repositoryPresence } from './repository-fs.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  ConfigLoadError,
  hasRepoConfig,
  hasWorkspaceConfig,
  loadPluginConfig as loadPluginConfigWithReader,
  loadRepoConfig,
  loadWorkspaceConfig as loadWorkspaceConfigWithReader,
} from './load-config.js';

function loadPluginConfig(pluginDir: string) {
  return loadPluginConfigWithReader(pluginDir, createValidationReader());
}

function loadWorkspaceConfig(repoRoot: string) {
  return loadWorkspaceConfigWithReader(repoRoot, createValidationReader());
}

let pluginDir: string;

beforeEach(() => {
  pluginDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aipm-loadcfg-'));
});

afterEach(() => {
  if (fs.existsSync(pluginDir)) fs.rmSync(pluginDir, { recursive: true });
});

/** Write an `aipm.config.ts` with the given source body. */
function writeConfig(source: string): void {
  fs.writeFileSync(path.join(pluginDir, 'aipm.config.ts'), source, 'utf-8');
}

/** Write an `aipm.repo.ts` with the given source body (reusing pluginDir as a repo root). */
function writeRepoConfig(source: string): void {
  fs.writeFileSync(path.join(pluginDir, 'aipm.repo.ts'), source, 'utf-8');
}

/** Write an `aipm.workspace.ts` with the given source body (reusing pluginDir as a repo root). */
function writeWorkspaceConfig(source: string): void {
  fs.writeFileSync(path.join(pluginDir, 'aipm.workspace.ts'), source, 'utf-8');
}

describe('loadPluginConfig — success', () => {
  it('loads a config that imports defineConfig from the core package', async () => {
    writeConfig(
      `import { defineConfig } from '@ai-plugin-marketplace/core';\n` +
        `export default defineConfig({ version: '1.2.3', targets: ['claude', 'gemini'] });\n`,
    );

    const config = await loadPluginConfig(pluginDir);

    expect(config.version).toBe('1.2.3');
    expect(config.targets).toStrictEqual(['claude', 'gemini']);
  });

  it('re-validates a plain-object default export through defineConfig (brand applied)', async () => {
    // Author bypassed defineConfig in source — the loader still brands and validates it.
    writeConfig(`export default { version: '0.1.0', targets: ['kiro'] };\n`);

    const config = await loadPluginConfig(pluginDir);

    expect(config.targets).toStrictEqual(['kiro']);
  });

  it('re-reads a config rewritten in-process (jiti fsCache must be content-keyed, not stale)', async () => {
    // Regression guard for the loader's caching policy: `fsCache: true` (the on-disk transpile
    // cache) is only safe because it is keyed by source CONTENT, and `moduleCache: false` forces
    // re-evaluation. If a future jiti change (or a switch to mtime/path keying) reintroduced stale
    // reads, this would fail — the loader would return the first config after the file was rewritten
    // at the same path. Each call creates a fresh reader, so each exercises Jiti directly.
    writeConfig(`export default { version: '0.1.0', targets: ['claude'] };\n`);
    const first = await loadPluginConfig(pluginDir);
    expect(first.targets).toStrictEqual(['claude']);

    // Overwrite the SAME path with different content and reload.
    writeConfig(`export default { version: '0.2.0', targets: ['cursor', 'gemini'] };\n`);
    const second = await loadPluginConfig(pluginDir);
    expect(second.targets).toStrictEqual(['cursor', 'gemini']);
    expect(second.version).toBe('0.2.0');
  });
});

describe('loadPluginConfig — failure modes', () => {
  it('throws ConfigLoadError when aipm.config.ts is absent', async () => {
    await expect(loadPluginConfig(pluginDir)).rejects.toBeInstanceOf(ConfigLoadError);
    await expect(loadPluginConfig(pluginDir)).rejects.toThrow(/No aipm\.config\.ts/);
  });

  it('throws ConfigLoadError for an invalid semver version', async () => {
    writeConfig(`export default { version: 'not-semver', targets: ['claude'] };\n`);
    await expect(loadPluginConfig(pluginDir)).rejects.toBeInstanceOf(ConfigLoadError);
    await expect(loadPluginConfig(pluginDir)).rejects.toThrow(/Invalid aipm\.config/);
  });

  it('throws ConfigLoadError for an unknown target id', async () => {
    writeConfig(`export default { version: '0.1.0', targets: ['cluade'] };\n`);
    await expect(loadPluginConfig(pluginDir)).rejects.toBeInstanceOf(ConfigLoadError);
  });

  it('throws ConfigLoadError for an empty targets array', async () => {
    writeConfig(`export default { version: '0.1.0', targets: [] };\n`);
    await expect(loadPluginConfig(pluginDir)).rejects.toBeInstanceOf(ConfigLoadError);
  });

  it('throws ConfigLoadError when there is no default export', async () => {
    writeConfig(`export const notDefault = { version: '0.1.0', targets: ['claude'] };\n`);
    await expect(loadPluginConfig(pluginDir)).rejects.toThrow(/no default export/);
  });

  it('throws ConfigLoadError when the module fails to import (syntax error)', async () => {
    writeConfig(`export default { this is not valid typescript`);
    await expect(loadPluginConfig(pluginDir)).rejects.toBeInstanceOf(ConfigLoadError);
  });
});

describe('loadRepoConfig', () => {
  it('returns the historical defaults when no aipm.repo.ts is present', async () => {
    expect(repositoryPresence(hasRepoConfig(pluginDir, createValidationReader()))).toBe(false);
    await expect(loadRepoConfig(pluginDir, createValidationReader())).resolves.toMatchObject({
      pluginsRoot: 'plugins',
      distDir: 'dist',
    });
  });

  it('applies defaults for omitted fields', async () => {
    writeRepoConfig(`export default { pluginsRoot: 'agent-plugins' };\n`);
    expect(repositoryPresence(hasRepoConfig(pluginDir, createValidationReader()))).toBe(true);
    await expect(loadRepoConfig(pluginDir, createValidationReader())).resolves.toMatchObject({
      pluginsRoot: 'agent-plugins',
      distDir: 'dist',
    });
  });

  it('loads a config that imports defineRepoConfig from the core package', async () => {
    writeRepoConfig(
      `import { defineRepoConfig } from '@ai-plugin-marketplace/core';\n` +
        `export default defineRepoConfig({ pluginsRoot: 'a/plugins', distDir: 'a/dist' });\n`,
    );
    await expect(loadRepoConfig(pluginDir, createValidationReader())).resolves.toMatchObject({
      pluginsRoot: 'a/plugins',
      distDir: 'a/dist',
    });
  });

  it('throws ConfigLoadError for an absolute pluginsRoot', async () => {
    writeRepoConfig(`export default { pluginsRoot: '/abs' };\n`);
    await expect(loadRepoConfig(pluginDir, createValidationReader())).rejects.toBeInstanceOf(
      ConfigLoadError,
    );
    await expect(loadRepoConfig(pluginDir, createValidationReader())).rejects.toThrow(
      /Invalid aipm\.repo/,
    );
  });

  it('throws ConfigLoadError for a pluginsRoot with a .. escape', async () => {
    writeRepoConfig(`export default { pluginsRoot: '../escape' };\n`);
    await expect(loadRepoConfig(pluginDir, createValidationReader())).rejects.toBeInstanceOf(
      ConfigLoadError,
    );
  });

  it('throws ConfigLoadError for an unknown key (strict schema)', async () => {
    writeRepoConfig(`export default { plugins: 'agent-plugins' };\n`);
    await expect(loadRepoConfig(pluginDir, createValidationReader())).rejects.toBeInstanceOf(
      ConfigLoadError,
    );
  });
});

describe('loadWorkspaceConfig', () => {
  it('returns undefined when no aipm.workspace.ts is present (registry generation opt-out)', async () => {
    expect(repositoryPresence(hasWorkspaceConfig(pluginDir, createValidationReader()))).toBe(false);
    await expect(loadWorkspaceConfig(pluginDir)).resolves.toBeUndefined();
  });

  it('loads a config that imports defineWorkspace from the core package', async () => {
    writeWorkspaceConfig(
      `import { defineWorkspace } from '@ai-plugin-marketplace/core';\n` +
        `export default defineWorkspace({ marketplace: { name: 'my-market', description: 'desc' } });\n`,
    );
    expect(repositoryPresence(hasWorkspaceConfig(pluginDir, createValidationReader()))).toBe(true);
    const ws = await loadWorkspaceConfig(pluginDir);
    expect(ws?.marketplace.name).toBe('my-market');
    expect(ws?.marketplace.description).toBe('desc');
  });

  it('re-validates a plain-object default export through defineWorkspace (brand applied)', async () => {
    writeWorkspaceConfig(`export default { marketplace: { name: 'plain-object-market' } };\n`);
    const ws = await loadWorkspaceConfig(pluginDir);
    expect(ws?.marketplace.name).toBe('plain-object-market');
  });

  it('throws ConfigLoadError for a missing marketplace.name', async () => {
    writeWorkspaceConfig(`export default { marketplace: {} };\n`);
    await expect(loadWorkspaceConfig(pluginDir)).rejects.toBeInstanceOf(ConfigLoadError);
    await expect(loadWorkspaceConfig(pluginDir)).rejects.toThrow(/Invalid aipm\.workspace/);
  });

  it('throws ConfigLoadError for an unknown key (strict schema)', async () => {
    writeWorkspaceConfig(`export default { marketplace: { name: 'm' }, extra: true };\n`);
    await expect(loadWorkspaceConfig(pluginDir)).rejects.toBeInstanceOf(ConfigLoadError);
  });

  it('throws ConfigLoadError when there is no default export', async () => {
    writeWorkspaceConfig(`export const notDefault = { marketplace: { name: 'm' } };\n`);
    await expect(loadWorkspaceConfig(pluginDir)).rejects.toThrow(/no default export/);
  });
});
