import { runBuildWithReader } from './build.js';
import {
  isNormalizerError,
  isRepositoryReadError,
  isRepositoryWriteError,
  observeRepositoryIo,
  nextRepositoryReadPhase,
  validationFailure,
} from './repository-fs.js';
import { runValidateWithReader } from './validate.js';
import type { BuildOptions, BuildOutcome, BuildResult } from './types.js';

/**
 * Build a single plugin or every plugin under a repo root. Returns one result per built plugin
 * and the findings from standalone validation after the build. Artifact drift is hard in CI and soft locally.
 * Includes the published-surface boundary check from {@link @ai-plugin-marketplace/core#validate}.
 *
 * For regular files, directories, and symlinks to them, the repository reader uses the
 * filesystem operations used by {@link @ai-plugin-marketplace/core#build} and
 * {@link @ai-plugin-marketplace/core#validate}. It records exceptions from those operations
 * as hard `freshness-io` findings. Native presence checks can report absence, and optional
 * reads can return no entry. Both retain their usual fallback. Other findings after a read
 * failure are best effort. The reader checks absent lookups for I/O errors and preserves the
 * native presence decision.
 *
 * Filesystem findings name the path passed to the reader and have no plugin field.
 * Repeated failures with the same path and error code produce one finding. Discovery lookups
 * blocked by the same directory produce one finding at the first lookup path. A failed operation
 * on a parent directory is reported at that directory. Any hard finding sets
 * `validation.passed` to false in a returned outcome.
 *
 * The reader checks for the top-level config entries (`aipm.config.ts`, `aipm.repo.ts`,
 * and `aipm.workspace.ts`). Jiti handles the config module and its imports, including
 * resolution, evaluation, transpilation, and its own reads. The config module, its imports,
 * and other config-loader reads are outside reader provenance. A config load failure still
 * prevents a pass. Config load and schema failures produce hard `freshness-io` findings naming
 * the config path. The reader covers core's own reads. The normalizer's internal reads and error
 * handling, subprocess reads, and config-loader reads are outside its scope. The normalizer may
 * treat failed reads as absence or return schema findings. Special filesystem entries such as
 * FIFOs and device files are outside the filesystem guarantees. Validation assumes source inputs
 * stay unchanged by other processes during the call.
 *
 * With {@link BuildOptions.failFast}, the build phase preserves the original rejection from
 * `build()`. Exceptions that escape the normalizer during either phase reject with the original
 * error in fail-fast mode and produce a hard finding otherwise. Without fail-fast, if the build
 * stops after the reader records a failure, the outcome includes completed plugin results,
 * observed findings, and a finding for any separate build error. Core output write failures
 * reject with the original error in fail-fast mode and produce a hard finding otherwise. Other
 * failures during standalone validation return the completed results with a hard finding.
 *
 * @public
 */
export async function buildWithOutcome(
  targetPath: string,
  opts?: BuildOptions,
): Promise<BuildOutcome> {
  const { fs, hasFailures, findings: ioFindings } = observeRepositoryIo();
  const results: BuildResult[] = [];
  try {
    await runBuildWithReader(targetPath, fs, opts, results);
  } catch (error) {
    const writeError = isRepositoryWriteError(fs, error);
    if (opts?.failFast || (!writeError && !hasFailures())) throw error;
    const findings = ioFindings();
    if (writeError || !isRepositoryReadError(fs, error)) {
      findings.push(validationFailure(fs, error, targetPath));
    }
    return { results, validation: { findings, passed: false } };
  }
  const validationReader = nextRepositoryReadPhase(fs);

  let findings: BuildOutcome['validation']['findings'];
  try {
    ({ findings } = await runValidateWithReader(targetPath, validationReader, {
      ci: Boolean(process.env['CI']),
    }));
  } catch (error) {
    const writeError = isRepositoryWriteError(validationReader, error);
    if (opts?.failFast && (writeError || isNormalizerError(validationReader, error))) throw error;
    findings =
      writeError || !isRepositoryReadError(validationReader, error)
        ? [validationFailure(validationReader, error, targetPath)]
        : [];
  }
  findings = [...findings, ...ioFindings()];

  return {
    results,
    validation: {
      findings,
      passed: !hasFailures() && !findings.some((f) => f.severity === 'hard'),
    },
  };
}
