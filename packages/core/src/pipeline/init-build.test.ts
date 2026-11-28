import { execFile } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import semver from 'semver';
import { afterEach, beforeEach, expect, it } from 'vitest';

const workspace = fileURLToPath(new URL('../../../../', import.meta.url));
const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
const corePackageName = '@ai-plugin-marketplace/core';
const cliPackageName = '@ai-plugin-marketplace/cli';
const bundledManifest = 'packages/core/dist/cli-release/package.json';
const coreBuildInfo = 'packages/core/tsconfig.tsbuildinfo';
const cliManifest = 'packages/cli/package.json';

let checkout: string;

beforeEach(() => {
  checkout = mkdtempSync(join(tmpdir(), 'aipm-build-'));
  for (const file of [
    'package.json',
    'pnpm-workspace.yaml',
    'nx.json',
    'tsconfig.json',
    'tsconfig.base.json',
    'api-extractor-base.json',
    '.gitignore',
  ]) {
    cpSync(join(workspace, file), join(checkout, file), { recursive: true });
  }
  for (const pkg of ['core', 'cli']) {
    const relative = join('packages', pkg);
    cpSync(join(workspace, relative), join(checkout, relative), {
      recursive: true,
      filter: (entry) => !/^(node_modules|dist|temp)$|(\.tsbuildinfo|\.tgz)$/.test(basename(entry)),
    });
  }

  symlinkSync(join(workspace, 'node_modules'), join(checkout, 'node_modules'), 'junction');
  const coreDependencies = join(workspace, 'packages/core/node_modules');
  if (existsSync(coreDependencies)) {
    symlinkSync(coreDependencies, join(checkout, 'packages/core/node_modules'), 'junction');
  }
  const cliDependencies = join(workspace, 'packages/cli/node_modules');
  const cliFixtureDependencies = join(checkout, 'packages/cli/node_modules');
  const cliLinkedScope = join(cliFixtureDependencies, '@ai-plugin-marketplace');
  mkdirSync(cliLinkedScope, { recursive: true });
  // Reuse installed dependencies while keeping the CLI linked to core within this fixture.
  if (existsSync(cliDependencies)) {
    for (const entry of readdirSync(cliDependencies)) {
      if (entry === '@ai-plugin-marketplace' || entry.startsWith('.')) continue;
      symlinkSync(join(cliDependencies, entry), join(cliFixtureDependencies, entry), 'junction');
    }
  }
  symlinkSync(join(checkout, 'packages/core'), join(cliLinkedScope, 'core'), 'junction');
});

afterEach(() => {
  rmSync(checkout, { recursive: true, force: true });
});

function pnpmCommand(platform: NodeJS.Platform, args: string[]): [string, ...string[]] {
  // cmd.exe resolves either the standalone pnpm.exe or a pnpm.cmd shim. Arguments are fixed.
  return platform === 'win32' ? ['cmd.exe', '/d', '/c', 'pnpm', ...args] : ['pnpm', ...args];
}

function runPnpm(...args: string[]) {
  return runPnpmAt(checkout, ...args);
}

function runPnpmAt(cwd: string, ...args: string[]) {
  return runCommandAt(cwd, ...pnpmCommand(process.platform, args));
}

function runCommand(command: string, ...args: string[]) {
  return runCommandAt(checkout, command, ...args);
}

function runCommandAt(cwd: string, command: string, ...commandArgs: string[]) {
  const env: NodeJS.ProcessEnv = { ...process.env, NX_DAEMON: 'false' };
  delete env.NX_DISABLE_NX_CACHE;
  delete env.NX_SKIP_NX_CACHE;
  return new Promise<{ status: number; stdout: string; stderr: string }>((resolve, reject) => {
    execFile(
      command,
      commandArgs,
      {
        cwd,
        encoding: 'utf8',
        timeout: 60_000,
        env,
      },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') {
          reject(new Error(`Unable to run ${command}.`, { cause: error }));
          return;
        }
        resolve({ status: error?.code ?? 0, stdout, stderr });
      },
    );
  });
}

async function assertPnpm(...args: string[]): Promise<void> {
  const { status, stdout, stderr } = await runPnpm(...args);
  expect(status, stdout + stderr).toBe(0);
}

function readManifest(
  file: string,
  directory = checkout,
): { version: string; devDependencies?: Record<string, string> } {
  return JSON.parse(readFileSync(join(directory, file), 'utf8')) as {
    version: string;
    devDependencies?: Record<string, string>;
  };
}

function assertScaffoldedRelease(dir: string, version: string): void {
  const { devDependencies } = readManifest(dir + '/package.json');
  expect(devDependencies?.[cliPackageName]).toBe('^' + version);
  expect(devDependencies?.[corePackageName]).toBe(
    '^' + readManifest('packages/core/package.json').version,
  );
}

