import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  hasErrorCode,
  OutputPathResolver,
  protectTempInputs,
  SymlinkLoopError,
} from './output-path.js';
import type { PathEntry } from './output-path.js';

/** Keep lookups under PATH_MAX when a readable relative link expands to a long spelling. */
function lookup<T>(file: string, operation: (spelling: string) => T): T {
  if (process.platform !== 'linux' || Buffer.byteLength(file) < 4096) return operation(file);
  let end = file.lastIndexOf(path.sep);
  while (end > 0 && Buffer.byteLength(file.slice(0, end)) >= 4096) {
    end = file.lastIndexOf(path.sep, end - 1);
  }
  if (end < 1) return operation(file);
  const fd = fs.openSync(file.slice(0, end), 0o10000000 | fs.constants.O_DIRECTORY);
  try {
    const spelling = `/proc/${String(process.pid)}/fd/${String(fd)}${file.slice(end)}`;
    return spelling.length < file.length ? lookup(spelling, operation) : operation(spelling);
  } finally {
    fs.closeSync(fd);
  }
}

/** Physical entries belonging to a plugin, including the route to its directory. */
export class SourceIdentityGuard {
  private readonly entries = new Map<string, { plugin: string; path: string }[]>();
  private readonly sourceEntries = new Set<string>();

  constructor(pluginDirs: readonly string[]) {
    const paths = new OutputPathResolver();
    for (const pluginDir of pluginDirs) {
      const plugin = path.basename(pluginDir);
      const visited = new Set<string>();
      const record = (file: string, stat: fs.BigIntStats, source = false): string => {
        const key = `${String(stat.dev)}:${String(stat.ino)}`;
        const owners = this.entries.get(key) ?? [];
        if (!owners.some((owner) => owner.plugin === plugin && owner.path === file)) {
          owners.push({ plugin, path: file });
          this.entries.set(key, owners);
        }
        if (source) this.sourceEntries.add(key);
        return key;
      };
      const recordRoute = (file: string): void => {
        let parent = path.dirname(file);
        for (;;) {
          record(
            parent,
            lookup(parent, (spelling) => fs.lstatSync(spelling, { bigint: true })),
          );
          const next = path.dirname(parent);
          if (next === parent) return;
          parent = next;
        }
      };
      const visit = (file: string, stat: fs.BigIntStats, owner = file): void => {
        const key = record(owner, stat, true);
        if (!stat.isDirectory() || visited.has(key)) return;
        visited.add(key);
        for (const name of lookup(file, (spelling) => fs.readdirSync(spelling))) {
          const child = path.join(file, name);
          const entry = lookup(child, (spelling) => fs.lstatSync(spelling, { bigint: true }));
          if (entry.isSymbolicLink()) {
            record(child, entry, true);
            follow(child);
          } else visit(child, entry);
        }
      };
      const follow = (file: string): void => {
        let location;
        try {
          location = paths.locate(file);
        } catch (error) {
          if (
            error instanceof SymlinkLoopError ||
            hasErrorCode(error, 'ENOENT', 'ENOTDIR', 'ENAMETOOLONG', 'ELOOP')
          )
            return;
          throw error;
        }
        const { destination, links, ascendedDirectories, entry } = location;
        if (entry.stat !== undefined) record(file, entry.stat, true);
        for (const step of [...links, ...ascendedDirectories]) {
          recordRoute(step.path);
          if (step.stat !== undefined) record(step.path, step.stat);
        }
        if (destination.stat === undefined) return;
        recordRoute(destination.path);
        if (destination.stat.isDirectory()) protectTempInputs([destination]);
        visit(destination.path, destination.stat, file);
      };
      follow(path.resolve(pluginDir));
    }
  }

  overlaps(entry: PathEntry): boolean {
    const { stat, ancestors } = entry;
    return (
      (stat !== undefined && this.entries.has(`${String(stat.dev)}:${String(stat.ino)}`)) ||
      ancestors.some((ancestor) => this.sourceEntries.has(ancestor))
    );
  }

  checkCreateParent(file: string): void {
    let parent = file;
    while (
      lookup(parent, (spelling) => fs.lstatSync(spelling, { throwIfNoEntry: false })) === undefined
    ) {
      const next = path.dirname(parent);
      if (next === parent) return;
      parent = next;
    }
    const stat = lookup(parent, (spelling) => fs.statSync(spelling, { bigint: true }));
    const key = `${String(stat.dev)}:${String(stat.ino)}`;
    if (!this.sourceEntries.has(key)) return;
    const owner = this.entries.get(key)?.[0];
    throw new Error(
      `Cannot create output in '${parent}': it belongs to plugin '${owner?.plugin ?? 'unknown'}'.`,
    );
  }

  check(file: string, ownGeneratedFile?: string): void {
    const stat = lookup(file, (spelling) =>
      fs.lstatSync(spelling, { bigint: true, throwIfNoEntry: false }),
    );
    if (stat === undefined) return;
    const owners = this.entries.get(`${String(stat.dev)}:${String(stat.ino)}`);
    if (owners === undefined) return;
    if (
      ownGeneratedFile !== undefined &&
      owners.every(({ path: owner }) => owner === ownGeneratedFile)
    )
      return;
    throw new Error(
      `Cannot change '${file}': it belongs to plugin '${owners[0]?.plugin ?? 'unknown'}'.`,
    );
  }

  /** Check every entry before a recursive removal; symbolic links are leaves. */
  checkTree(file: string): void {
    const stat = lookup(file, (spelling) => fs.lstatSync(spelling, { throwIfNoEntry: false }));
    if (stat === undefined) return;
    this.check(file);
    if (!stat.isDirectory()) return;
    for (const name of lookup(file, (spelling) => fs.readdirSync(spelling)))
      this.checkTree(path.join(file, name));
  }
}
