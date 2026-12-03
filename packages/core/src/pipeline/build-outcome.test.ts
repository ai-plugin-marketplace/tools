import {
  isNormalizerError,
  isObservingRepositoryReader,
  isRepositoryReadError,
  observeRepositoryIo,
  repositoryInvocation,
} from './repository-fs.js';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

import ts from 'typescript';
import { afterEach, expect, it, vi } from 'vitest';

import { build, buildWithOutcome, validate } from '../index.js';
import {
  synthRegistryRepo,
  type SynthRegistryPlugin,
  type SynthRegistryRepo,
} from '../test-support/synth-plugin.js';
import * as validator from './validate.js';

let repo: SynthRegistryRepo | undefined;
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  vi.unstubAllEnvs();
  repo?.cleanup();
});

it('keeps the public FindingCode exhaustive for existing TypeScript consumers', () => {
  const file = path.join(import.meta.dirname, 'consumer.ts');
  const options: ts.CompilerOptions = {
    module: ts.ModuleKind.NodeNext,
    noEmit: true,
    strict: true,
    skipLibCheck: true,
  };
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreateNewSourceFile) => {
    if (fileName !== file) {
      return getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
    }
    return ts.createSourceFile(
      fileName,
      `import type { Finding, FindingCode, ValidationResult } from '../index.js';
      const codes: Record<FindingCode, true> = {
        'envelope-invalid': true,
        'repo-config-invalid': true,
        'envelope-adherence': true,
        'schema-invalid': true,
        'name-consistency': true,
        'version-consistency': true,
        'mcp-key-sync': true,
        'marketplace-registration': true,
        'freshness': true,
        'single-artifact-host': true,
        'root-artifact-collision': true,
        'default-marketplace-name': true,
        'frontmatter-invalid': true,
        'metadata-dir-isolation': true,
        'open-plugins-conformance': true,
        'unpublished-skill-installable': true,
        'skill-audience-invalid': true,
        'skill-audience-omitted': true,
        'skill-audience-widened': true,
        'skill-audience-reduced': true,
        'skill-audience-unenforced': true,
        'skill-audience-conflict': true,
        'skill-name-duplicate': true,
        'skill-location-unsupported': true,
        'source-unreadable': true,
        'skill-audience-prefix-invalid': true,
        'native-form-refuted': true,
        'projection-not-implemented': true,
        'skill-frontmatter-removed': true,
        'skill-frontmatter-unenforced': true,
        'skill-frontmatter-unrecorded': true,
      };
      export function read(result: ValidationResult, finding: Finding): boolean {
        return result.findings.every((entry) => codes[entry.code]) && codes[finding.code];
      }`,
      languageVersion,
    );
  };

  const program = ts.createProgram([file], options, host);
  const consumer = program.getSourceFile(file);
  expect(consumer).toBeDefined();
  const messages = program
    .getSemanticDiagnostics(consumer)
    .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
  expect(messages).toEqual([]);
});

it.each(['', 'true'])('reports a failed freshness directory creation with CI=%j', async (ci) => {
  vi.stubEnv('CI', ci);
  repo = synthRegistryRepo([
    {
      name: 'gem',
      targets: ['gemini'],
      files: {
        'gemini-extension.json': '{"name":"gem","version":"0.0.1"}',
        'GEMINI.md': '# Gemini\n',
      },
    },
  ]);
  const failure = Object.assign(new Error('Cannot create a freshness directory'), {
    code: 'EACCES',
    errno: -13,
    syscall: 'mkdtemp',
  });
  const mkdtempSync = fs.mkdtempSync;
  const makeTempDir = vi.spyOn(fs, 'mkdtempSync').mockImplementation((prefix, options) => {
    if (prefix.endsWith('aipm-freshness-')) throw failure;
    return mkdtempSync(prefix, options);
  });
  syncBuiltinESMExports();

  const results = await build(repo.repoRoot, { failFast: true });
  expect(results.map(({ plugin }) => plugin)).toEqual(['gem']);
  expect(makeTempDir.mock.calls.some(([prefix]) => prefix.endsWith('aipm-freshness-'))).toBe(false);
  await expect(validate(repo.repoRoot)).rejects.toBe(failure);
  const outcome = await buildWithOutcome(repo.repoRoot, { failFast: false });
  expect(outcome.results).toMatchObject(
    results.map(({ plugin, pluginDir, artifacts }) => ({ plugin, pluginDir, artifacts })),
  );
  expect(outcome.validation).toStrictEqual({
    passed: false,
    findings: [
      {
        code: 'freshness-io',
        severity: 'hard',
        message: `Cannot create a freshness directory ('${path.join(os.tmpdir(), 'aipm-freshness-')}')`,
      },
    ],
  });
  const failFast = await buildWithOutcome(repo.repoRoot, { failFast: true });
  expect(failFast.results).toMatchObject(
    results.map(({ plugin, pluginDir, artifacts }) => ({ plugin, pluginDir, artifacts })),
  );
  expect(failFast.validation).toStrictEqual(outcome.validation);
});

it.each([false, true])(
  'reports a failed freshness directory cleanup with failFast=%j',
  async (failFast) => {
    repo = geminiRepo();
    const { repoRoot } = repo;
    const tempDir = path.join(repoRoot, 'aipm-freshness-demo');
    const { mkdtempSync, rmSync } = fs;
    vi.spyOn(fs, 'mkdtempSync').mockImplementation((prefix, options) => {
      if (!prefix.endsWith('aipm-freshness-')) return mkdtempSync(prefix, options);
      fs.mkdirSync(tempDir);
      return tempDir;
    });
    const failure = Object.assign(new Error('Cannot remove a freshness directory'), {
      code: 'EACCES',
      syscall: 'rm',
    });
    vi.spyOn(fs, 'rmSync').mockImplementation((file, options) => {
      if (file === tempDir && fs.existsSync(path.join(tempDir, 'gemini-extension.json'))) {
        throw failure;
      }
      rmSync(file, options);
    });
    syncBuiltinESMExports();

    const { results, validation } = await buildWithOutcome(repoRoot, { failFast });
    expect(results.map(({ plugin, artifacts }) => ({ plugin, artifacts }))).toStrictEqual([
      {
        plugin: 'gem',
        artifacts: ['GEMINI.md', 'commands/check.toml', 'gemini-extension.json'].map((file) => ({
          target: 'gemini',
          source: 'gem',
          path: path.join(repoRoot, 'dist/gemini/gem', file),
        })),
      },
    ]);
    expect(validation).toStrictEqual({
      passed: false,
      findings: [
        {
          code: 'freshness-io',
          severity: 'hard',
          message: `Cannot remove a freshness directory ('${tempDir}')`,
        },
      ],
    });
  },
);

