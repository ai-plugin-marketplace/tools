import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';

export interface PathEntry {
  path: string;
  identity: string;
  ancestors: readonly string[];
  stat: fs.BigIntStats | undefined;
  /** An earlier bundle member, or null for an entry removed by bundle cleanup. */
  staged?: StagedBundleEntry | null;
  virtualDirectory?: true;
}

export interface StagedBundleEntry {
  name: string;
  source: string;
  directory?: StagedBundleDirectory;
}

interface StagedBundleDirectory {
  names: () => Iterable<string>;
  lookup: (name: string) => StagedBundleEntry | undefined;
}

export interface StagedDirectories {
  bundles: ReadonlyMap<string, StagedBundleEntry | null>;
  parents: ReadonlyMap<string, ReadonlySet<string>>;
}

export interface OutputPath {
  path: string;
  entry: PathEntry;
  destination: PathEntry;
  links: PathEntry[];
  ascendedDirectories: PathEntry[];
  blockedBy?: string;
}

export function containsPath(directory: PathEntry, candidate: PathEntry): boolean {
  return (
    directory.identity === candidate.identity || candidate.ancestors.includes(directory.identity)
  );
}

export function pathsOverlap(first: PathEntry, second: PathEntry): boolean {
  return containsPath(first, second) || containsPath(second, first);
}

function inode(stat: fs.BigIntStats): string {
  return String(stat.dev) + ':' + String(stat.ino);
}

const tempInputs = new AsyncLocalStorage<PathEntry[]>();

export function withBuildTemp<T>(operation: () => T): T {
  return tempInputs.run([], operation);
}

export function protectTempInputs(inputs: PathEntry[]): void {
  tempInputs.getStore()?.push(...inputs);
}

export function makeBuildTempDir(
  repoRoot: string,
  prefix: string,
  parents = [os.tmpdir(), ...(process.platform === 'win32' ? [] : ['/tmp'])],
): string {
  const resolver = new OutputPathResolver();
  const protectedPaths = tempInputs.getStore() ?? [];
  for (const parent of new Set(parents)) {
    try {
      const { destination } = resolver.locate(path.resolve(parent));
      if (!destination.stat?.isDirectory()) continue;
      if (
        protectedPaths.some((input) => containsPath(input, destination)) ||
        (path.dirname(repoRoot) !== repoRoot &&
          containsPath(resolver.locate(repoRoot).destination, destination))
      )
        continue;
      return fs.mkdtempSync(path.join(destination.path, prefix));
    } catch (error) {
      if (!hasErrorCode(error, 'EACCES', 'EPERM', 'ENOENT', 'EROFS')) throw error;
    }
  }
  throw new Error('No writable system temporary directory outside the plugin sources.');
}

export function hasErrorCode(error: unknown, ...codes: string[]): boolean {
  return error instanceof Error && 'code' in error && codes.includes(String(error.code));
}

export function inventoryAccess<T>(file: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (!hasErrorCode(error, 'EACCES', 'EPERM')) throw error;
    const blocked = (error as NodeJS.ErrnoException).path ?? file;
    throw new Error(`Cannot determine build output ownership at '${blocked}': access denied.`, {
      cause: error,
    });
  }
}

/**
 * Linux resolves a relative symlink target from its containing directory. Its expanded
 * absolute spelling can exceed PATH_MAX even when lookup through the symlink succeeds.
 * Use a directory descriptor for those lookups while keeping the physical spelling for
 * identity and ancestry checks.
 */
function lookup<T>(file: string, operation: (spelling: string) => T): T {
  if (process.platform !== 'linux' || Buffer.byteLength(file) < 4096) return operation(file);
  let end = file.lastIndexOf(path.sep);
  while (end > 0 && Buffer.byteLength(file.slice(0, end)) >= 4096) {
    end = file.lastIndexOf(path.sep, end - 1);
  }
  if (end < 1) return operation(file);
  // O_PATH opens the directory for lookup with search-only permissions.
  const fd = fs.openSync(file.slice(0, end), 0o10000000 | fs.constants.O_DIRECTORY);
  try {
    const spelling = `/proc/${String(process.pid)}/fd/${String(fd)}${file.slice(end)}`;
    return spelling.length < file.length ? lookup(spelling, operation) : operation(spelling);
  } finally {
    fs.closeSync(fd);
  }
}

