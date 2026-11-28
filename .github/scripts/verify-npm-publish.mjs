import { execFileSync } from 'node:child_process';
import {
  isNpmPublishVersion,
  validateCliRelease,
} from '../../packages/core/dist/pipeline/cli-release.js';

function requireFile(archive, path) {
  const listing = execFileSync('tar', ['-tvf', archive, '--', path], { encoding: 'utf8' });
  if (!listing.startsWith('-')) {
    throw new Error(`Expected a regular file at '${path}' in '${archive}'.`);
  }
}

function readManifest(archive, path) {
  requireFile(archive, path);
  return JSON.parse(execFileSync('tar', ['-xOf', archive, '--', path], { encoding: 'utf8' }));
}

function requirePublishVersion({ name, version }) {
  if (!isNpmPublishVersion(version)) {
    throw new Error(`Expected ${name}@${version} to have a version npm publishes unchanged.`);
  }
}

export function verifyRelease(coreArchive, cliArchive) {
  const cli = validateCliRelease(readManifest(cliArchive, 'package/package.json'), cliArchive);
  requirePublishVersion(cli);
  const core = readManifest(coreArchive, 'package/package.json');
  if (core.name !== '@ai-plugin-marketplace/core') {
    throw new Error(`Expected @ai-plugin-marketplace/core in '${coreArchive}'.`);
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

  const rootExport = core.exports?.['.'];
  for (const entry of new Set([core.main, core.types, rootExport?.import, rootExport?.types])) {
    if (typeof entry !== 'string' || !entry.startsWith('./')) {
      throw new Error('Core must declare runtime and types entry points.');
    }
    requireFile(coreArchive, `package/${entry.slice(2)}`);
  }
  requireFile(coreArchive, 'package/dist/pipeline/cli-release.js');
  return { cli, core };
}
