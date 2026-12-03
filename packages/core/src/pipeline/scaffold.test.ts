/**
 * Tests for the scaffolding + compatibility-assist pipeline orchestrators.
 *
 * Uses real temp directories (`fs.mkdtempSync`) following the pattern in
 * `targets/gemini/bundle.test.ts`. Covers `runScaffold` (file set + valid aipm.config.ts),
 * `runAddTarget` (adds files, preserve-or-warn on existing files — never overwrites, updates the
 * envelope), and `runCheckSupport` (declared/missingArtifacts/suggestions for hand-built
 * fixtures). Includes negative cases.
 *
 * @see docs/specs/architecture.md §6, §6.4, §12.5
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DEFAULT_SCAFFOLD_TARGETS, TARGET_IDS } from './types.js';
import { runBuild } from './build.js';
import {
  parseDeclaredTargets,
  renderAipmConfig,
  runAddTarget,
  runCheckSupport,
  runScaffold,
  validatePluginName,
} from './scaffold.js';
import { validateKiroPlugin } from '@ai-plugin-marketplace/normalizer';

import { runValidate } from './validate.js';

interface MarketplaceRegistryShape {
  plugins?: { name: string; source: string }[];
  [key: string]: unknown;
}

/** Parse a marketplace registry file into its typed shape. */
function readRegistry(repoRoot: string, dir: string): MarketplaceRegistryShape {
  const full = path.join(repoRoot, dir, 'marketplace.json');
  return JSON.parse(fs.readFileSync(full, 'utf-8')) as MarketplaceRegistryShape;
}

/** True iff the registry under `repoRoot/<dir>/marketplace.json` exists. */
function registryExists(repoRoot: string, dir: string): boolean {
  return fs.existsSync(path.join(repoRoot, dir, 'marketplace.json'));
}

// ---------------------------------------------------------------------------
// Temp directory management
// ---------------------------------------------------------------------------

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-scaffold-test-'));
});

afterEach(() => {
  if (tmpDir && fs.existsSync(tmpDir)) {
    fs.rmSync(tmpDir, { recursive: true });
  }
});

/** Read a file under a plugin dir; '' if absent. */
function read(pluginDir: string, rel: string): string {
  const full = path.join(pluginDir, rel);
  return fs.existsSync(full) ? fs.readFileSync(full, 'utf-8') : '';
}

