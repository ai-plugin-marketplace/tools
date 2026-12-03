import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deserialize } from 'node:v8';
import { isDeepStrictEqual, promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const exec = promisify(execFile);
const checkout = fileURLToPath(new URL('../../..', import.meta.url));
type Command = 'build' | 'validate' | 'lint' | 'scaffold' | 'add-target' | 'check-support';
const entryPoints = ['cli', 'core'] as const;
type EntryPoint = (typeof entryPoints)[number];
let scratch = '';
let baseline: string;
let candidate: string;
let baselineSha: string;
let candidateSha: string;
const restrictedDirectories = new Set<string>();

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z',
      GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
    },
  }).trim();
}

function write(root: string, name: string, content: string): void {
  const filename = path.join(root, name);
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, content);
}

type FileEntry =
  | { type: 'directory'; mode: number }
  | { type: 'file'; bytes: Buffer }
  | { type: 'symlink'; target: Buffer }
  | { type: 'fifo' | 'socket' }
  | { type: 'character-device' | 'block-device'; device: number };

function files(root: string): Record<string, FileEntry> {
  const snapshot = Object.create(null) as Record<string, FileEntry>;
  function capture(dir: string, parent: string): void {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const filename = path.join(dir, entry.name);
      const key = path.join(parent, entry.name);
      if (entry.isDirectory()) {
        const mode = fs.statSync(filename).mode & 0o777;
        const restricted = (mode & 0o500) !== 0o500;
        snapshot[key] = { type: 'directory', mode };
        if (restricted) fs.chmodSync(filename, mode | 0o500);
        try {
          capture(filename, key);
        } finally {
          if (restricted) fs.chmodSync(filename, mode);
        }
      } else if (entry.isSymbolicLink()) {
        snapshot[key] = { type: 'symlink', target: fs.readlinkSync(filename, 'buffer') };
      } else if (entry.isFIFO()) {
        snapshot[key] = { type: 'fifo' };
      } else if (entry.isSocket()) {
        snapshot[key] = { type: 'socket' };
      } else if (entry.isCharacterDevice() || entry.isBlockDevice()) {
        snapshot[key] = {
          type: entry.isCharacterDevice() ? 'character-device' : 'block-device',
          device: fs.lstatSync(filename).rdev,
        };
      } else {
        snapshot[key] = { type: 'file', bytes: fs.readFileSync(filename) };
      }
    }
  }
  capture(root, '');
  return snapshot;
}

async function runNode(argv: string[], cwd: string, env: NodeJS.ProcessEnv, timeout = 20_000) {
  return new Promise<{ code: number; stdout: Buffer; stderr: Buffer; report: Buffer }>(
    (resolve, reject) => {
      const child = spawn(process.execPath, argv, {
        cwd,
        env: { ...process.env, CI: '1', ...env },
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
      });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      const report: Buffer[] = [];
      child.stdio[3]?.on('data', (bytes: Buffer) => report.push(bytes));
      child.stdout.on('data', (bytes: Buffer) => stdout.push(bytes));
      child.stderr.on('data', (bytes: Buffer) => stderr.push(bytes));
      let expired = false;
      const watchdog = setTimeout(() => {
        expired = true;
        // Kill the process group so a Git child blocked in a FIFO open is reaped too.
        if (child.pid !== undefined) {
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch (error) {
            reject(new Error('Could not stop Node process group', { cause: error }));
          }
        }
      }, timeout);
      child.once('error', (error) => {
        clearTimeout(watchdog);
        reject(error);
      });
      child.once('close', (code, signal) => {
        clearTimeout(watchdog);
        if (expired) reject(new Error('Node invocation exceeded ' + String(timeout) + ' ms'));
        else if (code === null) reject(new Error('Node terminated by ' + String(signal)));
        else
          resolve({
            code,
            stdout: Buffer.concat(stdout),
            stderr: Buffer.concat(stderr),
            report: Buffer.concat(report),
          });
      });
    },
  );
}

async function runScript(argv: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const { code, stdout, stderr } = await runNode(argv, cwd, env);
  return { code, stdout, stderr };
}

// V8 serialization treats Error specially and discards custom fields. Capture the fields
// of each rejection before sending it over the report pipe.
function errorFields(value: unknown, seen = new Map<object, unknown>()): unknown {
  if (typeof value === 'function') return Function.prototype.toString.call(value);
  if (typeof value === 'symbol') return value.toString();
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  if (ArrayBuffer.isView(value) || value instanceof Date || value instanceof RegExp) return value;
  if (value instanceof Map) {
    const entries = new Map<unknown, unknown>();
    seen.set(value, entries);
    for (const [key, item] of value as Map<unknown, unknown>) {
      entries.set(errorFields(key, seen), errorFields(item, seen));
    }
    return entries;
  }
  if (value instanceof Set) {
    const entries = new Set<unknown>();
    seen.set(value, entries);
    for (const item of value as Set<unknown>) entries.add(errorFields(item, seen));
    return entries;
  }
  const fields: object = Array.isArray(value) ? [] : {};
  seen.set(value, fields);
  const keys = new Set(Reflect.ownKeys(value));
  for (const key of ['name', 'message', 'code', 'cause']) {
    if (key in value) keys.add(key);
  }
  for (const key of keys) {
    const field = errorFields(Reflect.get(value, key), seen);
    if (typeof key === 'symbol') {
      const description = Symbol.keyFor(key) ?? key.toString();
      const symbolFields = Object.getOwnPropertyDescriptor(fields, 'symbolFields')?.value as
        | [string, unknown][]
        | undefined;
      if (symbolFields === undefined)
        Object.assign(fields, { symbolFields: [[description, field]] });
      else symbolFields.push([description, field]);
    } else {
      Object.defineProperty(fields, key, { value: field, enumerable: key !== 'length' });
    }
  }
  return fields;
}

async function runFixtureScript(
  script: string,
  filename: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeout?: number,
  nodeArgs: string[] = [],
) {
  // A script file leaves execArgv empty when there are no Node options.
  fs.writeFileSync(filename, script);
  try {
    return await runNode([...nodeArgs, filename, ...args], cwd, env, timeout);
  } finally {
    fs.rmSync(filename, { force: true });
  }
}

async function run(
  launch: 'binary' | 'export',
  scriptFile: string,
  build: string,
  entry: EntryPoint,
  cwd: string,
  command: Command,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeout?: number,
  nodeArgs: string[] = [],
) {
  if (entry === 'cli') {
    const cli = path.join(build, 'packages/cli/dist');
    const invocation = [command, ...args];
    const { report, ...child } =
      launch === 'binary'
        ? await runNode([...nodeArgs, path.join(cli, 'bin.js'), ...invocation], cwd, env, timeout)
        : await runFixtureScript(
            `
              import { writeSync } from 'node:fs';
              import { run } from ${JSON.stringify(pathToFileURL(path.join(cli, 'index.js')).href)};
              process.exitCode = await run(process.argv.slice(2), {
                stderr: {
                  write(chunk) {
                    writeSync(3, chunk);
                    return process.stderr.write(chunk);
                  },
                },
              });
            `,
            scriptFile,
            invocation,
            cwd,
            env,
            timeout,
            nodeArgs,
          );
    return { ...child, publicResult: undefined, diagnostic: report };
  }
  const core = pathToFileURL(path.join(build, 'packages/core/dist/index.js')).href;
  const method =
    command === 'add-target' ? 'addTarget' : command === 'check-support' ? 'checkSupport' : command;
  const api = `
    import { writeFileSync } from 'node:fs';
    import { serialize } from 'node:v8';
    import * as core from ${JSON.stringify(core)};
    const errorFields = ${errorFields.toString()};
    const report = (result) => writeFileSync(3, serialize(result));
    try {
      const result = await core[${JSON.stringify(method)}](...process.argv.slice(2));
      report({ result });
    } catch (error) {
      report({ error: errorFields(error) });
      process.exitCode = 1;
    }
  `;
  const { report, ...child } = await runFixtureScript(
    api,
    scriptFile,
    args,
    cwd,
    env,
    timeout,
    nodeArgs,
  );
  return { ...child, publicResult: deserialize(report) as unknown, diagnostic: undefined };
}

function plugin(root: string, dirname: string): void {
  write(
    root,
    path.join(dirname, 'aipm.config.ts'),
    "export default { version: '0.0.1', targets: ['gemini'] };\n",
  );
  write(
    root,
    path.join(dirname, 'gemini-extension.json'),
    '{"name":"demo","version":"0.0.1","contextFileName":"GEMINI.md"}\n',
  );
  write(root, path.join(dirname, 'GEMINI.md'), '# Demo\n');
}

async function buildPackages(cwd: string): Promise<void> {
  for (const name of ['core', 'cli']) {
    await exec('pnpm', ['--filter', '@ai-plugin-marketplace/' + name, 'build'], { cwd });
  }
}

async function buildRevision(dir: string, ref: string, store: string): Promise<string> {
  const archive = dir + '.tar';
  const commit = git(checkout, 'rev-parse', '--verify', ref + '^{commit}');
  execFileSync('git', ['archive', '--format=tar', '-o', archive, commit], { cwd: checkout });
  fs.mkdirSync(dir);
  execFileSync('tar', ['-xf', archive, '-C', dir]);
  await exec(
    'pnpm',
    ['install', '--prefer-offline', '--frozen-lockfile', '--ignore-scripts', '--store-dir', store],
    { cwd: dir, env: { ...process.env, CI: '1' } },
  );
  await buildPackages(dir);
  return commit;
}

beforeAll(async () => {
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aipm-parity-')));
  baseline = path.join(scratch, 'main');
  const ref = process.env['AIPM_PARITY_BASE'] ?? 'origin/main';
  const store = (await exec('pnpm', ['store', 'path'], { cwd: checkout })).stdout.trim();
  baselineSha = await buildRevision(baseline, ref, store);

  const candidateRef = process.env['AIPM_PARITY_CANDIDATE'];
  if (candidateRef === undefined) {
    candidate = checkout;
    candidateSha = git(checkout, 'rev-parse', '--verify', 'HEAD^{commit}');
    await buildPackages(checkout);
  } else {
    candidate = path.join(scratch, 'candidate');
    candidateSha = await buildRevision(candidate, candidateRef, store);
  }
  console.log('Plugin resolution parity ' + baselineSha + ' / ' + candidateSha);
}, 120_000);

// Removing the archived build and its pnpm install can take as long as setting them up.
afterAll(() => {
  if (scratch !== '') removeFixture(scratch);
}, 120_000);

const commandDiagnostics = new WeakMap<object, Buffer>();

async function observeInvocation(
  launch: 'binary' | 'export',
  build: string,
  entry: EntryPoint,
  fixture: string,
  command: Command,
  args: string[],
  env?: NodeJS.ProcessEnv,
  cwd = '.',
  timeout?: number,
  nodeArgs: string[] = [],
) {
  const trace = fixture + '-configs';
  try {
    const { diagnostic, ...result } = await run(
      launch,
      fixture + '-invoke.mjs',
      build,
      entry,
      path.join(fixture, cwd),
      command,
      args,
      { ...env, TMPDIR: captureTemp(fixture), AIPM_TEST_CONFIG_TRACE: trace },
      timeout,
      nodeArgs,
    );
    // Commands can write marketplace files above cwd. Capture the entire fixture and staging area.
    const snapshot = files(fixture);
    const configs = fs.existsSync(trace) ? fs.readFileSync(trace) : Buffer.alloc(0);
    const observation = {
      ...result,
      files: snapshot,
      temporaryFiles: temporaryFiles(fixture),
      configs,
    };
    if (launch === 'export' && diagnostic !== undefined) {
      commandDiagnostics.set(observation, diagnostic);
    }
    return observation;
  } finally {
    fs.rmSync(trace, { force: true });
  }
}
const observe = observeInvocation.bind(undefined, 'binary');
const captureRun = observeInvocation.bind(undefined, 'export');

function restrictDirectory(dir: string, mode: number): void {
  fs.chmodSync(dir, mode);
  restrictedDirectories.add(dir);
}

function removeFixture(root: string): void {
  for (const dir of restrictedDirectories) {
    if (!dir.startsWith(root + path.sep)) continue;
    fs.chmodSync(dir, 0o700);
    restrictedDirectories.delete(dir);
  }
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(temporaryRoot(root), { recursive: true, force: true });
}

function emptyFixture(name: string): string {
  const root = path.join(scratch, name);
  removeFixture(root);
  fs.mkdirSync(root);
  captureTemp(root);
  return root;
}

function temporaryRoot(root: string): string {
  return root + '-tmp';
}

function temporaryFiles(root: string): Record<string, FileEntry> {
  const dir = temporaryRoot(root);
  return fs.existsSync(dir) ? files(dir) : {};
}

function captureTemp(root: string): string {
  // Keep staging directories outside the fixture so add-target can copy the fixture itself.
  const dir = temporaryRoot(root);
  fs.rmSync(dir, { recursive: true, force: true });
  const temp = path.join(dir, 'test-tmp');
  fs.mkdirSync(temp, { recursive: true });
  if (!fs.lstatSync(os.tmpdir()).isSymbolicLink()) return temp;
  const link = path.join(dir, 'test-tmp-link');
  fs.symlinkSync('test-tmp', link);
  return link;
}

function missingMessage(
  entry: EntryPoint,
  root: string,
  cwd: string,
  command: Command,
  name: string,
) {
  if (command === 'check-support' || command === 'add-target') {
    const filename = entry === 'cli' ? path.join(root, cwd, 'plugins', name) : name;
    return 'Plugin directory does not exist: ' + filename;
  }
  return "Path '" + name + "' does not exist.";
}

function streams(stdout = '', stderr = '') {
  return { stdout: Buffer.from(stdout), stderr: Buffer.from(stderr) };
}

function failure(entry: EntryPoint, command: Command, message: string) {
  return {
    code: 1,
    ...streams('', entry === 'cli' ? 'aipm: ' + command + ' failed: ' + message + '\n' : ''),
    publicResult: entry === 'cli' ? undefined : { error: { name: 'Error', message } },
  };
}

const supportSuggestions = [
  { target: 'claude', wouldNeed: ['.claude-plugin/plugin.json'] },
  { target: 'codex', wouldNeed: ['.codex-plugin/plugin.json'] },
  { target: 'cursor', wouldNeed: ['.cursor-plugin/plugin.json'] },
  { target: 'kiro', wouldNeed: ['plugin.json'] },
  { target: 'open-plugins', wouldNeed: ['plugin.json'] },
  { target: 'vercel', wouldNeed: ['skills/<skill-name>/SKILL.md'] },
];

function demoSupport(entry: EntryPoint, startup = '', plugin = 'demo') {
  const report =
    plugin +
    ': declared [gemini]\n' +
    supportSuggestions
      .map(
        ({ target, wouldNeed }) =>
          '  could add ' + target + ' (would need: ' + wouldNeed.join(', ') + ')\n',
      )
      .join('');
  return {
    code: 0,
    ...streams(startup + (entry === 'cli' ? report : '')),
    publicResult:
      entry === 'cli'
        ? undefined
        : {
            result: {
              plugin,
              declared: ['gemini'],
              missingArtifacts: [],
              suggestions: supportSuggestions,
            },
          },
  };
}

function isPluginNotFound(
  observation: Observation,
  entry: EntryPoint,
  command: Command,
  message: string,
): boolean {
  const expected = failure(entry, command, message);
  if (observation.code !== expected.code) return false;
  if (entry === 'cli') return commandDiagnostics.get(observation)?.equals(expected.stderr) ?? false;
  return isDeepStrictEqual(
    comparableResult(observation, entry, command).publicResult,
    expected.publicResult,
  );
}

function comparableResult(observation: Observation, entry: EntryPoint, command: Command) {
  if (entry === 'cli' || observation.publicResult === undefined) return observation;

  // Stack frames and BuildResult.durationMs are not observable behavior for parity.
  // Compare the structured error fields (including causes) and all other captured data.
  const report = observation.publicResult as {
    result?: unknown;
    error?: unknown;
  };
  function compareError(error: unknown, seen = new Map<object, object>()): unknown {
    if (
      error === null ||
      typeof error !== 'object' ||
      !('name' in error) ||
      !('message' in error)
    ) {
      return error;
    }
    const existing = seen.get(error);
    if (existing !== undefined) return existing;
    const { stack: _stack, ...fields } = error as Record<string, unknown>;
    seen.set(error, fields);
    if (Object.hasOwn(fields, 'cause')) {
      fields['cause'] = compareError(fields['cause'], seen);
    }
    return fields;
  }
  if (report.error !== undefined) {
    return { ...observation, publicResult: { ...report, error: compareError(report.error) } };
  }
  if (command === 'build' && Array.isArray(report.result)) {
    const result = (report.result as Record<string, unknown>[]).map(
      ({ durationMs: _durationMs, ...plugin }) => plugin,
    );
    return { ...observation, publicResult: { ...report, result } };
  }
  return observation;
}

