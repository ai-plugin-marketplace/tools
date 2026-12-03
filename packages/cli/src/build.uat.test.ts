import { cliTestEnv } from './test-support/test-env.js';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { beforeAll, expect, it, vi } from 'vitest';

const cliDir = fileURLToPath(new URL('../', import.meta.url));
const bin = path.join(cliDir, 'dist', 'bin.js');

beforeAll(() => {
  execFileSync('pnpm', ['exec', 'tsc', '--build'], { cwd: cliDir, stdio: 'inherit' });
}, 120_000);

it.each([
  {
    name: 'valid on every evaluation',
    invalidOnThird: false,
    status: 0,
    report: 'Built 1 plugin(s), 0 artifact(s).\nOK — no findings.\n',
  },
  {
    name: 'invalid on the third evaluation',
    invalidOnThird: true,
    status: 1,
    report:
      '[test] envelope-invalid (hard): Invalid aipm.config.ts: ' +
      JSON.stringify(
        [
          {
            origin: 'array',
            code: 'too_small',
            minimum: 1,
            inclusive: true,
            path: ['targets'],
            message: 'targets must contain at least one target',
          },
        ],
        null,
        2,
      ) +
      '\n',
  },
])('matches origin/main CLI reporting for a config $name', ({ invalidOnThird, status, report }) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'aipm-cli-build-'));
  const plugin = path.join(repo, 'plugins', 'test');
  try {
    fs.mkdirSync(path.join(plugin, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(plugin, '.claude-plugin', 'plugin.json'), '{"name":"test"}');
    fs.writeFileSync(
      path.join(plugin, 'aipm.config.ts'),
      `const run = (globalThis.aipmConfigRuns = (globalThis.aipmConfigRuns ?? 0) + 1);
console.log({ message: 'config stdout' });
console.error('config stderr');
export default { version: '0.1.0', targets: ${String(invalidOnThird)} && run === 3 ? [] : ['claude'] };
`,
    );

    vi.stubEnv('FORCE_COLOR', '1');
    vi.stubEnv('NO_COLOR', '1');
    const result = spawnSync(process.execPath, [bin, 'build', '.'], {
      cwd: repo,
      encoding: 'utf-8',
      env: cliTestEnv(),
    });
    expect({ status: result.status, stdout: result.stdout, stderr: result.stderr }).toEqual({
      status,
      stdout: "{ message: 'config stdout' }\n".repeat(3) + report,
      stderr: 'config stderr\n'.repeat(3),
    });
  } finally {
    vi.unstubAllEnvs();
    fs.rmSync(repo, { recursive: true });
  }
});

const childTimeout = 10_000;
const mainBin = process.env['AIPM_MAIN_CLI_ENTRY'];
const requireMain =
  process.env['CI'] !== undefined || process.env['AIPM_REQUIRE_MAIN_PARITY'] === '1';

