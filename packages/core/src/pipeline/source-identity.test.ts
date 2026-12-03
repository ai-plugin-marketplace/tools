import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

import { describe, expect, it } from 'vitest';

import { build } from '../index.js';
import { synthRegistryRepo } from '../test-support/synth-plugin.js';

const CLI = path.resolve(import.meta.dirname, '../../../cli/dist/bin.js');
const gemini = (name: string) => ({
  name,
  targets: ['gemini'] as const,
  files: {
    'gemini-extension.json': `{"name":"${name}","version":"0.0.1"}\n`,
    'GEMINI.md': `# ${name}\n`,
  },
});

describe('source identity across built entry points', () => {
  for (const entry of ['API', 'CLI'] as const) {
    it(`${entry} preserves a sibling source linked to a root output`, async () => {
      const repo = synthRegistryRepo(
        [
          gemini('gem'),
          { name: 'other', targets: ['claude'], files: { 'GEMINI.md': '# other\n' } },
        ],
        { name: 'Fixture' },
      );
      try {
        const sibling = path.join(repo.repoRoot, 'plugins', 'other');
        const authored = path.join(sibling, 'GEMINI.md');
        const destination = path.join(repo.repoRoot, 'GEMINI.md');
        await build(repo.repoRoot);
        fs.unlinkSync(destination);
        fs.linkSync(authored, destination);
        const diagnostic = `Cannot change '${destination}': it belongs to plugin 'other'.`;
        if (entry === 'API') {
          await expect(build(repo.repoRoot)).rejects.toThrow(diagnostic);
        } else {
          const result = spawnSync(process.execPath, [CLI, 'build', repo.repoRoot], {
            encoding: 'utf8',
          });
          expect(result.status).not.toBe(0);
          expect(result.stderr).toContain(diagnostic);
        }
        expect(fs.readFileSync(authored, 'utf8')).toBe('# other\n');
        expect(fs.readFileSync(destination, 'utf8')).toBe('# other\n');
      } finally {
        repo.cleanup();
      }
    });

    it.each(['plugin.json', 'dist/kiro/power/plugin.json'])(
      `${entry} protects the Agent Plugins manifest at %s`,
      async (output) => {
        const manifest =
          JSON.stringify({
            $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
            name: 'power',
            version: '0.0.1',
            description: 'Power',
            author: { name: 'Fixture' },
            keywords: ['power'],
          }) + '\n';
        const repo = synthRegistryRepo(
          [
            {
              name: 'power',
              targets: ['kiro', 'open-plugins'],
              files: { 'plugin.json': manifest },
            },
            {
              name: 'other',
              targets: ['claude'],
              files: {
                '.claude-plugin/plugin.json': '{"name":"other","version":"0.0.1"}\n',
                'authored.json': '{}\n',
              },
            },
          ],
          { name: 'Fixture' },
        );
        const destination = path.join(repo.repoRoot, output);
        const authored = path.join(repo.repoRoot, 'plugins', 'other', 'authored.json');
        try {
          await build(repo.repoRoot, { failFast: true });
          for (const dir of [repo.repoRoot, path.join(repo.repoRoot, 'dist', 'kiro', 'power')]) {
            expect(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8')).toBe(manifest);
            expect(fs.existsSync(path.join(dir, 'POWER.md'))).toBe(false);
          }
          fs.unlinkSync(destination);
          fs.linkSync(authored, destination);

          const diagnostic = `Cannot change '${destination}': it belongs to plugin 'other'.`;
          if (entry === 'API') {
            await expect(build(repo.repoRoot)).rejects.toThrow(diagnostic);
          } else {
            const result = spawnSync(process.execPath, [CLI, 'build', repo.repoRoot], {
              encoding: 'utf8',
            });
            expect(result.status).toBe(1);
            expect(result.stderr).toContain(diagnostic);
          }

          expect(fs.readFileSync(authored, 'utf8')).toBe('{}\n');
          expect(fs.statSync(destination, { bigint: true }).ino).toBe(
            fs.statSync(authored, { bigint: true }).ino,
          );
        } finally {
          repo.cleanup();
        }
      },
    );

    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      `${entry} updates existing root outputs without directory write access`,
      async () => {
        const repo = synthRegistryRepo([gemini('gem')], { name: 'Fixture' });
        const file = path.join(repo.repoRoot, 'GEMINI.md');
        try {
          await build(repo.repoRoot);
          fs.writeFileSync(path.join(repo.repoRoot, 'plugins', 'gem', 'GEMINI.md'), '# updated\n');
          fs.chmodSync(repo.repoRoot, 0o555);
          if (entry === 'API') {
            await expect(build(repo.repoRoot)).resolves.toHaveLength(1);
          } else {
            const result = spawnSync(process.execPath, [CLI, 'build', repo.repoRoot], {
              encoding: 'utf8',
            });
            expect(result.status).toBe(0);
            expect(result.stdout).toBe('Built 1 plugin(s), 5 artifact(s).\nOK — no findings.\n');
            expect(result.stderr).toBe('');
          }
          expect(fs.readFileSync(file, 'utf8')).toBe('# updated\n');
          expect(fs.readFileSync(path.join(repo.repoRoot, 'gemini-extension.json'), 'utf8')).toBe(
            '{"name":"gem","version":"0.0.1"}\n',
          );
          expect(
            fs.readFileSync(path.join(repo.repoRoot, 'dist', 'gemini', 'gem', 'GEMINI.md'), 'utf8'),
          ).toBe('# updated\n');
        } finally {
          fs.chmodSync(repo.repoRoot, 0o755);
          repo.cleanup();
        }
      },
    );
  }
});