async function compare(
  entry: EntryPoint,
  command: Command,
  args: string[],
  prepare: () => string | Promise<string>,
  options: {
    cwd?: string;
    selected?: string;
    nodeArgs?: string[];
    capture?: typeof observe;
    env?: NodeJS.ProcessEnv;
    timeout?: number;
  } = {},
): Promise<Observation> {
  const { cwd = '.', selected, capture = observe, env, timeout, nodeArgs } = options;
  // Prepare the whole fixture for each invocation. cwd can be inside a plugin,
  // but add-target can also register it in the enclosing marketplace.
  async function captureFixture(revision: string, invocation: string[], observeCommand = capture) {
    const root = await prepare();
    return {
      root,
      observation: await observeCommand(
        revision,
        entry,
        root,
        command,
        invocation,
        env,
        cwd,
        timeout,
        nodeArgs,
      ),
    };
  }
  const { root, observation: main } = await captureFixture(baseline, args);
  const { observation: actual } = await captureFixture(candidate, args);
  const [argument, ...extra] = args;
  if (
    command !== 'scaffold' &&
    argument !== undefined &&
    argument !== '' &&
    argument !== '.' &&
    argument !== '..' &&
    path.basename(argument) === argument &&
    selected !== undefined
  ) {
    const diagnostic =
      entry === 'cli' && main.code === 1 && !commandDiagnostics.has(main)
        ? (await captureFixture(baseline, args, captureRun)).observation
        : main;
    if (
      isPluginNotFound(
        diagnostic,
        entry,
        command,
        missingMessage(entry, root, cwd, command, argument),
      )
    ) {
      const { observation: explicit } = await captureFixture(baseline, [
        path.join(root, selected),
        ...extra,
      ]);
      expect(comparableResult(actual, entry, command)).toStrictEqual(
        comparableResult(explicit, entry, command),
      );
      return actual;
    }
  }
  expect(comparableResult(actual, entry, command)).toStrictEqual(
    comparableResult(main, entry, command),
  );
  return actual;
}

