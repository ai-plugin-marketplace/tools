#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const [command, ignoreScripts, archive] = args;
if (command === 'publish') {
  // pnpm 10 calls npm from the pack destination after running the pack hooks.
  if (ignoreScripts !== '--ignore-scripts' || !archive?.endsWith('.tgz')) {
    throw new Error('Expected pnpm to publish a packed tarball.');
  }
  const { CORE_PACKAGE_NAME, verifyCli, verifyCore, withTemp } =
    await import('./verify-npm-publish.mjs');
  const expected = JSON.parse(process.env.AIPM_PUBLISH_IDENTITY);
  if (expected.name === CORE_PACKAGE_NAME) {
    const { manifest, cli } = verifyCore(archive, expected);
    withTemp((dir) => {
      // pnpm has already copied the package or workspace npmrc into this directory.
      if (existsSync('.npmrc')) copyFileSync('.npmrc', join(dir, '.npmrc'));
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

const result = spawnSync('npm', args, { stdio: 'inherit' });
if (result.error) throw result.error;
if (result.signal) process.kill(process.pid, result.signal);
process.exitCode = result.status ?? 1;
