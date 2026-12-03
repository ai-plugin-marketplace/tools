import * as fs from 'node:fs';
import { Module, createRequire } from 'node:module';
import * as path from 'node:path';
import type { TransformOptions, TransformResult } from 'jiti';

import { isPluginDirectory } from './discover.js';
import {
  AIPM_REPO_CONFIG_FILENAME,
  DEFAULT_REPO_CONFIG,
  hasRepoConfig,
  hasWorkspaceConfig,
  loadPluginsRoot,
} from './load-config.js';

interface Checkout {
  root: string;
  gitDir: string;
}

function readGitFile(filename: string): string {
  if (!fs.statSync(filename).isFile()) throw new Error('Expected a regular Git file');
  return fs.readFileSync(filename, 'utf8').trimEnd();
}

function checkoutAt(cwd: string): Checkout | undefined {
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    const marker = path.join(dir, '.git');
    const stat = fs.lstatSync(marker, { throwIfNoEntry: false });
    if (stat !== undefined) return readCheckout(dir, marker);
    if (dir === path.dirname(dir)) return undefined;
  }
}

function readCheckout(dir: string, marker: string): Checkout | undefined {
  let gitDir = marker;
  if (!isDirectory(marker)) {
    const match = /^gitdir: (.+)$/.exec(readGitFile(marker));
    if (match?.[1] === undefined) return undefined;
    gitDir = path.resolve(dir, match[1]);
  }
  if (!isDirectory(gitDir) || !fs.existsSync(path.join(gitDir, 'HEAD'))) return undefined;
  gitDir = fs.realpathSync.native(gitDir);

  const commonDirFile = path.join(gitDir, 'commondir');
  const commonDir = fs.existsSync(commonDirFile)
    ? path.resolve(gitDir, readGitFile(commonDirFile))
    : gitDir;
  const configFile = path.join(commonDir, 'config');
  const config = fs.existsSync(configFile) ? readGitFile(configFile) : '';
  let coreSection = false;
  let worktree = dir;
  for (const line of config.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) coreSection = /^\s*\[core\]/i.test(line);
    if (!coreSection) continue;
    if (/^\s*bare\s*=\s*(?:true|yes|on|1)\s*(?:[;#].*)?$/i.test(line)) return undefined;
    const match = /^\s*worktree\s*=\s*(?:"([^"]+)"|([^;#]+))/i.exec(line);
    const configured = match?.[1] ?? match?.[2]?.trimEnd();
    if (configured !== undefined) worktree = path.resolve(gitDir, configured);
  }
  if (!isDirectory(worktree)) return undefined;
  return { root: fs.realpathSync.native(worktree), gitDir };
}

function isDirectory(filename: string): boolean {
  return fs.statSync(filename, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

function nearestLayout(): string | undefined {
  const cwd = fs.realpathSync.native(process.cwd());
  const checkout = checkoutAt(cwd);
  if (checkout === undefined) return undefined;
  const relative = path.relative(checkout.root, cwd);
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) {
    return undefined;
  }

  for (let dir = cwd; ; dir = path.dirname(dir)) {
    const current = dir === cwd ? checkout : checkoutAt(dir);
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

async function readPluginsRoot(dir: string): Promise<string> {
  const require = createRequire(import.meta.url);
  const cache = require.cache;
  const modules = new Map(Object.entries(cache));
  const { _pathCache: paths } = Module as typeof Module & {
    _pathCache?: Record<string, string>;
  };
  const resolvedPaths = new Set(Object.keys(paths ?? {}));
  let transform: ((options: TransformOptions) => TransformResult) | undefined;
  try {
    return await loadPluginsRoot(dir, (options) => {
      // Use jiti’s transformer without initializing the shared lazy transformer in its entry point.
      if (transform === undefined) {
        const jitiRoot = path.dirname(require.resolve('jiti/package.json'));
        const entry = path.join(jitiRoot, 'lib/jiti.mjs');
        transform = createRequire(entry)('../dist/babel.cjs') as NonNullable<typeof transform>;
      }
      return transform(options);
    });
  } finally {
    for (const filename of Object.keys(cache)) {
      if (!modules.has(filename)) Reflect.deleteProperty(cache, filename);
    }
    for (const [filename, module] of modules) {
      cache[filename] = module;
    }
    if (paths !== undefined) {
      for (const key of Object.keys(paths)) {
        if (!resolvedPaths.has(key)) Reflect.deleteProperty(paths, key);
      }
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
