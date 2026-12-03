/**
 * Tests for single-artifact-host repo-root native emission (Phase 1) — Gemini / Kiro.
 *
 * Gemini CLI and Kiro have NO multi-plugin marketplace concept: each installs ONE extension/power
 * per repo, read from the repo ROOT (`gemini extensions install <git>` reads root
 * `gemini-extension.json`; Kiro "Add from GitHub" reads root `plugin.json`). This suite exercises
 * `runBuild`/`runValidate` against a self-contained synth repo (no template checkout) to verify:
 *
 *   - WITH `aipm.workspace.ts` + exactly one declarer per host: the host's bundle is emitted at the
 *     repo ROOT (the same files `bundleGeminiPlugin`/`bundleKiroPlugin` produce) and a sidecar
 *     manifest (`.aipm/generated-root.json`) lists them; validate is clean.
 *   - N=1 gate: two plugins declaring the SAME host → a hard `single-artifact-host` finding and NO
 *     root artifact for that host. The two hosts are independent (one gemini + one kiro is allowed).
 *   - Collision guard: a pre-existing non-generated root file → a hard `root-artifact-collision`
 *     finding and the original file is NOT overwritten.
 *   - Freshness: a hand-edited generated root artifact is a `freshness` finding; rebuild clears it.
 *   - Orphan: dropping a declarer removes the previously-generated root paths; validate flags stale
 *     orphans when not rebuilt.
 *   - Safety: unrelated root files (README.md, package.json, src/) survive a build untouched.
 *   - Backward compat: no `aipm.workspace.ts` → none of this triggers.
 *
 * Assertions are spec-first: expected root file sets trace to the bundlers' documented output
 * (gemini/bundle.ts, kiro/bundle.ts), not to captured program output.
 *
 * @see @ai-plugin-marketplace/normalizer — Gemini and Kiro bundlers
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { performance } from 'node:perf_hooks';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { build } from '../index.js';
import { runBuild } from './build.js';
import { getGeneratorVersion } from './generator-version.js';
import { runValidate } from './validate.js';
import { synthRegistryRepo } from '../test-support/synth-plugin.js';
import type { SynthRegistryPlugin, SynthRegistryRepo } from '../test-support/synth-plugin.js';
import type { Finding, FindingCode } from './types.js';

const filesystem = vi.hoisted(() => ({
  normalizedRoot: '',
  caseInsensitiveRoot: '',
  canonicalCaseRoot: '',
  insensitiveScratch: '',
  unlistableDirectory: '',
  unsearchableDirectory: '',
}));

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  // Model canonical-equivalent lookups, on Linux.
  const fold = (name: string): string => name.toLowerCase().replaceAll('ς', 'σ');
  const spelling = (file: unknown): unknown => {
    if (Buffer.isBuffer(file) && filesystem.caseInsensitiveRoot !== '') {
      const name = file.toString();
      if (name.startsWith(filesystem.caseInsensitiveRoot + path.sep)) {
        return Buffer.from(String(spelling(name)));
      }
    }
    if (
      typeof file === 'string' &&
      filesystem.insensitiveScratch !== '' &&
      file.startsWith(filesystem.insensitiveScratch + path.sep)
    ) {
      const parts = file.split(path.sep);
      const scratch = parts.findIndex((part) => /^aipm-(build|root|freshness)-/.test(part));
      if (scratch !== -1) {
        return [
          ...parts.slice(0, scratch + 1),
          ...parts.slice(scratch + 1).map((part) => fold(part).normalize('NFC')),
        ].join(path.sep);
      }
    }
    if (
      typeof file === 'string' &&
      filesystem.caseInsensitiveRoot !== '' &&
      file.startsWith(filesystem.caseInsensitiveRoot + path.sep)
    ) {
      return (
        filesystem.caseInsensitiveRoot +
        (filesystem.caseInsensitiveRoot === filesystem.canonicalCaseRoot
          ? fold(file.slice(filesystem.caseInsensitiveRoot.length)).normalize('NFC')
          : fold(file.slice(filesystem.caseInsensitiveRoot.length)))
      );
    }
    return typeof file === 'string' &&
      filesystem.normalizedRoot !== '' &&
      file.startsWith(filesystem.normalizedRoot + path.sep) &&
      !file.startsWith(path.join(filesystem.normalizedRoot, 'plugins') + path.sep) &&
      !file.startsWith(path.join(filesystem.normalizedRoot, 'dist') + path.sep)
      ? file.normalize('NFC')
      : file;
  };
  const lookup = <T extends (...args: never[]) => unknown>(fn: T, paths = 1): T =>
    new Proxy(fn, {
      apply(target, receiver, args: unknown[]) {
        return Reflect.apply(
          target,
          receiver,
          args.map((arg, index) => (index < paths ? spelling(arg) : arg)),
        ) as ReturnType<T>;
      },
    });
  const readdirSync = new Proxy(lookup(fs.readdirSync), {
    apply(target, receiver, args: Parameters<typeof fs.readdirSync>) {
      if (args[0] === filesystem.unlistableDirectory) {
        throw Object.assign(new Error('EACCES: cannot list plugin container'), { code: 'EACCES' });
      }
      return Reflect.apply(target, receiver, args);
    },
  });
  const cannotSearch = (file: unknown): boolean =>
    typeof file === 'string' &&
    filesystem.unsearchableDirectory !== '' &&
    file.startsWith(filesystem.unsearchableDirectory + path.sep);
  const copyFileSync = vi.fn(lookup(fs.copyFileSync, 2));
  const cpSync: typeof fs.cpSync = (src, dest, options) => {
    if (
      typeof src !== 'string' ||
      typeof dest !== 'string' ||
      filesystem.caseInsensitiveRoot === '' ||
      !dest.startsWith(filesystem.caseInsensitiveRoot + path.sep)
    ) {
      fs.cpSync(src, dest, options);
      return;
    }
    // Node's recursive copy does its own lookups, so apply the destination spelling to each member.
    const copy = (from: string, into: string): void => {
      if (fs.lstatSync(from).isDirectory()) {
        fs.mkdirSync(String(spelling(into)), { recursive: true });
        for (const name of fs.readdirSync(from)) copy(path.join(from, name), path.join(into, name));
      } else {
        copyFileSync(from, into);
      }
    };
    copy(src, dest);
  };
  return {
    ...fs,
    accessSync: lookup(fs.accessSync),
    chmodSync: vi.fn(lookup(fs.chmodSync)),
    copyFileSync,
    cpSync: vi.fn(cpSync),
    existsSync: (file: fs.PathLike) => {
      if (!lookup(fs.existsSync)(file)) return false;
      return filesystem.unsearchableDirectory === '' || !cannotSearch(fs.realpathSync.native(file));
    },
    lstatSync: vi.fn(
      new Proxy(lookup(fs.lstatSync), {
        apply(target, receiver, args: unknown[]) {
          if (cannotSearch(args[0]))
            throw Object.assign(new Error('EACCES: cannot search directory'), {
              code: 'EACCES',
              path: args[0],
            });
          return Reflect.apply(target, receiver, args) as ReturnType<typeof target>;
        },
      }),
    ),
    mkdirSync: vi.fn(lookup(fs.mkdirSync)),
    mkdtempSync: vi.fn(lookup(fs.mkdtempSync)),
    openSync: vi.fn(lookup(fs.openSync)),
    readdirSync: vi.fn(readdirSync),
    readFileSync: vi.fn(lookup(fs.readFileSync)),
    realpathSync: new Proxy(lookup(fs.realpathSync), {
      get(target, name, receiver) {
        if (name === 'native') return lookup(fs.realpathSync.native);
        return Reflect.get(target, name, receiver) as unknown;
      },
    }),
    renameSync: vi.fn(lookup(fs.renameSync, 2)),
    rmSync: vi.fn(lookup(fs.rmSync)),
    rmdirSync: vi.fn(lookup(fs.rmdirSync)),
    unlinkSync: vi.fn(lookup(fs.unlinkSync)),
    statSync: lookup(fs.statSync),
    writeFileSync: vi.fn(lookup(fs.writeFileSync)),
  };
});

vi.mock('node:perf_hooks', async (importOriginal) => {
  const { performance } = await importOriginal<typeof import('node:perf_hooks')>();
  return { performance: { now: vi.fn(performance.now.bind(performance)) } };
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Findings of a given code. */
function ofCode(findings: Finding[], code: FindingCode): Finding[] {
  return findings.filter((f) => f.code === code);
}

/** True iff `repoRoot/<rel...>` exists. */
function exists(repoRoot: string, ...rel: string[]): boolean {
  return fs.existsSync(path.join(repoRoot, ...rel));
}

const SIDECAR_REL = ['.aipm', 'generated-root.json'] as const;

/** A minimal Gemini-declaring plugin carrying the canonical root host source files. */
function geminiPlugin(name: string): SynthRegistryPlugin {
  return {
    name,
    targets: ['gemini'],
    files: {
      // bundleGeminiPlugin copies these flat files + commands/*.toml verbatim to the root.
      'gemini-extension.json': `{\n  "name": "${name}",\n  "version": "0.0.1"\n}\n`,
      'GEMINI.md': `# ${name}\n`,
      'commands/hello.toml': 'description = "hi"\n',
    },
  };
}

function kiroManifest(name: string): string {
  return (
    JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
      name,
      description: name + ' power',
      version: '0.0.1',
      author: { name: 'Fixture' },
      keywords: [name],
    }) + '\n'
  );
}

const KIRO_MCP =
  '{"$schema":"https://agent-plugins.org/schemas/1.0.0/mcp.schema.json","mcpServers":{}}\n';

/** A minimal Kiro-declaring plugin carrying the canonical root host source files. */
function kiroPlugin(name: string): SynthRegistryPlugin {
  return {
    name,
    targets: ['kiro'],
    files: {
      // Kiro Agent Plugins uses the root plugin.json with the Agent Plugins MCP format.
      'plugin.json': kiroManifest(name),
      'mcp.json': KIRO_MCP,
    },
  };
}

/**
 * A single plugin declaring BOTH single-artifact hosts and carrying a skill shared by the gemini
 * and kiro bundles — the dogfood shape. The shared `skills/<name>/SKILL.md` is emitted to the root
 * once but is collected once per host by the freshness oracle; this is the regression case for the
 * sidecar dedupe in `serializeRootManifest`.
 */
function comboPlugin(name: string): SynthRegistryPlugin {
  return {
    name,
    targets: ['gemini', 'kiro'],
    files: {
      ...kiroPlugin(name).files,
      'gemini-extension.json': `{\n  "name": "${name}",\n  "version": "0.0.1"\n}\n`,
      'GEMINI.md': `# ${name}\n`,
      'skills/skill-x/SKILL.md': `---\nname: skill-x\ndescription: a shared skill\n---\n# skill-x\n`,
    },
  };
}

/** Parse the sidecar manifest's tracked `paths`. */
function readSidecarPaths(repoRoot: string): string[] {
  const raw = JSON.parse(fs.readFileSync(path.join(repoRoot, ...SIDECAR_REL), 'utf-8')) as {
    version: number;
    paths: string[];
  };
  return raw.paths;
}

const WORKSPACE = { name: 'm' } as const;
const EMPTY_CLAUDE_HOOKS_JSON = '{\n  "hooks": {}\n}\n';

function snapshotTree(dir: string): unknown[] {
  return fs.readdirSync(dir, { withFileTypes: true }).map((entry) => {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) return [entry.name, snapshotTree(abs)];
    if (entry.isSymbolicLink()) return [entry.name, fs.readlinkSync(abs)];
    return [entry.name, fs.readFileSync(abs)];
  });
}

// ---------------------------------------------------------------------------