it('reports a standalone validation failure without a filesystem path at the build target', async () => {
  repo = synthRegistryRepo([
    {
      name: 'demo',
      targets: ['gemini'],
      files: {
        'gemini-extension.json': '{"name":"demo","version":"0.0.1"}',
      },
    },
  ]);
  vi.spyOn(validator, 'runValidateWithReader').mockRejectedValueOnce(
    new Error('Validation interrupted'),
  );

  const { results, validation } = await buildWithOutcome(repo.repoRoot, { failFast: true });
  expect(results.map(({ plugin }) => plugin)).toEqual(['demo']);
  expect(validation).toStrictEqual({
    passed: false,
    findings: [
      {
        code: 'freshness-io',
        severity: 'hard',
        message: `Validation interrupted ('${repo.repoRoot}')`,
      },
    ],
  });
});

it.each(['compare', 'regenerate'])(
  'handles a repo-root %s failure during freshness validation',
  async (phase) => {
    repo = synthRegistryRepo(
      [
        {
          name: 'gem',
          targets: ['gemini'],
          files: {
            'gemini-extension.json': '{"name":"gem","version":"0.0.1"}',
            'GEMINI.md': '# Gemini\n',
          },
        },
        ...['kiro-one', 'kiro-two'].map((name) => ({
          name,
          targets: ['kiro'] as const,
          files: {
            'POWER.md': `---\nname: ${name}\ndescription: ${name} power\nversion: 0.0.1\n---\n# ${name}\n`,
          },
        })),
      ],
      { name: 'workspace' },
    );
    const failureSummary =
      'Build produced 1 hard validation finding(s):\n  [?] single-artifact-host:';
    await expect(build(repo.repoRoot, { failFast: true })).rejects.toThrow(failureSummary);
    const rootContext = path.join(repo.repoRoot, 'GEMINI.md');
    const failure = Object.assign(new Error('Cannot check the repo-root Gemini artifacts'), {
      code: 'EACCES',
      errno: -13,
      syscall: phase === 'compare' ? 'open' : 'mkdtemp',
    });
    if (phase === 'compare') {
      const readFileSync = fs.readFileSync;
      vi.spyOn(fs, 'readFileSync').mockImplementation((file, options) => {
        if (file === rootContext) throw failure;
        return readFileSync(file, options);
      });
    } else {
      const mkdtempSync = fs.mkdtempSync;
      let rootAttempts = 0;
      vi.spyOn(fs, 'mkdtempSync').mockImplementation((prefix, options) => {
        if (prefix.endsWith('aipm-root-gemini-') && ++rootAttempts % 3 === 0) throw failure;
        return mkdtempSync(prefix, options);
      });
    }
    syncBuiltinESMExports();

    if (phase === 'regenerate') {
      const { results, validation } = await buildWithOutcome(repo.repoRoot);
      expect(results.map(({ plugin }) => plugin)).toEqual(['gem', 'kiro-one', 'kiro-two']);
      expect(validation.passed).toBe(false);
      expect(validation.findings).toContainEqual({
        code: 'freshness-io',
        severity: 'hard',
        message: `${failure.message} ('${path.join(os.tmpdir(), 'aipm-root-gemini-')}')`,
      });
      return;
    }

    const { results, validation } = await buildWithOutcome(repo.repoRoot);

    expect(results).toHaveLength(3);
    expect(validation.passed).toBe(false);
    expect(validation.findings).toContainEqual({
      code: 'freshness-io',
      severity: 'hard',
      message: `${failure.message} ('${rootContext}')`,
    });
    await expect(buildWithOutcome(repo.repoRoot, { failFast: true })).rejects.toThrow(
      failureSummary,
    );
  },
);

it('reports a failed Kiro freshness directory creation in a multi-target plugin', async () => {
  vi.stubEnv('CI', '');
  repo = synthRegistryRepo([
    {
      name: 'dual',
      targets: ['gemini', 'kiro'],
      files: {
        'gemini-extension.json': '{"name":"dual","version":"0.0.1"}',
        'GEMINI.md': '# Gemini\n',
        'POWER.md': '---\nname: dual\ndescription: Dual power\nversion: 0.0.1\n---\n# Dual\n',
      },
    },
  ]);
  const failure = Object.assign(new Error('Cannot create the Kiro freshness directory'), {
    code: 'EACCES',
    errno: -13,
    syscall: 'mkdtemp',
  });
  const mkdtempSync = fs.mkdtempSync;
  let bundleAttempts = 0;
  vi.spyOn(fs, 'mkdtempSync').mockImplementation((prefix, options) => {
    if (prefix.endsWith('aipm-freshness-') && ++bundleAttempts === 2) throw failure;
    return mkdtempSync(prefix, options);
  });
  syncBuiltinESMExports();

  const { results, validation } = await buildWithOutcome(repo.repoRoot, { failFast: false });
  expect(results.map(({ plugin }) => plugin)).toEqual(['dual']);
  expect(validation).toStrictEqual({
    passed: false,
    findings: [
      {
        code: 'freshness-io',
        severity: 'hard',
        message: `Cannot create the Kiro freshness directory ('${path.join(os.tmpdir(), 'aipm-freshness-')}')`,
      },
    ],
  });
  bundleAttempts = 0;
  const failFast = await buildWithOutcome(repo.repoRoot, { failFast: true });
  expect(failFast.results).toMatchObject(
    results.map(({ plugin, pluginDir, artifacts }) => ({ plugin, pluginDir, artifacts })),
  );
  expect(failFast.validation).toStrictEqual(validation);
});

