import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const bundledManifest = 'dist/cli-release/package.json';
const releaseReader = 'dist/pipeline/cli-release.js';
const rebuild = 'Run pnpm build before packing core.';

function requireFile(file, message) {
  if (!lstatSync(join(fileURLToPath(root), file), { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`${message} (${file}). ${rebuild}`);
  }
}

requireFile(bundledManifest, 'Bundled CLI release metadata is missing');
requireFile(releaseReader, 'Core release reader is missing');

const { readCliRelease } = await import(new URL(releaseReader, root).href);
const bundled = readCliRelease(new URL(bundledManifest, root));
const source = readCliRelease(new URL('../cli/package.json', root));
if (bundled.version !== source.version) {
  throw new Error(`Bundled CLI release metadata is stale. ${rebuild}`);
}