/** Hand-build a plugin fixture: write aipm.config.ts with the given targets plus extra files. */
function buildFixture(targets: readonly string[], extraFiles: Record<string, string> = {}): string {
  const pluginDir = path.join(tmpDir, 'fixture-plugin');
  fs.mkdirSync(pluginDir, { recursive: true });
  const targetList = targets.map((t) => `'${t}'`).join(', ');
  fs.writeFileSync(
    path.join(pluginDir, 'aipm.config.ts'),
    `import { defineConfig } from '@ai-plugin-marketplace/core';\n\nexport default defineConfig({\n  version: '0.1.0',\n  targets: [${targetList}],\n});\n`,
    'utf-8',
  );
  for (const [rel, content] of Object.entries(extraFiles)) {
    const full = path.join(pluginDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf-8');
  }
  return pluginDir;
}

// ---------------------------------------------------------------------------
// validatePluginName
// ---------------------------------------------------------------------------

describe('validatePluginName', () => {
  it('accepts a valid slug', () => {
    expect(() => {
      validatePluginName('my-plugin');
    }).not.toThrow();
  });

  it.each([
    ['', 'empty'],
    ['My-Plugin', 'uppercase'],
    ['1plugin', 'leading digit'],
    ['my--plugin', 'consecutive hyphens'],
    ['my-plugin-', 'trailing hyphen'],
    ['my_plugin', 'underscore'],
  ])('rejects %s (%s)', (name) => {
    expect(() => {
      validatePluginName(name);
    }).toThrow();
  });
});

// ---------------------------------------------------------------------------
// renderAipmConfig / parseDeclaredTargets round-trip
// ---------------------------------------------------------------------------

describe('renderAipmConfig + parseDeclaredTargets', () => {
  it('round-trips a target set in canonical order', () => {
    const source = renderAipmConfig(['gemini', 'claude']);
    expect(parseDeclaredTargets(source)).toStrictEqual(['claude', 'gemini']);
  });

  it('emits version 0.0.1 (INITIAL_PLUGIN_VERSION) and a defineConfig call', () => {
    // Must match every per-target scaffold module's manifest `version` field (also
    // INITIAL_PLUGIN_VERSION) so a freshly-scaffolded plugin passes `version-consistency`.
    const source = renderAipmConfig(['claude']);
    expect(source).toContain("version: '0.0.1'");
    expect(source).toContain('defineConfig(');
  });

  it('ignores unknown target IDs when parsing (negative)', () => {
    const source =
      "export default defineConfig({ version: '0.1.0', targets: ['claude', 'bogus'] });";
    expect(parseDeclaredTargets(source)).toStrictEqual(['claude']);
  });

  it('throws when no targets array literal is present (negative)', () => {
    expect(() => parseDeclaredTargets('export default {};')).toThrow(/targets/);
  });
});

// ---------------------------------------------------------------------------
// runScaffold
// ---------------------------------------------------------------------------

describe('runScaffold', () => {
  it('creates the canonical file set for all default targets by default', async () => {
    // `pluginsDir` must NOT be `tmpDir` itself: `runScaffold` derives `repoRoot =
    // dirname(pluginsDir)` for marketplace registration (§4.4), so passing `tmpDir` directly would
    // write `marketplace.json`/etc. to `dirname(tmpDir)` — the shared OS temp dir, outside the
    // sandbox `afterEach` cleans up.
    const pluginsDir = path.join(tmpDir, 'plugins');
    await runScaffold('my-plugin', pluginsDir, {});
    const pluginDir = path.join(pluginsDir, 'my-plugin');

    for (const rel of [
      'aipm.config.ts',
      'README.md',
      'LICENSE',
      '.claude-plugin/plugin.json',
      '.codex-plugin/plugin.json',
      '.cursor-plugin/plugin.json',
      // Open Plugins and Kiro: root `plugin.json` (Agent Plugins 1.0.0 §5.1).
      'plugin.json',
      'gemini-extension.json',
      'GEMINI.md',
    ]) {
      expect(fs.existsSync(path.join(pluginDir, rel)), `expected ${rel}`).toBe(true);
    }
  });

  // Regression test for issue #94: `vercel` shipped in the default scaffolded target list but
  // emitted zero build artifacts (its only artifact is an author-authored `skills/*/SKILL.md`
  // the scaffold never seeds), so a fresh scaffold silently included a no-op target.
  it('does not declare vercel among the default targets (issue #94)', async () => {
    // See the note in the previous test: `pluginsDir` must be a child of `tmpDir`, not `tmpDir`
    // itself, so marketplace registration writes stay inside the sandbox.
    const pluginsDir = path.join(tmpDir, 'plugins');
    await runScaffold('my-plugin', pluginsDir, {});
    const pluginDir = path.join(pluginsDir, 'my-plugin');
    const declared = parseDeclaredTargets(read(pluginDir, 'aipm.config.ts'));
    expect(declared).not.toContain('vercel');
    expect(declared).toStrictEqual([...DEFAULT_SCAFFOLD_TARGETS]);
    expect(fs.existsSync(path.join(pluginDir, 'skills', 'my-plugin', 'SKILL.md'))).toBe(false);
  });

  it('writes an aipm.config.ts declaring exactly the requested targets', async () => {
    await runScaffold('my-plugin', tmpDir, { targets: ['claude', 'gemini'] });
    const pluginDir = path.join(tmpDir, 'my-plugin');
    expect(parseDeclaredTargets(read(pluginDir, 'aipm.config.ts'))).toStrictEqual([
      'claude',
      'gemini',
    ]);
  });

  it('only scaffolds files for the requested targets', async () => {
    await runScaffold('my-plugin', tmpDir, { targets: ['claude'] });
    const pluginDir = path.join(tmpDir, 'my-plugin');
    expect(fs.existsSync(path.join(pluginDir, '.claude-plugin/plugin.json'))).toBe(true);
    // Gemini was not requested — its manifest must not appear.
    expect(fs.existsSync(path.join(pluginDir, 'gemini-extension.json'))).toBe(false);
  });

  it('threads the description into manifests and README', async () => {
    await runScaffold('my-plugin', tmpDir, { targets: ['claude'], description: 'Specific text' });
    const pluginDir = path.join(tmpDir, 'my-plugin');
    expect(read(pluginDir, '.claude-plugin/plugin.json')).toContain('Specific text');
    expect(read(pluginDir, 'README.md')).toContain('Specific text');
  });

  it('rejects an invalid plugin name (negative)', async () => {
    await expect(runScaffold('Bad-Name', tmpDir, {})).rejects.toThrow(/Invalid plugin name/);
  });

  it('refuses to scaffold over an existing directory (negative)', async () => {
    fs.mkdirSync(path.join(tmpDir, 'my-plugin'), { recursive: true });
    await expect(runScaffold('my-plugin', tmpDir, {})).rejects.toThrow(/already exists/);
  });

  it('is deterministic: two scaffolds produce identical aipm.config.ts', async () => {
    await runScaffold('plugin-a', tmpDir, { targets: ['claude', 'kiro'] });
    await runScaffold('plugin-b', tmpDir, { targets: ['kiro', 'claude'] });
    const a = read(path.join(tmpDir, 'plugin-a'), 'aipm.config.ts');
    const b = read(path.join(tmpDir, 'plugin-b'), 'aipm.config.ts');
    // Differ only in nothing target-related — both render the same canonical targets array.
    expect(a).toBe(b);
  });
});

// ---------------------------------------------------------------------------
// runAddTarget
// ---------------------------------------------------------------------------

describe('runAddTarget', () => {
  it('leaves a legacy Kiro power alone when kiro is added again', async () => {
    const legacyMcp = `${JSON.stringify({ mcpServers: { srv: { command: 'node' } } }, null, 2)}\n`;
    const pluginDir = buildFixture(['kiro'], {
      'POWER.md': '---\nname: fixture-plugin\ndescription: A power\n---\n\n# Power\n',
      'mcp.json': legacyMcp,
    });

    const outcome = await runAddTarget(pluginDir, 'kiro');

    expect(outcome.status).toBe('already-present');
    expect(outcome.written).toStrictEqual([]);
    expect(fs.existsSync(path.join(pluginDir, 'plugin.json'))).toBe(false);
    expect(read(pluginDir, 'mcp.json')).toBe(legacyMcp);
  });

  it("fills a missing manifest version from aipm.config.ts, not the scaffold's starter", async () => {
    const pluginDir = buildFixture(['open-plugins'], {
      'plugin.json': `${JSON.stringify({ name: 'fixture-plugin' }, null, 2)}\n`,
    });
    const config = path.join(pluginDir, 'aipm.config.ts');
    fs.writeFileSync(config, read(pluginDir, 'aipm.config.ts').replace("'0.1.0'", "'2.3.4'"));

    await runAddTarget(pluginDir, 'kiro');

    const manifest = JSON.parse(read(pluginDir, 'plugin.json')) as Record<string, unknown>;
    expect(manifest['version']).toBe('2.3.4');
  });

  it('takes the filled version from the evaluated config, not a comment or the starter', async () => {
    const pluginDir = buildFixture(['open-plugins'], {
      'plugin.json': `${JSON.stringify({ name: 'fixture-plugin' }, null, 2)}\n`,
    });
    fs.writeFileSync(
      path.join(pluginDir, 'aipm.config.ts'),
      "import { defineConfig } from '@ai-plugin-marketplace/core';\n\n" +
        "// Previous release: version: '1.2.3'\n" +
        "const version = '4.5.6';\n\n" +
        "export default defineConfig({ version, targets: ['open-plugins'] });\n",
    );

    await runAddTarget(pluginDir, 'kiro');

    const manifest = JSON.parse(read(pluginDir, 'plugin.json')) as Record<string, unknown>;
    expect(manifest['version']).toBe('4.5.6');
  });

  it('refuses, writing nothing, when a version is needed and the config cannot be loaded', async () => {
    const pluginDir = buildFixture(['open-plugins'], {
      'plugin.json': `${JSON.stringify({ name: 'fixture-plugin' }, null, 2)}\n`,
    });
    const config = path.join(pluginDir, 'aipm.config.ts');
    fs.writeFileSync(config, `${read(pluginDir, 'aipm.config.ts')}\nthrow new Error('boom');\n`);
    const before = read(pluginDir, 'plugin.json');
    const configBefore = read(pluginDir, 'aipm.config.ts');

    await expect(runAddTarget(pluginDir, 'kiro')).rejects.toThrow(/could not be loaded/);
    expect(read(pluginDir, 'plugin.json')).toBe(before);
    expect(read(pluginDir, 'aipm.config.ts')).toBe(configBefore);
  });

  it.each(['9007199254740993', '1e400', '1e-400'])(
    'refuses, writing nothing, when filling fields would change the number %s',
    async (literal) => {
      const raw = `{\n  "name": "fixture-plugin",\n  "version": "0.1.0",\n  "x": ${literal}\n}\n`;
      const pluginDir = buildFixture(['open-plugins'], { 'plugin.json': raw });
      const configBefore = read(pluginDir, 'aipm.config.ts');

      await expect(runAddTarget(pluginDir, 'kiro')).rejects.toThrow(/change one of its numbers/);
      expect(read(pluginDir, 'plugin.json')).toBe(raw);
      expect(read(pluginDir, 'aipm.config.ts')).toBe(configBefore);
    },
  );

  it('keeps a manifest with such a number untouched when it lacks nothing', async () => {
    const pluginDir = buildFixture(['open-plugins']);
    await runAddTarget(pluginDir, 'kiro');
    const full = JSON.parse(read(pluginDir, 'plugin.json')) as Record<string, unknown>;
    const raw = `${JSON.stringify(full, null, 2).slice(0, -2)},\n  "x": 1e400\n}\n`;
    fs.writeFileSync(path.join(pluginDir, 'plugin.json'), raw);

    const outcome = await runAddTarget(pluginDir, 'kiro');

    expect(outcome.status).toBe('already-present');
    expect(read(pluginDir, 'plugin.json')).toBe(raw);
  });

  it('refuses to add open-plugins over a legacy Kiro power, writing nothing', async () => {
    const pluginDir = buildFixture(['kiro'], {
      'POWER.md': '---\nname: fixture-plugin\ndescription: A power\n---\n',
    });
    const configBefore = read(pluginDir, 'aipm.config.ts');

    await expect(runAddTarget(pluginDir, 'open-plugins')).rejects.toThrow(/legacy Kiro power/);
    expect(fs.existsSync(path.join(pluginDir, 'plugin.json'))).toBe(false);
    expect(read(pluginDir, 'aipm.config.ts')).toBe(configBefore);
  });

  it('fills the fields Kiro needs into a root plugin.json that Open Plugins wrote', async () => {
    await runScaffold('my-plugin', tmpDir, { targets: ['open-plugins'] });
    const pluginDir = path.join(tmpDir, 'my-plugin');
    const before = JSON.parse(read(pluginDir, 'plugin.json')) as Record<string, unknown>;

    const outcome = await runAddTarget(pluginDir, 'kiro');

    const after = JSON.parse(read(pluginDir, 'plugin.json')) as Record<string, unknown>;
    expect(outcome.written).toContain('plugin.json');
    expect(outcome.status).not.toBe('already-present');
    for (const [key, value] of Object.entries(before)) {
      if (typeof value !== 'object') expect(after[key]).toStrictEqual(value);
    }
    expect((after['author'] as { name?: unknown } | undefined)?.name).toEqual(expect.any(String));
    expect(Array.isArray(after['keywords'])).toBe(true);
    const findings = validateKiroPlugin(pluginDir).filter((f) => f.severity === 'hard');
    expect(findings).toStrictEqual([]);
  });

  it('refuses, changing nothing, when a shared mcp.json is not valid for the new target', async () => {
    await runScaffold('my-plugin', tmpDir, { targets: ['open-plugins'] });
    const pluginDir = path.join(tmpDir, 'my-plugin');
    // Open Plugins only warns about this document; Kiro rejects it.
    fs.writeFileSync(
      path.join(pluginDir, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          ok: { command: 'node', args: ['server.js'] },
          odd: { type: 'carrier-pigeon', url: 'https://example.com' },
        },
      }),
      'utf-8',
    );
    const configBefore = read(pluginDir, 'aipm.config.ts');
    const manifestBefore = read(pluginDir, 'plugin.json');
    const mcpBefore = read(pluginDir, 'mcp.json');

    await expect(runAddTarget(pluginDir, 'kiro')).rejects.toThrow(
      /would not be valid for 'kiro'[\s\S]*mcp\.json/,
    );
    expect(read(pluginDir, 'aipm.config.ts')).toBe(configBefore);
    expect(read(pluginDir, 'plugin.json')).toBe(manifestBefore);
    expect(read(pluginDir, 'mcp.json')).toBe(mcpBefore);
  });

  /** An Open Plugins mcp.json that Kiro rejects (Open Plugins only warns about it). */
  const KIRO_INVALID_MCP = JSON.stringify({
    mcpServers: { odd: { type: 'carrier-pigeon', url: 'https://example.com' } },
  });

  it('leaves symlinked shared files and their targets byte-identical when it refuses', async () => {
    await runScaffold('my-plugin', tmpDir, { targets: ['open-plugins'] });
    const pluginDir = path.join(tmpDir, 'my-plugin');
    // plugin.json is an absolute link to a richer manifest inside the plugin.
    const realManifest = path.join(pluginDir, 'meta', 'manifest.json');
    fs.mkdirSync(path.dirname(realManifest));
    fs.writeFileSync(
      realManifest,
      JSON.stringify({ name: 'my-plugin', version: '0.0.1', description: 'Mine', x: 1 }),
      'utf-8',
    );
    fs.rmSync(path.join(pluginDir, 'plugin.json'));
    fs.symlinkSync(realManifest, path.join(pluginDir, 'plugin.json'));
    fs.writeFileSync(path.join(pluginDir, 'mcp.json'), KIRO_INVALID_MCP, 'utf-8');
    const manifestBefore = read(pluginDir, 'meta/manifest.json');
    const configBefore = read(pluginDir, 'aipm.config.ts');

    await expect(runAddTarget(pluginDir, 'kiro')).rejects.toThrow(/plugin\.json is a symlink/);
    expect(fs.lstatSync(path.join(pluginDir, 'plugin.json')).isSymbolicLink()).toBe(true);
    expect(read(pluginDir, 'meta/manifest.json')).toBe(manifestBefore);
    expect(read(pluginDir, 'aipm.config.ts')).toBe(configBefore);
  });

  it('checks a shared mcp.json that links outside the plugin by what it points to', async () => {
    await runScaffold('my-plugin', tmpDir, { targets: ['open-plugins'] });
    const pluginDir = path.join(tmpDir, 'my-plugin');
    fs.writeFileSync(path.join(tmpDir, 'shared.json'), KIRO_INVALID_MCP, 'utf-8');
    fs.symlinkSync('../shared.json', path.join(pluginDir, 'mcp.json'));
    const configBefore = read(pluginDir, 'aipm.config.ts');

    await expect(runAddTarget(pluginDir, 'kiro')).rejects.toThrow(/would not be valid for 'kiro'/);
    expect(read(pluginDir, 'aipm.config.ts')).toBe(configBefore);
  });

  it('refuses when a shared manifest links outside the plugin, even if it needs no fields', async () => {
    await runScaffold('my-plugin', tmpDir, { targets: ['kiro'] });
    const pluginDir = path.join(tmpDir, 'my-plugin');
    fs.renameSync(path.join(pluginDir, 'plugin.json'), path.join(tmpDir, 'shared-manifest.json'));
    fs.symlinkSync('../shared-manifest.json', path.join(pluginDir, 'plugin.json'));
    const configBefore = read(pluginDir, 'aipm.config.ts');

    await expect(runAddTarget(pluginDir, 'open-plugins')).rejects.toThrow(
      /would not be valid for 'open-plugins'/,
    );
    expect(read(pluginDir, 'aipm.config.ts')).toBe(configBefore);
  });

  it('refuses when a shared mcp.json links to a directory', async () => {
    await runScaffold('my-plugin', tmpDir, { targets: ['open-plugins'] });
    const pluginDir = path.join(tmpDir, 'my-plugin');
    fs.mkdirSync(path.join(pluginDir, 'assets', 'config'), { recursive: true });
    fs.symlinkSync('assets/config', path.join(pluginDir, 'mcp.json'));
    const configBefore = read(pluginDir, 'aipm.config.ts');

    await expect(runAddTarget(pluginDir, 'kiro')).rejects.toThrow(/would not be valid for 'kiro'/);
    expect(read(pluginDir, 'aipm.config.ts')).toBe(configBefore);
  });

  it('adds the target when a valid shared mcp.json is an absolute link inside the plugin', async () => {
    await runScaffold('my-plugin', tmpDir, { targets: ['open-plugins'] });
    const pluginDir = path.join(tmpDir, 'my-plugin');
    const real = path.join(pluginDir, 'assets', 'mcp.json');
    fs.mkdirSync(path.dirname(real), { recursive: true });
    fs.writeFileSync(
      real,
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
        mcpServers: { ok: { type: 'stdio', command: 'node', args: ['server.js'] } },
      }),
      'utf-8',
    );
    fs.symlinkSync(real, path.join(pluginDir, 'mcp.json'));
    const realBefore = read(pluginDir, 'assets/mcp.json');

    await runAddTarget(pluginDir, 'kiro');

    expect(read(pluginDir, 'aipm.config.ts')).toContain("'kiro'");
    expect(read(pluginDir, 'assets/mcp.json')).toBe(realBefore);
  });

  it.each(['dist', 'node_modules', '.git'])(
    'adds the target when the shared manifest links into %s/',
    async (dir) => {
      await runScaffold('my-plugin', tmpDir, { targets: ['kiro'] });
      const pluginDir = path.join(tmpDir, 'my-plugin');
      const linked = path.join(pluginDir, 'assets', dir, 'manifest.json');
      fs.mkdirSync(path.dirname(linked), { recursive: true });
      fs.renameSync(path.join(pluginDir, 'plugin.json'), linked);
      fs.symlinkSync(`assets/${dir}/manifest.json`, path.join(pluginDir, 'plugin.json'));

      await runAddTarget(pluginDir, 'open-plugins');

      expect(read(pluginDir, 'aipm.config.ts')).toContain("'open-plugins'");
    },
  );

  it('adds the target when a shared mcp.json is valid for it', async () => {
    await runScaffold('my-plugin', tmpDir, { targets: ['open-plugins'] });
    const pluginDir = path.join(tmpDir, 'my-plugin');
    fs.writeFileSync(
      path.join(pluginDir, 'mcp.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
        mcpServers: { ok: { type: 'stdio', command: 'node', args: ['server.js'] } },
      }),
      'utf-8',
    );

    await runAddTarget(pluginDir, 'kiro');

    expect(read(pluginDir, 'aipm.config.ts')).toContain("'kiro'");
    expect(validateKiroPlugin(pluginDir).filter((f) => f.severity === 'hard')).toStrictEqual([]);
  });

  it('adds the target skeleton files and updates the envelope', async () => {
    await runScaffold('my-plugin', tmpDir, { targets: ['claude'] });
    const pluginDir = path.join(tmpDir, 'my-plugin');

    const outcome = await runAddTarget(pluginDir, 'gemini');

    expect(outcome).toStrictEqual({
      target: 'gemini',
      status: 'added',
      written: ['gemini-extension.json', 'GEMINI.md'],
      preserved: [],
    });
    expect(fs.existsSync(path.join(pluginDir, 'gemini-extension.json'))).toBe(true);
    expect(parseDeclaredTargets(read(pluginDir, 'aipm.config.ts'))).toStrictEqual([
      'claude',
      'gemini',
    ]);
  });

  // Regression test for issue #90: re-running add-target on an already-materialized target must
  // be a friendly no-op — not "Refusing to overwrite" — and must never touch the existing file.
  it('treats an already-materialized target as a friendly no-op (issue #90 regression)', async () => {
    await runScaffold('my-plugin', tmpDir, { targets: ['claude', 'gemini'] });
    const pluginDir = path.join(tmpDir, 'my-plugin');
    const before = read(pluginDir, 'gemini-extension.json');

    const outcome = await runAddTarget(pluginDir, 'gemini');

    expect(outcome).toStrictEqual({
      target: 'gemini',
      status: 'already-present',
      written: [],
      preserved: ['gemini-extension.json', 'GEMINI.md'],
    });
    // Content is byte-for-byte unchanged — preserve-or-warn, never destructive.
    expect(read(pluginDir, 'gemini-extension.json')).toBe(before);
  });

  it('preserves an existing file and only writes the missing one for a multi-file target (partial)', async () => {
    // Declare gemini and pre-seed only its manifest, not GEMINI.md — an author-edited manifest
    // that must survive re-running add-target.
    const pluginDir = buildFixture(['claude', 'gemini'], {
      'gemini-extension.json': '{"name":"author-edited"}\n',
    });
    const before = read(pluginDir, 'gemini-extension.json');

    const outcome = await runAddTarget(pluginDir, 'gemini');

    expect(outcome).toStrictEqual({
      target: 'gemini',
      status: 'partially-added',
      written: ['GEMINI.md'],
      preserved: ['gemini-extension.json'],
    });
    // The author-edited manifest is untouched; only the missing companion file was written.
    expect(read(pluginDir, 'gemini-extension.json')).toBe(before);
    expect(fs.existsSync(path.join(pluginDir, 'GEMINI.md'))).toBe(true);
  });

  it('is idempotent on the envelope when the target is already declared and files are absent', async () => {
    // Declare gemini but do not create its file, simulating a partial state.
    const pluginDir = buildFixture(['claude', 'gemini']);
    await runAddTarget(pluginDir, 'gemini');
    // Envelope unchanged (still claude + gemini), file now created.
    expect(parseDeclaredTargets(read(pluginDir, 'aipm.config.ts'))).toStrictEqual([
      'claude',
      'gemini',
    ]);
    expect(fs.existsSync(path.join(pluginDir, 'gemini-extension.json'))).toBe(true);
  });

  it('throws and writes nothing when the plugin has no aipm.config.ts (negative)', async () => {
    const pluginDir = path.join(tmpDir, 'no-config');
    fs.mkdirSync(pluginDir, { recursive: true });
    await expect(runAddTarget(pluginDir, 'gemini')).rejects.toThrow(/no aipm.config.ts/);
    // No skeleton leaked.
    expect(fs.existsSync(path.join(pluginDir, 'gemini-extension.json'))).toBe(false);
  });

  it('throws on a missing plugin directory (negative)', async () => {
    await expect(runAddTarget(path.join(tmpDir, 'nope'), 'claude')).rejects.toThrow(
      /does not exist/,
    );
  });

  // Regression test for issue #90: the add-target output for a required-non-empty-description
  // target (Vercel's SKILL.md) must itself pass `aipm build`/`aipm validate` — never a
  // schema-invalid placeholder.
  it('produces a Vercel SKILL.md that passes validate (issue #90 regression, schema-invalid placeholder)', async () => {
    await runScaffold('my-plugin', tmpDir, { targets: ['claude'] });
    const pluginDir = path.join(tmpDir, 'my-plugin');

    await runAddTarget(pluginDir, 'vercel');

    const skillMd = read(pluginDir, 'skills/my-plugin/SKILL.md');
    expect(skillMd).not.toContain('description: ""');

    const result = await runValidate(tmpDir, { skipFreshness: true });
    const schemaInvalidFindings = result.findings.filter((f) => f.code === 'schema-invalid');
    expect(schemaInvalidFindings).toStrictEqual([]);
  });
});