function publicInit(dir: string, cliVersion?: string) {
  return runCommand(
    process.execPath,
    '--input-type=module',
    '--eval',
    `import { init } from './packages/core/dist/index.js';
     const [dir, cliVersion] = process.argv.slice(1);
     await init(dir, cliVersion === undefined ? undefined : { cliVersion });`,
    dir,
    ...(cliVersion === undefined ? [] : [cliVersion]),
  );
}

async function assertPublicInit(dir: string, version: string): Promise<void> {
  const { status, stderr } = await publicInit(dir);
  expect(status, stderr).toBe(0);
  assertScaffoldedRelease(dir, version);
}

async function assertCliInit(dir: string, version: string): Promise<void> {
  const result = await runCommand(process.execPath, 'packages/cli/dist/bin.js', 'init', dir);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('Created plugin repo');
  assertScaffoldedRelease(dir, version);
}

it('lets Windows resolve pnpm through PATHEXT', () => {
  expect(pnpmCommand('win32', ['exec', 'tsc', '--build'])).toEqual([
    'cmd.exe',
    '/d',
    '/c',
    'pnpm',
    'exec',
    'tsc',
    '--build',
  ]);
});

it.each([
  { path: 'workspace build', args: ['build'] },
  {
    path: 'Nx CLI build and its core dependency',
    args: ['exec', 'nx', 'run', `${cliPackageName}:build`],
  },
])(
  'bundles the CLI release identity on clean and incremental $path',
  async ({ args }) => {
    const sourceManifest = join(checkout, cliManifest);
    // Set a timestamp the filesystem can restore exactly before the first build.
    const oldTimestamp = new Date(Math.floor(statSync(sourceManifest).mtimeMs / 1000) * 1000);
    utimesSync(sourceManifest, oldTimestamp, oldTimestamp);
    const originalMtime = statSync(sourceManifest).mtimeMs;
    const manifest = readManifest(cliManifest);
    await assertPnpm(...args);
    expect(readManifest(bundledManifest)).toEqual({
      name: cliPackageName,
      version: manifest.version,
    });
    await assertPublicInit('initial', manifest.version);

    // Remove just the metadata, leaving TypeScript's incremental state and source unchanged.
    expect(statSync(join(checkout, coreBuildInfo)).isFile()).toBe(true);
    rmSync(join(checkout, bundledManifest));
    await assertPnpm(...args);
    expect(readManifest(bundledManifest)).toEqual({
      name: cliPackageName,
      version: manifest.version,
    });
    await assertPublicInit('recreated', manifest.version);

    const version = semver.inc(manifest.version, 'major');
    if (version === null) throw new Error('Expected a valid CLI release.');
    const updated = { ...manifest, version };
    writeFileSync(sourceManifest, JSON.stringify(updated));
    utimesSync(sourceManifest, oldTimestamp, oldTimestamp);
    expect(statSync(sourceManifest).mtimeMs).toBe(originalMtime);

    // The already-built CLI reads its own manifest while core still holds the previous bundle.
    await assertCliInit('from-cli', version);
    await assertPublicInit('still-bundled', manifest.version);

    await assertPnpm(...args);
    expect(readManifest(bundledManifest)).toEqual({ name: cliPackageName, version });
    await assertPublicInit('updated', version);

    rmSync(join(checkout, 'packages/core/dist'), { recursive: true });
    rmSync(join(checkout, 'packages/cli/dist'), { recursive: true });
    const cached = await runPnpm(...args);
    expect(cached.status, cached.stdout + cached.stderr).toBe(0);
    expect(cached.stdout).toMatch(/read the output from the cache/i);
    expect(readManifest(bundledManifest)).toEqual({ name: cliPackageName, version });
    expect(existsSync(join(checkout, 'packages/core/dist/core.d.ts'))).toBe(true);
    await assertPublicInit('cached', version);
    await assertCliInit('cached-cli', version);
  },
  250_000,
);

