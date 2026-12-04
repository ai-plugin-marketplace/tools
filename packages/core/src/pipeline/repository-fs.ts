import { spawn, spawnSync, type SpawnSyncOptionsWithStringEncoding } from 'node:child_process';
import * as nodeFs from 'node:fs';
import * as path from 'node:path';
import { parse as parseYaml } from 'yaml';

import { parseDocument, type Document } from '../lint/document.js';
import {
  invalidRepositoryInput,
  isRepositoryObject,
  rethrowRepositoryInternalError,
} from './repository-input.js';

import { AIPM_CONFIG_FILENAME, hasRepoConfig, loadRepoConfig } from './load-config.js';
import type { Discovery } from './discover.js';
import {
  parseSentinel,
  withoutGeneratorVersion,
  type RepositorySentinel,
  type SentinelMode,
} from './sentinel.js';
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

export function parseRepositoryDocument(
  path: string,
  contents: RepositoryText,
): Document | undefined {
  return parseDocument(path, repositoryText(contents));
}

interface DocumentRead {
  readonly document: Document | undefined;
  readonly read: boolean;
  readonly source?: RepositoryText;
}

const repositoryDocuments = new WeakMap<object, Map<string, DocumentRead>>();

export function getRepositoryDocument(
  fs: InvocationRepositoryFs,
  absPath: string,
  scannedFiles?: Set<string>,
): Document | undefined {
  return getRepositoryDocumentRead(fs, absPath, scannedFiles).document;
}

export function getRepositoryDocumentRead(
  fs: InvocationRepositoryFs,
  absPath: string,
  scannedFiles?: Set<string>,
): DocumentRead {
  requireRepositoryReader(fs);
  const invocation = repositoryInvocation(fs);
  let cache = repositoryDocuments.get(invocation);
  if (cache === undefined) {
    cache = new Map();
    repositoryDocuments.set(invocation, cache);
  }
  let result = cache.get(absPath);
  if (result === undefined) {
    let read = false;
    let document: Document | undefined;
    let source: RepositoryText | undefined;
    try {
      const text = fs.readFileSync(absPath, 'utf-8');
      read = true;
      document = parseRepositoryDocument(absPath, text);
      if (document !== undefined) source = text;
    } catch (error) {
      rethrowRepositoryInternalError(error);
      // Unreadable files and documents the parser cannot load have no position data.
    }
    result = { document, read, ...(source === undefined ? {} : { source }) };
    cache.set(absPath, result);
  }
  if (result.read) scannedFiles?.add(absPath);
  return result;
}

export function parseRepositorySentinel(
  content: RepositoryText,
  mode: SentinelMode,
): RepositorySentinel | undefined {
  return parseSentinel(repositoryText(content), mode);
}

