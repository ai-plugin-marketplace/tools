import { realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

import eslint from '@eslint/js';
import ts from 'typescript';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';
import apiExtractorPlugin from '@api-extractor-tools/eslint-plugin';

const restrictedRepositoryIdentifiers = new Set(['getBuiltinModule', 'loadEnvFile']);

function moduleSource(node) {
  if (node?.type === 'Literal') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis[0].value.cooked;
  }
  return undefined;
}

const restrictedRepositoryModules = new Set([
  'fs',
  'fs/promises',
  'node:fs',
  'node:fs/promises',
  'module',
  'node:module',
]);

function parseProject(file) {
  const project = ts.getParsedCommandLineOfConfigFile(
    resolve(import.meta.dirname, file),
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (error) => {
        throw new Error(ts.flattenDiagnosticMessageText(error.messageText, '\n'));
      },
    },
  );
  if (project.errors.length > 0) {
    throw new Error(
      ts.formatDiagnostics(project.errors, {
        getCurrentDirectory: ts.sys.getCurrentDirectory,
        getCanonicalFileName: (name) => name,
        getNewLine: () => ts.sys.newLine,
      }),
    );
  }
  return project;
}

const coreSourceDir = resolve(import.meta.dirname, 'packages/core/src');
function isWithin(dir, file) {
  const name = relative(dir, file);
  return name !== '' && name !== '..' && !name.startsWith('..' + sep) && !isAbsolute(name);
}

const corePackageDir = dirname(coreSourceDir);
const coreProject = parseProject('packages/core/tsconfig.json');
export const coreLintFiles = coreProject.fileNames;
const coreSourcePaths = new Set(coreLintFiles.map((file) => resolve(file)));
const coreSourceFiles = [(file) => coreSourcePaths.has(resolve(file))];

export function checkCoreProjectFiles() {
  const realCoreDir = realpathSync.native(corePackageDir);
  const realCoreSourcePaths = new Set(coreLintFiles.map((file) => realpathSync.native(file)));
  const program = ts.createProgram({
    rootNames: coreProject.fileNames,
    options: coreProject.options,
    projectReferences: coreProject.projectReferences,
  });
  const missing = new Set();
  for (const { fileName } of program.getSourceFiles()) {
    const logicalPath = resolve(fileName);
    if (coreSourcePaths.has(logicalPath)) continue;
    const realPath = realpathSync.native(logicalPath);
    if (realCoreSourcePaths.has(realPath)) continue;

    const logicalName = relative(corePackageDir, logicalPath);
    if (isWithin(realCoreDir, realPath)) {
      missing.add(relative(realCoreDir, realPath).split(sep).join('/'));
    } else if (
      isWithin(corePackageDir, logicalPath) &&
      !logicalName.split(sep).includes('node_modules')
    ) {
      missing.add(logicalName.split(sep).join('/'));
    }
  }
  if (missing.size > 0) {
    throw new Error(
      `Add these core files to packages/core/tsconfig.json:\n${[...missing].sort().join('\n')}`,
    );
  }
}

// Keep test files available for explicit ESLint invocations such as lint-staged.
const coreNonIgnoredPaths = new Set(coreSourcePaths);
for (const file of parseProject('tsconfig.eslint.json').fileNames) {
  if (isWithin(coreSourceDir, resolve(file))) coreNonIgnoredPaths.add(resolve(file));
}
// ESLint checks directories before enumerating files.
for (const file of [...coreNonIgnoredPaths]) {
  for (let dir = dirname(file); dir !== dirname(dir); dir = dirname(dir)) {
    coreNonIgnoredPaths.add(dir);
  }
}

function ignoreWorkspacePath(file) {
  const absolute = resolve(file);
  if (coreNonIgnoredPaths.has(absolute)) return false;
  const name = relative(import.meta.dirname, absolute)
    .split(sep)
    .join('/');
  return (
    isWithin(coreSourceDir, absolute) ||
    name === '.git' ||
    name.startsWith('.git/') ||
    name.split('/').includes('node_modules') ||
    name.startsWith('docs/') ||
    /^packages\/[^/]+\/dist\//.test(name) ||
    /\.config\.(?:m?js|ts)$/.test(name)
  );
}

