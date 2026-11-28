import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function readArchive(path) {
  return { path, bytes: readFileSync(path) };
}

function tar(archive, mode, path) {
  return execFileSync('tar', [mode, '-', '--', path], {
    input: archive.bytes,
    encoding: 'utf8',
  });
}

function requireFile(archive, path) {
  const listing = tar(archive, '-ztvf', path).trimEnd().split('\n');
  if (listing.length !== 1 || !listing[0].startsWith('-')) {
    throw new Error(`Expected one regular file at '${path}' in '${archive.path}'.`);
  }
}

function readManifest(archive, path) {
  requireFile(archive, path);
  return JSON.parse(tar(archive, '-zxOf', path));
}

function* exportPaths(target) {
  if (typeof target === 'string') {
    yield target;
  } else if (target !== null && typeof target === 'object') {
    for (const value of Object.values(target)) yield* exportPaths(value);
  } else if (target !== null && target !== undefined) {
    throw new Error('Expected a path, condition map, array, or null in the root export.');
  }
}

export function verifyPackage(archive) {
  const manifest = readManifest(archive, 'package/package.json');
  const { name, main, types, bin, exports } = manifest;
  if (typeof main !== 'string' || typeof types !== 'string') {
    const label = name === '@ai-plugin-marketplace/core' ? 'Core' : name;
    throw new Error(`${label} must declare runtime and types entry points.`);
  }
  const rootExport =
    exports && Object.keys(exports).some((key) => key.startsWith('.')) ? exports['.'] : exports;
  const bins = typeof bin === 'string' ? [bin] : Object.values(bin ?? {});
  for (const entry of new Set([main, types, ...bins, ...exportPaths(rootExport)])) {
    const path = typeof entry === 'string' ? posix.normalize(entry) : '';
    if (
      !path ||
      path === '.' ||
      path === '..' ||
      path.startsWith('../') ||
      posix.isAbsolute(path) ||
      path.includes('\\')
    ) {
      throw new Error(`Invalid entry point '${entry}' in '${archive.path}'.`);
    }
    requireFile(archive, `package/${path}`);
  }
  return manifest;
}

export async function verifyRelease(coreArchive, cliArchive) {
  const { isNpmPublishVersion, validateCliRelease } =
    await import('../../packages/core/dist/pipeline/cli-release.js');

  function requirePublishVersion({ name, version }) {
    if (!isNpmPublishVersion(version)) {
      throw new Error(`Expected ${name}@${version} to have a version npm publishes unchanged.`);
    }
  }

  const cli = validateCliRelease(verifyPackage(cliArchive), cliArchive.path);
  requirePublishVersion(cli);
  const core = verifyPackage(coreArchive);
  if (core.name !== '@ai-plugin-marketplace/core') {
    throw new Error(`Expected @ai-plugin-marketplace/core in '${coreArchive.path}'.`);
  }
  requirePublishVersion(core);

  const path = 'package/dist/cli-release/package.json';
  const metadata = readManifest(coreArchive, path);
  const bundled = validateCliRelease(metadata, path);
  if (Object.keys(metadata).length !== 2 || bundled.version !== cli.version) {
    throw new Error(
      `Bundled CLI release metadata must contain only the name and version of ${cli.name}@${cli.version}.`,
    );
  }

  requireFile(coreArchive, 'package/dist/pipeline/cli-release.js');
  return { cli, core };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [core, cli, ...extra] = process.argv.slice(2);
  if (!core || !cli || extra.length) {
    throw new Error('Usage: node .github/scripts/verify-npm-publish.mjs <core.tgz> <cli.tgz>');
  }
  await verifyRelease(readArchive(core), readArchive(cli));
}