export class SymlinkLoopError extends Error {}

/** Resolve directory entries before emission, including paths through symlinks. */
export class OutputPathResolver {
  locate(absPath: string, followLeaf = true, staged?: StagedDirectories): OutputPath {
    const links: PathEntry[] = [];
    const ascendedDirectories: PathEntry[] = [];
    let blockedBy: string | undefined;
    const root = (rootPath: string): PathEntry => {
      const stat = fs.lstatSync(rootPath, { bigint: true });
      return {
        path: rootPath,
        identity: inode(stat),
        ancestors: [],
        stat,
      };
    };

    const walk = (start: PathEntry, suffix: string, followLast: boolean): OutputPath => {
      const separator = process.platform === 'win32' ? /[\\/]+/ : /\/+/;
      const parts = suffix.split(separator);
      if (parts.at(-1) === '') parts[parts.length - 1] = '.';
      const segments = parts.filter(Boolean);
      let parent = start;
      let entry = start;
      for (const [index, name] of segments.entries()) {
        if (name === '.' || name === '..') {
          if (parent.stat?.isDirectory() || parent.virtualDirectory) {
            if (parent.staged === undefined && !parent.virtualDirectory) {
              lookup(parent.path + path.sep + name, (file) => fs.lstatSync(file));
            }
          } else {
            blockedBy ??= parent.path;
          }
          if (name === '..') {
            if (blockedBy === undefined) ascendedDirectories.push(parent);
            const upper = this.locate(path.dirname(parent.path), true, staged).destination;
            parent = upper;
            entry = upper;
          }
          continue;
        }

        const directory = parent;
        const stagedChild = directory.staged?.directory?.lookup(name);
        const entryPath = path.join(directory.path, stagedChild?.name ?? name);
        if (directory.stat !== undefined && !directory.stat.isDirectory()) {
          blockedBy ??= directory.path;
        }
        let stat =
          blockedBy === undefined && directory.stat !== undefined && directory.staged === undefined
            ? lookup(entryPath, (file) =>
                fs.lstatSync(file, { bigint: true, throwIfNoEntry: false }),
              )
            : undefined;
        const traversed = index < segments.length - 1;
        const identity =
          stat === undefined || (!stat.isDirectory() && stat.nlink > 1n)
            ? directory.identity + '/' + name
            : inode(stat);
        const stagedEntry =
          directory.staged === undefined ? staged?.bundles.get(identity) : (stagedChild ?? null);
        if (stagedEntry !== undefined) {
          stat =
            stagedEntry === null ? undefined : fs.lstatSync(stagedEntry.source, { bigint: true });
        }
        entry = {
          path: entryPath,
          identity,
          ancestors: [...directory.ancestors, directory.identity],
          stat,
          ...(stagedEntry === undefined ? {} : { staged: stagedEntry }),
          ...(stat === undefined && staged?.parents.has(identity)
            ? { virtualDirectory: true }
            : {}),
        };
        parent = entry;
        if (stat?.isSymbolicLink() && (followLast || traversed)) {
          links.push(entry);
          if (links.length > 40)
            throw new SymlinkLoopError("Too many symlinks resolving '" + absPath + "'.");
          const target = lookup(stagedEntry?.source ?? entryPath, (file) => fs.readlinkSync(file));
          const targetRoot = path.parse(target).root;
          const targetStart = path.isAbsolute(target) ? root(targetRoot) : directory;
          parent = walk(targetStart, target.slice(targetRoot.length), true).destination;
          if (traversed && !parent.stat?.isDirectory() && !parent.virtualDirectory) {
            blockedBy ??= entry.path;
          }
        }
      }
      return {
        path: absPath,
        entry,
        destination: parent,
        links,
        ascendedDirectories,
        ...(blockedBy === undefined ? {} : { blockedBy }),
      };
    };

    const rootPath = path.parse(absPath).root;
    return walk(root(rootPath), absPath.slice(rootPath.length), followLeaf);
  }
}