it('builds a working aipm init from a clean filtered CLI build', async () => {
  await assertPnpm('--filter', cliPackageName, 'build');
  const version = readManifest(cliManifest).version;
  await assertCliInit('from-cli', version);
  await assertPublicInit('from-core', version);
}, 60_000);

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'scaffolds under a umask that makes package.json unreadable',
  async () => {
    await assertPnpm('build');
    const manifest = readManifest(cliManifest);
    const differentVersion = semver.inc(manifest.version, 'major');
    if (differentVersion === null) throw new Error('Expected a valid CLI release.');

    function restoreDirectoryAccess(dir: string): void {
      if (!existsSync(dir)) return;
      chmodSync(dir, 0o700);
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) restoreDirectoryAccess(join(dir, entry.name));
      }
    }

    for (const version of [manifest.version, differentVersion]) {
      writeFileSync(join(checkout, cliManifest), JSON.stringify({ ...manifest, version }));
      const dir = `from-cli-${version}`;
      const result = await runCommand(
        process.execPath,
        '--input-type=module',
        '--eval',
        `process.umask(0o400);
         process.argv.splice(1, 0, 'aipm');
         await import('./packages/cli/dist/bin.js');`,
        'init',
        dir,
      );
      restoreDirectoryAccess(join(checkout, dir));
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('Created plugin repo');
      const packageJson = join(checkout, dir, 'package.json');
      expect(statSync(packageJson).mode & 0o400).toBe(0);
      chmodSync(packageJson, 0o600);
      assertScaffoldedRelease(dir, version);
    }
  },
  60_000,
);

it('normalizes compatible loose ranges and checks shorthand against prereleases', async () => {
  const manifest = readManifest(cliManifest);
  writeFileSync(join(checkout, cliManifest), JSON.stringify({ ...manifest, version: '0.8.0' }));
  await assertPnpm('--filter', corePackageName, 'build');

  const stable = await publicInit('stable', '0.8');
  expect(stable.status, stable.stderr).toBe(0);
  assertScaffoldedRelease('stable', '0.8');

  for (const [dir, override] of [
    ['leading-zero', '0.08.0'],
    ['comma', '0.8.0 , >=0.8.0'],
  ] as const) {
    const loose = await publicInit(dir, override);
    expect(loose.status, loose.stderr).toBe(0);
    const range = readManifest(`${dir}/package.json`).devDependencies?.[cliPackageName] ?? '';
    expect(semver.validRange(range)).toBe(range);
    expect(semver.satisfies('0.8.0', range)).toBe(true);
  }

  const incompatible = await publicInit('incompatible-loose', '0.09.0');
  expect(incompatible.status).not.toBe(0);
  expect(incompatible.stderr).toContain('excludes @ai-plugin-marketplace/cli@0.8.0');
  expect(existsSync(join(checkout, 'incompatible-loose'))).toBe(false);

  writeFileSync(
    join(checkout, cliManifest),
    JSON.stringify({ ...manifest, version: '0.8.0-next.0' }),
  );
  await assertPnpm('--filter', corePackageName, 'build');
  await assertPublicInit('default-prerelease', '0.8.0-next.0');

  const prerelease = await publicInit('excluded-prerelease', '0.8');
  expect(prerelease.status).not.toBe(0);
  expect(prerelease.stderr).toContain('excludes @ai-plugin-marketplace/cli@0.8.0-next.0');
  expect(existsSync(join(checkout, 'excluded-prerelease'))).toBe(false);
}, 120_000);

it('rejects an invalid installed CLI manifest before writing the scaffold', async () => {
  await assertPnpm('build');
  const manifest = { ...readManifest(cliManifest), name: '@example/invalid-cli' };
  writeFileSync(join(checkout, cliManifest), JSON.stringify(manifest));
  const result = await runCommand(
    process.execPath,
    'packages/cli/dist/bin.js',
    'init',
    'invalid-cli',
  );
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain('Invalid CLI release metadata');
  expect(result.stdout).not.toContain('Created plugin repo');
  expect(existsSync(join(checkout, 'invalid-cli'))).toBe(false);
}, 60_000);

it('fails closed after a clean direct TypeScript build', async () => {
  const result = await runCommand(process.execPath, tsc, '--build');
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(existsSync(join(checkout, 'packages/core/dist/index.js'))).toBe(true);
  expect(existsSync(join(checkout, bundledManifest))).toBe(false);

  const init = await publicInit('compiler-only');
  expect(init.status).not.toBe(0);
  expect(init.stderr).toContain('CLI release metadata is missing');
  expect(existsSync(join(checkout, 'compiler-only'))).toBe(false);
}, 60_000);