const repositoryReads = {
  rules: {
    'filesystem-entry': {
      meta: { schema: [] },
      create(context) {
        const report = (node) =>
          context.report({ node, message: 'Use repository-fs to read repository inputs.' });
        function check(node, source) {
          if (restrictedRepositoryModules.has(source)) report(node);
        }
        function checkLoad(node, specifier) {
          if (specifier?.type !== 'Literal' || typeof specifier.value !== 'string') report(node);
          else check(node, specifier.value);
        }
        function checkRequire(node) {
          const call = node.parent;
          if (call.type === 'CallExpression' && call.callee === node) {
            checkLoad(node, call.arguments[0]);
          } else {
            report(node);
          }
        }
        return {
          ImportDeclaration: (node) => check(node, node.source.value),
          ExportNamedDeclaration(node) {
            if (node.source !== null) check(node, node.source.value);
          },
          ExportAllDeclaration: (node) => check(node, node.source.value),
          TSImportType: (node) => checkLoad(node, node.source),
          TSExternalModuleReference: (node) => checkLoad(node, node.expression),
          ImportExpression: (node) => checkLoad(node, node.source),
          Identifier(node) {
            if (restrictedRepositoryIdentifiers.has(node.name)) report(node);
            if (node.name !== 'require') return;
            const parent = node.parent;
            if (parent.type === 'MemberExpression' && parent.property === node && !parent.computed)
              return;
            if (parent.type === 'Property' && parent.key === node && !parent.computed) return;
            checkRequire(node);
          },
          'PrivateIdentifier, JSXIdentifier'(node) {
            if (restrictedRepositoryIdentifiers.has(node.name)) report(node);
          },
          Literal(node) {
            if (restrictedRepositoryIdentifiers.has(node.value)) report(node);
          },
          TemplateElement(node) {
            if (
              restrictedRepositoryIdentifiers.has(node.value.cooked) ||
              restrictedRepositoryIdentifiers.has(node.value.raw)
            )
              report(node);
          },
          MemberExpression(node) {
            const name = node.computed ? moduleSource(node.property) : node.property.name;
            if (name === 'require' && !(node.computed && node.property.type === 'Identifier')) {
              checkRequire(node);
            }
          },
          'ObjectPattern > Property'(node) {
            const name = node.computed ? moduleSource(node.key) : (node.key.name ?? node.key.value);
            if (name === 'require') report(node);
          },
        };
      },
    },
    'invocation-entry': invocationEntryRule(),
  },
};

export function invocationEntryRule(
  sourceDir = coreSourceDir,
  paths = { dirname, isAbsolute, resolve },
) {
  const guardedPaths = new Set(
    ['repository-fs', 'build', 'validate'].flatMap((name) =>
      ['', '.js', '.ts'].map((ext) => paths.resolve(sourceDir, 'pipeline', name + ext)),
    ),
  );
  return {
    meta: { schema: [] },
    create(context) {
      const filename = paths.resolve(context.filename);
      const entryPoints = new Map([
        ['observeRepositoryIo', ['pipeline/build-outcome.ts']],
        [
          'createValidationReader',
          [
            'pipeline/build.ts',
            'pipeline/validate.ts',
            'pipeline/init.ts',
            'pipeline/scaffold.ts',
            'pipeline/operations.ts',
            'lint/engine.ts',
          ],
        ],
        [
          'repositoryFs',
          ['pipeline/init.ts', 'pipeline/scaffold.ts', 'pipeline/scaffold-refresh.ts'],
        ],
        [
          'repositoryText',
          [
            'pipeline/build.ts',
            'pipeline/validate.ts',
            'pipeline/scaffold.ts',
            'pipeline/scaffold-refresh.ts',
            'lint/rules/plugin-self-containment.ts',
            'lint/rules/unpublished-skill-reference.ts',
          ],
        ],
        ['nextRepositoryReadPhase', ['pipeline/build.ts', 'pipeline/build-outcome.ts']],
        ['runBuild', ['pipeline/operations.ts']],
        ['runValidate', ['pipeline/operations.ts']],
        ['runBuildWithReader', ['pipeline/build-outcome.ts']],
        ['runValidateWithReader', ['pipeline/build-outcome.ts']],
        ['runValidationPhase', ['pipeline/build.ts']],
      ]);
      const guardedModule = (source) =>
        typeof source === 'string' &&
        (/^\.\.?[/\\]/.test(source) || paths.isAbsolute(source)) &&
        guardedPaths.has(paths.resolve(paths.dirname(filename), source));
      const report = (node) =>
        context.report({ node, message: 'Pass the invocation reader from its entry point.' });
      const reportText = (node) =>
        context.report({ node, message: 'Use repositoryText in the module that checks the text.' });
      const getName = (node) => node.name ?? node.value;
      const check = (node, name) => {
        const entries = entryPoints.get(name);
        if (entries && !entries.some((file) => filename === paths.resolve(sourceDir, file))) {
          if (name === 'repositoryText') reportText(node);
          else report(node);
        }
      };
      return {
        ImportDeclaration(node) {
          if (node.importKind === 'type' || !guardedModule(node.source.value)) return;
          for (const specifier of node.specifiers) {
            if (specifier.type !== 'ImportSpecifier') report(specifier);
            else if (specifier.importKind !== 'type') check(specifier, getName(specifier.imported));
          }
        },
        ExportNamedDeclaration(node) {
          if (node.exportKind === 'type' || !guardedModule(node.source?.value)) return;
          for (const specifier of node.specifiers) {
            if (specifier.exportKind === 'type') continue;
            const name = getName(specifier.local);
            if (name === 'repositoryText') reportText(specifier);
            else check(specifier, name);
          }
        },
        ExportAllDeclaration(node) {
          if (node.exportKind !== 'type' && guardedModule(node.source.value)) report(node);
        },
        ImportExpression(node) {
          const source = moduleSource(node.source);
          if (source === undefined || guardedModule(source)) report(node);
        },
        TSImportEqualsDeclaration(node) {
          if (node.importKind !== 'type' && guardedModule(node.moduleReference.expression?.value))
            report(node);
        },
        CallExpression(node) {
          const callee = node.callee;
          if (
            callee.name !== 'require' &&
            callee.property?.name !== 'require' &&
            callee.property?.value !== 'require'
          )
            return;
          const source = moduleSource(node.arguments[0]);
          if (source === undefined || guardedModule(source)) report(node);
        },
      };
    },
  };
}