describe.each(entryPoints)('%s parity with the PR base', (entry) => {
  it('keeps a marketplace with the same worktree root and a different Git directory untouched', async () => {
    const root = emptyFixture('same-worktree-different-gitdir-' + entry);
    const cwd = 'market/vendor/docs';
    fs.mkdirSync(path.join(root, cwd), { recursive: true });
    const market = path.join(root, 'market');
    const vendor = path.join(market, 'vendor');
    git(market, 'init', '--quiet');
    git(vendor, 'init', '--quiet');
    git(vendor, 'config', 'core.worktree', market);
    expect(git(path.join(root, cwd), 'rev-parse', '--show-toplevel')).toBe(market);
    expect(git(path.join(root, cwd), 'rev-parse', '--absolute-git-dir')).toBe(vendor + '/.git');
    expect(git(market, 'rev-parse', '--absolute-git-dir')).toBe(market + '/.git');
    plugin(root, 'market/plugins/demo');
    const before = files(root);
    const result = await compare(entry, 'add-target', ['demo', 'claude'], () => root, { cwd });
    expect(result).toMatchObject({
      ...failure(entry, 'add-target', missingMessage(entry, root, cwd, 'add-target', 'demo')),
      files: before,
      configs: Buffer.alloc(0),
    });
  });

  it('skips an intervening marketplace in another checkout', async () => {
    function prepare() {
      const root = emptyFixture('foreign-marker-' + entry);
      plugin(root, 'market/plugins/demo');
      const market = path.join(root, 'market');
      const middle = path.join(market, 'middle');
      fs.mkdirSync(path.join(middle, 'deep/docs'), { recursive: true });
      git(market, 'init', '--quiet');
      git(middle, 'init', '--quiet');
      git(market, 'config', 'core.worktree', market);
      write(root, 'market/middle/aipm.repo.ts', "throw new Error('foreign config');");
      write(root, 'market/middle/deep/.git', 'gitdir: ../../.git\n');
      return root;
    }
    const root = prepare();
    const cwd = 'market/middle/deep/docs';
    expect(git(path.join(root, cwd), 'rev-parse', '--show-toplevel')).toBe(
      path.join(root, 'market'),
    );
    expect(git(path.join(root, cwd), 'rev-parse', '--absolute-git-dir')).toBe(
      path.join(root, 'market/.git'),
    );
    const result = await compare(entry, 'check-support', ['demo'], prepare, {
      cwd,
      selected: 'market/plugins/demo',
    });
    expect(result).toMatchObject(demoSupport(entry));
  });

  it('compares every byte of a file named __proto__', async () => {
    function prepare() {
      const root = emptyFixture('proto-file-' + entry);
      write(root, '__proto__', 'before');
      return root;
    }
    const actual = await compare(entry, 'scaffold', ['demo'], prepare);
    expect(actual.code).toBe(0);
    expect(actual.files['__proto__']).toStrictEqual({
      type: 'file',
      bytes: Buffer.from('before'),
    });
    const capture: typeof observe = async (revision, ...args) => {
      const observation = await observe(revision, ...args);
      if (revision === candidate) {
        write(args[1], '__proto__', 'Before');
        return { ...observation, files: files(args[1]) };
      }
      return observation;
    };
    await expect(compare(entry, 'scaffold', ['demo'], prepare, { capture })).rejects.toThrow();
  });

  it('keeps build diagnostics and captures the cause of an invalid support envelope', async () => {
    function prepare() {
      const root = emptyFixture('invalid-envelope-error-' + entry);
      write(
        root,
        'plugins/demo/aipm.config.ts',
        "export default { version: '0.0.1', targets: 42 };",
      );
      return root;
    }
    const args = ['./plugins/demo'];
    const issue = {
      expected: 'array',
      code: 'invalid_type',
      path: ['targets'],
      message: 'Invalid input: expected array, received number',
    };
    const message = 'Invalid aipm.config.ts: ' + JSON.stringify([issue], null, 2);
    const observed = await compare(entry, 'build', args, prepare);
    expect(observed).toMatchObject({
      code: 1,
      ...streams('', entry === 'cli' ? 'aipm: build failed: ' + message + '\n' : ''),
      publicResult:
        entry === 'cli'
          ? undefined
          : {
              error: {
                name: 'ConfigLoadError',
                message,
                cause: { name: 'ZodError', issues: [issue] },
              },
            },
    });
    if (entry === 'core') {
      const report = observed.publicResult as { error: { stack: string } };
      expect(report.error.stack).toContain('at loadPluginConfig (');
      const capture: typeof observe = async (revision, ...args) => {
        const observation = await observe(revision, ...args);
        if (revision === candidate) {
          const result = observation.publicResult as {
            error: { cause: { issues: (typeof issue)[] } };
          };
          const first = result.error.cause.issues[0];
          assert(first !== undefined);
          first.expected = 'string';
        }
        return observation;
      };
      await expect(compare(entry, 'build', args, prepare, { capture })).rejects.toThrow();
    }
  });

  it('retains the versions and artifact path in a generator downgrade error', async () => {
    const artifactPath = 'plugins/demo/hooks/cursor.json';
    function prepare() {
      const root = emptyFixture('generator-downgrade-' + entry);
      write(
        root,
        'plugins/demo/aipm.config.ts',
        "export default { version: '0.0.1', targets: ['cursor'] };",
      );
      write(
        root,
        'plugins/demo/hooks/claude.yaml',
        'hooks:\n  PreToolUse:\n    - matcher: Bash\n      hooks:\n        - { type: command, command: ./guard.sh }\n',
      );
      write(
        root,
        artifactPath,
        JSON.stringify({
          _generated: {
            by: '@ai-plugin-marketplace/core',
            source: 'hooks/claude.yaml',
            version: '99.0.0',
          },
          hooks: {},
        }),
      );
      return root;
    }
    const result = await compare(entry, 'build', ['./plugins/demo'], prepare);
    const { version } = JSON.parse(
      fs.readFileSync(path.join(candidate, 'packages/core/package.json'), 'utf8'),
    ) as { version: string };
    const message =
      'Refusing to build: the installed generator @ai-plugin-marketplace/core@' +
      version +
      ' is OLDER ' +
      'than @ai-plugin-marketplace/core@99.0.0, which produced an existing committed artifact ' +
      '(plugins/demo/hooks/cursor.json). Building with the older toolkit would silently revert generated files ' +
      'to its output. Run `pnpm install` to update @ai-plugin-marketplace/core to at least ' +
      '99.0.0, or pass --force-downgrade to override this guard.';
    expect(result).toMatchObject({
      code: 1,
      ...streams('', entry === 'cli' ? 'aipm: build failed: ' + message + '\n' : ''),
      publicResult:
        entry === 'cli'
          ? undefined
          : {
              error: {
                name: 'GeneratorDowngradeError',
                message,
                installedVersion: version,
                stampedVersion: '99.0.0',
                artifactPath: 'plugins/demo/hooks/cursor.json',
              },
            },
    });
  });

  it('leaves a marketplace in a different checkout untouched', async () => {
    const root = emptyFixture('different-marketplace-checkout-' + entry);
    const nested = 'market/vendor/checkout';
    const cwd = nested + '/docs';
    fs.mkdirSync(path.join(root, cwd), { recursive: true });
    git(path.join(root, 'market'), 'init', '--quiet');
    git(path.join(root, nested), 'init', '--quiet');
    git(path.join(root, nested), 'config', 'core.worktree', root);
    expect(git(path.join(root, cwd), 'rev-parse', '--show-toplevel')).toBe(root);
    expect(git(path.join(root, 'market'), 'rev-parse', '--show-toplevel')).toBe(
      path.join(root, 'market'),
    );
    plugin(root, 'market/plugins/demo');
    const before = files(root);
    const result = await compare(entry, 'add-target', ['demo', 'claude'], () => root, { cwd });
    const message =
      'Plugin directory does not exist: ' +
      (entry === 'cli' ? path.join(root, 'market/vendor/checkout/docs/plugins/demo') : 'demo');
    expect(result).toMatchObject({
      ...failure(entry, 'add-target', message),
      files: before,
      configs: Buffer.alloc(0),
    });
    expect(result.files['market/plugins/demo/.claude-plugin/plugin.json']).toBeUndefined();
  });

  it.each(['build', 'validate', 'lint', 'check-support', 'add-target'] as const)(
    'finds a bare name under a configured pluginsRoot for %s',
    async (command) => {
      async function prepare() {
        const root = emptyFixture('configured-' + entry + '-' + command);
        git(root, 'init', '--quiet');
        write(root, 'market/aipm.repo.ts', "export default { pluginsRoot: 'extensions' };");
        plugin(root, 'market/extensions/demo');
        fs.mkdirSync(path.join(root, 'market/docs'));
        if (command === 'validate') {
          const built = await observe(baseline, entry, root, 'build', ['./market/extensions/demo']);
          expect(built.code, Buffer.concat([built.stdout, built.stderr]).toString()).toBe(0);
        }
        return root;
      }
      const cwd = 'market/docs';
      const extra = command === 'add-target' ? ['claude'] : [];
      const expected = await compare(entry, command, ['demo', ...extra], prepare, {
        cwd,
        selected: 'market/extensions/demo',
      });
      expect(expected.code).toBe(0);
    },
  );

  it('ignores an unmarked directory containing a nested marketplace', async () => {
    const root = emptyFixture('nested-market-' + entry);
    git(root, 'init', '--quiet');
    fs.mkdirSync(path.join(root, 'docs'));
    plugin(root, 'plugins/manual/plugins/real');
    const before = files(root);
    const expected = await compare(entry, 'build', ['manual'], () => root, { cwd: 'docs' });
    expect(expected).toMatchObject({
      ...failure(entry, 'build', "Path 'manual' does not exist."),
      files: before,
      configs: Buffer.alloc(0),
    });
  });

  it.each(['config', 'manifest', 'skill'] as const)('accepts a %s marker', async (marker) => {
    function prepare() {
      const root = emptyFixture('plugin-marker-' + entry);
      git(root, 'init', '--quiet');
      fs.mkdirSync(path.join(root, 'docs'));
      const filename =
        marker === 'config'
          ? 'aipm.config.ts'
          : marker === 'manifest'
            ? 'gemini-extension.json'
            : 'skills/example/SKILL.md';
      write(
        root,
        'plugins/demo/' + filename,
        marker === 'config' ? "export default { targets: ['gemini'] };" : '',
      );
      return root;
    }
    const root = prepare();
    const expected = await compare(entry, 'check-support', ['demo'], prepare, {
      cwd: 'docs',
      selected: 'plugins/demo',
    });
    if (marker === 'config') {
      expect(expected.code).toBe(0);
    } else {
      expect(expected).toMatchObject(
        failure(
          entry,
          'check-support',
          'No aipm.config.ts found at ' + root + '/plugins/demo/aipm.config.ts.',
        ),
      );
    }
  });

  it.for(['gitfile', 'manifest directory', 'skill directory', 'plugin'] as const)(
    'ignores a sibling with different casing and a %s',
    async (sibling, context) => {
      function prepare() {
        const root = emptyFixture('skill-marker-directory-' + entry);
        if (isCaseInsensitive(root)) context.skip();
        git(root, 'init', '--quiet');
        fs.mkdirSync(path.join(root, 'docs'));
        plugin(root, 'plugins/demo');
        if (sibling === 'gitfile' || sibling === 'plugin') plugin(root, 'plugins/DEMO');
        if (sibling === 'gitfile') write(root, 'plugins/DEMO/.git', 'not a gitfile\n');
        if (sibling === 'manifest directory')
          fs.mkdirSync(path.join(root, 'plugins/DEMO/gemini-extension.json'), { recursive: true });
        if (sibling === 'skill directory')
          fs.mkdirSync(path.join(root, 'plugins/DEMO/skills/example/SKILL.md'), {
            recursive: true,
          });
        return root;
      }
      const expected = await compare(entry, 'check-support', ['demo'], prepare, {
        cwd: 'docs',
        selected: 'plugins/demo',
      });
      expect(expected).toMatchObject(demoSupport(entry));
    },
  );

  it('uses marketplace discovery for linked skill directories', async () => {
    function prepare() {
      const root = emptyFixture('skill-marker-link-' + entry);
      git(root, 'init', '--quiet');
      fs.mkdirSync(path.join(root, 'docs'));
      write(root, 'authored/SKILL.md', '# Example\n');
      fs.mkdirSync(path.join(root, 'plugins/demo/skills'), { recursive: true });
      fs.symlinkSync('../../../authored', path.join(root, 'plugins/demo/skills/example'));
      return root;
    }
    const expected = await compare(entry, 'check-support', ['demo'], prepare, {
      cwd: 'docs',
    });
    expect(expected).toMatchObject(
      failure(
        entry,
        'check-support',
        missingMessage(
          entry,
          path.join(scratch, 'skill-marker-link-' + entry),
          'docs',
          'check-support',
          'demo',
        ),
      ),
    );
    const discovered = await compare(entry, 'build', ['.'], prepare);
    expect(discovered).toMatchObject({
      code: 0,
      ...streams(entry === 'cli' ? 'Built 0 plugin(s), 0 artifact(s).\nOK — no findings.\n' : ''),
      publicResult: entry === 'cli' ? undefined : { result: [] },
    });
  });

  it('does not write a transpiled repo config when looking up a plugin name', async () => {
    function prepare() {
      const root = emptyFixture('lookup-config-cache-' + entry);
      git(root, 'init', '--quiet');
      write(root, 'aipm.repo.ts', "export default { pluginsRoot: 'extensions' };");
      plugin(root, 'extensions/demo');
      return root;
    }
    const expected = await compare(entry, 'check-support', ['demo'], prepare, {
      selected: 'extensions/demo',
    });
    expect(expected).toMatchObject(demoSupport(entry));
    expect(
      Object.keys(expected.temporaryFiles).filter((name) => name.startsWith('test-tmp/')),
    ).toEqual([]);
  });

  it('uses the caller’s --conditions to select the plugins root', async () => {
    function prepare() {
      const root = emptyFixture('lookup-import-conditions-' + entry);
      git(root, 'init', '--quiet');
      write(
        root,
        'aipm.repo.ts',
        "import { createRequire } from 'node:module';\n" +
          "export default createRequire(import.meta.url)('marketplace-layout');",
      );
      write(
        root,
        'node_modules/marketplace-layout/package.json',
        '{"exports":{"marketplace":"./extensions.cjs","default":"./default.cjs"}}',
      );
      write(
        root,
        'node_modules/marketplace-layout/extensions.cjs',
        "module.exports = { pluginsRoot: 'extensions' };",
      );
      write(root, 'node_modules/marketplace-layout/default.cjs', 'module.exports = {};');
      plugin(root, 'extensions/demo');
      fs.mkdirSync(path.join(root, 'docs'));
      return root;
    }
    const observed = await compare(entry, 'check-support', ['demo'], prepare, {
      cwd: 'docs',
      selected: 'extensions/demo',
      nodeArgs: ['--conditions=marketplace'],
    });
    expect(observed).toMatchObject(demoSupport(entry));
  });

  it.each([
    ['module-sync', []],
    ['default-root', ['--no-require-module']],
  ] as const)('uses the caller’s Node options to select %s', async (pluginsRoot, nodeArgs) => {
    function prepare() {
      const root = emptyFixture('require-module-' + entry);
      git(root, 'init', '--quiet');
      fs.mkdirSync(path.join(root, 'docs'));
      write(
        root,
        'aipm.repo.ts',
        "import { createRequire } from 'node:module';\n" +
          "export default createRequire(import.meta.url)('marketplace-layout');\n",
      );
      write(
        root,
        'node_modules/marketplace-layout/package.json',
        '{"exports":{"module-sync":"./sync.cjs","default":"./default.cjs"}}',
      );
      write(
        root,
        'node_modules/marketplace-layout/sync.cjs',
        "module.exports = { pluginsRoot: 'module-sync' };",
      );
      write(
        root,
        'node_modules/marketplace-layout/default.cjs',
        "module.exports = { pluginsRoot: 'default-root' };",
      );
      plugin(root, 'module-sync/demo');
      plugin(root, 'default-root/demo');
      return root;
    }
    const selected = pluginsRoot + '/demo';
    const otherRoot = pluginsRoot === 'module-sync' ? 'default-root' : 'module-sync';
    const result = await compare(entry, 'add-target', ['demo', 'claude'], prepare, {
      cwd: 'docs',
      selected,
      nodeArgs: [...nodeArgs],
    });
    expect(result.code).toBe(0);
    expect(result.files[selected + '/.claude-plugin/plugin.json']).toStrictEqual({
      type: 'file',
      bytes: Buffer.from(
        '{\n  "schemaVersion": "0.1.0",\n  "name": "demo",\n  "version": "0.0.1"\n}\n',
      ),
    });
    expect(result.files[otherRoot + '/demo/.claude-plugin/plugin.json']).toBeUndefined();

    const root = prepare();
    const main = await observe(baseline, 'core', root, 'build', ['..'], {}, 'docs', undefined, [
      ...nodeArgs,
    ]);
    expect(main).toMatchObject({
      code: 0,
      publicResult: { result: [{ pluginDir: path.join(root, selected) }] },
    });
  });

  it('selects the plugins root under --no-global-search-paths', async () => {
    function prepare() {
      const root = emptyFixture('lookup-global-search-' + entry);
      git(root, 'init', '--quiet');
      fs.mkdirSync(path.join(root, 'docs'));
      write(
        root,
        'aipm.repo.ts',
        "import { createRequire } from 'node:module';\n" +
          'const require = createRequire(import.meta.url);\n' +
          "let pluginsRoot = 'extensions';\n" +
          "try { pluginsRoot = require('aipm-global-layout'); } catch {}\n" +
          'export default { pluginsRoot };\n',
      );
      write(root, 'global/aipm-global-layout/index.js', "module.exports = 'global-plugins';\n");
      plugin(root, 'extensions/demo');
      plugin(root, 'global-plugins/demo');
      return root;
    }
    const root = prepare();
    const result = await compare(entry, 'add-target', ['demo', 'claude'], prepare, {
      cwd: 'docs',
      selected: 'extensions/demo',
      nodeArgs: ['--no-global-search-paths'],
      env: { NODE_PATH: path.join(root, 'global') },
    });
    expect(result).toMatchObject({
      code: 0,
      ...streams(
        entry === 'cli'
          ? "Added 'claude' to " +
              path.join(root, 'extensions/demo') +
              ': .claude-plugin/plugin.json.\n'
          : '',
      ),
      configs: Buffer.alloc(0),
    });
    expect(result.files['extensions/demo/aipm.config.ts']).toStrictEqual({
      type: 'file',
      bytes: Buffer.from("export default { version: '0.0.1', targets: ['claude', 'gemini'] };\n"),
    });
  });

  it('builds an explicit path with the core exports visible to repo config', async () => {
    function prepare() {
      const root = emptyFixture('config-core-exports-' + entry);
      plugin(root, 'plugins/demo');
      write(
        root,
        'aipm.repo.ts',
        "import * as core from '@ai-plugin-marketplace/core';\n" +
          "export default core.defineRepoConfig({ distDir: 'dist-' + Object.keys(core).length });\n",
      );
      return root;
    }
    const actual = await compare(entry, 'build', ['./plugins/demo'], prepare);
    expect(actual.code).toBe(0);
    expect(actual.files['dist-3/gemini/demo/GEMINI.md']).toStrictEqual({
      type: 'file',
      bytes: Buffer.from('# Demo\n'),
    });
    expect(actual.files['dist-4']).toBeUndefined();
  });

  it('leaves distDir validation to the selected operation', async () => {
    function prepare() {
      const root = emptyFixture('lookup-invalid-dist-' + entry);
      git(root, 'init', '--quiet');
      write(
        root,
        'aipm.repo.ts',
        "export default { pluginsRoot: 'extensions', distDir: '../outside' };\n",
      );
      plugin(root, 'extensions/demo');
      fs.mkdirSync(path.join(root, 'docs'));
      return root;
    }
    const result = await compare(entry, 'check-support', ['demo'], prepare, {
      cwd: 'docs',
      selected: 'extensions/demo',
    });
    expect(result).toMatchObject(demoSupport(entry));
  });

  it('discovers a plugin with only a root manifest', async () => {
    function prepare() {
      const root = emptyFixture('root-manifest-' + entry);
      git(root, 'init', '--quiet');
      fs.mkdirSync(path.join(root, 'docs'));
      write(root, 'plugins/demo/plugin.json', '{"name":"demo","version":"0.0.1"}\n');
      return root;
    }
    const root = prepare();
    const result = await compare(entry, 'check-support', ['demo'], prepare, {
      cwd: 'docs',
      selected: 'plugins/demo',
    });
    expect(result).toMatchObject(
      failure(
        entry,
        'check-support',
        'No aipm.config.ts found at ' + path.join(root, 'plugins/demo/aipm.config.ts') + '.',
      ),
    );
    expect(result.files['plugins/demo/plugin.json']).toStrictEqual({
      type: 'file',
      bytes: Buffer.from('{"name":"demo","version":"0.0.1"}\n'),
    });
  });

  it('adds Kiro to an explicit plugin path using the root manifest layout', async () => {
    function prepare() {
      const root = emptyFixture('add-kiro-explicit-' + entry);
      plugin(root, 'plugins/demo');
      return root;
    }
    const result = await compare(entry, 'add-target', ['./plugins/demo', 'kiro'], prepare);
    expect(result).toMatchObject({
      code: 0,
      ...streams(entry === 'cli' ? "Added 'kiro' to ./plugins/demo: plugin.json.\n" : ''),
      publicResult:
        entry === 'cli'
          ? undefined
          : {
              result: { target: 'kiro', status: 'added', written: ['plugin.json'], preserved: [] },
            },
    });
    expect(result.files['plugins/demo/plugin.json']).toStrictEqual({
      type: 'file',
      bytes: Buffer.from(`{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
  "name": "demo",
  "version": "0.0.1",
  "description": "TODO: describe this plugin.",
  "author": {
    "name": "TODO: author name"
  },
  "keywords": [
    "demo"
  ]
}
`),
    });
    expect(result.files['plugins/demo/POWER.md']).toBeUndefined();
    expect(result.files['plugins/demo/aipm.config.ts']).toStrictEqual({
      type: 'file',
      bytes: Buffer.from("export default { version: '0.0.1', targets: ['gemini', 'kiro'] };\n"),
    });
  });

  it('selects the plugins root under --no-addons', async () => {
    function prepare() {
      const root = emptyFixture('add-target-no-addons-' + entry);
      git(root, 'init', '--quiet');
      fs.mkdirSync(path.join(root, 'docs'));
      write(
        root,
        'aipm.repo.ts',
        "import { createRequire } from 'node:module';\n" +
          "export default createRequire(import.meta.url)('marketplace-layout');",
      );
      write(
        root,
        'node_modules/marketplace-layout/package.json',
        '{"exports":{"node-addons":"./native.cjs","default":"./extensions.cjs"}}',
      );
      write(
        root,
        'node_modules/marketplace-layout/native.cjs',
        "module.exports = { pluginsRoot: 'native' };",
      );
      write(
        root,
        'node_modules/marketplace-layout/extensions.cjs',
        "module.exports = { pluginsRoot: 'extensions' };",
      );
      plugin(root, 'extensions/demo');
      plugin(root, 'native/demo');
      return root;
    }

    const root = prepare();
    const result = await compare(entry, 'add-target', ['demo', 'claude'], prepare, {
      cwd: 'docs',
      selected: 'extensions/demo',
      nodeArgs: ['--no-addons'],
    });
    expect(result).toMatchObject({
      code: 0,
      ...streams(
        entry === 'cli'
          ? "Added 'claude' to " +
              path.join(root, 'extensions/demo') +
              ': .claude-plugin/plugin.json.\n'
          : '',
      ),
      configs: Buffer.alloc(0),
    });
    expect(result.files['extensions/demo/aipm.config.ts']).toStrictEqual({
      type: 'file',
      bytes: Buffer.from("export default { version: '0.0.1', targets: ['claude', 'gemini'] };\n"),
    });
  });

  it('stops at a marketplace with a Git config FIFO', { timeout: 12_000 }, async () => {
    function prepare() {
      const root = emptyFixture('lookup-marker-git-fifo-' + entry);
      git(root, 'init', '--quiet');
      git(root, 'config', 'core.worktree', root);
      plugin(root, 'plugins/demo');
      const middle = path.join(root, 'middle');
      fs.mkdirSync(path.join(middle, 'deep/docs'), { recursive: true });
      git(middle, 'init', '--quiet');
      write(root, 'middle/aipm.workspace.ts', 'export default {};');
      write(root, 'middle/deep/.git', 'gitdir: ../../.git\n');
      const config = path.join(middle, '.git/config');
      fs.unlinkSync(config);
      execFileSync('mkfifo', [config]);
      return root;
    }

    const root = prepare();
    const cwd = 'middle/deep/docs';
    expect(git(path.join(root, cwd), 'rev-parse', '--show-toplevel')).toBe(root);
    const before = files(root);
    const result = await compare(entry, 'check-support', ['demo'], prepare, {
      cwd,
      timeout: 9_000,
    });
    expect(result).toMatchObject({
      ...failure(
        entry,
        'check-support',
        'Plugin directory does not exist: ' +
          (entry === 'cli' ? root + '/middle/deep/docs/plugins/demo' : 'demo'),
      ),
      files: before,
      configs: Buffer.alloc(0),
    });
  });

  it('finds a plugin without running Git', async () => {
    function prepare() {
      const root = emptyFixture('lookup-without-git-' + entry);
      git(root, 'init', '--quiet');
      plugin(root, 'plugins/demo');
      fs.mkdirSync(path.join(root, 'docs'));
      write(root, 'bin/git', '#!/bin/sh\ntouch "$AIPM_TEST_GIT_TRACE"\nexit 1\n');
      fs.chmodSync(path.join(root, 'bin/git'), 0o755);
      return root;
    }
    const root = prepare();
    const result = await compare(entry, 'check-support', ['demo'], prepare, {
      cwd: 'docs',
      selected: 'plugins/demo',
      env: {
        PATH: path.join(root, 'bin') + path.delimiter + (process.env['PATH'] ?? ''),
        AIPM_TEST_GIT_TRACE: path.join(root, 'git-invoked'),
      },
    });
    expect(result).toMatchObject(demoSupport(entry));
    expect(result.files['git-invoked']).toBeUndefined();
  });

  it('keeps the missing-name error for a Git config FIFO', { timeout: 12_000 }, async () => {
    const root = emptyFixture('lookup-git-fifo-' + entry);
    git(root, 'init', '--quiet');
    const config = path.join(root, '.git/config');
    fs.unlinkSync(config);
    execFileSync('mkfifo', [config]);
    plugin(root, 'plugins/missing');
    fs.mkdirSync(path.join(root, 'docs'));
    const before = files(root);
    const expected = await compare(entry, 'check-support', ['missing'], () => root, {
      cwd: 'docs',
      timeout: 9_000,
    });
    expect(expected).toMatchObject({
      ...failure(
        entry,
        'check-support',
        'Plugin directory does not exist: ' +
          (entry === 'cli' ? root + '/docs/plugins/missing' : 'missing'),
      ),
      files: before,
      configs: Buffer.alloc(0),
    });
    expect(expected.files['.git/config']).toStrictEqual({ type: 'fifo' });
  });

  it('does not write Git trace files when looking up a plugin name', async () => {
    function prepare() {
      const root = emptyFixture('lookup-git-trace-' + entry);
      git(root, 'init', '--quiet');
      plugin(root, 'plugins/demo');
      fs.mkdirSync(path.join(root, 'docs'));
      return root;
    }
    const root = prepare();
    const expected = await compare(entry, 'check-support', ['demo'], prepare, {
      cwd: 'docs',
      selected: 'plugins/demo',
      env: {
        GIT_TRACE: path.join(root, 'git.trace'),
        GIT_TRACE2_EVENT: path.join(root, 'git-events.json'),
      },
    });
    expect(expected).toMatchObject(demoSupport(entry));
    expect(expected.files['git.trace']).toBeUndefined();
    expect(expected.files['git-events.json']).toBeUndefined();
  });

  it('reports support after a NODE_OPTIONS preload writes to stdout', async () => {
    function prepare() {
      const root = emptyFixture('lookup-startup-output-' + entry);
      git(root, 'init', '--quiet');
      plugin(root, 'plugins/demo');
      fs.mkdirSync(path.join(root, 'docs'));
      write(root, 'startup.cjs', "process.stdout.write('host startup\\n');\n");
      return root;
    }
    const root = prepare();
    const env = { NODE_OPTIONS: '--require=' + JSON.stringify(path.join(root, 'startup.cjs')) };
    const observed = await compare(entry, 'check-support', ['demo'], prepare, {
      cwd: 'docs',
      selected: 'plugins/demo',
      env,
    });
    expect(observed).toMatchObject(demoSupport(entry, 'host startup\n'));
  });

  it.each(['-r', 'NODE_OPTIONS'] as const)('runs the %s preload once', async (preload) => {
    function prepare() {
      const root = emptyFixture('configured-preload-' + entry);
      git(root, 'init', '--quiet');
      write(root, 'aipm.repo.ts', "export default { pluginsRoot: 'extensions' };");
      plugin(root, 'extensions/demo');
      write(
        root,
        'startup file.cjs',
        "require('node:fs').appendFileSync(__dirname + '/startup.log', 'x');",
      );
      return root;
    }
    const root = prepare();
    const startup = path.join(root, 'startup file.cjs');
    const observed = await compare(entry, 'check-support', ['demo'], prepare, {
      selected: 'extensions/demo',
      ...(preload === '-r'
        ? { nodeArgs: ['-r', startup] }
        : { env: { NODE_OPTIONS: '--require=' + JSON.stringify(startup) } }),
    });
    expect(observed).toMatchObject(demoSupport(entry));
    expect(observed.files['startup.log']).toStrictEqual({ type: 'file', bytes: Buffer.from('x') });
  });

  it('accepts a directory reached through a plugins root linked into another checkout', async () => {
    function prepare() {
      const root = emptyFixture('linked-root-checkout-' + entry);
      plugin(root, 'external/demo');
      write(root, 'market/aipm.repo.ts', "export default { pluginsRoot: 'extensions' };");
      git(path.join(root, 'market'), 'init', '--quiet');
      git(path.join(root, 'external'), 'init', '--quiet');
      fs.mkdirSync(path.join(root, 'market/docs'));
      fs.symlinkSync('../external', path.join(root, 'market/extensions'));
      return root;
    }
    const observed = await compare(entry, 'check-support', ['demo'], prepare, {
      cwd: 'market/docs',
      selected: 'market/extensions/demo',
    });
    expect(observed).toMatchObject(demoSupport(entry));
  });

  it('keeps the missing-name error for a symlink at the plugin entry', async () => {
    function prepare() {
      const root = emptyFixture('linked-plugin-entry-' + entry);
      git(root, 'init', '--quiet');
      plugin(root, 'authored/demo');
      fs.mkdirSync(path.join(root, 'docs'));
      fs.mkdirSync(path.join(root, 'plugins'));
      fs.symlinkSync('../authored/demo', path.join(root, 'plugins/demo'));
      return root;
    }
    const root = prepare();
    const observed = await compare(entry, 'check-support', ['demo'], prepare, { cwd: 'docs' });
    expect(observed).toMatchObject(
      failure(entry, 'check-support', missingMessage(entry, root, 'docs', 'check-support', 'demo')),
    );
    const built = await compare(entry, 'build', ['.'], prepare);
    expect(built).toMatchObject({
      code: 0,
      ...streams(entry === 'cli' ? 'Built 0 plugin(s), 0 artifact(s).\nOK — no findings.\n' : ''),
      publicResult: entry === 'cli' ? undefined : { result: [] },
    });
  });

  it('requires the selected plugin even when a looping local entry produces a missing-name error', async () => {
    function prepare() {
      const root = emptyFixture('required-fallback-' + entry);
      git(root, 'init', '--quiet');
      plugin(root, 'market/plugins/demo');
      fs.mkdirSync(path.join(root, 'market/docs'));
      fs.symlinkSync('demo', path.join(root, 'market/docs/demo'));
      return root;
    }
    const root = prepare();
    const cwd = 'market/docs';
    const selected = 'market/plugins/demo';
    const command = 'check-support';
    const missed = await observe(baseline, entry, root, command, ['demo'], {}, cwd);
    expect(missed).toMatchObject(
      failure(entry, command, missingMessage(entry, root, cwd, command, 'demo')),
    );
    const capture: typeof observe = (_revision, ...args) => observe(baseline, ...args);
    await expect(
      compare(entry, command, ['demo'], prepare, { cwd, selected, capture }),
    ).rejects.toThrow();
    const observed = await compare(entry, command, ['demo'], prepare, { cwd, selected });
    expect(observed).toMatchObject(demoSupport(entry));
  });

  it('captures an authored file next to the working directory', async () => {
    function prepare() {
      const root = emptyFixture('authored-result-' + entry);
      plugin(root, 'plugins/demo');
      fs.mkdirSync(path.join(root, 'docs'));
      write(
        root,
        'plugins/demo/aipm.config.ts',
        "import { writeFileSync } from 'node:fs';\n" +
          "writeFileSync('../docs-aipm-result', 'authored-output');\n" +
          "export default { version: '0.0.1', targets: ['gemini'] };\n",
      );
      return root;
    }
    const root = prepare();
    const main = await observe(baseline, entry, root, 'build', ['../plugins/demo'], {}, 'docs');
    expect(main.code).toBe(0);
    expect(main.files['docs-aipm-result']).toStrictEqual({
      type: 'file',
      bytes: Buffer.from('authored-output'),
    });
    await compare(entry, 'build', ['../plugins/demo'], prepare, { cwd: 'docs' });
  });

  it('captures binary output and distinguishes a FIFO from file contents', async () => {
    function prepare() {
      const root = emptyFixture('binary-capture-' + entry);
      write(
        root,
        'aipm.repo.ts',
        'process.stdout.write(Buffer.from([0x80])); process.stderr.write(Buffer.from([0xff])); export default {};',
      );
      execFileSync('mkfifo', [path.join(root, 'pipe')]);
      fs.writeFileSync(path.join(root, 'regular'), Buffer.from([0x7e, 0x27, 0xe8]));
      return root;
    }
    const captured = await compare(entry, 'scaffold', ['demo'], prepare);
    expect(captured.stdout[0]).toBe(0x80);
    expect(captured.stderr).toStrictEqual(Buffer.from([0xff]));
    expect(captured.files['pipe']).toStrictEqual({ type: 'fifo' });
    expect(captured.files['regular']).toStrictEqual({
      type: 'file',
      bytes: Buffer.from([0x7e, 0x27, 0xe8]),
    });
  });

  it.for(['different spelling', 'nearer layout'] as const)(
    'keeps the missing-plugin diagnostic for a %s',
    async (layout, context) => {
      const root = emptyFixture('missing-name-' + entry);
      if (layout === 'different spelling' && isCaseInsensitive(root)) context.skip();
      git(root, 'init', '--quiet');
      plugin(root, layout === 'different spelling' ? 'plugins/DEMO' : 'plugins/demo');
      const cwd = 'market/docs';
      fs.mkdirSync(path.join(root, cwd), { recursive: true });
      if (layout === 'nearer layout') write(root, 'market/aipm.repo.ts', 'export default {};');
      const before = files(root);
      const expected = await compare(entry, 'add-target', ['demo', 'claude'], () => root, { cwd });
      expect(expected).toMatchObject({
        ...failure(entry, 'add-target', missingMessage(entry, root, cwd, 'add-target', 'demo')),
        files: before,
        configs: Buffer.alloc(0),
      });
    },
  );

  it.each(['./link/../brand-new', './link/../brand-new/.'])(
    'keeps the scaffold name error and tree for %s',
    async (argument) => {
      const root = emptyFixture('scaffold-link-' + entry);
      fs.mkdirSync(path.join(root, 'parent'));
      fs.mkdirSync(path.join(root, 'actual/child'), { recursive: true });
      fs.symlinkSync('../actual/child', path.join(root, 'parent/link'));
      const before = files(root);
      const expected = await compare(entry, 'scaffold', [argument], () => root, { cwd: 'parent' });
      expect(expected).toMatchObject({
        ...failure(
          entry,
          'scaffold',
          'Invalid plugin name: "' +
            argument +
            '". Names must be lowercase, start with a letter, and contain only letters, digits, and hyphens.',
        ),
        files: before,
        configs: Buffer.alloc(0),
      });
    },
  );

  it('adds a target through a plugins symlink without evaluating the workspace marker', async () => {
    function prepare() {
      const root = emptyFixture('workspace-marker-' + entry);
      git(root, 'init', '--quiet');
      plugin(root, 'outside/demo');
      tracedConfig(
        root,
        'market/aipm.workspace.ts',
        "throw new Error('workspace refused add-target');",
      );
      fs.symlinkSync('../outside', path.join(root, 'market/plugins'));
      return root;
    }
    const target = entry === 'cli' ? 'claude' : 'cursor';
    const expected = await compare(entry, 'add-target', ['demo', target], prepare, {
      cwd: 'market',
      selected: 'market/plugins/demo',
    });
    const manifest = '.' + target + '-plugin/plugin.json';
    expect(expected).toMatchObject({
      code: 0,
      ...streams(entry === 'cli' ? "Added 'claude' to demo: .claude-plugin/plugin.json.\n" : ''),
      publicResult:
        entry === 'cli'
          ? undefined
          : { result: { target, status: 'added', written: [manifest], preserved: [] } },
      configs: Buffer.alloc(0),
    });
    expect(expected.files['outside/demo/' + manifest]).toBeDefined();
    expect(expected.files['market/.' + target + '-plugin/marketplace.json']).toBeDefined();
  });

  it('registers an explicit alias relative to the registry that main writes', async () => {
    function prepare() {
      const root = emptyFixture('deep-alias-' + entry);
      write(root, 'aipm.repo.ts', "export default { pluginsRoot: 'deep/extensions' };");
      plugin(root, 'deep/extensions/demo');
      fs.mkdirSync(path.join(root, 'other/deep'), { recursive: true });
      fs.symlinkSync('../../deep/extensions/demo', path.join(root, 'other/deep/link'));
      return root;
    }
    const args = ['./other/deep/link', 'claude'];
    const root = prepare();
    const main = await compare(entry, 'add-target', args, prepare);
    const registry = 'other/.claude-plugin/marketplace.json';
    const manifest = 'deep/extensions/demo/.claude-plugin/plugin.json';
    const file = main.files[registry];
    assert(file?.type === 'file');
    const { plugins } = JSON.parse(file.bytes.toString()) as {
      plugins: [{ name: string; source: string }];
    };
    expect(plugins).toStrictEqual([{ name: 'link', source: './deep/link' }]);
    expect(main.files[manifest]).toBeDefined();
    expect(fs.realpathSync(path.join(root, 'other', plugins[0].source))).toBe(
      path.join(root, 'deep/extensions/demo'),
    );
  });

  it('preserves validation and support results for each spelling of a plugins symlink', async () => {
    async function prepare() {
      const root = emptyFixture('plugins-symlink-' + entry);
      git(root, 'init', '--quiet');
      fs.mkdirSync(path.join(root, 'authored'));
      fs.symlinkSync('authored', path.join(root, 'plugins'));
      expect((await observe(baseline, entry, root, 'scaffold', ['demo'])).code).toBe(0);
      expect((await observe(baseline, entry, root, 'build', ['./plugins/demo'])).code).toBe(0);
      return root;
    }
    const root = await prepare();
    const registered = await compare(entry, 'validate', ['./plugins/demo'], () => root);
    expect(registered).toMatchObject({
      code: 0,
      ...streams(entry === 'cli' ? 'OK — no findings.\n' : ''),
      publicResult: entry === 'cli' ? undefined : { result: { passed: true, findings: [] } },
    });
    expect(
      await compare(entry, 'validate', ['demo'], () => root, { selected: 'plugins/demo' }),
    ).toStrictEqual(registered);

    const authored = await compare(entry, 'validate', ['./authored/demo'], () => root);
    const findings = [
      '.claude-plugin/marketplace.json',
      '.cursor-plugin/marketplace.json',
      '.agents/plugins/marketplace.json',
      'marketplace.json',
    ].map((registry) => ({
      plugin: 'demo',
      code: 'marketplace-registration',
      severity: 'hard',
      message:
        "Plugin 'demo' in '" +
        path.join(root, registry) +
        "' has source './plugins/demo' but expected './authored/demo'.",
      hint: "Update the source to './authored/demo'.",
    }));
    expect(authored).toMatchObject({
      code: entry === 'cli' ? 1 : 0,
      ...streams(
        entry === 'cli'
          ? findings
              .map(
                ({ message, hint }) =>
                  '[demo] marketplace-registration (hard): ' +
                  message +
                  '\n    hint: ' +
                  hint +
                  '\n',
              )
              .join('')
          : '',
      ),
      publicResult: entry === 'cli' ? undefined : { result: { passed: false, findings } },
    });
    for (const argument of ['./plugins/demo', './plugins/demo/.', 'demo']) {
      const expected = await compare(entry, 'check-support', [argument], () => root, {
        selected: 'plugins/demo',
      });
      if (entry === 'cli') expect(expected.stdout.toString()).toMatch(/^demo: declared \[/);
      else
        expect(expected.publicResult).toMatchObject({
          result: { plugin: argument.endsWith('/.') ? '.' : 'demo' },
        });
    }
  });
  it.each(['real', 'alias', 'symlinked marker'] as const)(
    'keeps workspace config loading for %s',
    async (kind) => {
      function prepare() {
        const root = emptyFixture('workspace-path-' + entry);
        plugin(root, 'real/plugins/demo');
        fs.symlinkSync('real', path.join(root, 'alias'));
        if (kind === 'symlinked marker') {
          write(root, 'configs/settings.ts', "export default { marketplace: { name: 'market' } };");
          write(root, 'configs/layout.ts', "export { default } from './settings.ts';");
          fs.symlinkSync('../configs/layout.ts', path.join(root, 'real/aipm.workspace.ts'));
        } else {
          tracedConfig(
            root,
            'real/aipm.workspace.ts',
            "import { realpathSync } from 'node:fs';\nif (__dirname !== realpathSync(__dirname)) throw new Error('workspace path is a symlink');\nexport default { marketplace: { name: 'market' } };",
          );
        }
        return root;
      }
      const args = ['./' + (kind === 'alias' ? 'alias' : 'real') + '/plugins/demo'];
      await compare(entry, 'build', args, prepare);
    },
  );

  it('reads a support declaration from an envelope FIFO', async () => {
    const root = emptyFixture('envelope-fifo-' + entry);
    plugin(root, 'plugins/demo');
    const fifo = path.join(root, 'plugins/demo/aipm.config.ts');
    fs.unlinkSync(fifo);
    execFileSync('mkfifo', [fifo]);

    const capture: typeof observe = async (...args) => {
      const writer = spawn(process.execPath, [
        '--eval',
        "require('node:fs').writeFileSync(process.argv[1], \"export default { targets: ['gemini'] };\");",
        fifo,
      ]);
      const closed = once(writer, 'close');
      try {
        return await observe(...args);
      } finally {
        writer.kill();
        await closed;
      }
    };
    const main = await compare(entry, 'check-support', ['./plugins/demo'], () => root, { capture });
    expect(main.code).toBe(0);
    expect(main.stderr).toStrictEqual(Buffer.alloc(0));
    if (entry === 'cli') {
      expect(main.stdout.toString()).toMatch(/^demo: declared \[gemini\]\n/);
    } else {
      expect(main.stdout).toStrictEqual(Buffer.alloc(0));
      expect(main.publicResult).toMatchObject({ result: { plugin: 'demo', declared: ['gemini'] } });
    }
  });

  it.each(['check-support', 'add-target'] as const)(
    'keeps the %s diagnostic for an envelope symlinked to /dev/null',
    async (command) => {
      const root = emptyFixture('empty-device-envelope-' + entry);
      fs.mkdirSync(path.join(root, 'plugins/demo'), { recursive: true });
      fs.symlinkSync('/dev/null', path.join(root, 'plugins/demo/aipm.config.ts'));
      const args = ['plugins/demo', ...(command === 'add-target' ? ['claude'] : [])];
      const before = files(root);
      const main = await compare(entry, command, args, () => root);
      expect(main).toMatchObject({
        ...failure(
          entry,
          command,
          'Could not locate a `targets: [...]` array literal in aipm.config.ts. Dynamically-computed targets are not supported by the lexical envelope reader.',
        ),
        files: before,
        configs: Buffer.alloc(0),
      });
    },
  );

  it('keeps stdout and evaluation order when a repo config depends on the scaffold destination', async () => {
    function prepare() {
      const root = emptyFixture('destination-config-' + entry);
      tracedConfig(
        root,
        'aipm.repo.ts',
        "import { existsSync } from 'node:fs';\n" +
          'const created = existsSync(' +
          JSON.stringify(path.join(root, 'plugins/demo/aipm.config.ts')) +
          ');\n' +
          "console.log(created ? 'destination exists' : 'destination absent');\n" +
          "export default { pluginsRoot: created ? 'extensions' : 'plugins' };",
      );
      return root;
    }
    const scaffolded = await compare(entry, 'scaffold', ['demo'], prepare);
    expect(scaffolded.code).toBe(0);
    expect(scaffolded.stdout).toStrictEqual(
      Buffer.from('destination absent\n' + (entry === 'cli' ? 'Created plugins/demo.\n' : '')),
    );
    expect(scaffolded.configs).toStrictEqual(Buffer.from('aipm.repo.ts\n'));
    const built = await compare(entry, 'build', ['./plugins/demo'], async () => {
      const root = prepare();
      expect((await observe(baseline, entry, root, 'scaffold', ['demo'])).code).toBe(0);
      return root;
    });
    expect(built.code).toBe(0);
    const count = entry === 'cli' ? 3 : 2;
    expect(built.configs).toStrictEqual(Buffer.from('aipm.repo.ts\n'.repeat(count)));
    expect(built.stdout).toStrictEqual(
      Buffer.from(
        'destination exists\n'.repeat(count) +
          (entry === 'cli' ? 'Built 1 plugin(s), 3 artifact(s).\nOK — no findings.\n' : ''),
      ),
    );
  });
});

it('keeps a config import error containing a missing-path diagnostic', async () => {
  function prepare() {
    const root = emptyFixture('config-import-diagnostic');
    git(root, 'init', '--quiet');
    plugin(root, 'demo');
    plugin(root, 'plugins/demo');
    write(
      root,
      'demo/aipm.config.ts',
      'throw new Error(' +
        JSON.stringify(
          "Cannot import plugin settings\naipm: build failed: Path 'demo' does not exist.\nDetails follow.",
        ) +
        ');',
    );
    return root;
  }
  const actual = await compare('cli', 'build', ['demo'], prepare, { selected: 'plugins/demo' });
  expect(actual).toMatchObject(
    failure(
      'cli',
      'build',
      'Failed to import aipm.config.ts: Cannot import plugin settings\n' +
        "aipm: build failed: Path 'demo' does not exist.\nDetails follow.",
    ),
  );
});

it('requires the original core rejection fields to recognize a missing plugin', async () => {
  const root = emptyFixture('missing-plugin-rejection');
  const missing = await observe(baseline, 'core', root, 'check-support', ['demo']);
  const message = 'Plugin directory does not exist: demo';
  expect(comparableResult(missing, 'core', 'check-support')).toStrictEqual({
    ...missing,
    ...failure('core', 'check-support', message),
  });
  expect(isPluginNotFound(missing, 'core', 'check-support', message)).toBe(true);
  for (const fields of [{ code: 'ERR_IMPORT' }, { cause: 'config import failed' }]) {
    const wrapped = {
      ...missing,
      publicResult: { error: { name: 'Error', message, ...fields } },
    };
    expect(isPluginNotFound(wrapped, 'core', 'check-support', message)).toBe(false);
  }
});

it('classifies the command diagnostic while comparing all stderr bytes', async () => {
  function prepare() {
    const root = emptyFixture('lookup-stderr');
    git(root, 'init', '--quiet');
    plugin(root, 'plugins/demo');
    fs.mkdirSync(path.join(root, 'docs'));
    write(root, 'docs/startup.cjs', "process.stderr.write('host startup\\n');\n");
    return root;
  }
  const nodeArgs = ['--require', './startup.cjs'];
  const main = await captureRun(
    baseline,
    'cli',
    prepare(),
    'build',
    ['demo'],
    {},
    'docs',
    undefined,
    nodeArgs,
  );
  expect(main.stderr).toEqual(
    Buffer.from("host startup\naipm: build failed: Path 'demo' does not exist.\n"),
  );
  expect(isPluginNotFound(main, 'cli', 'build', "Path 'demo' does not exist.")).toBe(true);
  const result = await compare('cli', 'build', ['demo'], prepare, {
    cwd: 'docs',
    selected: 'plugins/demo',
    nodeArgs,
  });
  expect(result).toMatchObject({
    code: 0,
    ...streams('Built 1 plugin(s), 2 artifact(s).\nOK — no findings.\n', 'host startup\n'),
  });
});

it('recognizes the missing diagnostic for a plugin name containing a newline', async () => {
  function prepare() {
    const root = emptyFixture('newline-plugin-name');
    git(root, 'init', '--quiet');
    plugin(root, 'plugins/de\nmo');
    fs.mkdirSync(path.join(root, 'docs'));
    return root;
  }
  const main = await captureRun(
    baseline,
    'cli',
    prepare(),
    'check-support',
    ['de\nmo'],
    {},
    'docs',
  );
  const root = prepare();
  const message = 'Plugin directory does not exist: ' + path.join(root, 'docs/plugins/de\nmo');
  expect(main).toMatchObject(failure('cli', 'check-support', message));
  expect(isPluginNotFound(main, 'cli', 'check-support', message)).toBe(true);
  const result = await compare('cli', 'check-support', ['de\nmo'], prepare, {
    cwd: 'docs',
    selected: 'plugins/de\nmo',
  });
  expect(result).toMatchObject(demoSupport('cli', '', 'de\nmo'));
});

it.each([
  ['--experimental-vm-modules', ['--experimental-vm-modules'], {}, 'vm-plugins'],
  ['--conditions=probe', ['--conditions=probe'], {}, 'default-plugins'],
  ['NODE_OPTIONS', [], { NODE_OPTIONS: '--experimental-vm-modules' }, 'vm-plugins'],
] as const)('builds the selected plugin under %s', async (_label, nodeArgs, env, pluginsRoot) => {
  function prepare() {
    const root = emptyFixture('vm-module-layout');
    git(root, 'init', '--quiet');
    plugin(root, 'vm-plugins/demo');
    plugin(root, 'default-plugins/demo');
    write(root, 'default-plugins/demo/GEMINI.md', '# Default\n');
    fs.mkdirSync(path.join(root, 'docs'));
    write(
      root,
      'aipm.repo.ts',
      "import { createRequire } from 'node:module';\n" +
        "const { SourceTextModule } = createRequire(import.meta.url)('node:vm');\n" +
        "export default { pluginsRoot: SourceTextModule ? 'vm-plugins' : 'default-plugins' };",
    );
    return root;
  }
  for (const capture of [observe, captureRun]) {
    const observed = await compare('cli', 'build', ['demo'], prepare, {
      cwd: 'docs',
      selected: pluginsRoot + '/demo',
      nodeArgs: [...nodeArgs],
      env,
      capture,
    });
    expect(observed).toMatchObject({
      code: 0,
      ...streams('Built 1 plugin(s), 2 artifact(s).\nOK — no findings.\n'),
      configs: Buffer.alloc(0),
    });
    expect(observed.files['dist/gemini/demo/GEMINI.md']).toStrictEqual({
      type: 'file',
      bytes: Buffer.from(pluginsRoot === 'vm-plugins' ? '# Demo\n' : '# Default\n'),
    });
  }
});

it('uses the core check-support operation selected by an import hook', async () => {
  function prepare() {
    const root = emptyFixture('redirected-core');
    plugin(root, 'plugins/demo');
    write(
      root,
      'core.mjs',
      `
      export function checkSupport(dir) {
        if (dir !== process.cwd() + '/plugins/demo' || this !== undefined) {
          throw new Error('Unexpected check-support call');
        }
        return { plugin: 'redirected-demo', declared: ['gemini'], missingArtifacts: [], suggestions: [] };
      }
      export const applyRuleSeverityOverrides = null, init = null, lint = null, listTargets = null,
        migrate = null, refreshScaffold = null, registeredRuleIds = null, scaffold = null,
        unknownRuleOverrideDiagnostics = null, validate = null, build = null, addTarget = null;
    `,
    );
    write(
      root,
      'redirect.mjs',
      `
      import { registerHooks } from 'node:module';
      registerHooks({
        resolve(specifier, context, nextResolve) {
          if (specifier === '@ai-plugin-marketplace/core' && context.conditions.includes('import')) {
            return { url: new URL('./core.mjs', import.meta.url).href, shortCircuit: true };
          }
          return nextResolve(specifier, context);
        },
      });
    `,
    );
    return root;
  }

  const result = await compare('cli', 'check-support', ['./plugins/demo'], prepare, {
    nodeArgs: ['--import', './redirect.mjs'],
  });
  expect(result).toMatchObject({ code: 0, ...streams('redirected-demo: declared [gemini]\n') });
});

it('uses the bundled core for explicit check-support', async () => {
  const capture: typeof observe = async (revision, _entry, root, command, args) => {
    const require = createRequire(import.meta.url);
    const fromVitest = createRequire(require.resolve('vitest/package.json'));
    const fromVite = createRequire(fromVitest.resolve('vite/package.json'));
    const esbuild = path.join(
      path.dirname(fromVite.resolve('esbuild/package.json')),
      'bin/esbuild',
    );
    const bundle = root + '-bundle';
    const binary = path.join(bundle, 'aipm.mjs');
    fs.mkdirSync(bundle);
    try {
      const core = path.join(revision, 'packages/core');
      fs.symlinkSync(path.join(core, 'node_modules'), path.join(bundle, 'node_modules'));
      execFileSync(esbuild, [
        path.join(revision, 'packages/cli/dist/bin.js'),
        '--bundle',
        '--platform=node',
        '--format=esm',
        '--packages=external',
        '--alias:@ai-plugin-marketplace/core=' + path.join(core, 'dist/index.js'),
        '--outfile=' + binary,
        '--log-level=error',
      ]);
      return {
        ...(await runScript([binary, command, ...args], root, {})),
        files: files(root),
        temporaryFiles: temporaryFiles(root),
        configs: Buffer.alloc(0),
        publicResult: undefined,
      };
    } finally {
      removeFixture(bundle);
    }
  };
  function prepare() {
    const root = emptyFixture('bundled-core');
    plugin(root, 'plugins/demo');
    return root;
  }
  const observed = await compare('cli', 'check-support', ['./plugins/demo'], prepare, { capture });
  expect(observed).toMatchObject(demoSupport('cli'));
});

it.each(['check-support', 'build'] as const)(
  'uses the %s operation selected by hooks registered in the run host',
  async (command) => {
    function prepare() {
      const root = emptyFixture('host-core-hook');
      plugin(root, 'plugins/demo');
      write(
        root,
        'core.mjs',
        `
      export function checkSupport(dir) {
        if (dir !== process.cwd() + '/plugins/demo' || arguments.length !== 1) {
          throw new Error('Unexpected check-support call');
        }
        return { plugin: 'host-demo', declared: ['gemini'], missingArtifacts: [], suggestions: [] };
      }
      export function build(target, options) {
        if (target !== 'demo' || JSON.stringify(Reflect.ownKeys(options)) !== '["forceDowngrade"]') {
          throw new Error('Unexpected build call');
        }
        return [{ artifacts: [] }];
      }
      export function validate(target, options) {
        if (target !== 'demo' || JSON.stringify(Reflect.ownKeys(options)) !== '["skipPublishedSurfaceBoundary"]') {
          throw new Error('Unexpected validate call');
        }
        return { passed: true, findings: [] };
      }
      export const applyRuleSeverityOverrides = null, init = null, lint = null, listTargets = null,
        migrate = null, refreshScaffold = null, registeredRuleIds = null, scaffold = null,
        unknownRuleOverrideDiagnostics = null, addTarget = null;
    `,
      );
      return root;
    }
    const capture: typeof observe = async (revision, _entry, root, command, args) => {
      const cli = pathToFileURL(path.join(revision, 'packages/cli/dist/index.js')).href;
      const code = `
      import { registerHooks } from 'node:module';
      registerHooks({
        resolve(specifier, context, nextResolve) {
          if (specifier === '@ai-plugin-marketplace/core') {
            return { url: new URL('./core.mjs', import.meta.url).href, shortCircuit: true };
          }
          if (specifier === '@ai-plugin-marketplace/core/package.json') {
            throw new Error('Unexpected core package lookup');
          }
          return nextResolve(specifier, context);
        },
      });
      const { run } = await import(${JSON.stringify(cli)});
      process.exitCode = await run(process.argv.slice(2));
    `;
      const { report: _report, ...child } = await runFixtureScript(
        code,
        path.join(root, 'host.mjs'),
        [command, ...args],
        root,
        {},
      );
      return {
        ...child,
        files: files(root),
        temporaryFiles: temporaryFiles(root),
        configs: Buffer.alloc(0),
        publicResult: undefined,
      };
    };
    const observed = await compare('cli', command, ['demo'], prepare, { capture });
    const stdout =
      command === 'build'
        ? 'Built 1 plugin(s), 0 artifact(s).\nOK — no findings.\n'
        : 'host-demo: declared [gemini]\n';
    expect(observed).toMatchObject({ code: 0, ...streams(stdout) });
  },
);

it('builds a name using the host’s initialized NODE_PATH', async () => {
  function prepare() {
    const root = emptyFixture('host-node-path');
    git(root, 'init', '--quiet');
    fs.mkdirSync(path.join(root, 'docs'));
    plugin(root, 'plugins/demo');
    write(
      root,
      'modules/marketplace-layout/index.cjs',
      "module.exports = { pluginsRoot: 'plugins' };",
    );
    write(root, 'modules/marketplace-layout/package.json', '{"main":"index.cjs"}');
    write(
      root,
      'aipm.repo.ts',
      "import { createRequire } from 'node:module';\n" +
        "export default createRequire(import.meta.url)('marketplace-layout');\n",
    );
    return root;
  }
  async function capture(revision: string, arg: string) {
    const root = prepare();
    const cli = pathToFileURL(path.join(revision, 'packages/cli/dist/index.js')).href;
    const code = `
      import { Module } from 'node:module';
      process.env.NODE_PATH = ${JSON.stringify(path.join(root, 'modules'))};
      Module._initPaths();
      delete process.env.NODE_PATH;
      const { run } = await import(${JSON.stringify(cli)});
      process.exitCode = await run(['build', process.argv[2]]);
    `;
    const { report: _report, ...child } = await runFixtureScript(
      code,
      path.join(root, 'host.mjs'),
      [arg],
      path.join(root, 'docs'),
      { TMPDIR: captureTemp(root) },
    );
    return { ...child, files: files(root), temporaryFiles: temporaryFiles(root) };
  }
  const explicit = await capture(baseline, '../plugins/demo');
  expect(explicit).toMatchObject({
    code: 0,
    ...streams('Built 1 plugin(s), 2 artifact(s).\nOK — no findings.\n'),
  });
  expect(explicit.files['dist/gemini/demo/GEMINI.md']).toStrictEqual({
    type: 'file',
    bytes: Buffer.from('# Demo\n'),
  });
  expect(await capture(candidate, 'demo')).toStrictEqual(explicit);
});

it('captures marketplace registration from inside the plugin directory', async () => {
  const registry = '.claude-plugin/marketplace.json';
  function prepare() {
    const root = emptyFixture('add-target-plugin-cwd');
    git(root, 'init', '--quiet');
    plugin(root, 'plugins/demo');
    write(root, 'plugins/demo/startup.mjs', "console.log('registering demo');");
    return root;
  }
  const opts = { cwd: 'plugins/demo', nodeArgs: ['--import', './startup.mjs'] };
  const binary = await compare('cli', 'add-target', ['.', 'claude'], prepare, opts);
  const exported = await compare('cli', 'add-target', ['.', 'claude'], prepare, {
    ...opts,
    capture: captureRun,
  });
  expect(exported).toStrictEqual(binary);
  expect(exported).toMatchObject({
    code: 0,
    ...streams("registering demo\nAdded 'claude' to .: .claude-plugin/plugin.json.\n"),
  });
  expect(exported.files[registry]).toStrictEqual({
    type: 'file',
    bytes: Buffer.from(
      '{\n  "plugins": [\n    {\n      "name": "demo",\n      "source": "./plugins/demo"\n    }\n  ]\n}\n',
    ),
  });
});

it('captures config evaluation, environment and Node options through the run export', async () => {
  function prepare() {
    const root = emptyFixture('run-export-config-trace');
    tracedConfig(
      root,
      'aipm.repo.ts',
      "console.log(process.env.AIPM_TEST_MARKETPLACE, process.execArgv.join(' '));\n" +
        "export default { pluginsRoot: 'extensions' };",
    );
    return root;
  }
  const opts = {
    env: { AIPM_TEST_MARKETPLACE: 'market' },
    nodeArgs: ['--experimental-vm-modules'],
  };
  const binary = await compare('cli', 'scaffold', ['demo'], prepare, opts);
  const exported = await compare('cli', 'scaffold', ['demo'], prepare, {
    ...opts,
    capture: captureRun,
  });
  expect(exported).toStrictEqual(binary);
  expect(exported).toMatchObject({
    code: 0,
    ...streams('market --experimental-vm-modules\nCreated plugins/demo.\n'),
    configs: Buffer.from('aipm.repo.ts\n'),
  });
});

it('looks up a plugin with the module hook registered by --import', async () => {
  function prepare() {
    const root = emptyFixture('build-import');
    git(root, 'init', '--quiet');
    write(
      root,
      'aipm.repo.ts',
      "import { createRequire } from 'node:module';\n" +
        "export default createRequire(import.meta.url)('marketplace-layout');\n",
    );
    plugin(root, 'extensions/demo');
    write(root, 'layout.cjs', "module.exports = { pluginsRoot: 'extensions' };");
    write(
      root,
      'startup.mjs',
      `
      import { registerHooks } from 'node:module';
      import { fileURLToPath } from 'node:url';
      registerHooks({
        resolve(specifier, context, nextResolve) {
          return nextResolve(
            specifier === 'marketplace-layout' ? fileURLToPath(new URL('./layout.cjs', import.meta.url)) : specifier,
            context,
          );
        },
      });
      process.stdout.write('host startup\\n');
    `,
    );
    return root;
  }
  for (const capture of [observe, captureRun]) {
    const observed = await compare('cli', 'build', ['demo'], prepare, {
      nodeArgs: ['--import', './startup.mjs'],
      selected: 'extensions/demo',
      capture,
    });
    expect(observed).toMatchObject({
      code: 0,
      ...streams('host startup\nBuilt 1 plugin(s), 2 artifact(s).\nOK — no findings.\n'),
      configs: Buffer.alloc(0),
    });
    expect(observed.files['dist/gemini/demo/GEMINI.md']).toStrictEqual({
      type: 'file',
      bytes: Buffer.from('# Demo\n'),
    });
  }
});

it.each(['--loader', '--experimental-loader'] as const)(
  'runs %s startup code once on a missing plugin',
  async (flag) => {
    function prepare() {
      const root = emptyFixture('lookup-' + flag.slice(2));
      git(root, 'init', '--quiet');
      write(root, 'aipm.repo.ts', "export default { pluginsRoot: 'extensions' };");
      write(
        root,
        'startup loader.mjs',
        "import { appendFileSync } from 'node:fs';\n" +
          "appendFileSync(new URL('./start.log', import.meta.url), 'loader started\\n');\n",
      );
      return root;
    }
    const root = prepare();
    const loader = pathToFileURL(path.join(root, 'startup loader.mjs')).href;
    const observed = await compare('cli', 'build', ['demo'], prepare, {
      nodeArgs: [
        '--disable-warning=ExperimentalWarning',
        ...(flag === '--loader' ? [flag, loader] : []),
      ],
      env:
        flag === '--experimental-loader'
          ? { NODE_OPTIONS: '--experimental_loader ' + JSON.stringify(loader) }
          : {},
    });
    expect(observed).toMatchObject({
      code: 1,
      ...streams('', "aipm: build failed: Path 'demo' does not exist.\n"),
    });
    expect(observed.files['start.log']).toStrictEqual({
      type: 'file',
      bytes: Buffer.from('loader started\n'),
    });
  },
);

it('compares inherited error codes from compiled config failures', async () => {
  function capture(code: string) {
    const root = emptyFixture('inherited-error-code');
    write(
      root,
      'aipm.repo.ts',
      `
      class LayoutError extends Error {
        get code() { return ${JSON.stringify(code)}; }
      }
      throw new LayoutError('Invalid layout');
    `,
    );
    return observe(baseline, 'core', root, 'build', ['.']);
  }
  const main = comparableResult(await capture('ERR_LAYOUT'), 'core', 'build');
  expect(main.publicResult).toStrictEqual({
    error: {
      name: 'ConfigLoadError',
      message: 'Failed to import aipm.repo.ts: Invalid layout',
      cause: { name: 'Error', message: 'Invalid layout', code: 'ERR_LAYOUT' },
    },
  });
  const changed = comparableResult(await capture('ERR_CONFIG'), 'core', 'build');
  expect(changed.publicResult).not.toStrictEqual(main.publicResult);
});

it('compares error fields and causes independently of stack formatting', () => {
  const report = {
    error: {
      name: 'Error',
      message: 'Could not build demo',
      code: 'ERR_BUILD',
      stack: 'base build stack',
      cause: {
        name: 'TypeError',
        message: 'Invalid target\n    at aipm.config.ts',
        code: 'ERR_TARGET',
        stack: 'base cause stack',
        cause: 'claude',
      },
    },
  };
  const captured: Observation = {
    code: 1,
    ...streams('', 'build failed\n'),
    files: {},
    temporaryFiles: {},
    configs: Buffer.alloc(0),
    publicResult: report,
  };
  const actual = { ...captured, publicResult: structuredClone(report) };
  actual.publicResult.error.stack = 'candidate build stack';
  actual.publicResult.error.cause.stack = 'candidate cause stack';
  expect(comparableResult(actual, 'core', 'build')).toStrictEqual({
    ...captured,
    publicResult: {
      error: {
        name: 'Error',
        message: 'Could not build demo',
        code: 'ERR_BUILD',
        cause: {
          name: 'TypeError',
          message: 'Invalid target\n    at aipm.config.ts',
          code: 'ERR_TARGET',
          cause: 'claude',
        },
      },
    },
  });
  expect(comparableResult(actual, 'core', 'build')).toStrictEqual(
    comparableResult(captured, 'core', 'build'),
  );
  expect(actual.publicResult.error.cause.stack).toBe('candidate cause stack');
  actual.publicResult.error.cause.code = 'ERR_CONFIG';
  expect(comparableResult(actual, 'core', 'build')).not.toStrictEqual(
    comparableResult(captured, 'core', 'build'),
  );
});

it('checks an explicit parent directory without putting the staging copy inside it', async () => {
  function prepare() {
    const root = emptyFixture('explicit-add-target-parent');
    plugin(root, 'market/plugins/demo');
    return root;
  }
  const root = prepare();
  const result = await compare('cli', 'add-target', ['..', 'claude'], prepare, { cwd: 'market' });
  expect(result).toMatchObject(
    failure(
      'cli',
      'add-target',
      "Cannot add target 'claude': no aipm.config.ts found at " +
        path.join(root, 'aipm.config.ts') +
        '. Create one declaring the support envelope first.',
    ),
  );
  expect(result.files).toStrictEqual(files(root));
  expect(result.temporaryFiles['test-tmp']).toMatchObject({ type: 'directory' });
  expect(Object.keys(result.temporaryFiles).filter((name) => name.startsWith('test-tmp/'))).toEqual(
    [],
  );
});

it('adds a target in the checkout where the compiled run was called', async () => {
  function prepare() {
    const root = emptyFixture('add-target-invocation-directory');
    for (const dir of ['one', 'two']) {
      plugin(root, dir + '/plugins/demo');
      fs.mkdirSync(path.join(root, dir, 'docs'));
      git(path.join(root, dir), 'init', '--quiet');
    }
    return root;
  }
  const root = prepare();
  const cwd = 'one/docs';
  const selected = 'one/plugins/demo';
  const manifest = '.claude-plugin/plugin.json';
  const args = ['demo', 'claude'];
  const binary = await compare('cli', 'add-target', args, prepare, { cwd, selected });
  const observed = await compare('cli', 'add-target', args, prepare, {
    cwd,
    selected,
    capture: captureRun,
  });
  expect(observed).toStrictEqual(binary);
  expect(observed).toMatchObject({
    code: 0,
    ...streams("Added 'claude' to " + path.join(root, selected) + ': ' + manifest + '.\n'),
  });
  expect(observed.files[selected + '/' + manifest]).toStrictEqual({
    type: 'file',
    bytes: Buffer.from(
      '{\n  "schemaVersion": "0.1.0",\n  "name": "demo",\n  "version": "0.0.1"\n}\n',
    ),
  });
  expect(observed.files['two/plugins/demo/' + manifest]).toBeUndefined();
});

it('reports a missing explicit build path in the compiled run export', async () => {
  function prepare() {
    return emptyFixture('build-invocation-path');
  }
  const args = ['./late'];
  const binary = await compare('cli', 'build', args, prepare);
  const observed = await compare('cli', 'build', args, prepare, {
    capture: captureRun,
  });
  const expected = failure('cli', 'build', "Path './late' does not exist.");
  expect(binary).toMatchObject(expected);
  expect(observed).toMatchObject(expected);
  expect(observed).toStrictEqual(binary);
});

it('captures elapsed time in the compiled build export', async () => {
  function prepare() {
    const root = emptyFixture('build-elapsed');
    write(
      root,
      'plugins/demo/aipm.config.ts',
      "console.log(Object.hasOwn(performance, 'now'));\n" +
        "export default { version: '0.0.1', targets: ['codex'] };",
    );
    return root;
  }
  const root = prepare();
  const observed = await compare('core', 'build', ['./plugins/demo'], prepare);
  expect(observed.code).toBe(0);
  expect(observed.stdout).toStrictEqual(Buffer.from('false\nfalse\n'));
  expect(observed.stderr).toStrictEqual(Buffer.alloc(0));
  expect(observed).toMatchObject({
    publicResult: {
      result: [
        {
          plugin: 'demo',
          pluginDir: path.join(root, 'plugins/demo'),
          artifacts: [],
          durationMs: expect.any(Number) as number,
        },
      ],
    },
  });
});

it.each(entryPoints)('reads the updated envelope after awaiting add-target (%s)', async (entry) => {
  const selected = 'extensions/demo';
  function prepare() {
    const root = emptyFixture('awaited-add-target-' + entry);
    git(root, 'init', '--quiet');
    write(root, 'aipm.repo.ts', "export default { pluginsRoot: 'extensions' };");
    plugin(root, selected);
    fs.mkdirSync(path.join(root, 'docs'));
    return root;
  }
  const root = prepare();
  const cwd = 'docs';
  const capture: typeof observe = async (revision, entryPoint, root, _command, args, _env, cwd) => {
    const cli = pathToFileURL(path.join(revision, 'packages/cli/dist/index.js')).href;
    const core = pathToFileURL(path.join(revision, 'packages/core/dist/index.js')).href;
    const code = `
      import { writeFileSync } from 'node:fs';
      import { serialize } from 'node:v8';
      import { run } from ${JSON.stringify(cli)};
      import { addTarget, checkSupport } from ${JSON.stringify(core)};
      const errorFields = ${errorFields.toString()};
      try {
        const result = await ${
          entryPoint === 'cli'
            ? 'run(' + JSON.stringify(['add-target', ...args]) + ')'
            : 'addTarget(...' + JSON.stringify(args) + ')'
        };
        if (typeof result === 'number') process.exitCode = result;
        if (process.exitCode !== 1) {
          const support = await checkSupport(${JSON.stringify(path.join(root, selected))});
          writeFileSync(3, serialize({ result: { addTarget: result, checkSupport: support } }));
        }
      } catch (error) {
        writeFileSync(3, serialize({ error: errorFields(error) }));
        process.exitCode = 1;
      }
    `;
    const { report, ...child } = await runFixtureScript(
      code,
      root + '-invoke.mjs',
      [],
      path.join(root, cwd),
      { TMPDIR: captureTemp(root) },
    );
    return {
      ...child,
      publicResult: report.length === 0 ? undefined : (deserialize(report) as unknown),
      files: files(root),
      temporaryFiles: temporaryFiles(root),
      configs: Buffer.alloc(0),
    };
  };
  const actual = await compare(entry, 'add-target', ['demo', 'claude'], prepare, {
    cwd,
    selected,
    capture,
  });
  expect(actual).toMatchObject({
    code: 0,
    ...streams(
      entry === 'cli'
        ? "Added 'claude' to " + path.join(root, selected) + ': .claude-plugin/plugin.json.\n'
        : '',
    ),
  });
  expect(actual.publicResult).toStrictEqual({
    result: {
      addTarget:
        entry === 'cli'
          ? 0
          : {
              target: 'claude',
              status: 'added',
              written: ['.claude-plugin/plugin.json'],
              preserved: [],
            },
      checkSupport: {
        plugin: 'demo',
        declared: ['claude', 'gemini'],
        missingArtifacts: [],
        suggestions: [
          { target: 'codex', wouldNeed: ['.codex-plugin/plugin.json'] },
          { target: 'cursor', wouldNeed: ['.cursor-plugin/plugin.json'] },
          { target: 'kiro', wouldNeed: ['plugin.json'] },
          { target: 'open-plugins', wouldNeed: ['plugin.json'] },
          { target: 'vercel', wouldNeed: ['skills/<skill-name>/SKILL.md'] },
        ],
      },
    },
  });
});

it('loads the current CommonJS layout without retaining lookup caches', async () => {
  function prepare() {
    const root = emptyFixture('lookup-import-cache');
    git(root, 'init', '--quiet');
    fs.mkdirSync(path.join(root, 'docs'));
    write(
      root,
      'aipm.repo.ts',
      "import { createRequire } from 'node:module';\n" +
        "export default createRequire(import.meta.url)('./layout.cjs');\n",
    );
    write(root, 'layout.cjs', "module.exports = { pluginsRoot: 'first' };\n");
    plugin(root, 'first/demo');
    plugin(root, 'second/demo');
    return root;
  }
  async function capture(revision: string, first: string, second: string) {
    const root = prepare();
    const core = pathToFileURL(path.join(revision, 'packages/core/dist/index.js')).href;
    const layout = path.join(root, 'layout.cjs');
    const code = `
      import assert from 'node:assert/strict';
      import { writeFileSync } from 'node:fs';
      import { Module, createRequire, registerHooks } from 'node:module';
      import { addTarget, build, checkSupport } from ${JSON.stringify(core)};
      const layout = ${JSON.stringify(layout)};
      const require = createRequire(import.meta.url);
      const snapshot = () => ({
        modules: Object.entries(require.cache),
        resolutions: Object.entries(Module._pathCache),
        globals: Reflect.ownKeys(globalThis),
        env: { ...process.env },
      });
      const before = snapshot();
      try {
        const { plugin, declared } = await checkSupport(${JSON.stringify(first)});
        const after = snapshot();
        for (const key of Object.keys(before)) assert.deepStrictEqual(after[key], before[key], key);
        console.log(JSON.stringify({ plugin, declared, layoutCached: Object.hasOwn(require.cache, layout) }));
      } catch (error) {
        console.log(error.message);
      }
      writeFileSync(layout, "module.exports = { pluginsRoot: 'second' };\\n");
      try {
        const result = await addTarget(${JSON.stringify(second)}, 'claude');
        console.log(result.status);
        let transformerLoads = 0;
        const hook = registerHooks({
          resolve(specifier, context, nextResolve) {
            if (specifier === '../dist/babel.cjs') transformerLoads++;
            return nextResolve(specifier, context);
          },
        });
        try {
          await build('../second/demo');
        } finally {
          hook.deregister();
        }
        console.log('transformer loads: ' + transformerLoads);
      } catch (error) {
        console.log(error.message);
        process.exitCode = 1;
      }
    `;
    const { report: _report, ...child } = await runFixtureScript(
      code,
      root + '-invoke.mjs',
      [],
      path.join(root, 'docs'),
      { TMPDIR: captureTemp(root) },
    );
    return { ...child, files: files(root) };
  }
  const root = prepare();
  const main = await capture(baseline, 'demo', 'demo');
  expect(main).toMatchObject({
    code: 1,
    ...streams('Plugin directory does not exist: demo\nPlugin directory does not exist: demo\n'),
  });
  const actual = await capture(candidate, 'demo', 'demo');
  const explicit = await capture(
    baseline,
    path.join(root, 'first/demo'),
    path.join(root, 'second/demo'),
  );
  expect(actual.stdout.toString()).toBe(explicit.stdout.toString());
  expect(actual).toStrictEqual(explicit);
  expect(actual).toMatchObject({
    code: 0,
    ...streams(
      '{"plugin":"demo","declared":["gemini"],"layoutCached":false}\nadded\ntransformer loads: 1\n',
    ),
  });
  expect(actual.files['first/demo/.claude-plugin/plugin.json']).toBeUndefined();
  expect(actual.files['second/demo/.claude-plugin/plugin.json']).toStrictEqual({
    type: 'file',
    bytes: Buffer.from(
      '{\n  "schemaVersion": "0.1.0",\n  "name": "demo",\n  "version": "0.0.1"\n}\n',
    ),
  });
});

it.each(['build', 'check-support'] as const)('uses native module URLs for %s', async (command) => {
  function prepare() {
    const root = emptyFixture('native-url-' + command);
    git(root, 'init', '--quiet');
    fs.mkdirSync(path.join(root, 'docs'));
    write(
      root,
      'layout.mjs',
      `
      export const pluginsRoot = await Promise.resolve(new URL(import.meta.url).search ? 'other' : 'extensions');
      export const distDir = pluginsRoot + '-dist';
    `,
    );
    write(
      root,
      'aipm.repo.ts',
      `
      export default await import('./layout.mjs').then(({ pluginsRoot, distDir }) => ({ pluginsRoot, distDir }));
    `,
    );
    plugin(root, 'extensions/demo');
    plugin(root, 'other/demo');
    write(
      root,
      'other/demo/aipm.config.ts',
      "export default { version: '0.0.1', targets: ['claude'] };",
    );
    return root;
  }
  if (command === 'build') {
    const result = await compare('cli', 'build', ['.'], prepare);
    expect(result).toMatchObject({
      code: 0,
      ...streams('Built 1 plugin(s), 2 artifact(s).\nOK — no findings.\n'),
    });
    expect(result.files['extensions-dist/gemini/demo/GEMINI.md']).toStrictEqual({
      type: 'file',
      bytes: Buffer.from('# Demo\n'),
    });
  } else {
    const result = await compare('cli', 'check-support', ['demo'], prepare, {
      cwd: 'docs',
      selected: 'extensions/demo',
    });
    expect(result).toMatchObject(demoSupport('cli'));
  }
});

it.each(['require', 'import'] as const)(
  'uses the native layout.mjs cache across awaited builds (%s)',
  async (mode) => {
    async function capture(
      revision: string,
      operations: [string, string],
      firstOperation: 'build' | 'checkSupport',
    ) {
      const root = emptyFixture('native-layout-cache-' + mode);
      const layout = path.join(root, 'layout.mjs');
      const layoutUrl = pathToFileURL(layout).href;
      const core = pathToFileURL(path.join(revision, 'packages/core/dist/index.js')).href;
      const source = (pluginsRoot: string) =>
        'export const pluginsRoot = ' +
        JSON.stringify(pluginsRoot) +
        '; export const distDir = pluginsRoot + "-dist";';
      git(root, 'init', '--quiet');
      fs.mkdirSync(path.join(root, 'docs'));
      plugin(root, 'first/demo');
      plugin(root, 'second/demo');
      write(root, 'layout.mjs', source('first'));
      write(
        root,
        'aipm.repo.ts',
        mode === 'require'
          ? `import { createRequire } from 'node:module';
          const { pluginsRoot, distDir } = createRequire(import.meta.url)('./layout.mjs');
          export default { pluginsRoot, distDir };`
          : `export default await import('./layout.mjs').then(({ pluginsRoot, distDir }) => ({ pluginsRoot, distDir }));`,
      );
      const script = `
      import { readdirSync, writeFileSync } from 'node:fs';
      import { createRequire } from 'node:module';
      import { build, checkSupport } from ${JSON.stringify(core)};
      const layout = ${JSON.stringify(layout)};
      const require = createRequire(import.meta.url);
      await ${firstOperation}(${JSON.stringify(operations[0])});
      console.log(Object.hasOwn(require.cache, layout));
      writeFileSync(layout, ${JSON.stringify(source('second'))});
      await build(${JSON.stringify(operations[1])});
      console.log(Object.hasOwn(require.cache, layout));
      console.log((await import(${JSON.stringify(layoutUrl)})).pluginsRoot);
      console.log(readdirSync('..').filter((name) => name.endsWith('-dist')).join(','));
    `;
      const { report: _report, ...child } = await runFixtureScript(
        script,
        root + '-invoke.mjs',
        [],
        path.join(root, 'docs'),
        { TMPDIR: captureTemp(root) },
      );
      return child;
    }

    const built = await capture(baseline, ['../first/demo', '../first/demo'], 'build');
    expect(built).toStrictEqual({
      code: 0,
      ...streams(
        mode === 'require'
          ? 'true\ntrue\nfirst\nfirst-dist\n'
          : 'false\nfalse\nfirst\nfirst-dist\n',
      ),
    });
    expect(await capture(candidate, ['demo', 'demo'], 'build')).toStrictEqual(built);

    // check-support reads the plugin envelope without loading the repo config.
    const supported = await capture(baseline, ['../first/demo', '../second/demo'], 'checkSupport');
    expect(supported).toStrictEqual({
      code: 0,
      ...streams(
        mode === 'require'
          ? 'false\ntrue\nsecond\nsecond-dist\n'
          : 'false\nfalse\nsecond\nsecond-dist\n',
      ),
    });
    // Name lookup imports layout.mjs before check-support reads the envelope.
    expect(await capture(candidate, ['demo', 'demo'], 'checkSupport')).toStrictEqual({
      code: 0,
      ...streams(
        mode === 'require'
          ? 'false\ntrue\nfirst\nfirst-dist\n'
          : 'false\nfalse\nfirst\nfirst-dist\n',
      ),
    });
  },
);

it('reads the rewritten layout.ts before selecting a plugin', async () => {
  const filename = 'layout.ts';
  function layout(pluginsRoot: string): string {
    const value = JSON.stringify(pluginsRoot);
    return 'export const pluginsRoot: string = ' + value + ';';
  }
  async function capture(revision: string, names: [string, string]) {
    const root = emptyFixture('rewritten-layout-ts');
    git(root, 'init', '--quiet');
    fs.mkdirSync(path.join(root, 'docs'));
    write(
      root,
      'aipm.repo.ts',
      'import { pluginsRoot } from "./' + filename + '"; export default { pluginsRoot };',
    );
    write(root, filename, layout('first'));
    plugin(root, 'first/demo');
    plugin(root, 'second/demo');
    write(
      root,
      'second/demo/aipm.config.ts',
      "export default { version: '0.0.1', targets: ['claude'] };",
    );
    const core = pathToFileURL(path.join(revision, 'packages/core/dist/index.js')).href;
    const layoutPath = path.join(root, filename);
    const code = `
        import { writeFileSync } from 'node:fs';
        import { checkSupport } from ${JSON.stringify(core)};
        const [first, second] = ${JSON.stringify(names)};
        const { declared: before } = await checkSupport(first);
        writeFileSync(${JSON.stringify(layoutPath)}, ${JSON.stringify(layout('second'))});
        const { declared: after } = await checkSupport(second);
        console.log(JSON.stringify({ before, after }));
      `;
    const { report: _report, ...child } = await runFixtureScript(
      code,
      root + '-invoke.mjs',
      [],
      path.join(root, 'docs'),
      { TMPDIR: captureTemp(root) },
    );
    return child;
  }
  const explicit = await capture(baseline, ['../first/demo', '../second/demo']);
  expect(explicit).toStrictEqual({
    code: 0,
    ...streams('{"before":["gemini"],"after":["claude"]}\n'),
  });
  expect(await capture(candidate, ['demo', 'demo'])).toStrictEqual(explicit);
});

it.each(['check-support', 'add-target'] as const)(
  'keeps explicit paths for %s with extra arguments',
  async (command) => {
    function prepare() {
      const root = emptyFixture('explicit-extra-arguments-' + command);
      git(root, 'init', '--quiet');
      plugin(root, 'plugins/demo');
      return root;
    }
    const capture: typeof observe = async (revision, _entry, root, _command, args) => {
      const core = pathToFileURL(path.join(revision, 'packages/core/dist/index.js')).href;
      const operation = command === 'check-support' ? 'checkSupport' : 'addTarget';
      const script = `
      import { writeFileSync } from 'node:fs';
      import { serialize } from 'node:v8';
      import { ${operation} } from ${JSON.stringify(core)};
      const errorFields = ${errorFields.toString()};
      try {
        writeFileSync(3, serialize({ result: await ${operation}(...process.argv.slice(2), { pluginName: 'demo' }) }));
      } catch (error) {
        writeFileSync(3, serialize({ error: errorFields(error) }));
        process.exitCode = 1;
      }
    `;
      const { report, ...child } = await runFixtureScript(
        script,
        root + '-invoke.mjs',
        args,
        root,
        {},
      );
      return {
        ...child,
        files: files(root),
        temporaryFiles: temporaryFiles(root),
        configs: Buffer.alloc(0),
        publicResult: deserialize(report) as unknown,
      };
    };
    const args = command === 'check-support' ? ['./absent'] : ['./absent', 'claude'];
    const observed = await compare('core', command, args, prepare, { capture });
    expect(comparableResult(observed, 'core', command)).toMatchObject(
      failure('core', command, 'Plugin directory does not exist: ./absent'),
    );
  },
);

it.each([
  ['proxy', './missing', [], "new Proxy({}, { get() { throw new Error('Receiver was read'); } })"],
  [
    'symbol',
    'missing',
    [],
    "{ [Symbol.for('@ai-plugin-marketplace/core/cli-plugin-lookup')]: { argument: 'demo' } }",
  ],
  ['Node conditions', 'demo', ['--conditions=probe'], '{}'],
] as const)(
  'keeps the core checkSupport diagnostic with %s',
  async (_label, arg, options, receiver) => {
    function prepare() {
      const root = emptyFixture('check-support-' + _label);
      git(root, 'init', '--quiet');
      plugin(root, 'plugins/demo');
      return root;
    }
    const capture: typeof observe = async (revision, _entry, root, _command, args) => {
      const core = pathToFileURL(path.join(revision, 'packages/core/dist/index.js')).href;
      const script = `
      import { writeFileSync } from 'node:fs';
      import { serialize } from 'node:v8';
      import { checkSupport } from ${JSON.stringify(core)};
      const report = (value) => writeFileSync(3, serialize(value));
      const errorFields = ${errorFields.toString()};
      try {
        report({ result: await checkSupport.call(${receiver}, process.argv[2]) });
      } catch (error) {
        report({ error: errorFields(error) });
        process.exitCode = 1;
      }
    `;
      const { report, ...child } = await runFixtureScript(
        script,
        root + '-invoke.mjs',
        args,
        root,
        {},
        undefined,
        [...options],
      );
      return {
        ...child,
        publicResult: deserialize(report) as unknown,
        files: files(root),
        temporaryFiles: temporaryFiles(root),
        configs: Buffer.alloc(0),
      };
    };
    const actual = await compare('core', 'check-support', [arg], prepare, {
      capture,
      nodeArgs: [...options],
      ...(options.length > 0 ? { selected: 'plugins/demo' } : {}),
    });
    expect(comparableResult(actual, 'core', 'check-support')).toStrictEqual({
      ...actual,
      ...(options.length > 0
        ? demoSupport('core')
        : failure('core', 'check-support', 'Plugin directory does not exist: ' + arg)),
    });
  },
);

it('keeps the own keys of compiled core functions', async () => {
  const capture: typeof observe = async (revision, _entry, root) => {
    const core = pathToFileURL(path.join(revision, 'packages/core/dist/index.js')).href;
    const code = `
      import * as core from ${JSON.stringify(core)};
      for (const [name, value] of Object.entries(core)) {
        if (name !== 'resolveMissingPlugin' && name !== 'buildAndValidate') console.log(name + ': ' + Reflect.ownKeys(value).map(String).join(', '));
      }
    `;
    return {
      ...(await runScript(['--input-type=module', '--eval', code], root, {})),
      publicResult: undefined,
      files: files(root),
      temporaryFiles: temporaryFiles(root),
      configs: Buffer.alloc(0),
    };
  };
  const actual = await compare('core', 'build', [], () => emptyFixture('core-function-keys'), {
    capture,
  });
  expect(actual).toMatchObject({
    code: 0,
    ...streams(
      [
        'addTarget: length, name, prototype',
        'applyRuleSeverityOverrides: length, name, prototype',
        'build: length, name, prototype',
        'checkSupport: length, name, prototype',
        'defineConfig: length, name, prototype',
        'defineRepoConfig: length, name, prototype',
        'defineWorkspace: length, name, prototype',
        'init: length, name, prototype',
        'lint: length, name',
        'listTargets: length, name, prototype',
        'migrate: length, name, prototype',
        'refreshScaffold: length, name, prototype',
        'registeredRuleIds: length, name, prototype',
        'scaffold: length, name',
        'unknownRuleOverrideDiagnostics: length, name, prototype',
        'validate: length, name, prototype',
        '',
      ].join('\n'),
    ),
  });
});

it.each(entryPoints)(
  'ignores extra arguments to the compiled checkSupport export (%s)',
  async (entry) => {
    function prepare() {
      const root = emptyFixture('extra-arguments-' + entry);
      plugin(root, 'plugins/demo');
      return root;
    }
    const capture: typeof observe = async (revision, entryPoint, root) => {
      const core = pathToFileURL(path.join(revision, 'packages/core/dist/index.js')).href;
      const probe = path.join(root, 'extra-arguments.mjs');
      fs.writeFileSync(
        probe,
        `
      const { checkSupport } = await import(process.env.AIPM_TEST_CORE);
      const report = await checkSupport('./plugins/demo',
        Symbol.for('@ai-plugin-marketplace/core/cli-plugin-lookup'), null);
      console.log(JSON.stringify(report.declared));
    `,
      );
      try {
        const argv =
          entryPoint === 'cli'
            ? [
                '--import',
                probe,
                path.join(revision, 'packages/cli/dist/bin.js'),
                'check-support',
                './plugins/demo',
              ]
            : [probe];
        return {
          ...(await runScript(argv, root, { AIPM_TEST_CORE: core })),
          publicResult: undefined,
          files: files(root),
          temporaryFiles: temporaryFiles(root),
          configs: Buffer.alloc(0),
        };
      } finally {
        fs.unlinkSync(probe);
      }
    };
    const observed = await compare(entry, 'check-support', ['./plugins/demo'], prepare, {
      capture,
    });
    expect(observed).toMatchObject({
      code: 0,
      ...streams(
        entry === 'cli' ? demoSupport('cli', '["gemini"]\n').stdout.toString() : '["gemini"]\n',
      ),
    });
  },
);

it('lets a CommonJS consumer require an ES module that re-exports the compiled run', async () => {
  const capture: typeof observe = async (revision, _entry, root) => {
    const consumer = root + '-consumer';
    write(consumer, 'host.mjs', "export { run } from '@ai-plugin-marketplace/cli';\n");
    fs.mkdirSync(path.join(consumer, 'node_modules/@ai-plugin-marketplace'), { recursive: true });
    fs.symlinkSync(
      path.join(revision, 'packages/cli'),
      path.join(consumer, 'node_modules/@ai-plugin-marketplace/cli'),
    );
    try {
      const code = "process.stdout.write(typeof require(process.argv[1]).run + '\\n');";
      return {
        ...(await runScript(
          ['--input-type=commonjs', '--eval', code, path.join(consumer, 'host.mjs')],
          root,
          { TMPDIR: captureTemp(root) },
        )),
        publicResult: undefined,
        files: files(root),
        temporaryFiles: temporaryFiles(root),
        configs: Buffer.alloc(0),
      };
    } finally {
      removeFixture(consumer);
    }
  };
  const expected = await compare('cli', 'check-support', [], () => emptyFixture('require-cli'), {
    capture,
  });
  expect(expected).toMatchObject({ code: 0, ...streams('function\n'), publicResult: undefined });
});

it.each(entryPoints)('keeps core dist files outside the package exports (%s)', async (entry) => {
  const capture: typeof observe = async (revision, entryPoint, root) => {
    const consumer = root + '-consumer';
    const scope = path.join(consumer, 'node_modules/@ai-plugin-marketplace');
    fs.mkdirSync(scope, { recursive: true });
    for (const pkg of ['core', 'cli']) {
      fs.symlinkSync(path.join(revision, 'packages', pkg), path.join(scope, pkg));
    }
    try {
      const probe = path.join(consumer, 'package-exports.mjs');
      fs.writeFileSync(
        probe,
        `
        import { checkSupport } from '@ai-plugin-marketplace/core';
        import { run } from '@ai-plugin-marketplace/cli';
        import metadata from '@ai-plugin-marketplace/core/package.json' with { type: 'json' };
        console.log(typeof checkSupport, typeof run);
        console.log(JSON.stringify(metadata.exports));
        for (const name of ['@ai-plugin-marketplace/core/cli-operations', '@ai-plugin-marketplace/core/_cli', '@ai-plugin-marketplace/core/dist/cli-operations.js']) {
          try {
            await import(name);
            console.log('imported', name);
          } catch (error) {
            console.log(error.code);
          }
        }
      `,
      );
      const argv =
        entryPoint === 'cli'
          ? ['--import', probe, path.join(revision, 'packages/cli/dist/bin.js'), 'list-targets']
          : [probe];
      return {
        ...(await runScript(argv, consumer, {})),
        publicResult: undefined,
        files: files(root),
        temporaryFiles: temporaryFiles(root),
        configs: Buffer.alloc(0),
      };
    } finally {
      removeFixture(consumer);
    }
  };
  const expected = await compare(
    entry,
    'check-support',
    [],
    () => emptyFixture('package-exports-' + entry),
    {
      capture,
    },
  );
  expect(expected).toMatchObject({
    code: 0,
    ...streams(
      'function function\n' +
        '{".":{"types":"./dist/core.d.ts","import":"./dist/index.js"},"./package.json":"./package.json"}\n' +
        'ERR_PACKAGE_PATH_NOT_EXPORTED\n'.repeat(3) +
        (entry === 'cli' ? 'claude\ncodex\ncursor\ngemini\nkiro\nopen-plugins\nvercel\n' : ''),
    ),
    publicResult: undefined,
  });
});

it('builds the requested base and candidate commits', () => {
  expect(baselineSha).toBe(
    git(checkout, 'rev-parse', (process.env['AIPM_PARITY_BASE'] ?? 'origin/main') + '^{commit}'),
  );
  expect(candidateSha).toBe(
    git(
      checkout,
      'rev-parse',
      (process.env['AIPM_PARITY_HEAD'] ?? process.env['AIPM_PARITY_CANDIDATE'] ?? 'HEAD') +
        '^{commit}',
    ),
  );
});

it.each([
  ['packages/cli/src/plugin-resolution.parity.test.ts', 'resolver=true\n'],
  ['packages/cli/vitest.parity.config.ts', 'resolver=true\n'],
  ['packages/cli/vitest.config.ts', 'resolver=true\n'],
  ['vitest.config.ts', 'resolver=true\n'],
  ['package.json', 'resolver=true\n'],
  ['packages/cli/package.json', 'resolver=true\n'],
  ['packages/core/src/config.ts', 'resolver=true\n'],
  ['packages/core/src/lint/rules/legacy-schema.ts', 'resolver=true\n'],
  ['packages/core/api-extractor.json', 'resolver=true\n'],
  ['packages/core/package.json', 'resolver=true\n'],
  ['packages/core/tsconfig.json', 'resolver=true\n'],
  ['pnpm-lock.yaml', 'resolver=true\n'],
  ['pnpm-workspace.yaml', 'resolver=true\n'],
  ['tsconfig.base.json', 'resolver=true\n'],
  ['nx.json', 'resolver=true\n'],
  ['.npmrc', 'resolver=true\n'],
  ['.github/workflows/ci.yml', 'resolver=true\n'],
  ['README.md', 'resolver=false\n'],
])('checks the parity job path filter for %s', (filename, expected) => {
  const workflow = fs.readFileSync(path.join(candidate, '.github/workflows/ci.yml'), 'utf8');
  const step = workflow.split('        id: paths\n')[1];
  const script = step?.match(/\n {8}run: \|\n((?: {10}.*\n)+)/)?.[1];
  assert(script !== undefined, 'Missing parity path filter step');
  const root = emptyFixture('parity-path-' + filename.replaceAll('/', '-'));
  git(root, 'init', '--quiet');
  git(root, 'config', 'user.name', 'Parity');
  git(root, 'config', 'user.email', 'parity@example.com');
  git(root, 'commit', '--quiet', '--allow-empty', '-m', 'Base');
  const base = git(root, 'rev-parse', 'HEAD');
  write(root, filename, 'Changed\n');
  git(root, 'add', '--', filename);
  git(root, 'commit', '--quiet', '-m', 'Change ' + filename);
  const output = path.join(root, 'github-output');
  execFileSync('bash', ['-e', '-c', script], {
    cwd: root,
    env: { ...process.env, AIPM_PARITY_BASE: base, GITHUB_OUTPUT: output },
  });
  expect(fs.readFileSync(output, 'utf8')).toBe(expected);
});

const paritySeeds = [126, 43232, 104729, 20261130, 0x51a7e, 0x7f4a7c15];

function randomFrom(seed: number) {
  let state = seed;
  return (size: number): number => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % size;
  };
}

