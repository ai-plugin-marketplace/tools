import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const GIT_TIMEOUT_MS = 1_000;

// Keep these markers in sync with core's marketplace discovery.
const PLUGIN_MARKERS = [
  'aipm.config.ts',
  '.claude-plugin/plugin.json',
  '.codex-plugin/plugin.json',
  '.cursor-plugin/plugin.json',
  'gemini-extension.json',
  'POWER.md',
  'plugin.json',
  '.plugin/plugin.json',
];

function isDirectory(dir: string): boolean {
  return fs.existsSync(dir) && fs.statSync(dir).isDirectory();
}

function isPluginDirectory(candidate: string): boolean {
  if (!fs.lstatSync(candidate, { throwIfNoEntry: false })?.isDirectory()) return false;
  if (PLUGIN_MARKERS.some((marker) => fs.existsSync(path.join(candidate, marker)))) return true;
  const skills = path.join(candidate, 'skills');
  if (!isDirectory(skills)) return false;
  return fs
    .readdirSync(skills, { withFileTypes: true })
    .some(
      (entry) => entry.isDirectory() && fs.existsSync(path.join(skills, entry.name, 'SKILL.md')),
    );
}

export async function findNamedPlugin(name: string): Promise<string | undefined> {
  try {
    const cwd = process.cwd();
    const { stdout } = await exec('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
    const top = path.normalize(stdout.replace(/\n$/, ''));
    const relative = path.relative(top, cwd);
    if (
      !path.isAbsolute(top) ||
      path.isAbsolute(relative) ||
      relative.split(path.sep)[0] === '..'
    ) {
      return undefined;
    }

    for (let dir = cwd; ; dir = path.dirname(dir)) {
      if (
        fs.existsSync(path.join(dir, 'aipm.repo.ts')) ||
        fs.existsSync(path.join(dir, 'aipm.workspace.ts')) ||
        isDirectory(path.join(dir, 'plugins'))
      ) {
        // Use the installed core loader on a lookup without adding a package export.
        const loader = new URL(
          'pipeline/load-config.js',
          import.meta.resolve('@ai-plugin-marketplace/core'),
        );
        const { loadRepoConfig } = (await import(loader.href)) as {
          loadRepoConfig: (repoRoot: string) => Promise<{ pluginsRoot: string }>;
        };
        const { pluginsRoot } = await loadRepoConfig(dir);
        const candidate = path.join(dir, pluginsRoot, name);
        return isPluginDirectory(candidate) ? candidate : undefined;
      }
      if (path.relative(top, dir) === '') return undefined;
    }
  } catch {
    return undefined;
  }
}