export default tseslint.config(
  eslint.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  ...tseslint.configs.stylisticTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        project: ['./packages/core/tsconfig.json', './tsconfig.eslint.json'],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      'no-plusplus': 'off',
      // Allow bracket notation for index-signature properties, which noPropertyAccessFromIndexSignature
      // in tsconfig.base.json requires. Without this override the stylistic-type-checked preset's
      // dot-notation rule would conflict with the TS compiler flag.
      '@typescript-eslint/dot-notation': ['error', { allowIndexSignaturePropertyAccess: true }],
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
    },
  },
  {
    files: coreSourceFiles,
    linterOptions: { noInlineConfig: true },
    plugins: { 'repository-reads': repositoryReads },
    rules: {
      '@typescript-eslint/consistent-type-assertions': ['error', { assertionStyle: 'never' }],
    },
  },
  {
    files: coreSourceFiles,
    ignores: ['packages/core/src/pipeline/repository-fs.ts'],
    rules: {
      'repository-reads/filesystem-entry': 'error',
    },
  },
  {
    files: coreSourceFiles,
    rules: {
      'repository-reads/invocation-entry': 'error',
    },
  },
  /**
   * API Extractor authoring-time feedback for the `@ai-plugin-marketplace/core` PUBLIC API only.
   * The public surface is `src/index.ts` plus the modules it re-exports (`config.ts`,
   * `pipeline/types.ts`, `pipeline/operations.ts`) — those are the symbols that reach the rolled-up
   * `.d.ts` and therefore need release tags. Internal modules (per-target code, pipeline internals,
   * test-support) are deliberately NOT part of the published surface (spec §8.1, §12.5), so the
   * release-tag rules must not apply to them. The `api:check` gate (API Extractor `--verify`)
   * backstops the actual rollup, so a forgotten tag on a newly-public symbol still fails CI.
   *
   * The `cli` package is an application (a `bin`, no public library API), so it has no setup here.
   *
   * The `recommended` config ships `plugins` + `rules` with no `files` key; we spread both into a
   * `files`-scoped block so the rules apply to the public-API sources only.
   */
  {
    files: [
      'packages/core/src/index.ts',
      'packages/core/src/config.ts',
      'packages/core/src/pipeline/types.ts',
      'packages/core/src/pipeline/operations.ts',
    ],
    plugins: apiExtractorPlugin.configs.recommended.plugins,
    rules: {
      ...apiExtractorPlugin.configs.recommended.rules,
      /**
       * `package-documentation` resolves the package entry point from `package.json`
       * (`main`/`types`/`exports`), all of which point into `dist/`. It therefore cannot map the
       * compiled entry back to `src/index.ts` and false-positives on the `@packageDocumentation`
       * comment that API Extractor itself requires on the source barrel. The rollup verifies the
       * tag is present and correct (see `dist/core.d.ts`), so disable the rule here rather than
       * carry a perpetual false-positive warning.
       */
      '@api-extractor-tools/package-documentation': 'off',
    },
  },
  {
    // Apply the workspace and ESLint default ignores only after checking the project paths.
    ignores: ['!**/node_modules/', '!.git/', ignoreWorkspacePath],
  },
  prettier,
);