const fixtureKinds = [
  'immediate plugin',
  'configured repo',
  'named plugin',
  'linked plugins root',
  'dangling cwd plugins root',
  'looping cwd entry',
  'malformed Git file above checkout',
  'dangling Git file above checkout',
  'inaccessible cwd directory',
  'unlistable local skills',
  'workspace FIFO',
  'parent segment after a symlink',
  'nested checkout',
  'separate Git directory',
  'linked worktree',
  'deep plugin',
  'workspace inside plugin',
  'side-effecting owner workspace',
  'throwing owner workspace',
  'dangling owner workspace',
  'destination-dependent repo config',
  'explicit scaffold',
  'mixed-case plugins root',
  'side-effecting configured owner',
  'side-effecting add-target layout',
  'linked plugin entry',
  'dangling scaffold entry',
  'empty plugin argument',
  'dotted plugin argument',
  'malformed Git file at cwd',
  'configured named plugin',
  'different plugin name casing',
  'different-case sibling with malformed gitfile',
  'name in a different checkout',
  'name above a separate checkout',
  'name outside a configured Git work tree',
  'workspace marker without a candidate',
  'shared worktree root with different Git directories',
  'foreign intervening marketplace',
] as const;

type FixtureKind = (typeof fixtureKinds)[number];

interface GeneratedLayout {
  cwd: string;
  command: Command;
  argument: string;
  target: string;
  selected?: string;
}

