import * as fs from 'node:fs';
import * as path from 'node:path';

import ts from 'typescript';
import { expect, it } from 'vitest';

function unwrapped(node: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isSatisfiesExpression(node)
  ) {
    node = node.expression;
  }
  return node;
}

function literal(node: ts.Node | undefined): string | undefined {
  return node !== undefined && ts.isStringLiteralLike(node) ? node.text : undefined;
}

function propertyName(node: ts.Node): string | undefined {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node)) return literal(unwrapped(node.argumentExpression));
  if (ts.isBindingElement(node)) {
    const name = node.propertyName ?? node.name;
    return ts.isIdentifier(name) ? name.text : literal(name);
  }
  return undefined;
}

function moduleReferences(source: string): string[] {
  const file = ts.createSourceFile('module.ts', source, ts.ScriptTarget.Latest, true);
  const references: string[] = [];
  const directRequires = new Set<ts.Node>();
  function visit(node: ts.Node): void {
    let specifier: ts.Node | undefined;
    let typeOnly = false;
    const property = propertyName(node);
    if (property === 'getBuiltinModule') references.push('process.getBuiltinModule');
    if (
      (property === 'require' || (ts.isIdentifier(node) && node.text === 'require')) &&
      !directRequires.has(node) &&
      !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)
    ) {
      references.push('indirect module load');
    }
    if (ts.isImportDeclaration(node)) {
      specifier = node.moduleSpecifier;
      typeOnly = node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword;
    } else if (ts.isExportDeclaration(node)) {
      specifier = node.moduleSpecifier;
      typeOnly = node.isTypeOnly;
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      specifier = node.moduleReference.expression;
      typeOnly = node.isTypeOnly;
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      specifier = node.argument.literal;
      typeOnly = true;
    } else if (ts.isCallExpression(node)) {
      const callee = unwrapped(node.expression);
      const isRequire =
        (ts.isIdentifier(callee) && callee.text === 'require') ||
        propertyName(callee) === 'require';
      if (isRequire) directRequires.add(callee);
      if (isRequire || callee.kind === ts.SyntaxKind.ImportKeyword) {
        specifier = node.arguments[0] && unwrapped(node.arguments[0]);
        if (literal(specifier) === undefined) references.push('indirect module load');
      }
    }
    const name = literal(specifier);
    if (name !== undefined && (!typeOnly || isFilesystemBypass(name))) references.push(name);
    ts.forEachChild(node, visit);
  }
  visit(file);
  return references;
}

function isFilesystemBypass(specifier: string): boolean {
  // Module loaders can construct a require() whose filesystem imports are not statically visible.
  return (
    specifier === 'indirect module load' ||
    specifier === 'process.getBuiltinModule' ||
    /^(?:node:)?(?:fs(?:\/promises)?|module)$/.test(specifier)
  );
}

const project = ts.getParsedCommandLineOfConfigFile(
  path.join(import.meta.dirname, '../../tsconfig.json'),
  {},
  {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic(diagnostic) {
      throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
    },
  },
);
if (project === undefined) throw new Error('Expected the core TypeScript project');
const compilerOptions = project.options;

function resolveModule(specifier: string, importer: string, host: ts.ModuleResolutionHost): string {
  const { resolvedModule } = ts.resolveModuleName(
    specifier,
    importer,
    compilerOptions,
    host,
    undefined,
    undefined,
    ts.ModuleKind.ESNext,
  );
  if (resolvedModule === undefined)
    throw new Error(`Cannot resolve '${specifier}' from '${importer}'`);
  return resolvedModule.resolvedFileName;
}

function filesystemBypasses(entry: string, adapter: string, read: typeof ts.sys.readFile) {
  const host = {
    ...ts.sys,
    readFile: read,
    fileExists: (file: string) => read(file) !== undefined,
  };
  const visited = new Set<string>([adapter]);
  const violations: string[] = [];
  function visit(file: string): void {
    if (visited.has(file)) return;
    visited.add(file);
    const source = read(file);
    if (source === undefined) throw new Error(`Cannot read '${file}'`);
    for (const specifier of moduleReferences(source)) {
      if (isFilesystemBypass(specifier)) violations.push(`${file}: ${specifier}`);
      if (specifier.startsWith('.')) {
        visit(resolveModule(specifier, file, host));
      }
    }
  }
  visit(entry);
  return violations;
}