// ---------------------------------------------------------------------------
// runCheckSupport
// ---------------------------------------------------------------------------

describe('runCheckSupport', () => {
  it('reports a fully-scaffolded plugin as complete with no missing artifacts', async () => {
    await runScaffold('my-plugin', tmpDir, { targets: TARGET_IDS });
    const report = await runCheckSupport(path.join(tmpDir, 'my-plugin'));

    expect(report.plugin).toBe('my-plugin');
    expect(report.declared).toStrictEqual([...TARGET_IDS]);
    expect(report.missingArtifacts).toStrictEqual([]);
    // All targets declared → nothing left to suggest.
    expect(report.suggestions).toStrictEqual([]);
  });

  it('flags declared targets missing required artifacts', async () => {
    // Declares claude + kiro but provides only the claude manifest.
    const pluginDir = buildFixture(['claude', 'kiro'], {
      '.claude-plugin/plugin.json': '{"name":"fixture-plugin"}',
    });
    const report = await runCheckSupport(pluginDir);

    expect(report.declared).toStrictEqual(['claude', 'kiro']);
    expect(report.missingArtifacts).toStrictEqual([{ target: 'kiro', missing: ['plugin.json'] }]);
  });

  it('suggests undeclared targets with the files the author would need', async () => {
    const pluginDir = buildFixture(['claude'], {
      '.claude-plugin/plugin.json': '{"name":"fixture-plugin"}',
    });
    const report = await runCheckSupport(pluginDir);

    const byTarget = new Map(report.suggestions.map((s) => [s.target, s.wouldNeed]));
    expect(byTarget.get('codex')).toStrictEqual(['.codex-plugin/plugin.json']);
    expect(byTarget.get('cursor')).toStrictEqual(['.cursor-plugin/plugin.json']);
    expect(byTarget.get('gemini')).toStrictEqual(['gemini-extension.json']);
    expect(byTarget.get('kiro')).toStrictEqual(['plugin.json']);
    // Vercel's requirement is a directory-scan rule rendered as a guidance path.
    expect(byTarget.get('vercel')).toStrictEqual(['skills/<skill-name>/SKILL.md']);
    // Claude is declared, so it must not be suggested.
    expect(byTarget.has('claude')).toBe(false);
  });

  it('treats a declared vercel target with at least one SKILL.md as satisfied', async () => {
    const pluginDir = buildFixture(['vercel'], {
      'skills/some-skill/SKILL.md': '---\nname: some-skill\ndescription: x\n---\n',
    });
    const report = await runCheckSupport(pluginDir);
    expect(report.missingArtifacts).toStrictEqual([]);
  });

  it('flags a declared vercel target with no skills (negative)', async () => {
    const pluginDir = buildFixture(['vercel']);
    const report = await runCheckSupport(pluginDir);
    expect(report.missingArtifacts).toStrictEqual([
      { target: 'vercel', missing: ['skills/<skill-name>/SKILL.md'] },
    ]);
  });

  it('throws when aipm.config.ts is missing (negative)', async () => {
    const pluginDir = path.join(tmpDir, 'bare');
    fs.mkdirSync(pluginDir, { recursive: true });
    await expect(runCheckSupport(pluginDir)).rejects.toThrow(/No aipm.config.ts/);
  });
});