it('refuses to pack core with missing, invalid, or stale metadata or missing entry points', async () => {
  const pack = ['--filter', corePackageName, 'pack', '--out', 'core.tgz'];

  async function assertPackRefused(message: string) {
    const result = await runPnpm(...pack);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(message);
    expect(existsSync(join(checkout, 'core.tgz'))).toBe(false);
  }

  await assertPackRefused('Bundled CLI release metadata is missing');
  await assertPnpm('--filter', corePackageName, 'build');
  const bundledPath = join(checkout, bundledManifest);
  const sourcePath = join(checkout, cliManifest);
  const original = readFileSync(sourcePath);
  const bundled = readManifest(bundledManifest);

  for (const invalid of [
    { ...bundled, version: 'invalid' },
    { ...bundled, name: '@example/invalid-cli' },
    { ...bundled, version: '9007199254740991.0.0' },
    { ...bundled, version: '0.8.0+build.tgz' },
    { ...bundled, version: '0.8.0-rc.tgz' },
    { ...bundled, version: 'v0.8.0' },
  ]) {
    const json = JSON.stringify(invalid);
    writeFileSync(sourcePath, json);
    writeFileSync(bundledPath, json);
    await assertPackRefused('Invalid CLI release metadata');

    const init = await publicInit('invalid');
    expect(init.status).not.toBe(0);
    expect(init.stderr).toContain('Invalid CLI release metadata');
    expect(existsSync(join(checkout, 'invalid'))).toBe(false);
  }

  writeFileSync(sourcePath, original);
  writeFileSync(bundledPath, '{');
  await assertPackRefused('Invalid CLI release metadata');
  const malformed = await publicInit('malformed');
  expect(malformed.status).not.toBe(0);
  expect(malformed.stderr).toContain('Invalid CLI release metadata');
  expect(existsSync(join(checkout, 'malformed'))).toBe(false);

  const version = semver.inc(bundled.version, 'major');
  if (version === null) throw new Error('Expected a valid CLI release.');
  writeFileSync(bundledPath, JSON.stringify({ ...bundled, version }));
  await assertPackRefused('Bundled CLI release metadata is stale');
  writeFileSync(bundledPath, JSON.stringify(bundled));

  for (const entry of ['dist/index.js', 'dist/core.d.ts']) {
    const path = join(checkout, 'packages/core', entry);
    const contents = readFileSync(path);
    rmSync(path);
    await assertPackRefused(`Core entry point is missing (./${entry})`);
    writeFileSync(path, contents);
  }

  writeFileSync(join(checkout, 'packages/core/dist/.npmignore'), 'core.d.ts\n');
  await assertPackRefused("Core package would omit './dist/core.d.ts'");
}, 120_000);

it.skipIf(process.platform === 'win32')(
  'checks both final tarballs before publishing',
  async () => {
    const verifier = '.github/scripts/verify-npm-publish.mjs';
    mkdirSync(join(checkout, '.github/scripts'), { recursive: true });
    cpSync(join(workspace, verifier), join(checkout, verifier));
    await assertPnpm('build');
    const cliTarball = join(checkout, 'cli.tgz');
    const coreTarball = join(checkout, 'core.tgz');
    await assertPnpm('--filter', cliPackageName, 'pack', '--out', cliTarball);

    async function verify() {
      await assertPnpm(
        '--filter',
        corePackageName,
        'pack',
        '--config.ignore-scripts=true',
        '--out',
        coreTarball,
      );
      return runCommand(process.execPath, verifier, 'core.tgz', 'cli.tgz');
    }

    const valid = await verify();
    expect(valid.status, valid.stdout + valid.stderr).toBe(0);

    async function assertRejected(message: string) {
      const rejected = await verify();
      expect(rejected.status).not.toBe(0);
      expect(rejected.stderr).toContain(message);
    }

    const bundledPath = join(checkout, bundledManifest);
    const identity = readManifest(bundledManifest);
    const differentVersion = semver.inc(identity.version, 'major');
    const cli = join(checkout, cliManifest);
    const cliContents = readFileSync(cli);
    const releaseWithBuild = '0.8.1-review.0+qa.1';
    writeFileSync(cli, JSON.stringify({ ...readManifest(cliManifest), version: releaseWithBuild }));
    writeFileSync(bundledPath, JSON.stringify({ ...identity, version: releaseWithBuild }));
    await assertPnpm('--filter', cliPackageName, 'pack', '--out', cliTarball);
    await assertRejected(
      `${cliPackageName}@${releaseWithBuild} to have a version npm publishes unchanged`,
    );
    writeFileSync(cli, cliContents);
    await assertPnpm('--filter', cliPackageName, 'pack', '--out', cliTarball);
    writeFileSync(bundledPath, JSON.stringify(identity));

    const coreManifest = 'packages/core/package.json';
    const core = join(checkout, coreManifest);
    const coreContents = readFileSync(core);
    const coreWithBuild = `${readManifest(coreManifest).version}+qa.1`;
    writeFileSync(core, JSON.stringify({ ...readManifest(coreManifest), version: coreWithBuild }));
    await assertRejected(
      `${corePackageName}@${coreWithBuild} to have a version npm publishes unchanged`,
    );
    writeFileSync(core, coreContents);

    rmSync(bundledPath);
    await assertRejected('package/dist/cli-release/package.json');
    writeFileSync(bundledPath, '{');
    await assertRejected('SyntaxError');
    writeFileSync(bundledPath, JSON.stringify({ ...identity, name: '@example/invalid-cli' }));
    await assertRejected('Invalid CLI release metadata');
    writeFileSync(bundledPath, JSON.stringify({ ...identity, version: differentVersion }));
    await assertRejected('Bundled CLI release metadata must contain only');
    writeFileSync(bundledPath, JSON.stringify({ ...identity, dependencies: {} }));
    await assertRejected('Bundled CLI release metadata must contain only');
    writeFileSync(bundledPath, JSON.stringify(identity));

    const dist = join(checkout, 'packages/core/dist');
    writeFileSync(join(dist, '.npmignore'), 'core.d.ts\n');
    expect(existsSync(join(dist, 'core.d.ts'))).toBe(true);
    await assertRejected('package/dist/core.d.ts');
    rmSync(join(dist, '.npmignore'));
    const runtimeEntry = join(dist, 'index.js');
    const runtime = readFileSync(runtimeEntry);
    rmSync(runtimeEntry);
    await assertRejected('package/dist/index.js');
    writeFileSync(runtimeEntry, runtime);

    const withoutTypes = JSON.parse(readFileSync(join(checkout, coreManifest), 'utf8')) as {
      types?: string;
    };
    delete withoutTypes.types;
    writeFileSync(join(checkout, coreManifest), JSON.stringify(withoutTypes));
    await assertRejected('Core must declare runtime and types entry points.');
    writeFileSync(core, coreContents);

    writeFileSync(cli, JSON.stringify({ ...readManifest(cliManifest), version: differentVersion }));
    await assertPnpm('--filter', cliPackageName, 'pack', '--out', cliTarball);
    await assertRejected('Bundled CLI release metadata must contain only');
  },
  120_000,
);

