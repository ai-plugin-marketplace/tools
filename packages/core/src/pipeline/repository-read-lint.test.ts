import { execFile, type ExecFileOptions } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, relative, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ESLint, Linter, type Rule } from 'eslint';
import ts from 'typescript';
import { expect, it } from 'vitest';

const extensions = ['ts', 'mts', 'cts', 'tsx'];

const workspace = new URL('../../../../', import.meta.url);

function runFixture(args: string[], options: ExecFileOptions) {
  return new Promise<{ status: number; stdout: string; stderr: string }>((resolve, reject) => {
    execFile(process.execPath, args, { ...options, encoding: 'utf8' }, (error, stdout, stderr) => {
      const status = error ? error.code : 0;
      if (typeof status === 'number') {
        resolve({ status, stdout, stderr });
      } else {
        reject(new Error('Fixture command failed', { cause: error }));
      }
    });
  });
}

function installLintConfig(root: string): void {
  copyFileSync(new URL('eslint.config.mjs', workspace), join(root, 'eslint.config.mjs'));
  symlinkSync(
    fileURLToPath(new URL('node_modules', workspace)),
    join(root, 'node_modules'),
    'junction',
  );
}

function fixtureESLint(root: string, files: string[]): ESLint {
  installLintConfig(root);
  const project = JSON.stringify({
    compilerOptions: { strict: true, target: 'es2022', module: 'nodenext' },
    files,
  });
  writeFileSync(join(root, 'packages/core/tsconfig.json'), project);
  writeFileSync(join(root, 'tsconfig.eslint.json'), project);
  return new ESLint({ cwd: root });
}