// ---------------------------------------------------------------------------
// Marketplace registration (§4.4, §10.1.4)
// ---------------------------------------------------------------------------

describe('runScaffold — marketplace registration', () => {
  // In a real repo, plugins live under <repoRoot>/plugins/<name>. We mirror that here so
  // repoRoot = dirname(pluginsDir) = tmpDir and the registries land at the repo root.
  function pluginsRoot(): string {
    return path.join(tmpDir, 'plugins');
  }

  it('registers the plugin in both registries when claude+cursor are in the envelope', async () => {
    await runScaffold('my-plugin', pluginsRoot(), { targets: ['claude', 'cursor'] });

    const claudeReg = readRegistry(tmpDir, '.claude-plugin');
    const cursorReg = readRegistry(tmpDir, '.cursor-plugin');

    // Source form matches the validator's canonical `./plugins/<name>` (§4.4).
    expect(claudeReg.plugins).toStrictEqual([{ name: 'my-plugin', source: './plugins/my-plugin' }]);
    expect(cursorReg.plugins).toStrictEqual([{ name: 'my-plugin', source: './plugins/my-plugin' }]);
  });

  it('makes the scaffold→validate happy path clean (zero marketplace-registration findings)', async () => {
    await runScaffold('my-plugin', pluginsRoot(), { targets: ['claude', 'cursor'] });

    // Validate the whole repo root. Freshness (hooks/dist build artifacts) is a separate
    // build-orchestrator concern not produced by scaffolding, so skip it to isolate the
    // registration assertion — the gap this work closes.
    const result = await runValidate(tmpDir, { skipFreshness: true });

    const registrationFindings = result.findings.filter(
      (f) => f.code === 'marketplace-registration',
    );
    expect(registrationFindings).toStrictEqual([]);
    expect(result.passed).toBe(true);
  });

  it('registers a repo-relative source when the plugins root is relocated (embedded marketplace)', async () => {
    // Embedded layout: the plugins root is `agent-plugins/`, not `plugins/`.
    const relocatedRoot = path.join(tmpDir, 'agent-plugins');
    await runScaffold('my-plugin', relocatedRoot, { targets: ['claude', 'codex'] });

    const claudeReg = readRegistry(tmpDir, '.claude-plugin');
    expect(claudeReg.plugins).toStrictEqual([
      { name: 'my-plugin', source: './agent-plugins/my-plugin' },
    ]);

    // Codex registry uses the object-source shape; its path must also be repo-relative.
    const codexFull = path.join(tmpDir, '.agents', 'plugins', 'marketplace.json');
    const codexReg = JSON.parse(fs.readFileSync(codexFull, 'utf-8')) as {
      plugins: { name: string; source: { source: string; path: string } }[];
    };
    expect(codexReg.plugins[0]?.source).toStrictEqual({
      source: 'local',
      path: './agent-plugins/my-plugin',
    });
  });

  it('makes the embedded scaffold→validate happy path clean (relocated pluginsRoot)', async () => {
    // Declare the relocated root so discovery + validation resolve the same source the scaffolder
    // wrote. Without this fix, scaffold wrote `./plugins/<name>` while validate expected
    // `./agent-plugins/<name>`, producing a spurious marketplace-registration finding.
    fs.writeFileSync(
      path.join(tmpDir, 'aipm.repo.ts'),
      `export default { pluginsRoot: 'agent-plugins' };\n`,
      'utf-8',
    );
    await runScaffold('my-plugin', path.join(tmpDir, 'agent-plugins'), {
      targets: ['claude', 'cursor'],
    });

    const result = await runValidate(tmpDir, { skipFreshness: true });

    const registrationFindings = result.findings.filter(
      (f) => f.code === 'marketplace-registration',
    );
    expect(registrationFindings).toStrictEqual([]);
    expect(result.passed).toBe(true);
  });

  it('creates NO marketplace files when the envelope has neither claude nor cursor', async () => {
    await runScaffold('my-plugin', pluginsRoot(), { targets: ['gemini'] });

    expect(registryExists(tmpDir, '.claude-plugin')).toBe(false);
    expect(registryExists(tmpDir, '.cursor-plugin')).toBe(false);
  });

  it('registers only the registries implied by the envelope (claude only)', async () => {
    await runScaffold('my-plugin', pluginsRoot(), { targets: ['claude', 'gemini'] });

    expect(registryExists(tmpDir, '.claude-plugin')).toBe(true);
    // Cursor not in the envelope → no cursor registry (the validator forbids registering it).
    expect(registryExists(tmpDir, '.cursor-plugin')).toBe(false);
  });

  it('appends a second plugin to an existing registry without dropping the first', async () => {
    await runScaffold('plugin-one', pluginsRoot(), { targets: ['claude'] });
    await runScaffold('plugin-two', pluginsRoot(), { targets: ['claude'] });

    const reg = readRegistry(tmpDir, '.claude-plugin');
    expect(reg.plugins).toStrictEqual([
      { name: 'plugin-one', source: './plugins/plugin-one' },
      { name: 'plugin-two', source: './plugins/plugin-two' },
    ]);
  });

  it('does not duplicate an entry when the plugin is already present (negative)', async () => {
    const repoRoot = tmpDir;
    // Pre-seed a registry that already lists the plugin.
    const claudeDir = path.join(repoRoot, '.claude-plugin');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(
      path.join(claudeDir, 'marketplace.json'),
      `${JSON.stringify({ plugins: [{ name: 'my-plugin', source: './plugins/my-plugin' }] }, null, 2)}\n`,
      'utf-8',
    );

    await runScaffold('my-plugin', pluginsRoot(), { targets: ['claude'] });

    const reg = readRegistry(repoRoot, '.claude-plugin');
    expect(reg.plugins).toStrictEqual([{ name: 'my-plugin', source: './plugins/my-plugin' }]);
  });

  it('writes 2-space JSON with a trailing newline', async () => {
    await runScaffold('my-plugin', pluginsRoot(), { targets: ['claude'] });
    const raw = fs.readFileSync(path.join(tmpDir, '.claude-plugin', 'marketplace.json'), 'utf-8');
    expect(raw.endsWith('\n')).toBe(true);
    expect(raw).toContain('\n  "plugins"');
  });

  it('registers codex in .agents/plugins/marketplace.json with the object-source entry', async () => {
    await runScaffold('my-plugin', pluginsRoot(), { targets: ['codex'] });

    const codexRegPath = path.join(tmpDir, '.agents', 'plugins', 'marketplace.json');
    expect(fs.existsSync(codexRegPath)).toBe(true);
    const reg = JSON.parse(fs.readFileSync(codexRegPath, 'utf-8')) as {
      plugins?: { name: string; source: { source: string; path: string }; category: string }[];
    };
    // Object source per developers.openai.com/codex/plugins/build, path normalised to ./plugins/<name>.
    expect(reg.plugins).toStrictEqual([
      {
        name: 'my-plugin',
        source: { source: 'local', path: './plugins/my-plugin' },
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
        category: 'Productivity',
      },
    ]);
    // Claude/Cursor string-source registries are NOT created for a codex-only envelope.
    expect(registryExists(tmpDir, '.claude-plugin')).toBe(false);
    expect(registryExists(tmpDir, '.cursor-plugin')).toBe(false);
  });

  it('makes the codex scaffold→validate happy path clean (zero marketplace-registration findings)', async () => {
    await runScaffold('my-plugin', pluginsRoot(), { targets: ['claude', 'codex'] });

    const result = await runValidate(tmpDir, { skipFreshness: true });
    const registrationFindings = result.findings.filter(
      (f) => f.code === 'marketplace-registration',
    );
    expect(registrationFindings).toStrictEqual([]);
  });
});