it.each([
  ['build', build, false],
  ['buildWithOutcome', buildWithOutcome, true],
])('passes the build reader to validation from %s', async (_name, buildPlugin, observing) => {
  repo = synthRegistryRepo([
    {
      name: 'skills',
      targets: ['vercel'],
      files: {
        'skills/example/SKILL.md':
          '---\nname: example\ndescription: Example skill\n---\n# Example\n',
      },
    },
  ]);
  const validateAfterBuild = vi.spyOn(validator, 'runValidationPhase');
  const validateStandalone = vi.spyOn(validator, 'runValidateWithReader');

  await buildPlugin(repo.repoRoot);

  expect(validateAfterBuild).toHaveBeenCalledTimes(1);
  expect(validateStandalone).toHaveBeenCalledTimes(observing ? 1 : 0);
  const afterBuild = validateAfterBuild.mock.calls[0]?.[1];
  if (afterBuild === undefined) throw new Error('Expected post-build validation');
  expect(isObservingRepositoryReader(afterBuild)).toBe(observing);
  if (observing) {
    const standalone = validateStandalone.mock.calls[0]?.[1];
    if (standalone === undefined) throw new Error('Expected standalone validation');
    expect(repositoryInvocation(afterBuild)).not.toBe(repositoryInvocation(standalone));
    const error = new Error('Config read failed');
    afterBuild.recordConfigError(repo.repoRoot, error);
    expect(isRepositoryReadError(standalone, error)).toBe(true);
  }
});

it('keeps a wrapped callback error attributed to its repository read', () => {
  const { fs: reader, findings } = observeRepositoryIo();
  const sidecar = path.resolve('hooks/hooks.json.generated');
  const cause = Object.assign(new Error('Cannot read hooks sidecar'), { code: 'EACCES' });
  const wrapped = new Error('Cannot check hooks ownership', { cause });
  vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
    throw cause;
  });
  syncBuiltinESMExports();

  expect(() => {
    reader.runNormalizer(path.dirname(sidecar), () => {
      try {
        reader.readFileSync(sidecar, 'utf-8');
      } catch {
        throw wrapped;
      }
    });
  }).toThrow(wrapped);
  expect(isRepositoryReadError(reader, wrapped)).toBe(true);
  expect(isNormalizerError(reader, wrapped)).toBe(false);
  expect(findings()).toStrictEqual([
    {
      severity: 'hard',
      code: 'freshness-io',
      message: `Cannot read hooks sidecar ('${sidecar}')`,
    },
  ]);
});

function geminiRepo(workspace?: { name: string }): SynthRegistryRepo {
  return synthRegistryRepo(
    [
      {
        name: 'gem',
        targets: ['gemini'],
        files: {
          'gemini-extension.json': '{"name":"gem","version":"0.0.1"}',
          'GEMINI.md': '# Gemini\n',
          'commands/check.toml': 'prompt = "check"\n',
        },
      },
    ],
    workspace,
  );
}

it.each(['oracle', 'sidecar'])(
  'uses legacy root validation when the Gemini %s cannot be read',
  async (source) => {
    repo = geminiRepo({ name: 'workspace' });
    const root = repo.repoRoot;
    const authorContext = path.join(root, 'GEMINI.md');
    const manifest = path.join(root, '.aipm', 'generated-root.json');
    fs.mkdirSync(path.dirname(manifest), { recursive: true });
    fs.writeFileSync(manifest, '{"version":1,"paths":[]}\n');
    fs.writeFileSync(authorContext, '# Author-owned\n');
    const failure = Object.assign(new Error('Cannot check Gemini root freshness'), {
      code: 'EACCES',
      errno: -13,
      syscall: source === 'oracle' ? 'mkdtemp' : 'open',
    });
    let rootAttempts = 0;
    const mkdtempSync = fs.mkdtempSync;
    vi.spyOn(fs, 'mkdtempSync').mockImplementation((prefix, options) => {
      if (prefix.endsWith('aipm-root-gemini-') && ++rootAttempts % 3 === 0 && source === 'oracle') {
        throw failure;
      }
      return mkdtempSync(prefix, options);
    });
    const readFileSync = fs.readFileSync;
    vi.spyOn(fs, 'readFileSync').mockImplementation((file, options) => {
      if (file === manifest && rootAttempts > 0 && rootAttempts % 2 === 0 && source === 'sidecar') {
        throw failure;
      }
      return readFileSync(file, options);
    });
    syncBuiltinESMExports();

    if (source === 'oracle') {
      const { validation } = await buildWithOutcome(root);
      expect(validation.passed).toBe(false);
      expect(validation.findings).toContainEqual({
        code: 'freshness-io',
        severity: 'hard',
        message: `Cannot check Gemini root freshness ('${path.join(os.tmpdir(), 'aipm-root-gemini-')}')`,
      });
    } else {
      const { validation } = await buildWithOutcome(root);
      expect(validation.passed).toBe(false);
      expect(validation.findings.map(({ code }) => code)).toEqual([
        'root-artifact-collision',
        'freshness-io',
      ]);
      expect(validation.findings[1]?.message).toBe(`${failure.message} ('${manifest}')`);
    }
    rootAttempts = 0;
    await expect(buildWithOutcome(root, { failFast: true })).rejects.toThrow(
      'root-artifact-collision',
    );
    expect(readFileSync(authorContext, 'utf-8')).toBe('# Author-owned\n');
  },
);

it.skipIf(process.platform === 'win32')('reports a looping bundle symlink as missing', async () => {
  vi.stubEnv('CI', '');
  repo = geminiRepo();
  const root = repo.repoRoot;
  const bundle = path.join(root, 'dist', 'gemini', 'gem');
  const mkdtempSync = fs.mkdtempSync;
  vi.spyOn(fs, 'mkdtempSync').mockImplementation((prefix, options) => {
    if (prefix.endsWith('aipm-freshness-') && !fs.lstatSync(bundle).isSymbolicLink()) {
      fs.rmSync(bundle, { recursive: true });
      fs.symlinkSync(path.basename(bundle), bundle);
    }
    return mkdtempSync(prefix, options);
  });
  syncBuiltinESMExports();

  const { validation } = await buildWithOutcome(root);
  const legacy = await validate(root);
  expect(validation).toEqual({
    passed: false,
    findings: [
      ...legacy.findings,
      ...[
        bundle,
        ...['GEMINI.md', 'commands/check.toml', 'gemini-extension.json'].map((file) =>
          path.join(bundle, file),
        ),
      ].map((file) => ({
        code: 'freshness-io',
        severity: 'hard',
        message: `ELOOP: too many symbolic links encountered, stat '${file}' ('${file}')`,
      })),
    ],
  });
  expect(legacy.passed).toBe(true);
  expect(legacy.findings).toHaveLength(3);
  expect(
    legacy.findings.every(
      (finding) => finding.code === 'freshness' && finding.message.includes('is missing'),
    ),
  ).toBe(true);
});

