import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { expect, it } from 'vitest';

import { validatePluginConfig } from '../config-validation.js';
import { readFixtureText } from '../test-support/repository-text.js';
import {
  createValidationReader,
  observeRepositoryIo,
  parseRepositoryDocument,
  repositoryListing,
  repositoryOptional,
  repositoryStat,
  repositoryText,
} from './repository-fs.js';
import { discoverPlugins } from './discover.js';
import { synthRegistryRepo } from '../test-support/synth-plugin.js';
import { checkFreshness } from './validate.js';

function callWithUnverifiedArguments(
  fn: (...args: never[]) => unknown,
  ...args: unknown[]
): unknown {
  return Reflect.apply(fn, undefined, args);
}

it('rejects the legacy reader at the outcome freshness check', () => {
  const config = validatePluginConfig({ version: '0.0.1', targets: ['cursor'] });
  const legacy = createValidationReader();
  expect(() =>
    callWithUnverifiedArguments(checkFreshness, '.', 'dist', config, false, legacy),
  ).toThrow('Internal error: expected a genuine repository observing reader.');
});

it('rejects replacement text inferred from a generic fallback', () => {
  // The generic assertion checked by ESLint erases to this function.
  const withFallback = (input: string | undefined, fallback: unknown) => input ?? fallback;

  const original = readFixtureText('{"name":"demo"}');
  expect(() =>
    callWithUnverifiedArguments(
      parseRepositoryDocument,
      'plugin.json',
      withFallback('{}', original),
    ),
  ).toThrow('Internal error: expected a genuine repository text.');
  expect(() =>
    callWithUnverifiedArguments(
      parseRepositoryDocument,
      'plugin.json',
      Object.assign({}, original),
    ),
  ).toThrow('Internal error: expected a genuine repository text.');
});

it('unwraps absent and present optional lookups through the repository reader', () => {
  const repo = synthRegistryRepo([]);
  try {
    const { fs: reader } = observeRepositoryIo();
    const file = path.join(repo.repoRoot, 'input.txt');
    const absentStat = reader.statSync(file, { throwIfNoEntry: false });
    const absentText = reader.readFileIfPresent(file, 'utf8');
    expect(absentStat).toBeDefined();
    expect(absentText).toBeDefined();
    expect(repositoryOptional(absentStat)).toBeUndefined();
    expect(repositoryOptional(absentText)).toBeUndefined();

    fs.writeFileSync(file, 'repository input');
    const stat = repositoryOptional(reader.statSync(file, { throwIfNoEntry: false }));
    const text = repositoryOptional(reader.readFileIfPresent(file, 'utf8'));
    expect(stat && repositoryStat(stat)).toMatchObject({ file: true, directory: false });
    expect(text && repositoryText(text)).toBe('repository input');
  } finally {
    repo.cleanup();
  }
});

it('wraps Git listings and discards the mkdir result', async () => {
  const repo = synthRegistryRepo([]);
  try {
    const { fs: reader } = observeRepositoryIo();
    const dir = path.join(repo.repoRoot, 'skills', 'demo');
    expect(callWithUnverifiedArguments(reader.mkdirSync, dir, { recursive: true })).toBeUndefined();
    expect(callWithUnverifiedArguments(reader.mkdirSync, dir, { recursive: true })).toBeUndefined();

    const absent = await reader.listGitFiles(path.join(dir, 'missing'), '*.md');
    expect(absent).toBeDefined();
    expect(repositoryOptional(absent)).toBeUndefined();

    execFileSync('git', ['init', '--quiet', repo.repoRoot]);
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '# Demo');
    const files = repositoryOptional(await reader.listGitFiles(repo.repoRoot, '*.md'));
    expect(files && repositoryListing(files)).toEqual(['skills/demo/SKILL.md', '']);
  } finally {
    repo.cleanup();
  }
});

it.skipIf(process.platform === 'win32')(
  'records a failed read after discovery ignores an absent marker',
  async () => {
    const repo = synthRegistryRepo([{ name: 'real', targets: ['claude'] }]);
    try {
      const candidate = path.join(repo.repoRoot, 'plugins', 'demo');
      const marker = path.join(candidate, '.claude-plugin', 'plugin.json');
      fs.mkdirSync(path.dirname(marker), { recursive: true });
      fs.symlinkSync('missing.json', marker);
      const observation = observeRepositoryIo();
      const { pluginDirs } = await discoverPlugins(repo.repoRoot, observation.fs);
      expect(pluginDirs).toEqual([path.join(repo.repoRoot, 'plugins', 'real')]);

      const missing = path.join(candidate, 'unrelated.txt');
      expect(() => observation.fs.readFileSync(missing, 'utf8')).toThrow();
      expect(observation.findings()).toEqual([
        {
          code: 'freshness-io',
          severity: 'hard',
          message: `ENOENT: no such file or directory, open '${missing}' ('${missing}')`,
        },
      ]);
    } finally {
      repo.cleanup();
    }
  },
);
