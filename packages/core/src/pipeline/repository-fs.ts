import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as nodeFs from 'node:fs';
import * as path from 'node:path';
import { parse as parseYaml } from 'yaml';

import { invalidRepositoryInput, isRepositoryObject } from './repository-input.js';

import { AIPM_CONFIG_FILENAME, hasRepoConfig, loadRepoConfig } from './load-config.js';
import type { Discovery } from './discover.js';
import type { BuildFreshnessIoFinding } from './types.js';

const repositoryRead = Symbol('repository read');

class RepositoryResult<Kind extends string, Data> {
  readonly #kind: Kind;
  readonly #data: Data;

  constructor(producer: typeof repositoryRead, kind: Kind, data: Data) {
    if (producer !== repositoryRead) throw invalidRepositoryInput(kind);
    this.#kind = kind;
    this.#data = Buffer.isBuffer(data) ? data : Object.freeze(data);
    Object.freeze(this);
  }

  static read<Kind extends string, Data>(value: RepositoryResult<Kind, Data>, kind: Kind): Data {
    if (!isRepositoryObject(value) || !(#kind in value) || value.#kind !== kind) {
      throw invalidRepositoryInput(kind);
    }
    return value.#data;
  }
}
Object.freeze(RepositoryResult.prototype);
Object.freeze(RepositoryResult);

export type { RepositoryResult };

export type RepositoryText = RepositoryResult<'text', string>;
export type RepositoryBytes = RepositoryResult<'bytes', Buffer>;
type RepositoryListing<T> = RepositoryResult<'listing', readonly T[]>;
export type RepositoryPresence = RepositoryResult<'presence', boolean>;
type RepositoryOptional<T> = RepositoryResult<'optional', T | undefined>;
type RepositoryPath = RepositoryResult<'path', string>;
type OutputDescriptor = RepositoryResult<'output descriptor', { fd: number; file: string }>;
type RepositoryStat = RepositoryResult<
  'stat',
  {
    readonly mode: number;
    readonly directory: boolean;
    readonly file: boolean;
    readonly symbolicLink: boolean;
  }
>;
export type Dirent = RepositoryResult<
  'directory entry',
  {
    readonly name: string;
    readonly directory: boolean;
    readonly file: boolean;
    readonly symbolicLink: boolean;
  }
>;
export function repositoryText(value: RepositoryText): string {
  return RepositoryResult.read(value, 'text');
}

export function repositoryBytesEqual(left: RepositoryBytes, right: RepositoryBytes): boolean {
  return RepositoryResult.read(left, 'bytes').equals(RepositoryResult.read(right, 'bytes'));
}

export function repositoryBytesMatchArtifact(value: RepositoryBytes, generated: Buffer): boolean {
  return RepositoryResult.read(value, 'bytes').equals(generated);
}

export function repositoryListing<T>(value: RepositoryListing<T>): readonly T[] {
  return RepositoryResult.read(value, 'listing');
}

export function repositoryPresence(value: RepositoryPresence): boolean {
  return RepositoryResult.read(value, 'presence');
}

function optionalResult<T>(value: T | undefined): RepositoryOptional<T> {
  return new RepositoryResult(repositoryRead, 'optional', value);
}

export function repositoryOptional<T>(value: RepositoryOptional<T>): T | undefined {
  return RepositoryResult.read(value, 'optional');
}

export function repositoryPath(value: RepositoryPath): string {
  return RepositoryResult.read(value, 'path');
}

export function repositoryStat(value: RepositoryStat) {
  return RepositoryResult.read(value, 'stat');
}

export function repositoryDirent(value: Dirent) {
  return RepositoryResult.read(value, 'directory entry');
}

export function parseRepositoryJson(contents: RepositoryText): unknown {
  return JSON.parse(repositoryText(contents));
}

export function parseRepositoryYaml(
  contents: RepositoryText,
  start?: number,
  end?: number,
): unknown {
  return parseYaml(repositoryText(contents).slice(start, end));
}

function describeRepositoryError(error: unknown, fallback: string): string {
  try {
    const message = error instanceof Error ? error.message : String(error);
    return typeof message === 'string' ? message : fallback;
  } catch {
    return fallback;
  }
}

function repositoryErrorCode(error: unknown): string | undefined {
  try {
    const code: unknown =
      error instanceof Error ? Object.getOwnPropertyDescriptor(error, 'code')?.value : undefined;
    return typeof code === 'string' ? code : undefined;
  } catch {
    return undefined;
  }
}

interface RepositoryIo {
  failFast?: (() => boolean) | undefined;
  failures: Map<string, string>;
  errors: Set<unknown>;
  outputErrors: Map<unknown, string>;
}

export function observeRepositoryIo() {
  const io: RepositoryIo = {
    failures: new Map(),
    errors: new Set(),
    outputErrors: new Map(),
  };
  const fs = createObservingReader(io);
  return Object.freeze({
    fs,
    hasFailures: () => io.failures.size > 0,
    findings: (): BuildFreshnessIoFinding[] =>
      Array.from(io.failures.values(), (message) => ({
        severity: 'hard',
        code: 'freshness-io',
        message,
      })),
  });
}

type RepositoryOperations = ReturnType<typeof createRepositoryFs>;
const readerProducer = Symbol('repository reader');

class RepositoryReader {
  readonly #io: RepositoryIo | undefined;
  readonly #invocation: object;