describe('runAddTarget — marketplace registration', () => {
  function pluginsRoot(): string {
    return path.join(tmpDir, 'plugins');
  }

  it('registers cursor when adding it to an existing claude-only plugin; idempotent on re-run', async () => {
    await runScaffold('my-plugin', pluginsRoot(), { targets: ['claude'] });
    const pluginDir = path.join(pluginsRoot(), 'my-plugin');

    // Before: no cursor registry, cursor file absent.
    expect(registryExists(tmpDir, '.cursor-plugin')).toBe(false);

    await runAddTarget(pluginDir, 'cursor');

    expect(fs.existsSync(path.join(pluginDir, '.cursor-plugin/plugin.json'))).toBe(true);
    expect(readRegistry(tmpDir, '.cursor-plugin').plugins).toStrictEqual([
      { name: 'my-plugin', source: './plugins/my-plugin' },
    ]);

    // Re-running add-target for the same registry must not duplicate the entry. The skeleton file
    // now exists, so the call is a friendly no-op — but registration must remain a single entry.
    const rerun = await runAddTarget(pluginDir, 'cursor');
    expect(rerun.status).toBe('already-present');
    expect(readRegistry(tmpDir, '.cursor-plugin').plugins).toStrictEqual([
      { name: 'my-plugin', source: './plugins/my-plugin' },
    ]);
  });

  it('does not touch any registry when adding a non-registry target (gemini)', async () => {
    await runScaffold('my-plugin', pluginsRoot(), { targets: ['claude'] });
    const pluginDir = path.join(pluginsRoot(), 'my-plugin');
    const claudeBefore = readRegistry(tmpDir, '.claude-plugin');

    await runAddTarget(pluginDir, 'gemini');

    // Gemini is not registry-backed → no new registry, claude registry unchanged.
    expect(registryExists(tmpDir, '.cursor-plugin')).toBe(false);
    expect(readRegistry(tmpDir, '.claude-plugin')).toStrictEqual(claudeBefore);
  });
});