function pick<T>(items: readonly T[], index: number): T {
  const item = items[index];
  assert(item !== undefined);
  return item;
}

function tracedConfig(root: string, filename: string, body: string): void {
  write(
    root,
    filename,
    `import { appendFileSync } from 'node:fs';
appendFileSync(process.env.AIPM_TEST_CONFIG_TRACE, ${JSON.stringify(filename + '\n')});
${body}
`,
  );
}

function generateLayout(
  root: string,
  kind: FixtureKind,
  next: (size: number) => number,
): GeneratedLayout {
  const parents = ['market', 'group/market', 'team/catalog/market'];
  const repo = pick(parents, next(parents.length));
  write(root, repo + '/notes/author.txt', `Marketplace notes ${String(next(1000))}\n`);
  if (next(2) === 0) {
    write(root, 'other-market/aipm.workspace.ts', "throw new Error('unselected workspace');");
  }
  const result: GeneratedLayout = {
    cwd: repo,
    command: pick(['build', 'validate', 'lint', 'check-support', 'add-target'] as const, next(5)),
    argument: './plugins/demo',
    target: repo + '/plugins/demo',
  };
  const workspace = repo + '/aipm.workspace.ts';
  const repoConfig = repo + '/aipm.repo.ts';
  switch (kind) {
    case 'configured repo':
      result.target = repo + '/extensions/demo';
      result.argument = '.';
      result.command = pick(['build', 'validate', 'lint'] as const, next(3));
      write(root, repoConfig, "export default { pluginsRoot: 'extensions', distDir: 'out' };");
      break;
    case 'different plugin name casing':
    case 'different-case sibling with malformed gitfile': {
      git(root, 'init', '--quiet');
      result.argument = 'demo';
      result.command = 'check-support';
      result.cwd = repo + '/docs';
      fs.mkdirSync(path.join(root, result.cwd));
      const caseInsensitive = isCaseInsensitive(root);
      if (kind === 'different plugin name casing') {
        result.target = repo + '/plugins/DEMO';
      } else if (!caseInsensitive) {
        plugin(root, repo + '/plugins/DEMO');
        write(root, repo + '/plugins/DEMO/.git', 'not a gitfile\n');
      }
      if (result.target.endsWith('/demo') || caseInsensitive) {
        result.selected = repo + '/plugins/demo';
      }
      break;
    }
    case 'named plugin':
    case 'dangling cwd plugins root':
    case 'looping cwd entry':
      git(root, 'init', '--quiet');
      result.command = pick(
        ['check-support', 'add-target', 'build', 'validate', 'lint'] as const,
        next(5),
      );
      result.argument = 'demo';
      result.selected = result.target;
      result.cwd = repo + (next(2) === 0 ? '/docs' : '/notes/reference');
      fs.mkdirSync(path.join(root, result.cwd), { recursive: true });
      if (kind === 'looping cwd entry') fs.symlinkSync('demo', path.join(root, result.cwd, 'demo'));
      if (kind === 'dangling cwd plugins root') {
        fs.symlinkSync('missing', path.join(root, result.cwd, 'plugins'));
      }
      break;
    case 'linked plugins root':
      result.target = repo + '/authored/demo';
      fs.mkdirSync(path.join(root, repo), { recursive: true });
      fs.symlinkSync('authored', path.join(root, repo, 'plugins'));
      fs.symlinkSync(repo, path.join(root, 'cwd'));
      result.cwd = 'cwd';
      break;
    case 'malformed Git file above checkout':
    case 'dangling Git file above checkout':
      result.target = repo + '/demo';
      result.argument = './demo';
      result.command = 'check-support';
      fs.mkdirSync(path.join(root, repo), { recursive: true });
      git(path.join(root, repo), 'init', '--quiet');
      write(
        root,
        path.posix.join(repo, '../.git'),
        kind === 'malformed Git file above checkout' ? 'invalid Git file\n' : 'gitdir: missing\n',
      );
      break;
    case 'inaccessible cwd directory': {
      result.command = 'check-support';
      result.argument = 'demo';
      result.cwd = repo + (next(2) === 0 ? '/docs' : '/notes/reference');
      const incidental = path.join(root, result.cwd, 'demo');
      fs.mkdirSync(incidental, { recursive: true });
      if (next(2) === 0) {
        restrictDirectory(incidental, 0o000);
      } else {
        const skills = path.join(incidental, 'skills');
        fs.mkdirSync(skills);
        restrictDirectory(skills, 0o111);
      }
      break;
    }
    case 'unlistable local skills': {
      result.command = 'build';
      result.argument = next(2) === 0 ? 'local' : './local';
      fs.mkdirSync(path.join(root, repo, 'local/plugins'), { recursive: true });
      const skills = path.join(root, repo, 'local/skills');
      fs.mkdirSync(skills);
      restrictDirectory(skills, 0o111);
      return result;
    }
    case 'workspace FIFO':
      result.command = next(2) === 0 ? 'check-support' : 'add-target';
      execFileSync('mkfifo', [path.join(root, workspace)]);
      break;
    case 'parent segment after a symlink': {
      result.command = 'check-support';
      const alias = next(2) === 0 ? 'alias' : 'linked';
      result.argument = './' + alias + '/../plugins/demo';
      result.target = repo + '/nested/plugins/demo';
      plugin(root, repo + '/plugins/demo');
      fs.mkdirSync(path.join(root, repo, 'nested/child'), { recursive: true });
      fs.mkdirSync(path.join(root, result.target), { recursive: true });
      fs.symlinkSync('nested/child', path.join(root, repo, alias));
      return result;
    }
    case 'nested checkout':
    case 'separate Git directory':
    case 'linked worktree': {
      result.command = 'add-target';
      fs.mkdirSync(path.join(root, repo), { recursive: true });
      const market = path.join(root, repo);
      git(market, 'init', '--quiet');
      const target = path.join(root, result.target);
      fs.mkdirSync(target, { recursive: true });
      if (kind === 'linked worktree') {
        const tree = git(market, 'mktree');
        const commit = git(
          market,
          '-c',
          'user.name=AIPM',
          '-c',
          'user.email=aipm@example.test',
          '-c',
          'commit.gpgSign=false',
          'commit-tree',
          tree,
          '-m',
          'Initial commit',
        );
        git(market, 'worktree', 'add', '--quiet', '--detach', '--no-checkout', target, commit);
      } else if (kind === 'separate Git directory') {
        git(target, 'init', '--quiet', '--separate-git-dir', path.join(root, 'git-store'));
      } else {
        git(target, 'init', '--quiet');
      }
      break;
    }
    case 'deep plugin':
      result.target = repo + '/plugins/group/demo';
      result.argument = './plugins/group/demo';
      write(
        root,
        path.posix.join(repo, '../aipm.repo.ts'),
        "console.warn('outer repo'); throw new Error('outer repo');",
      );
      break;
    case 'workspace inside plugin':
      result.command = pick(
        ['validate', 'lint', 'build', 'check-support', 'add-target'] as const,
        next(5),
      );
      tracedConfig(
        root,
        result.target + '/aipm.workspace.ts',
        "console.warn('loaded plugin workspace'); export default { marketplace: { name: 'inner' } };",
      );
      break;
    case 'side-effecting owner workspace':
      result.command = next(2) === 0 ? 'validate' : 'lint';
      tracedConfig(
        root,
        workspace,
        "console.warn('loaded market workspace'); export default { marketplace: { name: 'market' } };",
      );
      break;
    case 'throwing owner workspace':
    case 'dangling owner workspace':
    case 'destination-dependent repo config':
    case 'explicit scaffold': {
      result.command = 'scaffold';
      fs.mkdirSync(path.join(root, repo, 'plugins'), { recursive: true });
      result.argument = kind === 'explicit scaffold' ? './plugins/demo' : 'demo';
      if (kind === 'throwing owner workspace') {
        tracedConfig(root, workspace, "throw new Error('workspace refused scaffold');");
      } else if (kind === 'dangling owner workspace') {
        fs.symlinkSync('missing.ts', path.join(root, workspace));
      } else if (kind === 'destination-dependent repo config') {
        tracedConfig(
          root,
          repoConfig,
          `import { existsSync } from 'node:fs';
if (existsSync(__dirname + '/plugins/demo')) throw new Error('destination refused scaffold');
export default {};`,
        );
      }
      return result;
    }
    case 'side-effecting add-target layout':
      result.command = 'add-target';
      tracedConfig(root, repoConfig, 'export default {};');
      tracedConfig(root, workspace, "export default { marketplace: { name: 'market' } };");
      break;
    case 'side-effecting configured owner':
    case 'mixed-case plugins root': {
      result.command = 'add-target';
      result.target = repo + '/src/extensions/demo';
      const config = "export default { pluginsRoot: 'src/extensions' };";
      if (kind === 'side-effecting configured owner') tracedConfig(root, repoConfig, config);
      else write(root, repoConfig, config);
      if (isCaseInsensitive(root)) result.argument = './src/EXTENSIONS/demo';
      else result.argument = './src/extensions/demo';
      break;
    }
    case 'linked plugin entry':
      fs.mkdirSync(path.join(root, repo, 'plugins'), { recursive: true });
      fs.symlinkSync('demo', path.join(root, repo, 'plugins/linked'));
      result.argument = './plugins/linked';
      result.command = pick(['build', 'check-support', 'add-target'] as const, next(3));
      break;
    case 'dangling scaffold entry':
      fs.mkdirSync(path.join(root, repo, 'plugins'), { recursive: true });
      fs.symlinkSync('other', path.join(root, result.target));
      result.argument = 'demo';
      result.command = 'scaffold';
      return result;
    case 'dotted plugin argument':
      result.argument = pick(['.', '..', './plugins/demo/.', './missing/../plugins/demo'], next(4));
      break;
    case 'configured named plugin':
      git(root, 'init', '--quiet');
      result.command = pick(
        ['build', 'validate', 'lint', 'check-support', 'add-target'] as const,
        next(5),
      );
      result.argument = 'demo';
      result.target = repo + '/extensions/demo';
      result.selected = result.target;
      write(root, repoConfig, "export default { pluginsRoot: 'extensions' };");
      break;
    case 'malformed Git file at cwd':
    case 'name in a different checkout':
    case 'workspace marker without a candidate': {
      git(root, 'init', '--quiet');
      result.argument = 'demo';
      result.cwd = repo + '/inner';
      fs.mkdirSync(path.join(root, result.cwd), { recursive: true });
      if (kind === 'malformed Git file at cwd') {
        write(root, result.cwd + '/.git', 'not a gitfile\n');
      } else if (kind === 'name in a different checkout') {
        git(path.join(root, result.cwd), 'init', '--quiet');
      } else {
        tracedConfig(
          root,
          result.cwd + '/aipm.workspace.ts',
          "export default { marketplace: { name: 'inner' } };",
        );
      }
      break;
    }
    case 'name above a separate checkout':
    case 'name outside a configured Git work tree': {
      const inner = repo + '/vendor/checkout';
      result.argument = 'demo';
      result.cwd = inner + (next(2) === 0 ? '/docs' : '/notes/reference');
      fs.mkdirSync(path.join(root, result.cwd), { recursive: true });
      git(path.join(root, repo), 'init', '--quiet');
      git(path.join(root, inner), 'init', '--quiet');
      if (kind === 'name outside a configured Git work tree') {
        git(path.join(root, inner), 'config', 'core.worktree', root);
      }
      if (next(2) === 0) {
        result.target = repo + '/extensions/demo';
        write(root, repoConfig, "export default { pluginsRoot: 'extensions' };");
      }
      break;
    }
    case 'shared worktree root with different Git directories':
    case 'foreign intervening marketplace': {
      const market = path.join(root, repo);
      const middle = path.join(market, 'middle');
      result.cwd = repo + '/middle/deep/docs';
      result.argument = 'demo';
      fs.mkdirSync(path.join(root, result.cwd), { recursive: true });
      git(market, 'init', '--quiet');
      git(middle, 'init', '--quiet');
      if (kind === 'shared worktree root with different Git directories') {
        git(middle, 'config', 'core.worktree', market);
      } else {
        git(market, 'config', 'core.worktree', market);
        write(root, repo + '/middle/deep/.git', 'gitdir: ../../.git\n');
        write(
          root,
          repo + '/middle/aipm.workspace.ts',
          "export default { marketplace: { name: 'other' } };",
        );
        result.selected = result.target;
      }
      break;
    }
    case 'empty plugin argument':
      result.cwd = result.target;
      result.argument = '';
      result.command = next(2) === 0 ? 'check-support' : 'add-target';
      break;
    case 'immediate plugin':
      if (next(2) === 0) {
        result.cwd = repo + '/docs';
        fs.mkdirSync(path.join(root, result.cwd), { recursive: true });
        result.argument = '../plugins/demo';
      }
      break;
  }
  plugin(root, result.target);
  const envelope = result.target + '/aipm.config.ts';
  tracedConfig(root, envelope, fs.readFileSync(path.join(root, envelope), 'utf8'));
  return result;
}

