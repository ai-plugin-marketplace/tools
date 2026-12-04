import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const env = { ...process.env };
delete env.AIPM_MAIN_CORE_ENTRY;
delete env.AIPM_MAIN_CLI_ENTRY;
delete env.AIPM_MAIN_CORE_REVISION;

const [pnpm, ...pnpmArgs] = process.env.npm_execpath
  ? [process.execPath, process.env.npm_execpath]
  : ['pnpm'];

function runPnpm(args, options = {}) {
  execFileSync(pnpm, [...pnpmArgs, ...args], { stdio: 'inherit', ...options });
}

function mainRevision() {
  const worktree = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
    encoding: 'utf8',
    env: { ...env, LC_ALL: 'C' },
  });
  if (worktree.error?.code === 'ENOENT') return undefined;
  if (worktree.error) throw worktree.error;
  if (worktree.status === 128 && worktree.stderr.startsWith('fatal: not a git repository')) {
    return undefined;
  }
  if (worktree.status !== 0) throw new Error(worktree.stderr.trim());
  if (worktree.stdout.trim() !== 'true') return undefined;

  try {
    return execFileSync('git', ['rev-parse', '--verify', '--quiet', 'origin/main^{commit}'], {
      encoding: 'utf8',
    }).trim();
  } catch (error) {
    if (error.code !== 'ENOENT' && error.status !== 1) throw error;
    return undefined;
  }
}

function run() {
  const revision = mainRevision();
  if (revision === undefined) {
    const message = 'Compiled parity needs origin/main. Fetch it with git fetch origin main.';
    if (env.CI !== undefined || env.AIPM_REQUIRE_MAIN_PARITY === '1') throw new Error(message);
    console.warn(`Skipping compiled origin/main parity. ${message}`);
    runPnpm(['exec', 'nx', ...args], { env });
    return;
  }

  const baseline = mkdtempSync(join(tmpdir(), 'aipm-main-core-'));
  let checkedOut = false;
  try {
    execFileSync('git', ['worktree', 'add', '--detach', baseline, revision], { stdio: 'inherit' });
    checkedOut = true;
    const baselineEnv = { ...env, HUSKY: '0' };
    runPnpm(['install', '--frozen-lockfile'], { cwd: baseline, env: baselineEnv });
    runPnpm(
      [
        '--filter',
        '@ai-plugin-marketplace/core',
        '--filter',
        '@ai-plugin-marketplace/cli',
        '-r',
        'build',
      ],
      {
        cwd: baseline,
        env: baselineEnv,
      },
    );
    const entry = join(baseline, 'packages/core/dist/index.js');
    const cli = join(baseline, 'packages/cli/dist/bin.js');
    if (!statSync(entry).isFile()) throw new Error(`Expected compiled main core at ${entry}`);
    if (!statSync(cli).isFile()) throw new Error(`Expected compiled main CLI at ${cli}`);
    runPnpm(['exec', 'nx', ...args], {
      env: {
        ...env,
        AIPM_MAIN_CORE_ENTRY: entry,
        AIPM_MAIN_CLI_ENTRY: cli,
        AIPM_MAIN_CORE_REVISION: revision,
      },
    });
  } finally {
    if (checkedOut) {
      execFileSync('git', ['worktree', 'remove', '--force', baseline], { stdio: 'inherit' });
    } else {
      rmSync(baseline, { recursive: true, force: true });
    }
  }
}

try {
  run();
} catch (error) {
  console.error(error.message);
  process.exitCode = error.status ?? 1;
}