it('reports a failed generated-file read during bundle comparison', async () => {
  vi.stubEnv('CI', '');
  repo = geminiRepo();
  const bundle = path.join(repo.repoRoot, 'dist', 'gemini', 'gem');
  const failure = Object.assign(new Error('Cannot read the generated command'), {
    code: 'EACCES',
    errno: -13,
    syscall: 'open',
  });
  const readFileSync = fs.readFileSync;
  vi.spyOn(fs, 'readFileSync').mockImplementation((file, options) => {
    if (file === path.join(bundle, 'commands', 'check.toml')) throw failure;
    if (
      file === path.join(bundle, 'GEMINI.md') ||
      file === path.join(bundle, 'gemini-extension.json')
    ) {
      return Buffer.from('stale bytes');
    }
    return readFileSync(file, options);
  });
  syncBuiltinESMExports();

  const { validation } = await buildWithOutcome(repo.repoRoot);
  expect(validation.passed).toBe(false);
  expect(validation.findings).toContainEqual({
    code: 'freshness-io',
    severity: 'hard',
    message: `${failure.message} ('${path.join(bundle, 'commands', 'check.toml')}')`,
  });
  await expect(validate(repo.repoRoot)).rejects.toBe(failure);
});

it.skipIf(process.platform === 'win32')(
  'checks plugins when the workspace config becomes absent',
  async () => {
    repo = geminiRepo({ name: 'workspace' });
    const root = repo.repoRoot;
    const workspace = path.join(root, 'aipm.workspace.ts');
    fs.writeFileSync(path.join(root, 'GEMINI.md'), '# Author-owned\n');
    const plugin = path.join(root, 'plugins', 'gem');
    const manifest = path.join(root, '.aipm', 'generated-root.json');
    fs.mkdirSync(path.dirname(manifest), { recursive: true });
    fs.writeFileSync(manifest, '{"version":1,"paths":[]}\n');
    const writeFileSync = fs.writeFileSync;
    vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
      writeFileSync(file, data, options);
      if (file === manifest) {
        fs.rmSync(workspace);
        fs.symlinkSync(path.basename(workspace), workspace);
        writeFileSync(path.join(plugin, 'commands', 'broken.md'), '---\na: [\n---\n');
      }
    });
    syncBuiltinESMExports();

    const { validation } = await buildWithOutcome(root);
    expect(validation.passed).toBe(false);
    expect(validation.findings).toEqual([
      expect.objectContaining({ code: 'frontmatter-invalid', severity: 'hard', plugin: 'gem' }),
      {
        code: 'freshness-io',
        severity: 'hard',
        message: `ELOOP: too many symbolic links encountered, stat '${workspace}' ('${workspace}')`,
      },
    ]);
    fs.rmSync(workspace);
    writeFileSync(workspace, "export default { marketplace: { name: 'workspace' } };\n");
    await expect(buildWithOutcome(root, { failFast: true })).rejects.toThrow('frontmatter-invalid');
  },
);

it.each([false, true])(
  'detects root collisions introduced after generation (failFast: %s)',
  async (failFast) => {
    vi.stubEnv('CI', '');
    repo = geminiRepo({ name: 'workspace' });
    const root = repo.repoRoot;
    const context = path.join(root, 'GEMINI.md');
    fs.writeFileSync(context, '# Author-owned\n');
    const source = path.join(root, 'plugins', 'gem', 'GEMINI.md');
    fs.rmSync(source);
    const mkdtempSync = fs.mkdtempSync;
    let rootAttempts = 0;
    vi.spyOn(fs, 'mkdtempSync').mockImplementation((prefix, options) => {
      if (prefix.endsWith('aipm-root-gemini-') && ++rootAttempts === 2) {
        fs.writeFileSync(source, '# New plugin source\n');
      }
      return mkdtempSync(prefix, options);
    });
    syncBuiltinESMExports();

    const outcome = buildWithOutcome(root, { failFast });
    if (failFast) {
      await expect(outcome).rejects.toThrow(/root-artifact-collision:.*'GEMINI.md'/);
    } else {
      const { validation } = await outcome;
      expect(validation.passed).toBe(false);
      const finding = validation.findings.find(({ code }) => code === 'root-artifact-collision');
      expect(finding?.severity).toBe('hard');
      expect(finding?.message).toContain("'GEMINI.md' already exists");
    }
    expect(fs.readFileSync(context, 'utf-8')).toBe('# Author-owned\n');
  },
);

it.each(['read', 'lookup', 'scan'])(
  'reports incomplete frontmatter checks after a %s failure and keeps checking siblings',
  async (operation) => {
    repo = synthRegistryRepo([
      {
        name: 'skills',
        targets: ['vercel'],
        files: {
          'skills/example/SKILL.md':
            '---\nname: example\ndescription: Example skill\n---\n# Example\n',
          'commands/test.md': '---\na: [\n---\n',
        },
      },
    ]);
    const plugin = path.join(repo.repoRoot, 'plugins', 'skills');
    const dir = path.join(plugin, 'commands');
    const command = path.join(dir, 'test.md');
    const failure = Object.assign(new Error('Cannot check command frontmatter'), {
      code: 'EACCES',
    });
    const readFileSync = fs.readFileSync;
    const readdirSync = fs.readdirSync;
    const existsSync = fs.existsSync;
    vi.spyOn(fs, 'readFileSync').mockImplementation((file, options) => {
      if (file === command && operation === 'read') throw failure;
      return readFileSync(file, options);
    });
    vi.spyOn(fs, 'readdirSync').mockImplementation((file, options) => {
      if (file === dir && operation === 'scan') throw failure;
      return readdirSync(file, options);
    });
    vi.spyOn(fs, 'existsSync').mockImplementation((file) => {
      if (file === dir && operation === 'lookup') throw failure;
      return existsSync(file);
    });
    syncBuiltinESMExports();
    if (operation === 'lookup') {
      Object.freeze(failure);
      await expect(build(plugin)).rejects.toBe(failure);
      const rejection = buildWithOutcome(plugin, { failFast: true });
      await expect(rejection).rejects.toBe(failure);
      await expect(rejection).rejects.not.toHaveProperty('findings');
      return;
    }
    expect(await validate(plugin)).toEqual({ passed: true, findings: [] });

    const ioFinding = {
      code: 'freshness-io',
      severity: 'hard',
      message: `${failure.message} ('${operation === 'read' ? command : dir}')`,
    };
    const { validation } = await buildWithOutcome(plugin);
    expect(validation).toEqual({
      passed: false,
      findings: [ioFinding],
    });
    expect((await buildWithOutcome(plugin, { failFast: true })).validation).toEqual(validation);

    const agent = path.join(plugin, 'agents', 'broken.md');
    fs.mkdirSync(path.dirname(agent));
    fs.writeFileSync(agent, '---\na: [\n---\n');
    const incomplete = await buildWithOutcome(plugin);
    const after = await validate(plugin);
    expect(incomplete.validation.findings).toEqual([after.findings[0], ioFinding]);
    expect(after.findings[0]?.message).toContain(path.join('agents', 'broken.md'));
  },
);