function isCaseInsensitive(root: string): boolean {
  const probe = path.join(root, 'aipm-case-probe');
  fs.writeFileSync(probe, '');
  try {
    return fs.existsSync(path.join(root, 'AIPM-CASE-PROBE'));
  } finally {
    fs.unlinkSync(probe);
  }
}

type Observation = Awaited<ReturnType<typeof observe>>;

const requestedSeed = process.env['AIPM_PARITY_SEED'];
const seeds = requestedSeed === undefined ? paritySeeds : [Number(requestedSeed)];

it.concurrent.each(seeds.flatMap((seed) => entryPoints.map((entry) => [seed, entry] as const)))(
  'matches the PR base for generated layouts (seed %i, %s)',
  async (seed, entry) => {
    const next = randomFrom(seed);
    for (let index = 0; index < fixtureKinds.length * 2; index++) {
      const kind = pick(fixtureKinds, index % fixtureKinds.length);
      const root = path.join(scratch, 'seed-' + String(seed) + '-' + entry + '-' + String(index));
      const caseSeed = next(0x7fffffff) + 1;
      try {
        function prepare() {
          removeFixture(root);
          fs.mkdirSync(root);
          return generateLayout(root, kind, randomFrom(caseSeed));
        }
        const { cwd, command, argument, selected } = prepare();
        const extra =
          command === 'add-target' ? [kind === 'workspace FIFO' ? 'gemini' : 'claude'] : [];
        await compare(
          entry,
          command,
          [argument, ...extra],
          () => {
            prepare();
            return root;
          },
          {
            cwd,
            ...(selected === undefined ? {} : { selected }),
          },
        );
      } catch (cause) {
        throw new Error(
          'AIPM_PARITY_SEED=' +
            String(seed) +
            ' case ' +
            String(index) +
            ' (' +
            kind +
            ', ' +
            entry +
            ')',
          { cause },
        );
      } finally {
        removeFixture(root);
      }
    }
  },
  360_000,
);