describe('single-artifact-host — root emission (workspace present, N=1)', () => {
  let repo: SynthRegistryRepo | undefined;
  afterEach(() => {
    repo?.cleanup();
  });

  it('emits a single gemini extension and a single kiro power at the repo root from distinct plugins', async () => {
    repo = synthRegistryRepo([geminiPlugin('gem'), kiroPlugin('kir')], WORKSPACE);
    await runBuild(repo.repoRoot);

    // gemini/bundle.ts: gemini-extension.json, GEMINI.md, commands/*.toml at the root.
    expect(exists(repo.repoRoot, 'gemini-extension.json')).toBe(true);
    expect(exists(repo.repoRoot, 'GEMINI.md')).toBe(true);
    expect(exists(repo.repoRoot, 'commands', 'hello.toml')).toBe(true);
    // kiro/bundle.ts: plugin.json, mcp.json at the root. Distinct files from gemini's.
    expect(exists(repo.repoRoot, 'plugin.json')).toBe(true);
    expect(exists(repo.repoRoot, 'mcp.json')).toBe(true);

    // Content traces to the owning plugin's source (verbatim copy).
    const ext = JSON.parse(
      fs.readFileSync(path.join(repo.repoRoot, 'gemini-extension.json'), 'utf-8'),
    ) as { name: string };
    expect(ext.name).toBe('gem');

    // Sidecar lists exactly the generated root paths (POSIX, sorted), and NOT itself.
    const tracked = readSidecarPaths(repo.repoRoot);
    expect(tracked).toStrictEqual(
      [
        'GEMINI.md',
        'plugin.json',
        'commands/hello.toml',
        'gemini-extension.json',
        'mcp.json',
      ].sort(),
    );
    expect(tracked).not.toContain('.aipm/generated-root.json');
  });

  it('validates clean after a build (no findings of any root-related code)', async () => {
    repo = synthRegistryRepo([geminiPlugin('gem'), kiroPlugin('kir')], WORKSPACE);
    await runBuild(repo.repoRoot);
    const result = await runValidate(repo.repoRoot, { ci: true });
    expect(ofCode(result.findings, 'single-artifact-host')).toStrictEqual([]);
    expect(ofCode(result.findings, 'root-artifact-collision')).toStrictEqual([]);
    expect(ofCode(result.findings, 'freshness')).toStrictEqual([]);
    expect(result.passed).toBe(true);
  });

  it('emits the sidecar manifest as 2-space JSON with a trailing newline and version 1', async () => {
    repo = synthRegistryRepo([geminiPlugin('gem')], WORKSPACE);
    await runBuild(repo.repoRoot);
    const raw = fs.readFileSync(path.join(repo.repoRoot, ...SIDECAR_REL), 'utf-8');
    expect(raw.endsWith('\n')).toBe(true);
    expect(raw).toContain('\n  "version"'); // 2-space indentation
    const parsed = JSON.parse(raw) as { version: number };
    expect(parsed.version).toBe(1);
  });

  // Regression: the sidecar manifest spans every emitted single-artifact-host/registry owner
  // (gemini AND kiro here), so `GeneratedFile.target` previously had to attribute it to one of
  // them (a deterministically-chosen, arbitrary owner). It must report `target: 'shared'` instead
  // of picking one of the actual owners.
  it("records the sidecar manifest artifact with target `'shared'` when multiple hosts emit", async () => {
    repo = synthRegistryRepo([geminiPlugin('gem'), kiroPlugin('kir')], WORKSPACE);
    const results = await runBuild(repo.repoRoot);

    const manifestAbs = path.join(repo.repoRoot, ...SIDECAR_REL);
    const sidecarArtifacts = results.flatMap((r) =>
      r.artifacts.filter((a) => a.path === manifestAbs),
    );
    expect(sidecarArtifacts.length).toBeGreaterThan(0);
    for (const artifact of sidecarArtifacts) {
      expect(artifact.target).toBe('shared');
    }
  });
});

describe('single-artifact-host — N=1 gate (two plugins, same host)', () => {
  let repo: SynthRegistryRepo | undefined;
  afterEach(() => {
    repo?.cleanup();
  });

  it('two gemini declarers → hard single-artifact-host finding and NO root gemini-extension.json', async () => {
    repo = synthRegistryRepo([geminiPlugin('alpha'), geminiPlugin('beta')], WORKSPACE);
    await runBuild(repo.repoRoot);

    // Gate suppresses emission entirely.
    expect(exists(repo.repoRoot, 'gemini-extension.json')).toBe(false);
    expect(exists(repo.repoRoot, 'GEMINI.md')).toBe(false);

    const result = await runValidate(repo.repoRoot, { ci: true });
    const gate = ofCode(result.findings, 'single-artifact-host');
    expect(gate).toHaveLength(1);
    expect(gate[0]?.severity).toBe('hard');
    expect(gate[0]?.message).toContain('gemini');
    // Names both declarers so the author knows which to deduplicate.
    expect(gate[0]?.message).toContain('alpha');
    expect(gate[0]?.message).toContain('beta');
    expect(result.passed).toBe(false);
  });

  it('one gemini + one kiro (distinct hosts) → both emitted, no gate finding', async () => {
    repo = synthRegistryRepo([geminiPlugin('gem'), kiroPlugin('kir')], WORKSPACE);
    await runBuild(repo.repoRoot);

    expect(exists(repo.repoRoot, 'gemini-extension.json')).toBe(true);
    expect(exists(repo.repoRoot, 'plugin.json')).toBe(true);

    const result = await runValidate(repo.repoRoot, { ci: true });
    expect(ofCode(result.findings, 'single-artifact-host')).toStrictEqual([]);
  });

  it('refuses ambiguous root artifacts with failFast', async () => {
    repo = synthRegistryRepo([geminiPlugin('alpha'), geminiPlugin('beta')], WORKSPACE);
    const root = repo.repoRoot;
    await expect(build(root, { failFast: true })).rejects.toThrow(
      /single-artifact-host.*alpha.*beta/,
    );
    expect(exists(root, 'gemini-extension.json')).toBe(false);
    expect(exists(root, ...SIDECAR_REL)).toBe(false);
  });
});

describe('single-artifact-host — collision guard', () => {
  let repo: SynthRegistryRepo | undefined;
  afterEach(() => {
    repo?.cleanup();
  });

  it.each([false, true])(
    'plans shared root skill bytes before emission (identical: %s)',
    async (identical) => {
      const skill = 'skills/review/SKILL.md';
      const content = '---\nname: review\ndescription: Review changes\n---\n# Review\n';
      const gemini = geminiPlugin('gem');
      const kiro = kiroPlugin('kir');
      repo = synthRegistryRepo(
        [
          { ...gemini, files: { ...gemini.files, [skill]: content } },
          {
            ...kiro,
            files: {
              ...kiro.files,
              [skill]: identical ? content : content + 'Kiro instructions.\n',
            },
          },
        ],
        WORKSPACE,
      );

      if (!identical) {
        await expect(runBuild(repo.repoRoot)).rejects.toThrow(
          "root-artifact-collision: Cannot emit 'skills/review/SKILL.md': plugin 'gem' (gemini) and plugin 'kir' (kiro) produce different bytes.",
        );
        expect(exists(repo.repoRoot, 'skills')).toBe(false);
        expect(exists(repo.repoRoot, ...SIDECAR_REL)).toBe(false);
        const validation = await runValidate(repo.repoRoot, { ci: true });
        expect(ofCode(validation.findings, 'root-artifact-collision')).toEqual([
          expect.objectContaining({ severity: 'hard' }),
        ]);
        return;
      }

      const destination = path.join(repo.repoRoot, skill);
      const write = vi.mocked(fs.writeFileSync);
      write.mockClear();
      const results = await runBuild(repo.repoRoot);
      expect(write.mock.calls.filter(([file]) => file === destination)).toHaveLength(1);
      expect(fs.readFileSync(destination, 'utf-8')).toBe(content);
      expect(readSidecarPaths(repo.repoRoot).filter((rel) => rel === skill)).toEqual([skill]);
      for (const result of results) {
        expect(result.artifacts.filter((artifact) => artifact.path === destination)).toEqual([
          { path: destination, target: 'gemini' },
          { path: destination, target: 'kiro' },
        ]);
      }
      expect((await runValidate(repo.repoRoot, { ci: true })).passed).toBe(true);
    },
  );

  it('a pre-existing non-generated root GEMINI.md → hard root-artifact-collision, original NOT overwritten', async () => {
    const ORIGINAL = '# HOST-OWNED, do not touch\n';
    repo = synthRegistryRepo([geminiPlugin('gem')], WORKSPACE);
    // Plant a host-owned root file the toolkit does not track as generated.
    fs.writeFileSync(path.join(repo.repoRoot, 'GEMINI.md'), ORIGINAL, 'utf-8');

    await runBuild(repo.repoRoot);

    // The collider is preserved byte-for-byte; the whole gemini host is suppressed.
    expect(fs.readFileSync(path.join(repo.repoRoot, 'GEMINI.md'), 'utf-8')).toBe(ORIGINAL);
    expect(exists(repo.repoRoot, 'gemini-extension.json')).toBe(false);

    const result = await runValidate(repo.repoRoot, { ci: true });
    const collision = ofCode(result.findings, 'root-artifact-collision');
    expect(collision.length).toBeGreaterThanOrEqual(1);
    expect(collision.every((f) => f.severity === 'hard')).toBe(true);
    expect(collision.some((f) => f.message.includes('GEMINI.md'))).toBe(true);
    expect(result.passed).toBe(false);
  });

  it('a pre-existing root commands/ dir collides and suppresses the gemini host', async () => {
    repo = synthRegistryRepo([geminiPlugin('gem')], WORKSPACE);
    // Plant a host-owned commands/hello.toml at the root — the bundle would write the same path.
    const planted = path.join(repo.repoRoot, 'commands', 'hello.toml');
    fs.mkdirSync(path.dirname(planted), { recursive: true });
    fs.writeFileSync(planted, 'description = "HOST OWNED"\n', 'utf-8');

    await runBuild(repo.repoRoot);

    expect(fs.readFileSync(planted, 'utf-8')).toBe('description = "HOST OWNED"\n');
    expect(exists(repo.repoRoot, 'gemini-extension.json')).toBe(false);

    const result = await runValidate(repo.repoRoot, { ci: true });
    expect(ofCode(result.findings, 'root-artifact-collision').length).toBeGreaterThanOrEqual(1);
  });
});