it.each([
  ["import nativeFs = require('node:fs'); nativeFs.existsSync(file);", 'node:fs'],
  ["type Dirent = import('node:fs').Dirent;", 'node:fs'],
  ['(require)(`node:fs`);', 'node:fs'],
  ["module['require']('fs/promises');", 'fs/promises'],
  ["const { getBuiltinModule: load } = process; load('fs');", 'process.getBuiltinModule'],
  ["process['getBuiltinModule']?.('fs');", 'process.getBuiltinModule'],
  ["const load = require; load('node:fs');", 'indirect module load'],
  ["import('node:' + 'fs');", 'indirect module load'],
  ["export * from 'node:fs';", 'node:fs'],
  ["import fs from 'node:fs'; fs.readFileSync(file);", 'node:fs'],
  [
    "import { createRequire as loader } from 'node:module'; const load = loader(import.meta.url); load('fs');",
    'node:module',
  ],
  ["await import('node:fs/promises');", 'node:fs/promises'],
  ["import type { Dirent } from 'node:fs';", 'node:fs'],
])('detects a bypass of the pipeline filesystem adapter via %s', (source, specifier) => {
  expect(moduleReferences(source).filter(isFilesystemBypass)).toEqual([specifier]);
});

it.each([
  "import tool = require('./tool.js');",
  "import type { Options } from './types.js';",
  "const read = require('node:path'); await import('node:url');",
  "type Path = import('node:path').ParsedPath;",
  "const name = 'node:fs';",
])('allows unrelated module references in %s', (source) => {
  expect(moduleReferences(source).filter(isFilesystemBypass)).toEqual([]);
});

it('checks the outcome dependency graph without checking standalone commands or lint rules', () => {
  const dir = import.meta.dirname;
  const modules = new Map([
    ['build-outcome.ts', "import './build.js';"],
    ['build.ts', "export { check } from './check.mjs';"],
    ['check.mts', "import 'node:fs'; import './repository-fs.js';"],
    ['repository-fs.ts', "import 'node:fs';"],
    ['standalone-lint.ts', "import 'node:fs';"],
  ]);
  const violations = filesystemBypasses(
    path.join(dir, 'build-outcome.ts'),
    path.join(dir, 'repository-fs.ts'),
    (file) => modules.get(path.basename(file)),
  );
  expect(violations).toEqual([`${path.join(dir, 'check.mts')}: node:fs`]);
});

function publicBuildOutcomeModule(dir: string): string {
  const index = path.join(dir, '../index.ts');
  const source = fs.readFileSync(index, 'utf8');
  const entry = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest);
  const reExport = entry.statements.find(
    (node): node is ts.ExportDeclaration =>
      ts.isExportDeclaration(node) &&
      !node.isTypeOnly &&
      node.exportClause !== undefined &&
      ts.isNamedExports(node.exportClause) &&
      node.exportClause.elements.some(
        ({ name, isTypeOnly }) => !isTypeOnly && name.text === 'buildWithOutcome',
      ),
  );
  const specifier = reExport?.moduleSpecifier;
  if (specifier === undefined || !ts.isStringLiteral(specifier)) {
    throw new Error('Expected index.ts to re-export buildWithOutcome');
  }
  expect(specifier.text).toBe('./pipeline/build-outcome.js');
  return resolveModule(specifier.text, index, ts.sys);
}

it('routes build outcome filesystem access through the repository adapter', () => {
  const dir = import.meta.dirname;
  const violations = filesystemBypasses(
    publicBuildOutcomeModule(dir),
    path.join(dir, 'repository-fs.ts'),
    (file) => ts.sys.readFile(file),
  );
  expect(violations).toEqual([]);
});

it('detects a filesystem import in a helper called by the public build outcome', () => {
  const dir = import.meta.dirname;
  const wrapper = publicBuildOutcomeModule(dir);
  const helper = path.join(dir, 'build-outcome-helper.ts');
  const violations = filesystemBypasses(wrapper, path.join(dir, 'repository-fs.ts'), (file) => {
    if (file === wrapper) {
      return "import { check } from './build-outcome-helper.js'; export function buildWithOutcome(path) { check(path); }";
    }
    if (file === helper)
      return "import { statSync } from 'node:fs'; export const check = statSync;";
    return ts.sys.readFile(file);
  });
  expect(violations).toEqual([`${helper}: node:fs`]);
});
