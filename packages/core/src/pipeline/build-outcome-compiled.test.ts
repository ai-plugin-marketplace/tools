import { execFile, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as nodeModule from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import type { BuildOutcome, ValidationResult } from '../index.js';
import { sidecarContent } from './sentinel.js';
import { synthRegistryRepo, type SynthRegistryRepo } from '../test-support/synth-plugin.js';

const exec = promisify(execFile);
const requiresPermissions = process.platform === 'win32' || process.getuid?.() === 0;
const core = new URL('../../dist/index.js', import.meta.url).href;
const mainEntry = process.env['AIPM_MAIN_CORE_ENTRY'];
const cli = fileURLToPath(new URL('../../../cli/dist/bin.js', import.meta.url));
const mainCli = process.env['AIPM_MAIN_CLI_ENTRY'];
const requireMain =
  process.env['CI'] !== undefined || process.env['AIPM_REQUIRE_MAIN_PARITY'] === '1';
const mainEntryHint = 'AIPM_MAIN_CORE_ENTRY must point to origin/main’s separately built core.';
const mainCore = mainEntry === undefined ? undefined : pathToFileURL(path.resolve(mainEntry)).href;
const claude = {
  name: 'demo',
  targets: ['claude'] as const,
  files: {
    '.claude-plugin/plugin.json': '{"name":"demo","version":"0.0.1"}',
    'hooks/claude.yaml': 'hooks: {}\n',
  },
};
let repo: SynthRegistryRepo | undefined;
afterEach(() => repo?.cleanup());

beforeAll(async () => {
  await exec('pnpm', ['exec', 'tsc', '--build'], {
    cwd: new URL('../../../cli/', import.meta.url),
  });
}, 120_000);

it.each(['system PATH', 'empty PATH'])(
  'runs workspace tests from a source archive with %s only when the main baseline is optional',
  (gitPath) => {
    const archive = fs.mkdtempSync(path.join(os.tmpdir(), 'aipm-archive-'));
    try {
      const wrapper = path.join(archive, 'with-main-core.mjs');
      const runner = path.join(archive, 'pnpm.mjs');
      fs.copyFileSync(new URL('../../../../.github/with-main-core.mjs', import.meta.url), wrapper);
      fs.writeFileSync(runner, 'console.log(JSON.stringify(process.argv.slice(2)));\n');
      const env: NodeJS.ProcessEnv = { ...process.env, npm_execpath: runner };
      if (gitPath === 'empty PATH') env['PATH'] = archive;
      Reflect.deleteProperty(env, 'CI');
      Reflect.deleteProperty(env, 'AIPM_REQUIRE_MAIN_PARITY');
      const run = (environment: NodeJS.ProcessEnv) =>
        spawnSync(process.execPath, [wrapper, 'run-many', '--target=test'], {
          cwd: archive,
          env: environment,
          encoding: 'utf8',
        });
      const message = 'Compiled parity needs origin/main. Fetch it with git fetch origin main.';
      expect(run(env)).toMatchObject({
        status: 0,
        stdout: '["exec","nx","run-many","--target=test"]\n',
        stderr: `Skipping compiled origin/main parity. ${message}\n`,
      });
      expect(run({ ...env, CI: '1' })).toMatchObject({
        status: 1,
        stdout: '',
        stderr: message + '\n',
      });
    } finally {
      fs.rmSync(archive, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform !== 'linux')(
  'removes partial freshness bundles and retains partial repo-root bundles',
  async () => {
    repo = synthRegistryRepo([
      {
        name: 'demo',
        targets: ['gemini'],
        files: { 'gemini-extension.json': '{"name":"demo","version":"0.0.1"}' },
      },
    ]);
    const root = repo.repoRoot;
    const temp = path.join(root, 'tmp');
    fs.mkdirSync(temp);
    fs.mkdirSync(path.join(root, 'plugins/demo/commands/bad.toml'), { recursive: true });
    const buildModule = new URL('pipeline/build.js', core).href;
    const readerModule = new URL('pipeline/repository-fs.js', core).href;
    const mainBuildModule = mainCore && new URL('pipeline/build.js', mainCore).href;
    const output = await runProbe(
      root,
      `
      import { once } from 'node:events';
      import fs from 'node:fs';
      import path from 'node:path';
      import { computeRootArtifacts, regenerateBundleToTemp } from ${JSON.stringify(buildModule)};
      import { createValidationReader } from ${JSON.stringify(readerModule)};
      const root = process.argv[1];
      const scratch = ${JSON.stringify(temp)};
      const bundle = {
        pluginDir: path.join(root, 'plugins/demo'),
        target: 'gemini',
        destDir: path.join(root, 'dist/gemini/demo'),
      };
      async function settle(name, operation) {
        const temp = path.join(scratch, name);
        fs.mkdirSync(temp);
        process.env.TMPDIR = temp;
        const watcher = fs.watch(temp);
        const firstChange = once(watcher, 'change');
        try {
          operation();
        } catch ({ code, dest }) {
          const [event, directory] = await firstChange;
          const destination = path.relative(temp, dest);
          const [bundleDir, ...file] = destination.split(path.sep);
          return {
            code,
            directory: bundleDir.replace(/[a-zA-Z0-9]{6}$/, 'TEMP'),
            file: file.join('/'),
            created: event === 'rename' && directory === bundleDir,
            remaining: fs.readdirSync(temp).map(name => name.replace(/[a-zA-Z0-9]{6}$/, 'TEMP')),
          };
        } finally {
          watcher.close();
        }
        throw new Error('Expected bundle generation to reject');
      }
      const freshness = await settle('freshness', () => regenerateBundleToTemp(bundle, createValidationReader()));
      const rootBundle = await settle('root', () => computeRootArtifacts(
        root,
        [{ name: 'demo', source: './plugins/demo', config: { targets: ['gemini'] } }],
        { marketplace: { name: 'demo-marketplace' } },
        createValidationReader(),
      ));
      const mainBuildModule = ${JSON.stringify(mainBuildModule)};
      const main = mainBuildModule && await import(mainBuildModule);
      const legacyBundle = main?.computeDistBundles(bundle.pluginDir, path.join(root, 'dist'), ['gemini'])[0];
      const legacyFreshness = main && await settle('legacy-freshness', () =>
        main.regenerateBundleToTemp(legacyBundle),
      );
      console.log(JSON.stringify({ freshness, rootBundle, legacyFreshness }));
      `,
    );
    expect(JSON.parse(output)).toStrictEqual({
      freshness: {
        code: 'EISDIR',
        directory: 'aipm-freshness-TEMP',
        file: 'commands/bad.toml',
        created: true,
        remaining: [],
      },
      ...(mainBuildModule === undefined
        ? {}
        : {
            legacyFreshness: {
              code: 'EISDIR',
              directory: 'aipm-freshness-TEMP',
              file: 'commands/bad.toml',
              created: true,
              remaining: ['aipm-freshness-TEMP'],
            },
          }),
      rootBundle: {
        code: 'EISDIR',
        directory: 'aipm-root-gemini-TEMP',
        file: 'commands/bad.toml',
        created: true,
        remaining: ['aipm-root-gemini-TEMP'],
      },
    });
  },
);

interface FileSnapshot {
  bytes: Record<string, string | Record<string, string>>;
  modes: Record<string, number>;
  entries: Record<string, { kind: 'file' | 'directory' } | { kind: 'symlink'; target: string }>;
}

interface Snapshot extends BuildOutcome, FileSnapshot {
  bundles: FileSnapshot;
}

async function runProbe(root: string, script: string, timeout = 15_000): Promise<string> {
  const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', script, root], {
    timeout,
  });
  return stdout;
}

async function run(
  root: string,
  coreEntry: string,
  mode: 'legacy' | 'outcome',
  setup = '',
  target = root,
): Promise<Snapshot> {
  const output = await runProbe(
    root,
    `
      import fs from 'node:fs';
      import path from 'node:path';
      import * as api from ${JSON.stringify(coreEntry)};
      const root = process.argv[1];
      const options = { failFast: true };
      const role = ${JSON.stringify(mode)};
      ${setup}
      {
        const target = ${JSON.stringify(target)};
        const outcome = ${mode === 'legacy' ? '{ results: await api.build(target, options), validation: await api.validate(target) }' : 'await api.buildWithOutcome(target, options)'};
        const artifacts = { bytes: {}, modes: {}, entries: {} };
        const bundles = { bytes: {}, modes: {}, entries: {} };
        function read(file, { modes, entries }) {
          const entry = fs.lstatSync(file);
          const symlink = entry.isSymbolicLink();
          entries[file] = symlink
            ? { kind: 'symlink', target: fs.readlinkSync(file) }
            : { kind: entry.isDirectory() ? 'directory' : 'file' };
          const stat = symlink ? fs.statSync(file) : entry;
          modes[file] = stat.mode & 0o7777;
          return stat.isDirectory()
            ? Object.fromEntries(fs.readdirSync(file).sort().map(name => [name, read(path.join(file, name), { modes, entries })]))
            : fs.readFileSync(file).toString('base64');
        }
        for (const result of outcome.results) {
          for (const { path: file } of result.artifacts) {
            artifacts.bytes[file] = read(file, artifacts);
          }
          for (const host of ['gemini', 'kiro']) {
            const bundle = path.join(root, 'dist', host, result.plugin);
            if (fs.existsSync(bundle)) bundles.bytes[bundle] = read(bundle, bundles);
          }
        }
        console.log(JSON.stringify({ ...outcome, ...artifacts, bundles }));
      }
      `,
  );
  return JSON.parse(output) as Snapshot;
}

it.skipIf(process.platform === 'win32')(
  'distinguishes a generated registry symlink from a file with the same bytes and mode',
  async () => {
    repo = synthRegistryRepo([claude], { name: 'workspace' });
    const root = repo.repoRoot;
    const registry = path.join(root, '.claude-plugin/marketplace.json');
    const target = '../claude-registry.json';
    fs.mkdirSync(path.dirname(registry), { recursive: true });
    fs.writeFileSync(registry, '{}');
    fs.chmodSync(registry, 0o644);
    const file = await run(root, core, 'outcome');
    fs.renameSync(registry, path.join(root, 'claude-registry.json'));
    fs.symlinkSync(target, registry);
    const link = await run(root, core, 'outcome');
    expect(link.bytes).toStrictEqual(file.bytes);
    expect(link.modes).toStrictEqual(file.modes);
    expect(link.modes[registry]).toBe(0o644);
    expect(file.entries[registry]).toStrictEqual({ kind: 'file' });
    expect(link.entries[registry]).toStrictEqual({
      kind: 'symlink',
      target: '../claude-registry.json',
    });
  },
);

function parity(root: string, setup?: string) {
  if (mainEntry === undefined || mainCore === undefined) {
    throw new Error(mainEntryHint);
  }
  const baseline = fs.realpathSync(mainEntry);
  expect(baseline).not.toBe(fs.realpathSync(new URL(core)));
  return compareBuilds(root, mainCore, setup);
}

interface CommandSnapshot {
  build?: { result?: PublicBuildResult[]; rejection?: CommandRejection };
  validate?: { result?: ValidationResult; rejection?: CommandRejection };
}

interface CommandRejection {
  code?: string;
  message: string;
  permission?: string;
  resource?: string;
}

async function commandSnapshot(
  root: string,
  entry: string,
  command: 'build' | 'buildWithOutcome' | 'validate',
  permissions?: 'repo-config' | 'registry',
  failFast = true,
  env = process.env,
): Promise<CommandSnapshot> {
  const staging = root + '-staging';
  const restricted = permissions !== undefined;
  const args: string[] = [];
  if (restricted) {
    fs.renameSync(root, staging);
    const reads = [
      staging,
      root,
      root + '/plugins*',
      root + '/dist*',
      root + '/aipm.config.ts',
      fileURLToPath(new URL('../../../../', import.meta.url)),
      path.resolve(fileURLToPath(entry), '../..'),
      path.resolve(fs.realpathSync(new URL('../node_modules', entry)), '../../..'),
    ];
    if (permissions === 'registry') {
      reads.push(
        root + '/aipm.repo.ts',
        root + '/aipm.workspace.ts',
        root + '/.claude-plugin',
        root + '/.claude-plugin/.git',
        root + '/.cursor-plugin/marketplace.json',
        root + '/.agents/plugins/marketplace.json',
        root + '/marketplace.json',
        root + '/.aipm*',
        root + '/skills-lock.json',
      );
    }
    args.push(
      '--permission',
      '--allow-child-process',
      ...reads.map((file) => `--allow-fs-read=${file}`),
      `--allow-fs-write=${root}*`,
    );
  }
  try {
    const { stdout } = await exec(
      process.execPath,
      [
        ...args,
        '--input-type=module',
        '-e',
        `
        import fs from 'node:fs';
        import * as api from ${JSON.stringify(entry)};
        const [root, staging, command] = process.argv.slice(1);
        if (staging) fs.renameSync(staging, root);
        const options = { failFast: ${String(failFast)} };
        const snapshot = (results) =>
          results.map(({ plugin, pluginDir, artifacts }) => ({ plugin, pluginDir, artifacts }));
        const settle = async (operation, normalize = (value) => value) => {
          try {
            return { result: normalize(await operation()) };
          } catch (error) {
            return {
              rejection: { code: error.code, permission: error.permission, resource: error.resource,
                message: error.message.replace(/aipm-freshness-[a-zA-Z0-9]{6}/g, 'aipm-freshness-TEMP') },
            };
          }
        };
        let result;
        if (command === 'validate') {
          result = { validate: await settle(() => api.validate(root)) };
        } else if (command === 'build') {
          const build = await settle(() => api.build(root, options), snapshot);
          result = { build, ...(build.result && { validate: await settle(() => api.validate(root)) }) };
        } else {
          const outcome = await settle(() => api.buildWithOutcome(root, options));
          result = outcome.rejection
            ? { build: { rejection: outcome.rejection } }
            : { build: { result: snapshot(outcome.result.results) }, validate: { result: outcome.result.validation } };
        }
        // Preserve an explicit plugin: undefined in the snapshot.
        console.log(JSON.stringify(result, (key, value) =>
          key === 'plugin' && value === undefined ? null : value,
        ));
        `,
        root,
        restricted ? staging : '',
        command,
      ],
      { env: { ...env, JITI_FS_CACHE: '0' }, timeout: 10_000 },
    );
    return JSON.parse(stdout) as CommandSnapshot;
  } finally {
    if (restricted && fs.existsSync(staging)) fs.renameSync(staging, root);
  }
}

function writtenFiles(root: string): Record<string, string> {
  return Object.fromEntries(
    fs
      .readdirSync(root, { recursive: true, withFileTypes: true })
      .filter(
        (file) => file.isFile() && fs.statSync(path.join(file.parentPath, file.name)).mode & 0o400,
      )
      .map((file) => {
        const absolute = path.join(file.parentPath, file.name);
        return [path.relative(root, absolute), fs.readFileSync(absolute).toString('base64')];
      }),
  );
}

async function compareCommands(
  root: string,
  permissions?: 'repo-config' | 'registry',
  prepare?: () => void,
  failFast = true,
  baseline = mainCore,
  candidate = core,
) {
  if (baseline === undefined) throw new Error(mainEntryHint);
  const initial = root + '-initial';
  fs.cpSync(root, initial, { recursive: true });
  async function execute(entry: string, command: 'build' | 'buildWithOutcome' | 'validate') {
    try {
      prepare?.();
      const result = await commandSnapshot(root, entry, command, permissions, failFast);
      return { ...result, bytes: writtenFiles(root) };
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.cpSync(initial, root, { recursive: true });
    }
  }
  try {
    return await withEqualVersionCore(baseline, candidate, async (legacyEntry, outcomeEntry) => {
      const standalone = await execute(legacyEntry, 'validate');
      expect(await execute(outcomeEntry, 'validate')).toEqual(standalone);
      const legacy = await execute(legacyEntry, 'build');
      expect(await execute(outcomeEntry, 'build')).toEqual(legacy);
      const outcome = await execute(outcomeEntry, 'buildWithOutcome');
      expect(outcome.bytes).toEqual(legacy.bytes);
      const rejection = outcome.build?.rejection;
      if (rejection !== undefined) {
        expect(rejection).toEqual(legacy.build?.rejection);
      } else if (failFast || legacy.build?.rejection === undefined) {
        expect(outcome.build).toEqual(legacy.build);
      }
      return { legacy, outcome, standalone };
    });
  } finally {
    fs.rmSync(initial, { recursive: true, force: true });
  }
}

const targetInputs = [
  ['claude', '.claude-plugin/plugin.json', '{"name":"demo","version":"0.0.1"}'],
  ['codex', '.codex-plugin/plugin.json', '{"name":"demo","version":"0.0.1"}'],
  ['cursor', '.cursor-plugin/plugin.json', '{"name":"demo","version":"0.0.1"}'],
  ['gemini', 'gemini-extension.json', '{"name":"demo","version":"0.0.1"}'],
  ['kiro', 'POWER.md', '---\nname: demo\ndescription: Demo power\n---\n# Demo\n'],
  [
    'open-plugins',
    'plugin.json',
    '{"$schema":"https://agent-plugins.org/schemas/1.0.0/plugin.schema.json","name":"demo","version":"0.0.1"}',
  ],
  ['vercel', 'skills/demo/SKILL.md', '---\nname: demo\ndescription: Demo skill\n---\n# Demo\n'],
] as const;

type PublicBuildResult = Omit<BuildOutcome['results'][number], 'durationMs'>;
interface PublicOutcome {
  results: PublicBuildResult[];
  validation: BuildOutcome['validation'];
}

interface PublicBuildSnapshot {
  validation: BuildOutcome['validation'];
  build: { results?: PublicBuildResult[]; rejection?: string };
  outcome?: { result?: PublicOutcome; rejection?: string };
  failFastOutcome?: { result?: PublicOutcome; rejection?: string };
}

async function publicBuildSnapshot(
  root: string,
  coreEntry: string,
  includeOutcome: boolean,
  { removeFirstTarget = false, withoutGit = false, timeout = 15_000 } = {},
): Promise<PublicBuildSnapshot> {
  const output = await runProbe(
    root,
    `
      import * as api from ${JSON.stringify(coreEntry)};
      const root = process.argv[1];
      if (${String(removeFirstTarget)}) api.listTargets().shift();
      if (${String(withoutGit)}) process.env.PATH = '';
      const summarize = (results) => results.map(({ plugin, pluginDir, artifacts }) => ({
        plugin, pluginDir, artifacts,
      }));
      const build = await api.build(root, { failFast: true }).then(
        results => ({ results: summarize(results) }),
        error => ({ rejection: error.message }),
      );
      const validation = await api.validate(root);
      const output = { validation, build };
      if (${String(includeOutcome)}) {
        const observe = (failFast) => api.buildWithOutcome(root, { failFast }).then(
          ({ results, validation }) => ({ result: { results: summarize(results), validation } }),
          error => ({ rejection: error.message }),
        );
        output.outcome = await observe(false);
        output.failFastOutcome = await observe(true);
      }
      console.log(JSON.stringify(output));
    `,
    timeout,
  );
  return JSON.parse(output) as PublicBuildSnapshot;
}

function cliBuildSnapshot(entry: string, root: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: '1' };
  delete env['FORCE_COLOR'];
  const { status, stdout, stderr, error } = spawnSync(process.execPath, [entry, 'build', root], {
    encoding: 'utf8',
    env,
    timeout: 10_000,
  });
  if (error !== undefined) throw error;
  return { status, stdout, stderr };
}

it.each(['build()', 'buildWithOutcome()', 'aipm build'] as const)(
  'preserves the config namespace in the Claude registry generated by %s',
  async (command) => {
    repo = synthRegistryRepo([claude], { name: 'demo-marketplace' });
    const root = repo.repoRoot;
    fs.writeFileSync(
      path.join(root, 'plugins/demo/aipm.config.ts'),
      `import * as core from '@ai-plugin-marketplace/core';

export default core.defineConfig({
  version: '0.0.1',
  targets: ['claude'],
  description: Object.keys(core).sort().join(','),
});
`,
    );

    if (command === 'aipm build') {
      expect(cliBuildSnapshot(cli, root)).toMatchObject({ status: 0 });
    } else {
      const mode = command === 'build()' ? 'legacy' : 'outcome';
      expect((await run(root, core, mode)).validation).toEqual({ findings: [], passed: true });
    }

    const registry: unknown = JSON.parse(
      fs.readFileSync(path.join(root, '.claude-plugin/marketplace.json'), 'utf-8'),
    );
    expect(registry).toMatchObject({
      plugins: [{ name: 'demo', description: 'defineConfig,defineRepoConfig,defineWorkspace' }],
    });
  },
);

it('preserves Kiro agent bytes without freezing Object.prototype', async () => {
  repo = synthRegistryRepo([
    {
      name: 'power',
      targets: ['kiro'],
      files: {
        'POWER.md': '---\nname: power\ndescription: Demo power\n---\n# Power\n',
        'agents/demo.md':
          '---\nname: demo\ndescription: Demo agent\ntools:\n  - __proto__\n---\nUse the tool.\n',
      },
    },
  ]);
  const plugin = path.join(repo.repoRoot, 'plugins/power');
  async function buildAgent(entry: string, method: 'build' | 'buildWithOutcome') {
    return JSON.parse(
      await runProbe(
        plugin,
        `
      import { readFileSync, rmSync } from 'node:fs';
      import { join } from 'node:path';
      import { ${method} } from ${JSON.stringify(entry)};
      const plugin = process.argv[1];
      const before = Object.isFrozen(Object.prototype);
      await ${method}(plugin);
      const after = Object.isFrozen(Object.prototype);
      const bundle = join(plugin, '../../dist/kiro/power');
      const bytes = readFileSync(join(bundle, '.kiro/agents/demo.json')).toString('base64');
      rmSync(bundle, { recursive: true });
      console.log(JSON.stringify({ before, after, bytes }));
    `,
      ),
    ) as { before: boolean; after: boolean; bytes: string };
  }

  const legacy = await buildAgent(core, 'build');
  expect(legacy).toMatchObject({ before: false, after: false });
  expect(Buffer.from(legacy.bytes, 'base64').toString('utf-8')).toContain(
    '"tools": [\n    {}\n  ]',
  );
  expect(await buildAgent(core, 'buildWithOutcome')).toEqual(legacy);
  if (mainCore !== undefined) expect(await buildAgent(mainCore, 'build')).toEqual(legacy);
});

it.each(['undefined', 'null'])(
  'matches main for a repo config whose default resolves to %s',
  async (value) => {
    repo = synthRegistryRepo([claude]);
    const root = repo.repoRoot;
    const config = path.join(root, 'aipm.repo.ts');
    fs.writeFileSync(config, `export default Promise.resolve(${value});\n`);
    const probe = (entry: string, method: 'build' | 'buildWithOutcome') =>
      runProbe(
        root,
        `
        const { ${method} } = await import(${JSON.stringify(entry)});
        const { ConfigLoadError } = await import(${JSON.stringify(new URL('pipeline/load-config.js', entry).href)});
        const { z } = await import(${JSON.stringify(new URL('../node_modules/zod/index.js', entry).href)});
        const result = await ${method}(process.argv[1], { failFast: true }).then(
          (value) => value.validation ?? { plugins: value.map(({ plugin }) => plugin) },
          (error) => ({
            samePrototype: Object.getPrototypeOf(error) === ConfigLoadError.prototype,
            message: error.message,
            cause: error.cause === undefined ? null : {
              prototype: Object.getPrototypeOf(error.cause).constructor.name,
              isZodError: error.cause instanceof z.ZodError,
              message: error.cause.message,
              issues: error.cause.issues,
            },
            hasFindings: Object.hasOwn(error, 'findings'),
          }),
        );
        console.log(JSON.stringify(result));
        `,
      ).then((output) => JSON.parse(output) as unknown);

    const baseline = await probe(mainCore ?? core, 'build');
    if (value === 'undefined') {
      expect(baseline).toEqual({ plugins: ['demo'] });
      expect(await probe(core, 'buildWithOutcome')).toStrictEqual({ passed: true, findings: [] });
    } else {
      const issues = [
        {
          expected: 'object',
          code: 'invalid_type',
          path: [],
          message: 'Invalid input: expected object, received null',
        },
      ];
      const message = JSON.stringify(issues, null, 2);
      expect(baseline).toEqual({
        samePrototype: true,
        message: `Invalid aipm.repo.ts: ${message}`,
        cause: { prototype: 'ZodError', isZodError: true, message, issues },
        hasFindings: false,
      });
      expect(await probe(core, 'buildWithOutcome')).toEqual(baseline);
    }
  },
);

it('fails the compiled parity suite in CI without a main entry', async () => {
  const env: NodeJS.ProcessEnv = { ...process.env, CI: '1' };
  delete env['AIPM_MAIN_CORE_ENTRY'];
  delete env['AIPM_REQUIRE_MAIN_PARITY'];
  await expect(
    exec(
      'pnpm',
      [
        'exec',
        'vitest',
        'run',
        import.meta.filename,
        '-t',
        'copies a Gemini context supplied as a directory',
      ],
      {
        cwd: new URL('../../', import.meta.url),
        env,
        timeout: 20_000,
      },
    ),
  ).rejects.toThrow(mainEntryHint);
});

async function withEqualVersionCore<T>(
  baseline: string,
  candidate: string,
  compare: (legacyEntry: string, outcomeEntry: string) => Promise<T>,
): Promise<T> {
  const packages = fs.mkdtempSync(path.join(os.tmpdir(), 'aipm-parity-core-'));
  try {
    const version = packageMetadata(baseline).version;
    const legacyEntry = copyCompiledCore(baseline, path.join(packages, 'main'), version);
    const outcomeEntry = copyCompiledCore(candidate, path.join(packages, 'core'), version);
    return await compare(legacyEntry, outcomeEntry);
  } finally {
    fs.rmSync(packages, { recursive: true, force: true });
  }
}

async function compareBuilds(root: string, baseline: string, setup?: string, candidate = core) {
  const { legacy, outcome } = await withEqualVersionCore(
    baseline,
    candidate,
    async (legacyEntry, outcomeEntry) => {
      // Restore the inputs between builds so the outcome cannot consume the legacy outputs.
      const initial = root + '-initial';
      fs.cpSync(root, initial, { recursive: true, verbatimSymlinks: true });
      let legacy: Snapshot;
      try {
        legacy = await run(root, legacyEntry, 'legacy', setup);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
        fs.renameSync(initial, root);
      }
      return { legacy, outcome: await run(root, outcomeEntry, 'outcome', setup) };
    },
  );
  const io = outcome.validation.findings.filter(({ code }) => code === 'freshness-io');
  const artifacts = ({ results }: Snapshot) =>
    results.map(({ plugin, pluginDir, artifacts }) => ({
      plugin,
      pluginDir,
      artifacts,
    }));
  expect(artifacts(outcome)).toEqual(artifacts(legacy));
  expect(outcome.bytes).toEqual(legacy.bytes);
  expect(outcome.modes).toEqual(legacy.modes);
  expect(outcome.entries).toEqual(legacy.entries);
  expect(outcome.bundles).toEqual(legacy.bundles);
  expect(outcome.validation.findings.filter(({ code }) => code !== 'freshness-io')).toEqual(
    legacy.validation.findings,
  );
  expect(outcome.validation.passed).toBe(legacy.validation.passed && io.length === 0);
  return { legacy, outcome, io };
}

if (mainCore === undefined && !requireMain) {
  console.warn(
    `Skipping compiled origin/main parity. ${mainEntryHint} Run pnpm test to prepare it.`,
  );
}
describe.skipIf(mainCore === undefined && !requireMain)('compiled origin/main parity', () => {
  beforeAll(() => {
    if (mainCore === undefined || !fs.existsSync(new URL(mainCore))) {
      throw new Error(mainEntryHint);
    }
  });

  it('requires a root manifest for Open Plugins', async () => {
    if (mainCore === undefined || mainCli === undefined) throw new Error(mainEntryHint);
    repo = synthRegistryRepo([
      {
        name: 'demo',
        targets: ['open-plugins'],
        files: {
          '.plugin/plugin.json': '{"schemaVersion":"0.1.0","name":"demo","version":"0.0.1"}',
        },
      },
    ]);
    const root = repo.repoRoot;
    const validation = {
      passed: false,
      findings: [
        {
          severity: 'hard',
          code: 'schema-invalid',
          plugin: 'demo',
          message: 'plugin.json is missing or unreadable',
        },
        {
          severity: 'hard',
          code: 'envelope-adherence',
          plugin: 'demo',
          message:
            "Target 'open-plugins' is in the support envelope but required artifact 'plugin.json' is missing.",
          hint: `Move '.plugin/plugin.json' to 'plugin.json', replace 'schemaVersion' with "$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", and delete the empty '.plugin/' directory.`,
        },
      ],
    };
    const build = {
      rejection:
        'Build produced 2 hard validation finding(s):\n' +
        '  [demo] schema-invalid: plugin.json is missing or unreadable\n' +
        "  [demo] envelope-adherence: Target 'open-plugins' is in the support envelope but required artifact 'plugin.json' is missing.",
    };
    const command = {
      status: 1,
      stdout:
        '[demo] schema-invalid (hard): plugin.json is missing or unreadable\n' +
        "[demo] envelope-adherence (hard): Target 'open-plugins' is in the support envelope but required artifact 'plugin.json' is missing.\n" +
        `    hint: Move '.plugin/plugin.json' to 'plugin.json', replace 'schemaVersion' with "$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", and delete the empty '.plugin/' directory.\n`,
      stderr: '',
    };
    expect(await publicBuildSnapshot(root, mainCore, false)).toStrictEqual({ build, validation });
    expect(await publicBuildSnapshot(root, core, true)).toStrictEqual({
      build,
      validation,
      outcome: {
        result: {
          results: [{ plugin: 'demo', pluginDir: path.join(root, 'plugins/demo'), artifacts: [] }],
          validation,
        },
      },
      failFastOutcome: build,
    });
    expect(cliBuildSnapshot(mainCli, root)).toStrictEqual(command);
    expect(cliBuildSnapshot(cli, root)).toStrictEqual(command);
  });

  it.for([
    { description: 'readable malformed', mode: 0o644, oversized: false },
    { description: 'unreadable', mode: 0o000, oversized: false },
    { description: 'oversized', mode: 0o644, oversized: true },
  ])(
    'validates $description Open Plugins mcp.json',
    { timeout: 90_000 },
    async ({ mode, oversized }, { skip }) => {
      if (mainCore === undefined) throw new Error(mainEntryHint);
      skip(mode === 0 && requiresPermissions);
      repo = synthRegistryRepo([
        {
          name: 'demo',
          targets: ['open-plugins'],
          files: {
            'plugin.json':
              '{"$schema":"https://agent-plugins.org/schemas/1.0.0/plugin.schema.json","name":"demo","version":"0.0.1","description":"Demo plugin","author":{"name":"Demo"},"keywords":[]}',
            'mcp.json': '{',
          },
        },
      ]);
      const root = repo.repoRoot;
      const pluginDir = path.join(root, 'plugins/demo');
      const mcp = path.join(pluginDir, 'mcp.json');
      await exec('git', ['init', '--quiet', root]);
      await exec('git', ['-C', root, 'add', 'plugins/demo/mcp.json']);
      fs.writeFileSync(path.join(root, '.gitignore'), '/plugins/demo/mcp.json\n');
      if (oversized) fs.truncateSync(mcp, 2 ** 31);
      fs.chmodSync(mcp, mode);
      try {
        const options = oversized ? { timeout: 40_000 } : undefined;
        const results = [{ plugin: 'demo', pluginDir, artifacts: [] }];
        const finding = {
          severity: 'soft',
          code: 'schema-invalid',
          plugin: 'demo',
          message: 'mcp.json is not valid JSON or could not be read',
        } as const;
        const legacy = { build: { results }, validation: { passed: true, findings: [finding] } };
        expect(await publicBuildSnapshot(root, mainCore, false, options)).toStrictEqual(legacy);
        // The Open Plugins validator reports its mcp.json read errors as a soft schema finding.
        const outcome = { result: { results, validation: legacy.validation } };
        expect(await publicBuildSnapshot(root, core, true, options)).toStrictEqual({
          ...legacy,
          outcome,
          failFastOutcome: outcome,
        });
      } finally {
        fs.chmodSync(mcp, 0o644);
      }
    },
  );

  it.skipIf(requiresPermissions).each([
    { entry: 'unused file', checkout: 'Git worktree' },
    { entry: 'empty directory', checkout: 'Git worktree' },
    { entry: 'ignored cache symlink', checkout: 'Git worktree' },
    { entry: 'unused file', checkout: 'source archive' },
    { entry: 'empty directory', checkout: 'source archive' },
    { entry: 'empty directory visited by skill discovery', checkout: 'source archive' },
    { entry: 'unused file', checkout: 'worktree without Git on PATH' },
  ] as const)('preserves a Cursor $entry in a $checkout', async ({ entry, checkout }) => {
    if (mainCore === undefined) throw new Error(mainEntryHint);
    repo = synthRegistryRepo([
      {
        name: 'demo',
        targets: ['cursor'],
        files: { '.cursor-plugin/plugin.json': '{"name":"demo","version":"0.0.1"}' },
      },
    ]);
    const root = repo.repoRoot;
    const pluginDir = path.join(root, 'plugins/demo');
    const input = path.join(
      pluginDir,
      entry === 'empty directory' && checkout === 'source archive' ? 'node_modules' : 'unused',
    );
    const cache = path.join(root, 'cache');
    if (checkout !== 'source archive') await exec('git', ['init', '--quiet', root]);
    if (entry === 'unused file') {
      fs.writeFileSync(input, 'unused', { mode: 0o000 });
    } else if (entry.startsWith('empty directory')) {
      fs.mkdirSync(input, { mode: 0o444 });
    } else {
      fs.writeFileSync(path.join(root, '.gitignore'), '/plugins/demo/unused\n/cache/\n');
      fs.mkdirSync(cache, { mode: 0o000 });
      fs.symlinkSync(cache, input, 'dir');
    }
    try {
      const results = [{ plugin: 'demo', pluginDir, artifacts: [] }];
      const validation = { passed: true, findings: [] };
      const legacy = { build: { results }, validation };
      const marker = path.join(input, '.git');
      const outcome = {
        result: {
          results,
          validation:
            entry === 'empty directory visited by skill discovery'
              ? {
                  passed: false,
                  findings: [
                    {
                      severity: 'hard',
                      code: 'freshness-io',
                      message: `EACCES: permission denied, stat '${marker}' ('${marker}')`,
                    },
                  ],
                }
              : validation,
        },
      };
      const options = { withoutGit: checkout === 'worktree without Git on PATH' };
      expect(await publicBuildSnapshot(root, mainCore, false, options)).toStrictEqual(legacy);
      expect(await publicBuildSnapshot(root, core, true, options)).toStrictEqual({
        ...legacy,
        outcome,
        failFastOutcome: outcome,
      });
    } finally {
      fs.chmodSync(entry === 'ignored cache symlink' ? cache : input, 0o700);
    }
  });

  it.each([
    ['bare .git directory', /fatal: this operation must be run in a work tree/],
    ['GIT_DIR pointing to a bare repository', /fatal: this operation must be run in a work tree/],
    ['GIT_DIR pointing to a missing directory', /fatal: not a git repository:/],
    ['source archive', /fatal: not a git repository \(or any of the parent directories\):/],
    [
      'gitfile pointing to a missing directory',
      /fatal: (gitfile does not point to a valid repository|not a git repository):/,
    ],
    [
      'GIT_CEILING_DIRECTORIES hiding an ancestor checkout',
      /fatal: not a git repository \(or any of the parent directories\):/,
    ],
  ] as const)('uses the filesystem walk for a repository with %s', async (scenario, diagnostic) => {
    if (mainCore === undefined) throw new Error(mainEntryHint);
    repo = synthRegistryRepo([
      {
        ...claude,
        files: { '.claude-plugin/plugin.json': claude.files['.claude-plugin/plugin.json'] },
      },
    ]);
    const parent = repo.repoRoot;
    const root = path.join(parent, 'checkout');
    fs.mkdirSync(root);
    fs.renameSync(path.join(parent, 'plugins'), path.join(root, 'plugins'));
    const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'C' };
    delete env['GIT_DIR'];
    delete env['GIT_WORK_TREE'];
    delete env['GIT_CEILING_DIRECTORIES'];
    delete env['GIT_IMPLICIT_WORK_TREE'];
    if (scenario === 'bare .git directory') {
      await exec('git', ['init', '--quiet', '--bare', path.join(root, '.git')], { env });
    } else if (scenario === 'GIT_DIR pointing to a bare repository') {
      const gitDir = path.join(parent, 'bare.git');
      await exec('git', ['init', '--quiet', '--bare', gitDir], { env });
      env['GIT_DIR'] = gitDir;
    } else if (scenario === 'GIT_DIR pointing to a missing directory') {
      env['GIT_DIR'] = path.join(parent, 'missing.git');
    } else if (scenario === 'gitfile pointing to a missing directory') {
      fs.writeFileSync(path.join(root, '.git'), 'gitdir: ../missing.git\n');
    } else if (scenario === 'GIT_CEILING_DIRECTORIES hiding an ancestor checkout') {
      await exec('git', ['init', '--quiet', parent], { env });
      const worktree = await exec('git', ['rev-parse', '--is-inside-work-tree'], {
        cwd: root,
        env,
      });
      expect(worktree.stdout.trim()).toBe('true');
      env['GIT_CEILING_DIRECTORIES'] = parent;
    }
    const listing = spawnSync(
      'git',
      [
        'ls-files',
        '--cached',
        '--others',
        '--exclude-standard',
        '-z',
        '--',
        ':(glob,icase)**/SKILL.md',
      ],
      { cwd: root, env, encoding: 'utf8' },
    );
    expect(listing.status).toBe(128);
    expect(listing.stderr).toMatch(diagnostic);

    const validate = { result: { findings: [], passed: true } };
    const results = [{ plugin: 'demo', pluginDir: path.join(root, 'plugins/demo'), artifacts: [] }];
    const expected = { build: { result: results }, validate };
    expect(await commandSnapshot(root, mainCore, 'build', undefined, true, env)).toStrictEqual(
      expected,
    );
    expect(await commandSnapshot(root, core, 'build', undefined, true, env)).toStrictEqual(
      expected,
    );
    const outcome = await commandSnapshot(root, core, 'buildWithOutcome', undefined, false, env);
    const failFastOutcome = await commandSnapshot(
      root,
      core,
      'buildWithOutcome',
      undefined,
      true,
      env,
    );
    expect([outcome, failFastOutcome]).toStrictEqual([expected, expected]);
  });

  it.skipIf(requiresPermissions)('reports an inaccessible Git work tree', async () => {
    if (mainCore === undefined) throw new Error(mainEntryHint);
    repo = synthRegistryRepo([claude]);
    const root = repo.repoRoot;
    const gitDir = path.join(root, '.git');
    const workTree = path.join(gitDir, 'work-tree');
    await exec('git', ['init', '--quiet', root]);
    fs.mkdirSync(workTree, { mode: 0o000 });
    const env = { ...process.env, GIT_DIR: gitDir, GIT_WORK_TREE: workTree, LC_ALL: 'C' };
    try {
      const legacy = await commandSnapshot(root, mainCore, 'build', undefined, true, env);
      expect(legacy.validate?.result).toStrictEqual({ findings: [], passed: true });
      for (const failFast of [false, true]) {
        const outcome = await commandSnapshot(
          root,
          core,
          'buildWithOutcome',
          undefined,
          failFast,
          env,
        );
        expect(outcome).toStrictEqual({
          build: legacy.build,
          validate: {
            result: {
              passed: false,
              findings: [
                {
                  severity: 'hard',
                  code: 'freshness-io',
                  message: `fatal: this operation must be run in a work tree ('${root}')`,
                },
              ],
            },
          },
        });
      }
    } finally {
      fs.chmodSync(workTree, 0o700);
    }
  });

  it('returns the Kiro migration advisory for a legacy power', async () => {
    repo = synthRegistryRepo([
      {
        name: 'demo',
        targets: ['kiro'],
        files: {
          'POWER.md': '---\nname: demo\ndescription: Demo power\nversion: 0.0.1\n---\n# Demo\n',
        },
      },
    ]);
    const { legacy, outcome } = await parity(repo.repoRoot);
    const expected = {
      passed: true,
      findings: [
        {
          severity: 'soft',
          code: 'schema-invalid',
          plugin: 'demo',
          message:
            'POWER.md uses the legacy Kiro power format; migrate to plugin.json and Agent Plugins mcp.json',
          hint: 'see https://kiro.dev/docs/powers/create/',
        },
      ],
    };
    expect(legacy.validation).toStrictEqual(expected);
    expect(outcome.validation).toStrictEqual(expected);
  });

  it.skipIf(requiresPermissions).each(['separate', 'shared'])(
    'reports denied plugin markers with %s parent directories',
    async (parents) => {
      if (mainCore === undefined) throw new Error(mainEntryHint);
      repo = synthRegistryRepo([claude]);
      const root = repo.repoRoot;
      const plugin = path.join(root, 'plugins/demo');
      const config = path.join(plugin, 'aipm.config.ts');
      const manifest = path.join(plugin, '.claude-plugin/plugin.json');
      const configDir = path.join(root, 'node_modules/config');
      const manifestDir =
        parents === 'separate' ? path.join(root, 'node_modules/manifests') : configDir;
      const dirs = new Set([configDir, manifestDir]);
      for (const dir of dirs) fs.mkdirSync(dir, { recursive: true });
      fs.renameSync(config, path.join(configDir, 'aipm.config.ts'));
      fs.renameSync(manifest, path.join(manifestDir, 'plugin.json'));
      fs.symlinkSync(path.join(configDir, 'aipm.config.ts'), config);
      fs.symlinkSync(path.join(manifestDir, 'plugin.json'), manifest);
      for (const dir of dirs) fs.chmodSync(dir, 0);
      try {
        expect(() => fs.statSync(config)).toThrow(`EACCES: permission denied, stat '${config}'`);
        expect(() => fs.statSync(manifest)).toThrow(
          `EACCES: permission denied, stat '${manifest}'`,
        );
        const legacy = { build: { results: [] }, validation: { passed: true, findings: [] } };
        expect(await publicBuildSnapshot(root, mainCore, false)).toStrictEqual(legacy);
        const result = {
          results: [],
          validation: {
            passed: false,
            findings: [
              {
                severity: 'hard',
                code: 'freshness-io',
                message: `EACCES: permission denied, stat '${config}' ('${config}')`,
              },
              ...(parents === 'separate'
                ? [
                    {
                      severity: 'hard',
                      code: 'freshness-io',
                      message: `EACCES: permission denied, stat '${manifest}' ('${manifest}')`,
                    },
                  ]
                : []),
            ],
          },
        };
        expect(await publicBuildSnapshot(root, core, true)).toStrictEqual({
          ...legacy,
          outcome: { result },
          failFastOutcome: { result },
        });
      } finally {
        for (const dir of dirs) fs.chmodSync(dir, 0o755);
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'uses the caller locale when Git lists repository skills',
    async () => {
      if (mainCore === undefined) throw new Error(mainEntryHint);
      repo = synthRegistryRepo([]);
      const root = repo.repoRoot;
      await exec('git', ['init', '--quiet', root]);
      fs.mkdirSync(path.join(root, 'plugins'));
      const skill = 'scratch/guide/SKILL.md';
      fs.mkdirSync(path.dirname(path.join(root, skill)), { recursive: true });
      fs.writeFileSync(path.join(root, skill), '---\nname: guide\ndescription: Guide\n---\n');

      const excludes = path.join(root, 'excludes');
      fs.writeFileSync(excludes, 'scratch/\n');
      const bin = path.join(root, 'bin');
      fs.mkdirSync(bin);
      fs.writeFileSync(
        path.join(bin, 'git'),
        `#!/bin/sh
PATH="$AIPM_TEST_GIT_PATH"
if [ "$1" = ls-files ] && [ "$LC_ALL" = C ]; then
  exec git -c "core.excludesFile=$AIPM_TEST_GIT_EXCLUDES" "$@"
fi
exec git "$@"
`,
        { mode: 0o755 },
      );
      const gitPath = process.env['PATH'] ?? '/usr/bin:/bin';
      const env = {
        ...process.env,
        AIPM_TEST_GIT_PATH: gitPath,
        AIPM_TEST_GIT_EXCLUDES: excludes,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        XDG_CONFIG_HOME: bin,
        PATH: bin + path.delimiter + gitPath,
        LC_ALL: 'C.UTF-8',
      };
      const args = [
        'ls-files',
        '--cached',
        '--others',
        '--exclude-standard',
        '-z',
        '--',
        ':(glob,icase)**/SKILL.md',
      ];
      expect((await exec('git', args, { cwd: root, env })).stdout).toBe(skill + '\0');
      expect((await exec('git', args, { cwd: root, env: { ...env, LC_ALL: 'C' } })).stdout).toBe(
        '',
      );

      const validate = {
        result: {
          passed: false,
          findings: [
            {
              severity: 'hard',
              code: 'unpublished-skill-installable',
              message:
                "scratch/guide/SKILL.md: skill 'guide' is not part of any published plugin, but is installable by anyone through channels that scan the repository for SKILL.md files (e.g. `npx skills add`).",
              hint: "Decide who this skill is for. If it is for contributors to this repository, add a `metadata:` block containing `internal: true` to the frontmatter of scratch/guide/SKILL.md. If it is for users of the published plugin, move it into that plugin's `skills/` directory instead.",
            },
          ],
        },
      };
      const expected = { build: { result: [] }, validate };
      expect(await commandSnapshot(root, mainCore, 'build', undefined, true, env)).toStrictEqual(
        expected,
      );
      expect(await commandSnapshot(root, core, 'validate', undefined, true, env)).toStrictEqual({
        validate,
      });
      for (const failFast of [false, true]) {
        expect(
          await commandSnapshot(root, core, 'buildWithOutcome', undefined, failFast, env),
        ).toStrictEqual(expected);
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'keeps ignored skills out of a Git listing with large stderr output',
    async () => {
      if (mainCore === undefined) throw new Error(mainEntryHint);
      repo = synthRegistryRepo([]);
      const root = repo.repoRoot;
      await exec('git', ['init', '--quiet', root]);
      fs.mkdirSync(path.join(root, 'plugins'));
      fs.writeFileSync(path.join(root, '.gitignore'), 'notes/\n');
      fs.mkdirSync(path.join(root, 'notes'));
      fs.writeFileSync(
        path.join(root, 'notes/SKILL.md'),
        '---\nname: notes\ndescription: Notes\n---\n',
      );

      const bin = path.join(root, 'bin');
      fs.mkdirSync(bin);
      const warning = "warning: unable to access '.gitignore': Permission denied";
      fs.writeFileSync(
        path.join(bin, 'git'),
        `#!/bin/sh
PATH="$AIPM_TEST_GIT_PATH"
if [ "$1" = ls-files ]; then
  printf '%s\\n' "${warning}" >&2
  head -c 68157440 /dev/zero >&2
  printf '\\nwarning: could not open directory notes/\\n' >&2
fi
exec git "$@"
`,
        { mode: 0o755 },
      );
      const gitPath = process.env['PATH'] ?? '/usr/bin:/bin';
      const env = {
        ...process.env,
        AIPM_TEST_GIT_PATH: gitPath,
        PATH: bin + path.delimiter + gitPath,
      };
      const legacy = { validate: { result: { passed: true, findings: [] } } };
      expect(await commandSnapshot(root, mainCore, 'validate', undefined, true, env)).toStrictEqual(
        legacy,
      );
      expect(await commandSnapshot(root, core, 'validate', undefined, true, env)).toStrictEqual(
        legacy,
      );
      expect(
        await commandSnapshot(root, core, 'buildWithOutcome', undefined, true, env),
      ).toStrictEqual({
        build: { result: [] },
        validate: {
          result: {
            passed: false,
            findings: [
              {
                severity: 'hard',
                code: 'freshness-io',
                message: `${warning} ('${root}')`,
              },
            ],
          },
        },
      });
    },
  );

  it('reports a registry cleanup error when fail-fast is disabled', async () => {
    if (mainCore === undefined) throw new Error(mainEntryHint);
    repo = synthRegistryRepo([], { name: 'demo' });
    const root = repo.repoRoot;
    fs.mkdirSync(path.join(root, 'plugins'));
    const orphan = path.join(root, '.claude-plugin/marketplace.json');
    fs.mkdirSync(orphan, { recursive: true });
    const message = `Path is a directory: rm returned EISDIR (is a directory) ${orphan}`;
    const legacy = { build: { rejection: { code: 'ERR_FS_EISDIR', message } } };
    expect(await commandSnapshot(root, mainCore, 'build')).toStrictEqual(legacy);
    expect(await commandSnapshot(root, core, 'build')).toStrictEqual(legacy);
    expect(await commandSnapshot(root, core, 'buildWithOutcome')).toStrictEqual(legacy);
    expect(await commandSnapshot(root, core, 'buildWithOutcome', undefined, false)).toStrictEqual({
      build: { result: [] },
      validate: {
        result: {
          passed: false,
          findings: [
            { severity: 'hard', code: 'freshness-io', message: `${message} ('${orphan}')` },
          ],
        },
      },
    });
  });

  it.skipIf(requiresPermissions)('reports a denied config lookup in a Git checkout', async () => {
    if (mainCore === undefined) throw new Error(mainEntryHint);
    repo = synthRegistryRepo([claude]);
    const root = repo.repoRoot;
    const plugin = path.join(root, 'plugins/demo');
    const config = path.join(plugin, 'aipm.config.ts');
    await exec('git', ['init', '--quiet', root]);
    await exec('git', ['-C', root, 'add', 'plugins/demo/aipm.config.ts']);
    fs.chmodSync(plugin, 0);
    try {
      expect(() => fs.statSync(config)).toThrow(`EACCES: permission denied, stat '${config}'`);
      expect(await publicBuildSnapshot(root, mainCore, false)).toStrictEqual({
        build: { results: [] },
        validation: { passed: true, findings: [] },
      });
      const result = {
        results: [],
        validation: {
          passed: false,
          findings: [
            {
              severity: 'hard',
              code: 'freshness-io',
              message: `EACCES: permission denied, stat '${config}' ('${config}')`,
            },
            {
              severity: 'hard',
              code: 'freshness-io',
              message: `warning: could not open directory 'plugins/demo/': Permission denied ('${root}')`,
            },
          ],
        },
      };
      expect(await publicBuildSnapshot(root, core, true)).toStrictEqual({
        build: { results: [] },
        validation: { passed: true, findings: [] },
        outcome: { result },
        failFastOutcome: { result },
      });
    } finally {
      fs.chmodSync(plugin, 0o755);
    }
  });

  it.skipIf(process.platform === 'win32')(
    'records empty directories in generated bundles',
    async () => {
      repo = synthRegistryRepo([
        {
          name: 'demo',
          targets: ['gemini'],
          files: { 'gemini-extension.json': '{"name":"demo","version":"0.0.1"}' },
        },
      ]);
      const root = repo.repoRoot;
      const bundle = path.join(root, 'dist/gemini/demo');
      const empty = path.join(bundle, 'skills');
      fs.mkdirSync(path.join(root, 'plugins/demo/skills'), { mode: 0o700 });
      const { legacy, outcome } = await parity(root, 'process.umask(0o022);');
      for (const result of [legacy, outcome]) {
        expect(result.entries[empty]).toBeUndefined();
        expect(result.bundles.entries[bundle]).toStrictEqual({ kind: 'directory' });
        expect(result.bundles.entries[empty]).toStrictEqual({ kind: 'directory' });
        expect(result.bundles.modes[empty]).toBe(0o755);
        expect(result.bundles.bytes[bundle]).toStrictEqual({
          'gemini-extension.json': 'eyJuYW1lIjoiZGVtbyIsInZlcnNpb24iOiIwLjAuMSJ9',
          skills: {},
        });
      }
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'preserves the Gemini manifest rejection when orphan cleanup removes the temp directory symlink',
    async () => {
      if (mainCore === undefined) throw new Error(mainEntryHint);
      repo = synthRegistryRepo(
        [{ name: 'demo', targets: ['gemini'], files: { 'gemini-extension.json': '{}' } }],
        { name: 'workspace' },
      );
      const root = repo.repoRoot;
      const scratch = path.join(root, 'tmp');
      const alias = path.join(root, 'GEMINI.md');
      const ownership = path.join(root, '.aipm/generated-root.json');
      fs.writeFileSync(
        path.join(root, 'plugins/demo/aipm.config.ts'),
        "export default { version: '0.0.1', targets: ['gemini'] };",
      );
      fs.writeFileSync(
        path.join(root, 'aipm.workspace.ts'),
        "export default { marketplace: { name: 'workspace' } };",
      );
      fs.mkdirSync(scratch);
      fs.mkdirSync(path.dirname(ownership));
      const legacy = copyCompiledCore(
        mainCore,
        path.join(scratch, 'main'),
        packageMetadata(mainCore).version,
      );
      const candidate = copyCompiledCore(
        core,
        path.join(scratch, 'core'),
        packageMetadata(core).version,
      );
      // Keep Jiti's caches next to the compiled modules so they do not recreate the temp path.
      for (const entry of [legacy, candidate]) {
        fs.mkdirSync(new URL('pipeline/node_modules', entry));
      }
      const output = await runProbe(
        root,
        `
        import fs from 'node:fs';
        import { build as main } from ${JSON.stringify(legacy)};
        import { build, buildWithOutcome } from ${JSON.stringify(candidate)};
        const root = process.argv[1];
        const alias = ${JSON.stringify(alias)};
        process.env.TMPDIR = alias;
        async function reject(operation) {
          fs.symlinkSync(${JSON.stringify(scratch)}, alias, 'dir');
          fs.writeFileSync(${JSON.stringify(ownership)}, '{"version":1,"paths":["GEMINI.md","gemini-extension.json"]}');
          try {
            await operation(root, { failFast: true });
          } catch (error) {
            return {
              keys: Reflect.ownKeys(error).map(String),
              hasErrorPrototype: Object.getPrototypeOf(error) === Error.prototype,
              message: error.message,
              cause: error.cause === undefined ? null : error.cause,
              removedOrphan: !fs.existsSync(alias),
            };
          }
          throw new Error('Expected build to reject');
        }
        console.log(JSON.stringify({
          main: await reject(main),
          build: await reject(build),
          outcome: await reject(buildWithOutcome),
        }));
        `,
      );
      const rejection = {
        keys: ['stack', 'message'],
        hasErrorPrototype: true,
        message:
          'Build produced 1 hard validation finding(s):\n' +
          '  [demo] schema-invalid: gemini-extension.json failed schema validation: ' +
          'name: Invalid input: expected string, received undefined',
        cause: null,
        removedOrphan: true,
      };
      expect(JSON.parse(output)).toStrictEqual({
        main: rejection,
        build: rejection,
        outcome: rejection,
      });
    },
  );

  it.skipIf(process.platform === 'win32')(
    'preserves the Claude manifest rejection when root cleanup leaves a dangling Kiro agent',
    async () => {
      if (mainCore === undefined) throw new Error(mainEntryHint);
      repo = synthRegistryRepo(
        [
          { ...claude, files: { '.claude-plugin/plugin.json': '{' } },
          {
            name: 'power',
            targets: ['kiro'],
            files: { 'plugin.json': '{"name":"power","version":"0.0.1","description":"Power"}' },
          },
        ],
        { name: 'workspace' },
      );
      const root = repo.repoRoot;
      const orphan = path.join(root, 'GEMINI.md');
      const ownership = path.join(root, '.aipm/generated-root.json');
      const agent = path.join(root, 'plugins/power/agents/example.md');
      fs.mkdirSync(path.dirname(agent), { recursive: true });
      fs.mkdirSync(path.dirname(ownership), { recursive: true });
      fs.symlinkSync(orphan, agent);
      const output = await runProbe(
        root,
        `
        import fs from 'node:fs';
        import { build as main } from ${JSON.stringify(mainCore)};
        import { build, buildWithOutcome } from ${JSON.stringify(core)};
        const orphan = ${JSON.stringify(orphan)};
        async function reject(operation) {
          fs.writeFileSync(orphan, '---\\nname: example\\ndescription: Example agent\\n---\\nBody\\n');
          fs.writeFileSync(${JSON.stringify(ownership)}, '{"version":1,"paths":["GEMINI.md"]}');
          try {
            await operation(${JSON.stringify(path.join(root, 'plugins/demo'))}, { failFast: true });
          } catch (error) {
            return {
              keys: Reflect.ownKeys(error).map(String),
              hasErrorPrototype: Object.getPrototypeOf(error) === Error.prototype,
              message: error.message,
              cause: error.cause ?? null,
              removedOrphan: !fs.existsSync(orphan),
            };
          }
          throw new Error('Expected build to reject');
        }
        console.log(JSON.stringify({
          main: await reject(main),
          build: await reject(build),
          outcome: await reject(buildWithOutcome),
        }));
        `,
      );
      const rejection = {
        keys: ['stack', 'message'],
        hasErrorPrototype: true,
        message:
          'Build produced 1 hard validation finding(s):\n' +
          '  [demo] schema-invalid: .claude-plugin/plugin.json is not valid JSON',
        cause: null,
        removedOrphan: true,
      };
      expect(JSON.parse(output)).toStrictEqual({
        main: rejection,
        build: rejection,
        outcome: rejection,
      });
    },
  );

  it('reports a post-build root bundle directory failure after standalone validation succeeds', async () => {
    if (mainCore === undefined) throw new Error(mainEntryHint);
    repo = synthRegistryRepo(
      [
        {
          name: 'demo',
          targets: ['gemini'],
          files: { 'gemini-extension.json': '{"name":"demo","version":"0.0.1"}' },
        },
      ],
      { name: 'workspace' },
    );
    const root = repo.repoRoot;
    const pluginDir = path.join(root, 'plugins/demo');
    const prefix = path.join(os.tmpdir(), 'aipm-root-gemini-');
    const output = await runProbe(
      root,
      `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { build as main } from ${JSON.stringify(mainCore)};
      import { buildWithOutcome } from ${JSON.stringify(core)};
      const prefix = ${JSON.stringify(prefix)};
      const mkdtemp = fs.mkdtempSync;
      let attempts;
      fs.mkdtempSync = (file, ...args) => {
        if (file === prefix && ++attempts === 2) {
          throw Object.assign(new Error('Cannot create root bundle directory'), { code: 'EACCES' });
        }
        return mkdtemp(file, ...args);
      };
      syncBuiltinESMExports();
      async function run(operation, failFast) {
        attempts = 0;
        const result = await operation(process.argv[1], { failFast });
        return { attempts, result };
      }
      console.log(JSON.stringify({
        main: await run(main, true),
        failFast: await run(buildWithOutcome, true),
        outcome: await run(buildWithOutcome, false),
      }, (key, value) => key === 'durationMs' ? undefined : value));
      `,
    );
    const results = [
      {
        plugin: 'demo',
        pluginDir,
        artifacts: [
          {
            path: path.join(root, 'dist/gemini/demo/gemini-extension.json'),
            source: 'demo',
            target: 'gemini',
          },
          { path: path.join(root, 'gemini-extension.json'), target: 'gemini' },
          { path: path.join(root, '.aipm/generated-root.json'), target: 'shared' },
        ],
      },
    ];
    const outcome = {
      attempts: 3,
      result: {
        results,
        validation: {
          passed: false,
          findings: [
            {
              severity: 'hard',
              code: 'freshness-io',
              message: `Cannot create root bundle directory ('${prefix}')`,
            },
          ],
        },
      },
    };
    expect(JSON.parse(output)).toStrictEqual({
      main: { attempts: 2, result: results },
      failFast: outcome,
      outcome,
    });
  });

  it.skipIf(process.platform !== 'linux')(
    'keeps completed plugin results when reading a Claude hooks directory fails',
    async () => {
      repo = synthRegistryRepo([{ ...claude, name: 'alpha' }, claude]);
      const root = repo.repoRoot;
      const hooks = path.join(root, 'plugins/demo/hooks/claude.yaml');
      fs.unlinkSync(hooks);
      fs.mkdirSync(hooks);
      const output = await runProbe(
        root,
        `
        import { build } from ${JSON.stringify(mainCore)};
        import { buildWithOutcome } from ${JSON.stringify(core)};
        const root = process.argv[1];
        const reject = (operation) => operation(root, { failFast: true }).then(
          () => { throw new Error('Expected build to reject'); },
          error => ({
            keys: Reflect.ownKeys(error).map(String),
            hasErrorPrototype: Object.getPrototypeOf(error) === Error.prototype,
            message: error.message,
            code: error.code,
          }),
        );
        const main = await reject(build);
        const failFast = await reject(buildWithOutcome);
        const { results, validation } = await buildWithOutcome(root, { failFast: false });
        console.log(JSON.stringify({
          main, failFast, validation,
          results: results.map(({ plugin, pluginDir, artifacts }) => ({ plugin, pluginDir, artifacts })),
        }));
        `,
      );
      const message = 'EISDIR: illegal operation on a directory, read';
      const rejection = {
        keys: ['stack', 'message', 'errno', 'code', 'syscall'],
        hasErrorPrototype: true,
        message,
        code: 'EISDIR',
      };
      const pluginDir = path.join(root, 'plugins/alpha');
      expect(JSON.parse(output)).toStrictEqual({
        main: rejection,
        failFast: rejection,
        results: [
          {
            plugin: 'alpha',
            pluginDir,
            artifacts: [
              {
                path: path.join(pluginDir, 'hooks/hooks.json.generated'),
                source: 'alpha/hooks/claude.yaml',
                target: 'claude',
              },
              {
                path: path.join(pluginDir, 'hooks/hooks.json'),
                source: 'alpha/hooks/claude.yaml',
                target: 'claude',
              },
            ],
          },
        ],
        validation: {
          passed: false,
          findings: [
            { code: 'freshness-io', severity: 'hard', message: `${message} ('${hooks}')` },
          ],
        },
      });
    },
  );

  const failFastFixtures = [
    'Claude manifest directory',
    'invalid config version',
    'malformed hooks before invalid config',
  ] as const;
  it.skipIf(process.platform !== 'linux').each(failFastFixtures)(
    'preserves the fail-fast rejection for %s',
    async (fixture) => {
      if (mainCore === undefined) throw new Error(mainEntryHint);
      const malformedHooks = fixture === 'malformed hooks before invalid config';
      repo = synthRegistryRepo(
        malformedHooks
          ? [
              { ...claude, name: 'a', files: { ...claude.files, 'hooks/claude.yaml': 'hooks: [' } },
              { ...claude, name: 'b' },
            ]
          : [claude],
      );
      const root = repo.repoRoot;
      const config = path.join(root, 'plugins', malformedHooks ? 'b' : 'demo', 'aipm.config.ts');
      const manifest = path.join(root, 'plugins/demo/.claude-plugin/plugin.json');
      const invalidVersion = fixture !== 'Claude manifest directory';
      if (invalidVersion) {
        fs.writeFileSync(config, "export default { version: 'bad', targets: ['claude'] };\n");
      } else {
        fs.unlinkSync(manifest);
        fs.mkdirSync(manifest);
      }

      const output = await runProbe(
        root,
        `
        import { build } from ${JSON.stringify(mainCore)};
        import { build as legacyBuild, buildWithOutcome } from ${JSON.stringify(core)};
        import { ConfigLoadError as MainConfigLoadError } from ${JSON.stringify(new URL('pipeline/load-config.js', mainCore).href)};
        import { ConfigLoadError } from ${JSON.stringify(new URL('pipeline/load-config.js', core).href)};
        const root = process.argv[1];
        const invalidVersion = ${String(invalidVersion)};
        const describe = (error) => ({
          prototype: Object.getPrototypeOf(error).constructor.name,
          message: error.message,
        });
        async function reject(operation, configErrorPrototype) {
          try {
            await operation(root, { failFast: true });
          } catch (error) {
            const expectedPrototype = invalidVersion ? configErrorPrototype : Error.prototype;
            return {
              error: {
                ...describe(error),
                hasExpectedPrototype: Object.getPrototypeOf(error) === expectedPrototype,
                keys: Reflect.ownKeys(error),
                cause: error.cause === undefined
                  ? null
                  : { ...describe(error.cause), issues: error.cause.issues },
              },
              hasFindings: Object.hasOwn(error, 'findings'),
            };
          }
          throw new Error('Expected build to reject');
        }
        console.log(JSON.stringify({
          main: await reject(build, MainConfigLoadError.prototype),
          legacy: await reject(legacyBuild, ConfigLoadError.prototype),
          outcome: await reject(buildWithOutcome, ConfigLoadError.prototype),
        }, (key, value) => key === 'plugin' && value === undefined ? null : value));
        `,
      );
      const issues = [
        {
          origin: 'string',
          code: 'invalid_format',
          format: 'regex',
          pattern: String(
            /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/,
          ),
          path: ['version'],
          message: 'version must be a valid semver string',
        },
      ];
      const zodMessage = JSON.stringify(issues, null, 2);
      const expectedError = invalidVersion
        ? {
            prototype: 'ConfigLoadError',
            hasExpectedPrototype: true,
            keys: ['stack', 'message', 'cause', 'name'],
            message: `Invalid aipm.config.ts: ${zodMessage}`,
            cause: { prototype: 'ZodError', message: zodMessage, issues },
          }
        : {
            prototype: 'Error',
            hasExpectedPrototype: true,
            keys: ['stack', 'message'],
            message:
              'Build produced 1 hard validation finding(s):\n' +
              '  [demo] schema-invalid: .claude-plugin/plugin.json is not valid JSON',
            cause: null,
          };
      expect(JSON.parse(output)).toStrictEqual({
        main: { error: expectedError, hasFindings: false },
        legacy: { error: expectedError, hasFindings: false },
        outcome: { error: expectedError, hasFindings: false },
      });
    },
  );

  it('preserves a build rejection from the failFast getter', async () => {
    if (mainCore === undefined) throw new Error(mainEntryHint);
    repo = synthRegistryRepo([claude]);
    const manifest = path.join(repo.repoRoot, 'plugins/demo/.claude-plugin/plugin.json');
    const output = await runProbe(
      repo.repoRoot,
      `
      import { writeFileSync } from 'node:fs';
      import { build } from ${JSON.stringify(mainCore)};
      import { buildWithOutcome } from ${JSON.stringify(core)};
      async function settle(operation, getterThrows) {
        const reads = [];
        const cause = new Error('Options unavailable');
        const failure = new TypeError('Cannot read failFast', { cause });
        const options = {
          get forceDowngrade() {
            reads.push('forceDowngrade');
            return false;
          },
          get failFast() {
            if (reads.at(-1) === 'failFast') throw new RangeError('failFast was read twice');
            reads.push('failFast');
            if (getterThrows) throw failure;
            return true;
          },
        };
        try {
          await operation(process.argv[1], options);
        } catch (error) {
          return {
            reads,
            original: error === failure,
            expectedPrototype: Object.getPrototypeOf(error) === (getterThrows ? TypeError : Error).prototype,
            message: error.message,
            sameCause: error.cause === cause,
            cause: error.cause?.message ?? null,
          };
        }
        throw new Error('Expected build to reject');
      }
      const getter = {
        main: await settle(build, true),
        outcome: await settle(buildWithOutcome, true),
      };
      writeFileSync(${JSON.stringify(manifest)}, '{');
      const summary = {
        main: await settle(build, false),
        outcome: await settle(buildWithOutcome, false),
      };
      console.log(JSON.stringify({ getter, summary }));
    `,
    );
    const getter = {
      reads: ['forceDowngrade', 'failFast'],
      original: true,
      expectedPrototype: true,
      message: 'Cannot read failFast',
      sameCause: true,
      cause: 'Options unavailable',
    };
    const summary = {
      reads: ['forceDowngrade', 'failFast'],
      original: false,
      expectedPrototype: true,
      message:
        'Build produced 1 hard validation finding(s):\n' +
        '  [demo] schema-invalid: .claude-plugin/plugin.json is not valid JSON',
      sameCause: false,
      cause: null,
    };
    expect(JSON.parse(output)).toStrictEqual({
      getter: { main: getter, outcome: getter },
      summary: { main: summary, outcome: summary },
    });
  });

  it.skipIf(Number(process.versions.node.split('.')[0]) < 24).each(targetInputs)(
    'preserves the native rejection when the repo config lookup is denied for %s',
    async (target, file, contents) => {
      repo = synthRegistryRepo([{ name: 'demo', targets: [target], files: { [file]: contents } }]);
      const { legacy, outcome, standalone } = await compareCommands(repo.repoRoot, 'repo-config');
      const error = {
        code: 'ERR_ACCESS_DENIED',
        permission: 'FileSystemRead',
        resource: path.join(repo.repoRoot, 'aipm.repo.ts'),
        message:
          'Access to this API has been restricted. Use --allow-fs-read to manage permissions.',
      };
      expect(legacy.build?.rejection).toEqual(error);
      expect(standalone.validate?.rejection).toEqual(error);
      expect(outcome.build?.rejection).toEqual(error);
    },
  );

  it.skipIf(Number(process.versions.node.split('.')[0]) < 24)(
    'builds a generated Claude registry with write access alone',
    async () => {
      repo = synthRegistryRepo([claude], { name: 'demo-marketplace' });
      const destination = path.join(repo.repoRoot, '.claude-plugin/marketplace.json');
      fs.mkdirSync(path.dirname(destination));
      fs.writeFileSync(destination, 'Previous registry');
      const { legacy, outcome } = await compareCommands(repo.repoRoot, 'registry');
      expect(legacy.build?.result?.map(({ plugin }) => plugin)).toEqual(['demo']);
      const registry = legacy.bytes['.claude-plugin/marketplace.json'];
      expect(registry).toBeDefined();
      expect(JSON.parse(Buffer.from(registry ?? '', 'base64').toString('utf8'))).toMatchObject({
        name: 'demo-marketplace',
        plugins: [{ name: 'demo', source: './plugins/demo' }],
      });
      expect(legacy.validate?.rejection).toEqual({
        code: 'ERR_ACCESS_DENIED',
        permission: 'FileSystemRead',
        resource: destination,
        message:
          'Access to this API has been restricted. Use --allow-fs-read to manage permissions.',
      });
      expect(outcome.validate?.result).toEqual({
        passed: false,
        findings: [
          {
            code: 'freshness-io',
            severity: 'hard',
            message: `Access to this API has been restricted. Use --allow-fs-read to manage permissions. ('${destination}')`,
          },
        ],
      });
    },
  );

  describe.each(targetInputs)('%s input parity', (target, file, contents) => {
    it
      .skipIf(requiresPermissions)
      .each(['unreadable', 'write-only', 'directory', 'missing'] as const)(
      'matches main with a %s target input',
      async (kind) => {
        repo = synthRegistryRepo([
          { name: 'demo', targets: [target], files: { [file]: contents } },
        ]);
        const input = path.join(repo.repoRoot, 'plugins/demo', file);
        const prepare = () => {
          switch (kind) {
            case 'unreadable':
              fs.chmodSync(input, 0);
              break;
            case 'write-only':
              fs.chmodSync(input, 0o200);
              break;
            case 'directory':
              fs.unlinkSync(input);
              fs.mkdirSync(input);
              break;
            case 'missing':
              fs.unlinkSync(input);
              break;
          }
        };
        const failFast = await compareCommands(repo.repoRoot, undefined, prepare);
        expect(failFast.legacy.build?.rejection).toBeDefined();
        expect(failFast.outcome).toMatchObject({ build: failFast.legacy.build });
        expect(failFast.outcome.validate).toBeUndefined();

        const { legacy, outcome } = await compareCommands(repo.repoRoot, undefined, prepare, false);
        const buildReadFails =
          target === 'gemini'
            ? kind !== 'directory'
            : (target === 'kiro' || target === 'vercel') && kind !== 'missing';
        if (buildReadFails) {
          expect(legacy.build?.rejection).toBeDefined();
          const plugin = path.join(repo.repoRoot, 'plugins/demo');
          const bundle = path.join(repo.repoRoot, 'dist', target, 'demo');
          const lookup =
            kind === 'missing'
              ? `'${bundle}'`
              : kind === 'directory'
                ? `'${plugin}'`
                : target === 'vercel'
                  ? `'${input}'`
                  : `'${input}' -> '${path.join(bundle, file)}'`;
          const message =
            kind === 'missing'
              ? `ENOENT: no such file or directory, scandir '${bundle}'`
              : kind === 'directory'
                ? 'EISDIR: illegal operation on a directory, read'
                : target === 'vercel'
                  ? `EACCES: permission denied, open '${input}'`
                  : `EACCES: permission denied, copyfile '${input}' -> '${path.join(bundle, file)}'`;
          const completed = {
            plugin: 'demo',
            pluginDir: path.join(repo.repoRoot, 'plugins/demo'),
            artifacts: [],
          };
          expect(outcome.build).toStrictEqual({
            result: target === 'vercel' || kind === 'directory' ? [completed] : [],
          });
          expect(outcome.validate).toStrictEqual({
            result: {
              passed: false,
              findings: [
                { code: 'freshness-io', severity: 'hard', message: `${message} (${lookup})` },
              ],
            },
          });
          return;
        }

        const findings: BuildOutcome['validation']['findings'] = [];
        if (target === 'open-plugins' && (kind === 'missing' || kind === 'directory')) {
          findings.push({
            severity: 'hard',
            code: 'schema-invalid',
            plugin: 'demo',
            message:
              kind === 'missing'
                ? 'plugin.json is missing or unreadable'
                : 'plugin.json must resolve to a regular file',
          });
        }
        if (kind === 'missing') {
          findings.push({
            severity: 'hard',
            code: 'envelope-adherence',
            plugin: 'demo',
            message:
              target === 'vercel'
                ? "Target 'vercel' is in the support envelope but no 'skills/*/SKILL.md' file was found."
                : `Target '${target}' is in the support envelope but required artifact '${target === 'kiro' ? 'plugin.json' : file}' is missing.`,
            hint:
              target === 'vercel'
                ? "Create at least one skill under 'skills/<skill-name>/SKILL.md'."
                : `Create '${target === 'kiro' ? 'plugin.json' : file}' to satisfy the '${target}' target.`,
          });
        } else if (target !== 'open-plugins' || kind !== 'directory') {
          const readError =
            kind === 'directory'
              ? 'EISDIR: illegal operation on a directory, read'
              : `EACCES: permission denied, open '${input}'`;
          const hint =
            target === 'claude'
              ? `fix the JSON syntax in ${input}`
              : target === 'gemini'
                ? 'Ensure gemini-extension.json is valid JSON.'
                : 'Ensure the file is well-formed JSON.';
          findings.push({
            severity: 'hard',
            code: 'schema-invalid',
            plugin: 'demo',
            message:
              target === 'open-plugins'
                ? 'plugin.json is not valid JSON or could not be read'
                : `${file} is not valid JSON${target === 'gemini' ? ': ' + readError : ''}`,
            ...(target === 'open-plugins' ? {} : { hint }),
          });
        }
        expect(outcome.validate).toStrictEqual({ result: { findings, passed: false } });
      },
    );
  });

  it.each(['build', 'freshness'] as const)(
    'reports an escaped Gemini bundler exception during %s',
    async (phase) => {
      if (mainCore === undefined) throw new Error(mainEntryHint);
      repo = synthRegistryRepo([
        {
          name: 'demo',
          targets: ['gemini'],
          files: { 'gemini-extension.json': '{"name":"demo","version":"0.0.1"}' },
        },
      ]);
      const root = repo.repoRoot;
      const pluginDir = path.join(root, 'plugins/demo');
      const destination = path.join(root, 'dist/gemini/demo/gemini-extension.json');
      const output = await runProbe(
        root,
        `
        import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        import * as main from ${JSON.stringify(mainCore)};
        import { buildWithOutcome } from ${JSON.stringify(core)};
        const root = process.argv[1];
        const phase = ${JSON.stringify(phase)};
        const copy = fs.copyFileSync;
        const failure = new Error('Gemini copy interrupted');
        Object.defineProperty(failure, 'path', {
          get() { throw new Error('Cannot describe copy path'); },
        });
        fs.copyFileSync = (source, dest, ...args) => {
          const matches = phase === 'build'
            ? dest === ${JSON.stringify(destination)}
            : dest.includes('aipm-freshness-');
          if (matches) throw failure;
          return copy(source, dest, ...args);
        };
        syncBuiltinESMExports();
        async function settle(operation) {
          try {
            return { result: await operation() };
          } catch (error) {
            return { message: error.message, original: error === failure };
          }
        }
        console.log(JSON.stringify({
          main: await settle(async () => {
            await main.build(root, { failFast: true });
            return main.validate(root);
          }),
          failFast: await settle(() => buildWithOutcome(root, { failFast: true })),
          outcome: await settle(() => buildWithOutcome(root)),
        }, (key, value) => key === 'durationMs' ? undefined : value));
      `,
      );
      const rejection = { message: 'Gemini copy interrupted', original: true };
      const results =
        phase === 'build'
          ? []
          : [
              {
                plugin: 'demo',
                pluginDir,
                artifacts: [{ path: destination, source: 'demo', target: 'gemini' }],
              },
            ];
      const outcome = {
        result: {
          results,
          validation: {
            passed: false,
            findings: [
              {
                severity: 'hard',
                code: 'freshness-io',
                message: `Gemini copy interrupted ('${pluginDir}')`,
              },
            ],
          },
        },
      };
      expect(JSON.parse(output)).toStrictEqual({
        main: rejection,
        failFast: phase === 'build' ? rejection : outcome,
        outcome,
      });
    },
  );

  it.each(['build', 'freshness'] as const)(
    'reports an escaped Claude hook parser exception during %s',
    async (phase) => {
      if (mainCore === undefined) throw new Error(mainEntryHint);
      repo = synthRegistryRepo([claude]);
      const root = repo.repoRoot;
      const hooks = path.join(root, 'plugins/demo/hooks/claude.yaml');
      const output = await runProbe(
        root,
        `
        import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        import * as main from ${JSON.stringify(mainCore)};
        import { buildWithOutcome } from ${JSON.stringify(core)};
        const root = process.argv[1];
        const read = fs.readFileSync;
        let hookReads = 0;
        fs.readFileSync = (file, ...args) => {
          if (file === ${JSON.stringify(hooks)} &&
              ++hookReads ${phase === 'build' ? '<= 2' : '=== 3'}) return 'hooks: false';
          return read(file, ...args);
        };
        syncBuiltinESMExports();
        async function settle(operation) {
          hookReads = 0;
          try {
            const { results, validation } = await operation();
            return { reads: hookReads, plugins: results.map(({ plugin }) => plugin), validation };
          } catch (error) {
            return { reads: hookReads, name: error.name, message: error.message };
          }
        }
        console.log(JSON.stringify({
          main: await settle(() => main.build(root, { failFast: true }).then(results => ({ results }))),
          failFast: await settle(() => buildWithOutcome(root, { failFast: true })),
          outcome: await settle(() => buildWithOutcome(root)),
        }));
        `,
      );
      const message = JSON.stringify(
        [
          {
            expected: 'record',
            code: 'invalid_type',
            path: ['hooks'],
            message: 'Invalid input: expected record, received boolean',
          },
        ],
        null,
        2,
      );
      const rejection = { name: 'ZodError', message };
      const outcome = {
        reads: phase === 'build' ? 2 : 3,
        plugins: phase === 'build' ? [] : ['demo'],
        validation: {
          passed: false,
          findings: [
            { severity: 'hard', code: 'freshness-io', message: `${message} ('${hooks}')` },
          ],
        },
      };
      expect(JSON.parse(output)).toStrictEqual({
        main: phase === 'build' ? { ...rejection, reads: 2 } : { plugins: ['demo'], reads: 2 },
        failFast: phase === 'build' ? { ...rejection, reads: 2 } : outcome,
        outcome,
      });
    },
  );

  it('reports an escaped Gemini bundler exception during root artifact validation', async () => {
    repo = synthRegistryRepo(
      [
        {
          name: 'demo',
          targets: ['gemini'],
          files: { 'gemini-extension.json': '{"name":"demo","version":"0.0.1"}' },
        },
      ],
      { name: 'workspace' },
    );
    const root = repo.repoRoot;
    const output = await runProbe(
      root,
      `
      import fs from 'node:fs';
      import path from 'node:path';
      import { syncBuiltinESMExports } from 'node:module';
      import { buildWithOutcome } from ${JSON.stringify(core)};
      const root = process.argv[1];
      const failure = new Error('Gemini root bundle interrupted');
      const copy = fs.copyFileSync;
      let rootBundles = 0;
      fs.copyFileSync = (source, dest, ...args) => {
        if (path.basename(path.dirname(dest)).startsWith('aipm-root-gemini-') && ++rootBundles === 3) {
          throw failure;
        }
        return copy(source, dest, ...args);
      };
      syncBuiltinESMExports();
      async function run(failFast) {
        rootBundles = 0;
        try {
          const { results, validation } = await buildWithOutcome(root, { failFast });
          return { plugins: results.map(({ plugin }) => plugin), validation };
        } catch (error) {
          return { message: error.message, original: error === failure };
        }
      }
      console.log(JSON.stringify({ failFast: await run(true), outcome: await run(false) }));
      `,
    );
    const outcome = {
      plugins: ['demo'],
      validation: {
        passed: false,
        findings: [
          {
            severity: 'hard',
            code: 'freshness-io',
            message: `Gemini root bundle interrupted ('${path.join(root, 'plugins/demo')}')`,
          },
        ],
      },
    };
    expect(JSON.parse(output)).toStrictEqual({ failFast: outcome, outcome });
  });

  it.skipIf(requiresPermissions)(
    'reports an escaped copy error for a non-writable Gemini bundle',
    async () => {
      repo = synthRegistryRepo([
        {
          name: 'demo',
          targets: ['gemini'],
          files: { 'gemini-extension.json': '{"name":"demo","version":"0.0.1"}' },
        },
      ]);
      const root = repo.repoRoot;
      const bundle = path.join(root, 'dist/gemini/demo');
      const source = path.join(root, 'plugins/demo/gemini-extension.json');
      const destination = path.join(bundle, 'gemini-extension.json');
      const output = await runProbe(
        root,
        `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import * as main from ${JSON.stringify(mainCore)};
      import { buildWithOutcome } from ${JSON.stringify(core)};
      const root = process.argv[1];
      const bundle = ${JSON.stringify(bundle)};
      const destination = ${JSON.stringify(destination)};
      const copy = fs.copyFileSync;
      const open = fs.openSync;
      let failedSource;
      let reopens = 0;
      fs.openSync = (file, ...args) => {
        if (file === failedSource) reopens++;
        return open(file, ...args);
      };
      fs.copyFileSync = (source, dest, ...args) => {
        if (dest !== destination) return copy(source, dest, ...args);
        fs.chmodSync(bundle, 0o555);
        try {
          return copy(source, dest, ...args);
        } catch (error) {
          failedSource = source;
          throw error;
        } finally {
          fs.chmodSync(bundle, 0o755);
        }
      };
      syncBuiltinESMExports();
      async function run(build) {
        failedSource = undefined;
        reopens = 0;
        try {
          await build(root);
          return { resolved: true };
        } catch ({ code, message }) {
          return { code, message, reopens };
        }
      }
      console.log(JSON.stringify({
        main: await run(main.build),
        failFast: await run((root) => buildWithOutcome(root, { failFast: true })),
        outcome: await buildWithOutcome(root),
        reopens,
      }));
    `,
      );
      const rejection = {
        code: 'EACCES',
        reopens: 0,
        message: `EACCES: permission denied, copyfile '${source}' -> '${destination}'`,
      };
      expect(JSON.parse(output)).toStrictEqual({
        main: rejection,
        reopens: 0,
        failFast: rejection,
        outcome: {
          results: [],
          validation: {
            passed: false,
            findings: [
              {
                severity: 'hard',
                code: 'freshness-io',
                message: `${rejection.message} ('${source}' -> '${destination}')`,
              },
            ],
          },
        },
      });
    },
  );

  it.skipIf(process.platform !== 'linux').each(['read-only temp directory', 'long bundle path'])(
    'reports a freshness failure for a %s after a successful build',
    async (fixture) => {
      if (fixture === 'read-only temp directory' && requiresPermissions) return;
      const readOnly = fixture === 'read-only temp directory';
      const command = 'x'.repeat(120) + '.toml';
      repo = synthRegistryRepo([
        {
          name: 'demo',
          targets: ['gemini'],
          files: {
            'gemini-extension.json': '{"name":"demo","version":"0.0.1"}',
            ...(!readOnly && { [`commands/${command}`]: 'prompt = "demo"\n' }),
          },
        },
      ]);
      const root = repo.repoRoot;
      let tmp = path.join(root, 'tmp');
      if (!readOnly) {
        const length = 4016;
        while (tmp.length < length) {
          tmp = path.join(tmp, 't'.repeat(Math.max(1, Math.min(200, length - tmp.length - 1))));
        }
      }
      fs.mkdirSync(tmp, { recursive: true, mode: readOnly ? 0o555 : 0o755 });
      const output = await runProbe(
        root,
        `
        import * as main from ${JSON.stringify(mainCore)};
        import { buildWithOutcome } from ${JSON.stringify(core)};
        const root = process.argv[1];
        process.env.JITI_FS_CACHE = '0';
        process.env.TMPDIR = ${JSON.stringify(tmp)};
        const options = { failFast: true };
        async function settle(operation) {
          try {
            return { result: await operation() };
          } catch ({ code, message }) {
            return { code, message };
          }
        }
        console.log(JSON.stringify({
          build: await settle(() => main.build(root, options)),
          validate: await settle(() => main.validate(root)),
          failFast: await settle(() => buildWithOutcome(root, options)),
          outcome: await settle(() => buildWithOutcome(root)),
        }, (key, value) =>
          key === 'durationMs' ? undefined :
          typeof value === 'string' ? value.replace(/aipm-freshness-(?!XXXXXX)[a-zA-Z0-9]{6}/g, 'aipm-freshness-TEMP') : value,
        ));
      `,
      );
      const prefix = path.join(tmp, 'aipm-freshness-');
      const source = path.join(root, 'plugins/demo/commands', command);
      const destination = path.join(tmp, 'aipm-freshness-TEMP/commands', command);
      const rejection = readOnly
        ? { code: 'EACCES', message: `EACCES: permission denied, mkdtemp '${prefix}XXXXXX'` }
        : {
            code: 'ENAMETOOLONG',
            message: `ENAMETOOLONG: name too long, copyfile '${source}' -> '${destination}'`,
          };
      const files = readOnly
        ? ['gemini-extension.json']
        : [`commands/${command}`, 'gemini-extension.json'];
      const results = [
        {
          plugin: 'demo',
          pluginDir: path.join(root, 'plugins/demo'),
          artifacts: files.map((file) => ({
            path: path.join(root, 'dist/gemini/demo', file),
            source: 'demo',
            target: 'gemini',
          })),
        },
      ];
      const outcome = {
        result: {
          results,
          validation: {
            passed: false,
            findings: [
              {
                code: 'freshness-io',
                severity: 'hard',
                message: `${rejection.message} (${readOnly ? `'${prefix}'` : `'${source}' -> '${destination}'`})`,
              },
            ],
          },
        },
      };
      expect(JSON.parse(output)).toStrictEqual({
        build: { result: results },
        validate: rejection,
        failFast: outcome,
        outcome,
      });
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'preserves the Gemini copy error when the bundle path is too long',
    async () => {
      repo = synthRegistryRepo([
        {
          name: 'demo',
          targets: ['gemini'],
          files: { 'gemini-extension.json': '{"name":"demo","version":"0.0.1"}' },
        },
      ]);
      const root = repo.repoRoot;
      let dist = 'dist';
      while (path.join(root, dist).length < 4016) {
        const remaining = 4016 - path.join(root, dist).length - 1;
        dist = path.join(dist, 'd'.repeat(Math.min(200, Math.max(1, remaining))));
      }
      fs.writeFileSync(
        path.join(root, 'aipm.repo.ts'),
        `export default { distDir: ${JSON.stringify(dist)} };`,
      );
      const command = 'x'.repeat(120) + '.toml';
      const source = path.join(root, 'plugins/demo/commands', command);
      fs.mkdirSync(source, { recursive: true });
      const destination = path.join(root, dist, 'gemini/demo/commands', command);

      const output = await runProbe(
        root,
        `
        import * as main from ${JSON.stringify(mainCore)};
        import { buildWithOutcome } from ${JSON.stringify(core)};
        const root = process.argv[1];
        async function settle(build) {
          try {
            await build(root, { failFast: true });
            return { resolved: true };
          } catch (error) {
            return { code: error.code, message: error.message, hasFindings: Object.hasOwn(error, 'findings') };
          }
        }
        console.log(JSON.stringify({
          main: await settle(main.build),
          outcome: await settle(buildWithOutcome),
        }, (key, value) => key === 'plugin' && value === undefined ? null : value));
        `,
      );
      const rejection = {
        code: 'ENAMETOOLONG',
        message: `ENAMETOOLONG: name too long, copyfile '${source}' -> '${destination}'`,
        hasFindings: false,
      };
      expect(JSON.parse(output)).toStrictEqual({
        main: rejection,
        outcome: rejection,
      });
    },
  );

  it('reports an out-of-envelope entry alongside deeply nested registry data', async () => {
    if (mainCore === undefined || mainCli === undefined) throw new Error(mainEntryHint);
    repo = synthRegistryRepo([
      {
        ...claude,
        targets: ['claude', 'cursor'],
        files: {
          '.claude-plugin/plugin.json': '{"name":"demo","version":"0.0.1"}',
          '.cursor-plugin/plugin.json': '{"name":"demo","version":"0.0.1"}',
        },
      },
    ]);
    const root = repo.repoRoot;
    const entries = '{"plugins":[{"name":"demo","source":"./plugins/demo"}]';
    for (const dir of ['.claude-plugin', '.cursor-plugin']) {
      fs.mkdirSync(path.join(root, dir));
      fs.writeFileSync(path.join(root, dir, 'marketplace.json'), entries + '}');
    }
    const registry = path.join(root, 'marketplace.json');
    fs.writeFileSync(
      registry,
      entries + ',"data":' + '['.repeat(12_000) + '0' + ']'.repeat(12_000) + '}',
    );
    const message = `Plugin 'demo' appears in '${registry}' but target 'open-plugins' is not in the support envelope.`;
    const validation = {
      findings: [
        {
          severity: 'hard',
          code: 'marketplace-registration',
          plugin: 'demo',
          message,
          hint: "Remove 'demo' from the marketplace or add 'open-plugins' to the targets array in aipm.config.ts.",
        },
      ],
      passed: false,
    };
    const build = {
      rejection: `Build produced 1 hard validation finding(s):\n  [demo] marketplace-registration: ${message}`,
    };
    expect(await publicBuildSnapshot(root, mainCore, false)).toEqual({ validation, build });
    expect(await publicBuildSnapshot(root, core, true)).toEqual({
      validation,
      build,
      outcome: {
        result: {
          results: [{ plugin: 'demo', pluginDir: path.join(root, 'plugins/demo'), artifacts: [] }],
          validation,
        },
      },
      failFastOutcome: build,
    });
    const baseline = cliBuildSnapshot(mainCli, root);
    expect(baseline.status).toBe(1);
    expect(baseline.stdout).toContain(message);
    expect(cliBuildSnapshot(cli, root)).toEqual(baseline);
  });

  it.skipIf(process.platform === 'win32')(
    'validates a hook-free workspace after the registry replaces core package metadata',
    async () => {
      if (mainCore === undefined) throw new Error(mainEntryHint);
      repo = synthRegistryRepo(
        [
          {
            ...claude,
            files: { '.claude-plugin/plugin.json': claude.files['.claude-plugin/plugin.json'] },
          },
        ],
        { name: 'workspace' },
      );
      const root = repo.repoRoot;
      fs.writeFileSync(
        path.join(root, 'plugins/demo/aipm.config.ts'),
        "export default { version: '0.0.1', targets: ['claude'] };\n",
      );
      fs.writeFileSync(
        path.join(root, 'aipm.workspace.ts'),
        "export default { marketplace: { name: 'workspace' } };\n",
      );
      const registry = path.join(root, '.claude-plugin/marketplace.json');

      fs.mkdirSync(path.dirname(registry), { recursive: true });

      await withEqualVersionCore(mainCore, core, async (legacyEntry, outcomeEntry) => {
        const probe = async (entry: string, operation: 'build' | 'buildWithOutcome') => {
          const metadata = new URL('../package.json', entry);
          fs.writeFileSync(
            metadata,
            JSON.stringify({ ...packageMetadata(entry), version: '0.11.0' }),
          );
          fs.rmSync(registry, { force: true });
          fs.symlinkSync(metadata, registry);
          return JSON.parse(
            await runProbe(
              root,
              `
              import fs from 'node:fs';
              import * as api from ${JSON.stringify(entry)};
              delete process.env.CI;
              const root = process.argv[1];
              const metadata = new URL('../package.json', ${JSON.stringify(entry)});
              const readMetadata = () => JSON.parse(fs.readFileSync(metadata, 'utf8'));
              const before = readMetadata().version;
              const built = await api.${operation}(root, { failFast: true });
              const registry = readMetadata();
              const legacy = await api.validate(root);
              const registryPath = ${JSON.stringify(registry)};
              fs.unlinkSync(registryPath);
              fs.copyFileSync(metadata, registryPath);
              fs.writeFileSync(metadata, JSON.stringify({ ...registry, version: 7 }));
              const numeric = await api.validate(root);
              console.log(JSON.stringify({
                before,
                hasVersion: Object.hasOwn(registry, 'version'),
                name: registry.name,
                legacy,
                numeric,
                outcome: built.validation,
              }));
              `,
            ),
          ) as unknown;
        };
        const expected = {
          before: '0.11.0',
          hasVersion: false,
          name: 'workspace',
          legacy: { passed: true, findings: [] },
          numeric: { passed: true, findings: [] },
        };
        expect(await probe(legacyEntry, 'build')).toStrictEqual(expected);
        expect(await probe(outcomeEntry, 'buildWithOutcome')).toStrictEqual({
          ...expected,
          outcome: { passed: true, findings: [] },
        });
      });
    },
  );

  it('compares artifact bytes across a core minor release and checks the generator stamps', async () => {
    if (mainCore === undefined) throw new Error(mainEntryHint);
    repo = synthRegistryRepo([claude]);
    const root = repo.repoRoot;
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'aipm-core-versions-'));
    const hooks = path.join(root, 'plugins/demo/hooks/hooks.json');
    const sidecar = hooks + '.generated';
    function versionLine({ bytes }: Snapshot) {
      const content = bytes[sidecar];
      if (typeof content !== 'string') throw new Error(`Expected a hook sidecar at '${sidecar}'`);
      return Buffer.from(content, 'base64')
        .toString('utf8')
        .split('\n')
        .find((line) => line.startsWith('# version: '));
    }
    try {
      const baseline = copyCompiledCore(mainCore, path.join(scratch, 'main'), '0.11.0');
      const candidate = copyCompiledCore(core, path.join(scratch, 'core'), '0.12.0');

      const { legacy, outcome } = await compareBuilds(root, baseline, undefined, candidate);
      expect(versionLine(legacy)).toBe('# version: 0.11.0');
      expect(versionLine(outcome)).toBe('# version: 0.11.0');

      fs.rmSync(hooks);
      fs.rmSync(sidecar);
      const commands = await compareCommands(root, undefined, undefined, true, baseline, candidate);
      const commandStamp = (bytes: Record<string, string>) =>
        Buffer.from(bytes['plugins/demo/hooks/hooks.json.generated'] ?? '', 'base64')
          .toString('utf8')
          .split('\n')
          .find((line) => line.startsWith('# version: '));
      expect(commandStamp(commands.legacy.bytes)).toBe('# version: 0.11.0');
      expect(commandStamp(commands.outcome.bytes)).toBe('# version: 0.11.0');

      for (const [entry, mode, expectedStamp] of [
        [baseline, 'legacy', '# version: 0.11.0'],
        [candidate, 'outcome', '# version: 0.12.0'],
        [mainCore, 'legacy', `# version: ${packageMetadata(mainCore).version}`],
        [core, 'outcome', `# version: ${packageMetadata(core).version}`],
      ] as const) {
        const build = await run(root, entry, mode);
        expect(build.validation).toEqual({ findings: [], passed: true });
        expect(versionLine(build)).toBe(expectedStamp);
        fs.rmSync(hooks);
        fs.rmSync(sidecar);
      }
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('checks artifacts for targets removed from the list returned to callers', async () => {
    if (mainCore === undefined) throw new Error(mainEntryHint);
    repo = synthRegistryRepo([
      {
        name: 'demo',
        targets: ['vercel'],
        files: {
          '.claude-plugin/plugin.json': '{"name":"demo","version":"0.0.1"}',
          'skills/example/SKILL.md':
            '---\nname: example\ndescription: Example skill.\n---\nUse this skill for examples.\n',
        },
      },
    ]);
    const root = repo.repoRoot;
    const manifest =
      "Artifact '.claude-plugin/plugin.json' exists but target 'claude' is not in the support envelope.";
    const directory =
      "Artifact '.claude-plugin' exists but target 'claude' is not in the support envelope.";
    const validation = {
      findings: [
        {
          severity: 'hard',
          code: 'envelope-adherence',
          plugin: 'demo',
          message: manifest,
          hint: "Remove '.claude-plugin/plugin.json' or add 'claude' to the targets array in aipm.config.ts.",
        },
        {
          severity: 'hard',
          code: 'envelope-adherence',
          plugin: 'demo',
          message: directory,
          hint: "Remove '.claude-plugin' or add 'claude' to the targets array in aipm.config.ts.",
        },
      ],
      passed: false,
    };
    const build = {
      rejection: `Build produced 2 hard validation finding(s):\n  [demo] envelope-adherence: ${manifest}\n  [demo] envelope-adherence: ${directory}`,
    };
    expect(await publicBuildSnapshot(root, mainCore, false, { removeFirstTarget: true })).toEqual({
      validation,
      build,
    });
    expect(await publicBuildSnapshot(root, core, true, { removeFirstTarget: true })).toEqual({
      validation,
      build,
      outcome: {
        result: {
          results: [{ plugin: 'demo', pluginDir: path.join(root, 'plugins/demo'), artifacts: [] }],
          validation,
        },
      },
      failFastOutcome: build,
    });
  });

  it('validates empty skill directories without retaining read failures', async () => {
    if (mainCore === undefined) throw new Error(mainEntryHint);
    repo = synthRegistryRepo([
      {
        name: 'demo',
        targets: ['vercel'],
        files: {
          'commands/check.md': '---\ndescription: Check\n---\n',
          'skills/example/SKILL.md':
            '---\nname: example\ndescription: Example skill\n---\n# Example\n',
        },
      },
    ]);
    const plugin = path.join(repo.repoRoot, 'plugins/demo');
    fs.mkdirSync(path.join(plugin, 'skills/empty'));

    for (const entry of [mainCore, core]) {
      const output = await runProbe(
        plugin,
        `
        import fs from 'node:fs';
        import path from 'node:path';
        import { syncBuiltinESMExports } from 'node:module';
        import { validate } from ${JSON.stringify(entry)};
        const plugin = process.argv[1];
        const file = path.join(plugin, 'commands/check.md');
        const failure = Object.assign(new Error('Cannot read command'), { code: 'EACCES' });
        const readFile = fs.readFileSync;
        let attempted = false;
        let recorded = false;
        fs.readFileSync = (input, ...args) => {
          if (input === file) {
            attempted = true;
            throw failure;
          }
          return readFile(input, ...args);
        };
        syncBuiltinESMExports();
        const add = Set.prototype.add;
        const set = Map.prototype.set;
        Set.prototype.add = function (value) {
          if (value === failure) recorded = true;
          return add.call(this, value);
        };
        Map.prototype.set = function (key, value) {
          if (key === file + String.fromCharCode(0) + 'EACCES') recorded = true;
          return set.call(this, key, value);
        };
        const validation = await validate(plugin);
        console.log(JSON.stringify({ attempted, recorded, validation }));
        `,
      );
      expect(JSON.parse(output)).toEqual({
        attempted: true,
        recorded: false,
        validation: { findings: [], passed: true },
      });
    }
  });

  it('accepts binary, set, and timestamp values in skill frontmatter', async () => {
    if (mainCore === undefined || mainCli === undefined) throw new Error(mainEntryHint);
    repo = synthRegistryRepo([
      {
        ...claude,
        files: {
          '.claude-plugin/plugin.json': '{"name":"demo","version":"0.0.1"}',
          'skills/example/SKILL.md': [
            '---',
            'name: example',
            'description: Example skill.',
            'data: !!binary YQ==',
            'options: !!set { example: null }',
            'updated: !!timestamp 2026-10-01',
            '---',
            'Use this skill for examples.',
            '',
          ].join('\n'),
        },
      },
    ]);
    const root = repo.repoRoot;
    const validation = { findings: [], passed: true };
    const results = [{ plugin: 'demo', pluginDir: path.join(root, 'plugins/demo'), artifacts: [] }];
    const build = { results };
    expect(await publicBuildSnapshot(root, mainCore, false)).toEqual({ validation, build });
    const outcome = { result: { results, validation } };
    expect(await publicBuildSnapshot(root, core, true)).toEqual({
      validation,
      build,
      outcome,
      failFastOutcome: outcome,
    });
    const expectedCli = {
      status: 0,
      stderr: '',
      stdout: 'Built 1 plugin(s), 0 artifact(s).\nOK — no findings.\n',
    };
    expect(cliBuildSnapshot(mainCli, root)).toEqual(expectedCli);
    expect(cliBuildSnapshot(cli, root)).toEqual(expectedCli);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'keeps native discovery of an unsearchable directory',
    async () => {
      if (mainCore === undefined || mainCli === undefined) throw new Error(mainEntryHint);
      repo = synthRegistryRepo([{ name: 'demo', targets: ['claude'] }]);
      const root = repo.repoRoot;
      const plugin = path.join(root, 'plugins/demo');
      fs.chmodSync(plugin, 0o600);
      try {
        const validation = { findings: [], passed: true };
        const build = { results: [] };
        expect(await publicBuildSnapshot(root, mainCore, false)).toEqual({ validation, build });
        const config = path.join(plugin, 'aipm.config.ts');
        const gitMarker = path.join(plugin, '.git');
        const outcome = {
          result: {
            results: [],
            validation: {
              passed: false,
              findings: [
                {
                  severity: 'hard',
                  code: 'freshness-io',
                  message: `EACCES: permission denied, stat '${config}' ('${config}')`,
                },
                {
                  severity: 'hard',
                  code: 'freshness-io',
                  message: `EACCES: permission denied, stat '${gitMarker}' ('${gitMarker}')`,
                },
              ],
            },
          },
        };
        expect(await publicBuildSnapshot(root, core, true)).toEqual({
          validation,
          build,
          outcome,
          failFastOutcome: outcome,
        });
        const expectedCli = {
          status: 0,
          stderr: '',
          stdout: 'Built 0 plugin(s), 0 artifact(s).\nOK — no findings.\n',
        };
        expect(cliBuildSnapshot(mainCli, root)).toEqual(expectedCli);
        expect(cliBuildSnapshot(cli, root)).toEqual(expectedCli);
      } finally {
        fs.chmodSync(plugin, 0o700);
      }
    },
  );

  it.each([false, true])(
    'reads the repo config default once per evaluation (classification only: %s)',
    async (classificationOnly) => {
      repo = synthRegistryRepo([claude]);
      const config = `
        const classifying = new Error().stack.includes('classifyRepoSkills');
        const active = !${String(classificationOnly)} || classifying;
        let reads = 0;
        export default Object.defineProperty({}, 'then', {
          get() {
            if (++reads !== 1 && active) throw new Error('Read the repo config default twice');
            if (active) globalThis.defaultReads = (globalThis.defaultReads ?? 0) + 1;
          },
        });
      `;
      const setup = `
        process.env.JITI_TRY_NATIVE = 'false';
        fs.writeFileSync(path.join(root, 'aipm.repo.ts'), ${JSON.stringify(config)});
        process.on('exit', () => {
          if (!globalThis.defaultReads) throw new Error('Expected the config default to be read');
        });
      `;
      const { legacy, io } = await parity(repo.repoRoot, setup);
      const actual = await run(repo.repoRoot, core, 'legacy', setup);
      expect(actual.validation).toEqual(legacy.validation);
      expect(legacy.validation).toEqual({ findings: [], passed: true });
      expect(io).toEqual([]);
    },
  );

  it('reports a repo config default that rejects during skill classification', async () => {
    repo = synthRegistryRepo([claude]);
    const config = path.join(repo.repoRoot, 'aipm.repo.ts');
    const reason = `Could not evaluate ${config}`;
    const { legacy, io } = await parity(
      repo.repoRoot,
      `
      process.env.JITI_TRY_NATIVE = 'false';
      fs.writeFileSync(${JSON.stringify(config)}, [
        'const classifying = new Error().stack.includes("classifyRepoSkills");',
        'if (classifying) globalThis.classificationRuns = (globalThis.classificationRuns ?? 0) + 1;',
        'export default classifying ? Promise.reject(new Error(' + ${JSON.stringify(JSON.stringify(reason))} + ')) : {};',
      ].join('\\n'));
      process.on('exit', () => {
        if (globalThis.classificationRuns !== 1) throw new Error('Expected one rejected default');
      });
      `,
    );
    expect(legacy.validation).toEqual({ findings: [], passed: true });
    expect(io).toEqual([
      { severity: 'hard', code: 'freshness-io', message: `${reason} ('${config}')` },
    ]);
  });

  it('names the repo config when skill classification fails to open its backup', async () => {
    repo = synthRegistryRepo([claude]);
    const config = path.join(repo.repoRoot, 'aipm.repo.ts');
    const backup = config + '.bak';
    const source = `
      import { readFileSync } from 'node:fs';
      if (new Error().stack.includes('classifyRepoSkills')) readFileSync(${JSON.stringify(backup)});
      export default {};
    `;
    const { legacy, outcome, io } = await parity(
      repo.repoRoot,
      `
      process.env.JITI_TRY_NATIVE = 'false';
      fs.writeFileSync(${JSON.stringify(config)}, ${JSON.stringify(source)});
      `,
    );
    expect(legacy.validation).toEqual({ passed: true, findings: [] });
    expect(outcome.validation.passed).toBe(false);
    expect(io).toStrictEqual([
      {
        severity: 'hard',
        code: 'freshness-io',
        message: `ENOENT: no such file or directory, open '${backup}' ('${config}')`,
      },
    ]);
  });

  it.skipIf(process.platform === 'win32')(
    'ignores a plugin alias with a non-directory target parent',
    async () => {
      repo = synthRegistryRepo([claude]);
      const { legacy, outcome, io } = await parity(
        repo.repoRoot,
        `
      fs.writeFileSync(path.join(root, 'plain'), 'regular file');
      fs.symlinkSync('../plain/child', path.join(root, 'plugins/alias'));
      `,
      );
      expect(legacy.validation).toEqual({ passed: true, findings: [] });
      expect(outcome.validation).toEqual(legacy.validation);
      expect(io).toEqual([]);
    },
  );

  it.skipIf(requiresPermissions).each(['configured', 'linked'] as const)(
    'reports a sibling bundle read with no plugin under a %s dist path',
    async (layout) => {
      repo = synthRegistryRepo([
        { ...claude, name: 'alpha', files: { '.claude-plugin/plugin.json': '{"name":"alpha"}' } },
        {
          name: 'beta',
          targets: ['gemini'],
          files: {
            'gemini-extension.json': '{"name":"beta","version":"0.0.1"}',
            'skills/s/SKILL.md': '---\nname: s\ndescription: A skill\n---\n',
          },
        },
      ]);
      const root = repo.repoRoot;
      const main = mainCore;
      if (main === undefined) throw new Error(mainEntryHint);
      const output = path.join(root, 'plugins/alpha/output');
      const file = path.join(
        output,
        layout === 'configured' ? 'gemini/beta' : 'beta',
        'skills/s/SKILL.md',
      );
      const message = `EACCES: permission denied, open '${file}'`;
      if (layout === 'configured') {
        fs.writeFileSync(
          path.join(root, 'aipm.repo.ts'),
          'export default { distDir: "plugins/alpha/output" };',
        );
      } else {
        fs.mkdirSync(output);
        fs.mkdirSync(path.join(root, 'dist'));
        fs.symlinkSync('../plugins/alpha/output', path.join(root, 'dist/gemini'));
      }
      const setup = `
      if (fs.existsSync(${JSON.stringify(file)})) fs.chmodSync(${JSON.stringify(file)}, 0o644);
      await api.build(path.join(root, 'plugins/beta'), options);
      fs.chmodSync(${JSON.stringify(file)}, 0);
    `;
      const alpha = path.join(root, 'plugins/alpha');
      const baseline = await run(root, main, 'legacy', setup, alpha);
      expect(baseline.validation).toEqual({ findings: [], passed: true });
      const outcome = await run(root, core, 'outcome', setup, alpha);
      expect(outcome.validation).toEqual({
        findings: [{ severity: 'hard', code: 'freshness-io', message: `${message} ('${file}')` }],
        passed: false,
      });
      expect(outcome.bytes).toEqual(baseline.bytes);
    },
  );

  it('uses the same filesystem bindings as main for legacy build and validate', async () => {
    repo = synthRegistryRepo([
      { ...claude, files: { '.claude-plugin/plugin.json': '{"name":"demo"}' } },
    ]);
    const main = mainCore;
    if (main === undefined) throw new Error(mainEntryHint);
    const setup = `
      const manifest = path.join(root, 'plugins/demo/.claude-plugin/plugin.json');
      const read = fs.readFileSync;
      fs.readFileSync = (file, ...args) => {
        if (file === manifest) throw new Error('Cannot read manifest');
        return read(file, ...args);
      };
    `;
    const baseline = await run(repo.repoRoot, main, 'legacy', setup);
    expect(baseline.validation).toEqual({ findings: [], passed: true });
    const actual = await run(repo.repoRoot, core, 'legacy', setup);
    expect(actual.validation).toEqual(baseline.validation);
    expect(actual.results.map(({ plugin, artifacts }) => ({ plugin, artifacts }))).toEqual(
      baseline.results.map(({ plugin, artifacts }) => ({ plugin, artifacts })),
    );
  });

  it('reports an aipm.repo.ts getter failure whose message cannot be formatted', async () => {
    repo = synthRegistryRepo([claude]);
    const { legacy, io } = await parity(
      repo.repoRoot,
      `
      process.env.JITI_TRY_NATIVE = 'false';
      fs.writeFileSync(path.join(root, 'aipm.repo.ts'), [
        'const classifying = new Error().stack.includes("classifyRepoSkills");',
        'export default classifying ? { get pluginsRoot() {',
        '  globalThis.classificationGets = (globalThis.classificationGets ?? 0) + 1;',
        '  const error = new Error();',
        '  error.message = Object.create(null);',
        '  throw error;',
        '} } : {};',
      ].join('\\n'));
      process.on('exit', () => {
        if (globalThis.classificationGets !== 1) throw new Error('Expected one config getter call');
      });
      `,
    );
    expect(legacy.validation).toEqual({ findings: [], passed: true });
    expect(io).toEqual([
      {
        code: 'freshness-io',
        severity: 'hard',
        message: "Could not load '" + path.join(repo.repoRoot, 'aipm.repo.ts') + "'.",
      },
    ]);
  });

  it('reports equal config exceptions at both config paths', async () => {
    repo = synthRegistryRepo([
      { name: 'one', targets: ['claude'] },
      { name: 'two', targets: ['claude'] },
    ]);
    const root = repo.repoRoot;
    if (mainCore === undefined) throw new Error(mainEntryHint);
    for (const plugin of ['one', 'two']) {
      fs.writeFileSync(
        path.join(root, 'plugins', plugin, 'aipm.config.ts'),
        "throw new Error('common config error');",
      );
    }
    const probe = (entry: string, mode: 'build' | 'buildWithOutcome') =>
      runProbe(
        root,
        `
        import * as api from ${JSON.stringify(entry)};
        const root = process.argv[1];
        const failure = await api[${JSON.stringify(mode)}](root, { failFast: true }).then(
          () => { throw new Error('Expected build to reject'); },
          error => ({ message: error.message, cause: error.cause?.message }),
        );
        const { findings, passed } = await api.validate(root);
        console.log(JSON.stringify({ ...failure, findings, passed }));
        `,
      );
    const baseline = JSON.parse(await probe(mainCore, 'build')) as {
      message: string;
      findings: ValidationResult['findings'];
      passed: boolean;
    };
    expect(baseline.passed).toBe(false);
    expect(baseline.findings.map(({ code, plugin }) => [code, plugin])).toEqual([
      ['envelope-invalid', 'one'],
      ['envelope-invalid', 'two'],
    ]);
    expect(JSON.parse(await probe(core, 'build'))).toEqual(baseline);
    expect(JSON.parse(await probe(core, 'buildWithOutcome'))).toEqual(baseline);
  });

  it.for([
    ['a config under node_modules/typescript', 'node_modules', undefined, undefined],
    ['a directory config entry', 'directory', undefined, undefined],
    ['native loading enabled with 1', 'native', '1', 1],
    ['tsconfig paths', 'tsconfig', 'false', undefined],
  ] as const)(
    'matches main through the public API for %s',
    async ([, fixture, tryNative, runs], { skip }) => {
      if ((fixture === 'node_modules' || fixture === 'native') && !process.features.typescript)
        skip();
      if (mainCore === undefined) throw new Error(mainEntryHint);
      repo = synthRegistryRepo([
        { ...claude, files: { '.claude-plugin/plugin.json': '{"name":"demo"}' } },
      ]);
      let root = repo.repoRoot;
      if (fixture === 'node_modules') {
        root = path.join(root, 'node_modules/typescript/fixture');
        fs.mkdirSync(root, { recursive: true });
        fs.renameSync(path.join(repo.repoRoot, 'plugins'), path.join(root, 'plugins'));
      }

      const config = path.join(root, 'plugins/demo/aipm.config.ts');
      if (fixture === 'directory') {
        const file = fs.readFileSync(config);
        fs.rmSync(config);
        fs.mkdirSync(config);
        fs.writeFileSync(path.join(config, 'index.ts'), file);
      }
      if (fixture === 'native') {
        fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
        fs.writeFileSync(
          config,
          `
        globalThis.configRuns = (globalThis.configRuns ?? 0) + 1;
        export default { version: '0.0.1', targets: ['claude'] };
      `,
        );
      }

      if (fixture === 'tsconfig') {
        fs.writeFileSync(
          path.join(root, 'tsconfig.json'),
          JSON.stringify({ compilerOptions: { paths: { '@fixture/target': ['./target.ts'] } } }),
        );
        fs.writeFileSync(path.join(root, 'target.ts'), "export const target = 'claude';");
        fs.writeFileSync(
          config,
          `
        import { target } from '@fixture/target';
        export default { version: '0.0.1', targets: [target] };
      `,
        );
      }

      async function invoke(entry: string, method: 'build' | 'validate' | 'buildWithOutcome') {
        const output = await runProbe(
          root,
          `
        ${tryNative === undefined ? 'delete process.env.JITI_TRY_NATIVE;' : `process.env.JITI_TRY_NATIVE = ${JSON.stringify(tryNative)};`}
        ${fixture === 'tsconfig' ? `process.env.JITI_TSCONFIG_PATHS = ${JSON.stringify(path.join(root, 'tsconfig.json'))};` : ''}
        const api = await import(${JSON.stringify(entry)});
        const summarize = (results) => results.map(({ plugin, pluginDir, artifacts }) => ({ plugin, pluginDir, artifacts }));
        const project = {
          build: summarize,
          validate: (result) => result,
          buildWithOutcome: ({ results, validation }) => ({ results: summarize(results), validation }),
        };
        const result = await api.${method}(process.argv[1], { failFast: true }).then(
          result => ({ result: project.${method}(result) }),
          error => ({ rejection: error.message, cause: error.cause?.message, hasFindings: Object.hasOwn(error, 'findings') }),
        );
        console.log(JSON.stringify({ ...result, runs: globalThis.configRuns }));
      `,
        );
        return JSON.parse(output) as {
          result?: unknown;
          rejection?: string;
          cause?: string;
          hasFindings?: boolean;
          runs?: number;
        };
      }

      const mainBuild = await invoke(mainCore, 'build');
      const mainValidation = await invoke(mainCore, 'validate');
      expect(await invoke(core, 'build')).toEqual(mainBuild);
      expect(await invoke(core, 'validate')).toEqual(mainValidation);
      const outcome = await invoke(core, 'buildWithOutcome');
      if (fixture === 'node_modules') {
        expect(mainBuild.rejection).toMatch(
          /Stripping types is currently unsupported for files under node_modules/,
        );
        expect(mainValidation.result).toMatchObject({
          passed: false,
          findings: [{ code: 'envelope-invalid', severity: 'hard', plugin: 'demo' }],
        });
        expect(outcome.rejection).toBe(mainBuild.rejection);
        expect(outcome.cause).toBe(mainBuild.cause);
        expect(outcome.hasFindings).toBe(false);
      } else {
        expect(mainBuild.result).toMatchObject([{ plugin: 'demo' }]);
        expect(mainValidation).toEqual({
          result: { passed: true, findings: [] },
          ...(runs === undefined ? {} : { runs }),
        });
        expect(mainBuild.runs).toBe(runs);
        expect(outcome).toEqual({
          result: { results: mainBuild.result, validation: mainValidation.result },
          ...(runs === undefined ? {} : { runs }),
        });
      }
    },
  );

  it.each([false, true])(
    'preserves a shared CommonJS default getter error (frozen: %s)',
    async (frozen) => {
      if (mainCore === undefined) throw new Error(mainEntryHint);
      repo = synthRegistryRepo([claude, { ...claude, name: 'other' }]);
      const { repoRoot } = repo;
      for (const name of ['demo', 'other']) {
        fs.writeFileSync(
          path.join(repoRoot, 'plugins', name, 'aipm.config.ts'),
          `Object.defineProperty(module.exports, 'default', {
          get() { throw globalThis.configRejection; },
        });`,
        );
      }
      async function probe(entry: string, method: 'build' | 'buildWithOutcome') {
        const output = await runProbe(
          repoRoot,
          `
        import path from 'node:path';
        process.env.JITI_TRY_NATIVE = 'false';
        const { ${method} } = await import(${JSON.stringify(entry)});
        const cause = new Error('config cause');
        const original = new RangeError('broken default', { cause });
        globalThis.configRejection = ${String(frozen)} ? Object.freeze(original) : original;
        const reject = (name) => ${method}(path.join(process.argv[1], 'plugins', name), { failFast: true }).then(
          () => { throw new Error('Expected build to reject'); },
          (error) => ({ error }),
        );
        const first = await reject('demo');
        const second = await reject('other');
        console.log(JSON.stringify([first, second].map(({ error }) => ({
          sameError: error === original,
          samePrototype: Object.getPrototypeOf(error) === RangeError.prototype,
          message: error.message,
          sameCause: error.cause === cause,
          hasFindings: Object.hasOwn(error, 'findings'),
        }))));
        `,
        );
        return JSON.parse(output) as unknown;
      }
      const expected = {
        sameError: true,
        samePrototype: true,
        message: 'broken default',
        sameCause: true,
        hasFindings: false,
      };
      expect(await probe(mainCore, 'build')).toEqual([expected, expected]);
      expect(await probe(core, 'buildWithOutcome')).toEqual([expected, expected]);
    },
  );

  it('records a repo config failure during skill classification without a string message', async () => {
    repo = synthRegistryRepo([claude]);
    const config = path.join(repo.repoRoot, 'aipm.repo.ts');
    fs.writeFileSync(
      config,
      `
      if (new Error().stack.includes('classifyRepoSkills')) {
        globalThis.classificationRuns = (globalThis.classificationRuns ?? 0) + 1;
        throw Object.create(null);
      }
      export default {};
    `,
    );
    const setup = `
      process.env.JITI_TRY_NATIVE = 'false';
      process.on('beforeExit', () => {
        if (globalThis.classificationRuns !== 1) throw new Error('Expected one skill classification');
      });
    `;
    const { legacy, io } = await parity(repo.repoRoot, setup);
    expect((await run(repo.repoRoot, core, 'legacy', setup)).validation).toEqual(legacy.validation);
    expect(legacy.validation).toEqual({ passed: true, findings: [] });
    expect(io).toEqual([
      {
        severity: 'hard',
        code: 'freshness-io',
        message: `Could not read repository input ('${config}')`,
      },
    ]);
  });

  it('skips a Claude agent directory with a Markdown suffix', async () => {
    repo = synthRegistryRepo([claude]);
    fs.mkdirSync(path.join(repo.repoRoot, 'plugins/demo/agents/archive.md'), { recursive: true });
    const { legacy, io } = await parity(repo.repoRoot);
    expect(legacy.validation).toEqual({ passed: true, findings: [] });
    expect((await run(repo.repoRoot, core, 'legacy')).validation).toEqual(legacy.validation);
    expect(io).toEqual([]);
  });

  it('keeps Node filesystem exports and Claude hook artifacts with failFast enabled', async () => {
    repo = synthRegistryRepo([
      {
        ...claude,
        files: { ...claude.files, 'hooks/cursor.yaml': 'hooks: {}\n' },
      },
    ]);
    const { legacy, io } = await parity(
      repo.repoRoot,
      `
      process.env.JITI_TRY_NATIVE = 'false';
      fs.writeFileSync(path.join(root, 'plugins/demo/aipm.config.ts'),
        "import fs, { readFileSync } from 'node:fs'; export default { version: '0.0.1', targets: [fs.readFileSync === readFileSync ? 'claude' : 'vercel'] };");
    `,
    );
    expect(legacy.validation).toEqual({ passed: true, findings: [] });
    expect(
      Object.keys(legacy.bytes)
        .map((file) => path.basename(file))
        .sort(),
    ).toEqual(['hooks.json', 'hooks.json.generated']);
    expect(io).toEqual([]);
  });

  it.skipIf(process.platform !== 'linux')(
    'copies a Gemini context with the native mode before generating marketplace registries',
    async () => {
      repo = synthRegistryRepo([
        claude,
        {
          name: 'gemini',
          targets: ['gemini'],
          files: {
            'gemini-extension.json': '{"name":"gemini","version":"0.0.1"}',
            'GEMINI.md': '# Gemini\n',
          },
        },
      ]);
      const root = repo.repoRoot;
      const context = path.join(root, 'dist/gemini/gemini/GEMINI.md');
      const registry = path.join(root, '.claude-plugin/marketplace.json');
      fs.writeFileSync(
        path.join(root, 'aipm.workspace.ts'),
        `import { statSync } from 'node:fs';
export default { marketplace: { name: statSync(${JSON.stringify(context)}).mode & 0o4000 ? 'mode-set' : 'mode-clear' } };`,
      );

      const { legacy, outcome } = await parity(
        root,
        `fs.chmodSync(path.join(root, 'plugins/gemini/GEMINI.md'), 0o4755);`,
      );
      for (const result of [legacy, outcome]) {
        expect(result.validation).toEqual({ passed: true, findings: [] });
        expect(result.modes[context]).toBe(0o755);
        expect(result.bytes[context]).toBe('IyBHZW1pbmkK');
        const bytes = result.bytes[registry];
        if (typeof bytes !== 'string') throw new Error('Expected the Claude marketplace registry.');
        expect(JSON.parse(Buffer.from(bytes, 'base64').toString('utf8'))).toMatchObject({
          name: 'mode-clear',
        });
      }
    },
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'rejects on an unreadable Claude agent during fail-fast post-build validation',
    async () => {
      repo = synthRegistryRepo([
        { ...claude, files: { ...claude.files, 'agents/demo.md': '# Agent\n' } },
      ]);
      const root = repo.repoRoot;
      const file = path.join(root, 'plugins/demo/agents/demo.md');
      fs.chmodSync(file, 0);
      if (mainCore === undefined) throw new Error(mainEntryHint);

      function rejection(entry: string, method: 'build' | 'buildWithOutcome') {
        return runProbe(
          root,
          `
          import { ${method} } from ${JSON.stringify(entry)};
          await ${method}(process.argv[1], { failFast: true }).then(
            () => console.log(JSON.stringify({ resolved: true })),
            error => console.log(JSON.stringify({
              code: error.code,
              message: error.message,
            })),
          );
        `,
        );
      }

      const cause = `EACCES: permission denied, open '${file}'`;
      expect(JSON.parse(await rejection(mainCore, 'build'))).toEqual({
        code: 'EACCES',
        message: cause,
      });
      expect(JSON.parse(await rejection(core, 'buildWithOutcome'))).toEqual({
        code: 'EACCES',
        message: cause,
      });
    },
  );

  const cursorPlugins = ['one', 'two'].map((name) => ({
    name,
    targets: ['cursor'] as const,
    files: { '.cursor-plugin/plugin.json': JSON.stringify({ name }) },
  }));

  it.skipIf(requiresPermissions)('leaves ignored, undeclared bundle paths alone', async () => {
    repo = synthRegistryRepo(cursorPlugins.slice(0, 1));
    const root = repo.repoRoot;
    const dist = path.join(root, 'dist/kiro');
    const unowned = path.join(dist, 'one');
    fs.mkdirSync(dist, { recursive: true });
    fs.writeFileSync(path.join(root, '.gitignore'), 'dist/\n');
    await exec('git', ['init', '--quiet', root]);

    const { legacy, outcome } = await parity(
      root,
      `
      const native = fs.realpathSync.native;
      let attempted = false;
      fs.realpathSync.native = (file, options) => {
        if (file === ${JSON.stringify(unowned)}) attempted = true;
        return native(file, options);
      };
      fs.chmodSync(${JSON.stringify(dist)}, 0o600);
      process.on('exit', () => {
        fs.chmodSync(${JSON.stringify(dist)}, 0o700);
        if (attempted) process.exitCode = 97;
      });
    `,
    );
    expect(legacy.validation).toEqual({ findings: [], passed: true });
    expect(outcome.validation).toEqual({ findings: [], passed: true });
  });

  it.skipIf(requiresPermissions).each([
    ['one', false],
    ['one', true],
    ['two', false],
    ['two', true],
  ] as const)(
    'reports a write-only Claude registry with %s plugin(s), linked: %s',
    async (count, linked) => {
      const alpha = {
        ...claude,
        name: 'alpha',
        files: { '.claude-plugin/plugin.json': '{"name":"alpha"}' },
      };
      const beta = {
        ...claude,
        name: 'beta',
        files: { '.claude-plugin/plugin.json': '{"name":"beta"}' },
      };
      repo = synthRegistryRepo(count === 'one' ? [alpha] : [alpha, beta], { name: 'workspace' });
      const file = path.join(repo.repoRoot, '.claude-plugin/marketplace.json');
      if (mainCore === undefined) throw new Error(mainEntryHint);
      const output = await runProbe(
        repo.repoRoot,
        `
      import fs from 'node:fs';
      import path from 'node:path';
      import * as main from ${JSON.stringify(mainCore)};
      import { build, buildWithOutcome, validate } from ${JSON.stringify(core)};
      const root = process.argv[1];
      const file = ${JSON.stringify(file)};
      await build(root, { failFast: true });
      if (${String(linked)}) {
        fs.renameSync(file, path.join(root, 'plugins/alpha/marketplace.json'));
        fs.symlinkSync('../plugins/alpha/marketplace.json', file);
      }
      fs.chmodSync(file, 0o200);
      const check = (promise) => promise.then(
        () => ({ resolved: true }),
        ({ code, message }) => ({ code, message }),
      );
      const mainBuild = await check(main.build(root, { failFast: true }));
      const mainValidate = await check(main.validate(root));
      const legacyBuild = await check(build(root, { failFast: true }));
      const legacyValidate = await check(validate(root));
      const { validation } = await buildWithOutcome(root);
      const failFast = (await buildWithOutcome(root, { failFast: true })).validation;
      console.log(JSON.stringify({ mainBuild, mainValidate, legacyBuild, legacyValidate, validation, failFast }));
    `,
      );
      const message = `EACCES: permission denied, open '${file}'`;
      const rejection = { code: 'EACCES', message };
      const findings = [
        { severity: 'hard', code: 'freshness-io', message: `${message} ('${file}')` },
      ];
      expect(JSON.parse(output)).toEqual({
        mainBuild: { resolved: true },
        mainValidate: rejection,
        legacyBuild: { resolved: true },
        legacyValidate: rejection,
        validation: { passed: false, findings },
        failFast: { passed: false, findings },
      });
    },
  );

  it.skipIf(requiresPermissions)(
    'reports an unreadable hand-authored registry at its alias',
    async () => {
      repo = synthRegistryRepo([
        {
          ...claude,
          name: 'alpha',
          files: {
            '.claude-plugin/plugin.json': '{"name":"alpha"}',
            'marketplace.json': '{"name":"alpha-marketplace","plugins":[]}',
          },
        },
      ]);
      const root = repo.repoRoot;
      const registry = path.join(root, '.claude-plugin/marketplace.json');
      const source = path.join(root, 'plugins/alpha/marketplace.json');
      fs.mkdirSync(path.dirname(registry));
      fs.symlinkSync(source, registry);
      const { legacy, outcome } = await parity(
        root,
        `fs.chmodSync(${JSON.stringify(source)}, 0o200);`,
      );
      expect(legacy.validation).toEqual({ passed: true, findings: [] });
      expect(outcome.validation).toEqual({
        passed: false,
        findings: [
          {
            severity: 'hard',
            code: 'freshness-io',
            message: `EACCES: permission denied, open '${registry}' ('${registry}')`,
          },
        ],
      });
    },
  );

  it.skipIf(requiresPermissions)(
    'reports both lookups when a generated registry aliases a skill',
    async () => {
      repo = synthRegistryRepo(
        [
          {
            ...claude,
            name: 'alpha',
            files: {
              '.claude-plugin/plugin.json': '{"name":"alpha"}',
            },
          },
        ],
        { name: 'workspace' },
      );
      const root = repo.repoRoot;
      const registry = path.join(root, '.claude-plugin/marketplace.json');
      const skill = path.join(root, 'plugins/alpha/skills/example/SKILL.md');
      fs.mkdirSync(path.dirname(skill), { recursive: true });
      fs.mkdirSync(path.dirname(registry));
      fs.writeFileSync(skill, '', { mode: 0o200 });
      fs.symlinkSync(skill, registry);

      const output = await runProbe(
        root,
        `
      import { buildWithOutcome } from ${JSON.stringify(core)};
      const { validation, results } = await buildWithOutcome(process.argv[1]);
      console.log(JSON.stringify({ validation, artifacts: results.flatMap(({ artifacts }) => artifacts) }));
    `,
      );
      expect(JSON.parse(output)).toEqual({
        validation: {
          passed: false,
          findings: [
            {
              severity: 'hard',
              code: 'freshness-io',
              message: `EACCES: permission denied, open '${skill}' ('${skill}')`,
            },
            {
              severity: 'hard',
              code: 'freshness-io',
              message: `EACCES: permission denied, open '${registry}' ('${registry}')`,
            },
          ],
        },
        artifacts: [{ path: registry, target: 'claude' }],
      });
    },
  );

  it.skipIf(requiresPermissions).each(['dist', '.'])(
    'rejects an unreadable Cursor rule with distDir %s',
    async (distDir) => {
      repo = synthRegistryRepo(cursorPlugins.slice(0, 1));
      const root = repo.repoRoot;
      const rule = path.join(root, 'plugins/one/rules/example.mdc');
      fs.writeFileSync(
        path.join(root, 'aipm.repo.ts'),
        `export default { distDir: ${JSON.stringify(distDir)} };`,
      );
      fs.mkdirSync(path.dirname(rule));
      fs.writeFileSync(rule, '# Rule', { mode: 0o200 });

      await expect(
        runProbe(
          root,
          `
        import { buildWithOutcome } from ${JSON.stringify(core)};
        await buildWithOutcome(process.argv[1], { failFast: true }).catch(error => {
          console.log(JSON.stringify({ code: error.code, message: error.message, hasFindings: Object.hasOwn(error, 'findings') }));
        });
        `,
        ).then((output: string) => JSON.parse(output) as unknown),
      ).resolves.toStrictEqual({
        code: 'EACCES',
        message: `EACCES: permission denied, open '${rule}'`,
        hasFindings: false,
      });
    },
  );

  it.skipIf(requiresPermissions)(
    'preserves validation with a blocked Cursor rule symlink',
    async () => {
      repo = synthRegistryRepo(cursorPlugins);
      const root = repo.repoRoot;
      const alias = path.join(root, 'plugins/one/rules/alias.mdc');
      const hidden = path.join(root, 'plugins/two/hidden');
      fs.mkdirSync(path.dirname(alias));
      fs.mkdirSync(hidden);
      fs.writeFileSync(path.join(root, 'shared.mdc'), '# Rule\n');
      fs.symlinkSync('../../../shared.mdc', path.join(hidden, 'rule.mdc'));
      fs.symlinkSync('../../two/hidden/rule.mdc', alias);
      expect(fs.realpathSync(alias)).toBe(path.join(root, 'shared.mdc'));
      fs.writeFileSync(path.join(root, '.gitignore'), 'plugins/two/hidden/\n');
      await exec('git', ['init', '--quiet', root]);
      const { legacy, outcome } = await parity(
        root,
        `
      fs.chmodSync(${JSON.stringify(hidden)}, 0o600);
      process.on('exit', () => fs.chmodSync(${JSON.stringify(hidden)}, 0o700));
    `,
      );
      expect(legacy.validation).toEqual({ findings: [], passed: true });
      // Cursor skips symlinked rule entries during directory validation.
      expect(outcome.validation).toStrictEqual({ passed: true, findings: [] });
    },
  );

  it.skipIf(requiresPermissions)(
    'rejects an unreadable rule with an undeclared bundle alias',
    async () => {
      repo = synthRegistryRepo(cursorPlugins);
      const root = repo.repoRoot;
      const rule = path.join(root, 'plugins/two/rules/rule.mdc');
      const bundleDir = path.join(root, 'dist/kiro');
      fs.mkdirSync(bundleDir, { recursive: true });
      fs.symlinkSync('../../plugins/two', path.join(bundleDir, 'one'));
      fs.mkdirSync(path.dirname(rule));
      fs.writeFileSync(rule, '# Rule\n');
      fs.chmodSync(rule, 0);
      try {
        if (mainCore === undefined) throw new Error(mainEntryHint);
        const baseline = await runProbe(
          root,
          `
        import { build, validate } from ${JSON.stringify(mainCore)};
        const root = process.argv[1];
        const check = async (operation) => operation(root).then(
          () => ({ passed: true }),
          (error) => ({ code: error.code, message: error.message }),
        );
        console.log(JSON.stringify({ build: await check(build), validate: await check(validate) }));
      `,
        );
        const failure = { code: 'EACCES', message: `EACCES: permission denied, open '${rule}'` };
        expect(JSON.parse(baseline)).toEqual({ build: failure, validate: failure });
        await expect(
          runProbe(
            root,
            `
          import { buildWithOutcome } from ${JSON.stringify(core)};
          await buildWithOutcome(process.argv[1], { failFast: true }).catch(error => {
            console.log(JSON.stringify({ code: error.code, message: error.message, hasFindings: Object.hasOwn(error, 'findings') }));
          });
          `,
          ).then((output: string) => JSON.parse(output) as unknown),
        ).resolves.toStrictEqual({ ...failure, hasFindings: false });
      } finally {
        fs.chmodSync(rule, 0o600);
      }
    },
  );

  it.skipIf(requiresPermissions)(
    'rejects on an unreadable Cursor rule during fail-fast post-build validation',
    async () => {
      if (mainCore === undefined) throw new Error(mainEntryHint);
      repo = synthRegistryRepo([
        {
          name: 'demo',
          targets: ['cursor'],
          files: { '.cursor-plugin/plugin.json': '{"name":"demo"}', 'rules/test.mdc': '# Rule\n' },
        },
      ]);
      const root = repo.repoRoot;
      const rule = path.join(root, 'plugins/demo/rules/test.mdc');
      fs.chmodSync(rule, 0);
      const rejection = async (entry: string, method: 'build' | 'buildWithOutcome') =>
        JSON.parse(
          await runProbe(
            root,
            `
          import { ${method} } from ${JSON.stringify(entry)};
          const result = await ${method}(process.argv[1], { failFast: true }).then(
            () => ({ resolved: true }),
            error => ({ code: error.code, message: error.message }),
          );
          console.log(JSON.stringify(result));
        `,
          ),
        ) as unknown;
      const cause = `EACCES: permission denied, open '${rule}'`;
      const legacy = { code: 'EACCES', message: cause };
      expect(await rejection(mainCore, 'build')).toEqual(legacy);
      expect(await rejection(core, 'build')).toEqual(legacy);
      expect(await rejection(core, 'buildWithOutcome')).toEqual(legacy);
    },
  );

  it.skipIf(requiresPermissions).each([
    ['notes.md', false],
    ['skills/secret/nested/SKILL.md', true],
  ] as const)(
    'reports unreadable skill lookups through an alias to %s',
    async (target, enumerated) => {
      repo = synthRegistryRepo([{ ...claude, files: { ...claude.files, [target]: '# Notes\n' } }]);
      const root = repo.repoRoot;
      const alias = path.join(root, 'contributor/SKILL.md');
      const source = path.join(root, 'plugins/demo', target);
      fs.mkdirSync(path.dirname(alias));
      fs.symlinkSync(path.relative(path.dirname(alias), source), alias);

      const { legacy, outcome } = await parity(root, `fs.chmodSync(${JSON.stringify(source)}, 0);`);
      const finding = (file: string) => ({
        severity: 'hard',
        code: 'freshness-io',
        message: `EACCES: permission denied, open '${file}' ('${file}')`,
      });
      expect(legacy.validation).toEqual({ passed: true, findings: [] });
      expect(outcome.validation).toEqual({
        passed: false,
        findings: enumerated ? [finding(source)] : [finding(alias)],
      });
    },
  );

  it.skipIf(requiresPermissions)(
    'reports an unreadable generated root artifact without a plugin',
    async () => {
      if (mainCore === undefined) throw new Error(mainEntryHint);
      repo = synthRegistryRepo(
        [
          {
            name: 'demo',
            targets: ['gemini'],
            files: {
              'gemini-extension.json': '{"name":"demo","version":"0.0.1"}',
              'GEMINI.md': '# Gemini\n',
            },
          },
        ],
        { name: 'workspace' },
      );
      const root = repo.repoRoot;
      const file = path.join(root, 'GEMINI.md');
      const probe = async (entry: string, outcome: boolean) =>
        JSON.parse(
          await runProbe(
            root,
            `
          import fs from 'node:fs';
          import * as api from ${JSON.stringify(entry)};
          const root = process.argv[1];
          const file = ${JSON.stringify(file)};
          const options = { failFast: true };
          await api.build(root, options);
          fs.chmodSync(file, 0o200);
          const validation = ${
            outcome
              ? '(await api.buildWithOutcome(root)).validation'
              : `
            (await api.build(root, options),
              await api.validate(root).catch(error => ({ code: error.code, message: error.message })))
          `
          };
          const failFast = ${String(outcome)}
            ? (await api.buildWithOutcome(root, options)).validation
            : undefined;
          const mode = fs.statSync(file).mode & 0o7777;
          fs.chmodSync(file, 0o600);
          console.log(JSON.stringify({ validation, failFast, mode, contents: fs.readFileSync(file, 'utf8') }));
        `,
          ),
        ) as unknown;
      const message = `EACCES: permission denied, open '${file}'`;
      const artifact = { mode: 0o200, contents: '# Gemini\n' };
      expect(await probe(mainCore, false)).toEqual({
        ...artifact,
        validation: { code: 'EACCES', message },
      });
      const validation = {
        passed: false,
        findings: [{ severity: 'hard', code: 'freshness-io', message: `${message} ('${file}')` }],
      };
      expect(await probe(core, true)).toEqual({ ...artifact, failFast: validation, validation });
    },
  );

  it.skipIf(process.platform === 'win32').each(['main', 'core'])(
    'detects an emitted file mode difference using %s as the baseline',
    async (baseline) => {
      repo = synthRegistryRepo([claude]);
      const hooks = path.join(repo.repoRoot, 'plugins/demo/hooks/hooks.json');
      await expect(
        compareBuilds(
          repo.repoRoot,
          baseline === 'main' ? (mainCore ?? core) : core,
          "process.umask(role === 'legacy' ? 0o022 : 0o077);",
        ),
      ).rejects.toMatchObject({
        actual: expect.objectContaining({ [hooks]: 0o600 }) as unknown,
        expected: expect.objectContaining({ [hooks]: 0o644 }) as unknown,
      });
    },
  );

  it('copies a Gemini context supplied as a directory', async () => {
    repo = synthRegistryRepo([
      {
        name: 'demo',
        targets: ['gemini'],
        files: { 'gemini-extension.json': '{"name":"demo","version":"0.0.1"}' },
      },
    ]);
    const { legacy, outcome, io } = await parity(
      repo.repoRoot,
      `
      const context = path.join(root, 'plugins/demo/GEMINI.md');
      fs.mkdirSync(context);
      fs.writeFileSync(path.join(context, 'content.txt'), 'Example');
    `,
    );
    expect(legacy.validation).toEqual({ findings: [], passed: true });
    expect(outcome.validation).toEqual({ findings: [], passed: true });
    expect(io).toEqual([]);
    expect(outcome.bytes[path.join(repo.repoRoot, 'dist/gemini/demo/GEMINI.md/content.txt')]).toBe(
      'RXhhbXBsZQ==',
    );
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each([
    [
      'agents/s.md',
      `
      fs.mkdirSync(path.dirname(input));
      const target = path.join(root, 'agent-source');
      fs.writeFileSync(target, '# Agent', { mode: 0 });
      fs.symlinkSync(target, input);
    `,
    ],
    ['.mcp.json', "fs.writeFileSync(input, '{}', { mode: 0 });"],
  ])('preserves build artifacts when Claude cannot read %s', async (relative, prepare) => {
    repo = synthRegistryRepo([claude]);
    const { legacy, outcome, io } = await parity(
      repo.repoRoot,
      `
      const input = path.join(root, 'plugins/demo', ${JSON.stringify(relative)});
      ${prepare}
    `,
    );
    expect(legacy.validation).toStrictEqual({ passed: true, findings: [] });
    expect(outcome.validation).toStrictEqual({ passed: true, findings: [] });
    expect(io).toStrictEqual([]);
  });

  it.each(['directory', 'file', 'invalid'])(
    'preserves Claude commands references to a %s',
    async (kind) => {
      repo = synthRegistryRepo([claude]);
      const plugin = path.join(repo.repoRoot, 'plugins/demo');
      const commands = kind === 'invalid' ? './extras\0bad' : './extras';
      fs.writeFileSync(
        path.join(plugin, '.claude-plugin/plugin.json'),
        JSON.stringify({
          name: 'demo',
          version: '0.0.1',
          commands,
        }),
      );
      if (kind === 'directory') fs.mkdirSync(path.join(plugin, commands));
      if (kind === 'file') fs.writeFileSync(path.join(plugin, commands), 'Example command');
      // If the legacy post-build check itself reports the invalid reference, exercise the outcome
      // with its default failFast setting so we can compare the original structured finding.
      const { legacy, io } = await parity(repo.repoRoot, 'options.failFast = false;');
      expect(io).toEqual([]);
      if (kind === 'invalid') {
        expect(
          legacy.validation.findings.find(({ code }) => code === 'schema-invalid')?.message,
        ).toContain(commands);
      } else {
        expect(legacy.validation.passed).toBe(true);
      }
    },
  );

  it.skipIf(process.platform === 'win32').each(['plugins', '.claude-plugin'])(
    'writes first-build artifacts through a symlinked %s to a sibling directory',
    async (dir) => {
      repo = synthRegistryRepo([claude], { name: 'workspace' });
      const root = repo.repoRoot;
      const link = path.join(root, dir);
      const outside = fs.mkdtempSync(path.join(path.dirname(root), 'aipm-layout-'));
      try {
        const target = path.join(outside, dir);
        if (fs.existsSync(link)) fs.renameSync(link, target);
        else fs.mkdirSync(target);
        fs.symlinkSync(target, link, 'dir');
        const reset = `
        for (const file of [
          'plugins/demo/hooks/hooks.json', 'plugins/demo/hooks/hooks.json.generated',
          '.claude-plugin/marketplace.json'
        ]) fs.rmSync(path.join(root, file), { force: true });
      `;
        const { legacy, io } = await parity(root, reset);
        expect(io).toEqual([]);
        expect(legacy.validation.passed).toBe(true);
        expect(Object.keys(legacy.bytes).sort()).toEqual([
          path.join(root, '.claude-plugin/marketplace.json'),
          path.join(root, 'plugins/demo/hooks/hooks.json'),
          path.join(root, 'plugins/demo/hooks/hooks.json.generated'),
        ]);
      } finally {
        fs.rmSync(outside, { recursive: true });
      }
    },
  );

  it.each([false, true])(
    'reads inherited build options (unrelated getter: %s)',
    async (withGetter) => {
      repo = synthRegistryRepo([claude]);
      const { io } = await parity(
        repo.repoRoot,
        `
    const hooks = path.join(root, 'plugins/demo/hooks/hooks.json');
    fs.writeFileSync(hooks, '{"hooks":{}}');
    fs.writeFileSync(hooks + '.generated', ${JSON.stringify(sidecarContent('hooks/claude.yaml', '99.0.0'))});
    Object.setPrototypeOf(options, { forceDowngrade: true });
    if (${String(withGetter)}) {
      Object.defineProperty(options, 'unrelated', {
        enumerable: true,
        get() { throw new Error('unrelated option was read'); },
      });
    }
  `,
      );
      expect(io).toEqual([]);
      expect(
        fs.readFileSync(
          path.join(repo.repoRoot, 'plugins/demo/hooks/hooks.json.generated'),
          'utf8',
        ),
      ).not.toContain('99.0.0');
    },
  );

  it('returns hard standalone-validation findings with failFast enabled', async () => {
    repo = synthRegistryRepo([claude]);
    const skill = path.join(repo.repoRoot, 'docs/release/SKILL.md');
    fs.mkdirSync(path.dirname(skill), { recursive: true });
    fs.writeFileSync(skill, '---\nname: release\ndescription: Release helper\n---\nBody\n');
    const { legacy, io } = await parity(repo.repoRoot);
    expect(io).toEqual([]);
    expect(legacy.validation.findings).toContainEqual(
      expect.objectContaining({ code: 'unpublished-skill-installable', severity: 'hard' }),
    );
  });

  it('reports an unreadable Claude ownership sidecar during standalone validation', async () => {
    repo = synthRegistryRepo([claude]);
    const root = repo.repoRoot;
    const pluginDir = path.join(root, 'plugins/demo');
    const hooks = path.join(pluginDir, 'hooks/hooks.json');
    const sidecar = hooks + '.generated';
    const output = await runProbe(
      root,
      `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { buildWithOutcome } from ${JSON.stringify(core)};
      const read = fs.readFileSync;
      let validating;
      let reads;
      fs.readFileSync = (file, ...args) => {
        if (validating && file === ${JSON.stringify(sidecar)}) {
          throw Object.assign(new Error('Cannot read Claude ownership sidecar'), { code: 'EACCES' });
        }
        return read(file, ...args);
      };
      syncBuiltinESMExports();
      async function run(failFast) {
        validating = false;
        reads = 0;
        try {
          const result = await buildWithOutcome(process.argv[1], {
            get failFast() {
              reads++;
              validating = true;
              return failFast;
            },
          });
          return { reads, result };
        } catch (error) {
          return { reads, message: error.message };
        }
      }
      console.log(JSON.stringify({ failFast: await run(true), outcome: await run(false) },
        (key, value) => key === 'durationMs' ? undefined : value));
      `,
    );
    const expected = {
      reads: 1,
      result: {
        results: [
          {
            plugin: 'demo',
            pluginDir,
            artifacts: [
              { path: sidecar, source: 'demo/hooks/claude.yaml', target: 'claude' },
              { path: hooks, source: 'demo/hooks/claude.yaml', target: 'claude' },
            ],
          },
        ],
        validation: {
          passed: false,
          findings: [
            {
              severity: 'hard',
              code: 'freshness-io',
              message: `Cannot read Claude ownership sidecar ('${sidecar}')`,
            },
          ],
        },
      },
    };
    expect(JSON.parse(output)).toStrictEqual({ failFast: expected, outcome: expected });
  });

  it('preserves ordinary findings when a Claude ownership sidecar is a directory', async () => {
    repo = synthRegistryRepo([
      {
        ...claude,
        files: {
          '.claude-plugin/plugin.json': claude.files['.claude-plugin/plugin.json'],
          'hooks/hooks.json': '{"hooks":{}}',
        },
      },
    ]);
    const sidecar = path.join(repo.repoRoot, 'plugins/demo/hooks/hooks.json.generated');
    fs.mkdirSync(sidecar);
    const { legacy, io } = await parity(repo.repoRoot);
    expect(legacy.validation.passed).toBe(true);
    expect(io).toEqual([]);
  });

  it('preserves a root artifact collision when the file path is a directory', async () => {
    repo = synthRegistryRepo(
      [
        {
          name: 'demo',
          targets: ['gemini'],
          files: { 'gemini-extension.json': '{"name":"demo","version":"0.0.1"}' },
        },
      ],
      { name: 'workspace' },
    );
    const manifest = path.join(repo.repoRoot, 'gemini-extension.json');
    fs.mkdirSync(manifest);
    const { legacy, outcome } = await parity(repo.repoRoot, 'options.failFast = false;');
    expect(legacy.validation.findings).toContainEqual(
      expect.objectContaining({ code: 'root-artifact-collision' }),
    );
    expect(outcome.validation.passed).toBe(false);
    expect(outcome.validation).toEqual(legacy.validation);
  });

  it.skipIf(process.platform === 'win32').each(['archive', 'git'])(
    'ignores dangling entries outside the selected inputs in a %s repository',
    async (layout) => {
      repo = synthRegistryRepo([
        {
          name: 'demo',
          targets: ['gemini'],
          files: {
            'gemini-extension.json': '{"name":"demo","version":"0.0.1"}',
            'GEMINI.md': '# Gemini',
            'commands/example.toml': 'prompt = "Example"',
          },
        },
      ]);
      const root = repo.repoRoot;
      fs.mkdirSync(path.join(root, 'docs'));
      fs.symlinkSync('missing', path.join(root, 'docs/unused.txt'));
      fs.symlinkSync('missing', path.join(root, 'plugins/demo/commands/ignore.txt'));
      fs.mkdirSync(path.join(root, 'plugins/demo/commands/folder'));
      fs.symlinkSync('folder', path.join(root, 'plugins/demo/commands/linked'), 'dir');
      if (layout === 'git') await exec('git', ['init', '--quiet'], { cwd: root });
      const { legacy, io } = await parity(root);
      expect(io).toEqual([]);
      expect(legacy.validation.passed).toBe(true);
    },
  );
});

it.each([
  {
    target: 'gemini',
    file: 'gemini-extension.json',
    content: '{"name":"demo","version":"0.0.1"}',
    symlink: false,
  },
  {
    target: 'gemini',
    file: 'gemini-extension.json',
    content: '{"name":"demo","version":"0.0.1"}',
    symlink: true,
  },
  {
    target: 'kiro',
    file: 'plugin.json',
    content:
      '{"$schema":"https://agent-plugins.org/schemas/1.0.0/plugin.schema.json","name":"demo","version":"0.0.1","description":"Demo power","author":{"name":"Demo"},"keywords":[]}',
    symlink: false,
  },
  {
    target: 'kiro',
    file: 'plugin.json',
    content:
      '{"$schema":"https://agent-plugins.org/schemas/1.0.0/plugin.schema.json","name":"demo","version":"0.0.1","description":"Demo power","author":{"name":"Demo"},"keywords":[]}',
    symlink: true,
  },
] as const)(
  'checks an occupied $target bundle destination (symlink: $symlink)',
  async ({ target, file, content, symlink }) => {
    if (symlink && process.platform === 'win32') return;
    repo = synthRegistryRepo([{ name: 'demo', targets: [target], files: { [file]: content } }]);
    const root = repo.repoRoot;
    const dest = path.join(root, 'dist', target, 'demo');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (symlink) {
      fs.writeFileSync(path.join(path.dirname(dest), 'source'), 'Original file');
      fs.symlinkSync('source', dest);
    } else {
      fs.writeFileSync(dest, 'Original file');
    }

    const { legacy, io } = await compareBuilds(root, mainCore ?? core);
    expect(legacy.validation).toEqual({ passed: true, findings: [] });
    expect(legacy.bytes).toEqual({
      [path.join(dest, file)]: Buffer.from(content).toString('base64'),
    });
    expect(io).toEqual([]);
    if (symlink)
      expect(fs.readFileSync(path.join(path.dirname(dest), 'source'), 'utf-8')).toBe(
        'Original file',
      );
  },
);

function packageMetadata(entry: string): { version: string } {
  return JSON.parse(fs.readFileSync(new URL('../package.json', entry), 'utf8')) as {
    version: string;
  };
}

function copyCompiledCore(entry: string, destination: string, version: string): string {
  const packageDir = new URL('../', entry);
  const metadata = packageMetadata(entry);
  fs.mkdirSync(destination);
  fs.writeFileSync(
    path.join(destination, 'package.json'),
    JSON.stringify({ ...metadata, version }),
  );
  fs.cpSync(new URL('dist', packageDir), path.join(destination, 'dist'), { recursive: true });
  fs.symlinkSync(
    fs.realpathSync(new URL('node_modules', packageDir)),
    path.join(destination, 'node_modules'),
    'junction',
  );
  return pathToFileURL(path.join(destination, 'dist/index.js')).href;
}

it('checks an occupied dist root during published-surface validation', async () => {
  repo = synthRegistryRepo([claude]);
  const root = repo.repoRoot;
  const dist = path.join(root, 'dist');
  fs.writeFileSync(dist, 'Original file');
  const { legacy, io } = await compareBuilds(root, mainCore ?? core);
  expect(legacy.validation).toEqual({ passed: true, findings: [] });
  expect(legacy.bytes[path.join(root, 'plugins/demo/hooks/hooks.json')]).toBe(
    Buffer.from('{\n  "hooks": {}\n}\n').toString('base64'),
  );
  expect(io).toEqual([]);
  expect(fs.readFileSync(dist, 'utf-8')).toBe('Original file');
});

it.skipIf(process.platform === 'win32')(
  'keeps the ordinary finding when the Kiro bundle path loops',
  async () => {
    repo = synthRegistryRepo([claude, { name: 'power', targets: ['kiro'] }]);
    const root = repo.repoRoot;
    const dest = path.join(root, 'dist/kiro/power');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.symlinkSync('power', dest);
    const { legacy, io } = await compareBuilds(root, mainCore ?? core, 'options.failFast = false;');
    expect(legacy.validation).toEqual({
      passed: false,
      findings: [
        {
          code: 'envelope-adherence',
          severity: 'hard',
          plugin: 'power',
          message:
            "Target 'kiro' is in the support envelope but required artifact 'plugin.json' is missing.",
          hint: "Create 'plugin.json' to satisfy the 'kiro' target.",
        },
      ],
    });
    expect(legacy.results.find(({ plugin }) => plugin === 'power')?.artifacts).toEqual([]);
    expect(legacy.bytes[path.join(root, 'plugins/demo/hooks/hooks.json')]).toBe(
      Buffer.from('{\n  "hooks": {}\n}\n').toString('base64'),
    );
    expect(io).toStrictEqual([
      {
        severity: 'hard',
        code: 'freshness-io',
        message: `ELOOP: too many symbolic links encountered, stat '${dest}' ('${dest}')`,
      },
    ]);
  },
);

it('preserves ordinary findings for a directory at the Gemini manifest path', async () => {
  repo = synthRegistryRepo([{ name: 'demo', targets: ['gemini'], files: {} }]);
  const manifest = path.join(repo.repoRoot, 'plugins/demo/gemini-extension.json');
  fs.mkdirSync(manifest);
  const { legacy, io } = await compareBuilds(
    repo.repoRoot,
    mainCore ?? core,
    'options.failFast = false;',
  );
  const schema = legacy.validation.findings.find(({ code }) => code === 'schema-invalid');
  expect(schema).toMatchObject({ plugin: 'demo' });
  expect(schema?.message).toContain('gemini-extension.json is not valid JSON:');
  expect(io).toStrictEqual([]);
});

it.skipIf(process.platform === 'win32').each([
  { layout: 'a Gemini manifest symlink loop', selfLoop: true },
  { layout: 'two Gemini artifact directories', selfLoop: false },
])('keeps root collision decisions with $layout', async ({ selfLoop }) => {
  repo = synthRegistryRepo(
    [
      {
        name: 'demo',
        targets: ['gemini', 'open-plugins'],
        files: {
          'GEMINI.md': '# Gemini',
          'gemini-extension.json': '{"name":"demo","version":"0.0.1"}',
          'commands/example.toml': 'prompt = "Example"',
          'plugin.json':
            '{"$schema":"https://agent-plugins.org/schemas/1.0.0/plugin.schema.json","name":"demo","version":"0.0.1"}',
        },
      },
    ],
    { name: 'workspace' },
  );
  const root = repo.repoRoot;
  fs.mkdirSync(path.join(root, 'GEMINI.md'));
  const manifest = path.join(root, 'gemini-extension.json');
  if (selfLoop) {
    fs.symlinkSync('gemini-extension.json', manifest);
    fs.mkdirSync(path.join(root, 'marketplace.json'));
  } else {
    fs.mkdirSync(manifest);
  }

  const { legacy, io } = await compareBuilds(root, mainCore ?? core, 'options.failFast = false;');
  const collisions = legacy.validation.findings.filter(
    ({ code }) => code === 'root-artifact-collision',
  );
  const collisionPaths = selfLoop ? ['GEMINI.md', 'marketplace.json'] : ['GEMINI.md'];
  expect(collisions).toHaveLength(collisionPaths.length);
  for (const [index, file] of collisionPaths.entries()) {
    expect(collisions[index]?.message).toContain(`'${file}'`);
  }
  expect(fs.existsSync(path.join(root, 'commands/example.toml'))).toBe(false);

  expect(io).toEqual([]);
});

it.skipIf(process.platform === 'win32').for([
  {
    kind: 'dangling symlink',
    setup: "fs.symlinkSync('missing', parent);",
  },
  {
    kind: 'symlink loop',
    setup: "fs.symlinkSync('commands', parent);",
  },
  {
    kind: 'regular file',
    setup: "fs.writeFileSync(parent, 'Original file');",
  },
  {
    kind: 'unsearchable directory',
    setup: 'fs.mkdirSync(parent, { mode: 0o600 });',
  },
])('keeps root collision behavior with a $kind parent', async ({ kind, setup }, { skip }) => {
  if (kind === 'unsearchable directory' && process.getuid?.() === 0) skip();
  const first = 'prompt = "First"\n';
  const second = 'prompt = "Second"\n';
  repo = synthRegistryRepo(
    [
      {
        name: 'demo',
        targets: ['gemini'],
        files: {
          'GEMINI.md': '# Gemini\n',
          'gemini-extension.json': '{"name":"demo","version":"0.0.1"}',
          'commands/first.toml': first,
          'commands/second.toml': second,
        },
      },
    ],
    { name: 'workspace' },
  );
  const root = repo.repoRoot;
  await exec('git', ['init', '--quiet'], { cwd: root });
  const context = path.join(root, 'GEMINI.md');
  fs.writeFileSync(context, '# Author-owned\n');
  const { legacy, io } = await compareBuilds(
    root,
    mainCore ?? core,
    `
    options.failFast = false;
    const parent = path.join(root, 'commands');
    ${setup}
  `,
  );
  expect(legacy.validation.passed).toBe(false);
  expect(legacy.validation.findings).toMatchObject([
    {
      code: 'root-artifact-collision',
      severity: 'hard',
    },
  ]);
  expect(legacy.validation.findings[0]?.message).toContain("'GEMINI.md'");
  expect(fs.readFileSync(context, 'utf8')).toBe('# Author-owned\n');
  const dist = path.join(root, 'dist/gemini/demo');
  expect(legacy.bytes[path.join(dist, 'commands/first.toml')]).toBe(
    Buffer.from(first).toString('base64'),
  );
  expect(legacy.bytes[path.join(dist, 'commands/second.toml')]).toBe(
    Buffer.from(second).toString('base64'),
  );
  expect(io).toEqual([]);
});

it('accepts a readable 2 GiB Claude commands reference', async () => {
  repo = synthRegistryRepo([
    {
      ...claude,
      files: {
        ...claude.files,
        '.claude-plugin/plugin.json':
          '{"name":"demo","version":"0.0.1","commands":"./commands.md"}',
        'commands.md': '# Commands',
      },
    },
  ]);
  const { legacy, io } = await compareBuilds(
    repo.repoRoot,
    mainCore ?? core,
    "fs.truncateSync(path.join(root, 'plugins/demo/commands.md'), 2 ** 31);",
  );
  expect(legacy.validation.passed).toBe(true);
  expect(io).toEqual([]);
});

it('leaves caught transitive config imports and config-authored reads to the host', async () => {
  repo = synthRegistryRepo([claude]);
  const plugin = path.join(repo.repoRoot, 'plugins/demo');
  const config = path.join(plugin, 'aipm.config.ts');
  fs.writeFileSync(path.join(plugin, 'defaults.mjs'), "import './missing.mjs';");
  if (process.platform !== 'win32') fs.symlinkSync('absent', path.join(plugin, 'missing.mjs'));
  fs.writeFileSync(
    config,
    `
    import { readFileSync } from 'node:fs';
    try { await import('./defaults.mjs'); } catch {}
    try { readFileSync(${JSON.stringify(path.join(plugin, 'settings.json'))}); } catch {}
    ${fs.readFileSync(config, 'utf8')}
  `,
  );
  const validation: unknown = JSON.parse(
    await runProbe(
      repo.repoRoot,
      `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { buildWithOutcome } from ${JSON.stringify(core)};
    const read = fs.readFileSync;
    fs.readFileSync = (file, ...args) => {
      if (String(file).endsWith('/settings.json')) {
        throw Object.assign(new Error('settings are unreadable'), { code: 'EACCES', path: file });
      }
      return read(file, ...args);
    };
    syncBuiltinESMExports();
    console.log(JSON.stringify((await buildWithOutcome(process.argv[1], { failFast: true })).validation));
  `,
    ),
  );
  expect(validation).toEqual({ passed: true, findings: [] });
});

it.skipIf(!('registerHooks' in nodeModule))(
  'preserves a host loader that supplies config imports without files on disk',
  async () => {
    repo = synthRegistryRepo([claude]);
    const plugin = path.join(repo.repoRoot, 'plugins/demo');
    const config = path.join(plugin, 'aipm.config.ts');
    fs.writeFileSync(
      path.join(plugin, 'defaults.mjs'),
      "export { default } from 'virtual:config';",
    );
    fs.writeFileSync(
      config,
      `import value from './defaults.mjs';
if (value !== 42) throw new Error('Unexpected config value');
${fs.readFileSync(config, 'utf8')}`,
    );

    const status: unknown = JSON.parse(
      await runProbe(
        repo.repoRoot,
        `
      import { registerHooks } from 'node:module';
      import { build, buildWithOutcome, validate } from ${JSON.stringify(core)};
      const url = new URL('./virtual-config.mjs', import.meta.url).href;
      const hooks = registerHooks({
        resolve(specifier, context, nextResolve) {
          if (specifier === 'virtual:config') return { url, shortCircuit: true };
          return nextResolve(specifier, context);
        },
        load(specifier, context, nextLoad) {
          if (specifier === url) return { format: 'module', source: 'export default 42;', shortCircuit: true };
          return nextLoad(specifier, context);
        },
      });
      const root = process.argv[1];
      try {
        const { validation } = await buildWithOutcome(root, { failFast: true });
        await build(root, { failFast: true });
        const legacy = await validate(root);
        console.log(JSON.stringify({ legacy, validation, loaded: (await import('virtual:config')).default }));
      } finally {
        hooks.deregister();
      }
    `,
      ),
    );
    expect(status).toEqual({
      legacy: { passed: true, findings: [] },
      validation: { passed: true, findings: [] },
      loaded: 42,
    });
  },
);

it('keeps overlapping and retained public validation calls outside the outcome observer', async () => {
  repo = synthRegistryRepo([claude]);
  const legacyRepo = synthRegistryRepo([claude]);
  try {
    const agent = path.join(legacyRepo.repoRoot, 'plugins/demo/agents/example.md');
    fs.mkdirSync(path.dirname(agent));
    fs.writeFileSync(agent, '# Agent');
    const status: unknown = JSON.parse(
      await runProbe(
        repo.repoRoot,
        `
      import { AsyncResource } from 'node:async_hooks';
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { buildWithOutcome, validate } from ${JSON.stringify(core)};
      const read = fs.readFileSync;
      fs.readFileSync = (file, ...args) => {
        if (String(file) === ${JSON.stringify(agent)}) {
          throw Object.assign(new Error('agent is unreadable'), { code: 'EACCES', path: file });
        }
        return read(file, ...args);
      };
      syncBuiltinESMExports();
      const check = () => validate(${JSON.stringify(legacyRepo.repoRoot)}).then(
        () => 'resolved', error => error.code,
      );
      let retained, overlapping;
      const { validation } = await buildWithOutcome(process.argv[1], {
        get failFast() {
          retained = AsyncResource.bind(check);
          overlapping = check();
          return true;
        },
      });
      console.log(JSON.stringify({ validation, overlapping: await overlapping, retained: await retained() }));
    `,
      ),
    );
    expect(status).toEqual({
      validation: { passed: true, findings: [] },
      overlapping: 'EACCES',
      retained: 'EACCES',
    });
  } finally {
    legacyRepo.cleanup();
  }
});

it.skipIf(requiresPermissions).each(['file', 'directory'])(
  'skips a nested repository when its marker is an unreadable %s',
  async (kind) => {
    repo = synthRegistryRepo([claude]);
    const skill = path.join(repo.repoRoot, 'contrib/example/SKILL.md');
    fs.mkdirSync(path.dirname(skill), { recursive: true });
    fs.writeFileSync(skill, '---\nname: example\n---\n');
    const marker = path.join(repo.repoRoot, 'contrib/.git');
    if (kind === 'file') fs.writeFileSync(marker, 'gitdir: .git-data\n');
    else fs.mkdirSync(marker);
    fs.chmodSync(marker, 0);
    try {
      const { validation } = await run(repo.repoRoot, core, 'outcome');
      expect(validation).toEqual({ passed: true, findings: [] });
    } finally {
      fs.chmodSync(marker, 0o700);
    }
  },
);

it.skipIf(process.platform === 'win32')('reports a missing envelope after discovery', async () => {
  repo = synthRegistryRepo([claude]);
  const config = path.join(repo.repoRoot, 'plugins/demo/aipm.config.ts');
  fs.rmSync(config);
  fs.symlinkSync('missing.ts', config);
  const output = await runProbe(
    repo.repoRoot,
    `
    import { buildWithOutcome } from ${JSON.stringify(core)};
    console.log(JSON.stringify(await buildWithOutcome(process.argv[1])));
    `,
  );
  expect(JSON.parse(output)).toStrictEqual({
    results: [],
    validation: {
      passed: false,
      findings: [
        {
          code: 'freshness-io',
          severity: 'hard',
          message: `No aipm.config.ts found in ${path.dirname(config)}. Every plugin must declare a support envelope (spec §6.1). ('${config}')`,
        },
      ],
    },
  });
});

it.skipIf(requiresPermissions)(
  'keeps contributor skills outside a regenerated Kiro bundle on successive builds',
  async () => {
    const power =
      '{"$schema":"https://agent-plugins.org/schemas/1.0.0/plugin.schema.json","name":"demo","version":"0.0.1","description":"Demo power","author":{"name":"Demo"},"keywords":[]}';
    repo = synthRegistryRepo([
      { name: 'demo', targets: ['kiro'], files: { 'plugin.json': power } },
    ]);
    const root = repo.repoRoot;
    const skill = path.join(root, 'contributor/private/SKILL.md');
    const destination = path.join(root, 'dist/kiro/demo');
    fs.mkdirSync(path.dirname(skill), { recursive: true });
    fs.writeFileSync(skill, '---\nname: private\n---\n', { mode: 0 });
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.symlinkSync(path.join(root, 'contributor'), destination, 'dir');

    const output = await runProbe(
      root,
      `
      import { buildWithOutcome } from ${JSON.stringify(core)};
      const root = process.argv[1];
      const first = await buildWithOutcome(root);
      const second = await buildWithOutcome(root);
      console.log(JSON.stringify([first.validation, second.validation]));
      `,
    );
    const expected = {
      passed: false,
      findings: [
        {
          severity: 'hard',
          code: 'unpublished-skill-installable',
          message:
            "contributor/private/SKILL.md: skill 'private' is not part of any published plugin, but is installable by anyone through channels that scan the repository for SKILL.md files (e.g. `npx skills add`).",
          hint: "Decide who this skill is for. If it is for contributors to this repository, add a `metadata:` block containing `internal: true` to the frontmatter of contributor/private/SKILL.md. If it is for users of the published plugin, move it into that plugin's `skills/` directory instead.",
        },
        {
          severity: 'hard',
          code: 'freshness-io',
          message: `EACCES: permission denied, open '${skill}' ('${skill}')`,
        },
      ],
    };
    expect(JSON.parse(output)).toEqual([expected, expected]);
    expect(fs.lstatSync(destination).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(destination, 'plugin.json'), 'utf8')).toBe(power);
  },
);

it.skipIf(requiresPermissions)(
  'reports unreadable agents at the direct and aliased plugin paths',
  async () => {
    repo = synthRegistryRepo([claude], { name: 'workspace' });
    const root = repo.repoRoot;
    const plugin = path.join(root, 'plugins/demo');
    const alias = path.join(root, 'plugins/alias');
    const agent = path.join('agents', 'alpha.md');
    fs.mkdirSync(path.join(plugin, 'agents'));
    fs.writeFileSync(path.join(plugin, agent), '---\nname: alpha\ndescription: Alpha\n---\n', {
      mode: 0,
    });
    fs.symlinkSync('demo', alias, 'dir');

    const output = await runProbe(
      root,
      `
      import path from 'node:path';
      import { buildWithOutcome } from ${JSON.stringify(core)};
      const root = process.argv[1];
      const rejection = (dir) => buildWithOutcome(dir, { failFast: true }).then(
        () => 'resolved', (error) => ({ message: error.message, hasFindings: Object.hasOwn(error, 'findings') }),
      );
      console.log(JSON.stringify([
        await rejection(path.join(root, 'plugins/demo')),
        await rejection(path.join(root, 'plugins/alias')),
      ]));
      `,
    );
    expect(JSON.parse(output)).toEqual(
      [plugin, alias].map((dir) => {
        const file = path.join(dir, agent);
        const message = `EACCES: permission denied, open '${file}'`;
        return { message, hasFindings: false };
      }),
    );
  },
);

it.skipIf(requiresPermissions).each(['aipm.workspace.ts', 'plugins/demo/hooks/claude.yaml'])(
  'reports denied optional input %s',
  async (relative) => {
    repo = synthRegistryRepo([claude]);
    const root = repo.repoRoot;
    const file = path.join(root, relative);
    const concealed = path.join(root, 'node_modules/concealed');
    fs.mkdirSync(concealed, { recursive: true });
    const source = path.join(concealed, 'input');
    fs.writeFileSync(
      source,
      relative === 'aipm.workspace.ts' ? 'export default {};\n' : 'hooks: {}\n',
    );
    fs.rmSync(file, { force: true });
    fs.symlinkSync(source, file);
    fs.chmodSync(concealed, 0o600);
    try {
      expect(fs.existsSync(file)).toBe(false);
      expect(() => fs.statSync(file)).toThrow(`EACCES: permission denied, stat '${file}'`);
      const main = await commandSnapshot(root, mainCore ?? core, 'build');
      expect(main.validate?.result).toStrictEqual({ passed: true, findings: [] });
      const outcome = await commandSnapshot(root, core, 'buildWithOutcome');
      expect(outcome.build?.result?.map(({ plugin }) => plugin)).toStrictEqual(['demo']);
      expect(outcome.validate?.result).toStrictEqual({
        passed: false,
        findings: [
          {
            severity: 'hard',
            code: 'freshness-io',
            message: `EACCES: permission denied, stat '${file}' ('${file}')`,
          },
        ],
      });
    } finally {
      fs.chmodSync(concealed, 0o700);
    }
  },
);

it.skipIf(requiresPermissions).each([
  {
    target: 'kiro',
    directory: 'steering',
    files: {
      'plugin.json':
        '{"$schema":"https://agent-plugins.org/schemas/1.0.0/plugin.schema.json","name":"demo","version":"0.0.1","description":"Demo power","author":{"name":"Demo"},"keywords":[]}',
    },
  },
  {
    target: 'cursor',
    directory: 'rules',
    files: { '.cursor-plugin/plugin.json': '{"name":"demo","version":"0.0.1"}' },
  },
] as const)(
  'preserves validation when the $target $directory lookup is denied',
  async ({ target, directory, files }) => {
    repo = synthRegistryRepo([{ name: 'demo', targets: [target], files }], {
      name: 'workspace',
    });
    const root = repo.repoRoot;
    const input = path.join(root, 'plugins/demo', directory);
    const parent = path.join(root, 'node_modules/private');
    const source = path.join(parent, directory);
    fs.mkdirSync(source, { recursive: true });
    fs.symlinkSync(source, input, 'dir');
    fs.symlinkSync('.', path.join(root, 'plugins/demo/source-alias'), 'dir');
    fs.chmodSync(parent, 0o600);
    try {
      expect(fs.existsSync(input)).toBe(false);
      expect(() => fs.statSync(input)).toThrow(`EACCES: permission denied, stat '${input}'`);
      const legacy = await commandSnapshot(root, mainCore ?? core, 'build');
      expect(legacy.validate?.result).toStrictEqual({ passed: true, findings: [] });
      expect(await commandSnapshot(root, core, 'build')).toStrictEqual(legacy);

      const outcomes = [];
      for (const failFast of [false, true]) {
        outcomes.push(await commandSnapshot(root, core, 'buildWithOutcome', undefined, failFast));
      }
      // The normalizer treats the failed directory lookup as absence.
      const expected = {
        build: legacy.build,
        validate: { result: { passed: true, findings: [] } },
      };
      expect(outcomes).toStrictEqual([expected, expected]);
    } finally {
      fs.chmodSync(parent, 0o700);
    }
  },
);

it.skipIf(requiresPermissions)(
  'reports a denied build target and preserves the fail-fast error',
  async () => {
    repo = synthRegistryRepo([claude]);
    const dir = path.join(repo.repoRoot, 'plugins');
    const target = path.join(dir, 'demo');
    fs.chmodSync(dir, 0o600);
    try {
      expect(fs.existsSync(target)).toBe(false);
      const output = await runProbe(
        repo.repoRoot,
        `
      import { build } from ${JSON.stringify(mainCore ?? core)};
      import { buildWithOutcome } from ${JSON.stringify(core)};
      const target = ${JSON.stringify(target)};
      async function settle(run) {
        try {
          return await run();
        } catch (error) {
          return {
            name: error.name,
            plainError: Object.getPrototypeOf(error) === Error.prototype,
            keys: Object.getOwnPropertyNames(error),
            message: error.message,
          };
        }
      }
      async function getter(failFast) {
        const reads = [];
        const result = await settle(() => buildWithOutcome(target, {
          get forceDowngrade() {
            reads.push('forceDowngrade');
            return false;
          },
          get failFast() {
            reads.push('failFast');
            return failFast;
          },
        }));
        return { reads, result };
      }
      console.log(JSON.stringify({
        main: await settle(() => build(target, { failFast: true })),
        fastGetter: await getter(true),
        outcomeGetter: await getter(false),
        failFast: await settle(() => buildWithOutcome(target, { failFast: true })),
        outcome: await settle(() => buildWithOutcome(target, { failFast: false })),
      }));
    `,
      );
      const rejection = {
        name: 'Error',
        plainError: true,
        keys: ['stack', 'message'],
        message: `Path '${target}' does not exist.`,
      };
      const outcome = {
        results: [],
        validation: {
          passed: false,
          findings: [
            {
              severity: 'hard',
              code: 'freshness-io',
              message: `EACCES: permission denied, stat '${target}' ('${target}')`,
            },
          ],
        },
      };
      expect(JSON.parse(output)).toStrictEqual({
        main: rejection,
        failFast: rejection,
        outcome,
        fastGetter: { reads: ['failFast'], result: rejection },
        outcomeGetter: { reads: ['failFast'], result: outcome },
      });
    } finally {
      fs.chmodSync(dir, 0o755);
    }
  },
);

it.skipIf(requiresPermissions)(
  'reports the native error from a Gemini bundle source copy',
  async () => {
    repo = synthRegistryRepo([
      {
        name: 'demo',
        targets: ['gemini'],
        files: {
          'gemini-extension.json': '{"name":"demo","version":"0.0.1"}',
          'commands/check.toml': 'prompt = "check"\n',
        },
      },
    ]);
    const root = repo.repoRoot;
    const source = path.join(root, 'plugins/demo/commands/check.toml');
    const destination = path.join(root, 'dist/gemini/demo/commands/check.toml');
    fs.chmodSync(source, 0);
    const message = `EACCES: permission denied, copyfile '${source}' -> '${destination}'`;
    const rejection = { code: 'EACCES', message };
    expect((await commandSnapshot(root, mainCore ?? core, 'build')).build).toStrictEqual({
      rejection,
    });
    expect(await commandSnapshot(root, core, 'buildWithOutcome')).toStrictEqual({
      build: { rejection },
    });
    expect(await commandSnapshot(root, core, 'buildWithOutcome', undefined, false)).toStrictEqual({
      build: { result: [] },
      validate: {
        result: {
          passed: false,
          findings: [
            {
              severity: 'hard',
              code: 'freshness-io',
              message: `${message} ('${source}' -> '${destination}')`,
            },
          ],
        },
      },
    });
  },
);

it.skipIf(requiresPermissions)('reports a Git warning for an unreadable ignore file', async () => {
  repo = synthRegistryRepo([claude]);
  const root = repo.repoRoot;
  const gitEnv = { ...process.env, GIT_TRACE: '1' };
  await exec('git', ['init', '--quiet', root]);
  const ignore = path.join(root, '.gitignore');
  fs.writeFileSync(ignore, 'scratch/\n');
  fs.chmodSync(ignore, 0);
  try {
    const main = await commandSnapshot(root, mainCore ?? core, 'build');
    expect(main.validate?.result).toStrictEqual({ passed: true, findings: [] });
    const outcome = await commandSnapshot(root, core, 'buildWithOutcome', undefined, true, gitEnv);
    expect(outcome.build?.result?.map(({ plugin }) => plugin)).toStrictEqual(['demo']);
    expect(outcome.validate?.result).toStrictEqual({
      passed: false,
      findings: [
        {
          severity: 'hard',
          code: 'freshness-io',
          message: `warning: unable to access '.gitignore': Permission denied ('${root}')`,
        },
      ],
    });
  } finally {
    fs.chmodSync(ignore, 0o644);
  }
});

it('preserves a caller’s CommonJS filesystem override and the named ESM export', async () => {
  repo = synthRegistryRepo([
    {
      name: 'demo',
      targets: ['gemini'],
      files: { 'gemini-extension.json': '{"name":"demo","version":"0.0.1"}' },
    },
  ]);
  const output = await runProbe(
    repo.repoRoot,
    `
    import fs, * as named from 'node:fs';
    import * as main from ${JSON.stringify(mainCore ?? core)};
    import { buildWithOutcome } from ${JSON.stringify(core)};
    const root = process.argv[1];
    const original = named.accessSync;
    const override = (...args) => original(...args);
    fs.accessSync = override;
    const bindings = (validation) => ({
      validation,
      namedIsOriginal: named.accessSync === original,
      commonJsIsOverride: fs.accessSync === override,
    });
    await main.build(root);
    const legacy = bindings(await main.validate(root));
    const outcome = bindings((await buildWithOutcome(root)).validation);
    console.log(JSON.stringify({ legacy, outcome }));
  `,
  );
  const expected = {
    validation: { passed: true, findings: [] },
    namedIsOriginal: true,
    commonJsIsOverride: true,
  };
  expect(JSON.parse(output)).toStrictEqual({ legacy: expected, outcome: expected });
});

it.skipIf(requiresPermissions)(
  'reports failed skill lookups through a symlinked repository root',
  async () => {
    repo = synthRegistryRepo([claude]);
    const root = repo.repoRoot;
    const aliases = fs.mkdtempSync(path.join(path.dirname(root), 'aipm-repo-alias-'));
    const alias = path.join(aliases, 'spelling');
    const contrib = path.join(root, 'contrib');
    const skill = path.join(alias, 'contrib/SKILL.md');
    const gitMarker = path.join(alias, 'contrib/.git');
    fs.mkdirSync(contrib);
    fs.writeFileSync(path.join(contrib, 'SKILL.md'), '---\nname: contributor\n---\n');
    fs.symlinkSync(root, alias, 'dir');
    fs.chmodSync(contrib, 0o600);
    try {
      const output = await runProbe(
        alias,
        `
        import { buildWithOutcome } from ${JSON.stringify(core)};
        console.log(JSON.stringify((await buildWithOutcome(process.argv[1])).validation));
        `,
      );
      expect(JSON.parse(output)).toEqual({
        passed: false,
        findings: [
          {
            severity: 'hard',
            code: 'freshness-io',
            message: `EACCES: permission denied, stat '${gitMarker}' ('${gitMarker}')`,
          },
          {
            severity: 'hard',
            code: 'freshness-io',
            message: `EACCES: permission denied, lstat '${path.join(root, 'contrib/SKILL.md')}' ('${skill}')`,
          },
        ],
      });
    } finally {
      fs.chmodSync(contrib, 0o700);
      fs.rmSync(aliases, { recursive: true });
    }
  },
);

it.skipIf(requiresPermissions)(
  'reports repository skill reads through a symlinked plugins root',
  async () => {
    repo = synthRegistryRepo([claude]);
    const root = repo.repoRoot;
    fs.renameSync(path.join(root, 'plugins'), path.join(root, 'storage'));
    fs.symlinkSync('storage', path.join(root, 'plugins'), 'dir');
    const skill = path.join(root, 'storage/demo/docs/project/SKILL.md');
    fs.mkdirSync(path.dirname(skill), { recursive: true });
    fs.writeFileSync(skill, '---\nname: project\n---\n', { mode: 0 });

    const output = await runProbe(
      root,
      `
    import { buildWithOutcome } from ${JSON.stringify(core)};
    process.chdir(process.argv[1]);
    console.log(JSON.stringify((await buildWithOutcome('.')).validation));
    `,
    );
    expect(JSON.parse(output)).toEqual({
      passed: false,
      findings: [
        {
          severity: 'hard',
          code: 'freshness-io',
          message: `EACCES: permission denied, open '${skill}' ('${skill}')`,
        },
      ],
    });
  },
);

it.skipIf(process.platform === 'win32')(
  'reports a symlink in place of a generated Claude hooks file',
  async () => {
    repo = synthRegistryRepo([claude]);
    const hooks = path.join(repo.repoRoot, 'plugins/demo/hooks');
    const dest = path.join(hooks, 'hooks.json');
    fs.writeFileSync(path.join(hooks, 'source.json'), '{"hooks":{}}');
    fs.symlinkSync('source.json', dest);
    const message = await runProbe(
      repo.repoRoot,
      `
    import { buildWithOutcome } from ${JSON.stringify(core)};
    await buildWithOutcome(process.argv[1]).catch(error => console.log(error.message));
    `,
    );
    expect(message).toContain('demo: hooks/hooks.json is not a regular file');
    expect(message).toContain('Replace it with a regular file (or remove it) and rebuild.');
    expect(fs.readlinkSync(dest)).toBe('source.json');
  },
);

it.skipIf(requiresPermissions)(
  'reports a denied hooks artifact lookup when the build refuses to replace the symlink',
  async () => {
    repo = synthRegistryRepo([claude]);
    const root = repo.repoRoot;
    const hooks = path.join(root, 'plugins/demo/hooks');
    const dest = path.join(hooks, 'hooks.json');
    const blocked = path.join(hooks, 'blocked');
    const source = path.join(blocked, 'source.json');
    fs.mkdirSync(blocked);
    fs.writeFileSync(source, '{"hooks":{}}');
    fs.symlinkSync('blocked/source.json', dest);
    const refused =
      `demo: ${path.join('hooks', 'hooks.json')} is not a regular file, so aipm build will ` +
      'not write to it. Replace it with a regular file (or remove it) and rebuild.';

    fs.chmodSync(blocked, 0o000);
    try {
      expect(() => fs.statSync(dest)).toThrow(`EACCES: permission denied, stat '${dest}'`);
      const output = await runProbe(
        root,
        `
        import { buildWithOutcome } from ${JSON.stringify(core)};
        const root = process.argv[1];
        const reject = (error) => ({
          prototype: Object.getPrototypeOf(error).constructor.name,
          message: error.message,
          keys: Reflect.ownKeys(error),
        });
        console.log(JSON.stringify({
          failFast: await buildWithOutcome(root, { failFast: true }).catch(reject),
          outcome: await buildWithOutcome(root).catch(reject),
        }));
        `,
      );
      const { failFast, outcome } = JSON.parse(output) as { failFast: unknown; outcome: unknown };
      expect(failFast).toStrictEqual({
        prototype: 'Error',
        message: refused,
        keys: ['stack', 'message'],
      });
      expect(outcome).toStrictEqual({
        results: [],
        validation: {
          passed: false,
          findings: [
            {
              severity: 'hard',
              code: 'freshness-io',
              message: `EACCES: permission denied, stat '${dest}' ('${dest}')`,
            },
            { severity: 'hard', code: 'freshness-io', message: `${refused} ('${root}')` },
          ],
        },
      });
    } finally {
      fs.chmodSync(blocked, 0o700);
    }
    expect(fs.readlinkSync(dest)).toBe('blocked/source.json');
    expect(fs.readFileSync(source, 'utf-8')).toBe('{"hooks":{}}');
  },
);

it('reports a skills lock that cannot be read as a string', async () => {
  repo = synthRegistryRepo([claude]);
  const output = await runProbe(
    repo.repoRoot,
    `
    import fs from 'node:fs';
    import { constants } from 'node:buffer';
    import path from 'node:path';
    import { buildWithOutcome } from ${JSON.stringify(core)};
    const root = process.argv[1];
    const lock = path.join(root, 'skills-lock.json');
    fs.closeSync(fs.openSync(lock, 'w'));
    fs.truncateSync(lock, constants.MAX_STRING_LENGTH + 1);
    console.log(JSON.stringify((await buildWithOutcome(root)).validation));
    `,
    20_000,
  );
  const validation = JSON.parse(output) as BuildOutcome['validation'];
  expect(validation).toMatchObject({
    passed: false,
    findings: [{ severity: 'hard', code: 'freshness-io' }],
  });
  expect(validation.findings[0]).not.toHaveProperty('plugin');
  expect(validation.findings[0]?.message).toMatch(/^Cannot create a string longer than /);
});

it('returns completed results when post-build validation cannot read a Vercel skill', async () => {
  repo = synthRegistryRepo(
    [
      {
        name: 'demo',
        targets: ['vercel', 'cursor'],
        files: {
          'skills/example/SKILL.md': '---\nname: example\ndescription: An example\n---\n',
          '.cursor-plugin/plugin.json': '{"name":"demo","version":"0.0.1"}',
          'rules/bad.mdc': '---\nalwaysApply: "yes"\n---\n',
        },
      },
    ],
    { name: 'workspace' },
  );
  const output = await runProbe(
    repo.repoRoot,
    `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { buildWithOutcome } from ${JSON.stringify(core)};
    const readFile = fs.readFileSync;
    fs.readFileSync = (file, ...args) => {
      if (String(file).endsWith('/example/SKILL.md')) {
        throw Object.assign(new Error('Cannot read skill'), { code: 'EACCES', path: file, syscall: 'open' });
      }
      return readFile(file, ...args);
    };
    syncBuiltinESMExports();
    const { results, validation } = await buildWithOutcome(process.argv[1]);
    console.log(JSON.stringify({ plugins: results.map(({ plugin }) => plugin), validation }));
    `,
  );
  const skill = path.join(repo.repoRoot, 'plugins/demo/skills/example/SKILL.md');
  expect(JSON.parse(output)).toStrictEqual({
    plugins: ['demo'],
    validation: {
      passed: false,
      findings: [
        { code: 'freshness-io', severity: 'hard', message: `Cannot read skill ('${skill}')` },
      ],
    },
  });
});

it('records the generator version read during the artifact downgrade check', async () => {
  repo = synthRegistryRepo([claude]);
  const output = await runProbe(
    repo.repoRoot,
    `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { fileURLToPath } from 'node:url';
    import { buildWithOutcome } from ${JSON.stringify(core)};
    const versionFile = fileURLToPath(new URL('../package.json', ${JSON.stringify(core)}));
    const readFile = fs.readFileSync;
    let failed = false;
    fs.readFileSync = (file, ...args) => {
      if (!failed && file === versionFile && args[0] === 'utf-8') {
        failed = true;
        throw Object.assign(new Error('Cannot read generator version'), { code: 'EIO', path: file });
      }
      return readFile(file, ...args);
    };
    syncBuiltinESMExports();
    console.log(JSON.stringify((await buildWithOutcome(process.argv[1])).validation));
    `,
  );
  expect(JSON.parse(output)).toEqual({
    passed: false,
    findings: [
      {
        severity: 'hard',
        code: 'freshness-io',
        message: `Cannot read generator version ('${fileURLToPath(new URL('../package.json', core))}')`,
      },
    ],
  });
});

it.each([{ operation: 'open' }, { operation: 'write' }])(
  'rejects a Claude hooks sidecar $operation failure in fail-fast mode',
  async ({ operation }) => {
    repo = synthRegistryRepo([claude]);
    const output = await runProbe(
      repo.repoRoot,
      `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { buildWithOutcome } from ${JSON.stringify(core)};
    const root = process.argv[1];
    const open = fs.openSync;
    const write = fs.writeFileSync;
    const outputError = Object.assign(new Error('Cannot write hooks sidecar'), {
      code: ${JSON.stringify(operation === 'open' ? 'EACCES' : 'ENOSPC')},
    });
    let sidecarFd;
    fs.openSync = (file, flags, ...args) => {
      const sidecar = flags === 'wx' && String(file).includes('hooks.json.generated.');
      if (sidecar && ${JSON.stringify(operation)} === 'open') throw outputError;
      const fd = open(file, flags, ...args);
      if (sidecar) sidecarFd = fd;
      return fd;
    };
    fs.writeFileSync = (file, ...args) => {
      if (typeof file === 'number' && file === sidecarFd) throw outputError;
      return write(file, ...args);
    };
    syncBuiltinESMExports();
    try {
      await buildWithOutcome(root, { failFast: true });
      console.log(JSON.stringify({ resolved: true }));
    } catch (error) {
      const [message, ...findings] = error.message.split('\\n');
      console.log(JSON.stringify({
        rejectedWithOutputError: (error.cause ?? error) === outputError,
        message,
        readFindings: findings.filter(line => line.includes('freshness-io:')),
      }));
    }
    `,
    );
    expect(JSON.parse(output)).toEqual({
      rejectedWithOutputError: true,
      message: 'Cannot write hooks sidecar',
      readFindings: [],
    });
    expect(fs.readdirSync(path.join(repo.repoRoot, 'plugins/demo/hooks'))).toEqual(['claude.yaml']);
  },
);

it('keeps a successful config load when Jiti recovers from a failed stat', async () => {
  repo = synthRegistryRepo([claude]);
  const output = await runProbe(
    repo.repoRoot,
    `
    import fs from 'node:fs';
    import path from 'node:path';
    import { buildWithOutcome } from ${JSON.stringify(core)};
    const root = process.argv[1];
    const config = path.join(root, 'plugins/demo/aipm.config.ts');
    const stat = fs.statSync;
    let failed = false;
    fs.statSync = (file, ...args) => {
      if (file === config && args.length === 0 && !failed) {
        failed = true;
        throw Object.assign(new Error('EACCES: cannot stat plugin config'), { code: 'EACCES', path: file });
      }
      return stat(file, ...args);
    };
    const { validation } = await buildWithOutcome(root, { failFast: true });
    console.log(JSON.stringify({ validation, failed }));
    `,
  );
  expect(JSON.parse(output)).toEqual({
    failed: true,
    validation: { passed: true, findings: [] },
  });
});

it('lets the native loader evaluate a config without a separate read', async () => {
  repo = synthRegistryRepo([claude]);
  const output = await runProbe(
    repo.repoRoot,
    `
    import fs from 'node:fs';
    import path from 'node:path';
    import { buildWithOutcome } from ${JSON.stringify(core)};
    process.env.JITI_TRY_NATIVE = '1';
    const root = process.argv[1];
    const config = path.join(root, 'plugins/demo/aipm.config.ts');
    fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
    fs.writeFileSync(config, "export default { version: '0.0.1', targets: ['claude'] };");
    const open = fs.openSync;
    fs.openSync = (file, flags, ...args) => {
      if (file === config && flags === (fs.constants.O_RDONLY | fs.constants.O_NONBLOCK)) {
        throw Object.assign(new Error('EACCES: cannot open plugin config'), { code: 'EACCES', path: file });
      }
      return open(file, flags, ...args);
    };
    const { validation } = await buildWithOutcome(root, { failFast: true });
    console.log(JSON.stringify(validation));
  `,
  );
  expect(JSON.parse(output)).toEqual({ passed: true, findings: [] });
});

it.each([
  ['transpilation cache', true, 'freshness-io'],
  ['repo config', true, 'freshness-io'],
])('still fails skill classification with an unreadable %s', async (input, failed, code) => {
  repo = synthRegistryRepo([claude]);
  const output = await runProbe(
    repo.repoRoot,
    `
      import fs from 'node:fs';
      import path from 'node:path';
      import { buildWithOutcome, validate } from ${JSON.stringify(core)};
      const root = process.argv[1];
      const config = path.join(root, 'aipm.repo.ts');
      fs.writeFileSync(config, 'export default {};');
      const skill = path.join(root, 'skills/private/SKILL.md');
      fs.mkdirSync(path.dirname(skill), { recursive: true });
      fs.writeFileSync(skill, '---\\nname: private\\ndescription: Private skill\\n---\\n# Private\\n');
      const cache = path.join(root, 'cache');
      fs.mkdirSync(cache);
      process.env.TMPDIR = cache;
      process.env.JITI_TRY_NATIVE = 'false';
      await validate(root);
      const read = fs.readFileSync;
      let failed = false;
      fs.readFileSync = (file, ...args) => {
        const isCache = String(file).startsWith(cache) && String(file).includes('-aipm.repo.');
        const matching = ${JSON.stringify(input)} === 'transpilation cache' ? isCache : file === config;
        if (!failed && matching && new Error().stack.includes('classifyRepoSkills')) {
          failed = true;
          throw Object.assign(new Error('EACCES: cannot read repo config for skill classification'), {
            code: 'EACCES', path: file,
          });
        }
        return read(file, ...args);
      };
      const { validation } = await buildWithOutcome(root);
      console.log(JSON.stringify({ failed, passed: validation.passed, codes: validation.findings.map(f => f.code) }));
      `,
  );
  expect(JSON.parse(output)).toEqual({
    failed,
    passed: false,
    codes: [code],
  });
});

it('retains a repo config schema failure during skill classification', async () => {
  repo = synthRegistryRepo([claude]);
  const output = await runProbe(
    repo.repoRoot,
    `
    import fs from 'node:fs';
    import path from 'node:path';
    import { buildWithOutcome } from ${JSON.stringify(core)};
    process.env.JITI_TRY_NATIVE = 'false';
    const root = process.argv[1];
    fs.writeFileSync(path.join(root, 'aipm.repo.ts'), \`
      const classifying = new Error().stack.includes('classifyRepoSkills');
      if (classifying) globalThis.classificationRuns = (globalThis.classificationRuns ?? 0) + 1;
      export default classifying ? { pluginsRoot: '../invalid' } : {};
    \`);
    const { validation } = await buildWithOutcome(root, { failFast: true });
    console.log(JSON.stringify({ validation, runs: globalThis.classificationRuns }));
  `,
  );
  expect(JSON.parse(output)).toMatchObject({
    runs: expect.any(Number) as unknown,
    validation: {
      passed: false,
      findings: [
        {
          code: 'freshness-io',
          severity: 'hard',
          message: expect.stringContaining('Invalid aipm.repo.ts') as unknown,
        },
      ],
    },
  });
});

it.each([false, true])('records a failed config read with failFast set to %s', async (failFast) => {
  repo = synthRegistryRepo([claude]);
  const output = await runProbe(
    repo.repoRoot,
    `
    import fs from 'node:fs';
    import path from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    import { buildWithOutcome } from ${JSON.stringify(core)};
    const root = process.argv[1];
    const config = path.join(root, 'plugins/demo/aipm.config.ts');
    const readFile = fs.readFileSync;
    let reads = 0;
    fs.readFileSync = (file, ...args) => {
      if (file === config && ++reads === 2) {
        throw Object.assign(new Error('EIO: cannot read plugin config'), { code: 'EIO', path: file });
      }
      return readFile(file, ...args);
    };
    syncBuiltinESMExports();
    const outcome = await buildWithOutcome(root, { failFast: ${String(failFast)} }).then(
      ({ validation }) => ({ validation }),
      error => ({ message: error.message, cause: error.cause, hasFindings: Object.hasOwn(error, 'findings') }),
    );
    console.log(JSON.stringify({ ...outcome, reads }));
    `,
  );
  const message = 'EIO: cannot read plugin config';
  const finding = `${message} ('${path.join(repo.repoRoot, 'plugins/demo/aipm.config.ts')}')`;
  if (failFast) {
    const summary =
      'Build produced 1 hard validation finding(s):\n' +
      '  [demo] envelope-invalid: Failed to import aipm.config.ts: ' +
      message;
    expect(JSON.parse(output)).toEqual({
      message: summary,
      hasFindings: false,
      reads: 2,
    });
  } else {
    expect(JSON.parse(output)).toEqual({
      validation: {
        passed: false,
        findings: [{ severity: 'hard', code: 'freshness-io', message: finding }],
      },
      reads: 3,
    });
  }
});

it.skipIf(process.platform === 'win32')(
  'preserves fail-fast validation of a command path ending in a slash',
  async () => {
    repo = synthRegistryRepo([claude]);
    const plugin = path.join(repo.repoRoot, 'plugins/demo');
    fs.writeFileSync(path.join(plugin, 'extra'), 'A regular file');
    fs.writeFileSync(
      path.join(plugin, '.claude-plugin/plugin.json'),
      '{"name":"demo","version":"0.0.1","commands":"./extra/"}',
    );
    const output = await runProbe(
      repo.repoRoot,
      `
    import { build, buildWithOutcome } from ${JSON.stringify(core)};
    const root = process.argv[1];
    const options = { failFast: true };
    const rejection = (operation) => operation(root, options).then(
      () => 'resolved', error => error.message,
    );
    const legacy = await rejection(build);
    const outcome = await rejection(buildWithOutcome);
    const { validation } = await buildWithOutcome(root);
    console.log(JSON.stringify({ legacy, outcome, validation }));
    `,
    );
    const schemaMessage =
      '.claude-plugin/plugin.json commands references non-existent path: ./extra/';
    const legacy =
      'Build produced 1 hard validation finding(s):\n  [demo] schema-invalid: ' + schemaMessage;
    expect(JSON.parse(output)).toEqual({
      legacy,
      outcome: legacy,
      validation: {
        passed: false,
        findings: [
          {
            severity: 'hard',
            code: 'schema-invalid',
            plugin: 'demo',
            message: schemaMessage,
            hint: 'create plugins/demo/extra/ or remove the reference from plugin.json',
          },
        ],
      },
    });
  },
);

it('uses the cached source to match unpublished skill references', async () => {
  const file = 'plugins/demo/skills/demo/SKILL.md';
  repo = synthRegistryRepo([
    {
      ...claude,
      files: {
        ...claude.files,
        'skills/demo/SKILL.md':
          '---\nname: demo\ndescription: Example skill\n---\nUse release-checklist.\n',
      },
    },
  ]);
  const unpublished = path.join(repo.repoRoot, '.claude/skills/release-checklist/SKILL.md');
  fs.mkdirSync(path.dirname(unpublished), { recursive: true });
  fs.writeFileSync(
    unpublished,
    '---\nname: release-checklist\ndescription: Release helper\nmetadata:\n  internal: true\n---\n',
  );
  const output = await runProbe(
    repo.repoRoot,
    `
    import path from 'node:path';
    import { lint } from ${JSON.stringify(core)};
    const root = process.argv[1];
    const file = path.join(root, ${JSON.stringify(file)});
    const set = WeakMap.prototype.set;
    let documents = 0;
    WeakMap.prototype.set = function (key, value) {
      if (key.format === 'frontmatter' && key.path === file) {
        documents++;
        key.text = 'Cached document text';
      }
      return set.call(this, key, value);
    };
    try {
      const { diagnostics } = await lint(root);
      const references = diagnostics
        .filter(({ ruleId }) => ruleId === 'correctness/unpublished-skill-reference')
        .map(({ severity, file, range }) => ({ severity, file, range }));
      console.log(JSON.stringify({ documents, references }));
    } finally {
      WeakMap.prototype.set = set;
    }
  `,
  );
  expect(JSON.parse(output)).toEqual({
    documents: 1,
    references: [
      {
        severity: 'warn',
        file,
        range: { start: { line: 5, col: 5 }, end: { line: 5, col: 22 } },
      },
    ],
  });
});

it('compares Gemini bundle assets without encoding their bytes', async () => {
  repo = synthRegistryRepo([
    {
      name: 'demo',
      targets: ['gemini'],
      files: { 'gemini-extension.json': '{"name":"demo","version":"0.0.1"}' },
    },
  ]);
  const output = await runProbe(
    repo.repoRoot,
    `
    import fs from 'node:fs';
    import path from 'node:path';
    import { build, validate } from ${JSON.stringify(core)};
    const root = process.argv[1];
    const file = 'skills/demo/fixture.bin';
    const source = path.join(root, 'plugins/demo', file);
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.writeFileSync(path.join(path.dirname(source), 'SKILL.md'), '---\\nname: demo\\ndescription: Example skill\\n---\\n');
    fs.writeFileSync(source, Buffer.from([0xfa, 0x00, 0xff, 0x80]));
    await build(root, { failFast: true });
    const toString = Buffer.prototype.toString;
    let encoded = 0;
    Buffer.prototype.toString = function (encoding, ...args) {
      if (encoding === 'base64' && this.length === 4 && this[0] === 0xfa) encoded++;
      return toString.call(this, encoding, ...args);
    };
    try {
      delete process.env.CI;
      const clean = await validate(root);
      fs.writeFileSync(path.join(root, 'dist/gemini/demo', file), Buffer.from([0xfa, 0xff, 0x00, 0x80]));
      const local = await validate(root);
      process.env.CI = '1';
      const ci = await validate(root);
      console.log(JSON.stringify({ clean, local, ci, encoded }));
    } finally {
      Buffer.prototype.toString = toString;
    }
  `,
  );
  const finding = {
    code: 'freshness',
    plugin: 'demo',
    message:
      "Generated bundle file 'dist/gemini/demo/skills/demo/fixture.bin' is stale — it differs from what `aipm build` would produce.",
    hint: 'run `aipm build` to regenerate the gemini bundle.',
  };
  expect(JSON.parse(output)).toEqual({
    clean: { passed: true, findings: [] },
    local: { passed: true, findings: [{ severity: 'soft', ...finding }] },
    ci: { passed: false, findings: [{ severity: 'hard', ...finding }] },
    encoded: 0,
  });
});

it('reports a temporary root bundle read without a plugin', async () => {
  repo = synthRegistryRepo(
    [
      {
        name: 'gem',
        targets: ['gemini'],
        files: {
          'gemini-extension.json': '{"name":"gem","version":"0.0.1"}',
        },
      },
    ],
    { name: 'workspace' },
  );
  const output = await runProbe(
    repo.repoRoot,
    `
    import fs from 'node:fs';
    import path from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    import { buildWithOutcome } from ${JSON.stringify(core)};
    const readFile = fs.readFileSync;
    let reads = 0;
    fs.readFileSync = (file, ...args) => {
      if (typeof file === 'string' && path.basename(file) === 'gemini-extension.json' &&
          path.basename(path.dirname(file)).startsWith('aipm-root-gemini-') && ++reads === 2) {
        throw Object.assign(new Error('EIO: cannot read root bundle manifest'), { code: 'EIO', path: file });
      }
      return readFile(file, ...args);
    };
    syncBuiltinESMExports();
    const { validation } = await buildWithOutcome(process.argv[1], { failFast: true });
    console.log(JSON.stringify({ validation, reads }));
    `,
  );
  expect(JSON.parse(output)).toEqual({
    validation: {
      passed: false,
      findings: [
        {
          severity: 'hard',
          code: 'freshness-io',
          message: expect.stringMatching(
            /^EIO: cannot read root bundle manifest \('.*aipm-root-gemini-\w+[/\\]gemini-extension\.json'\)$/,
          ) as unknown,
        },
      ],
    },
    reads: 3,
  });
});

it.skipIf(process.platform === 'win32')(
  'evaluates a symlinked config at the config entry path',
  async () => {
    repo = synthRegistryRepo([claude]);
    const config = path.join(repo.repoRoot, 'plugins/demo/aipm.config.ts');
    const configDir = path.join(repo.repoRoot, 'config');
    const source = path.join(configDir, 'demo.ts');
    fs.mkdirSync(configDir);
    fs.writeFileSync(
      path.join(path.dirname(config), 'defaults.ts'),
      'export const target = "claude";',
    );
    fs.writeFileSync(
      source,
      `import { defineConfig } from '@ai-plugin-marketplace/core';
const { target } = await import('./defaults.ts');
if (import.meta.url !== ${JSON.stringify(pathToFileURL(config).href)}) {
  throw new Error('Unexpected config filename');
}
export default defineConfig({ version: '0.0.1', targets: [target] });
`,
    );
    fs.rmSync(config);
    fs.symlinkSync('../../config/demo.ts', config);

    const { legacy, io } = await compareBuilds(repo.repoRoot, mainCore ?? core);
    expect(legacy.validation).toEqual({ passed: true, findings: [] });
    expect(io).toEqual([]);
  },
);

it('includes the full read failure when a config is too large', async () => {
  repo = synthRegistryRepo([claude]);
  const output = await runProbe(
    repo.repoRoot,
    `
    import fs from 'node:fs';
    import { constants } from 'node:buffer';
    import path from 'node:path';
    import { buildWithOutcome } from ${JSON.stringify(core)};
    const root = process.argv[1];
    await new Promise(resolve => setTimeout(resolve, 5_100));
    fs.truncateSync(path.join(root, 'plugins/demo/aipm.config.ts'), constants.MAX_STRING_LENGTH + 1);
    const outcome = await buildWithOutcome(root);
    console.log(JSON.stringify({ outcome, limit: constants.MAX_STRING_LENGTH.toString(16) }));
    `,
    20_000,
  );
  const { outcome, limit } = JSON.parse(output) as {
    outcome: unknown;
    limit: string;
  };
  const config = path.join(repo.repoRoot, 'plugins/demo/aipm.config.ts');
  expect(outcome).toStrictEqual({
    results: [],
    validation: {
      passed: false,
      findings: [
        {
          code: 'freshness-io',
          severity: 'hard',
          message: `Cannot create a string longer than 0x${limit} characters ('${config}')`,
        },
      ],
    },
  });
});

it.skipIf(process.platform !== 'linux')(
  'retains the partial repo-root bundle when legacy build rejects',
  async () => {
    repo = synthRegistryRepo(
      [
        claude,
        {
          name: 'gem',
          targets: ['gemini'],
          files: { 'gemini-extension.json': '{"name":"gem","version":"0.0.1"}' },
        },
      ],
      { name: 'workspace' },
    );
    const root = repo.repoRoot;
    fs.mkdirSync(path.join(root, 'plugins/gem/commands/bad.toml'), { recursive: true });

    const probe = async (entry: string) => {
      const temp = fs.mkdtempSync(path.join(root, 'scratch-'));
      const output = await runProbe(
        root,
        `
        import fs from 'node:fs';
        import path from 'node:path';
        import { build } from ${JSON.stringify(entry)};
        const temp = ${JSON.stringify(temp)};
        process.env.TMPDIR = temp;
        const code = await build(path.join(process.argv[1], 'plugins/demo'), { failFast: true }).then(
          () => 'resolved',
          (error) => error.code,
        );
        const bundles = fs.readdirSync(temp)
          .filter(name => /^aipm-root-gemini-[a-zA-Z0-9]{6}$/.test(name))
          .map(name => name.replace(/[a-zA-Z0-9]{6}$/, 'TEMP'));
        console.log(JSON.stringify({ code, bundles }));
        `,
      );
      return JSON.parse(output) as unknown;
    };

    const expected = { code: 'EISDIR', bundles: ['aipm-root-gemini-TEMP'] };
    if (mainCore !== undefined) expect(await probe(mainCore)).toEqual(expected);
    expect(await probe(core)).toEqual(expected);
  },
);
