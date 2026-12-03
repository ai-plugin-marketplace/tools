import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  hasErrorCode,
  OutputPathResolver,
  protectTempInputs,
  SymlinkLoopError,
} from './output-path.js';
import type { PathEntry } from './output-path.js';

type EntryPath = string | Buffer;

/** Keep lookups under PATH_MAX when a readable relative link expands to a long spelling. */
function lookup<T>(file: EntryPath, operation: (spelling: EntryPath) => T): T {
  if (process.platform !== 'linux' || Buffer.byteLength(file) < 4096) return operation(file);
  const bytes = typeof file === 'string' ? Buffer.from(file) : file;
  const end = bytes.lastIndexOf(0x2f, 4095);
  if (end < 1) return operation(file);
  const fd = fs.openSync(bytes.subarray(0, end), 0o10000000 | fs.constants.O_DIRECTORY);
  try {
    const prefix = Buffer.from(`/proc/${String(process.pid)}/fd/${String(fd)}`);
    const shorter = Buffer.concat([prefix, bytes.subarray(end)]);
    const spelling = typeof file === 'string' ? shorter.toString() : shorter;
    return shorter.length < bytes.length ? lookup(spelling, operation) : operation(spelling);
  } finally {
    fs.closeSync(fd);
  }
}

export function sameEntry(entry: fs.BigIntStats | undefined, expected: fs.BigIntStats): boolean {
  return entry?.dev === expected.dev && entry.ino === expected.ino;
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
    const stat = this.readEntry(file);
    if (stat !== undefined) this.checkEntry(file, stat, ownGeneratedFile);
  }

  private readEntry(file: EntryPath): fs.BigIntStats | undefined {
    return lookup(file, (spelling) =>
      fs.lstatSync(spelling, { bigint: true, throwIfNoEntry: false }),
    );
  }

  /** Preserve on-disk names that cannot be represented as UTF-8 strings. */
  private children(file: EntryPath): EntryPath[] {
    const names = lookup(file, (spelling) => fs.readdirSync(spelling, { encoding: 'buffer' }));
    return names.map((name) => {
      const decoded = name.toString();
      if (typeof file === 'string' && name.equals(Buffer.from(decoded))) {
        return path.join(file, decoded);
      }
      const parent = typeof file === 'string' ? Buffer.from(file) : file;
      return Buffer.concat([parent, Buffer.from(path.sep), name]);
    });
  }

  private checkEntry(file: EntryPath, stat: fs.BigIntStats, ownGeneratedFile?: string): void {
    const owners = this.entries.get(`${String(stat.dev)}:${String(stat.ino)}`);
    if (owners === undefined) return;
    if (
      ownGeneratedFile !== undefined &&
      owners.every(({ path: owner }) => owner === ownGeneratedFile)
    )
      return;
    throw new Error(
      `Cannot change '${String(file)}': it belongs to plugin '${owners[0]?.plugin ?? 'unknown'}'.`,
    );
  }

  /** Check every entry before a recursive removal; symbolic links are leaves. */
  checkTree(file: EntryPath): void {
    const stat = this.readEntry(file);
    if (stat === undefined) return;
    this.checkEntry(file, stat);
    if (!stat.isDirectory()) return;
    for (const child of this.children(file)) this.checkTree(child);
  }

  private checkRemoval(file: EntryPath, expected?: fs.BigIntStats): fs.BigIntStats | undefined {
    const stat = this.readEntry(file);
    if (stat !== undefined) this.checkEntry(file, stat);
    if (expected !== undefined && !sameEntry(stat, expected)) {
      throw new Error(`Cannot remove '${String(file)}': the build output entry changed.`);
    }
    return stat;
  }

  removeFile(file: string, expected?: fs.BigIntStats): void {
    if (this.checkRemoval(file, expected) !== undefined) {
      lookup(file, (spelling) => {
        fs.unlinkSync(spelling);
      });
    }
  }

  /** Check each entry at removal time, including the directory after removing its children. */
  removeTree(file: EntryPath, staged?: ReadonlyMap<string, fs.BigIntStats>): void {
    const expected = typeof file === 'string' ? staged?.get(file) : undefined;
    const stat = this.checkRemoval(file, expected);
    if (stat === undefined) return;
    if (!stat.isDirectory()) {
      lookup(file, (spelling) => {
        fs.unlinkSync(spelling);
      });
      return;
    }
    for (const child of this.children(file)) this.removeTree(child, staged);
    this.checkRemoval(file, stat);
    lookup(file, (spelling) => {
      fs.rmdirSync(spelling);
    });
  }
}