it.skipIf(mainBin === undefined && !requireMain).for([
  ['a config under node_modules/typescript', 'node_modules', undefined],
  ['a directory config entry', 'directory', undefined],
  ['a delayed Node startup', 'startup', undefined],
  ['native loading enabled with 1', 'native', '1'],
  ['a throwing CommonJS default getter', 'default-getter', 'false'],
  ['a repo config default with a then getter', 'then', 'false'],
  ['a then getter active during skill classification', 'classification-then', 'false'],
  ['a config failure during skill classification', 'classification', 'false'],
  ['a Claude agent directory with a Markdown suffix', 'agent-directory', undefined],
] as const)(
  'matches the compiled main CLI for %s',
  { timeout: 2 * childTimeout + 10_000 },
  async ([, fixture, tryNative], { skip }) => {
    if ((fixture === 'node_modules' || fixture === 'native') && !process.features.typescript)
      skip();
    if (mainBin === undefined || !fs.statSync(mainBin).isFile()) {
      throw new Error('AIPM_MAIN_CLI_ENTRY must point to origin/main’s separately built CLI.');
    }
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aipm-cli-build-'));
    try {
      const repo =
        fixture === 'node_modules' ? path.join(temp, 'node_modules/typescript/fixture') : temp;
      const plugin = path.join(repo, 'plugins/demo');
      fs.mkdirSync(path.join(plugin, '.claude-plugin'), { recursive: true });
      fs.writeFileSync(path.join(plugin, '.claude-plugin/plugin.json'), '{"name":"demo"}');

      let config = path.join(plugin, 'aipm.config.ts');
      if (fixture === 'directory') {
        fs.mkdirSync(config);
        config = path.join(config, 'index.ts');
      }
      if (fixture === 'native') {
        fs.writeFileSync(path.join(repo, 'package.json'), '{"type":"module"}');
      }
      fs.writeFileSync(
        config,
        `${fixture === 'native' ? "console.log('config evaluated');" : ''}
export default { version: '0.1.0', targets: ['claude'] };`,
      );

      if (fixture === 'default-getter') {
        fs.writeFileSync(
          config,
          `Object.defineProperty(module.exports, 'default', {
        get() { throw new RangeError('broken default'); },
      });`,
        );
      }
      if (fixture === 'then' || fixture === 'classification-then') {
        fs.writeFileSync(
          path.join(repo, 'aipm.repo.ts'),
          `
          const active = ${String(fixture === 'then')} || new Error().stack.includes('classifyRepoSkills');
          let reads = 0;
          export default Object.defineProperty({}, 'then', {
            get() {
              if (++reads !== 1 && active) throw new Error('Read the repo config default twice');
            }
          });
        `,
        );
      }
      if (fixture === 'classification') {
        fs.writeFileSync(
          path.join(repo, 'aipm.repo.ts'),
          `
        if (new Error().stack.includes('classifyRepoSkills')) {
          process.stderr.write('classifying skills\\n');
          throw Object.create(null);
        }
        export default {};
      `,
        );
      }
      if (fixture === 'agent-directory') {
        fs.mkdirSync(path.join(plugin, 'agents/archive.md'), { recursive: true });
      }

      let preload: string | undefined;
      if (fixture === 'startup') {
        const script = path.join(repo, 'startup.mjs');
        fs.writeFileSync(script, 'await new Promise((resolve) => setTimeout(resolve, 2_750));');
        preload = `--import=${pathToFileURL(script).href}`;
      }

      function run(entry: string): Promise<{ status: number; stdout: string; stderr: string }> {
        const env = cliTestEnv();
        delete env['JITI_TRY_NATIVE'];
        if (tryNative !== undefined) env['JITI_TRY_NATIVE'] = tryNative;
        const args = [...(preload === undefined ? [] : [preload]), entry, 'build', '.'];
        return new Promise((resolve, reject) => {
          execFile(
            process.execPath,
            args,
            { cwd: repo, encoding: 'utf8', env, timeout: childTimeout },
            (error, stdout, stderr) => {
              if (error === null) resolve({ status: 0, stdout, stderr });
              else if (typeof error.code === 'number')
                resolve({ status: error.code, stdout, stderr });
              else reject(new Error(error.message, { cause: error }));
            },
          );
        });
      }

      const baseline = await run(mainBin);
      expect(await run(bin)).toEqual(baseline);
      if (fixture === 'node_modules') {
        expect(baseline.status).toBe(1);
        expect(baseline.stderr).toContain(
          'Stripping types is currently unsupported for files under node_modules',
        );
      } else if (fixture === 'default-getter') {
        expect(baseline).toEqual({
          status: 1,
          stdout: '',
          stderr: 'aipm: build failed: broken default\n',
        });
      } else {
        expect(baseline).toEqual({
          status: 0,
          stdout:
            (fixture === 'native' ? 'config evaluated\n' : '') +
            'Built 1 plugin(s), 0 artifact(s).\nOK — no findings.\n',
          stderr: '',
        });
      }
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  },
);
