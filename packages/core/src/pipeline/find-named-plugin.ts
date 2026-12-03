import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';

import { isPluginDirectory } from './discover.js';
import {
  AIPM_REPO_CONFIG_FILENAME,
  DEFAULT_REPO_CONFIG,
  hasRepoConfig,
  hasWorkspaceConfig,
  loadPluginsRoot,
} from './load-config.js';

const GIT_DEADLINE_MS = 5_000;
const gitTimedOut = Symbol('Git query timed out');

function canonicalGitPath(cwd: string, option: string): string | typeof gitTimedOut | undefined {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_TRACE')),
  );
  // Also disable Trace2 targets configured in Git's system or global config.
  env['GIT_TRACE2'] = env['GIT_TRACE2_EVENT'] = env['GIT_TRACE2_PERF'] = '0';
  const git = spawnSync('git', ['rev-parse', option], {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: GIT_DEADLINE_MS,
    killSignal: 'SIGKILL',
    windowsHide: true,
  });
  if ((git.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') return gitTimedOut;
  if (git.status !== 0 || !git.stdout.endsWith('\n')) return undefined;
  try {
    return fs.realpathSync.native(git.stdout.slice(0, -1));
  } catch {
    return undefined;
  }
}

interface Checkout {
  root: string;
  gitDir: string;
}

function checkoutAt(dir: string): Checkout | typeof gitTimedOut | undefined {
  const root = canonicalGitPath(dir, '--show-toplevel');
  if (typeof root !== 'string') return root;
  const gitDir = canonicalGitPath(dir, '--absolute-git-dir');
  if (typeof gitDir !== 'string') return gitDir;
  return { root, gitDir };
}

function isDirectory(filename: string): boolean {
  return fs.statSync(filename, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

function nearestLayout(): string | undefined {
  const cwd = fs.realpathSync.native(process.cwd());
  const checkout = checkoutAt(cwd);
  if (checkout === undefined || checkout === gitTimedOut) return undefined;
  const relative = path.relative(checkout.root, cwd);
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) {
    return undefined;
  }

  for (let dir = cwd; ; dir = path.dirname(dir)) {
    const current = dir === cwd ? checkout : checkoutAt(dir);
    if (current === gitTimedOut) return undefined;
    if (
      current?.root === checkout.root &&
      current.gitDir === checkout.gitDir &&
      (hasRepoConfig(dir) ||
        hasWorkspaceConfig(dir) ||
        (fs.existsSync(path.join(dir, DEFAULT_REPO_CONFIG.pluginsRoot)) &&
          isDirectory(path.join(dir, DEFAULT_REPO_CONFIG.pluginsRoot))))
    ) {
      return dir;
    }
    if (dir === checkout.root) return undefined;
  }
}

function hasLoadableRepoConfig(dir: string): boolean {
  const config = path.join(dir, AIPM_REPO_CONFIG_FILENAME);
  if (!fs.existsSync(config)) return false;
  const stat = fs.statSync(config);
  if (!stat.isFile() && !stat.isDirectory()) throw new Error('Invalid marketplace config file');
  return true;
}

function pluginAt(dir: string, pluginsRoot: string, name: string): string | undefined {
  const candidate = path.join(dir, pluginsRoot, name);
  return fs.lstatSync(candidate, { throwIfNoEntry: false })?.isDirectory() &&
    isPluginDirectory(candidate)
    ? candidate
    : undefined;
}

async function readPluginsRoot(repoRoot: string): Promise<string> {
  const { cache } = createRequire(import.meta.url);
  const loaded = new Set(Object.keys(cache));
  try {
    return await loadPluginsRoot(repoRoot);
  } finally {
    // jiti disables its module cache, but config imports can use Node's CommonJS cache.
    for (const filename of Object.keys(cache)) {
      if (!loaded.has(filename)) Reflect.deleteProperty(cache, filename);
    }
  }
}

/** Look for a missing bare plugin name under the nearest marketplace in this checkout. */
export async function findNamedPlugin(name: string): Promise<string | undefined> {
  try {
    const dir = nearestLayout();
    if (dir === undefined) return undefined;
    const pluginsRoot = hasLoadableRepoConfig(dir)
      ? await readPluginsRoot(dir)
      : DEFAULT_REPO_CONFIG.pluginsRoot;
    return pluginAt(dir, pluginsRoot, name);
  } catch {
    // Keep the caller's missing-path diagnostic when the layout cannot be searched.
    return undefined;
  }
}