it('reports a failed generated-directory enumeration during bundle comparison', async () => {
  vi.stubEnv('CI', '');
  repo = geminiRepo();
  const root = repo.repoRoot;
  const bundle = path.join(root, 'dist', 'gemini', 'gem');
  const commands = path.join(bundle, 'commands');
  const failure = Object.assign(new Error('Cannot scan the generated commands'), {
    code: 'EACCES',
  });
  const mkdtempSync = fs.mkdtempSync;
  let checking = false;
  vi.spyOn(fs, 'mkdtempSync').mockImplementation((prefix, options) => {
    if (prefix.endsWith('aipm-freshness-')) {
      checking = true;
      fs.writeFileSync(path.join(bundle, 'GEMINI.md'), '# Stale\n');
    }
    return mkdtempSync(prefix, options);
  });
  const readdirSync = fs.readdirSync;
  vi.spyOn(fs, 'readdirSync').mockImplementation((file, options) => {
    if (checking && file === commands) throw failure;
    return readdirSync(file, options);
  });
  syncBuiltinESMExports();

  const { validation } = await buildWithOutcome(root);
  expect(validation).toEqual({
    passed: false,
    findings: [
      {
        code: 'freshness-io',
        severity: 'hard',
        message: `${failure.message} ('${commands}')`,
      },
    ],
  });
  await expect(validate(root)).rejects.toBe(failure);
});

it('returns completed results after a post-build discovery failure', async () => {
  repo = geminiRepo();
  const plugins = path.join(repo.repoRoot, 'plugins');
  const failure = Object.assign(new Error('Cannot enumerate the plugins directory'), {
    code: 'EACCES',
  });
  const readdirSync = fs.readdirSync;
  let scans = 0;
  vi.spyOn(fs, 'readdirSync').mockImplementation((file, options) => {
    if (file === plugins && ++scans === 2) throw failure;
    return readdirSync(file, options);
  });
  syncBuiltinESMExports();

  const { results, validation } = await buildWithOutcome(repo.repoRoot);
  expect(results.map(({ plugin }) => plugin)).toStrictEqual(['gem']);
  expect(validation).toStrictEqual({
    passed: false,
    findings: [
      {
        code: 'freshness-io',
        severity: 'hard',
        message: `Cannot enumerate the plugins directory ('${plugins}')`,
      },
    ],
  });
  expect(scans).toBe(2);
});

it('uses legacy collision handling when the root ownership sidecar cannot be read', async () => {
  vi.stubEnv('CI', '');
  repo = geminiRepo({ name: 'workspace' });
  const root = repo.repoRoot;
  await build(root);
  const manifest = path.join(root, '.aipm', 'generated-root.json');
  fs.writeFileSync(path.join(root, 'plugins', 'gem', 'GEMINI.md'), '# Updated source\n');
  const failure = Object.assign(new Error('Cannot read the ownership sidecar'), { code: 'EACCES' });
  const readFileSync = fs.readFileSync;
  let reads = 0;
  vi.spyOn(fs, 'readFileSync').mockImplementation((file, options) => {
    if (file === manifest && ++reads === 1) throw failure;
    return readFileSync(file, options);
  });
  syncBuiltinESMExports();

  const { validation } = await buildWithOutcome(root);
  expect(validation.passed).toBe(false);
  expect(validation.findings).toEqual([
    expect.objectContaining({ code: 'root-artifact-collision', severity: 'hard' }),
    { code: 'freshness-io', severity: 'hard', message: `${failure.message} ('${manifest}')` },
  ]);
  expect(validation.findings[0]?.message).toContain("'GEMINI.md' already exists");
  expect(fs.readFileSync(path.join(root, 'GEMINI.md'), 'utf-8')).toBe('# Gemini\n');
  expect(JSON.parse(readFileSync(manifest, 'utf-8'))).toEqual({ version: 1, paths: [] });
});

it('documents the outcome-only diagnostic in the architecture API example', () => {
  const spec = fs.readFileSync(
    new URL('../../../../docs/specs/architecture.md', import.meta.url),
    'utf-8',
  );
  const outcome = spec
    .split('export interface BuildOutcome {')[1]
    ?.split('export interface BuildResult')[0];
  expect(outcome).toBe(`
  results: BuildResult[];
  validation: {
    findings: (Finding | BuildFreshnessIoFinding)[];
    passed: boolean;
  };
}

export interface BuildFreshnessIoFinding {
  severity: 'hard';
  code: 'freshness-io';
  message: string;
}

`);
  const findingCode = spec
    .split('export type FindingCode =')[1]
    ?.split('export interface Finding')[0];
  expect(findingCode).toBeDefined();
  expect(findingCode).not.toContain("'freshness-io'");
});

it('keeps an explicit plugins root occupied by a regular file', async () => {
  repo = geminiRepo();
  const root = repo.repoRoot;
  fs.writeFileSync(path.join(root, 'aipm.repo.ts'), "export default { pluginsRoot: 'bad' };");
  fs.writeFileSync(path.join(root, 'bad'), 'regular file');
  const { validation } = await buildWithOutcome(root);
  expect(validation).toEqual({ passed: true, findings: [] });
  expect((await buildWithOutcome(root, { failFast: true })).validation).toEqual(validation);
});