describe('runBuild — output ownership across phases', () => {
  let repo: SynthRegistryRepo | undefined;
  afterEach(() => {
    repo?.cleanup();
  });

  it('rejects a root file inside a bundle tree', async () => {
    const gemini = geminiPlugin('gem');
    const kiro = kiroPlugin('kir');
    const resource = 'skills/gemini/gem/GEMINI.md';
    repo = synthRegistryRepo(
      [
        {
          ...gemini,
          targets: ['gemini', 'claude'],
          files: { ...gemini.files, 'hooks/claude.yaml': 'schemaVersion: "0.1.0"\nhooks: {}\n' },
        },
        { ...kiro, files: { ...kiro.files, [resource]: '# Kiro\n' } },
      ],
      WORKSPACE,
    );
    fs.writeFileSync(
      path.join(repo.repoRoot, 'aipm.repo.ts'),
      "export default { distDir: 'skills' };",
    );

    const destination = path.join(repo.repoRoot, resource);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, 'previous context\n');
    fs.mkdirSync(path.join(repo.repoRoot, '.aipm'));
    fs.writeFileSync(
      path.join(repo.repoRoot, ...SIDECAR_REL),
      JSON.stringify({ version: 1, paths: [resource] }),
    );
    await expect(runBuild(repo.repoRoot)).rejects.toThrow(
      /Build output collision .*skills[/\\]gemini[/\\]gem[/\\]GEMINI.md.*plugin 'kir' \(kiro\)/,
    );
    expect(fs.readFileSync(path.join(repo.repoRoot, resource), 'utf-8')).toBe('previous context\n');
    expect(exists(repo.repoRoot, 'GEMINI.md')).toBe(false);
    expect(readSidecarPaths(repo.repoRoot)).toEqual([resource]);
  });

  it('keeps a current bundle file that was previously tracked as root output', async () => {
    const kiro = kiroPlugin('kir');
    const resource = 'skills/gemini/gem/GEMINI.md';
    repo = synthRegistryRepo(
      [geminiPlugin('gem'), { ...kiro, files: { ...kiro.files, [resource]: '# Kiro\n' } }],
      WORKSPACE,
    );
    await runBuild(repo.repoRoot);
    expect(readSidecarPaths(repo.repoRoot)).toContain(resource);

    fs.rmSync(path.join(repo.repoRoot, 'plugins', 'kir', 'skills'), { recursive: true });
    fs.writeFileSync(
      path.join(repo.repoRoot, 'aipm.repo.ts'),
      "export default { distDir: 'skills' };",
    );

    await runBuild(repo.repoRoot);
    expect(fs.readFileSync(path.join(repo.repoRoot, resource), 'utf-8')).toBe('# gem\n');
    expect(readSidecarPaths(repo.repoRoot)).not.toContain(resource);
    expect(ofCode((await runValidate(repo.repoRoot, { ci: true })).findings, 'freshness')).toEqual(
      [],
    );
  });

  it('protects an intermediate link used to discover a plugin source', async () => {
    repo = synthRegistryRepo([geminiPlugin('gem')]);
    const hop = path.join(repo.repoRoot, 'dist', 'gemini', 'gem', 'hop');
    fs.mkdirSync(path.dirname(hop), { recursive: true });
    fs.symlinkSync(path.join(repo.repoRoot, 'plugins'), hop, 'junction');
    fs.symlinkSync(hop, path.join(repo.repoRoot, 'plugin-alias'), 'junction');
    fs.writeFileSync(
      path.join(repo.repoRoot, 'aipm.repo.ts'),
      "export default { pluginsRoot: 'plugin-alias' };",
    );

    await expect(runBuild(repo.repoRoot)).rejects.toThrow(/symlink.*hop.*plugin-alias/s);
    expect(fs.lstatSync(hop).isSymbolicLink()).toBe(true);
    expect(exists(repo.repoRoot, 'plugin-alias', 'gem', 'aipm.config.ts')).toBe(true);
  });

  it.skipIf(process.platform !== 'linux').each([
    ['dist/gemini/gem/old/../../../../plugins', /directory.*old.*plugin-alias[/\\]gem/],
    ['dist/gemini/../../plugins', undefined],
  ])('protects directories traversed through %s', async (target, message) => {
    repo = synthRegistryRepo([geminiPlugin('gem')]);
    const bundle = path.join(repo.repoRoot, 'dist', 'gemini', 'gem');
    fs.mkdirSync(path.join(bundle, 'old'), { recursive: true });
    fs.writeFileSync(path.join(bundle, 'old', 'keep.txt'), 'previous bundle\n');
    const config = "export default { version: '0.0.1', targets: ['gemini'] };";
    fs.writeFileSync(path.join(repo.repoRoot, 'plugins', 'gem', 'aipm.config.ts'), config);
    fs.symlinkSync(target, path.join(repo.repoRoot, 'plugin-alias'), 'dir');
    fs.writeFileSync(
      path.join(repo.repoRoot, 'aipm.repo.ts'),
      "export default { pluginsRoot: 'plugin-alias' };",
    );
    const before = snapshotTree(repo.repoRoot);

    const result = build(repo.repoRoot, { failFast: true });
    if (message === undefined) await result;
    else await expect(result).rejects.toThrow(message);
    expect(
      fs.readFileSync(path.join(repo.repoRoot, 'plugin-alias', 'gem', 'aipm.config.ts'), 'utf-8'),
    ).toBe(config);
    if (message !== undefined) expect(snapshotTree(repo.repoRoot)).toEqual(before);
  });

  it.skipIf(process.platform !== 'linux').each([
    ['café/gemini', 'café'],
    ['café', 'café/gem'],
  ])('protects plugins under %s from bundles under %s', async (pluginsRoot, distDir) => {
    repo = synthRegistryRepo([geminiPlugin('gem')]);
    const root = repo.repoRoot;
    const source = path.join(root, pluginsRoot);
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.renameSync(path.join(root, 'plugins'), source);
    fs.writeFileSync(
      path.join(root, 'aipm.repo.ts'),
      'export default ' + JSON.stringify({ pluginsRoot, distDir }) + ';\n',
    );
    filesystem.normalizedRoot = root;
    try {
      const before = snapshotTree(root);
      vi.mocked(fs.writeFileSync).mockClear();
      await expect(build(root, { failFast: true })).rejects.toThrow(
        /Bundle destination.*overlaps plugin source directory.*gemini bundle from plugin 'gem'/,
      );
      expect(
        vi
          .mocked(fs.writeFileSync)
          .mock.calls.filter(
            ([file]) => typeof file === 'string' && file.startsWith(root + path.sep),
          ),
      ).toHaveLength(0);
      expect(fs.readFileSync(path.join(source, 'gem', 'GEMINI.md'), 'utf-8')).toBe('# gem\n');
      expect(exists(root, ...SIDECAR_REL)).toBe(false);
      expect(snapshotTree(root)).toEqual(before);
    } finally {
      filesystem.normalizedRoot = '';
    }
  });

  it('copies an earlier bundle resource and protects it on rebuild', async () => {
    repo = synthRegistryRepo([geminiPlugin('gem'), kiroPlugin('kir')], WORKSPACE);
    const root = repo.repoRoot;
    const pluginRoot = path.join(root, 'plugins');
    const steering = path.join(pluginRoot, 'kir', 'steering');
    fs.mkdirSync(steering);
    fs.symlinkSync('../../../dist/gemini/gem/GEMINI.md', path.join(steering, 'context.md'), 'file');
    const before = snapshotTree(pluginRoot);
    await build(root, { failFast: true });
    for (const file of [
      'dist/gemini/gem/GEMINI.md',
      'dist/kiro/kir/steering/context.md',
      'steering/context.md',
    ]) {
      expect(fs.readFileSync(path.join(root, file), 'utf-8')).toBe('# gem\n');
    }
    expect(readSidecarPaths(root)).toEqual([
      'GEMINI.md',
      'commands/hello.toml',
      'gemini-extension.json',
      'mcp.json',
      'plugin.json',
      'steering/context.md',
    ]);
    expect((await runValidate(root, { ci: true })).findings).toEqual([]);
    expect(snapshotTree(pluginRoot)).toEqual(before);

    fs.writeFileSync(path.join(pluginRoot, 'gem', 'GEMINI.md'), '# Updated Gemini context\n');
    await expect(build(root, { failFast: true })).rejects.toThrow(
      `Cannot change '${path.join(root, 'dist/gemini/gem')}': it belongs to plugin 'kir'.`,
    );
    expect(fs.readFileSync(path.join(steering, 'context.md'), 'utf-8')).toBe('# gem\n');
    expect(fs.readFileSync(path.join(root, 'steering/context.md'), 'utf-8')).toBe('# gem\n');
  });

  it('refuses the selected plugin when its container cannot be inventoried', async () => {
    repo = synthRegistryRepo([geminiPlugin('gem'), kiroPlugin('kir')]);
    const root = repo.repoRoot;
    const container = path.join(root, 'plugins');
    const plugin = path.join(container, 'gem');
    const before = snapshotTree(container);
    filesystem.unlistableDirectory = container;
    try {
      for (const target of [plugin, path.relative(process.cwd(), plugin)]) {
        const diagnostic = `Cannot determine build output ownership at '${container}': access denied.`;
        await expect(build(target, { failFast: true })).rejects.toThrow(diagnostic);
        await expect(runValidate(target, { ci: true })).rejects.toThrow(diagnostic);
        expect(exists(root, 'dist')).toBe(false);
      }
    } finally {
      filesystem.unlistableDirectory = '';
    }
    expect(snapshotTree(container)).toEqual(before);
  });

  it('omits an optional resource whose symlink cannot resolve', async () => {
    repo = synthRegistryRepo([geminiPlugin('gem')], WORKSPACE);
    const root = repo.repoRoot;
    const plugin = path.join(root, 'plugins', 'gem');
    const context = path.join(plugin, 'GEMINI.md');
    fs.rmSync(context);
    fs.symlinkSync('GEMINI.md', context, 'file');
    const before = snapshotTree(plugin);
    await build(root, { failFast: true });
    expect(readSidecarPaths(root)).toEqual(['commands/hello.toml', 'gemini-extension.json']);
    expect(fs.readFileSync(path.join(root, 'dist/gemini/gem/commands/hello.toml'), 'utf-8')).toBe(
      'description = "hi"\n',
    );
    expect(exists(root, 'dist', 'gemini', 'gem', 'GEMINI.md')).toBe(false);
    expect(exists(root, 'GEMINI.md')).toBe(false);
    expect(snapshotTree(plugin)).toEqual(before);
    expect((await runValidate(root, { ci: true })).findings).toEqual([]);
  });

  it.each(['target', 'intermediate link'])(
    'protects a bundle input whose %s would be removed by bundle cleanup',
    async (removed) => {
      repo = synthRegistryRepo([kiroPlugin('first'), geminiPlugin('gem')]);
      const bundle = path.join(repo.repoRoot, 'dist', 'gemini', 'gem');
      const steering = path.join(repo.repoRoot, 'plugins', 'first', 'steering');
      fs.mkdirSync(steering);
      const source = path.join(steering, 'context.md');
      const authored = path.join(removed === 'target' ? bundle : repo.repoRoot, 'authored.md');
      const hop = path.join(bundle, 'hop.md');
      fs.mkdirSync(bundle, { recursive: true });
      fs.writeFileSync(authored, '# Authored source\n');
      if (removed === 'intermediate link') {
        fs.symlinkSync(path.relative(bundle, authored), hop, 'file');
      }
      fs.symlinkSync(
        path.relative(path.dirname(source), removed === 'target' ? authored : hop),
        source,
        'file',
      );

      await expect(runBuild(repo.repoRoot)).rejects.toThrow(
        /Bundle cleanup.*bundle input.*context.md/,
      );
      expect(fs.readFileSync(source, 'utf-8')).toBe('# Authored source\n');
    },
  );

  it('protects a bundle input from workspace orphan cleanup', async () => {
    repo = synthRegistryRepo([geminiPlugin('gem')], WORKSPACE);
    const plugin = path.join(repo.repoRoot, 'plugins', 'gem');
    const input = path.join(plugin, 'GEMINI.md');
    const orphan = path.join(repo.repoRoot, 'authored.md');
    const manifest = path.join(repo.repoRoot, ...SIDECAR_REL);
    fs.mkdirSync(path.dirname(manifest));
    fs.writeFileSync(manifest, JSON.stringify({ version: 1, paths: ['authored.md'] }));
    fs.writeFileSync(orphan, '# Authored source\n');
    fs.rmSync(input);
    fs.symlinkSync(path.relative(plugin, orphan), input, 'file');

    await expect(runBuild(repo.repoRoot)).rejects.toThrow(
      /Workspace cleanup.*bundle input.*GEMINI.md/,
    );
    expect(fs.readFileSync(input, 'utf-8')).toBe('# Authored source\n');
  });

  it('preserves a discovered sibling bundle during a selective build', async () => {
    const gem = geminiPlugin('gem');
    repo = synthRegistryRepo([
      { ...gem, files: { ...gem.files, 'skills/kir/SKILL.md': '# Gemini skill\n' } },
      kiroPlugin('kir'),
    ]);
    await runBuild(repo.repoRoot);
    const gemSkills = path.join(repo.repoRoot, 'dist', 'gemini', 'gem', 'skills');
    const kiroDist = path.join(repo.repoRoot, 'dist', 'kiro');
    fs.rmSync(kiroDist, { recursive: true });
    fs.symlinkSync(gemSkills, kiroDist, 'junction');

    await expect(runBuild(path.join(repo.repoRoot, 'plugins', 'kir'))).rejects.toThrow(
      /Build output collision.*gemini bundle from plugin 'gem'.*kiro bundle from plugin 'kir'/,
    );
    expect(fs.readFileSync(path.join(gemSkills, 'kir', 'SKILL.md'), 'utf-8')).toBe(
      '# Gemini skill\n',
    );
  });

  it('keeps a workspace orphan inside a reserved sibling bundle', async () => {
    repo = synthRegistryRepo([geminiPlugin('gem'), kiroPlugin('kir')], WORKSPACE);
    await runBuild(repo.repoRoot);
    const siblingFile = 'dist/gemini/gem/GEMINI.md';
    const manifest = path.join(repo.repoRoot, ...SIDECAR_REL);
    fs.writeFileSync(
      manifest,
      JSON.stringify({ version: 1, paths: [...readSidecarPaths(repo.repoRoot), siblingFile] }),
    );

    await runBuild(path.join(repo.repoRoot, 'plugins', 'kir'));
    expect(fs.readFileSync(path.join(repo.repoRoot, siblingFile), 'utf-8')).toBe('# gem\n');
    expect(readSidecarPaths(repo.repoRoot)).not.toContain(siblingFile);
  });

  it('stages generated hooks before copying bundle resources linked to them', async () => {
    const gem = geminiPlugin('gem');
    repo = synthRegistryRepo(
      [
        {
          ...gem,
          targets: ['gemini', 'claude'],
          files: {
            ...gem.files,
            'hooks/claude.yaml': 'hooks: {}\n',
            'skills/demo/SKILL.md': '# Demo\n',
          },
        },
      ],
      WORKSPACE,
    );
    const plugin = path.join(repo.repoRoot, 'plugins', 'gem');
    const hook = path.join(plugin, 'hooks', 'hooks.json');
    const resource = 'skills/demo/resource.json';
    fs.symlinkSync('../../hooks/hooks.json', path.join(plugin, resource), 'file');
    expect(fs.existsSync(hook)).toBe(false);

    await runBuild(repo.repoRoot);
    expect(fs.readFileSync(hook, 'utf-8')).toBe(EMPTY_CLAUDE_HOOKS_JSON);
    expect(fs.readFileSync(path.join(repo.repoRoot, resource), 'utf-8')).toBe(
      EMPTY_CLAUDE_HOOKS_JSON,
    );
    expect(
      fs.readFileSync(path.join(repo.repoRoot, 'dist', 'gemini', 'gem', resource), 'utf-8'),
    ).toBe(EMPTY_CLAUDE_HOOKS_JSON);
    expect(ofCode((await runValidate(repo.repoRoot)).findings, 'freshness')).toEqual([]);
  });

  it.each([false, true])(
    'includes generated hooks under a linked directory in root planning (conflict: %s)',
    async (conflict) => {
      const gem = geminiPlugin('gem');
      const kir = kiroPlugin('kir');
      const resource = 'skills/demo/hooks.json';
      const skill = '---\nname: demo\ndescription: A demo skill\n---\n# Demo\n';
      const plugins: SynthRegistryPlugin[] = [
        {
          ...gem,
          targets: ['gemini', 'claude'],
          files: {
            ...gem.files,
            '.claude-plugin/plugin.json': '{"name":"gem","version":"0.0.1"}\n',
            'skills/demo/claude.yaml': 'hooks: {}\n',
            'skills/demo/SKILL.md': skill,
          },
        },
      ];
      if (conflict) {
        plugins.push({ ...kir, files: { ...kir.files, [resource]: '{"hooks":{"Kiro":[]}}\n' } });
      }
      repo = synthRegistryRepo(plugins, WORKSPACE);
      const plugin = path.join(repo.repoRoot, 'plugins', 'gem');
      fs.symlinkSync(path.join(plugin, 'skills', 'demo'), path.join(plugin, 'hooks'), 'junction');

      if (conflict) {
        await expect(build(repo.repoRoot, { failFast: true })).rejects.toThrow(
          "root-artifact-collision: Cannot emit 'skills/demo/hooks.json': plugin 'gem' (gemini) and plugin 'kir' (kiro) produce different bytes.",
        );
        expect(exists(repo.repoRoot, resource)).toBe(false);
        expect(fs.readFileSync(path.join(plugin, resource), 'utf-8')).toBe(EMPTY_CLAUDE_HOOKS_JSON);
        return;
      }

      await expect(build(repo.repoRoot, { failFast: true })).rejects.toThrow(
        '[gem] schema-invalid: hooks is a symlink',
      );
      for (const dir of [
        plugin,
        path.join(repo.repoRoot, 'dist', 'gemini', 'gem'),
        repo.repoRoot,
      ]) {
        expect(fs.readFileSync(path.join(dir, resource), 'utf-8')).toBe(EMPTY_CLAUDE_HOOKS_JSON);
      }
      expect(fs.readFileSync(path.join(plugin, 'hooks', 'hooks.json'), 'utf-8')).toBe(
        EMPTY_CLAUDE_HOOKS_JSON,
      );
      const { findings } = await runValidate(repo.repoRoot, { ci: true });
      expect(findings.map(({ code }) => code)).toEqual(['schema-invalid']);
      expect(findings[0]?.message).toContain('hooks is a symlink');
    },
  );

  it('reports time spent checking plugin source ownership and emitting bundles', async () => {
    repo = synthRegistryRepo([geminiPlugin('gem'), kiroPlugin('kir')]);
    const gem = path.join(repo.repoRoot, 'plugins', 'gem');
    const kir = path.join(repo.repoRoot, 'plugins', 'kir');
    const gemBundle = path.join(repo.repoRoot, 'dist', 'gemini', 'gem');
    const kirBundle = path.join(repo.repoRoot, 'dist', 'kiro', 'kir');
    const now = vi.spyOn(performance, 'now');
    const stat = vi.mocked(fs.lstatSync);
    const list = vi.mocked(fs.readdirSync);
    const lstat = stat.getMockImplementation() ?? fs.lstatSync;
    const readdir = list.getMockImplementation() ?? fs.readdirSync;
    let time = 0;
    const planning = new Map<string, number>();
    now.mockImplementation(() => time);
    stat.mockImplementation((file, options) => {
      if (file === gem || file === kir) {
        const charge = file === gem ? 7 : 11;
        planning.set(file, (planning.get(file) ?? 0) + charge);
        time += charge;
      }
      return lstat(file, options);
    });
    list.mockImplementation((dir, options) => {
      if (dir === gemBundle) time += 13;
      if (dir === kirBundle) time += 19;
      return readdir(dir, options);
    });
    try {
      const results = await build(repo.repoRoot, { failFast: true });
      expect(planning.get(gem)).toBeGreaterThan(0);
      expect(planning.get(kir)).toBeGreaterThan(0);
      expect(results.map(({ plugin }) => plugin)).toEqual(['gem', 'kir']);
      expect(results[0]?.durationMs).toBeGreaterThanOrEqual(13);
      expect(results[1]?.durationMs).toBeGreaterThanOrEqual(19);
      expect(fs.readFileSync(path.join(gemBundle, 'GEMINI.md'), 'utf-8')).toBe('# gem\n');
      expect(fs.readFileSync(path.join(kirBundle, 'mcp.json'), 'utf-8')).toBe(KIRO_MCP);
      expect(exists(repo.repoRoot, ...SIDECAR_REL)).toBe(false);
    } finally {
      now.mockReset();
      stat.mockReset();
      list.mockReset();
    }
  });

  it.skipIf(process.platform !== 'linux' || process.getuid?.() === 0)(
    'builds beneath a search-only ancestor directory',
    async () => {
      repo = synthRegistryRepo([geminiPlugin('gem')], WORKSPACE);
      const nested = path.join(repo.repoRoot, 'nested');
      fs.mkdirSync(nested);
      fs.renameSync(path.join(repo.repoRoot, 'plugins'), path.join(nested, 'plugins'));
      fs.renameSync(
        path.join(repo.repoRoot, 'aipm.workspace.ts'),
        path.join(nested, 'aipm.workspace.ts'),
      );

      fs.chmodSync(repo.repoRoot, 0o111);
      try {
        await runBuild(nested);
        expect(exists(nested, 'GEMINI.md')).toBe(true);
      } finally {
        fs.chmodSync(repo.repoRoot, 0o700);
      }
    },
  );

  it('rejects two bundle trees reached through different parent paths', async () => {
    repo = synthRegistryRepo([comboPlugin('combo')]);
    const gemini = path.join(repo.repoRoot, 'dist', 'gemini');
    fs.mkdirSync(gemini, { recursive: true });
    fs.symlinkSync(gemini, path.join(repo.repoRoot, 'dist', 'kiro'), 'junction');

    await expect(runBuild(repo.repoRoot)).rejects.toThrow(
      /Build output collision.*gemini bundle from plugin 'combo'.*kiro bundle from plugin 'combo'/,
    );
    expect(fs.readdirSync(gemini)).toEqual([]);
  });

  for (const alias of ['symlink', 'case'] as const) {
    it(
      'compares root bytes at a common destination reached via a ' + alias + ' alias',
      async () => {
        const gemini = geminiPlugin('gem');
        const kiro = kiroPlugin('kir');
        const second = alias === 'case' ? 'A' : 'b';
        repo = synthRegistryRepo(
          [
            { ...gemini, files: { ...gemini.files, 'skills/a/data.txt': 'Gemini' } },
            { ...kiro, files: { ...kiro.files, ['skills/' + second + '/data.txt']: 'Kiro' } },
          ],
          WORKSPACE,
        );
        const skill = path.join(repo.repoRoot, 'skills', 'a');
        if (alias === 'symlink') {
          fs.mkdirSync(skill, { recursive: true });
          fs.symlinkSync(skill, path.join(repo.repoRoot, 'skills', second), 'junction');
        } else if (!exists(repo.repoRoot, 'PLUGINS')) {
          await runBuild(repo.repoRoot);
          expect(fs.readFileSync(path.join(skill, 'data.txt'), 'utf-8')).toBe('Gemini');
          expect(fs.readFileSync(path.join(path.dirname(skill), 'A', 'data.txt'), 'utf-8')).toBe(
            'Kiro',
          );
          return;
        }

        await expect(runBuild(repo.repoRoot)).rejects.toThrow(/root-artifact-collision.*gem.*kir/);
        expect(exists(skill, 'data.txt')).toBe(false);
        expect(
          ofCode(
            (await runValidate(repo.repoRoot, { ci: true })).findings,
            'root-artifact-collision',
          ),
        ).toEqual([expect.objectContaining({ severity: 'hard' })]);
      },
    );
  }

  it.skipIf(process.platform !== 'linux')(
    'keeps distinct configured directory names on a case-sensitive filesystem',
    async () => {
      const gem = geminiPlugin('gem');
      const kir = kiroPlugin('kir');
      const first = 'skills/caf\u00e9';
      const second = 'skills/cafe\u0301';
      repo = synthRegistryRepo(
        [
          { ...gem, files: { ...gem.files, [first + '/data.txt']: 'Gemini\n' } },
          { ...kir, files: { ...kir.files, [second + '/data.txt']: 'Kiro\n' } },
        ],
        WORKSPACE,
      );
      const root = repo.repoRoot;
      if (exists(path.join(root, 'plugins', 'gem'), second)) return;
      fs.mkdirSync(path.join(root, first), { recursive: true });
      fs.mkdirSync(path.join(root, second), { recursive: true });
      await build(root, { failFast: true });
      expect(fs.readFileSync(path.join(root, first, 'data.txt'), 'utf-8')).toBe('Gemini\n');
      expect(fs.readFileSync(path.join(root, second, 'data.txt'), 'utf-8')).toBe('Kiro\n');
      expect((await runValidate(root, { ci: true })).findings).toEqual([]);
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'writes one shared root entry for equivalent spellings on build and rebuild',
    async () => {
      const gem = geminiPlugin('gem');
      const kir = kiroPlugin('kir');
      const first = 'skills/demo/caf\u00e9.txt';
      const second = 'skills/demo/cafe\u0301.txt';
      repo = synthRegistryRepo(
        [
          { ...gem, files: { ...gem.files, [first]: 'Shared bytes\n' } },
          { ...kir, files: { ...kir.files, [second.normalize('NFC')]: 'Shared bytes\n' } },
        ],
        WORKSPACE,
      );
      const root = repo.repoRoot;
      // Keep the decomposed spelling in discovery so both contributions reach the root planner.
      fs.renameSync(
        path.join(root, 'plugins', 'kir', first),
        path.join(root, 'plugins', 'kir', second),
      );
      const plugins = path.join(root, 'plugins');
      const before = snapshotTree(plugins);
      filesystem.normalizedRoot = root;
      try {
        for (const rebuild of [false, true]) {
          const prior = rebuild ? snapshotTree(root) : undefined;
          const write = vi.mocked(fs.writeFileSync);
          write.mockClear();
          const results = await build(root, { failFast: true });
          const destinations = [first, second].map((rel) => path.join(root, rel));
          expect(
            write.mock.calls.filter(
              ([file]) => typeof file === 'string' && destinations.includes(file),
            ),
          ).toHaveLength(1);
          for (const file of destinations) {
            expect(fs.readFileSync(file, 'utf-8')).toBe('Shared bytes\n');
          }
          for (const result of results) {
            expect(
              result.artifacts.filter(({ path: file }) => destinations.includes(file)),
            ).toEqual([
              { path: path.join(root, first), target: 'gemini' },
              { path: path.join(root, second), target: 'kiro' },
            ]);
          }
          expect(readSidecarPaths(root)).toEqual([
            'GEMINI.md',
            'commands/hello.toml',
            'gemini-extension.json',
            'mcp.json',
            'plugin.json',
            second,
            first,
          ]);
          expect((await runValidate(root, { ci: true })).findings).toEqual([]);
          if (prior !== undefined) expect(snapshotTree(root)).toEqual(prior);
        }
      } finally {
        filesystem.normalizedRoot = '';
      }
      expect(snapshotTree(plugins)).toEqual(before);
    },
  );

  it.each([false, true])(
    'checks canonically equivalent root names (identical bytes: %s)',
    async (identical) => {
      const gem = geminiPlugin('gem');
      const kir = kiroPlugin('kir');
      const first = 'skills/demo/caf\u00e9.txt';
      const second = 'skills/demo/cafe\u0301.txt';
      repo = synthRegistryRepo(
        [
          { ...gem, files: { ...gem.files, [first]: 'Gemini\n' } },
          { ...kir, files: { ...kir.files, [second]: identical ? 'Gemini\n' : 'Kiro\n' } },
        ],
        WORKSPACE,
      );

      if (!identical) {
        const root = repo.repoRoot;
        if (exists(path.join(root, 'plugins', 'gem'), second)) {
          await expect(build(root)).rejects.toThrow(
            /root-artifact-collision.*produce different bytes/,
          );
        } else {
          await build(root, { failFast: true });
          expect(fs.readFileSync(path.join(root, first), 'utf-8')).toBe('Gemini\n');
          expect(fs.readFileSync(path.join(root, second), 'utf-8')).toBe('Kiro\n');
          expect((await runValidate(root, { ci: true })).findings).toEqual([]);
        }
        return;
      }

      const gemDir = path.join(repo.repoRoot, 'plugins', 'gem');
      const aliases = exists(gemDir, second);
      await build(repo.repoRoot);
      expect(fs.readFileSync(path.join(repo.repoRoot, first), 'utf-8')).toBe('Gemini\n');
      expect(fs.readFileSync(path.join(repo.repoRoot, second), 'utf-8')).toBe('Gemini\n');
      expect(
        readSidecarPaths(repo.repoRoot).filter((rel) => rel.startsWith('skills/demo/')),
      ).toEqual([first, second].sort());
      expect((await runValidate(repo.repoRoot, { ci: true })).findings).toEqual([]);

      fs.rmSync(path.join(gemDir, first));
      await build(repo.repoRoot, { failFast: true });
      expect(exists(repo.repoRoot, first)).toBe(aliases);
      expect(fs.readFileSync(path.join(repo.repoRoot, second), 'utf-8')).toBe('Gemini\n');
      expect(
        readSidecarPaths(repo.repoRoot).filter((rel) => rel.startsWith('skills/demo/')),
      ).toEqual([second]);
      expect((await runValidate(repo.repoRoot, { ci: true })).findings).toEqual([]);

      fs.writeFileSync(path.join(gemDir, first), 'Gemini again\n');
      fs.rmSync(path.join(repo.repoRoot, 'plugins', 'kir', second));
      await build(repo.repoRoot, { failFast: true });
      expect(fs.readFileSync(path.join(repo.repoRoot, first), 'utf-8')).toBe('Gemini again\n');
      expect(exists(repo.repoRoot, second)).toBe(aliases);
      expect(
        readSidecarPaths(repo.repoRoot).filter((rel) => rel.startsWith('skills/demo/')),
      ).toEqual([first]);
      expect((await runValidate(repo.repoRoot, { ci: true })).findings).toEqual([]);
    },
  );

  it('keeps a root file when its current writer uses an equivalent parent spelling', async () => {
    const gemini = geminiPlugin('gem');
    const kiro = kiroPlugin('kir');
    const first = 'skills/café/data.txt';
    const second = 'skills/cafe\u0301/data.txt';
    repo = synthRegistryRepo(
      [
        { ...gemini, files: { ...gemini.files, [first]: 'shared' } },
        { ...kiro, files: { ...kiro.files, [second]: 'shared' } },
      ],
      WORKSPACE,
    );
    const root = repo.repoRoot;
    const abs = path.join(root, first);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    filesystem.normalizedRoot = root;
    try {
      await runBuild(root);
      expect(readSidecarPaths(root)).toContain(first);
      expect(readSidecarPaths(root)).toContain(second);
      expect((await runValidate(root, { ci: true })).passed).toBe(true);

      fs.rmSync(path.join(root, 'plugins', 'gem', first));
      await runBuild(root);
      expect(fs.readFileSync(abs, 'utf-8')).toBe('shared');
      expect(readSidecarPaths(root)).not.toContain(first);
      expect(readSidecarPaths(root)).toContain(second);
      expect((await runValidate(root, { ci: true })).passed).toBe(true);
    } finally {
      filesystem.normalizedRoot = '';
    }
  });

  it.each([false, true])(
    'rejects a planned file that is also an output directory (already tracked: %s)',
    async (tracked) => {
      const gemini = geminiPlugin('gem');
      const kiro = kiroPlugin('kir');
      repo = synthRegistryRepo(
        [
          { ...gemini, files: { ...gemini.files, 'skills/review/data': 'Gemini' } },
          { ...kiro, files: { ...kiro.files, 'skills/review/data/subdir/a.txt': 'Kiro' } },
        ],
        WORKSPACE,
      );

      if (tracked) {
        const abs = path.join(repo.repoRoot, 'skills/review/data');
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, 'previous output');
        const manifest = path.join(repo.repoRoot, ...SIDECAR_REL);
        fs.mkdirSync(path.dirname(manifest), { recursive: true });
        fs.writeFileSync(manifest, JSON.stringify({ version: 1, paths: ['skills/review/data'] }));
      }

      await expect(runBuild(repo.repoRoot)).rejects.toThrow(/skills\/review\/data.*gem.*kir/s);
      if (tracked) {
        expect(fs.readFileSync(path.join(repo.repoRoot, 'skills/review/data'), 'utf-8')).toBe(
          'previous output',
        );
      } else {
        expect(exists(repo.repoRoot, 'skills')).toBe(false);
      }
    },
  );

  it('builds a standalone plugin with no repo configuration or plugins container', async () => {
    repo = synthRegistryRepo([geminiPlugin('gem')]);
    fs.renameSync(path.join(repo.repoRoot, 'plugins'), path.join(repo.repoRoot, 'custom'));

    await runBuild(path.join(repo.repoRoot, 'custom', 'gem'));
    expect(exists(repo.repoRoot, 'dist', 'gemini', 'gem', 'gemini-extension.json')).toBe(true);
    expect(exists(repo.repoRoot, 'GEMINI.md')).toBe(false);
  });

  it('unlinks an orphan symlink and preserves its target inside the plugin', async () => {
    repo = synthRegistryRepo([geminiPlugin('gem')], WORKSPACE);
    await runBuild(repo.repoRoot);
    const source = path.join(repo.repoRoot, 'plugins', 'gem', 'GEMINI.md');
    const orphan = path.join(repo.repoRoot, 'GEMINI.md');
    fs.rmSync(orphan);
    fs.symlinkSync(source, orphan, 'file');
    fs.writeFileSync(
      path.join(path.dirname(source), 'aipm.config.ts'),
      "export default { version: '0.1.0', targets: ['claude'] };",
    );

    await runBuild(repo.repoRoot);
    expect(fs.lstatSync(orphan, { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.readFileSync(source, 'utf-8')).toBe('# gem\n');
  });
});

describe('runBuild — staged bundle destinations and inputs', () => {
  let repo: SynthRegistryRepo | undefined;
  afterEach(() => {
    vi.unstubAllEnvs();
    filesystem.caseInsensitiveRoot = '';
    filesystem.canonicalCaseRoot = '';
    filesystem.insensitiveScratch = '';
    filesystem.normalizedRoot = '';
    filesystem.unlistableDirectory = '';
    filesystem.unsearchableDirectory = '';
    repo?.cleanup();
  });

  function tree(dir: string, exclude: readonly string[] = []): unknown {
    const stat = fs.lstatSync(dir, { bigint: true });
    const metadata = [stat.mode, stat.ino, stat.mtimeNs, stat.ctimeNs];
    if (stat.isSymbolicLink()) return [metadata, fs.readlinkSync(dir)];
    if (!stat.isDirectory()) return [metadata, fs.readFileSync(dir)];
    return [
      metadata,
      fs
        .readdirSync(dir)
        .filter((name) => !exclude.includes(name))
        .map((name) => [name, tree(path.join(dir, name), exclude)]),
    ];
  }

  function repositoryMutations(root: string): () => string[] {
    const writes = [
      [fs.chmodSync, 0],
      [fs.copyFileSync, 1],
      [fs.cpSync, 1],
      [fs.mkdirSync, 0],
      [fs.mkdtempSync, 0],
      [fs.openSync, 0],
      [fs.renameSync, 1],
      [fs.rmSync, 0],
      [fs.rmdirSync, 0],
      [fs.unlinkSync, 0],
      [fs.writeFileSync, 0],
    ] as const;
    for (const [fn] of writes) vi.mocked(fn).mockClear();
    return () =>
      writes.flatMap(([fn, index]) =>
        vi.mocked(fn).mock.calls.flatMap((args) => {
          const file = args[index];
          return typeof file === 'string' &&
            (file === root || file.startsWith(root + path.sep)) &&
            !file.split(path.sep).some((name) => name.startsWith('.aipm-stage-'))
            ? [path.relative(root, file).split(path.sep).join('/')]
            : [];
        }),
      );
  }

  function writeCount(dest: string): number {
    return (
      vi.mocked(fs.copyFileSync).mock.calls.filter(([, output]) => output === dest).length +
      vi.mocked(fs.writeFileSync).mock.calls.filter(([output]) => output === dest).length
    );
  }

  it.skipIf(process.platform !== 'linux').each(
    (['gemini', 'kiro'] as const).flatMap((host) =>
      ([false, true] as const).flatMap((equal) => [
        { host, equal, first: 'A.txt', second: 'a.txt', spelling: 'a.txt' },
        { host, equal, first: 'ς.txt', second: 'σ.txt', spelling: 'σ.txt' },
      ]),
    ),
  )(
    'checks $host members $first and $second before replacing the bundle (equal: $equal)',
    async ({ host, equal, first, second, spelling }) => {
      const plugin = host === 'gemini' ? geminiPlugin('demo') : kiroPlugin('demo');
      const members = 'skills/demo/';
      repo = synthRegistryRepo([
        {
          ...plugin,
          files: {
            ...plugin.files,
            [members + first]: 'first member\n',
            [members + second]: equal ? 'first member\n' : 'second member\n',
          },
        },
      ]);
      const root = repo.repoRoot;
      const bundle = path.join(root, 'dist', host, 'demo');
      fs.mkdirSync(bundle, { recursive: true });
      fs.writeFileSync(path.join(bundle, 'old.txt'), 'previous bundle\n');
      filesystem.caseInsensitiveRoot = path.dirname(bundle);
      const authored = tree(path.join(root, 'plugins'));
      const mutations = repositoryMutations(root);
      if (!equal) {
        await expect(build(root)).rejects.toThrow(
          `bundle from plugin 'demo' contains '${members + first}' and '${members + second}'`,
        );
        expect(mutations()).toEqual([]);
        expect(tree(path.join(root, 'plugins'))).toEqual(authored);
        expect(fs.readFileSync(path.join(bundle, 'old.txt'), 'utf-8')).toBe('previous bundle\n');
        return;
      }
      await build(root, { failFast: true });
      const destinations = [first, second].map((name) => path.join(bundle, members, name));
      expect(writeCount(path.join(bundle, members, spelling))).toBe(1);
      expect(fs.readdirSync(path.join(bundle, members))).toEqual([spelling]);
      for (const dest of destinations)
        expect(fs.readFileSync(dest, 'utf-8')).toBe('first member\n');
      expect(tree(path.join(root, 'plugins'))).toEqual(authored);
      expect(fs.existsSync(path.join(bundle, 'old.txt'))).toBe(false);
      expect((await runValidate(root, { ci: true })).findings).toEqual([]);
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'retains distinct resource bytes on case-sensitive output with folding scratch',
    async () => {
      const gem = geminiPlugin('gem');
      const authored = {
        'skills/demo/A.txt': 'uppercase member\n',
        'skills/demo/a.txt': 'lowercase member\n',
        'skills/demo/café.txt': 'composed member\n',
        'skills/demo/café.txt': 'decomposed member\n',
      };
      repo = synthRegistryRepo([{ ...gem, files: { ...gem.files, ...authored } }]);
      const root = repo.repoRoot;
      const plugins = path.join(root, 'plugins');
      const before = tree(plugins);
      const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'aipm-folding-scratch-'));
      filesystem.insensitiveScratch = scratch;
      vi.stubEnv('TMPDIR', scratch);
      try {
        repositoryMutations(root);
        await build(root, { failFast: true });
        for (const [rel, bytes] of Object.entries(authored)) {
          const file = path.join(root, 'dist', 'gemini', 'gem', rel);
          expect(fs.readFileSync(file, 'utf-8')).toBe(bytes);
          expect(writeCount(file)).toBe(1);
        }
        expect(tree(plugins)).toEqual(before);
        expect((await runValidate(root, { ci: true })).findings).toEqual([]);
      } finally {
        vi.unstubAllEnvs();
        fs.rmSync(scratch, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'checks the case policy of an existing root skills directory',
    async () => {
      const gem = geminiPlugin('gem');
      const kir = kiroPlugin('kir');
      repo = synthRegistryRepo(
        [
          { ...gem, files: { ...gem.files, 'skills/demo/A.txt': 'Gemini member\n' } },
          { ...kir, files: { ...kir.files, 'skills/demo/a.txt': 'Kiro member\n' } },
        ],
        WORKSPACE,
      );
      const root = repo.repoRoot;
      const dir = path.join(root, 'skills', 'demo');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'marker.txt'), 'authored marker\n');
      filesystem.caseInsensitiveRoot = dir;
      const mutations = repositoryMutations(root);
      await expect(build(root, { failFast: true })).rejects.toThrow(
        /root-artifact-collision.*plugin 'gem'.*plugin 'kir'/,
      );
      expect(mutations().filter((file) => !file.startsWith('dist/'))).toEqual([]);
      expect(fs.readFileSync(path.join(dir, 'marker.txt'), 'utf-8')).toBe('authored marker\n');
    },
  );

  it.skipIf(
    process.platform !== 'linux' ||
      !fs.existsSync('/dev/shm') ||
      fs.statSync('/dev/shm').dev === fs.statSync(os.tmpdir()).dev,
  )('refuses a root collision with TMPDIR on another device', async () => {
    const gem = geminiPlugin('gem');
    const kir = kiroPlugin('kir');
    repo = synthRegistryRepo(
      [
        { ...gem, files: { ...gem.files, 'skills/demo/café.txt': 'Gemini member\n' } },
        { ...kir, files: { ...kir.files, 'skills/demo/café.txt': 'Kiro member\n' } },
      ],
      WORKSPACE,
    );
    const root = repo.repoRoot;
    fs.mkdirSync(path.join(root, 'skills', 'demo'), { recursive: true });
    filesystem.normalizedRoot = root;
    const scratch = fs.mkdtempSync('/dev/shm/aipm-build-test-');
    try {
      expect(fs.statSync(root).dev).not.toBe(fs.statSync(scratch).dev);
      vi.stubEnv('TMPDIR', scratch);
      const mutations = repositoryMutations(root);
      await expect(build(root)).rejects.toThrow(
        "root-artifact-collision: Cannot emit 'skills/demo/café.txt': plugin 'gem' (gemini) and plugin 'kir' (kiro) produce different bytes.",
      );
      expect(mutations().filter((file) => !file.startsWith('dist/'))).toEqual([]);
      expect(fs.readdirSync(scratch).filter((name) => name.startsWith('aipm-'))).toEqual([]);
      expect(
        fs.readFileSync(path.join(root, 'plugins', 'gem', 'skills/demo/café.txt'), 'utf-8'),
      ).toBe('Gemini member\n');
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux').each([false, true])(
    'looks up both root spellings during output staging (aliased: %s)',
    async (aliased) => {
      const gem = geminiPlugin('gem');
      const kir = kiroPlugin('kir');
      const first = 'skills/demo/café.txt';
      const second = 'skills/demo/café.txt';
      const bytes = 'shared context\n';
      repo = synthRegistryRepo(
        [
          { ...gem, files: { ...gem.files, [first]: bytes } },
          { ...kir, files: { ...kir.files, [second]: bytes } },
        ],
        WORKSPACE,
      );
      const root = repo.repoRoot;
      const plugins = path.join(root, 'plugins');
      const authored = tree(plugins);
      if (aliased) filesystem.normalizedRoot = root;
      repositoryMutations(root);

      await build(root, { failFast: true });

      const destinations = [first, second].map((file) => path.join(root, file));
      expect(destinations.map(writeCount)).toEqual([1, aliased ? 0 : 1]);
      for (const dest of destinations) expect(fs.readFileSync(dest, 'utf-8')).toBe(bytes);
      expect(fs.readdirSync(path.join(root, 'skills', 'demo')).sort()).toEqual(
        aliased ? ['café.txt'] : ['café.txt', 'café.txt'],
      );
      expect(readSidecarPaths(root)).toEqual([
        'GEMINI.md',
        'commands/hello.toml',
        'gemini-extension.json',
        'mcp.json',
        'plugin.json',
        second,
        first,
      ]);
      expect((await runValidate(root, { ci: true })).findings).toEqual([]);
      expect(tree(plugins)).toEqual(authored);
    },
  );

  it.skipIf(process.platform !== 'linux').each([false, true])(
    'compares bundles whose destinations alias (equal: %s)',
    async (equal) => {
      const first = { ...geminiPlugin('gem'), name: 'Gem' };
      const second = geminiPlugin('gem');
      if (!equal) second.files = { ...second.files, 'GEMINI.md': '# Other context\n' };
      repo = synthRegistryRepo([first, second]);
      const root = repo.repoRoot;
      const host = path.join(root, 'dist', 'gemini');
      const bundle = path.join(host, 'gem');
      fs.mkdirSync(bundle, { recursive: true });
      fs.writeFileSync(path.join(bundle, 'gemini.md'), 'Previous context\n');
      filesystem.caseInsensitiveRoot = host;
      const authored = tree(path.join(root, 'plugins'));
      const mutations = repositoryMutations(root);

      if (!equal) {
        await expect(build(root)).rejects.toThrow(
          "Build output collision at '" +
            bundle +
            "': gemini bundle from plugin 'Gem' and gemini bundle from plugin 'gem'.",
        );
        expect(mutations()).toEqual([]);
        expect(fs.readFileSync(path.join(bundle, 'GEMINI.md'), 'utf-8')).toBe('Previous context\n');
      } else {
        const results = await build(root, { failFast: true });
        expect(results.map(({ artifacts }) => artifacts)).toEqual([
          [
            { path: path.join(host, 'Gem/GEMINI.md'), source: 'Gem', target: 'gemini' },
            { path: path.join(host, 'Gem/commands/hello.toml'), source: 'Gem', target: 'gemini' },
            { path: path.join(host, 'Gem/gemini-extension.json'), source: 'Gem', target: 'gemini' },
          ],
          [
            { path: path.join(host, 'gem/GEMINI.md'), source: 'gem', target: 'gemini' },
            { path: path.join(host, 'gem/commands/hello.toml'), source: 'gem', target: 'gemini' },
            { path: path.join(host, 'gem/gemini-extension.json'), source: 'gem', target: 'gemini' },
          ],
        ]);
        expect(fs.readdirSync(host)).toEqual(['gem']);
        expect(fs.readFileSync(path.join(bundle, 'GEMINI.md'), 'utf-8')).toBe('# gem\n');
        expect(fs.readFileSync(path.join(bundle, 'commands/hello.toml'), 'utf-8')).toBe(
          'description = "hi"\n',
        );
        expect(fs.readFileSync(path.join(bundle, 'gemini-extension.json'), 'utf-8')).toBe(
          '{\n  "name": "gem",\n  "version": "0.0.1"\n}\n',
        );
        const installedContexts = vi.mocked(fs.copyFileSync).mock.calls.filter(([, dest]) => {
          const parent = path.dirname(dest);
          return path.dirname(parent) === host && /gemini\.md/i.test(path.basename(dest));
        });
        expect(installedContexts).toHaveLength(1);
        expect((await runValidate(root, { ci: true })).findings).toEqual([]);
      }
      expect(tree(path.join(root, 'plugins'))).toEqual(authored);
    },
  );

  it.skipIf(process.platform !== 'linux').each([false, true])(
    'looks up both bundle spellings during output staging (aliased: %s)',
    async (aliased) => {
      const gem = geminiPlugin('gem');
      const first = 'skills/demo/café.txt';
      const second = 'skills/demo/café.txt';
      const bytes = 'shared resource\n';
      repo = synthRegistryRepo([
        { ...gem, files: { ...gem.files, [first]: bytes, [second]: bytes } },
      ]);
      const root = repo.repoRoot;
      const plugins = path.join(root, 'plugins');
      const authored = tree(plugins);
      const bundle = path.join(root, 'dist', 'gemini', 'gem');
      if (aliased) filesystem.normalizedRoot = path.dirname(bundle);
      repositoryMutations(root);

      const [result] = await build(root, { failFast: true });
      expect(result?.artifacts).toEqual([
        { path: path.join(bundle, 'GEMINI.md'), source: 'gem', target: 'gemini' },
        { path: path.join(bundle, 'commands/hello.toml'), source: 'gem', target: 'gemini' },
        { path: path.join(bundle, 'gemini-extension.json'), source: 'gem', target: 'gemini' },
        { path: path.join(bundle, 'skills/demo/café.txt'), source: 'gem', target: 'gemini' },
        { path: path.join(bundle, 'skills/demo/café.txt'), source: 'gem', target: 'gemini' },
      ]);

      const destinations = [first, second].map((file) => path.join(bundle, file));
      expect(destinations.map(writeCount)).toEqual(aliased ? [0, 1] : [1, 1]);
      for (const dest of destinations) expect(fs.readFileSync(dest, 'utf-8')).toBe(bytes);
      expect(fs.readdirSync(path.join(bundle, 'skills', 'demo')).sort()).toEqual(
        aliased ? ['café.txt'] : ['café.txt', 'café.txt'],
      );
      expect((await runValidate(root, { ci: true })).findings).toEqual([]);
      expect(tree(plugins)).toEqual(authored);
    },
  );

  it.skipIf(process.platform !== 'linux').each([
    ['A.txt', 'a.txt'],
    ['CAFÉ.txt', 'café.txt'],
  ])('preserves an existing bundle when names alias for %s and %s', async (first, second) => {
    const gem = geminiPlugin('123');
    repo = synthRegistryRepo([
      {
        ...gem,
        files: {
          ...gem.files,
          ['skills/demo/' + first]: 'upper\n',
          ['skills/demo/' + second]: 'lower\n',
        },
      },
    ]);
    const root = repo.repoRoot;
    const host = path.join(root, 'dist', 'gemini');
    const bundle = path.join(host, '123');
    const marker = path.join(bundle, 'previous.txt');
    fs.mkdirSync(bundle, { recursive: true });
    fs.writeFileSync(marker, 'previous bundle\n');
    filesystem.caseInsensitiveRoot = host;
    filesystem.canonicalCaseRoot = host;
    const mutations = repositoryMutations(root);

    await expect(build(root)).rejects.toThrow(/Build output collision/);

    expect(mutations()).toEqual([]);
    expect(fs.readFileSync(marker, 'utf-8')).toBe('previous bundle\n');
  });

  it.skipIf(process.platform !== 'linux')(
    'keeps the previous bundle when equivalent spellings produce different bytes',
    async () => {
      const gem = geminiPlugin('gem');
      const first = 'skills/demo/café.txt';
      const second = 'skills/demo/café.txt';
      repo = synthRegistryRepo([
        { ...gem, files: { ...gem.files, [first]: 'decomposed\n', [second]: 'composed\n' } },
      ]);
      const root = repo.repoRoot;
      const bundle = path.join(root, 'dist', 'gemini', 'gem');
      fs.mkdirSync(bundle, { recursive: true });
      const marker = path.join(bundle, 'old.txt');
      fs.writeFileSync(marker, 'previous bundle\n');
      filesystem.normalizedRoot = path.dirname(bundle);
      const mutations = repositoryMutations(root);

      await expect(build(root)).rejects.toThrow(/Build output collision/);

      expect(mutations()).toEqual([]);
      expect(fs.readFileSync(marker, 'utf-8')).toBe('previous bundle\n');
      expect(fs.readFileSync(path.join(root, 'plugins', 'gem', first), 'utf-8')).toBe(
        'decomposed\n',
      );
      expect(fs.readFileSync(path.join(root, 'plugins', 'gem', second), 'utf-8')).toBe(
        'composed\n',
      );
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'checks equivalent root file and directory spellings',
    async () => {
      const gem = geminiPlugin('gem');
      const kir = kiroPlugin('kir');
      const file = 'skills/café';
      const member = 'skills/café/context.md';
      repo = synthRegistryRepo(
        [
          { ...gem, files: { ...gem.files, [file]: 'Gemini resource\n' } },
          { ...kir, files: { ...kir.files, [member]: 'Kiro context\n' } },
        ],
        WORKSPACE,
      );
      const root = repo.repoRoot;
      filesystem.normalizedRoot = root;
      const mutations = repositoryMutations(root);

      await expect(build(root)).rejects.toThrow(
        /Build output collision.*plugin 'gem'.*plugin 'kir'/,
      );

      expect(mutations().filter((file) => !file.startsWith('dist/'))).toEqual([]);
      expect(fs.readFileSync(path.join(root, 'plugins', 'gem', file), 'utf-8')).toBe(
        'Gemini resource\n',
      );
      expect(fs.readFileSync(path.join(root, 'plugins', 'kir', member), 'utf-8')).toBe(
        'Kiro context\n',
      );
    },
  );

  it.skipIf(process.platform === 'win32')(
    'protects a linked bundle input from replacement',
    async () => {
      repo = synthRegistryRepo([geminiPlugin('gem'), kiroPlugin('kir')]);
      const root = repo.repoRoot;
      const plugins = path.join(root, 'plugins');
      const dist = path.join(root, 'dist');
      const power = path.join(dist, 'kiro', 'kir', 'plugin.json');
      const context = path.join(dist, 'gemini', 'gem', 'GEMINI.md');
      const input = path.join(plugins, 'gem', 'GEMINI.md');
      const bytes = kiroManifest('kir');
      fs.mkdirSync(path.dirname(power), { recursive: true });
      fs.writeFileSync(power, bytes);
      const marker = path.join(path.dirname(power), 'old.txt');
      fs.writeFileSync(marker, 'previous bundle\n');
      fs.rmSync(input);
      fs.symlinkSync('../../dist/kiro/kir/plugin.json', input, 'file');
      const before = tree(root, ['dist']);
      repositoryMutations(root);

      await expect(build(root, { failFast: true })).rejects.toThrow(
        `Cannot change '${path.dirname(power)}': it belongs to plugin 'gem'.`,
      );
      expect([power, context].map(writeCount)).toEqual([0, 0]);
      expect(fs.readFileSync(power, 'utf-8')).toBe(bytes);
      expect(fs.readFileSync(input, 'utf-8')).toBe(bytes);
      expect(fs.readFileSync(marker, 'utf-8')).toBe('previous bundle\n');
      expect(tree(root, ['dist'])).toEqual(before);
    },
  );

  it.skipIf(process.platform !== 'linux').each([false, true])(
    'handles an overlong symlink target according to whether the input is required (%s)',
    async (required) => {
      const gem = geminiPlugin('gem');
      repo = synthRegistryRepo([
        { ...gem, files: { 'gemini-extension.json': '{"name":"gem"}\n' } },
      ]);
      const root = repo.repoRoot;
      const plugin = path.join(root, 'plugins', 'gem');
      const manifest = path.join(root, 'dist', 'gemini', 'gem', 'gemini-extension.json');
      if (required) fs.mkdirSync(path.join(plugin, 'commands'));
      fs.symlinkSync(
        'a'.repeat(256),
        path.join(plugin, required ? 'commands/hello.toml' : 'GEMINI.md'),
        'file',
      );
      const before = tree(root);
      const authored = tree(plugin);
      const mutations = repositoryMutations(root);

      if (required) {
        await expect(build(root)).rejects.toThrow(/ENAMETOOLONG/);
        expect(mutations()).toEqual([]);
        expect(tree(root)).toEqual(before);
        return;
      }
      const [result] = await build(root, { failFast: true });
      expect(result?.artifacts.map(({ path }) => path)).toEqual([manifest]);
      expect(fs.readFileSync(manifest, 'utf-8')).toBe('{"name":"gem"}\n');
      expect(writeCount(manifest)).toBe(1);
      expect(tree(plugin)).toEqual(authored);
      expect((await runValidate(root, { ci: true })).findings).toEqual([]);
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'keeps a maximum-length command when its alternate case spelling is too long',
    async () => {
      const gem = geminiPlugin('gem');
      const command = 'commands/ɐ' + 'x'.repeat(248) + '.toml';
      const bytes = 'description = "long command"\n';
      repo = synthRegistryRepo([
        { ...gem, files: { 'gemini-extension.json': '{"name":"gem"}\n', [command]: bytes } },
      ]);
      const root = repo.repoRoot;
      const plugin = path.join(root, 'plugins', 'gem');
      const output = path.join(root, 'dist', 'gemini', 'gem', command);
      const before = tree(plugin);
      repositoryMutations(root);

      await build(root, { failFast: true });

      expect(fs.readFileSync(output, 'utf-8')).toBe(bytes);
      expect(writeCount(output)).toBe(1);
      expect(tree(plugin)).toEqual(before);
      expect((await runValidate(root, { ci: true })).findings).toEqual([]);
    },
  );

  it.skipIf(process.platform !== 'linux').each([false, true])(
    'resolves root members with Unicode case folding (equal: %s)',
    async (equal) => {
      const gem = geminiPlugin('gem');
      const kir = kiroPlugin('kir');
      const first = 'skills/demo/ς.txt';
      const second = 'skills/demo/σ.txt';
      repo = synthRegistryRepo(
        [
          { ...gem, files: { ...gem.files, [first]: 'final sigma\n' } },
          {
            ...kir,
            files: { ...kir.files, [second]: equal ? 'final sigma\n' : 'ordinary sigma\n' },
          },
        ],
        WORKSPACE,
      );
      const root = repo.repoRoot;
      const dir = path.dirname(path.join(root, first));
      fs.mkdirSync(dir, { recursive: true });
      const marker = path.join(dir, 'marker.txt');
      fs.writeFileSync(marker, 'authored marker\n');
      filesystem.caseInsensitiveRoot = dir;
      const authored = tree(path.join(root, 'plugins'));
      const markerBefore = tree(marker);
      const mutations = repositoryMutations(root);
      if (!equal) {
        await expect(build(root)).rejects.toThrow(
          /root-artifact-collision.*ς\.txt.*plugin 'gem'.*plugin 'kir'/,
        );
        expect(mutations().filter((file) => !file.startsWith('dist/'))).toEqual([]);
      } else {
        await build(root, { failFast: true });
        const destinations = [first, second].map((file) => path.join(root, file));
        expect(destinations.map(writeCount)).toEqual([1, 0]);
        for (const dest of destinations)
          expect(fs.readFileSync(dest, 'utf-8')).toBe('final sigma\n');
        expect(fs.readdirSync(dir).sort()).toEqual(['marker.txt', 'σ.txt']);
        expect((await runValidate(root, { ci: true })).findings).toEqual([]);
      }
      expect(fs.readFileSync(marker, 'utf-8')).toBe('authored marker\n');
      expect(tree(marker)).toEqual(markerBefore);
      expect(tree(path.join(root, 'plugins'))).toEqual(authored);
    },
  );

  it('refuses author-owned root output', async () => {
    repo = synthRegistryRepo([geminiPlugin('gem')], WORKSPACE);
    const root = repo.repoRoot;
    const extension = path.join(root, 'gemini-extension.json');
    fs.writeFileSync(extension, '{"name":"author-owned"}\n');
    const bundle = path.join(root, 'dist', 'gemini', 'gem');
    fs.mkdirSync(bundle, { recursive: true });
    const existing = path.join(bundle, 'GEMINI.md');
    fs.writeFileSync(existing, 'previous bundle\n');
    const mutations = repositoryMutations(root);

    await expect(build(root, { failFast: true })).rejects.toThrow(
      /root-artifact-collision.*gemini-extension\.json.*not toolkit-generated/,
    );
    expect(mutations().filter((file) => !file.startsWith('dist/'))).toEqual([]);
    expect(fs.readFileSync(extension, 'utf-8')).toBe('{"name":"author-owned"}\n');
  });

  it.each(['.aipm', 'commands', 'dist'] as const)(
    'refuses a dangling output parent at %s before emitting workspace output',
    async (parent) => {
      repo = synthRegistryRepo([geminiPlugin('gem'), kiroPlugin('kir')], WORKSPACE);
      const root = repo.repoRoot;
      fs.symlinkSync('missing', path.join(root, parent), 'dir');
      const source = path.join(root, 'plugins', 'gem', 'GEMINI.md');
      const mutations = repositoryMutations(root);

      await expect(build(root, { failFast: true })).rejects.toThrow(
        `'${path.join(root, parent)}' is not a directory.`,
      );
      expect(mutations().filter((file) => !file.startsWith('dist/'))).toEqual([]);
      expect(fs.readFileSync(source, 'utf-8')).toBe('# gem\n');
    },
  );

  it('keeps build and config scratch outside a repository used as TMPDIR', async () => {
    const gem = geminiPlugin('gem');
    const kir = kiroPlugin('kir');
    const resource = 'skills/demo/member.txt';
    repo = synthRegistryRepo(
      [
        { ...gem, files: { ...gem.files, [resource]: 'Gemini member\n' } },
        { ...kir, files: { ...kir.files, [resource]: 'Kiro member\n' } },
      ],
      WORKSPACE,
    );
    const root = repo.repoRoot;
    const scratch = path.join(root, 'scratch');
    fs.mkdirSync(scratch);
    vi.stubEnv('TMPDIR', scratch);
    const before = tree(scratch);
    const mutations = repositoryMutations(root);
    await expect(build(root)).rejects.toThrow(
      /root-artifact-collision.*plugin 'gem'.*plugin 'kir'/,
    );
    expect(mutations().filter((file) => !file.startsWith('dist/'))).toEqual([]);
    expect(tree(scratch)).toEqual(before);
    expect(fs.readFileSync(path.join(root, 'plugins', 'gem', resource), 'utf-8')).toBe(
      'Gemini member\n',
    );
  });

  it('lists a pending bundle through a source symlink and protects the directory on rebuild', async () => {
    repo = synthRegistryRepo([geminiPlugin('gem'), kiroPlugin('kir')]);
    const root = repo.repoRoot;
    const plugins = path.join(root, 'plugins');
    fs.symlinkSync('../../dist/gemini', path.join(plugins, 'kir', 'steering'), 'dir');
    const authored = tree(plugins);
    repositoryMutations(root);
    await build(root, { failFast: true });
    const steering = path.join(root, 'dist', 'kiro', 'kir', 'steering', 'gem');
    for (const [rel, expected] of [
      ['GEMINI.md', '# gem\n'],
      ['gemini-extension.json', '{\n  "name": "gem",\n  "version": "0.0.1"\n}\n'],
      ['commands/hello.toml', 'description = "hi"\n'],
    ] as const) {
      const file = path.join(steering, rel);
      expect(fs.readFileSync(file, 'utf-8')).toBe(expected);
      expect(writeCount(file)).toBe(1);
    }
    expect(tree(plugins)).toEqual(authored);
    expect((await runValidate(root, { ci: true })).findings).toEqual([]);

    fs.writeFileSync(path.join(plugins, 'gem', 'GEMINI.md'), '# New context\n');
    const updated = tree(plugins);
    await expect(build(root, { failFast: true })).rejects.toThrow(
      `Cannot create output in '${path.join(root, 'dist/gemini')}': it belongs to plugin 'kir'.`,
    );
    expect(fs.readFileSync(path.join(plugins, 'kir/steering/gem/GEMINI.md'), 'utf-8')).toBe(
      '# gem\n',
    );
    expect(tree(plugins)).toEqual(updated);
  });

  it('plans hooks from the current earlier bundle and protects the linked input on rebuild', async () => {
    const gem = geminiPlugin('gem');
    const empty = 'schemaVersion: "0.1.0"\nhooks: {}\n';
    repo = synthRegistryRepo([
      { ...gem, files: { ...gem.files, 'skills/demo/hooks.yaml': empty } },
      {
        name: 'zed',
        targets: ['claude'],
        files: { '.claude-plugin/plugin.json': '{ "name": "zed", "version": "0.1.0" }' },
      },
    ]);
    const root = repo.repoRoot;
    const plugins = path.join(root, 'plugins');
    const authoredFile = path.join(plugins, 'gem', 'skills/demo/hooks.yaml');
    const hookDir = path.join(plugins, 'zed', 'hooks');
    fs.mkdirSync(hookDir);
    const inputLink = path.join(hookDir, 'claude.yaml');
    fs.symlinkSync('../../../dist/gemini/gem/skills/demo/hooks.yaml', inputLink, 'file');
    const gemBefore = tree(path.join(plugins, 'gem'));
    const linkBefore = tree(inputLink);
    const mutations = repositoryMutations(root);
    await expect(build(root, { failFast: true })).rejects.toThrow(
      '[zed] schema-invalid: hooks/hooks.json was generated from hooks/claude.yaml',
    );
    const output = path.join(hookDir, 'hooks.json');
    expect(fs.readFileSync(output, 'utf-8')).toBe(EMPTY_CLAUDE_HOOKS_JSON);
    expect(writeCount(output)).toBe(1);
    expect(fs.readFileSync(output + '.generated', 'utf-8')).toBe(
      '# Generated by @ai-plugin-marketplace/cli. Do not edit directly.\n' +
        '# Edit the source file listed in the sentinel and run `aipm build`.\n' +
        '# source: hooks/claude.yaml\n' +
        `# version: ${getGeneratorVersion()}\n`,
    );
    expect(
      mutations().filter((file) => file === 'plugins/zed/hooks/hooks.json.generated'),
    ).toHaveLength(1);
    expect(tree(path.join(plugins, 'gem'))).toEqual(gemBefore);
    expect(tree(inputLink)).toEqual(linkBefore);
    const { findings } = await runValidate(root, { ci: true });
    expect(findings.map(({ code }) => code)).toEqual(['schema-invalid']);
    expect(findings[0]?.message).toContain('hooks/hooks.json was generated from hooks/claude.yaml');

    fs.writeFileSync(
      authoredFile,
      'hooks:\n  PostToolUse:\n    - matcher: Bash\n      hooks:\n        - { type: command, command: echo rebuilt }\n',
    );
    const rebuildMutations = repositoryMutations(root);
    await expect(build(root, { failFast: true })).rejects.toThrow(
      `Cannot change '${path.join(root, 'dist/gemini/gem')}': it belongs to plugin 'zed'.`,
    );
    expect(fs.readFileSync(inputLink, 'utf-8')).toBe(empty);
    expect(fs.readFileSync(output, 'utf-8')).toBe(EMPTY_CLAUDE_HOOKS_JSON);
    expect(rebuildMutations()).toEqual([]);
  });

  it('refuses a source symlink whose target cannot be inventoried', async () => {
    const gem = geminiPlugin('gem');
    repo = synthRegistryRepo([gem]);
    const root = repo.repoRoot;
    const plugin = path.join(root, 'plugins', 'gem');
    const context = path.join(plugin, 'GEMINI.md');
    fs.rmSync(context);
    const inaccessible = path.join(root, 'private');
    fs.mkdirSync(inaccessible);
    fs.writeFileSync(path.join(inaccessible, 'context.md'), 'private context\n');
    fs.symlinkSync('../../private/context.md', context, 'file');
    const authored = tree(plugin);
    const privateBefore = tree(inaccessible);
    filesystem.unsearchableDirectory = inaccessible;
    const mutations = repositoryMutations(root);
    await expect(build(root, { failFast: true })).rejects.toThrow(
      `Cannot determine build output ownership at '${path.join(inaccessible, 'context.md')}': access denied.`,
    );
    expect(mutations()).toEqual([]);
    expect(fs.existsSync(path.join(root, 'dist'))).toBe(false);
    filesystem.unsearchableDirectory = '';
    expect(tree(plugin)).toEqual(authored);
    expect(tree(inaccessible)).toEqual(privateBefore);
  });

  it.skipIf(process.platform === 'win32').each([
    ['message/', false],
    ['message/.', false],
    ['../../dist/kiro/a/plugin.json/', true],
    ['../../dist/kiro/a/plugin.json/.', true],
  ] as const)('skips optional context linked to %s', async (target, staged) => {
    const gem = geminiPlugin('gem');
    repo = synthRegistryRepo(staged ? [kiroPlugin('a'), gem] : [gem]);
    const root = repo.repoRoot;
    const plugins = path.join(root, 'plugins');
    const plugin = path.join(plugins, 'gem');
    const context = path.join(plugin, 'GEMINI.md');
    fs.rmSync(context);
    fs.writeFileSync(path.join(plugin, 'message'), 'authored context\n');
    fs.symlinkSync(target, context, 'file');
    const authored = tree(plugins);
    repositoryMutations(root);

    const results = await build(root, { failFast: true });

    const bundle = path.join(root, 'dist', 'gemini', 'gem');
    const manifest = path.join(bundle, 'gemini-extension.json');
    const command = path.join(bundle, 'commands', 'hello.toml');
    const optional = path.join(bundle, 'GEMINI.md');
    expect([manifest, command, optional].map(writeCount)).toEqual([1, 1, 0]);
    expect(
      results
        .find(({ plugin: name }) => name === 'gem')
        ?.artifacts.map((file) => file.path)
        .sort(),
    ).toEqual([command, manifest]);
    expect(fs.readdirSync(bundle).sort()).toEqual(['commands', 'gemini-extension.json']);
    expect(fs.readFileSync(manifest, 'utf-8')).toBe(
      '{\n  "name": "gem",\n  "version": "0.0.1"\n}\n',
    );
    expect(fs.readFileSync(command, 'utf-8')).toBe('description = "hi"\n');
    expect((await runValidate(root, { ci: true })).findings).toEqual([]);
    expect(tree(plugins)).toEqual(authored);
  });

  it.each(['host directory', 'bundle entry', 'selected host'] as const)(
    'refuses an unlistable plugin container with a disjoint %s symlink',
    async (kind) => {
      repo = synthRegistryRepo([geminiPlugin('gem'), kiroPlugin('kir')]);
      const root = repo.repoRoot;
      const plugins = path.join(root, 'plugins');
      const unrelated = path.join(root, 'dist', 'kiro');
      const target = path.join(root, 'other');
      fs.mkdirSync(path.dirname(unrelated), { recursive: true });
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, 'kept.txt'), 'other host data\n');
      if (kind === 'host directory') {
        fs.symlinkSync('../other', unrelated, 'junction');
      } else {
        fs.mkdirSync(unrelated);
        fs.symlinkSync('../../other', path.join(unrelated, 'unrelated'), 'junction');
      }
      const selectedHost = path.join(root, 'dist', 'gemini');
      const selectedTarget = path.join(root, 'actual');
      if (kind === 'selected host') {
        fs.mkdirSync(selectedTarget);
        fs.symlinkSync('../actual', selectedHost, 'junction');
      }
      const selectedBefore = kind === 'selected host' ? tree(selectedHost) : undefined;
      try {
        const authored = tree(plugins);
        const unrelatedBefore = tree(unrelated);
        const targetBefore = tree(target);
        filesystem.unlistableDirectory = plugins;
        const mutations = repositoryMutations(root);
        const plugin = path.join(plugins, 'gem');
        const diagnostic = `Cannot determine build output ownership at '${plugins}': access denied.`;
        await expect(build(plugin, { failFast: true })).rejects.toThrow(diagnostic);
        await expect(runValidate(plugin, { ci: true })).rejects.toThrow(diagnostic);
        expect(mutations()).toEqual([]);
        filesystem.unlistableDirectory = '';
        expect(tree(plugins)).toEqual(authored);
        expect(tree(unrelated)).toEqual(unrelatedBefore);
        expect(tree(target)).toEqual(targetBefore);
        if (selectedBefore !== undefined) expect(tree(selectedHost)).toEqual(selectedBefore);
      } finally {
        filesystem.unlistableDirectory = '';
      }
    },
  );
});

describe('single-artifact-host — freshness', () => {
  let repo: SynthRegistryRepo | undefined;
  afterEach(() => {
    repo?.cleanup();
  });

  it('one plugin declaring both gemini AND kiro builds, then re-validates clean (sidecar dedupe)', async () => {
    // Regression: a skill shared by both bundles lands in the sidecar once (build dedupes via a
    // Set), but the freshness oracle collects it once per emitting host. Before the dedupe in
    // serializeRootManifest, the sidecar read as perpetually stale right after a build.
    repo = synthRegistryRepo([comboPlugin('combo')], WORKSPACE);
    await runBuild(repo.repoRoot);

    const result = await runValidate(repo.repoRoot, { ci: true });
    expect(result.findings.filter((f) => f.code === 'freshness')).toStrictEqual([]);
    expect(result.passed).toBe(true);
    // The shared skill is tracked exactly once.
    expect(readSidecarPaths(repo.repoRoot).filter((p) => p.endsWith('skill-x/SKILL.md'))).toEqual([
      'skills/skill-x/SKILL.md',
    ]);
  });

  it('a hand-edited generated root artifact is a HARD freshness finding under ci:true', async () => {
    repo = synthRegistryRepo([geminiPlugin('gem')], WORKSPACE);
    await runBuild(repo.repoRoot);

    // Hand-edit the generated root artifact — regeneration will diverge.
    fs.appendFileSync(path.join(repo.repoRoot, 'GEMINI.md'), 'tampered\n');

    const result = await runValidate(repo.repoRoot, { ci: true });
    const fresh = ofCode(result.findings, 'freshness');
    expect(fresh.length).toBeGreaterThanOrEqual(1);
    expect(fresh.every((f) => f.severity === 'hard')).toBe(true);
    expect(fresh.some((f) => f.message.includes('GEMINI.md'))).toBe(true);
    expect(result.passed).toBe(false);
  });

  it('rebuilding clears the freshness finding', async () => {
    repo = synthRegistryRepo([geminiPlugin('gem')], WORKSPACE);
    await runBuild(repo.repoRoot);
    fs.appendFileSync(path.join(repo.repoRoot, 'GEMINI.md'), ' ');
    const dirty = await runValidate(repo.repoRoot, { ci: true });
    expect(ofCode(dirty.findings, 'freshness').length).toBeGreaterThanOrEqual(1);

    await runBuild(repo.repoRoot); // regenerate (overwrites our own tracked file)
    const clean = await runValidate(repo.repoRoot, { ci: true });
    expect(ofCode(clean.findings, 'freshness')).toStrictEqual([]);
  });

  it('a missing generated root artifact is a freshness finding', async () => {
    repo = synthRegistryRepo([geminiPlugin('gem')], WORKSPACE);
    await runBuild(repo.repoRoot);
    fs.rmSync(path.join(repo.repoRoot, 'gemini-extension.json'));

    const result = await runValidate(repo.repoRoot, { ci: true });
    const fresh = ofCode(result.findings, 'freshness');
    expect(fresh.some((f) => f.message.includes('missing'))).toBe(true);
    expect(result.passed).toBe(false);
  });

  it('a hand-edited sidecar manifest is a freshness finding', async () => {
    repo = synthRegistryRepo([geminiPlugin('gem')], WORKSPACE);
    await runBuild(repo.repoRoot);
    fs.appendFileSync(path.join(repo.repoRoot, ...SIDECAR_REL), ' ');

    const result = await runValidate(repo.repoRoot, { ci: true });
    const fresh = ofCode(result.findings, 'freshness');
    expect(fresh.some((f) => f.message.includes('generated-root.json'))).toBe(true);
  });
});

describe('single-artifact-host — orphan removal', () => {
  let repo: SynthRegistryRepo | undefined;
  afterEach(() => {
    repo?.cleanup();
  });

  it('dropping the gemini plugin removes the previously-generated root paths on rebuild', async () => {
    // First build with a gemini declarer → root artifacts + sidecar written.
    repo = synthRegistryRepo([geminiPlugin('gem')], WORKSPACE);
    await runBuild(repo.repoRoot);
    expect(exists(repo.repoRoot, 'gemini-extension.json')).toBe(true);
    const before = readSidecarPaths(repo.repoRoot);
    expect(before.length).toBeGreaterThan(0);

    // Drop the only gemini declarer (remove the plugin dir) and rebuild.
    fs.rmSync(path.join(repo.repoRoot, 'plugins', 'gem'), { recursive: true });
    await runBuild(repo.repoRoot);

    // Orphan removal deletes the previously-tracked root paths; sidecar is now empty.
    expect(exists(repo.repoRoot, 'gemini-extension.json')).toBe(false);
    expect(exists(repo.repoRoot, 'GEMINI.md')).toBe(false);
    expect(exists(repo.repoRoot, 'commands', 'hello.toml')).toBe(false);
    expect(readSidecarPaths(repo.repoRoot)).toStrictEqual([]);
  });

  it('adding a second gemini plugin disables emission via the N=1 gate and orphans the prior root output', async () => {
    repo = synthRegistryRepo([geminiPlugin('gem')], WORKSPACE);
    await runBuild(repo.repoRoot);
    expect(exists(repo.repoRoot, 'gemini-extension.json')).toBe(true);

    // Add a SECOND gemini declarer → N>1 gate suppresses emission; the prior root output is orphaned.
    const second = path.join(repo.repoRoot, 'plugins', 'beta');
    fs.mkdirSync(second, { recursive: true });
    fs.writeFileSync(
      path.join(second, 'aipm.config.ts'),
      `import { defineConfig } from '@ai-plugin-marketplace/core';\nexport default defineConfig({ version: '0.1.0', targets: ['gemini'] });\n`,
      'utf-8',
    );
    fs.writeFileSync(
      path.join(second, 'gemini-extension.json'),
      `{\n  "name": "beta",\n  "version": "0.0.1"\n}\n`,
      'utf-8',
    );

    await runBuild(repo.repoRoot);

    // Gate suppressed emission AND orphan removal cleaned up the prior gem output.
    expect(exists(repo.repoRoot, 'gemini-extension.json')).toBe(false);
    expect(readSidecarPaths(repo.repoRoot)).toStrictEqual([]);
  });

  it('validate flags a stale orphaned root artifact when not rebuilt', async () => {
    repo = synthRegistryRepo([geminiPlugin('gem')], WORKSPACE);
    await runBuild(repo.repoRoot);

    // Drop the declarer but DO NOT rebuild — the generated root files + sidecar still sit on disk.
    fs.rmSync(path.join(repo.repoRoot, 'plugins', 'gem'), { recursive: true });

    const result = await runValidate(repo.repoRoot, { ci: true });
    const fresh = ofCode(result.findings, 'freshness');
    // The previously-tracked, now-unexpected files are flagged as stale orphans.
    expect(fresh.some((f) => f.message.includes('gemini-extension.json'))).toBe(true);
    expect(result.passed).toBe(false);
  });
});

describe('single-artifact-host — no-clobber safety', () => {
  let repo: SynthRegistryRepo | undefined;
  afterEach(() => {
    repo?.cleanup();
  });

  it('leaves unrelated root files (README.md, package.json, src/) untouched after a build', async () => {
    repo = synthRegistryRepo([geminiPlugin('gem'), kiroPlugin('kir')], WORKSPACE);

    // Plant unrelated repo-root content the toolkit must never touch.
    const readme = '# My Repo\n';
    const pkg = '{\n  "name": "my-repo"\n}\n';
    const srcFile = 'export const x = 1;\n';
    fs.writeFileSync(path.join(repo.repoRoot, 'README.md'), readme, 'utf-8');
    fs.writeFileSync(path.join(repo.repoRoot, 'package.json'), pkg, 'utf-8');
    fs.mkdirSync(path.join(repo.repoRoot, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo.repoRoot, 'src', 'index.ts'), srcFile, 'utf-8');

    await runBuild(repo.repoRoot);

    // Unrelated files are byte-for-byte intact.
    expect(fs.readFileSync(path.join(repo.repoRoot, 'README.md'), 'utf-8')).toBe(readme);
    expect(fs.readFileSync(path.join(repo.repoRoot, 'package.json'), 'utf-8')).toBe(pkg);
    expect(fs.readFileSync(path.join(repo.repoRoot, 'src', 'index.ts'), 'utf-8')).toBe(srcFile);
    expect(fs.existsSync(path.join(repo.repoRoot, 'src'))).toBe(true);
  });
});

describe('single-artifact-host — backward compat (workspace absent)', () => {
  let repo: SynthRegistryRepo | undefined;
  afterEach(() => {
    repo?.cleanup();
  });

  it('emits NO root artifacts and NO sidecar when no aipm.workspace.ts is present', async () => {
    repo = synthRegistryRepo([geminiPlugin('gem'), kiroPlugin('kir')]); // no workspace
    await runBuild(repo.repoRoot);

    expect(exists(repo.repoRoot, 'gemini-extension.json')).toBe(false);
    expect(exists(repo.repoRoot, 'plugin.json')).toBe(false);
    expect(exists(repo.repoRoot, ...SIDECAR_REL)).toBe(false);
  });

  it('emits no single-artifact-host finding even when two plugins declare the same host (no workspace)', async () => {
    repo = synthRegistryRepo([geminiPlugin('alpha'), geminiPlugin('beta')]); // no workspace
    const result = await runValidate(repo.repoRoot, { ci: true });
    expect(ofCode(result.findings, 'single-artifact-host')).toStrictEqual([]);
    expect(ofCode(result.findings, 'root-artifact-collision')).toStrictEqual([]);
  });
});
