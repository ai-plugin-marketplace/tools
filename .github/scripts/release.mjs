import { execFile, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { readArchive, verifyPackage, verifyRelease } from './verify-npm-publish.mjs';

const exec = promisify(execFile);
const workspace = fileURLToPath(new URL('../../', import.meta.url));
const changesets = createRequire(import.meta.url).resolve('@changesets/cli/bin.js');
const cliDir = join(workspace, 'packages/cli');
const coreDir = join(workspace, 'packages/core');

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function manifest(dir) {
  return readJson(join(dir, 'package.json'));
}

function run(command, args, { cwd = workspace, env = process.env } = {}) {
  execFileSync(command, args, { cwd, env, stdio: 'inherit' });
}

function planRelease(temp) {
  const shim = fileURLToPath(new URL('./plan-npm-publish.mjs', import.meta.url));
  for (const tool of ['pnpm', 'npm']) symlinkSync(shim, join(temp, tool));
  const env = {
    ...process.env,
    PATH: temp + delimiter + process.env.PATH,
    AIPM_RELEASE_PATH: process.env.PATH,
    AIPM_RELEASE_PLAN: temp,
  };
  // The pnpm shim records publish requests without handing packages to npm. Tag only real publishes.
  const result = execFileSync(
    process.execPath,
    [changesets, 'publish', ...process.argv.slice(2), '--no-git-tag'],
    {
      cwd: workspace,
      encoding: 'utf8',
      env,
    },
  );
  const plans = new Map();
  for (const file of readdirSync(temp).filter((file) => file.endsWith('.json'))) {
    const plan = readJson(join(temp, file));
    if (plan.cwd !== cliDir && plan.cwd !== coreDir) {
      throw new Error(`Unexpected release package at '${plan.cwd}'.`);
    }
    const { name, version } = manifest(plan.cwd);
    plans.set(plan.cwd, { ...plan, name, version });
  }
  if (plans.size === 0) process.stdout.write(result);
  return plans;
}

function pack(dir, archive) {
  run('pnpm', ['pack', '--out', archive], { cwd: dir });
}

function runHooks(plan, hooks) {
  for (const hook of hooks) {
    run('pnpm', ['--config.enable-pre-post-scripts=false', 'run', '--if-present', hook], {
      cwd: plan.cwd,
    });
  }
}

function registryCli(cli, corePlan, temp) {
  const spec = `${cli.name}@${cli.version}`;
  // Use the registry core will publish to and retrieve the exact immutable CLI version.
  const output = execFileSync(
    'npm',
    ['pack', spec, '--ignore-scripts', '--prefer-online', '--json', '--pack-destination', temp],
    { cwd: workspace, env: { ...process.env, ...corePlan.registry }, encoding: 'utf8' },
  );
  return join(temp, JSON.parse(output)[0].filename);
}

function requireIdentity(final, planned) {
  if (final.name !== planned.name || final.version !== planned.version) {
    throw new Error(
      `Expected release artifact for ${planned.name}@${planned.version}, got ${final.name}@${final.version}.`,
    );
  }
}

async function publish(plan, url, archive) {
  const integrity = 'sha512-' + createHash('sha512').update(archive.bytes).digest('base64');
  const { stdout, stderr } = await exec(
    'npm',
    ['publish', url, '--ignore-scripts', '--json', ...plan.flags],
    { cwd: workspace, env: { ...process.env, ...plan.registry } },
  );
  process.stderr.write(stderr);
  const result = JSON.parse(stdout);
  if ((result[plan.name] ?? result).integrity !== integrity) {
    throw new Error(`npm reported unexpected archive integrity for ${plan.name}@${plan.version}.`);
  }
  console.log(`+ ${plan.name}@${plan.version}`);
  const tag = `${plan.name}@${plan.version}`;
  run('git', ['tag', tag, '-m', tag]);
  console.log('New tag: ', tag);
}

async function publishArchives(releases) {
  // npm reads the same in-memory archives that tar checked, even if a packing hook changes
  // a staging file. Keep npm in charge of authentication, provenance, and the registry upload.
  const prefix = `/${randomUUID()}/`;
  const archives = new Map(
    releases.map(({ plan, archive }) => [prefix + plan.name + '.tgz', archive]),
  );
  const server = createServer((req, res) => {
    const archive = archives.get(req.url);
    if (req.method !== 'GET' || !archive) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': archive.bytes.length,
      'cache-control': 'no-store',
    });
    res.end(archive.bytes);
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;
    for (const { plan, archive } of releases) {
      await publish(plan, origin + prefix + plan.name + '.tgz', archive);
    }
  } finally {
    server.close();
  }

  for (const { plan } of releases) runHooks(plan, ['publish', 'postpublish']);
}

const temp = mkdtempSync(join(tmpdir(), 'aipm-release-'));
try {
  const plans = planRelease(temp);
  const cliPlan = plans.get(cliDir);
  const corePlan = plans.get(coreDir);
  if (cliPlan || corePlan) {
    for (const plan of [cliPlan, corePlan]) {
      if (plan) runHooks(plan, ['prepublishOnly', 'prepublish']);
    }

    const cli = cliPlan ?? manifest(cliDir);
    const cliPath = cliPlan ? join(temp, 'cli.tgz') : registryCli(cli, corePlan, temp);
    const corePath = join(temp, 'core.tgz');
    if (cliPlan) pack(cliDir, cliPath);
    if (corePlan) pack(coreDir, corePath);

    const cliArchive = readArchive(cliPath);
    const releases = cliPlan ? [{ plan: cliPlan, archive: cliArchive }] : [];
    if (corePlan) {
      const coreArchive = readArchive(corePath);
      const verified = await verifyRelease(coreArchive, cliArchive);
      requireIdentity(verified.cli, cli);
      requireIdentity(verified.core, corePlan);
      releases.push({ plan: corePlan, archive: coreArchive });
    } else {
      requireIdentity(verifyPackage(cliArchive), cliPlan);
    }
    await publishArchives(releases);
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