it.skipIf(process.platform === 'win32')(
  'gates Changesets core publication on verification and npm accepting the CLI',
  async () => {
    cpSync(join(workspace, '.github/scripts'), join(checkout, '.github/scripts'), {
      recursive: true,
    });
    cpSync(join(workspace, '.changeset/config.json'), join(checkout, '.changeset/config.json'));
    const git = await runCommand('git', 'init', '--initial-branch=main');
    expect(git.status, git.stderr).toBe(0);
    await runCommand('git', 'add', 'package.json');
    const commit = await runCommand(
      'git',
      '-c',
      'user.name=AIPM',
      '-c',
      'user.email=aipm@example.test',
      'commit',
      '--no-gpg-sign',
      '-m',
      'Version packages',
    );
    expect(commit.status, commit.stderr).toBe(0);

    const cli = readManifest(cliManifest);
    const cliPath = join(checkout, cliManifest);
    const cliSource = readFileSync(cliPath);
    const core = readManifest('packages/core/package.json');
    await assertPnpm('build');
    await assertPnpm('--filter', cliPackageName, 'pack', '--out', 'registry-cli.tgz');
    const registryTarball = readFileSync(join(checkout, 'registry-cli.tgz'));
    const replacementCore = join(checkout, 'replacement-core.tgz');
    const staging = join(checkout, 'staging');
    mkdirSync(staging);

    function stagedArchive(name: string) {
      const dir = readdirSync(staging).find((entry) => entry.startsWith('aipm-release-'));
      if (!dir) throw new Error('Expected a staged release.');
      return join(staging, dir, name);
    }

    let publishedCli: Buffer | undefined;
    let publishedCore = false;
    let cliResponse: 201 | 403 | 504 | 'disconnect' = 201;
    let cliDownloads = 0;
    const handoffs: string[] = [];
    const uploads = new Map<string, Buffer>();
    const beforeUpload = new Map<string, Buffer>();
    const distTags = new Map<string, unknown>();
    const registry = createServer((req, res) => {
      const name = decodeURIComponent(new URL(req.url ?? '/', url).pathname.slice(1));
      if (req.method === 'PUT') {
        let body = '';
        req.setEncoding('utf8');
        req.on('data', (chunk: string) => {
          body += chunk;
        });
        req.on('end', () => {
          const payload = JSON.parse(body) as {
            _attachments: Record<string, { data: string }>;
            'dist-tags': Record<string, string>;
          };
          const attachment = Object.values(payload._attachments)[0];
          if (!attachment) throw new Error('Expected a tarball attachment.');
          const bytes = Buffer.from(attachment.data, 'base64');
          handoffs.push(name);
          let status = 201;
          if (name === cliPackageName) {
            beforeUpload.set(name, readFileSync(stagedArchive('cli.tgz')));
            if (!publishedCore) {
              const coreArchive = stagedArchive('core.tgz');
              beforeUpload.set(corePackageName, readFileSync(coreArchive));
              if (existsSync(replacementCore)) cpSync(replacementCore, coreArchive);
            }
            if (cliResponse === 'disconnect') {
              res.destroy();
              return;
            }
            status = cliResponse;
          } else if (!beforeUpload.has(corePackageName)) {
            beforeUpload.set(corePackageName, readFileSync(stagedArchive('core.tgz')));
          }
          if (status === 201) {
            uploads.set(name, bytes);
            distTags.set(name, payload['dist-tags']);
            if (name === corePackageName) writeFileSync(join(checkout, 'accepted-core'), '');
          }
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify(
              status === 201
                ? { ok: true }
                : { error: status === 403 ? 'CLI publish rejected' : 'Registry timeout' },
            ),
          );
        });
      } else if (name.startsWith('cli-') && publishedCli) {
        cliDownloads++;
        res.setHeader('cache-control', 'no-store');
        res.end(publishedCli);
      } else if (name === corePackageName && publishedCore) {
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            name,
            'dist-tags': { latest: core.version },
            versions: {
              [core.version]: { name, version: core.version },
            },
          }),
        );
      } else if (name === cliPackageName && publishedCli) {
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            name,
            'dist-tags': { latest: cli.version },
            versions: {
              [cli.version]: {
                name,
                version: cli.version,
                dist: { tarball: `${url}cli-${String(cliDownloads)}.tgz` },
              },
            },
          }),
        );
      } else {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
      }
    });
    await new Promise<void>((resolve) => registry.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${String((registry.address() as AddressInfo).port)}/`;
    const npmrc = join(checkout, 'release-test.npmrc');
    writeFileSync(npmrc, `//${new URL(url).host}/:_authToken=release-test\n`);

    function release() {
      handoffs.length = 0;
      beforeUpload.clear();
      uploads.clear();
      distTags.clear();
      return runCommand(
        'env',
        `TMPDIR=${staging}`,
        `npm_config_registry=${url}`,
        `npm_config_userconfig=${npmrc}`,
        'GIT_COMMITTER_NAME=AIPM',
        'GIT_COMMITTER_EMAIL=aipm@example.test',
        'npm_config_fetch_retries=0',
        'npm_config_fetch_retry_mintimeout=10',
        'npm_config_fetch_retry_maxtimeout=10',
        'pnpm',
        'release',
        '--tag',
        'next',
      );
    }

    try {
      // Exercise the final archive check even if core's prepack check has been bypassed.
      const corePath = join(checkout, 'packages/core/package.json');
      const coreSource = readFileSync(corePath);
      const coreWithoutPrepack = JSON.parse(coreSource.toString()) as {
        scripts: { prepack?: string };
      };
      delete coreWithoutPrepack.scripts.prepack;
      writeFileSync(corePath, JSON.stringify(coreWithoutPrepack));
      // prepublishOnly runs before packing. Core still contains the CLI version from the build.
      writeFileSync(
        join(checkout, 'packages/cli/bump.cjs'),
        "const fs = require('node:fs'); const p = require('./package.json'); p.version = '9.0.0'; fs.writeFileSync('package.json', JSON.stringify(p));",
      );
      writeFileSync(
        cliPath,
        JSON.stringify({ ...cli, scripts: { prepublishOnly: 'node bump.cjs' } }),
      );
      const stale = await release();
      expect(stale.status).not.toBe(0);
      expect(stale.stderr).toContain(
        `Bundled CLI release metadata must contain only the name and version of ${cliPackageName}@9.0.0`,
      );
      expect(handoffs).toEqual([]);
      writeFileSync(corePath, coreSource);

      for (const [override, entry] of [
        [{ main: './dist/missing.js' }, 'missing.js'],
        [{ types: './dist/missing.d.ts' }, 'missing.d.ts'],
        [{ bin: { aipm: './dist/missing-bin.js' } }, 'missing-bin.js'],
        [
          {
            publishConfig: {
              access: 'public',
              exports: {
                '.': {
                  node: { default: './dist/missing-node.js' },
                  import: './dist/index.js',
                  types: './dist/index.d.ts',
                },
              },
            },
          },
          'missing-node.js',
        ],
      ] as const) {
        writeFileSync(cliPath, JSON.stringify({ ...cli, ...override }));
        const missingEntry = await release();
        expect(missingEntry.status, missingEntry.stdout + missingEntry.stderr).not.toBe(0);
        expect(missingEntry.stderr).toContain(`package/dist/${entry}`);
        expect(handoffs).toEqual([]);
      }

      const corePackage = JSON.parse(coreSource.toString()) as {
        exports: Record<'.', Record<string, string>>;
        publishConfig: { access: string; exports?: unknown };
      };
      corePackage.publishConfig.exports = {
        ...corePackage.exports,
        '.': { default: './dist/missing-default.js', ...corePackage.exports['.'] },
      };
      writeFileSync(corePath, JSON.stringify(corePackage));
      writeFileSync(cliPath, cliSource);
      const missingCoreExport = await release();
      expect(missingCoreExport.status).not.toBe(0);
      expect(missingCoreExport.stderr).toContain('package/dist/missing-default.js');
      expect(handoffs).toEqual([]);
      writeFileSync(corePath, coreSource);

      cliResponse = 403;
      const rejected = await release();
      expect(rejected.status).not.toBe(0);
      expect(rejected.stderr).toContain('CLI publish rejected');
      expect(handoffs).toEqual([cliPackageName]);
      expect(uploads.size).toBe(0);

      for (const response of [504, 'disconnect'] as const) {
        cliResponse = response;
        const interrupted = await release();
        expect(interrupted.status, interrupted.stderr).not.toBe(0);
        expect(handoffs).toContain(cliPackageName);
        expect(handoffs).not.toContain(corePackageName);
        expect(uploads.size).toBe(0);
      }
      cliResponse = 201;

      const metadataPath = join(checkout, bundledManifest);
      const originalMetadata = readFileSync(metadataPath);
      writeFileSync(metadataPath, JSON.stringify({ name: cliPackageName, version: '9.0.0' }));
      await assertPnpm(
        '--filter',
        corePackageName,
        'pack',
        '--config.ignore-scripts=true',
        '--out',
        replacementCore,
      );
      writeFileSync(metadataPath, originalMetadata);
      writeFileSync(
        join(checkout, 'packages/cli/replace-core.cjs'),
        String.raw`const fs = require('node:fs');
         const path = require('node:path');
         const phase = process.argv[2];
         const accepted = fs.existsSync('../../accepted-core');
         if (phase !== 'prepublish') {
           const staging = process.env.TMPDIR;
           const dir = fs.readdirSync(staging).find((entry) => entry.startsWith('aipm-release-'));
           fs.copyFileSync('../../replacement-core.tgz', path.join(staging, dir, 'core.tgz'));
         }
         fs.appendFileSync('../../publish-hooks', phase + ':' + accepted + '\n');`,
      );
      writeFileSync(
        cliPath,
        JSON.stringify({
          ...cli,
          scripts: {
            prepublish: 'node replace-core.cjs prepublish',
            publish: 'node replace-core.cjs publish',
            postpublish: 'node replace-core.cjs postpublish',
          },
        }),
      );
      const success = await release();
      expect(success.status, success.stdout + success.stderr).toBe(0);
      expect(handoffs).toEqual([cliPackageName, corePackageName]);
      expect(uploads).toEqual(beforeUpload);
      expect(distTags).toEqual(
        new Map([
          [cliPackageName, { next: cli.version }],
          [corePackageName, { next: core.version }],
        ]),
      );
      expect(readFileSync(join(checkout, 'publish-hooks'), 'utf8')).toBe(
        'prepublish:false\npublish:true\npostpublish:true\n',
      );
      const acceptedCli = uploads.get(cliPackageName);
      writeFileSync(cliPath, cliSource);
      expect(success.stdout).toContain(`New tag:  ${cliPackageName}@${cli.version}`);
      expect(success.stdout).toContain(`New tag:  ${corePackageName}@${core.version}`);
      await runCommand('git', 'tag', '-d', `${corePackageName}@${core.version}`);

      // Changesets skips the CLI. Reject a registry response carrying a different CLI tarball.
      writeFileSync(cliPath, JSON.stringify({ ...cli, version: '9.0.0' }));
      await assertPnpm('--filter', cliPackageName, 'pack', '--out', 'wrong-cli.tgz');
      writeFileSync(cliPath, JSON.stringify(cli));
      publishedCli = readFileSync(join(checkout, 'wrong-cli.tgz'));
      const wrongRegistryCli = await release();
      expect(wrongRegistryCli.status).not.toBe(0);
      expect(wrongRegistryCli.stderr).toContain('Bundled CLI release metadata must contain only');
      expect(handoffs).toEqual([]);

      writeFileSync(cliPath, JSON.stringify({ ...cli, types: './dist/missing.d.ts' }));
      await assertPnpm('--filter', cliPackageName, 'pack', '--out', 'incomplete-cli.tgz');
      writeFileSync(cliPath, cliSource);
      publishedCli = readFileSync(join(checkout, 'incomplete-cli.tgz'));
      const incompleteRegistryCli = await release();
      expect(incompleteRegistryCli.status).not.toBe(0);
      expect(incompleteRegistryCli.stderr).toContain('package/dist/missing.d.ts');
      expect(handoffs).toEqual([]);

      publishedCli = acceptedCli;
      const previousDownloads = cliDownloads;
      const skipped = await release();
      expect(skipped.status, skipped.stdout + skipped.stderr).toBe(0);
      expect(cliDownloads).toBeGreaterThan(previousDownloads);
      expect(handoffs).toEqual([corePackageName]);
      expect(uploads).toEqual(beforeUpload);

      // Changesets skips core. Core's packaging error must have no effect on the CLI release.
      publishedCli = undefined;
      publishedCore = true;
      await runCommand('git', 'tag', '-d', `${cliPackageName}@${cli.version}`);
      writeFileSync(join(checkout, 'packages/core/dist/.npmignore'), 'core.d.ts\n');
      const cliOnly = await release();
      expect(cliOnly.status, cliOnly.stdout + cliOnly.stderr).toBe(0);
      expect(handoffs).toEqual([cliPackageName]);
      expect(uploads).toEqual(beforeUpload);
      expect(uploads.get(cliPackageName)).toEqual(registryTarball);
    } finally {
      await new Promise<void>((resolve) => {
        registry.close(() => {
          resolve();
        });
      });
    }
  },
  240_000,
);

