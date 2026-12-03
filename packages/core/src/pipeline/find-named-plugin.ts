import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Readable } from 'node:stream';

import { isPluginDirectory } from './discover.js';
import {
  AIPM_REPO_CONFIG_FILENAME,
  DEFAULT_REPO_CONFIG,
  hasRepoConfig,
  hasWorkspaceConfig,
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

function isBareName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name !== '' &&
    name !== '.' &&
    name !== '..' &&
    path.basename(name) === name
  );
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

/** Look for a missing bare plugin name under the nearest marketplace in this checkout. */
export function findNamedPlugin(name: unknown): string | Promise<string | undefined> | undefined {
  if (!isBareName(name)) return undefined;
  try {
    const dir = nearestLayout();
    if (dir === undefined) return undefined;
    if (!hasLoadableRepoConfig(dir)) return pluginAt(dir, DEFAULT_REPO_CONFIG.pluginsRoot, name);

    return readPluginsRoot(dir)
      .then((pluginsRoot) =>
        pluginsRoot === undefined ? undefined : pluginAt(dir, pluginsRoot, name),
      )
      .catch(() => undefined);
  } catch {
    // Keep the caller's missing-path diagnostic when the layout cannot be searched.
    return undefined;
  }
}

function nodeOptionsWithoutPreloads(options: string): string {
  // NODE_OPTIONS supports double-quoted paths with spaces.
  const args = options.match(/(?:[^ "\t]|"(?:[^"\\]|\\.)*")+/g) ?? [];
  const kept: string[] = [];
  let skipNext = false;
  for (const arg of args) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    const option = arg.replaceAll('"', '').replaceAll('_', '-');
    if (option === '--require' || option === '-r' || option === '--import') {
      skipNext = true;
    } else if (!/^(?:--require=|--import=|-r.)/.test(option)) {
      kept.push(arg);
    }
  }
  return kept.join(' ');
}

function readPluginsRoot(dir: string): Promise<string | undefined> {
  // Config imports during lookup belong to a separate Node process so neither
  // CommonJS nor ESM imports populate the operation's module cache.
  const resolutionFlags: string[] = [];
  const args = process.execArgv;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] ?? '';
    const [flag = '', value] = arg.split('=', 2);
    const option = flag.replaceAll('_', '-');
    const takesValue = [
      '--conditions',
      '-C',
      '--loader',
      '--experimental-loader',
      '--experimental-default-type',
      '--experimental-specifier-resolution',
    ].includes(option);
    if (takesValue) {
      resolutionFlags.push(arg);
      if (value === undefined) {
        resolutionFlags.push(...args.slice(index + 1, index + 2));
        index++;
      }
    } else if (
      value === undefined &&
      ['--require', '-r', '--import', '--eval', '-e', '--print', '-p'].includes(option)
    ) {
      index++;
    } else if (
      /^-C./.test(option) ||
      /^(?:--addons|--global-search-paths|--preserve-symlinks(?:-main)?|--(?:experimental-)?require-module|--experimental-(?:detect-module|strip-types|transform-types|addon-modules|wasm-modules|import-meta-resolve|network-imports))$/.test(
        option.replace(/^--no-/, '--'),
      )
    ) {
      resolutionFlags.push(arg);
    }
  }
  const loader = new URL('./load-config.js', import.meta.url);
  const script = `
    import { writeFileSync } from 'node:fs';
    import { loadPluginsRoot } from ${JSON.stringify(loader.href)};
    try {
      writeFileSync(3, await loadPluginsRoot(process.argv[1]));
    } catch {
      process.exitCode = 1;
    }
  `;
  const env = { ...process.env };
  if (env['NODE_OPTIONS'] !== undefined) {
    env['NODE_OPTIONS'] = nodeOptionsWithoutPreloads(env['NODE_OPTIONS']);
  }
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [...resolutionFlags, '--input-type=module', '--eval', script, '--', dir],
      {
        stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
        env,
      },
    );
    let pluginsRoot = '';
    // The fourth descriptor is the pipe written by the config loader.
    const result = child.stdio[3] as Readable;
    result.setEncoding('utf8').on('data', (chunk: string) => {
      pluginsRoot += chunk;
    });
    result.once('error', reject);
    child.once('error', reject);
    child.once('close', (code) => {
      resolve(code === 0 && pluginsRoot !== '' ? pluginsRoot : undefined);
    });
  });
}