it
  .skipIf(process.platform === 'win32')
  .each([
    'plugins/loop',
    'plugins/claude-only/agents/loop.md',
    'plugins/claude-only/skills/example/SKILL.md',
  ])('keeps the native handling of a source link loop at %s', async (relative) => {
  repo = claudeRepo();
  const file = path.join(repo.repoRoot, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.symlinkSync(path.basename(file), file);
  const { validation } = await buildWithOutcome(repo.repoRoot);
  if (relative.endsWith('SKILL.md')) {
    expect(validation.passed).toBe(false);
    expect(validation.findings.find(({ code }) => code === 'freshness-io')?.message).toContain(
      'ELOOP',
    );
  } else {
    expect(validation).toEqual({ passed: true, findings: [] });
  }
  expect((await buildWithOutcome(repo.repoRoot, { failFast: true })).validation).toEqual(
    validation,
  );
});

async function expectBuildArtifacts(root: string) {
  const legacy = await build(root, { failFast: true });
  expect(await validate(root)).toEqual({ passed: true, findings: [] });
  const snapshot = (results: typeof legacy) =>
    results.flatMap(({ artifacts }) =>
      artifacts.map((artifact) => [artifact, fs.readFileSync(artifact.path)] as const),
    );
  const artifacts = snapshot(legacy);
  expect(artifacts.length).toBeGreaterThan(0);

  const { results, validation } = await buildWithOutcome(root, { failFast: true });
  expect(snapshot(results)).toEqual(artifacts);
  expect(validation).toEqual({ passed: true, findings: [] });
}

it
  .skipIf(process.platform === 'win32' || process.getuid?.() === 0)
  .each(['absolute path', 'relative symlink'])(
  'checks an explicitly selected plugin directory via %s',
  async (layout) => {
    repo = claudeRepo();
    const root = repo.repoRoot;
    const plugin = path.join(root, 'alias/claude-only');
    const standalone = path.join(root, 'standalone');
    const source = path.join(standalone, 'claude-only');
    fs.renameSync(path.join(root, 'plugins'), standalone);
    fs.mkdirSync(path.join(source, 'hooks'));
    fs.writeFileSync(path.join(source, 'hooks/claude.yaml'), 'hooks: {}\n');
    let target = source;
    if (layout === 'relative symlink') {
      fs.mkdirSync(path.dirname(plugin));
      fs.symlinkSync('../standalone/claude-only', plugin, 'dir');
      target = path.relative(process.cwd(), plugin);
    }

    fs.chmodSync(source, 0o111);
    try {
      await expectBuildArtifacts(target);
      expect(fs.readFileSync(path.join(source, 'hooks/hooks.json'), 'utf-8')).toBe(
        '{\n  "hooks": {}\n}\n',
      );
    } finally {
      fs.chmodSync(source, 0o755);
    }
  },
);

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'propagates the first unreadable Cursor rule error',
  async () => {
    repo = synthRegistryRepo([
      {
        name: 'demo',
        targets: ['cursor'],
        files: {
          '.cursor-plugin/plugin.json': '{"name":"demo"}',
          'rules/a.mdc': '---\nalwaysApply: "yes"\n---\n# Rule\n',
          'rules/b.mdc': '# Second rule\n',
          'rules/c.mdc': '# Third rule\n',
        },
      },
      {
        name: 'claude',
        targets: ['claude'],
        files: {
          '.claude-plugin/plugin.json': '{"name":"claude"}',
          'hooks/claude.yaml': 'hooks: {}\n',
        },
      },
    ]);
    const root = repo.repoRoot;
    const rules = path.join(root, 'plugins/demo/rules');
    const unreadable = ['b.mdc', 'c.mdc'].map((name) => path.join(rules, name));
    const legacy = await build(root);
    const artifacts = legacy.flatMap(({ artifacts }) => artifacts);
    const bytes = artifacts.map(({ path }) => fs.readFileSync(path));
    const ordinary = await validate(root);
    expect(ordinary).toEqual({
      passed: false,
      findings: [
        {
          code: 'schema-invalid',
          severity: 'hard',
          plugin: 'demo',
          message:
            'rules/a.mdc: frontmatter failed schema validation: alwaysApply: Invalid input: expected boolean, received string',
          hint: 'Check the alwaysApply (boolean), globs (string[]), and description (string) fields.',
        },
      ],
    });

    for (const file of unreadable) fs.chmodSync(file, 0o000);
    await expect(validate(root)).rejects.toMatchObject({ code: 'EACCES' });
    await expect(build(root)).rejects.toMatchObject({ code: 'EACCES' });

    const rejection = buildWithOutcome(root, { failFast: true });
    await expect(rejection).rejects.toMatchObject({
      code: 'EACCES',
      message: `EACCES: permission denied, open '${rules}/b.mdc'`,
    });
    await expect(rejection).rejects.not.toHaveProperty('findings');
    expect(artifacts.map(({ path }) => fs.readFileSync(path))).toEqual(bytes);
    expect(fs.readFileSync(path.join(root, 'plugins/claude/hooks/hooks.json'), 'utf-8')).toBe(
      '{\n  "hooks": {}\n}\n',
    );
  },
);

it('copies a directory subtree from a Gemini context path', async () => {
  repo = geminiRepo();
  const context = path.join(repo.repoRoot, 'plugins', 'gem', 'GEMINI.md');
  fs.rmSync(context);
  fs.mkdirSync(context);
  fs.writeFileSync(path.join(context, 'content.txt'), 'Example');
  await expectBuildArtifacts(repo.repoRoot);
  expect(
    fs.readFileSync(path.join(repo.repoRoot, 'dist/gemini/gem/GEMINI.md/content.txt'), 'utf8'),
  ).toBe('Example');
});

function claudeRepo(): SynthRegistryRepo {
  return synthRegistryRepo([
    {
      name: 'claude-only',
      targets: ['claude'],
      files: { '.claude-plugin/plugin.json': '{"name":"claude-only","version":"0.0.1"}' },
    },
  ]);
}