it('runs parity when a root tsconfig is deleted', () => {
  const workflow = fs.readFileSync(path.join(candidate, '.github/workflows/ci.yml'), 'utf8');
  const step = /^ {8}id: paths\n[\s\S]*?^ {8}run: \|\n((?:^ {10}.*\n)+)/m.exec(workflow)?.[1];
  assert.ok(step);
  const root = emptyFixture('deleted-root-tsconfig');
  git(root, 'init', '--quiet');
  write(root, 'tsconfig.json', '{}\n');
  write(root, 'tsconfig.eslint.json', '{}\n');
  git(root, 'add', '.');
  git(
    root,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-qm',
    'Add tsconfigs',
  );
  const base = git(root, 'rev-parse', 'HEAD');
  git(root, 'rm', 'tsconfig.eslint.json');
  git(
    root,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-qm',
    'Remove tsconfig',
  );
  expect(git(root, 'diff', '--name-status', base, 'HEAD')).toBe('D\ttsconfig.eslint.json');
  const output = path.join(root, 'output');
  execFileSync('bash', ['-c', step], {
    cwd: root,
    env: { ...process.env, AIPM_PARITY_BASE: base, GITHUB_OUTPUT: output },
  });
  expect(fs.readFileSync(output, 'utf8')).toBe('resolver=true\n');
});