/** Compare the emitted artifact with generated text, ignoring the generator version. */
export function generatedArtifactMatches(
  onDisk: RepositoryText,
  expected: string,
  mode: SentinelMode,
): boolean {
  return (
    withoutGeneratorVersion(repositoryText(onDisk), mode) ===
    withoutGeneratorVersion(expected, mode)
  );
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

function repositoryErrorField(error: unknown, field: string): string | undefined {
  try {
    const value: unknown = error instanceof Error ? Reflect.get(error, field) : undefined;
    return typeof value === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}

interface RepositoryIo {
  failFast?: (() => boolean) | undefined;
  failures: Map<string, string>;
  errors: Set<unknown>;
  discoveryDeniedParents: Set<string>;
  normalizerErrors: Set<unknown>;
  outputErrors: Set<unknown>;
}

export function observeRepositoryIo() {
  const io: RepositoryIo = {
    failures: new Map(),
    errors: new Set(),
    discoveryDeniedParents: new Set(),
    normalizerErrors: new Set(),
    outputErrors: new Set(),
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

function hasErrorCause(errors: Set<unknown> | undefined, error: unknown): boolean {
  if (errors === undefined) return false;
  const seen = new Set<unknown>();
  while (!seen.has(error)) {
    if (errors.has(error)) return true;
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
  return hasErrorCause(RepositoryReader.scope(readerProducer, reader).io?.errors, error);
}

export function isNormalizerError(reader: InvocationRepositoryFs, error: unknown): boolean {
  return RepositoryReader.scope(readerProducer, reader).io?.normalizerErrors.has(error) === true;
}

export function isRepositoryWriteError(reader: InvocationRepositoryFs, error: unknown): boolean {
  return hasErrorCause(RepositoryReader.scope(readerProducer, reader).io?.outputErrors, error);
}

export function validationFailure(error: unknown, targetPath: string): BuildFreshnessIoFinding {
  const file = path.resolve(targetPath);
  const reason = describeRepositoryError(error, 'Validation failed');
  return { severity: 'hard', code: 'freshness-io', message: `${reason} ('${file}')` };
}

export function continueAfterRepositoryReadError(
  reader: InvocationRepositoryFs,
  error: unknown,
): boolean {
  const { io } = RepositoryReader.scope(readerProducer, reader);
  return continueAfterReadError(io, error);
}

function continueAfterReadError(io: RepositoryIo | undefined, error: unknown): boolean {
  return hasErrorCause(io?.errors, error) && io?.failFast?.() !== true;
}

// Identify the directory blocking a discovery lookup, following any accessible symlink.
function deniedLookupParent(file: string, remainingLinks = 40): string | undefined {
  let prefix = file;
  for (;;) {
    try {
      const stat = nodeFs.lstatSync(prefix);
      if (stat.isSymbolicLink() && remainingLinks > 0) {
        const target = nodeFs.readlinkSync(prefix);
        const targetPath = path.isAbsolute(target)
          ? target
          : path.dirname(prefix) + path.sep + target;
        return deniedLookupParent(targetPath + file.slice(prefix.length), remainingLinks - 1);
      }
      if (!stat.isDirectory() || prefix === file) return undefined;
      try {
        nodeFs.statSync(prefix + path.sep + '.');
      } catch (error) {
        if (repositoryErrorCode(error) === 'EACCES') return nodeFs.realpathSync.native(prefix);
      }
      return undefined;
    } catch (error) {
      if (repositoryErrorCode(error) !== 'EACCES') return undefined;
    }
    const parent = path.dirname(prefix);
    if (parent === prefix) return undefined;
    prefix = parent;
  }
}

const GIT_LISTING_LIMIT = 64 * 1024 * 1024;
const GIT_STDERR_LIMIT = 64 * 1024;

function listGitFilesWithWarnings(repoRoot: string, args: string[]) {
  return new Promise<{
    stdout: string;
    stderr: string;
    warnings: string;
    status: number | null;
    error: Error | undefined;
  }>((resolve) => {
    const git = spawn('git', args, {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const listing: Buffer[] = [];
    const diagnostic = Buffer.alloc(GIT_STDERR_LIMIT);
    let listingBytes = 0;
    let diagnosticBytes = 0;
    let truncated = false;
    let error: Error | undefined;
    git.on('error', (failure) => {
      error ??= failure;
    });
    git.stdout.on('data', (chunk: Buffer) => {
      if (error !== undefined) return;
      listingBytes += chunk.length;
      if (listingBytes > GIT_LISTING_LIMIT) {
        error = new Error('Git repository file listing exceeded the output limit');
        git.kill();
      } else {
        listing.push(chunk);
      }
    });
    // Keep draining stderr after the diagnostic buffer fills so Git can finish the listing.
    git.stderr.on('data', (chunk: Buffer) => {
      if (truncated) return;
      const copied = chunk.copy(diagnostic, diagnosticBytes);
      diagnosticBytes += copied;
      truncated = copied < chunk.length;
    });
    git.on('close', (status) => {
      const stderr = diagnostic.toString('utf8', 0, diagnosticBytes);
      resolve({
        stdout: error === undefined ? Buffer.concat(listing, listingBytes).toString('utf8') : '',
        stderr,
        warnings: truncated ? stderr.slice(0, stderr.lastIndexOf('\n') + 1) : stderr,
        status,
        error,
      });
    });
  });
}

function isGitListingUnavailable(repoRoot: string, args: string[], stderr: string): boolean {
  const diagnostics: SpawnSyncOptionsWithStringEncoding = {
    cwd: repoRoot,
    env: { ...process.env, LC_ALL: 'C' },
    encoding: 'utf-8',
    stdio: ['ignore', 'ignore', 'pipe'],
    maxBuffer: GIT_STDERR_LIMIT,
  };
  const missingRepository =
    /^fatal: (not a git repository\b|gitfile does not point to a valid repository:)/m;
  const missingWorkTree = /^fatal: this operation must be run in a work tree\r?$/m;
  let message = stderr;

  // Check the diagnostic in Git's C locale after a failed listing. The caller's
  // environment determines the listing.
  if (!missingRepository.test(message) && !missingWorkTree.test(message)) {
    const diagnostic = spawnSync('git', args, diagnostics);
    if (diagnostic.error !== undefined || diagnostic.status !== 128) return false;
    message = diagnostic.stderr;
  }
  if (missingRepository.test(message)) return true;
  if (!missingWorkTree.test(message)) return false;

  // ls-files gives the same diagnostic when it cannot enter a configured work tree.
  const workTree = spawnSync('git', ['rev-parse', '--show-toplevel'], diagnostics);
  return (
    workTree.error === undefined && workTree.status === 128 && missingWorkTree.test(workTree.stderr)
  );
}

function createRepositoryFs(io?: RepositoryIo) {
  const observing = io !== undefined;
  let presenceFailures = 0;

  function record(error: unknown, failedPath: string, destination?: string): void {
    if (io === undefined) return;
    io.errors.add(error);
    recordFinding(io, error, failedPath, 'Could not read repository input', destination);
  }

  function recordFinding(
    io: RepositoryIo,
    error: unknown,
    failedPath: string,
    fallback: string,
    destination?: string,
  ): void {
    const reason = describeRepositoryError(error, fallback);
    const key =
      failedPath +
      '\0' +
      (repositoryErrorCode(error) ?? reason) +
      (destination === undefined ? '' : '\0' + destination);
    const location =
      destination === undefined ? `'${failedPath}'` : `'${failedPath}' -> '${destination}'`;
    if (!io.failures.has(key)) {
      io.failures.set(key, `${reason} (${location})`);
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
      io.outputErrors.add(error);
      recordFinding(io, error, file, 'Could not write repository output');
      throw error;
    }
  }

  function isMissing(error: unknown): boolean {
    return repositoryErrorCode(error) === 'ENOENT';
  }

  const allowMissing = { throwIfNoEntry: false } as const;

  function existsSync(file: string): RepositoryPresence {
    return new RepositoryResult(repositoryRead, 'presence', lookupPresence(file));
  }

  function lookupPresence(file: string, discovery = false): boolean {
    const present = observe(file, () => nodeFs.existsSync(file));
    if (present || io === undefined) return present;
    try {
      nodeFs.statSync(file, allowMissing);
    } catch (error) {
      const code = repositoryErrorCode(error);
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        presenceFailures++;
        const parent = discovery && code === 'EACCES' ? deniedLookupParent(file) : undefined;
        if (parent !== undefined) {
          io.errors.add(error);
          if (io.discoveryDeniedParents.has(parent)) return present;
          io.discoveryDeniedParents.add(parent);
        }
        record(error, file);
      }
    }
    return present;
  }

  function runNormalizer<T>(source: string, operation: () => T): T {
    if (io === undefined) return operation();
    try {
      return operation();
    } catch (error) {
      if (!hasErrorCause(io.errors, error) && !hasErrorCause(io.outputErrors, error)) {
        io.normalizerErrors.add(error);
        recordNormalizerError(error, source);
      }
      throw error;
    }
  }

  function recordNormalizerError(error: unknown, source: string): void {
    if (repositoryErrorCode(error) === 'ERR_ACCESS_DENIED') {
      const resource = repositoryErrorField(error, 'resource');
      if (resource !== undefined) {
        record(error, resource);
        return;
      }
    }
    const file = repositoryErrorField(error, 'path') ?? source;
    const destination =
      repositoryErrorField(error, 'syscall') === 'copyfile'
        ? repositoryErrorField(error, 'dest')
        : undefined;
    record(error, file, destination);
  }

  function statResult(stat: nodeFs.Stats): RepositoryStat {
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

  async function listGitFiles(
    repoRoot: string,
    pattern: string,
  ): Promise<RepositoryOptional<RepositoryListing<string>>> {
    const args = ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', pattern];
    if (!observing) {
      const { stdout, status, error } = spawnSync('git', args, {
        cwd: repoRoot,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: GIT_LISTING_LIMIT,
      });
      if (error !== undefined || status !== 0) return optionalResult(undefined);
      return optionalResult(new RepositoryResult(repositoryRead, 'listing', stdout.split('\0')));
    }
    const { stdout, stderr, warnings, status, error } = await listGitFilesWithWarnings(
      repoRoot,
      args,
    );
    // Git is optional and repositories outside a worktree use the filesystem walk.
    if (
      repositoryErrorCode(error) === 'ENOENT' ||
      (error === undefined && status === 128 && isGitListingUnavailable(repoRoot, args, stderr))
    ) {
      return optionalResult(undefined);
    }
    if (error !== undefined || status !== 0) {
      record(
        error ?? new Error(stderr.trim() || 'Could not list repository files with Git'),
        repoRoot,
      );
      return optionalResult(undefined);
    }
    for (const line of warnings.split('\n')) {
      if (/^warning: (unable to access|could not open directory) /.test(line)) {
        record(new Error(line), repoRoot);
      }
    }
    return optionalResult(new RepositoryResult(repositoryRead, 'listing', stdout.split('\0')));
  }

  const adapter = {
    discoveryPresence(file: string): RepositoryPresence {
      return new RepositoryResult(repositoryRead, 'presence', lookupPresence(file, true));
    },
    requireDiscoveryTarget(resolved: string, targetPath: string): void {
      const before = presenceFailures;
      if (lookupPresence(resolved)) return;
      const error = new Error(`Path '${targetPath}' does not exist.`);
      if (before !== presenceFailures) io?.errors.add(error);
      throw error;
    },
    runNormalizer,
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
    cpSync(source: string, destination: string, options: nodeFs.CopySyncOptions): void {
      write(destination, () => {
        nodeFs.cpSync(source, destination, options);
      });
    },
    listGitFiles,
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
    rmSync(file: string, options?: nodeFs.RmOptions): void {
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
function hasSkills(dir: string, fs: InvocationRepositoryFs): boolean {
  const skillsDir = path.join(dir, 'skills');
  if (!discoveryDirectoryExists(skillsDir, fs)) return false;
  for (const entry of repositoryListing(fs.readdirSync(skillsDir, { withFileTypes: true }))) {
    if (
      repositoryDirent(entry).directory &&
      repositoryPresence(
        fs.discoveryPresence(path.join(skillsDir, repositoryDirent(entry).name, 'SKILL.md')),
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
function isPluginShaped(dir: string, fs: InvocationRepositoryFs): boolean {
  return (
    PLUGIN_SHAPE_MANIFESTS.some((rel) =>
      repositoryPresence(fs.discoveryPresence(path.join(dir, rel))),
    ) || hasSkills(dir, fs)
  );
}

function discoveryDirectoryExists(dir: string, fs: InvocationRepositoryFs): boolean {
  return (
    repositoryPresence(fs.discoveryPresence(dir)) && repositoryStat(fs.statSync(dir)).directory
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

  fs.requireDiscoveryTarget(resolved, targetPath);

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
          if (hasConfig(candidate, fs) || isPluginShaped(candidate, fs)) {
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