it
  .skipIf(process.platform === 'win32' || process.getuid?.() === 0)
  .each(['agents/s.md', '.mcp.json'])(
  'preserves generated artifacts for presence-only Claude input %s',
  async (relative) => {
    repo = claudeRepo();
    const root = repo.repoRoot;
    const plugin = path.join(root, 'plugins/claude-only');
    const hooks = path.join(plugin, 'hooks');
    const input = path.join(plugin, relative);
    fs.mkdirSync(hooks);
    fs.writeFileSync(path.join(hooks, 'claude.yaml'), 'hooks: {}\n');
    if (relative === 'agents/s.md') {
      const target = path.join(root, 'agent-source');
      fs.mkdirSync(path.dirname(input));
      fs.writeFileSync(target, '# Agent\n', { mode: 0 });
      fs.symlinkSync(target, input);
    } else {
      fs.writeFileSync(input, '{}', { mode: 0 });
    }
    await expectBuildArtifacts(root);
  },
);

it.skipIf(process.platform === 'win32')(
  'uses the same presence checks with extra symbol options',
  async () => {
    repo = claudeRepo();
    const agents = path.join(repo.repoRoot, 'plugins', 'claude-only', 'agents');
    fs.symlinkSync('agents', agents);
    const options = { failFast: true, [Symbol.for('@ai-plugin-marketplace/cli/build')]: false };
    const { validation } = await buildWithOutcome(repo.repoRoot, options);
    expect(validation).toStrictEqual({
      passed: false,
      findings: [
        {
          code: 'freshness-io',
          severity: 'hard',
          message: `ELOOP: too many symbolic links encountered, stat '${agents}' ('${agents}')`,
        },
      ],
    });
  },
);

it.each([
  'plugins/claude-only/.mcp.json',
  '.claude-plugin/marketplace.json',
  '.aipm/generated-root.json',
])('keeps legacy handling of malformed %s', async (relative) => {
  const workspace = relative.startsWith('.aipm/') ? { name: 'workspace' } : undefined;
  const legacy = workspace === undefined ? claudeRepo() : geminiRepo(workspace);
  repo = workspace === undefined ? claudeRepo() : geminiRepo(workspace);
  try {
    for (const root of [legacy.repoRoot, repo.repoRoot]) {
      const file = path.join(root, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '{broken');
    }
    await build(legacy.repoRoot);
    const outcome = await buildWithOutcome(repo.repoRoot);
    expect(outcome.validation).toEqual(await validate(legacy.repoRoot));
    expect(fs.readFileSync(path.join(repo.repoRoot, relative), 'utf8')).toBe(
      fs.readFileSync(path.join(legacy.repoRoot, relative), 'utf8'),
    );
  } finally {
    legacy.cleanup();
  }
});

it('returns an agents scan finding unless failFast is set', async () => {
  repo = claudeRepo();
  const plugin = path.join(repo.repoRoot, 'plugins', 'claude-only');
  const agents = path.join(plugin, 'agents');
  fs.mkdirSync(agents);
  const failure = Object.assign(new Error('Cannot enumerate agents'), {
    code: 'EACCES',
    path: agents,
    syscall: 'scandir',
  });
  const read = fs.readdirSync;
  vi.spyOn(fs, 'readdirSync').mockImplementation((file, options) => {
    if (file === agents) throw failure;
    return read(file, options);
  });
  syncBuiltinESMExports();
  await expect(build(repo.repoRoot)).rejects.toBe(failure);
  await expect(buildWithOutcome(repo.repoRoot, { failFast: true })).rejects.toBe(failure);
  const { results, validation } = await buildWithOutcome(repo.repoRoot, { failFast: false });
  expect(results.map(({ plugin }) => plugin)).toStrictEqual(['claude-only']);
  expect(validation).toStrictEqual({
    passed: false,
    findings: [
      {
        code: 'freshness-io',
        severity: 'hard',
        message: `Cannot enumerate agents ('${agents}')`,
      },
    ],
  });
});

it('rejects when orphan cleanup fails', async () => {
  repo = geminiRepo({ name: 'workspace' });
  const root = repo.repoRoot;
  const sidecar = path.join(root, '.aipm', 'generated-root.json');
  fs.mkdirSync(path.dirname(sidecar));
  fs.writeFileSync(sidecar, '{"version":1,"paths":["orphan"]}');
  fs.mkdirSync(path.join(root, 'orphan'));
  fs.writeFileSync(path.join(root, 'GEMINI.md'), '# Author-owned\n');

  await expect(buildWithOutcome(root, { failFast: true })).rejects.toThrow(/EISDIR/);
});

it.skipIf(process.platform === 'win32')(
  'replaces broken files in its own generated bundle',
  async () => {
    repo = geminiRepo();
    const out = path.join(repo.repoRoot, 'dist', 'gemini', 'gem', 'GEMINI.md');
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.symlinkSync(path.basename(out), out);
    const { validation } = await buildWithOutcome(repo.repoRoot, { failFast: true });
    expect(validation.passed).toBe(true);
    expect(fs.lstatSync(out).isFile()).toBe(true);
    expect(fs.readFileSync(out, 'utf-8')).toBe('# Gemini\n');
  },
);

it.each([
  new URL('../../../../docs/specs/architecture.md', import.meta.url),
  new URL('../../README.md', import.meta.url),
  new URL('../../docs/core.buildwithoutcome.md', import.meta.url),
])('documents stable source inputs in %s', (file) => {
  const content = fs.readFileSync(file, 'utf-8');
  expect(content.replace(/\s+/g, ' ')).toContain(
    'source inputs stay unchanged by other processes during the call',
  );
});

it('keeps caller-owned options out of public validation state', async () => {
  repo = claudeRepo();
  const outcomeFindings = [
    { code: 'schema-invalid', severity: 'hard', plugin: 'caller', message: 'Caller finding' },
  ];
  const options = { skipFreshness: true, outcomeFindings };

  expect(await validate(repo.repoRoot, options)).toEqual({ findings: [], passed: true });
  fs.writeFileSync(
    path.join(repo.repoRoot, 'plugins', 'claude-only', '.claude-plugin', 'plugin.json'),
    '{broken',
  );
  expect(await validate(repo.repoRoot, options)).toEqual(
    await validate(repo.repoRoot, { skipFreshness: true }),
  );
  expect(outcomeFindings).toHaveLength(1);
});