// ---------------------------------------------------------------------------
// Default-target build-artifact guard (issue #94)
// ---------------------------------------------------------------------------

describe('every default-scaffolded target emits a build artifact (issue #94)', () => {
  // Registry-backed targets (claude/cursor/codex/open-plugins) only produce build artifacts when
  // the repo has opted into registry generation via `aipm.workspace.ts` (§4.4); gemini/kiro's dist
  // bundles are unconditional. A hand-written workspace file mirrors this repo's own
  // `aipm.workspace.ts` and reproduces the exact repro shape from issue #94 (`aipm scaffold` +
  // `aipm build` inside a workspace-mode repo), so the guard exercises the realistic path rather
  // than an artificial one.
  function writeWorkspaceConfig(repoRoot: string): void {
    fs.writeFileSync(
      path.join(repoRoot, 'aipm.workspace.ts'),
      "import { defineWorkspace } from '@ai-plugin-marketplace/core';\n\n" +
        'export default defineWorkspace({\n' +
        "  marketplace: { name: 'guard-marketplace', owner: { name: 'guard-owner' }, description: 'x' },\n" +
        '});\n',
      'utf-8',
    );
  }

  /**
   * `runScaffold` hand-writes the repo-root Open Plugins `marketplace.json` (§4.4) unconditionally
   * when `open-plugins` is in the envelope, regardless of workspace mode. In a workspace-mode repo,
   * `runBuild` wants to generate that SAME path and refuses to overwrite a root file it doesn't yet
   * track as its own (`root-artifact-collision`) — a pre-existing, separate gap in adopting
   * workspace mode on top of an already-scaffolded plugin, orthogonal to this issue. The build's own
   * finding documents the remediation ("remove marketplace.json... and re-run `aipm build`"); this
   * helper performs exactly that so the guard test below isolates the #94 behavior it targets.
   */
  function clearHandAuthoredRootRegistry(repoRoot: string): void {
    const rootRegistry = path.join(repoRoot, 'marketplace.json');
    if (fs.existsSync(rootRegistry)) {
      fs.rmSync(rootRegistry);
    }
  }

  it('produces at least one build artifact per target for a freshly scaffolded plugin with default targets', async () => {
    const repoRoot = tmpDir;
    const pluginsDir = path.join(repoRoot, 'plugins');
    writeWorkspaceConfig(repoRoot);

    await runScaffold('my-plugin', pluginsDir, {});
    clearHandAuthoredRootRegistry(repoRoot);

    // Read back the targets `runScaffold` ACTUALLY declared (rather than asserting against
    // `DEFAULT_SCAFFOLD_TARGETS` directly) so this guard independently catches any future default
    // target that emits no build artifact — including one added without updating
    // `DEFAULT_SCAFFOLD_TARGETS`'s own definition.
    const declaredTargets = parseDeclaredTargets(
      read(path.join(pluginsDir, 'my-plugin'), 'aipm.config.ts'),
    );
    expect(declaredTargets.length).toBeGreaterThan(0);

    const [result] = await runBuild(repoRoot);
    expect(result).toBeDefined();

    const emittedTargets = new Set(result?.artifacts.map((a) => a.target) ?? []);
    for (const target of declaredTargets) {
      expect(
        emittedTargets.has(target),
        `expected an artifact for default target '${target}'`,
      ).toBe(true);
    }
  });

  // Negative/regression case: a target scaffolded ONLY via the non-default `targets` option (here,
  // vercel, the target this issue removed from the defaults) is not held to the same guarantee —
  // it legitimately needs author-authored content the scaffold does not seed. This documents why
  // vercel is excluded from `DEFAULT_SCAFFOLD_TARGETS` rather than silently included above.
  it('vercel (excluded from defaults) emits zero build artifacts on a bare scaffold (negative)', async () => {
    const repoRoot = tmpDir;
    const pluginsDir = path.join(repoRoot, 'plugins');
    writeWorkspaceConfig(repoRoot);

    await runScaffold('my-plugin', pluginsDir, {
      targets: [...DEFAULT_SCAFFOLD_TARGETS, 'vercel'],
    });
    clearHandAuthoredRootRegistry(repoRoot);

    const [result] = await runBuild(repoRoot);
    const vercelArtifacts = result?.artifacts.filter((a) => a.target === 'vercel') ?? [];
    expect(vercelArtifacts).toStrictEqual([]);
  });
});
