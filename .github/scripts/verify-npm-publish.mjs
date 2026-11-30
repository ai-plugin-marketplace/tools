import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CLI_PACKAGE_NAME,
  isNpmPublishVersion,
  validateCliRelease,
} from '../../packages/core/dist/pipeline/cli-release.js';

export const CORE_PACKAGE_NAME = '@ai-plugin-marketplace/core';

export function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function withTemp(action) {
  const dir = mkdtempSync(join(tmpdir(), 'aipm-release-'));
  try {
    return action(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function tar(archive, mode, path) {
  return execFileSync('tar', [mode, archive, '--', path], { encoding: 'utf8' });
}

function requireFile(archive, path) {
  const listing = tar(archive, '-ztvf', path).trimEnd().split('\n');
  if (listing.length !== 1 || !listing[0].startsWith('-')) {
    throw new Error(`Expected one regular file at '${path}' in '${archive}'.`);
  }
}

function readManifest(archive, path) {
  requireFile(archive, path);
  return JSON.parse(tar(archive, '-zxOf', path));
}

function invalidExports(code, message) {
  throw Object.assign(new Error(`[${code}] ${message}`), { code });
}

function* exportTargets(target) {
  if (typeof target === 'string') {
    yield target;
  } else if (Array.isArray(target)) {
    for (const value of target) yield* exportTargets(value);
  } else if (target && typeof target === 'object') {
    for (const [key, value] of Object.entries(target)) {
      if (/^(0|[1-9]\d*)$/.test(key) && Number(key) < 2 ** 32 - 1) {
        invalidExports('ERR_INVALID_PACKAGE_CONFIG', `Invalid numeric exports condition '${key}'.`);
      }
      yield* exportTargets(value);
    }
  } else if (target !== null && target !== undefined) {
    invalidExports('ERR_INVALID_PACKAGE_TARGET', `Invalid exports target '${target}'.`);
  }
}

function rootExportPaths(exports) {
  const keys = Object.keys(exports ?? {});
  const subpaths = keys.filter((key) => key.startsWith('.'));
  if (subpaths.length && subpaths.length !== keys.length) {
    invalidExports('ERR_INVALID_PACKAGE_CONFIG', 'Exports mixes subpaths and conditions.');
  }
  const targets = [...new Set(exportTargets(subpaths.length ? exports['.'] : exports))];
  if (!targets.length) return [];

  // Resolve each leaf with Node even when an earlier condition would mask it.
  return withTemp((dir) => {
    const root = realpathSync(dir);
    const name = 'aipm-export-check';
    const paths = targets.map((_, index) => './' + index);
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name,
        exports: Object.fromEntries(paths.map((path, index) => [path, targets[index]])),
      }),
    );
    const resolver = join(root, 'resolve.mjs');
    writeFileSync(
      resolver,
      `import { fileURLToPath } from 'node:url';
       console.log(JSON.stringify(process.argv.slice(2).map((name) => {
         const url = new URL(import.meta.resolve(name));
         if (/%2f|%5c/i.test(url.pathname)) {
           throw new Error('[ERR_INVALID_MODULE_SPECIFIER] Encoded separator in ' + url);
         }
         return fileURLToPath(url);
       })));`,
    );
    const output = execFileSync(
      process.execPath,
      [resolver, ...paths.map((path) => name + path.slice(1))],
      { encoding: 'utf8' },
    );
    return JSON.parse(output).map((path) => relative(root, path).split(sep).join('/'));
  });
}

function legacyMainPath(archive, main) {
  const path = posix.normalize(main);
  if (main.includes('\\') || path === '..' || path.startsWith('../') || posix.isAbsolute(path)) {
    throw new Error(`Invalid entry point '${main}' in '${archive}'.`);
  }

  // Node's legacy package import probes the main, its extensions, and directory indexes.
  const extensions = ['.js', '.json', '.node'];
  const indexes = extensions.map((extension) => 'index' + extension);
  const candidates = [
    ...(main
      ? [
          path,
          ...extensions.map((extension) => posix.normalize(main + extension)),
          ...indexes.map((index) => posix.join(path, index)),
        ]
      : []),
    ...indexes,
  ];
  const files = new Set(execFileSync('tar', ['-ztf', archive], { encoding: 'utf8' }).split('\n'));
  return candidates.find((entry) => files.has('package/' + entry)) ?? path;
}

function entryPaths({ name, main, types, bin, exports }, source) {
  if (typeof main !== 'string' || typeof types !== 'string') {
    const label = name === CORE_PACKAGE_NAME ? 'Core' : name;
    throw new Error(`${label} must declare runtime and types entry points.`);
  }
  if (
    bin !== undefined &&
    typeof bin !== 'string' &&
    (!bin || typeof bin !== 'object' || Array.isArray(bin))
  ) {
    throw new Error(`Invalid bin in '${source}'.`);
  }
  const entries = [types, ...(typeof bin === 'string' ? [bin] : Object.values(bin ?? {}))];
  const paths = entries.map((entry) =>
    typeof entry === 'string' && !entry.endsWith('/') && !entry.includes('\\')
      ? posix.normalize(entry)
      : '',
  );
  const points = new Set([...paths, ...rootExportPaths(exports)]);
  for (const path of points) {
    if (
      !path ||
      path === '.' ||
      path === '..' ||
      path.startsWith('../') ||
      posix.isAbsolute(path)
    ) {
      throw new Error(`Invalid entry point '${path}' in '${source}'.`);
    }
  }
  points.add(legacyMainPath(source, main));
  return points;
}

function verifyPackage(archive, expected) {
  const manifest = readManifest(archive, 'package/package.json');
  const { name, version } = manifest;
  if (!isNpmPublishVersion(version)) {
    throw new Error(`Expected ${name}@${version} to have a version npm publishes unchanged.`);
  }
  if (name !== expected.name || (expected.version !== undefined && version !== expected.version)) {
    const identity =
      expected.version === undefined ? expected.name : `${expected.name}@${expected.version}`;
    throw new Error(`Expected ${identity} in '${archive}', got ${name}@${version}.`);
  }
  for (const path of entryPaths(manifest, archive)) requireFile(archive, `package/${path}`);
  return manifest;
}

export function verifyCli(archive, expected) {
  const cli = verifyPackage(archive, { name: CLI_PACKAGE_NAME, version: expected.version });
  return validateCliRelease(cli, archive);
}

export function verifyCore(archive, expected = {}) {
  const manifest = verifyPackage(archive, { name: CORE_PACKAGE_NAME, version: expected.version });
  const path = 'package/dist/cli-release/package.json';
  const metadata = readManifest(archive, path);
  const cli = validateCliRelease(metadata, path);
  if (Object.keys(metadata).length !== 2) {
    throw new Error('Bundled CLI release metadata must contain only the package name and version.');
  }
  requireFile(archive, 'package/dist/pipeline/cli-release.js');
  return { manifest, cli };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [core, cli, ...extra] = process.argv.slice(2);
  if (!core || !cli || extra.length) {
    throw new Error('Usage: node .github/scripts/verify-npm-publish.mjs <core.tgz> <cli.tgz>');
  }
  verifyCli(cli, verifyCore(core).cli);
}
