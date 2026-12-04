import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deserialize } from 'node:v8';
import { promisify, types as utilTypes } from 'node:util';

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

function files(
  root: string,
  excludedDirectories: readonly string[] = [],
): Record<string, FileEntry> {
  const snapshot = Object.create(null) as Record<string, FileEntry>;
  function capture(dir: string, parent: string): void {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const filename = path.join(dir, entry.name);
      const key = path.join(parent, entry.name);
      if (entry.isDirectory()) {
        if (excludedDirectories.includes(key)) continue;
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
  return { ...snapshot };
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

function decodeReport(child: { code: number; stderr: Buffer; report: Buffer }): unknown {
  if (child.report.length === 0) {
    throw new Error(
      `Node exited with code ${String(child.code)} before writing a parity report:\n${child.stderr.toString()}`,
    );
  }
  return deserialize(child.report) as unknown;
}

// V8 drops custom Error fields and cannot serialize symbols. Use distinct Map encodings
// for errors and symbols so neither can collide with an authored record.
function errorFields(value: unknown, isProxy: (value: unknown) => boolean): unknown {
  const seen = new Map<object | symbol, object>();
  let nextSymbol = 0;

  function capture(value: unknown): unknown {
    if (typeof value === 'function')
      throw new TypeError('Cannot capture a function in an error field');
    if (typeof value === 'symbol') {
      const previous = seen.get(value);
      if (previous !== undefined) return previous;
      const wellKnown = Object.getOwnPropertyNames(Symbol).find(
        (key) => Reflect.get(Symbol, key) === value,
      );
      const symbol = new Map<string, unknown>([
        ['description', value.description],
        ['global', Symbol.keyFor(value)],
        ['wellKnown', wellKnown],
        ['id', nextSymbol++],
      ]);
      seen.set(value, symbol);
      return symbol;
    }
    if (value === null || typeof value !== 'object') return value;
    const previous = seen.get(value);
    if (previous !== undefined) return previous;

    if (isProxy(value)) throw new TypeError('Cannot capture a proxy in an error field');
    const error = value instanceof Error;
    const array = Array.isArray(value);
    const prototype = array ? Array.prototype : Object.prototype;
    if (!error && Object.getPrototypeOf(value) !== prototype) {
      throw new TypeError('Cannot capture this object type in an error field');
    }

    const fields: object = array ? new Array(value.length) : {};
    const encoded = error ? new Map([['error', fields]]) : fields;
    seen.set(value, encoded);
    const keys = new Set(Reflect.ownKeys(value));
    if (error) {
      // Stack traces contain paths to the compiled revision.
      keys.delete('stack');
      for (const key of ['name', 'message', 'code', 'cause']) {
        if (key in value) keys.add(key);
      }
      if (Reflect.get(value, 'name') === 'ZodError') {
        // Zod's own helper methods and parser metadata are internal to its issues report.
        for (const key of [
          '_zod',
          'toString',
          'format',
          'flatten',
          'addIssue',
          'addIssues',
          'isEmpty',
        ]) {
          keys.delete(key);
        }
      }
    }
    for (const key of keys) {
      if (array && key === 'length') continue;
      if (typeof key === 'symbol') {
        throw new TypeError('Cannot capture a symbol-keyed error field');
      }
      Object.defineProperty(fields, key, {
        value: capture(Reflect.get(value, key)),
        enumerable: true,
      });
    }
    return encoded;
  }

  return capture(value);
}

function capturedError(fields: Record<string, unknown>) {
  return new Map([['error', fields]]);
}

function reportedError(observation: Observation): Record<string, unknown> {
  const { error } = observation.publicResult as { error: Map<string, Record<string, unknown>> };
  const fields = error.get('error');
  assert(fields !== undefined);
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
    const { report: _report, ...child } =
      launch === 'binary'
        ? await runNode([...nodeArgs, path.join(cli, 'bin.js'), ...invocation], cwd, env, timeout)
        : await runFixtureScript(
            `
              import { run } from ${JSON.stringify(pathToFileURL(path.join(cli, 'index.js')).href)};
              process.exitCode = await run(process.argv.slice(2));
            `,
            scriptFile,
            invocation,
            cwd,
            env,
            timeout,
            nodeArgs,
          );
    return { ...child, publicResult: undefined };
  }
  const core = pathToFileURL(path.join(build, 'packages/core/dist/index.js')).href;
  const method =
    command === 'add-target' ? 'addTarget' : command === 'check-support' ? 'checkSupport' : command;
  const api = `
    import { writeFileSync } from 'node:fs';
    import { serialize } from 'node:v8';
    import { types as utilTypes } from 'node:util';
    import * as core from ${JSON.stringify(core)};
    const errorFields = ${errorFields.toString()};
    const report = (result) => writeFileSync(3, serialize(result));
    try {
      const result = await core[${JSON.stringify(method)}](...process.argv.slice(2));
      report({ result });
    } catch (error) {
      report({ error: errorFields(error, utilTypes.isProxy) });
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
  return { ...child, publicResult: decodeReport({ ...child, report }) };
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
  if (process.env['AIPM_PARITY_SAME_REVISION'] === '1') {
    candidate = checkout;
    await buildPackages(candidate);
    return;
  }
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
    const result = await run(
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
  // jiti and Node may write transpile caches in the invocation's OS temp directory.
  // Exclude only those cache directories, under the real TMPDIR even when passed via a symlink.
  const caches = ['jiti', 'node-compile-cache'].map((name) => path.join('test-tmp', name));
  return fs.existsSync(dir) ? files(dir, caches) : {};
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
    publicResult:
      entry === 'cli' ? undefined : { error: capturedError({ name: 'Error', message }) },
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
  command: Command,
  message: string,
  startupStderr = '',
): boolean {
  const expected = failure('cli', command, message);
  return (
    observation.code === expected.code &&
    observation.stderr.equals(Buffer.concat([Buffer.from(startupStderr), expected.stderr]))
  );
}

function comparableResult(observation: Observation, entry: EntryPoint, command: Command) {
  if (entry === 'cli' || observation.publicResult === undefined) return observation;

  // BuildResult.durationMs varies between invocations.
  const report = observation.publicResult as { result?: unknown };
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
    nodeArgs?: string[];
    capture?: typeof observe;
    env?: NodeJS.ProcessEnv;
    timeout?: number;
    startupStderr?: string;
    lookupConfig?: string;
  } & (
    | { selected: string; pluginArgumentIndex: number }
    | { selected?: undefined; pluginArgumentIndex?: undefined }
  ) = {},
): Promise<Observation> {
  const { cwd = '.', selected, capture = observe, env, timeout, nodeArgs } = options;
  // Prepare the whole fixture for each invocation. cwd can be inside a plugin,
  // but add-target can also register it in the enclosing marketplace.
  async function captureFixture(revision: string, invocation: string[]) {
    const root = await prepare();
    return {
      root,
      observation: await capture(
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
  const { pluginArgumentIndex } = options;
  const argument = pluginArgumentIndex === undefined ? undefined : args[pluginArgumentIndex];
  if (selected !== undefined && argument === undefined) {
    throw new Error('Missing plugin argument for ' + command);
  }
  const { root, observation: main } = await captureFixture(baseline, args);
  const { observation: actual } = await captureFixture(candidate, args);
  if (
    entry === 'cli' &&
    command !== 'scaffold' &&
    argument !== undefined &&
    argument !== '' &&
    argument !== '.' &&
    argument !== '..' &&
    path.basename(argument) === argument &&
    selected !== undefined &&
    isPluginNotFound(
      main,
      command,
      missingMessage(entry, root, cwd, command, argument),
      options.startupStderr,
    )
  ) {
    const explicitArgs = args.map((arg, index) =>
      index === pluginArgumentIndex ? path.join(root, selected) : arg,
    );
    const { observation: explicit } = await captureFixture(baseline, explicitArgs);
    const { configs: actualConfigs, ...actualEffects } = actual;
    const { configs: explicitConfigs, ...explicitEffects } = explicit;
    expect(actualEffects).toStrictEqual(explicitEffects);

    const lookup = Buffer.from(
      options.lookupConfig === undefined ? '' : options.lookupConfig + '\n',
    );
    expect(actualConfigs.subarray(0, lookup.length)).toStrictEqual(lookup);
    expect(actualConfigs.subarray(lookup.length)).toStrictEqual(explicitConfigs);
    return actual;
  }
  expect(comparableResult(actual, entry, command)).toStrictEqual(
    comparableResult(main, entry, command),
  );
  return actual;
}

describe.each(entryPoints)('%s parity with main for explicit targets', (entry) => {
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
    });
    if (entry === 'core') {
      expect(reportedError(observed)).toMatchObject({ name: 'ConfigLoadError', message });
      const cause = reportedError(observed)['cause'] as Map<string, { issues: (typeof issue)[] }>;
      expect(cause.get('error')).toMatchObject({ name: 'ZodError', issues: [issue] });
      const capture: typeof observe = async (revision, ...args) => {
        const observation = await observe(revision, ...args);
        if (revision === candidate) {
          const cause = reportedError(observation)['cause'] as Map<
            string,
            { issues: (typeof issue)[] }
          >;
          const first = cause.get('error')?.issues[0];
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
              error: capturedError({
                name: 'GeneratorDowngradeError',
                message,
                installedVersion: version,
                stampedVersion: '99.0.0',
                artifactPath: 'plugins/demo/hooks/cursor.json',
              }),
            },
    });
  });
});

const nameInvocations = [
  { command: 'build', args: ['--force-downgrade', 'demo'], pluginArgumentIndex: 1 },
  { command: 'lint', args: ['--format', 'json', 'demo'], pluginArgumentIndex: 2 },
  { command: 'validate', args: ['demo'], pluginArgumentIndex: 0 },
  { command: 'check-support', args: ['demo'], pluginArgumentIndex: 0 },
  { command: 'add-target', args: ['demo', 'claude'], pluginArgumentIndex: 0 },
] satisfies { command: Command; args: string[]; pluginArgumentIndex: number }[];

it('compares bare names and explicit paths on the same revision', async () => {
  for (const { command, args, pluginArgumentIndex } of nameInvocations) {
    const cwd = 'market/docs';
    const selected = 'market/extensions/demo';
    async function prepare() {
      const root = emptyFixture('same-revision-' + command);
      git(root, 'init', '--quiet');
      fs.mkdirSync(path.join(root, cwd), { recursive: true });
      plugin(root, selected);
      write(root, 'market/aipm.repo.ts', "export default { pluginsRoot: 'extensions' };");
      if (command === 'validate') {
        const built = await observe(candidate, 'cli', root, 'build', [path.join(root, selected)]);
        expect(built.code, built.stderr.toString()).toBe(0);
      }
      return root;
    }
    const root = await prepare();
    const explicitArgs = args.map((arg, index) =>
      index === pluginArgumentIndex ? path.join(root, selected) : arg,
    );
    const explicit = await observe(candidate, 'cli', root, command, explicitArgs, {}, cwd);
    const named = await observe(candidate, 'cli', await prepare(), command, args, {}, cwd);
    expect(explicit.code, explicit.stderr.toString()).toBe(0);
    expect(named, command).toStrictEqual(explicit);
  }
});

it.each(nameInvocations.slice(0, 2))(
  'finds a bare name following $command options',
  async ({ command, args, pluginArgumentIndex }) => {
    function prepare() {
      const root = emptyFixture('leading-options-' + command);
      git(root, 'init', '--quiet');
      fs.mkdirSync(path.join(root, 'docs'));
      plugin(root, 'plugins/demo');
      return root;
    }
    const actual = await compare('cli', command, args, prepare, {
      cwd: 'docs',
      selected: 'plugins/demo',
      pluginArgumentIndex,
    });
    expect(actual.code, actual.stderr.toString()).toBe(0);
    if (command === 'lint') expect(JSON.parse(actual.stdout.toString())).toBeTypeOf('object');
  },
);

it('looks up a bare name when a dangling symlink produces the missing path diagnostic', async () => {
  function prepare() {
    const root = emptyFixture('dangling-name');
    git(root, 'init', '--quiet');
    fs.mkdirSync(path.join(root, 'docs'));
    fs.symlinkSync('missing', path.join(root, 'docs/demo'));
    plugin(root, 'plugins/demo');
    return root;
  }
  const actual = await compare('cli', 'build', ['demo'], prepare, {
    cwd: 'docs',
    selected: 'plugins/demo',
    pluginArgumentIndex: 0,
  });
  expect(actual.code, actual.stderr.toString()).toBe(0);
  expect(actual.files['docs/demo']).toStrictEqual({
    type: 'symlink',
    target: Buffer.from('missing'),
  });
});

it('excludes only the OS temp cache directories during plugin lookup', async () => {
  function prepare() {
    const root = emptyFixture('lookup-cache');
    git(root, 'init', '--quiet');
    fs.mkdirSync(path.join(root, 'docs'));
    plugin(root, 'extensions/demo');
    write(root, 'layout.ts', "export default { pluginsRoot: 'extensions' };");
    tracedConfig(root, 'aipm.repo.ts', "export { default } from './layout.ts';");
    return root;
  }
  const options = {
    cwd: 'docs',
    selected: 'extensions/demo',
    pluginArgumentIndex: 0,
    lookupConfig: 'aipm.repo.ts',
  };
  const clean = await compare('cli', 'check-support', ['demo'], prepare, options);
  expect(clean.code).toBe(0);
  expect(clean.configs).toStrictEqual(Buffer.from('aipm.repo.ts\n'));
  for (const location of ['fixture', 'temp', 'trace'] as const) {
    const capture: typeof observe = async (revision, ...args) => {
      const observation = await observe(revision, ...args);
      if (revision !== candidate) return observation;
      const root = args[1];
      if (location === 'trace') {
        return {
          ...observation,
          configs: Buffer.concat([observation.configs, observation.configs]),
        };
      }
      const filename = location === 'fixture' ? 'jiti/leftover' : 'test-tmp/staging/jiti/leftover';
      write(location === 'fixture' ? root : temporaryRoot(root), filename, 'leftover');
      return { ...observation, files: files(root), temporaryFiles: temporaryFiles(root) };
    };
    await expect(
      compare('cli', 'check-support', ['demo'], prepare, { ...options, capture }),
    ).rejects.toThrow();
  }
});

describe('CLI parity with main', () => {
  it.each(['build', 'validate', 'lint', 'check-support', 'add-target'] as const)(
    'finds a bare name under a configured pluginsRoot for %s',
    async (command) => {
      async function prepare() {
        const root = emptyFixture('configured' + '-' + command);
        git(root, 'init', '--quiet');
        write(root, 'market/aipm.repo.ts', "export default { pluginsRoot: 'extensions' };");
        plugin(root, 'market/extensions/demo');
        fs.mkdirSync(path.join(root, 'market/docs'));
        if (command === 'validate') {
          const built = await observe(baseline, 'cli', root, 'build', ['./market/extensions/demo']);
          expect(built.code, Buffer.concat([built.stdout, built.stderr]).toString()).toBe(0);
        }
        return root;
      }
      const cwd = 'market/docs';
      const extra = command === 'add-target' ? ['claude'] : [];
      const expected = await compare('cli', command, ['demo', ...extra], prepare, {
        cwd,
        selected: 'market/extensions/demo',
        pluginArgumentIndex: 0,
      });
      expect(expected.code).toBe(0);
    },
  );

  it('ignores an unmarked directory containing a nested marketplace', async () => {
    const root = emptyFixture('nested-market');
    git(root, 'init', '--quiet');
    fs.mkdirSync(path.join(root, 'docs'));
    plugin(root, 'plugins/manual/plugins/real');
    const before = files(root);
    const expected = await compare('cli', 'build', ['manual'], () => root, { cwd: 'docs' });
    expect(expected).toMatchObject({
      ...failure('cli', 'build', "Path 'manual' does not exist."),
      files: before,
      configs: Buffer.alloc(0),
    });
  });

  it.each(['config', 'manifest', 'skill'] as const)('accepts a %s marker', async (marker) => {
    function prepare() {
      const root = emptyFixture('plugin-marker');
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
    const expected = await compare('cli', 'check-support', ['demo'], prepare, {
      cwd: 'docs',
      selected: 'plugins/demo',
      pluginArgumentIndex: 0,
    });
    if (marker === 'config') {
      expect(expected.code).toBe(0);
    } else {
      expect(expected).toMatchObject(
        failure(
          'cli',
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
        const root = emptyFixture('skill-marker-directory');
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
      const expected = await compare('cli', 'check-support', ['demo'], prepare, {
        cwd: 'docs',
        selected: 'plugins/demo',
        pluginArgumentIndex: 0,
      });
      expect(expected).toMatchObject(demoSupport('cli'));
    },
  );

  it('uses marketplace discovery for linked skill directories', async () => {
    function prepare() {
      const root = emptyFixture('skill-marker-link');
      git(root, 'init', '--quiet');
      fs.mkdirSync(path.join(root, 'docs'));
      write(root, 'authored/SKILL.md', '# Example\n');
      fs.mkdirSync(path.join(root, 'plugins/demo/skills'), { recursive: true });
      fs.symlinkSync('../../../authored', path.join(root, 'plugins/demo/skills/example'));
      return root;
    }
    const expected = await compare('cli', 'check-support', ['demo'], prepare, {
      cwd: 'docs',
    });
    expect(expected).toMatchObject(
      failure(
        'cli',
        'check-support',
        missingMessage(
          'cli',
          path.join(scratch, 'skill-marker-link'),
          'docs',
          'check-support',
          'demo',
        ),
      ),
    );
    const discovered = await compare('cli', 'build', ['.'], prepare);
    expect(discovered).toMatchObject({
      code: 0,
      ...streams('Built 0 plugin(s), 0 artifact(s).\nOK — no findings.\n'),
      publicResult: undefined,
    });
  });

  it('uses the caller’s --conditions to select the plugins root', async () => {
    function prepare() {
      const root = emptyFixture('lookup-import-conditions');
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
    const observed = await compare('cli', 'check-support', ['demo'], prepare, {
      cwd: 'docs',
      selected: 'extensions/demo',
      pluginArgumentIndex: 0,
      nodeArgs: ['--conditions=marketplace'],
    });
    expect(observed).toMatchObject(demoSupport('cli'));
  });

  it.each([
    ['module-sync', []],
    ['default-root', ['--no-experimental-require-module']],
  ] as const)('uses the caller’s Node options to select %s', async (pluginsRoot, nodeArgs) => {
    function prepare() {
      const root = emptyFixture('require-module');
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
    const result = await compare('cli', 'add-target', ['demo', 'claude'], prepare, {
      cwd: 'docs',
      selected,
      pluginArgumentIndex: 0,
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
      const root = emptyFixture('lookup-global-search');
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
    const result = await compare('cli', 'add-target', ['demo', 'claude'], prepare, {
      cwd: 'docs',
      selected: 'extensions/demo',
      pluginArgumentIndex: 0,
      nodeArgs: ['--no-global-search-paths'],
      env: { NODE_PATH: path.join(root, 'global') },
    });
    expect(result).toMatchObject({
      code: 0,
      ...streams(
        "Added 'claude' to " +
          path.join(root, 'extensions/demo') +
          ': .claude-plugin/plugin.json.\n',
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
      const root = emptyFixture('config-core-exports');
      plugin(root, 'plugins/demo');
      write(
        root,
        'aipm.repo.ts',
        "import * as core from '@ai-plugin-marketplace/core';\n" +
          "export default core.defineRepoConfig({ distDir: 'dist-' + Object.keys(core).length });\n",
      );
      return root;
    }
    const actual = await compare('cli', 'build', ['./plugins/demo'], prepare);
    expect(actual.code).toBe(0);
    expect(actual.files['dist-3/gemini/demo/GEMINI.md']).toStrictEqual({
      type: 'file',
      bytes: Buffer.from('# Demo\n'),
    });
    expect(actual.files['dist-4']).toBeUndefined();
  });

  it('discovers a plugin with only a root manifest', async () => {
    function prepare() {
      const root = emptyFixture('root-manifest');
      git(root, 'init', '--quiet');
      fs.mkdirSync(path.join(root, 'docs'));
      write(root, 'plugins/demo/plugin.json', '{"name":"demo","version":"0.0.1"}\n');
      return root;
    }
    const root = prepare();
    const result = await compare('cli', 'check-support', ['demo'], prepare, {
      cwd: 'docs',
      selected: 'plugins/demo',
      pluginArgumentIndex: 0,
    });
    expect(result).toMatchObject(
      failure(
        'cli',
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
      const root = emptyFixture('add-kiro-explicit');
      plugin(root, 'plugins/demo');
      return root;
    }
    const result = await compare('cli', 'add-target', ['./plugins/demo', 'kiro'], prepare);
    expect(result).toMatchObject({
      code: 0,
      ...streams("Added 'kiro' to ./plugins/demo: plugin.json.\n"),
      publicResult: undefined,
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
      const root = emptyFixture('add-target-no-addons');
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
    const result = await compare('cli', 'add-target', ['demo', 'claude'], prepare, {
      cwd: 'docs',
      selected: 'extensions/demo',
      pluginArgumentIndex: 0,
      nodeArgs: ['--no-addons'],
    });
    expect(result).toMatchObject({
      code: 0,
      ...streams(
        "Added 'claude' to " +
          path.join(root, 'extensions/demo') +
          ': .claude-plugin/plugin.json.\n',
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
      const root = emptyFixture('lookup-marker-git-fifo');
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
    const result = await compare('cli', 'check-support', ['demo'], prepare, {
      cwd,
      timeout: 9_000,
    });
    expect(result).toMatchObject({
      ...failure(
        'cli',
        'check-support',
        'Plugin directory does not exist: ' + (root + '/middle/deep/docs/plugins/demo'),
      ),
      files: before,
      configs: Buffer.alloc(0),
    });
  });

  it('keeps the missing-name error for a Git config FIFO', { timeout: 12_000 }, async () => {
    const root = emptyFixture('lookup-git-fifo');
    git(root, 'init', '--quiet');
    const config = path.join(root, '.git/config');
    fs.unlinkSync(config);
    execFileSync('mkfifo', [config]);
    plugin(root, 'plugins/missing');
    fs.mkdirSync(path.join(root, 'docs'));
    const before = files(root);
    const expected = await compare('cli', 'check-support', ['missing'], () => root, {
      cwd: 'docs',
      timeout: 9_000,
    });
    expect(expected).toMatchObject({
      ...failure(
        'cli',
        'check-support',
        'Plugin directory does not exist: ' + (root + '/docs/plugins/missing'),
      ),
      files: before,
      configs: Buffer.alloc(0),
    });
    expect(expected.files['.git/config']).toStrictEqual({ type: 'fifo' });
  });

  it('reports support after a NODE_OPTIONS preload writes to stdout', async () => {
    function prepare() {
      const root = emptyFixture('lookup-startup-output');
      git(root, 'init', '--quiet');
      plugin(root, 'plugins/demo');
      fs.mkdirSync(path.join(root, 'docs'));
      write(root, 'startup.cjs', "process.stdout.write('host startup\\n');\n");
      return root;
    }
    const root = prepare();
    const env = { NODE_OPTIONS: '--require=' + JSON.stringify(path.join(root, 'startup.cjs')) };
    const observed = await compare('cli', 'check-support', ['demo'], prepare, {
      cwd: 'docs',
      selected: 'plugins/demo',
      pluginArgumentIndex: 0,
      env,
    });
    expect(observed).toMatchObject(demoSupport('cli', 'host startup\n'));
  });

  it.each(['-r', 'NODE_OPTIONS'] as const)('runs the %s preload once', async (preload) => {
    function prepare() {
      const root = emptyFixture('configured-preload');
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
    const observed = await compare('cli', 'check-support', ['demo'], prepare, {
      selected: 'extensions/demo',
      pluginArgumentIndex: 0,
      ...(preload === '-r'
        ? { nodeArgs: ['-r', startup] }
        : { env: { NODE_OPTIONS: '--require=' + JSON.stringify(startup) } }),
    });
    expect(observed).toMatchObject(demoSupport('cli'));
    expect(observed.files['startup.log']).toStrictEqual({ type: 'file', bytes: Buffer.from('x') });
  });

  it('accepts a directory reached through a plugins root linked into another checkout', async () => {
    function prepare() {
      const root = emptyFixture('linked-root-checkout');
      plugin(root, 'external/demo');
      write(root, 'market/aipm.repo.ts', "export default { pluginsRoot: 'extensions' };");
      git(path.join(root, 'market'), 'init', '--quiet');
      git(path.join(root, 'external'), 'init', '--quiet');
      fs.mkdirSync(path.join(root, 'market/docs'));
      fs.symlinkSync('../external', path.join(root, 'market/extensions'));
      return root;
    }
    const observed = await compare('cli', 'check-support', ['demo'], prepare, {
      cwd: 'market/docs',
      selected: 'market/extensions/demo',
      pluginArgumentIndex: 0,
    });
    expect(observed).toMatchObject(demoSupport('cli'));
  });

  it('keeps the missing-name error for a symlink at the plugin entry', async () => {
    function prepare() {
      const root = emptyFixture('linked-plugin-entry');
      git(root, 'init', '--quiet');
      plugin(root, 'authored/demo');
      fs.mkdirSync(path.join(root, 'docs'));
      fs.mkdirSync(path.join(root, 'plugins'));
      fs.symlinkSync('../authored/demo', path.join(root, 'plugins/demo'));
      return root;
    }
    const root = prepare();
    const observed = await compare('cli', 'check-support', ['demo'], prepare, { cwd: 'docs' });
    expect(observed).toMatchObject(
      failure('cli', 'check-support', missingMessage('cli', root, 'docs', 'check-support', 'demo')),
    );
    const built = await compare('cli', 'build', ['.'], prepare);
    expect(built).toMatchObject({
      code: 0,
      ...streams('Built 0 plugin(s), 0 artifact(s).\nOK — no findings.\n'),
      publicResult: undefined,
    });
  });

  it('requires the selected plugin even when a looping local entry produces a missing-name error', async () => {
    function prepare() {
      const root = emptyFixture('required-fallback');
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
    const missed = await observe(baseline, 'cli', root, command, ['demo'], {}, cwd);
    expect(missed).toMatchObject(
      failure('cli', command, missingMessage('cli', root, cwd, command, 'demo')),
    );
    const capture: typeof observe = (_revision, ...args) => observe(baseline, ...args);
    await expect(
      compare('cli', command, ['demo'], prepare, {
        cwd,
        selected,
        pluginArgumentIndex: 0,
        capture,
      }),
    ).rejects.toThrow();
    const observed = await compare('cli', command, ['demo'], prepare, {
      cwd,
      selected,
      pluginArgumentIndex: 0,
    });
    expect(observed).toMatchObject(demoSupport('cli'));
  });

  it('captures an authored file next to the working directory', async () => {
    function prepare() {
      const root = emptyFixture('authored-result');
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
    const main = await observe(baseline, 'cli', root, 'build', ['../plugins/demo'], {}, 'docs');
    expect(main.code).toBe(0);
    expect(main.files['docs-aipm-result']).toStrictEqual({
      type: 'file',
      bytes: Buffer.from('authored-output'),
    });
    await compare('cli', 'build', ['../plugins/demo'], prepare, { cwd: 'docs' });
  });

  it('captures binary output and distinguishes a FIFO from file contents', async () => {
    function prepare() {
      const root = emptyFixture('binary-capture');
      write(
        root,
        'aipm.repo.ts',
        'process.stdout.write(Buffer.from([0x80])); process.stderr.write(Buffer.from([0xff])); export default {};',
      );
      execFileSync('mkfifo', [path.join(root, 'pipe')]);
      fs.writeFileSync(path.join(root, 'regular'), Buffer.from([0x7e, 0x27, 0xe8]));
      return root;
    }
    const captured = await compare('cli', 'scaffold', ['demo'], prepare);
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
      const root = emptyFixture('missing-name');
      if (layout === 'different spelling' && isCaseInsensitive(root)) context.skip();
      git(root, 'init', '--quiet');
      plugin(root, layout === 'different spelling' ? 'plugins/DEMO' : 'plugins/demo');
      const cwd = 'market/docs';
      fs.mkdirSync(path.join(root, cwd), { recursive: true });
      if (layout === 'nearer layout') write(root, 'market/aipm.repo.ts', 'export default {};');
      const before = files(root);
      const expected = await compare('cli', 'add-target', ['demo', 'claude'], () => root, {
        cwd,
      });
      expect(expected).toMatchObject({
        ...failure('cli', 'add-target', missingMessage('cli', root, cwd, 'add-target', 'demo')),
        files: before,
        configs: Buffer.alloc(0),
      });
    },
  );

  it.each(['./link/../brand-new', './link/../brand-new/.'])(
    'keeps the scaffold name error and tree for %s',
    async (argument) => {
      const root = emptyFixture('scaffold-link');
      fs.mkdirSync(path.join(root, 'parent'));
      fs.mkdirSync(path.join(root, 'actual/child'), { recursive: true });
      fs.symlinkSync('../actual/child', path.join(root, 'parent/link'));
      const before = files(root);
      const expected = await compare('cli', 'scaffold', [argument], () => root, { cwd: 'parent' });
      expect(expected).toMatchObject({
        ...failure(
          'cli',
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
      const root = emptyFixture('workspace-marker');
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
    const target = 'claude';
    const expected = await compare('cli', 'add-target', ['demo', target], prepare, {
      cwd: 'market',
      selected: 'market/plugins/demo',
      pluginArgumentIndex: 0,
    });
    const manifest = '.' + target + '-plugin/plugin.json';
    expect(expected).toMatchObject({
      code: 0,
      ...streams("Added 'claude' to demo: .claude-plugin/plugin.json.\n"),
      publicResult: undefined,
      configs: Buffer.alloc(0),
    });
    expect(expected.files['outside/demo/' + manifest]).toBeDefined();
    expect(expected.files['market/.' + target + '-plugin/marketplace.json']).toBeDefined();
  });

  it('registers an explicit alias relative to the registry that main writes', async () => {
    function prepare() {
      const root = emptyFixture('deep-alias');
      write(root, 'aipm.repo.ts', "export default { pluginsRoot: 'deep/extensions' };");
      plugin(root, 'deep/extensions/demo');
      fs.mkdirSync(path.join(root, 'other/deep'), { recursive: true });
      fs.symlinkSync('../../deep/extensions/demo', path.join(root, 'other/deep/link'));
      return root;
    }
    const args = ['./other/deep/link', 'claude'];
    const root = prepare();
    const main = await compare('cli', 'add-target', args, prepare);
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
      const root = emptyFixture('plugins-symlink');
      git(root, 'init', '--quiet');
      fs.mkdirSync(path.join(root, 'authored'));
      fs.symlinkSync('authored', path.join(root, 'plugins'));
      expect((await observe(baseline, 'cli', root, 'scaffold', ['demo'])).code).toBe(0);
      expect((await observe(baseline, 'cli', root, 'build', ['./plugins/demo'])).code).toBe(0);
      return root;
    }
    const root = await prepare();
    const registered = await compare('cli', 'validate', ['./plugins/demo'], () => root);
    expect(registered).toMatchObject({
      code: 0,
      ...streams('OK — no findings.\n'),
      publicResult: undefined,
    });
    expect(
      await compare('cli', 'validate', ['demo'], () => root, {
        selected: 'plugins/demo',
        pluginArgumentIndex: 0,
      }),
    ).toStrictEqual(registered);

    const authored = await compare('cli', 'validate', ['./authored/demo'], () => root);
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
      code: 1,
      ...streams(
        findings
          .map(
            ({ message, hint }) =>
              '[demo] marketplace-registration (hard): ' + message + '\n    hint: ' + hint + '\n',
          )
          .join(''),
      ),
      publicResult: undefined,
    });
    for (const argument of ['./plugins/demo', './plugins/demo/.', 'demo']) {
      const expected = await compare('cli', 'check-support', [argument], () => root, {
        selected: 'plugins/demo',
        pluginArgumentIndex: 0,
      });
      expect(expected.stdout.toString()).toMatch(/^demo: declared \[/);
    }
  });
  it.each(['real', 'alias', 'symlinked marker'] as const)(
    'keeps workspace config loading for %s',
    async (kind) => {
      function prepare() {
        const root = emptyFixture('workspace-path');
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
      await compare('cli', 'build', args, prepare);
    },
  );

  it('reads a support declaration from an envelope FIFO', async () => {
    const root = emptyFixture('envelope-fifo');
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
    const main = await compare('cli', 'check-support', ['./plugins/demo'], () => root, { capture });
    expect(main.code).toBe(0);
    expect(main.stderr).toStrictEqual(Buffer.alloc(0));

    expect(main.stdout.toString()).toMatch(/^demo: declared \[gemini\]\n/);
  });

  it.each(['check-support', 'add-target'] as const)(
    'keeps the %s diagnostic for an envelope symlinked to /dev/null',
    async (command) => {
      const root = emptyFixture('empty-device-envelope');
      fs.mkdirSync(path.join(root, 'plugins/demo'), { recursive: true });
      fs.symlinkSync('/dev/null', path.join(root, 'plugins/demo/aipm.config.ts'));
      const args = ['plugins/demo', ...(command === 'add-target' ? ['claude'] : [])];
      const before = files(root);
      const main = await compare('cli', command, args, () => root);
      expect(main).toMatchObject({
        ...failure(
          'cli',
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
      const root = emptyFixture('destination-config');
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
    const scaffolded = await compare('cli', 'scaffold', ['demo'], prepare);
    expect(scaffolded.code).toBe(0);
    expect(scaffolded.stdout).toStrictEqual(
      Buffer.from('destination absent\n' + 'Created plugins/demo.\n'),
    );
    expect(scaffolded.configs).toStrictEqual(Buffer.from('aipm.repo.ts\n'));
    const built = await compare('cli', 'build', ['./plugins/demo'], async () => {
      const root = prepare();
      expect((await observe(baseline, 'cli', root, 'scaffold', ['demo'])).code).toBe(0);
      return root;
    });
    expect(built.code).toBe(0);
    const count = 3;
    expect(built.configs).toStrictEqual(Buffer.from('aipm.repo.ts\n'.repeat(count)));
    expect(built.stdout).toStrictEqual(
      Buffer.from(
        'destination exists\n'.repeat(count) +
          'Built 1 plugin(s), 3 artifact(s).\nOK — no findings.\n',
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
  const actual = await compare('cli', 'build', ['demo'], prepare, {
    selected: 'plugins/demo',
    pluginArgumentIndex: 0,
  });
  expect(actual).toMatchObject(
    failure(
      'cli',
      'build',
      'Failed to import aipm.config.ts: Cannot import plugin settings\n' +
        "aipm: build failed: Path 'demo' does not exist.\nDetails follow.",
    ),
  );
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
  const main = await observe(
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
  expect(isPluginNotFound(main, 'build', "Path 'demo' does not exist.", 'host startup\n')).toBe(
    true,
  );
  const result = await compare('cli', 'build', ['demo'], prepare, {
    cwd: 'docs',
    selected: 'plugins/demo',
    pluginArgumentIndex: 0,
    nodeArgs,
    startupStderr: 'host startup\n',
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
  const main = await observe(baseline, 'cli', prepare(), 'check-support', ['de\nmo'], {}, 'docs');
  const root = prepare();
  const message = 'Plugin directory does not exist: ' + path.join(root, 'docs/plugins/de\nmo');
  expect(main).toMatchObject(failure('cli', 'check-support', message));
  expect(isPluginNotFound(main, 'check-support', message)).toBe(true);
  const result = await compare('cli', 'check-support', ['de\nmo'], prepare, {
    cwd: 'docs',
    selected: 'plugins/de\nmo',
    pluginArgumentIndex: 0,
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
  {
    const observed = await compare('cli', 'build', ['demo'], prepare, {
      cwd: 'docs',
      selected: pluginsRoot + '/demo',
      pluginArgumentIndex: 0,
      nodeArgs: [...nodeArgs],
      env,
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
      export function buildAndValidate() { throw new Error('Unexpected core operation'); }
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
    write(
      root,
      'startup.cjs',
      `
      const Module = require('node:module');
      process.env.NODE_PATH = ${JSON.stringify(path.join(root, 'modules'))};
      Module._initPaths();
      delete process.env.NODE_PATH;
    `,
    );
    return root;
  }
  const actual = await compare('cli', 'build', ['demo'], prepare, {
    cwd: 'docs',
    selected: 'plugins/demo',
    pluginArgumentIndex: 0,
    nodeArgs: ['--require', '../startup.cjs'],
  });
  expect(actual).toMatchObject({
    code: 0,
    ...streams('Built 1 plugin(s), 2 artifact(s).\nOK — no findings.\n'),
  });
  expect(actual.files['dist/gemini/demo/GEMINI.md']).toStrictEqual({
    type: 'file',
    bytes: Buffer.from('# Demo\n'),
  });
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
  {
    const observed = await compare('cli', 'build', ['demo'], prepare, {
      nodeArgs: ['--import', './startup.mjs'],
      selected: 'extensions/demo',
      pluginArgumentIndex: 0,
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
    error: capturedError({
      name: 'ConfigLoadError',
      message: 'Failed to import aipm.repo.ts: Invalid layout',
      cause: capturedError({ name: 'Error', message: 'Invalid layout', code: 'ERR_LAYOUT' }),
    }),
  });
  const changed = comparableResult(await capture('ERR_CONFIG'), 'core', 'build');
  expect(changed.publicResult).not.toStrictEqual(main.publicResult);
});

it('distinguishes a thrown Error from a record with the same name and message', async () => {
  async function capture(cause: string) {
    const root = emptyFixture('declaration-error');
    write(root, 'aipm.repo.ts', 'throw ' + cause + ';');
    return reportedError(await observe(baseline, 'core', root, 'build', ['.']))['cause'];
  }
  const fields = { name: 'TypeError', message: 'bad declaration' };
  expect(await capture("new TypeError('bad declaration')")).toStrictEqual(capturedError(fields));
  expect(await capture(JSON.stringify(fields))).toStrictEqual(fields);
});

it('compares authored stack fields and ignores Error stack traces', () => {
  const record = { name: 'TypeError', message: 'Invalid target', stack: 'authored' };
  const main = new Error('Could not build demo', {
    cause: [new TypeError('Invalid target'), record],
  });
  const actual = new Error(main.message, {
    cause: [new TypeError('Invalid target'), { ...record }],
  });
  actual.stack = 'another build stack';

  const capture = (value: unknown) => errorFields(value, utilTypes.isProxy);
  expect(capture(actual)).toStrictEqual(capture(main));
  expect(capture(actual)).toStrictEqual(
    capturedError({
      name: 'Error',
      message: main.message,
      cause: [capturedError({ name: record.name, message: record.message }), record],
    }),
  );
  expect(
    capture(new Error(main.message, { cause: { ...record, stack: 'changed' } })),
  ).not.toStrictEqual(capture(new Error(main.message, { cause: record })));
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
  const binary = await compare('cli', 'add-target', args, prepare, {
    cwd,
    selected,
    pluginArgumentIndex: 0,
  });
  const observed = binary;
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
    plugin(root, 'plugins/demo');
    write(root, 'plugins/demo/GEMINI.md', '# Other plugin\n');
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
    import { types as utilTypes } from 'node:util';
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
        writeFileSync(3, serialize({ error: errorFields(error, utilTypes.isProxy) }));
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
      publicResult: decodeReport({ ...child, report }),
      files: files(root),
      temporaryFiles: temporaryFiles(root),
      configs: Buffer.alloc(0),
    };
  };
  const actual = await compare(
    entry,
    'add-target',
    [path.join(root, selected), 'claude'],
    prepare,
    { cwd, capture },
  );
  expect(actual.files[selected + '/GEMINI.md']).toEqual({
    type: 'file',
    bytes: Buffer.from('# Demo\n'),
  });
  expect(actual.files['plugins/demo/GEMINI.md']).toEqual({
    type: 'file',
    bytes: Buffer.from('# Other plugin\n'),
  });
  expect(actual.files['plugins/demo/.claude-plugin/plugin.json']).toBeUndefined();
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
    import { types as utilTypes } from 'node:util';
      import { ${operation} } from ${JSON.stringify(core)};
      const errorFields = ${errorFields.toString()};
      try {
        writeFileSync(3, serialize({ result: await ${operation}(...process.argv.slice(2), { pluginName: 'demo' }) }));
      } catch (error) {
        writeFileSync(3, serialize({ error: errorFields(error, utilTypes.isProxy) }));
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
        publicResult: decodeReport({ ...child, report }),
      };
    };
    const args = command === 'check-support' ? ['./absent'] : ['./absent', 'claude'];
    const observed = await compare('core', command, args, prepare, { capture });
    expect(comparableResult(observed, 'core', command)).toMatchObject(
      failure('core', command, 'Plugin directory does not exist: ./absent'),
    );
  },
);

it('keeps the own keys of compiled core functions', async () => {
  const capture: typeof observe = async (revision, _entry, root) => {
    const core = pathToFileURL(path.join(revision, 'packages/core/dist/index.js')).href;
    const code = `
      import * as core from ${JSON.stringify(core)};
      for (const [name, value] of Object.entries(core)) {
        console.log(name + ': ' + Reflect.ownKeys(value).map(String).join(', '));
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

it('runs plugin resolution CI against the checked-out CLI alone', () => {
  const workflow = fs.readFileSync(path.join(candidate, '.github/workflows/ci.yml'), 'utf8');
  const job = /^ {2}plugin-resolution-parity:\n((?:^ {4}.*\n|^\n)+)/m.exec(workflow)?.[1];
  assert(job !== undefined);
  expect(job).toContain("AIPM_PARITY_SAME_REVISION: '1'");
  expect(job).toContain('pnpm test:plugin-resolution-parity');
  expect(job).not.toMatch(/AIPM_PARITY_BASE|github\.event\.pull_request\.base|git fetch/);
});

it.each(['packages/cli/README.md', '.changeset/resolve-plugin-arguments.md'])(
  'documents the plugin lookup diagnostic in %s',
  (filename) => {
    const description = fs.readFileSync(path.join(candidate, filename), 'utf8');
    expect(description).toContain(
      'Plugin name lookup runs only when the original command reports its\n' +
        'plugin-not-found diagnostic for a bare name.',
    );
  },
);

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
  'workspace marker without a candidate',
  'discovery ceiling',
  'core.bare',
  'quoted core.bare',
  'core.worktree',
] as const;

type FixtureKind = (typeof fixtureKinds)[number];

interface GeneratedLayout {
  cwd: string;
  command: Command;
  argument: string;
  target: string;
  selected?: string;
  env?: NodeJS.ProcessEnv;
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
    case 'name above a separate checkout': {
      const inner = repo + '/vendor/checkout';
      result.argument = 'demo';
      result.cwd = inner + (next(2) === 0 ? '/docs' : '/notes/reference');
      fs.mkdirSync(path.join(root, result.cwd), { recursive: true });
      git(path.join(root, repo), 'init', '--quiet');
      git(path.join(root, inner), 'init', '--quiet');
      if (next(2) === 0) {
        result.target = repo + '/extensions/demo';
        write(root, repoConfig, "export default { pluginsRoot: 'extensions' };");
      }
      break;
    }
    case 'discovery ceiling':
    case 'core.bare':
    case 'quoted core.bare':
    case 'core.worktree': {
      git(root, 'init', '--quiet');
      result.cwd = repo + '/work/docs';
      fs.mkdirSync(path.join(root, result.cwd), { recursive: true });
      result.argument = 'demo';
      const restricted = next(2) === 0;
      if (kind === 'discovery ceiling') {
        result.env = {
          GIT_CEILING_DIRECTORIES: restricted ? path.join(root, repo, 'work') : path.dirname(root),
        };
      } else if (kind === 'core.worktree') {
        git(root, 'config', 'core.worktree', path.join(root, repo, restricted ? 'work' : '.'));
      } else if (kind === 'quoted core.bare') {
        const config = path.join(root, '.git/config');
        fs.writeFileSync(
          config,
          fs
            .readFileSync(config, 'utf8')
            .replace('bare = false', 'bare = "' + String(restricted) + '"'),
        );
      } else {
        git(root, 'config', 'core.bare', String(restricted));
      }
      if (!restricted) result.selected = result.target;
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

it.each(['discovery ceiling', 'core.bare', 'quoted core.bare', 'core.worktree'] as const)(
  'generates Git layouts with and without lookup through %s',
  (kind) => {
    expect(fixtureKinds).toContain(kind);
    const outcomes = new Set<boolean>();
    for (const seed of [1, 2]) {
      const root = emptyFixture('generated-' + kind.replaceAll(' ', '-') + '-' + String(seed));
      const { cwd, env, selected } = generateLayout(root, kind, randomFrom(seed));
      const lookupExpected = selected !== undefined;
      const top = spawnSyncGitTop(path.join(root, cwd), env);
      const market = path.dirname(path.dirname(path.join(root, cwd)));
      const relative = top === undefined ? '..' : path.relative(top, market);
      expect(relative.split(path.sep)[0] !== '..').toBe(lookupExpected);
      outcomes.add(lookupExpected);
    }
    expect(outcomes).toStrictEqual(new Set([true, false]));
  },
);

function spawnSyncGitTop(cwd: string, env: NodeJS.ProcessEnv = {}): string | undefined {
  const result = spawnSync('git', ['rev-parse', '--show-toplevel'], {
    cwd,
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
  if (result.error !== undefined) throw result.error;
  return result.status === 0 ? result.stdout.trimEnd() : undefined;
}

it.concurrent.each(seeds)(
  'matches main for generated CLI layouts (seed %i)',
  async (seed) => {
    const entry = 'cli';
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
        const { cwd, command, argument, selected, env } = prepare();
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
            ...(env === undefined ? {} : { env }),
            ...(selected === undefined ? {} : { selected, pluginArgumentIndex: 0 }),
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

it.each(['build', 'validate', 'lint', 'check-support', 'add-target'] as const)(
  'keeps the core %s rejection for a bare name',
  async (command) => {
    function prepare() {
      const root = emptyFixture('core-missing-' + command);
      git(root, 'init', '--quiet');
      plugin(root, 'plugins/demo');
      return root;
    }
    const args = command === 'add-target' ? ['demo', 'claude'] : ['demo'];
    const actual = await compare('core', command, args, prepare);
    expect(comparableResult(actual, 'core', command)).toMatchObject(
      failure('core', command, missingMessage('core', prepare(), '.', command, 'demo')),
    );
  },
);

it.each(['quoted core.bare', 'discovery ceiling'] as const)(
  'keeps the CLI error when Git stops at %s',
  async (setting) => {
    function prepare() {
      const root = emptyFixture('git-' + setting.replaceAll(' ', '-'));
      git(root, 'init', '--quiet');
      fs.mkdirSync(path.join(root, 'nested/docs'), { recursive: true });
      plugin(root, 'plugins/demo');
      if (setting === 'quoted core.bare') {
        const config = path.join(root, '.git/config');
        fs.writeFileSync(
          config,
          fs.readFileSync(config, 'utf8').replace('bare = false', 'bare = "true"'),
        );
      }
      return root;
    }
    const root = prepare();
    const cwd = 'nested/docs';
    const env =
      setting === 'discovery ceiling' ? { GIT_CEILING_DIRECTORIES: path.join(root, 'nested') } : {};
    const gitResult = await runScript(
      [
        '-e',
        "const r = require('node:child_process').spawnSync('git', ['rev-parse', '--show-toplevel']); process.exit(r.status);",
      ],
      path.join(root, cwd),
      env,
    );
    expect(gitResult.code).toBe(128);
    const before = files(root);
    const actual = await compare('cli', 'check-support', ['demo'], prepare, { cwd, env });
    expect(actual).toMatchObject({
      ...failure(
        'cli',
        'check-support',
        'Plugin directory does not exist: ' + root + '/nested/docs/plugins/demo',
      ),
      files: before,
      configs: Buffer.alloc(0),
    });
  },
);

it('keeps the original error when Git exceeds the lookup deadline', async () => {
  function prepare() {
    const root = emptyFixture('git-deadline');
    git(root, 'init', '--quiet');
    fs.mkdirSync(path.join(root, 'docs'));
    plugin(root, 'plugins/demo');
    tracedConfig(root, 'aipm.repo.ts', 'export default {};');
    write(
      root,
      'bin/git',
      `#!/usr/bin/env node
require('node:fs').writeFileSync(process.env.AIPM_TEST_GIT_ARGS, process.argv.slice(2).join('\\n') + '\\n');
process.on('SIGTERM', () => {});
setTimeout(() => console.log(process.env.AIPM_TEST_WORKTREE), 8000);
`,
    );
    fs.chmodSync(path.join(root, 'bin/git'), 0o755);
    return root;
  }
  const root = prepare();
  const cwd = 'docs';
  const trace = root + '-git-args';
  const env = {
    PATH: path.join(root, 'bin') + path.delimiter + (process.env['PATH'] ?? ''),
    AIPM_TEST_GIT_ARGS: trace,
    AIPM_TEST_WORKTREE: root,
  };
  try {
    const actual = await compare('cli', 'check-support', ['demo'], prepare, {
      cwd,
      env,
      timeout: 4_000,
    });
    expect(actual).toMatchObject(
      failure(
        'cli',
        'check-support',
        'Plugin directory does not exist: ' + root + '/docs/plugins/demo',
      ),
    );
    expect(fs.readFileSync(trace, 'utf8')).toBe('rev-parse\n--show-toplevel\n');
  } finally {
    fs.rmSync(trace, { force: true });
  }
});

it('uses the first marketplace marker inside the top level reported by Git', async () => {
  function prepare() {
    const root = emptyFixture('git-worktree-marker');
    const market = path.join(root, 'market');
    const nested = path.join(market, 'nested');
    fs.mkdirSync(path.join(nested, 'docs'), { recursive: true });
    git(market, 'init', '--quiet');
    git(nested, 'init', '--quiet');
    git(nested, 'config', 'core.worktree', market);
    write(root, 'market/nested/aipm.repo.ts', "export default { pluginsRoot: 'extensions' };");
    plugin(root, 'market/plugins/demo');
    plugin(root, 'market/nested/extensions/demo');
    write(root, 'market/nested/extensions/demo/GEMINI.md', '# Nested marketplace\n');
    return root;
  }
  const root = prepare();
  const cwd = 'market/nested/docs';
  expect(git(path.join(root, cwd), 'rev-parse', '--show-toplevel')).toBe(path.join(root, 'market'));
  const actual = await compare('cli', 'build', ['demo'], prepare, {
    cwd,
    selected: 'market/nested/extensions/demo',
    pluginArgumentIndex: 0,
  });
  expect(actual).toMatchObject({
    code: 0,
    ...streams('Built 1 plugin(s), 2 artifact(s).\nOK — no findings.\n'),
  });
  expect(actual.files['market/nested/dist/gemini/demo/GEMINI.md']).toStrictEqual({
    type: 'file',
    bytes: Buffer.from('# Nested marketplace\n'),
  });
});

it('validates the repo config through the same loader as an explicit path', async () => {
  function prepare() {
    const root = emptyFixture('invalid-lookup-repo-config');
    git(root, 'init', '--quiet');
    fs.mkdirSync(path.join(root, 'docs'));
    plugin(root, 'extensions/demo');
    write(
      root,
      'aipm.repo.ts',
      "export default { pluginsRoot: 'extensions', distDir: '../outside' };",
    );
    return root;
  }
  const root = prepare();
  const main = await observe(baseline, 'cli', root, 'build', ['../extensions/demo'], {}, 'docs');
  expect(main.stderr.toString()).toContain('aipm: build failed: Invalid aipm.repo.ts:');
  const actual = await compare('cli', 'check-support', ['demo'], prepare, {
    cwd: 'docs',
  });
  expect(actual).toMatchObject(
    failure(
      'cli',
      'check-support',
      'Plugin directory does not exist: ' + root + '/docs/plugins/demo',
    ),
  );
});

it('evaluates the repo config for lookup before building the selected plugin', async () => {
  function prepare() {
    const root = emptyFixture('lookup-config-evaluations');
    git(root, 'init', '--quiet');
    fs.mkdirSync(path.join(root, 'docs'));
    plugin(root, 'extensions/demo');
    tracedConfig(root, 'aipm.repo.ts', "export default { pluginsRoot: 'extensions' };");
    return root;
  }
  const root = prepare();
  const cwd = 'docs';
  const main = await observe(
    baseline,
    'cli',
    root,
    'build',
    [path.join(root, 'extensions/demo')],
    {},
    cwd,
  );
  expect(main.configs).toEqual(Buffer.from('aipm.repo.ts\n'.repeat(3)));
  const actual = await compare('cli', 'build', ['demo'], prepare, {
    cwd,
    selected: 'extensions/demo',
    pluginArgumentIndex: 0,
    lookupConfig: 'aipm.repo.ts',
  });
  expect(actual.configs).toEqual(Buffer.from('aipm.repo.ts\n'.repeat(4)));
  expect(actual.temporaryFiles).toStrictEqual(main.temporaryFiles);
});

it('classifies the missing plugin from the same binary that ran the preload', async () => {
  function prepare() {
    const root = emptyFixture('binary-only-preload');
    git(root, 'init', '--quiet');
    fs.mkdirSync(path.join(root, 'docs'));
    plugin(root, 'plugins/demo');
    write(
      root,
      'startup.cjs',
      `
      if (!process.argv[1].endsWith('/bin.js')) {
        require('node:fs').symlinkSync('../plugins/demo', 'demo', 'dir');
      }
      process.stderr.write('startup\\n');
    `,
    );
    return root;
  }
  const actual = await compare('cli', 'build', ['demo'], prepare, {
    cwd: 'docs',
    selected: 'plugins/demo',
    pluginArgumentIndex: 0,
    nodeArgs: ['--require', '../startup.cjs'],
    startupStderr: 'startup\n',
  });
  expect(actual).toMatchObject({
    code: 0,
    ...streams('Built 1 plugin(s), 2 artifact(s).\nOK — no findings.\n', 'startup\n'),
  });
  expect(actual.files['docs/demo']).toBeUndefined();
});

it('shows the Node startup error when no parity report was written', async () => {
  const root = emptyFixture('node-startup-error');
  await expect(
    observe(baseline, 'core', root, 'build', ['.'], {}, '.', undefined, [
      '--aipm-unknown-node-option',
    ]),
  ).rejects.toThrow(
    /Node exited with code 9 before writing a parity report:\n.*bad option: --aipm-unknown-node-option/,
  );
});

it('captures a Symbol error code separately from its string representation', async () => {
  async function capture(code: string) {
    const root = emptyFixture('typed-error-code');
    write(
      root,
      'aipm.repo.ts',
      `throw Object.assign(new Error('Invalid layout'), { code: ${code} });`,
    );
    return comparableResult(await observe(baseline, 'core', root, 'build', ['.']), 'core', 'build')
      .publicResult;
  }
  const symbol = new Map<string, unknown>([
    ['description', 'E_LAYOUT'],
    ['global', undefined],
    ['wellKnown', undefined],
    ['id', 0],
  ]);
  for (const [expression, code] of [
    ["'Symbol(E_LAYOUT)'", 'Symbol(E_LAYOUT)'],
    ["Symbol('E_LAYOUT')", symbol],
  ] as const) {
    expect(await capture(expression)).toStrictEqual({
      error: capturedError({
        name: 'ConfigLoadError',
        message: 'Failed to import aipm.repo.ts: Invalid layout',
        cause: capturedError({ name: 'Error', message: 'Invalid layout', code }),
      }),
    });
  }
  await expect(capture('() => "E_LAYOUT"')).rejects.toThrow(
    'Cannot capture a function in an error field',
  );
  await expect(capture('new WeakMap()')).rejects.toThrow(
    'Cannot capture this object type in an error field',
  );
  await expect(capture('new (class extends Array {})()')).rejects.toThrow(
    'Cannot capture this object type in an error field',
  );
  await expect(capture('new Proxy({}, {})')).rejects.toThrow(
    'Cannot capture a proxy in an error field',
  );
});