it('keeps repository read and assertion rules enabled by core production lint', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aipm-core-inline-lint-'));
  try {
    const file = join(root, 'packages/core/src/pipeline/scaffold.ts');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      [
        '/* eslint-disable repository-reads/filesystem-entry, @typescript-eslint/consistent-type-assertions */',
        "import { existsSync } from 'node:fs';",
        'export function present(read: (path: string) => unknown = existsSync) {',
        "  return read('aipm.repo.ts') as boolean;",
        '}',
      ].join('\n'),
    );
    const [report] = await fixtureESLint(root, [file]).lintFiles([file]);
    expect(report?.messages.map(({ line, ruleId, severity }) => [line, ruleId, severity])).toEqual([
      [1, null, 1],
      [2, 'repository-reads/filesystem-entry', 2],
      [4, '@typescript-eslint/consistent-type-assertions', 2],
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.each(extensions)(
  'rejects type assertions in .%s and allows const assertions',
  async (extension) => {
    const root = mkdtempSync(join(tmpdir(), 'aipm-repository-read-lint-'));
    try {
      const files = ['pipeline/repository-fs.ts', `pipeline/build.${extension}`].map((name) => {
        const file = join(root, 'packages/core/src', name);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(
          file,
          [
            'export function select<T extends { name: string }>(input: unknown) {',
            "  type Selected = T['name'];",
            '  return input as Selected;',
            '}',
            'declare const input: unknown;',
            'export const name = input as string;',
            ...(extension === 'tsx' ? [] : ['export const value = <string>input;']),
            'export const targets = ["claude"] as const;',
          ].join('\n'),
        );
        return file;
      });
      const eslint = fixtureESLint(root, files);
      const reports = await eslint.lintFiles(files);
      expect(reports).toHaveLength(2);
      for (const report of reports) {
        expect(
          report.messages
            .filter(({ ruleId }) => ruleId === '@typescript-eslint/consistent-type-assertions')
            .map(({ line, messageId }) => [line, messageId]),
        ).toEqual([[3, 'never'], [6, 'never'], ...(extension === 'tsx' ? [] : [[7, 'never']])]);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  30_000,
);

it.each(extensions)(
  'limits repository reader factory imports in .%s',
  async (extension) => {
    const root = mkdtempSync(join(tmpdir(), 'aipm-reader-entry-lint-'));
    try {
      const dir = join(root, 'packages/core/src/pipeline');
      mkdirSync(dir, { recursive: true });
      const probes = [
        [
          `consumer.${extension}`,
          [
            "import { createValidationReader as legacy } from './repository-fs.js';",
            "import * as reads from './repository-fs.js';",
            "import defaultRead from './repository-fs.js';",
            "import reader = require('./repository-fs.js');",
            "export * from './repository-fs.js';",
            "export { observeRepositoryIo as observe } from './repository-fs.js';",
            "const module = import('./repository-fs.js');",
            'const dynamic = import(`./repository-fs.js`);',
            "const cjs = require('./repository-fs.js');",
            'const template = require(`./repository-fs.js`);',
            "const computed = import('./repository-' + 'fs.js');",
            "import type { InvocationRepositoryFs } from './repository-fs.js';",
            "import { repositoryPresence } from './repository-fs.js';",
            "void import('../targets/claude/validate.js');",
            "void import('../pipeline/validate.js');",
          ],
          [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 15],
        ],
        [
          `build.${extension}`,
          [
            "import { createValidationReader } from './repository-fs.js';",
            "import { observeRepositoryIo } from './repository-fs.js';",
            "import * as reads from './repository-fs.js';",
          ],
          extension === 'ts' ? [2, 3] : [1, 2, 3],
        ],
      ] as const;
      const files = probes.map(([name, lines]) => {
        const file = join(dir, name);
        writeFileSync(file, lines.join('\n'));
        return file;
      });
      const eslint = fixtureESLint(root, files);
      const reports = await eslint.lintFiles(files);
      for (const [name, , lines] of probes) {
        const report = reports.find((result) => result.filePath === join(dir, name));
        expect(
          report?.messages
            .filter(({ ruleId }) => ruleId === 'repository-reads/invocation-entry')
            .map(({ line }) => line),
        ).toEqual(lines);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  30_000,
);

it('restricts repository text access to decision modules', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aipm-repository-text-lint-'));
  try {
    const fixtures = [
      [
        'pipeline/repository-fs.ts',
        'export const repositoryText = (source: { text: string }) => source.text;',
        [],
      ],
      [
        'lint/document.ts',
        [
          "import { repositoryText as unwrap } from '../pipeline/repository-fs.js';",
          'export const parseFrontmatterDocument = (source: { text: string }) => unwrap(source);',
          "export { repositoryText as unwrapText } from '../pipeline/repository-fs.js';",
        ].join('\n'),
        [1, 3],
      ],
      [
        'pipeline/validate.ts',
        [
          "import { repositoryText } from './repository-fs.js';",
          'export const validateText = (source: { text: string }) => repositoryText(source);',
        ].join('\n'),
        [],
      ],
    ] as const;
    const files = fixtures.map(([name, source]) => {
      const file = join(root, 'packages/core/src', name);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, source);
      return file;
    });
    const reports = await fixtureESLint(root, files).lintFiles(files);
    for (const [name, , lines] of fixtures) {
      const report = reports.find(({ filePath }) =>
        filePath.endsWith(join('src', ...name.split('/'))),
      );
      expect(report?.messages.map(({ line, ruleId }) => [line, ruleId])).toEqual(
        lines.map((line) => [line, 'repository-reads/invocation-entry']),
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.each(extensions)(
  'enforces module specifiers and forbidden identifiers in .%s',
  async (extension) => {
    const root = mkdtempSync(join(tmpdir(), 'aipm-filesystem-entry-lint-'));
    try {
      const file = join(root, 'packages/core/src/pipeline', `scaffold.${extension}`);
      const helper = join(dirname(file), 'helper.ts');
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(helper, 'export const title = "Plugin";');
      writeFileSync(
        file,
        [
          "import fs from 'node:fs';",
          "import type { Stats } from 'fs';",
          "export * from 'node:fs/promises';",
          "export { readFile } from 'fs/promises';",
          "import nativeFs = require('node:fs');",
          "type Dirent = import('node:fs').Dirent;",
          "void import('node:fs');",
          'void import(`node:fs`);',
          "void import('node:' + 'fs');",
          'void import(specifier);',
          "const read = require('fs');",
          'const promiseRead = (require)(`fs/promises`);',
          "const readAgain = module['require']('node:fs');",
          'const load = require;',
          'const { require: loadFromModule } = module;',
          'const dynamicRead = require(specifier);',
          "const builtin = process.getBuiltinModule('node:fs');",
          "const otherBuiltin = process['getBuiltinModule']?.('fs');",
          'const { getBuiltinModule: loadBuiltin } = process;',
          "import { createRequire as loader } from 'node:module';",
          "void import('node:path');",
          "const url = require('node:url');",
          "const text = 'node:fs';",
          "import { getBuiltinModule as fromNode } from 'node:process'; fromNode('node:fs').readFileSync(file);",
          "import { getBuiltinModule as fromProcess } from 'process';",
          "export { getBuiltinModule as reexported } from 'node:process';",
          "export { getBuiltinModule as reexportedToo } from 'process';",
          'const getBuiltinModule = () => undefined;',
          'const object = { getBuiltinModule: null };',
          "const { 'getBuiltinModule': getModule } = process;",
          "import json from 'unlisted-package';",
          "import { title } from './helper.js'; void title;",
          "type BufferType = import('node:buffer').Buffer;",
          "export * from './helper.js';",
          'void import(`node:path`);',
          'const template = require(`node:url`);',
          "void import('./repository-input.js');",
          "import { invalidRepositoryInput } from './repository-input.js';",
          "import { loadEnvFile as load, env } from 'node:process';",
          "import * as nodeProcess from 'node:process';",
          "load('.env'); void env['AIPM_LABEL'];",
          "nodeProcess.loadEnvFile('.env');",
          "process.loadEnvFile('.env');",
          "process['loadEnvFile']('.env');",
          "const { 'loadEnvFile': readEnv } = process;",
          "export { loadEnvFile as loadFromProcess } from 'process';",
          'const local = { loadEnvFile: null };',
          ...['fs', 'fs/promises', 'node:fs', 'node:fs/promises', 'module', 'node:module'].flatMap(
            (specifier) => [
              `import ${JSON.stringify(specifier)};`,
              `void import(${JSON.stringify(specifier)});`,
              `require(${JSON.stringify(specifier)});`,
            ],
          ),
          'const { [`loadEnvFile`]: loadLiteral } = process;',
          'const { [`getBuiltinModule`]: getLiteral } = process;',
          "const strings = ['loadEnvFile', 'getBuiltinModule'];",
          'const templates = [`loadEnvFile`, `getBuiltinModule`];',
          'const computed = { [`loadEnvFile`]: null, [`getBuiltinModule`]: null };',
          'type Names = "loadEnvFile" | "getBuiltinModule";',
          'class Example { #getBuiltinModule = null; #loadEnvFile = null; }',
          'const token = `loadEnvFile${title}`;',
        ].join('\n'),
      );
      const eslint = fixtureESLint(root, [file, helper]);
      const [report] = await eslint.lintFiles([file]);
      expect(report?.fatalErrorCount).toBe(0);
      expect(
        report?.messages
          .filter(({ ruleId }) => ruleId === 'repository-reads/filesystem-entry')
          .map(({ line }) => line),
      ).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 24, 25, 26, 27, 28,
        29, 30, 35, 36, 39, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59,
        60, 61, 62, 63, 64, 65, 66, 67, 68, 68, 69, 69, 70, 70, 71, 71, 72, 72, 73,
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  30_000,
);

it.each([
  { platform: 'POSIX', nativePath: posix, base: '/a' },
  { platform: 'Windows', nativePath: win32, base: 'C:\\a' },
])('limits reader factory imports with $platform paths', async ({ nativePath, base }) => {
  const config = new URL('eslint.config.mjs', workspace).href;
  const { invocationEntryRule } = (await import(config)) as {
    invocationEntryRule: (
      sourceDir: string,
      paths: typeof posix,
    ) => {
      create(context: Pick<Rule.RuleContext, 'filename' | 'report'>): Rule.RuleListener;
    };
  };
  const sourceDir = nativePath.join(base, 'packages/core/src');
  const rule = invocationEntryRule(sourceDir, nativePath);
  const linter = new Linter();
  const lint = (filename: string) =>
    linter
      .verify(
        `import { createValidationReader } from ${JSON.stringify(nativePath.join(sourceDir, 'pipeline/repository-fs.js'))};`,
        {
          plugins: {
            'repository-reads': {
              rules: {
                'invocation-entry': {
                  create: (context) =>
                    rule.create({
                      filename,
                      report(finding) {
                        context.report(finding);
                      },
                    }),
                },
              },
            },
          },
          rules: { 'repository-reads/invocation-entry': 'error' },
        },
      )
      .map(({ line, ruleId }) => [line, ruleId]);
  expect(lint(nativePath.join(sourceDir, 'pipeline/build.ts'))).toEqual([]);
  expect(lint(nativePath.join(base, 'other/packages/core/src/pipeline/build.ts'))).toEqual([
    [1, 'repository-reads/invocation-entry'],
  ]);
});

it('lints the production files selected by the core TypeScript project', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aipm-core-source-lint-'));
  try {
    const production = [
      'src/plugin.config.js/reader.ts',
      'src/plugin.config.mjs/reader.ts',
      'src/plugin.config.ts/reader.ts',
      'src/pipeline/dist/ownership.ts',
      'src/pipeline/config.config.mts',
      'src/pipeline/spec.test.cts',
      'src/pipeline/component.tsx',
      'src/pipeline/x.ts',
    ].sort();
    const support = ['src/pipeline/spec.test.ts', 'src/test-support/helper.ts'];
    const excluded = [
      'src/pipeline/x.tsx',
      'src/pipeline/x.d.ts',
      'src/.flat.ts',
      'src/.private/file.ts',
      'dist/ownership.ts',
    ];
    const core = join(root, 'packages/core');
    for (const name of [...production, ...support, ...excluded]) {
      const file = join(core, name);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "import 'node:fs';\nexport const owner = 'demo' as string;\n");
    }
    const declaration = 'types/file-stat.d.ts';
    mkdirSync(join(core, 'types'));
    writeFileSync(join(core, declaration), "export type { Stats as FileStat } from 'node:fs';\n");
    const sharedDeclaration = '../../shared/probe.d.ts';
    mkdirSync(join(root, 'shared'));
    writeFileSync(join(core, sharedDeclaration), "export type { Stats } from 'node:fs';\n");
    writeFileSync(
      join(core, 'src/index.ts'),
      "export type { FileStat } from '../types/file-stat.js';\n",
    );
    const linked = join(root, 'linked-source');
    mkdirSync(linked);
    writeFileSync(join(linked, 'reader.ts'), "import 'node:fs';\n");
    symlinkSync(linked, join(core, 'src/linked'), 'junction');
    const linkedFile = 'src/linked/reader.ts';
    installLintConfig(root);
    for (const file of [
      'tsconfig.base.json',
      'tsconfig.eslint.json',
      'packages/core/package.json',
      'packages/core/tsconfig.json',
    ]) {
      copyFileSync(new URL(file, workspace), join(root, file));
    }
    copyFileSync(new URL('packages/core/lint.mjs', workspace), join(core, 'lint.mjs'));
    const configFile = join(core, 'tsconfig.json');
    copyFileSync(configFile, join(core, 'tsconfig.fixture.json'));
    writeFileSync(
      configFile,
      JSON.stringify({ extends: './tsconfig.fixture.json', files: [sharedDeclaration] }),
    );
    const pnpm = process.env['npm_execpath'];
    if (pnpm === undefined) throw new Error('Run the lint fixture through pnpm.');
    const lintEnv: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: '1' };
    delete lintEnv['FORCE_COLOR'];
    const lint = (...args: string[]) =>
      runFixture([pnpm, '--silent', 'run', 'check:lint-ts', '--format=json', ...args], {
        cwd: core,
        env: lintEnv,
      });
    expect(await lint()).toMatchObject({
      status: 1,
      stdout: '',
      stderr: 'Add these core files to packages/core/tsconfig.json:\ntypes/file-stat.d.ts\n',
    });
    writeFileSync(
      configFile,
      JSON.stringify({
        extends: './tsconfig.fixture.json',
        files: [declaration, sharedDeclaration],
      }),
    );
    writeFileSync(join(core, 'src/test-support/helper.ts'), 'debugger;\n');

    const testLint = await lint();
    expect(testLint.status).toBe(1);
    expect(testLint.stdout).toContain("Unexpected 'debugger' statement");
    expect(testLint.stdout).toContain('no-debugger');
    writeFileSync(
      join(core, 'src/test-support/helper.ts'),
      "import 'node:fs';\nexport const owner = 'demo' as string;\n",
    );

    const config = ts.readConfigFile(configFile, (file) => ts.sys.readFile(file));
    const project = ts.parseJsonConfigFileContent(config.config, ts.sys, core);
    expect(project.errors).toEqual([]);
    const fromCore = (file: string) => relative(core, file).replaceAll('\\', '/');
    const projectFiles = project.fileNames.map(fromCore).sort();
    expect(projectFiles).toEqual(
      [...production, linkedFile, 'src/index.ts', declaration, sharedDeclaration].sort(),
    );

    const { status, stdout, stderr } = await lint();
    expect(status, stderr).toBe(1);
    const reports = JSON.parse(stdout) as ESLint.LintResult[];
    expect(reports.map(({ filePath }) => fromCore(filePath)).sort()).toEqual(projectFiles);
    for (const { filePath, messages } of reports) {
      if ([linkedFile, declaration, sharedDeclaration].includes(fromCore(filePath))) {
        expect(messages.map(({ line, ruleId }) => [line, ruleId])).toEqual([
          [1, 'repository-reads/filesystem-entry'],
        ]);
        continue;
      }
      expect(messages.map(({ line, ruleId }) => [line, ruleId])).toEqual(
        production.includes(fromCore(filePath))
          ? [
              [1, 'repository-reads/filesystem-entry'],
              [2, '@typescript-eslint/consistent-type-assertions'],
            ]
          : [],
      );
    }

    const ignored = await lint('--ignore-pattern', '**/src/', '--ignore-pattern', '**/types/');
    expect(ignored.status, ignored.stderr).toBe(1);
    const ignoredReports = JSON.parse(ignored.stdout) as ESLint.LintResult[];
    expect(ignoredReports.map(({ filePath }) => fromCore(filePath)).sort()).toEqual(projectFiles);
    for (const report of ignoredReports) {
      if (fromCore(report.filePath) === sharedDeclaration) {
        expect(report.messages.map(({ line, ruleId }) => [line, ruleId])).toEqual([
          [1, 'repository-reads/filesystem-entry'],
        ]);
        continue;
      }
      expect(report.errorCount).toBe(0);
      expect(report.warningCount).toBe(1);
      expect(report.messages[0]?.ruleId).toBeNull();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);

it('requires a project entry for a core declaration imported through a directory symlink', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aipm-core-declaration-lint-'));
  try {
    const core = join(root, 'packages/core');
    const cli = join(root, 'packages/cli');
    const types = join(core, 'types');
    mkdirSync(join(core, 'src'), { recursive: true });
    mkdirSync(cli, { recursive: true });
    mkdirSync(types);
    symlinkSync(types, join(cli, 'types'), 'junction');
    writeFileSync(
      join(core, 'src/index.ts'),
      "export type { ManifestStat } from '../../cli/types/manifest-stat.js';\n",
    );
    writeFileSync(
      join(types, 'manifest-stat.d.ts'),
      "export type { Stats as ManifestStat } from 'node:fs';\n",
    );
    copyFileSync(new URL('packages/core/lint.mjs', workspace), join(core, 'lint.mjs'));
    installLintConfig(root);
    const project = (files: string[]) =>
      JSON.stringify({
        compilerOptions: { strict: true, target: 'es2022', module: 'nodenext' },
        files,
      });
    const configFile = join(core, 'tsconfig.json');
    writeFileSync(configFile, project(['src/index.ts']));
    writeFileSync(join(root, 'tsconfig.eslint.json'), project(['packages/core/src/index.ts']));

    const lint = () => runFixture(['lint.mjs', '--format=json'], { cwd: core });
    expect(await lint()).toMatchObject({
      status: 1,
      stdout: '',
      stderr: 'Add these core files to packages/core/tsconfig.json:\ntypes/manifest-stat.d.ts\n',
    });

    writeFileSync(configFile, project(['src/index.ts', 'types/manifest-stat.d.ts']));
    const { status, stdout, stderr } = await lint();
    expect(status, stderr).toBe(1);
    const reports = JSON.parse(stdout) as ESLint.LintResult[];
    expect(
      reports.flatMap(({ filePath, messages }) =>
        messages.map(({ line, ruleId }) => [
          relative(core, filePath).replaceAll('\\', '/'),
          line,
          ruleId,
        ]),
      ),
    ).toEqual([['types/manifest-stat.d.ts', 1, 'repository-reads/filesystem-entry']]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

it.each(['check:lint-ts', 'check'])(
  'reruns core %s after an external declaration changes and checks CLI cache behavior',
  async (target) => {
    const root = mkdtempSync(join(tmpdir(), 'aipm-core-lint-cache-'));
    try {
      const core = join(root, 'packages/core');
      const cli = join(root, 'packages/cli');
      const shared = join(root, 'shared');
      mkdirSync(join(core, 'src'), { recursive: true });
      mkdirSync(cli, { recursive: true });
      mkdirSync(shared);
      installLintConfig(root);
      for (const file of [
        'nx.json',
        'tsconfig.base.json',
        'tsconfig.eslint.json',
        'packages/core/lint.mjs',
      ]) {
        copyFileSync(new URL(file, workspace), join(root, file));
      }
      writeFileSync(join(root, 'package.json'), '{"name":"lint-cache-fixture","private":true}');
      const nx = fileURLToPath(new URL('node_modules/nx/dist/bin/nx.js', workspace));
      const { nx: coreNx } = JSON.parse(
        readFileSync(new URL('packages/core/package.json', workspace), 'utf-8'),
      ) as { nx?: unknown };
      writeFileSync(join(core, 'package.json'), JSON.stringify({ name: 'core', nx: coreNx }));
      writeFileSync(
        join(core, 'project.json'),
        JSON.stringify({
          name: 'core',
          targets: {
            'check:lint-ts': { command: 'node lint.mjs', options: { cwd: 'packages/core' } },
            check: {
              command: 'node ../../node_modules/nx/dist/bin/nx.js run core:check:lint-ts',
              options: { cwd: 'packages/core' },
            },
          },
        }),
      );
      const { nx: cliNx } = JSON.parse(
        readFileSync(new URL('packages/cli/package.json', workspace), 'utf-8'),
      ) as { nx?: unknown };
      writeFileSync(join(cli, 'package.json'), JSON.stringify({ name: 'cli', nx: cliNx }));
      const cliChecks = join(root, 'cli-checks');
      writeFileSync(
        join(root, 'check-cli.cjs'),
        "require('node:fs').appendFileSync('cli-checks', 'ran ');\n" +
          "console.log('CLI parity revision ' + process.env.AIPM_MAIN_CORE_REVISION);\n",
      );
      writeFileSync(
        join(cli, 'project.json'),
        JSON.stringify({
          name: 'cli',
          targets: {
            [target]: {
              command: 'node check-cli.cjs',
            },
          },
        }),
      );
      const config = join(core, 'tsconfig.json');
      writeFileSync(
        config,
        JSON.stringify({
          extends: '../../tsconfig.base.json',
          files: ['../../shared/probe.d.ts'],
          include: ['src'],
        }),
      );
      writeFileSync(join(core, 'src/index.ts'), 'export {};\n');
      writeFileSync(join(core, 'src/fixture.test.ts'), 'export {};\n');
      const declaration = join(shared, 'probe.d.ts');
      const env = {
        ...process.env,
        NX_SKIP_NX_CACHE: 'false',
        NX_DISABLE_NX_CACHE: 'false',
        NX_DAEMON: 'false',
        NX_NO_CLOUD: 'true',
        NX_CACHE_DIRECTORY: join(root, '.nx/cache'),
        NX_WORKSPACE_DATA_DIRECTORY: join(root, '.nx/workspace-data'),
        NX_WORKSPACE_ROOT_PATH: root,
      };
      const run = (project: string, revision?: string) =>
        runFixture([nx, 'run', `${project}:${target}`, '--outputStyle=static'], {
          cwd: root,
          env: { ...env, AIPM_MAIN_CORE_REVISION: revision },
          timeout: 45_000,
        });

      writeFileSync(declaration, 'export interface Stats { size: number }\n');
      const first = await run('core');
      expect(first.status, first.stdout + first.stderr).toBe(0);
      writeFileSync(declaration, "export type { Stats } from 'node:fs';\n");
      const second = await run('core');
      expect(second.status, second.stdout + second.stderr).toBe(1);
      expect(second.stdout).toContain('1:1');
      expect(second.stdout).toContain('repository-reads/filesystem-entry');

      const firstCli = await run('cli', '1111111111111111111111111111111111111111');
      expect(firstCli.status, firstCli.stdout + firstCli.stderr).toBe(0);
      expect(firstCli.stdout).toContain(
        'CLI parity revision 1111111111111111111111111111111111111111',
      );
      const secondCli = await run('cli', '2222222222222222222222222222222222222222');
      expect(secondCli.status, secondCli.stdout + secondCli.stderr).toBe(0);
      if (target === 'check') {
        expect(secondCli.stdout).toContain(
          'CLI parity revision 2222222222222222222222222222222222222222',
        );
        expect(readFileSync(cliChecks, 'utf-8')).toBe('ran ran ');
      } else {
        expect(secondCli.stdout).toContain(
          'CLI parity revision 1111111111111111111111111111111111111111',
        );
        expect(readFileSync(cliChecks, 'utf-8')).toBe('ran ');
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  120_000,
);
