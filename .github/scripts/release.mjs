import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { verifyRelease } from './verify-npm-publish.mjs';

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
    run('pnpm', ['run', '--if-present', hook], { cwd: plan.cwd });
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

function publish(plan, archive) {
  run('npm', ['publish', archive, '--ignore-scripts', ...plan.flags], {
    env: { ...process.env, ...plan.registry },
  });
  const tag = `${plan.name}@${plan.version}`;
  run('git', ['tag', tag, '-m', tag]);
  console.log('New tag: ', tag);
  runHooks(plan, ['publish', 'postpublish']);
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
    const cliArchive = cliPlan ? join(temp, 'cli.tgz') : registryCli(cli, corePlan, temp);
    const coreArchive = join(temp, 'core.tgz');
    if (cliPlan) pack(cliDir, cliArchive);
    pack(coreDir, coreArchive);

    const verified = verifyRelease(coreArchive, cliArchive);
    requireIdentity(verified.cli, cli);
    if (corePlan) requireIdentity(verified.core, corePlan);
    if (cliPlan) publish(cliPlan, cliArchive);
    if (corePlan) publish(corePlan, coreArchive);
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
