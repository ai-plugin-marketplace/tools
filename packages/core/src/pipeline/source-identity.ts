import * as fs from 'node:fs';
import * as path from 'node:path';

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
    for (const pluginDir of pluginDirs) {
      const plugin = path.basename(pluginDir);
      const record = (file: string): fs.BigIntStats => {
        const stat = lookup(file, (spelling) => fs.lstatSync(spelling, { bigint: true }));
        const key = `${String(stat.dev)}:${String(stat.ino)}`;
        const owners = this.entries.get(key) ?? [];
        owners.push({ plugin, path: file });
        this.entries.set(key, owners);
        return stat;
      };
      for (
        let ancestor = path.resolve(pluginDir);
        ancestor !== path.dirname(ancestor);
        ancestor = path.dirname(ancestor)
      ) {
        record(ancestor);
      }
      record(path.parse(pluginDir).root);
      const visit = (directory: string): void => {
        for (const name of lookup(directory, (spelling) => fs.readdirSync(spelling))) {
          const child = path.join(directory, name);
          const stat = record(child);
          this.sourceEntries.add(`${String(stat.dev)}:${String(stat.ino)}`);
          if (stat.isDirectory()) visit(child);
        }
      };
      // A configured plugin path may itself be a link. Record its target as well.
      const target = fs.statSync(pluginDir, { bigint: true });
      const targetKey = `${String(target.dev)}:${String(target.ino)}`;
      this.entries.set(targetKey, [
        ...(this.entries.get(targetKey) ?? []),
        { plugin, path: pluginDir },
      ]);
      this.sourceEntries.add(targetKey);
      visit(pluginDir);
    }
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
