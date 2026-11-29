import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const staging = process.env.AIPM_PUBLISH_STAGING;
if (staging) {
  const { CORE_PACKAGE_NAME, verifyCli, verifyCore, withTemp } =
    await import('./verify-npm-publish.mjs');
  // pnpm stages one archive in its publish temp directory before running postpack.
  const archives = readdirSync(staging, { recursive: true, withFileTypes: true }).filter(
    (entry) => entry.isFile() && entry.name.endsWith('.tgz'),
  );
  if (archives.length !== 1) {
    throw new Error(`Expected one staged publish archive, found ${archives.length}.`);
  }
  const [entry] = archives;
  const archive = join(entry.parentPath, entry.name);
  const expected = JSON.parse(process.env.AIPM_PUBLISH_IDENTITY);
  if (expected.name === CORE_PACKAGE_NAME) {
    const { manifest, cli } = verifyCore(archive, expected);
    withTemp((dir) => {
      // Use the same project npmrc precedence as pnpm publish, with an empty npm cache.
      const localConfig = join(process.cwd(), '.npmrc');
      const config = existsSync(localConfig)
        ? localConfig
        : new URL('../../.npmrc', import.meta.url);
      if (existsSync(config)) copyFileSync(config, join(dir, '.npmrc'));
      const registryFlags = ['registry', '@ai-plugin-marketplace:registry'].flatMap((key) =>
        manifest.publishConfig?.[key] ? [`--${key}=${manifest.publishConfig[key]}`] : [],
      );
      const output = execFileSync(
        'npm',
        [
          'pack',
          `${cli.name}@${cli.version}`,
          '--ignore-scripts',
          '--prefer-online',
          '--json',
          '--cache',
          join(dir, 'cache'),
          ...registryFlags,
        ],
        { cwd: dir, encoding: 'utf8' },
      );
      verifyCli(join(dir, JSON.parse(output)[0].filename), cli);
    });
  } else {
    verifyCli(archive, expected);
  }
}