  constructor(producer: typeof readerProducer, io?: RepositoryIo) {
    if (producer !== readerProducer) throw invalidRepositoryInput('reader');
    this.#io = io;
    this.#invocation = Object.freeze({});
  }

  static scope(producer: typeof readerProducer, reader: RepositoryReader) {
    if (producer !== readerProducer || !isRepositoryObject(reader) || !(#invocation in reader)) {
      throw invalidRepositoryInput('reader');
    }
    return { io: reader.#io, invocation: reader.#invocation };
  }
}

class LegacyReader extends RepositoryReader {
  readonly #legacy = true;

  static verify(reader: unknown): reader is LegacyRepositoryFs {
    return isRepositoryObject(reader) && #legacy in reader;
  }
}

class ObservingReader extends RepositoryReader {
  readonly #observing = true;

  static verify(reader: unknown): reader is ObservingRepositoryFs {
    return isRepositoryObject(reader) && #observing in reader;
  }
}

class SharedReader extends RepositoryReader {
  readonly #shared = true;

  get shared(): boolean {
    return this.#shared;
  }
}

for (const Reader of [RepositoryReader, LegacyReader, ObservingReader, SharedReader]) {
  Object.freeze(Reader.prototype);
  Object.freeze(Reader);
}

type LegacyRepositoryFs = LegacyReader & Readonly<RepositoryOperations>;
export type ObservingRepositoryFs = ObservingReader & Readonly<RepositoryOperations>;
export type InvocationRepositoryFs = LegacyRepositoryFs | ObservingRepositoryFs;

function createLegacyReader(): LegacyRepositoryFs {
  const reader = Object.assign(new LegacyReader(readerProducer), createRepositoryFs());
  Object.freeze(reader);
  return reader;
}

function createObservingReader(io: RepositoryIo): ObservingRepositoryFs {
  const reader = Object.assign(new ObservingReader(readerProducer, io), createRepositoryFs(io));
  Object.freeze(reader);
  return reader;
}

type SharedRepositoryFs = SharedReader & Readonly<RepositoryOperations>;

function createSharedReader(): SharedRepositoryFs {
  const reader = Object.assign(new SharedReader(readerProducer), createRepositoryFs());
  Object.freeze(reader);
  return reader;
}

export const repositoryFs = createSharedReader();

/** Use the repository reader without recording I/O findings. */
export function createValidationReader(): LegacyRepositoryFs {
  return createLegacyReader();
}

export function requireRepositoryReader(reader: InvocationRepositoryFs): void {
  if (!ObservingReader.verify(reader) && !LegacyReader.verify(reader))
    throw invalidRepositoryInput('reader');
}

export function requireObservingRepositoryReader(reader: ObservingRepositoryFs): void {
  if (!ObservingReader.verify(reader)) throw invalidRepositoryInput('observing reader');
}

export function isObservingRepositoryReader(
  reader: InvocationRepositoryFs,
): reader is ObservingRepositoryFs {
  return ObservingReader.verify(reader);
}

export function repositoryInvocation(reader: InvocationRepositoryFs): object {
  requireRepositoryReader(reader);
  return RepositoryReader.scope(readerProducer, reader).invocation;
}

/** Validation reloads plugin configs at each phase, as it does when called on its own. */
export function nextRepositoryReadPhase(
  reader: ObservingRepositoryFs,
  failFast?: () => boolean,
): ObservingRepositoryFs;
export function nextRepositoryReadPhase(
  reader: InvocationRepositoryFs,
  failFast?: () => boolean,
): InvocationRepositoryFs;
export function nextRepositoryReadPhase(
  reader: InvocationRepositoryFs,
  failFast?: () => boolean,
): InvocationRepositoryFs {
  requireRepositoryReader(reader);
  if (!ObservingReader.verify(reader)) return createLegacyReader();
  const { io } = RepositoryReader.scope(readerProducer, reader);
  if (io === undefined) throw invalidRepositoryInput('observing reader');
  return createObservingReader({ ...io, failFast });
}

function isObservedIoError(io: RepositoryIo | undefined, error: unknown): boolean {
  if (io === undefined) return false;
  const seen = new Set<unknown>();
  while (!seen.has(error)) {
    if (io.errors.has(error)) return true;
    seen.add(error);
    try {
      if (!(error instanceof Error)) return false;
      const cause: unknown = error.cause;
      if (cause === undefined) return false;
      error = cause;
    } catch {
      return false;
    }
  }
  return false;
}

export function isRepositoryReadError(reader: InvocationRepositoryFs, error: unknown): boolean {
  return isObservedIoError(RepositoryReader.scope(readerProducer, reader).io, error);
}

export function isRepositoryWriteError(reader: InvocationRepositoryFs, error: unknown): boolean {
  return RepositoryReader.scope(readerProducer, reader).io?.outputErrors.has(error) === true;
}

export function validationFailure(
  reader: ObservingRepositoryFs,
  error: unknown,
  targetPath: string,
): BuildFreshnessIoFinding {
  const { io } = RepositoryReader.scope(readerProducer, reader);
  const file = io?.outputErrors.get(error) ?? path.resolve(targetPath);
  const reason = describeRepositoryError(error, 'Validation failed');
  return { severity: 'hard', code: 'freshness-io', message: `${reason} ('${file}')` };
}

function copyFailedReadingSource(
  error: unknown,
  source: string,
  record: (error: unknown, file: string) => void,
  native = { open: nodeFs.openSync, read: nodeFs.readSync, close: nodeFs.closeSync },
): boolean {
  if (error instanceof Error && 'resource' in error && typeof error.resource === 'string') {
    return error.resource === source;
  }

  // Native copyfile errors can name both endpoints without saying which operation failed.
  // Read the source separately to identify any source failure.
  const code = repositoryErrorCode(error);
  if (code === undefined) return false;
  let fd: number | undefined;
  try {
    fd = native.open(source, nodeFs.constants.O_RDONLY | nodeFs.constants.O_NONBLOCK);
    const buffer = Buffer.alloc(64 * 1024);
    while (native.read(fd, buffer) !== 0) {
      // Read through EOF to check for errors beyond the first block.
    }
  } catch (readError) {
    record(readError, source);
    return repositoryErrorCode(readError) === code;
  } finally {
    if (fd !== undefined) {
      try {
        native.close(fd);
      } catch {
        // Preserve the original copyfile error.
      }
    }
  }
  return false;
}

export function continueAfterRepositoryReadError(
  reader: InvocationRepositoryFs,
  error: unknown,
): boolean {
  const { io } = RepositoryReader.scope(readerProducer, reader);
  return continueAfterReadError(io, error);
}

function continueAfterReadError(io: RepositoryIo | undefined, error: unknown): boolean {
  return isObservedIoError(io, error) && io?.failFast?.() !== true;
}

type NormalizerFsMethod =
  | 'existsSync'
  | 'statSync'
  | 'lstatSync'
  | 'readdirSync'
  | 'readFileSync'
  | 'openSync'
  | 'fstatSync'
  | 'realpathSync'
  | 'closeSync'
  | 'mkdirSync'
  | 'rmSync'
  | 'writeFileSync'
  | 'copyFileSync';

function createRepositoryFs(io?: RepositoryIo) {
  const observing = io !== undefined;
  let presenceFailures = 0;

  function record(error: unknown, failedPath: string): void {
    if (io === undefined) return;
    io.errors.add(error);
    const reason = describeRepositoryError(error, 'Could not read repository input');
    const key = failedPath + '\0' + (repositoryErrorCode(error) ?? reason);
    if (!io.failures.has(key)) {
      io.failures.set(key, `${reason} ('${failedPath}')`);
    }
  }

  function observe<T>(file: string, operation: () => T, optional = false): T {
    if (io === undefined) return operation();
    try {
      return operation();
    } catch (error) {
      if (!(optional && isMissing(error))) record(error, file);
      throw error;
    }
  }

  function write<T>(file: string, operation: () => T): T {
    if (io === undefined) return operation();
    try {
      return operation();
    } catch (error) {
      io.outputErrors.set(error, file);
      throw error;
    }
  }

  function isMissing(error: unknown): boolean {
    return repositoryErrorCode(error) === 'ENOENT';
  }

  const allowMissing = { throwIfNoEntry: false } as const;

  function existsSync(file: string): RepositoryPresence {
    return new RepositoryResult(
      repositoryRead,
      'presence',
      observe(file, () => nodeFs.existsSync(file)),
    );
  }

  function lookupPresence(
    file: string,
    report: boolean,
    exists = nodeFs.existsSync,
    stat = nodeFs.statSync,
    discovery = true,
  ): boolean {
    const present = observe(file, () => exists(file));
    if (present || io === undefined || !report) return present;
    try {
      stat(file, allowMissing);
    } catch (error) {
      const code = repositoryErrorCode(error);
      if (
        code !== 'ENOENT' &&
        code !== 'ENOTDIR' &&
        (discovery || (code !== 'ELOOP' && code !== 'ERR_INVALID_ARG_VALUE'))
      ) {
        presenceFailures++;
        record(error, file);
      }
    }
    return present;
  }

  /**
   * Normalizer 0.3 uses the synchronous Node filesystem exports. Observe its
   * operations for this call and restore both export views before returning.
   */
  function observeNormalizer<T>(operation: () => T, destination?: string): T {
    if (io === undefined) return operation();

    const restore: (() => void)[] = [];
    const restoreDefault: (() => void)[] = [];
    const descriptors = new Map<number, string>();
    // A normalizer validator can treat an absent input as optional. A
    // missing-input error that escapes the call is a failed read.
    const missingInputs = new Map<unknown, string>();
    const { outputErrors } = io;
    const stat = nodeFs.statSync;
    const open = nodeFs.openSync;
    const read = nodeFs.readSync;
    const close = nodeFs.closeSync;

    function install<K extends NormalizerFsMethod>(
      key: K,
      wrapper: (original: (typeof nodeFs)[K]) => (typeof nodeFs)[K],
    ): void {
      const currentNamed = nodeFs[key];
      const currentDefault = fs[key];
      restore.push(() => {
        fs[key] = currentNamed;
      });
      restoreDefault.push(() => {
        fs[key] = currentDefault;
      });
      fs[key] = wrapper(currentNamed);
    }

    function input<T extends (...args: never[]) => unknown>(original: T, trackFd = false): T {
      return new Proxy(original, {
        apply(target, receiver: unknown, args: unknown[]): unknown {
          const file = typeof args[0] === 'number' ? descriptors.get(args[0]) : args[0];
          try {
            const result: unknown = Reflect.apply(target, receiver, args);
            if (trackFd && typeof file === 'string' && typeof result === 'number') {
              descriptors.set(result, file);
            }
            return result;
          } catch (error) {
            if (typeof file === 'string') {
              const code = repositoryErrorCode(error);
              if (code === 'ENOENT' || code === 'ENOTDIR') missingInputs.set(error, file);
              else if (code !== 'ERR_INVALID_ARG_VALUE') record(error, file);
            }
            throw error;
          }
        },
      });
    }

    function output<T extends (...args: never[]) => unknown>(original: T): T {
      return new Proxy(original, {
        apply(target, receiver: unknown, args: unknown[]): unknown {
          const file = args[0];
          const call = (): unknown => {
            const value: unknown = Reflect.apply(target, receiver, args);
            return value;
          };
          return typeof file === 'string' ? write(file, call) : call();
        },
      });
    }

    try {
      install(
        'existsSync',
        (exists) => (file) =>
          typeof file === 'string' ? lookupPresence(file, true, exists, stat, false) : exists(file),
      );
      install('statSync', input);
      install('lstatSync', input);
      install('readdirSync', input);
      install('readFileSync', input);
      install('openSync', (method) => input(method, true));
      install('fstatSync', input);
      install('realpathSync', (realpath) =>
        Object.assign(input(realpath.bind(undefined)), {
          native: input(realpath.native),
        }),
      );
      install('closeSync', (nativeClose) => (fd) => {
        try {
          input(nativeClose)(fd);
        } finally {
          descriptors.delete(fd);
        }
      });

      if (destination !== undefined) {
        install('mkdirSync', output);
        install('rmSync', output);
        install('writeFileSync', output);
        install('copyFileSync', (copy) => (source, dest, mode) => {
          try {
            copy(source, dest, mode);
          } catch (error) {
            if (
              typeof source === 'string' &&
              copyFailedReadingSource(error, source, record, { open, read, close })
            ) {
              record(error, source);
            } else {
              outputErrors.set(error, String(dest));
            }
            throw error;
          }
        });
      }

      syncBuiltinESMExports();
      return operation();
    } catch (error) {
      const missing = missingInputs.get(error);
      if (missing !== undefined) record(error, missing);
      throw error;
    } finally {
      for (const reset of restore) reset();
      syncBuiltinESMExports();
      for (const reset of restoreDefault) reset();
    }
  }

  function statResult(stat: fs.Stats): RepositoryStat {
    return new RepositoryResult(repositoryRead, 'stat', {
      mode: stat.mode,
      directory: stat.isDirectory(),
      file: stat.isFile(),
      symbolicLink: stat.isSymbolicLink(),
    });
  }

  function statSync(file: string): RepositoryStat;
  function statSync(
    file: string,
    options: { throwIfNoEntry: false },
  ): RepositoryOptional<RepositoryStat>;
  function statSync(
    file: string,
    options?: { throwIfNoEntry: false },
  ): RepositoryStat | RepositoryOptional<RepositoryStat> {
    if (options === undefined) return statResult(observe(file, () => nodeFs.statSync(file)));
    const stat = observe(file, () => nodeFs.statSync(file, options));
    return optionalResult(stat === undefined ? undefined : statResult(stat));
  }

  function readFileSync(file: string): RepositoryBytes;
  function readFileSync(file: string, encoding: BufferEncoding): RepositoryText;
  function readFileSync(file: string, encoding?: BufferEncoding): RepositoryText | RepositoryBytes {
    if (encoding !== undefined) {
      return new RepositoryResult(
        repositoryRead,
        'text',
        observe(file, () => nodeFs.readFileSync(file, encoding)),
      );
    }
    return new RepositoryResult(
      repositoryRead,
      'bytes',
      observe(file, () => nodeFs.readFileSync(file)),
    );
  }

  /** Keep independent checks running only in validation phases that can recover. */
  function readTextForValidation(file: string): RepositoryOptional<RepositoryText> {
    try {
      return optionalResult(readFileSync(file, 'utf-8'));
    } catch (error) {
      if (!continueAfterReadError(io, error)) throw error;
      return optionalResult(undefined);
    }
  }

  function readdirSync(dir: string): RepositoryListing<string>;
  function readdirSync(dir: string, options: { withFileTypes: true }): RepositoryListing<Dirent>;
  function readdirSync(
    dir: string,
    options?: { withFileTypes: true },
  ): RepositoryListing<string> | RepositoryListing<Dirent> {
    if (options === undefined) {
      return new RepositoryResult(
        repositoryRead,
        'listing',
        observe(dir, () => nodeFs.readdirSync(dir)),
      );
    }
    const entries = observe(dir, () => nodeFs.readdirSync(dir, options));
    return new RepositoryResult(
      repositoryRead,
      'listing',
      entries.map(
        (entry): Dirent =>
          new RepositoryResult(repositoryRead, 'directory entry', {
            name: entry.name,
            directory: entry.isDirectory(),
            file: entry.isFile(),
            symbolicLink: entry.isSymbolicLink(),
          }),
      ),
    );
  }

  function isFileEntry(entry: Dirent, extension: string): RepositoryPresence {
    const data = repositoryDirent(entry);
    return new RepositoryResult(
      repositoryRead,
      'presence',
      data.file && data.name.endsWith(extension),
    );
  }

  function directoryExists(dir: string): RepositoryPresence {
    return new RepositoryResult(
      repositoryRead,
      'presence',
      repositoryPresence(existsSync(dir)) && repositoryStat(statSync(dir)).directory,
    );
  }

  function collectFilesRelative(dir: string): string[] {
    if (!repositoryPresence(existsSync(dir))) return [];
    const files: string[] = [];
    for (const result of repositoryListing(readdirSync(dir, { withFileTypes: true }))) {
      const entry = repositoryDirent(result);
      if (entry.directory) {
        for (const child of collectFilesRelative(path.join(dir, entry.name))) {
          files.push(path.join(entry.name, child));
        }
      } else {
        files.push(entry.name);
      }
    }
    return files;
  }

  const adapter = {
    discoveryPresence(file: string, report = true): RepositoryPresence {
      return new RepositoryResult(repositoryRead, 'presence', lookupPresence(file, report));
    },
    discoveryFailures(): number {
      return presenceFailures;
    },
    runNormalizerBundle(
      source: string,
      destination: string,
      bundle: (source: string, destination: string) => unknown,
    ): void {
      observeNormalizer(() => bundle(source, destination), destination);
    },
    runNormalizerValidation<T>(validate: () => T): T {
      return observeNormalizer(validate);
    },
    lstatSync(file: string): RepositoryOptional<RepositoryStat> {
      const stat = observe(file, () => nodeFs.lstatSync(file, allowMissing));
      return optionalResult(stat === undefined ? undefined : statResult(stat));
    },
    readlinkSync(file: string): RepositoryPath {
      return new RepositoryResult(
        repositoryRead,
        'path',
        observe(file, () => nodeFs.readlinkSync(file)),
      );
    },
    symlinkSync(target: string, file: string): void {
      write(file, () => {
        nodeFs.symlinkSync(target, file);
      });
    },
    unlinkSync(file: string): void {
      write(file, () => {
        nodeFs.unlinkSync(file);
      });
    },
    cpSync(source: string, destination: string, options: fs.CopySyncOptions): void {
      write(destination, () => {
        nodeFs.cpSync(source, destination, options);
      });
    },
    listGitFiles(repoRoot: string, pattern: string): RepositoryOptional<RepositoryListing<string>> {
      try {
        const files = execFileSync(
          'git',
          ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', pattern],
          {
            cwd: repoRoot,
            encoding: 'utf-8',
            stdio: ['ignore', 'pipe', 'ignore'],
            maxBuffer: 1 << 26,
          },
        ).split('\0');
        return optionalResult(new RepositoryResult(repositoryRead, 'listing', files));
      } catch {
        // Repositories outside a Git worktree use the filesystem walk.
        return optionalResult(undefined);
      }
    },
    isFileEntry,
    directoryExists,
    recordConfigError(file: string, error: unknown): void {
      record(error, file);
    },
    noteConfigError(error: unknown): void {
      io?.errors.add(error);
    },
    throwConfigError(file: string, cause: unknown, format: () => Error): never {
      if (!observing) throw format();

      // Keep a finding even if describing the exception fails.
      const failedPath = path.resolve(file);
      const key = failedPath + '\0config';
      const alreadyRecorded = io.failures.has(key);
      if (!alreadyRecorded) {
        io.failures.set(key, `Could not load '${failedPath}'.`);
      }
      let error: Error;
      try {
        error = format();
      } catch (formatError) {
        io.errors.add(cause);
        io.errors.add(formatError);
        throw formatError;
      }
      if (!alreadyRecorded) io.failures.delete(key);
      record(error, file);
      throw error;
    },
    existsSync,
    statSync,
    readFileSync,
    readTextForValidation,
    readdirSync,
    requireRegularFileEntry(file: string, message: string): void {
      const entry = observe(file, () => nodeFs.lstatSync(file, allowMissing));
      if (entry !== undefined && !entry.isFile()) {
        throw new Error(message);
      }
    },
    readFileIfPresent(file: string, encoding: BufferEncoding): RepositoryOptional<RepositoryText> {
      try {
        const text = observe(file, () => nodeFs.readFileSync(file, encoding), true);
        return optionalResult(new RepositoryResult(repositoryRead, 'text', text));
      } catch (error) {
        if (!isMissing(error)) throw error;
        return optionalResult(undefined);
      }
    },
    realpathIfPresent(file: string): RepositoryOptional<RepositoryPath> {
      try {
        const resolved = observe(file, () => nodeFs.realpathSync(file), true);
        return optionalResult(new RepositoryResult(repositoryRead, 'path', resolved));
      } catch (error) {
        if (!isMissing(error)) throw error;
        return optionalResult(undefined);
      }
    },
    realpathSync: Object.freeze(
      Object.assign(
        (file: string): RepositoryPath =>
          new RepositoryResult(
            repositoryRead,
            'path',
            observe(file, () => nodeFs.realpathSync(file)),
          ),
        {
          native: (file: string): RepositoryPath =>
            new RepositoryResult(
              repositoryRead,
              'path',
              observe(file, () => nodeFs.realpathSync.native(file)),
            ),
        },
      ),
    ),
    listFilesRelative(dir: string): RepositoryListing<string> {
      return new RepositoryResult(repositoryRead, 'listing', collectFilesRelative(dir));
    },
    mkdtempSync(prefix: string): RepositoryPath {
      return new RepositoryResult(
        repositoryRead,
        'path',
        write(prefix, () => nodeFs.mkdtempSync(prefix)),
      );
    },
    mkdirSync(dir: string, options: { recursive: true }): void {
      write(dir, () => {
        nodeFs.mkdirSync(dir, options);
      });
    },
    writeFileSync(
      file: string | OutputDescriptor,
      content: string | Buffer | RepositoryBytes,
      encoding?: BufferEncoding,
    ): void {
      const data =
        typeof content === 'string' || Buffer.isBuffer(content)
          ? content
          : RepositoryResult.read(content, 'bytes');
      const output =
        typeof file === 'string'
          ? { file, fd: file }
          : RepositoryResult.read(file, 'output descriptor');
      write(output.file, () => {
        nodeFs.writeFileSync(output.fd, data, encoding);
      });
    },
    rmSync(file: string, options?: fs.RmOptions): void {
      write(file, () => {
        nodeFs.rmSync(file, options);
      });
    },
    openSync(file: string, flags: string, mode: number): OutputDescriptor {
      return new RepositoryResult(repositoryRead, 'output descriptor', {
        fd: write(file, () => nodeFs.openSync(file, flags, mode)),
        file,
      });
    },
    closeSync(fd: OutputDescriptor): void {
      const output = RepositoryResult.read(fd, 'output descriptor');
      write(output.file, () => {
        nodeFs.closeSync(output.fd);
      });
    },
    fchmodSync(fd: OutputDescriptor, mode: number): void {
      const output = RepositoryResult.read(fd, 'output descriptor');
      write(output.file, () => {
        nodeFs.fchmodSync(output.fd, mode);
      });
    },
    chmodSync(file: string, mode: number): void {
      write(file, () => {
        nodeFs.chmodSync(file, mode);
      });
    },
    renameSync(oldPath: string, newPath: string): void {
      write(newPath, () => {
        nodeFs.renameSync(oldPath, newPath);
      });
    },
  };
  return adapter;
}

/** True iff `dir` contains an `aipm.config.ts`. */
function hasConfig(dir: string, fs: InvocationRepositoryFs): boolean {
  return repositoryPresence(fs.discoveryPresence(path.join(dir, AIPM_CONFIG_FILENAME)));
}

/**
 * Target-manifest markers whose presence identifies a directory as plugin-shaped even without
 * `aipm.config.ts`. One entry per target's minimum-required manifest — mirrors `validate.ts`'s
 * `TARGET_MIN_REQUIRED` (§10.1). Intentionally kept as an independent list here rather than
 * imported from `validate.ts`, which itself imports `discoverPlugins` from this module — importing
 * back would create a module cycle. `vercel` has no manifest of its own (its shape marker is a
 * skill; see {@link hasSkills}), so it is not listed here.
 */
const PLUGIN_SHAPE_MANIFESTS = [
  '.claude-plugin/plugin.json',
  '.codex-plugin/plugin.json',
  '.cursor-plugin/plugin.json',
  'gemini-extension.json',
  'POWER.md',
  'plugin.json',
  '.plugin/plugin.json',
];

/**
 * True iff `dir` contains at least one `skills/<name>/SKILL.md`. This is the Vercel target's shape
 * marker (Vercel has no manifest file of its own — a skill IS the artifact), and doubles as a
 * general "this directory has authored plugin content" signal for targets that ship skills
 * alongside a manifest.
 */
function hasSkills(dir: string, fs: InvocationRepositoryFs, report: boolean): boolean {
  const skillsDir = path.join(dir, 'skills');
  if (!discoveryDirectoryExists(skillsDir, fs, report)) return false;
  for (const entry of repositoryListing(fs.readdirSync(skillsDir, { withFileTypes: true }))) {
    if (
      repositoryDirent(entry).directory &&
      repositoryPresence(
        fs.discoveryPresence(
          path.join(skillsDir, repositoryDirent(entry).name, 'SKILL.md'),
          report,
        ),
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * True iff `dir` carries any target-manifest marker or a skill — i.e. it looks like an authored
 * plugin even though it may be missing `aipm.config.ts`. Distinguishes "broken plugin" (include in
 * discovery so validate/build can report it, #91) from "not a plugin at all" (silently excluded,
 * unchanged non-goal — an empty or unrelated directory under `plugins/` stays ignored).
 */
function isPluginShaped(dir: string, fs: InvocationRepositoryFs, report: boolean): boolean {
  return (
    PLUGIN_SHAPE_MANIFESTS.some((rel) =>
      repositoryPresence(fs.discoveryPresence(path.join(dir, rel), report)),
    ) || hasSkills(dir, fs, report)
  );
}

function discoveryDirectoryExists(dir: string, fs: InvocationRepositoryFs, report = true): boolean {
  return (
    repositoryPresence(fs.discoveryPresence(dir, report)) &&
    repositoryStat(fs.statSync(dir)).directory
  );
}

/**
 * Resolve `targetPath` to the plugins to build/validate and the dist root.
 *
 * @param targetPath - Absolute path to a single plugin directory or a repo root.
 * @returns The resolved discovery.
 * @throws {Error} If `targetPath` does not exist.
 * @throws {ConfigLoadError} If a present `aipm.repo.ts` cannot be imported or fails validation.
 */
export async function discoverRepositoryPlugins(
  targetPath: string,
  fs: InvocationRepositoryFs,
): Promise<Discovery> {
  requireRepositoryReader(fs);
  const resolved = path.resolve(targetPath);

  if (!repositoryPresence(fs.discoveryPresence(resolved))) {
    throw new Error(`Path '${targetPath}' does not exist.`);
  }

  // ── Repo-root input (tried first) ─────────────────────────────────────────
  // A path is a repo root when it does NOT itself carry a plugin config but either declares an
  // `aipm.repo.ts` or contains the configured plugins root. (A plugin directory that happens to
  // contain a `plugins/` subfolder is vanishingly unlikely and would be a layout error; carrying
  // its own `aipm.config.ts` disambiguates it as a plugin.)
  if (!hasConfig(resolved, fs)) {
    const repoConfig = await loadRepoConfig(resolved, fs);
    const pluginsDir = path.join(resolved, repoConfig.pluginsRoot);
    // An explicit `aipm.repo.ts` marks a repo root even before its plugins dir exists, so a
    // freshly-initialised embedded repo still resolves as a repo root rather than a single plugin.
    if (
      repositoryPresence(hasRepoConfig(resolved, fs)) ||
      discoveryDirectoryExists(pluginsDir, fs)
    ) {
      const distDir = path.join(resolved, repoConfig.distDir);
      const pluginDirs: string[] = [];
      if (discoveryDirectoryExists(pluginsDir, fs)) {
        for (const entry of repositoryListing(
          fs.readdirSync(pluginsDir, { withFileTypes: true }),
        )) {
          if (!repositoryDirent(entry).directory) continue;
          const candidate = path.join(pluginsDir, repositoryDirent(entry).name);
          // A config-less candidate is still discovered when it is plugin-shaped (#91) — deferred
          // to the config loader downstream, which reports it as `envelope-invalid`/throws rather
          // than letting it drop silently out of the plugin list.
          // The config lookup already reports a denied directory. Keep checking
          // alternative markers with the native presence decision.
          const failures = fs.discoveryFailures();
          if (
            hasConfig(candidate, fs) ||
            isPluginShaped(candidate, fs, fs.discoveryFailures() === failures)
          ) {
            pluginDirs.push(candidate);
          }
        }
        pluginDirs.sort();
      }
      return { repoRoot: resolved, distDir, pluginDirs };
    }
  }

  // ── Single-plugin input ───────────────────────────────────────────────────
  // Whether or not it carries a config: a missing config is deferred to the loader so validate
  // can emit `envelope-invalid` and build can throw a descriptive error (§10.1 step 1). The dist
  // root is resolved from the repo root's config so a relocated dist root is still honored.
  const grandparent = path.dirname(path.dirname(resolved));
  const repoConfig = await loadRepoConfig(grandparent, fs);
  const distDir = path.join(grandparent, repoConfig.distDir);
  return { repoRoot: grandparent, distDir, pluginDirs: [resolved] };
}