it
  .skipIf(process.platform === 'win32' || process.getuid?.() === 0)
  .each(['custom/agent.md', '.claude-plugin/plugin.json'])(
  'keeps the native validation for an unreadable Claude %s',
  async (relative) => {
    repo = synthRegistryRepo([
      {
        name: 'test',
        targets: ['claude'],
        files: {
          '.claude-plugin/plugin.json': '{"name":"test","agents":"./custom/agent.md"}',
          'custom/agent.md': '# Agent\n',
        },
      },
    ]);
    const input = path.join(repo.repoRoot, 'plugins', 'test', relative);
    fs.chmodSync(input, 0o000);
    try {
      const { validation } = await buildWithOutcome(repo.repoRoot);
      if (relative === 'custom/agent.md') {
        expect(validation).toEqual({ passed: true, findings: [] });
        return;
      }
      expect(validation).toStrictEqual({
        passed: false,
        findings: [
          {
            code: 'schema-invalid',
            severity: 'hard',
            plugin: 'test',
            message: '.claude-plugin/plugin.json is not valid JSON',
            hint: `fix the JSON syntax in ${input}`,
          },
        ],
      });
      await expect(buildWithOutcome(repo.repoRoot, { failFast: true })).rejects.toThrow(
        'schema-invalid',
      );
    } finally {
      fs.chmodSync(input, 0o644);
    }
  },
);

it.skipIf(process.platform === 'win32').each([
  ['loop', 'broken.mdc'],
  ['dangling link', 'missing.mdc'],
])('skips a Cursor rule %s during directory entry selection', async (_kind, target) => {
  repo = synthRegistryRepo([
    {
      name: 'test',
      targets: ['cursor'],
      files: { '.cursor-plugin/plugin.json': '{"name":"test"}' },
    },
  ]);
  const rules = path.join(repo.repoRoot, 'plugins', 'test', 'rules');
  const link = path.join(rules, 'broken.mdc');
  fs.mkdirSync(rules);
  fs.symlinkSync(target, link);
  expect(await validate(repo.repoRoot)).toEqual({ findings: [], passed: true });
  const { validation } = await buildWithOutcome(repo.repoRoot);
  expect(validation).toEqual({ passed: true, findings: [] });
});

it.skipIf(process.platform === 'win32').each(['name: false\ndescription: false', 'name: ['])(
  'keeps main validation behavior for a healthy linked Vercel skill with %j',
  async (frontmatter) => {
    repo = synthRegistryRepo([
      {
        name: 'test',
        targets: ['vercel'],
        files: { 'skills/good/SKILL.md': '---\nname: good\ndescription: A skill\n---\nBody\n' },
      },
    ]);
    const linkedSkill = path.join(repo.repoRoot, 'dist', 'linked-skill');
    fs.mkdirSync(linkedSkill, { recursive: true });
    fs.writeFileSync(path.join(linkedSkill, 'SKILL.md'), `---\n${frontmatter}\n---\nBody\n`);
    const dir = path.join(repo.repoRoot, 'plugins', 'test', 'skills', 'alias');
    fs.symlinkSync(linkedSkill, dir);
    const baseline = await validate(repo.repoRoot);
    expect(baseline).toEqual({ findings: [], passed: true });

    const { validation } = await buildWithOutcome(repo.repoRoot, { failFast: true });
    expect(validation).toEqual(baseline);
  },
);

it.skipIf(process.platform === 'win32')(
  'keeps root artifacts when a plugin has a healthy alias',
  async () => {
    repo = geminiRepo({ name: 'workspace' });
    const plugins = path.join(repo.repoRoot, 'plugins');
    fs.symlinkSync('gem', path.join(plugins, 'alias'));
    const results = await build(repo.repoRoot, { failFast: true });
    expect(results).toHaveLength(1);
    const manifest = path.join(repo.repoRoot, 'gemini-extension.json');
    const contents = fs.readFileSync(manifest, 'utf-8');

    const outcome = await buildWithOutcome(repo.repoRoot);
    expect(outcome.results).toHaveLength(1);
    expect(outcome.results[0]).toMatchObject({
      plugin: 'gem',
      artifacts: results[0]?.artifacts,
    });
    expect(outcome.validation).toEqual(await validate(repo.repoRoot));
    expect(outcome.validation).toEqual({ findings: [], passed: true });
    expect(fs.readFileSync(manifest, 'utf-8')).toBe(contents);
  },
);

it('includes the published-surface findings from standalone validation', async () => {
  repo = claudeRepo();
  const skill = path.join(repo.repoRoot, '.claude', 'skills', 'release', 'SKILL.md');
  fs.mkdirSync(path.dirname(skill), { recursive: true });
  fs.writeFileSync(skill, '---\nname: release\ndescription: Release helper\n---\nBody\n');

  await build(repo.repoRoot, { failFast: true });
  const validation = await validate(repo.repoRoot);
  expect(validation.findings).toMatchObject([
    { code: 'unpublished-skill-installable', severity: 'hard' },
  ]);
  expect((await buildWithOutcome(repo.repoRoot)).validation).toEqual(validation);
  expect((await buildWithOutcome(repo.repoRoot, { failFast: true })).validation).toEqual(
    validation,
  );
});

it.each([
  {
    name: 'Codex hooks',
    targets: ['codex'],
    files: { '.codex-plugin/plugin.json': '{"name":"test"}', 'hooks/hooks.json': '{broken' },
  },
  {
    name: 'Gemini command',
    targets: ['gemini'],
    files: {
      'gemini-extension.json': '{"name":"test","version":"0.0.1"}',
      'GEMINI.md': '# Test\n',
      'commands/check.toml': 'prompt = [\n',
    },
  },
  {
    name: 'Claude skill without a closing frontmatter fence',
    targets: ['claude'],
    files: {
      '.claude-plugin/plugin.json': '{"name":"test"}',
      'skills/test/SKILL.md': '---\nname: test\ndescription: Test\n',
    },
  },
] satisfies SynthRegistryPlugin[])(
  'keeps existing content checks for $name',
  async ({ targets, files }) => {
    repo = synthRegistryRepo([{ name: 'test', targets, files }]);
    await build(repo.repoRoot, { failFast: true });
    expect(await validate(repo.repoRoot)).toEqual({ findings: [], passed: true });
    expect((await buildWithOutcome(repo.repoRoot, { failFast: true })).validation).toEqual({
      findings: [],
      passed: true,
    });
  },
);