it('installs the packed core tarball and uses its runtime and type exports', async () => {
  await assertPnpm('build');
  await assertPnpm('--filter', corePackageName, 'pack', '--out', 'core.tgz');
  await assertPnpm('--filter', cliPackageName, 'pack', '--out', 'cli.tgz');
  const packedCli = await runCommand('tar', '-xOf', 'cli.tgz', 'package/package.json');
  expect(packedCli.status, packedCli.stderr).toBe(0);
  const publishedCli = JSON.parse(packedCli.stdout) as {
    name: string;
    version: string;
    dependencies: Record<string, string>;
  };
  expect(publishedCli.dependencies[corePackageName]).toBe(
    '^' + readManifest('packages/core/package.json').version,
  );

  const packedCoreIdentity = await runCommand(
    'tar',
    '-xOf',
    'core.tgz',
    'package/dist/cli-release/package.json',
  );
  expect(packedCoreIdentity.status, packedCoreIdentity.stderr).toBe(0);
  expect(JSON.parse(packedCoreIdentity.stdout)).toEqual({
    name: publishedCli.name,
    version: publishedCli.version,
  });

  const consumer = mkdtempSync(join(tmpdir(), 'aipm-packed-core-'));
  try {
    cpSync(join(checkout, 'core.tgz'), join(consumer, 'core.tgz'));
    writeFileSync(
      join(consumer, 'package.json'),
      JSON.stringify({ private: true, dependencies: { [corePackageName]: 'file:./core.tgz' } }),
    );
    const install = await runPnpmAt(consumer, 'install', '--prefer-offline', '--ignore-scripts');
    expect(install.status, install.stdout + install.stderr).toBe(0);

    const runtime = await runCommandAt(
      consumer,
      process.execPath,
      '--input-type=module',
      '--eval',
      `import assert from 'node:assert/strict';
       import { createRequire } from 'node:module';
       import { init } from '${corePackageName}';
       await assert.rejects(import('${cliPackageName}'), { code: 'ERR_MODULE_NOT_FOUND' });
       const manifest = createRequire(import.meta.url)('${corePackageName}/package.json');
       assert.deepEqual(manifest.exports, {
         '.': { types: './dist/core.d.ts', import: './dist/index.js' },
         './package.json': './package.json',
       });
       await assert.rejects(import('${corePackageName}/init-cli'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
       await init('scaffold');`,
    );
    expect(runtime.status, runtime.stdout + runtime.stderr).toBe(0);
    expect(readManifest('scaffold/package.json', consumer).devDependencies).toMatchObject({
      [cliPackageName]: `^${publishedCli.version}`,
      [corePackageName]: `^${readManifest('packages/core/package.json').version}`,
    });

    writeFileSync(
      join(consumer, 'consumer.mts'),
      `import { init, type InitOptions, type InitOutcome } from '${corePackageName}';
       const options: InitOptions = { name: 'consumer' };
       const outcome: InitOutcome = await init('scaffold', options);
       // @ts-expect-error cliVersion must be a string.
       await init('scaffold', { cliVersion: 123 });`,
    );
    const types = await runCommandAt(
      consumer,
      process.execPath,
      tsc,
      '--module',
      'nodenext',
      '--strict',
      '--noEmit',
      'consumer.mts',
    );
    expect(types.status, types.stdout + types.stderr).toBe(0);
  } finally {
    rmSync(consumer, { recursive: true, force: true });
  }
}, 150_000);
