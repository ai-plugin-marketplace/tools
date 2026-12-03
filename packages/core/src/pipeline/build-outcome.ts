import { enforceBuildValidation, runBuildWithReader } from './build.js';
import {
  isRepositoryReadError,
  isRepositoryWriteError,
  observeRepositoryIo,
  nextRepositoryReadPhase,
  validationFailure,
} from './repository-fs.js';
import { runValidateWithReader } from './validate.js';
import type { BuildOptions, BuildOutcome, BuildResult, ValidationResult } from './types.js';

function canReturnBuildFindings(opts: BuildOptions | undefined): boolean {
  try {
    return !opts?.failFast;
  } catch {
    // A failed option lookup must preserve the build rejection.
    return false;
  }
}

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
 * Filesystem findings have no plugin field. They name the path passed to the reader, or both
 * paths supplied by the normalizer when a copy fails.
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
 * `build()`. If fail-fast is disabled and the build stops after a recorded read failure or a core
 * write failure, the outcome includes completed plugin results and hard findings. On this recovery
 * path, the fail-fast option is read once after the build stops.
 * Observed failures that the build's post-build validation tolerates are included in the outcome,
 * even when standalone validation succeeds. Standalone validation failures return completed
 * results with a hard, plugin-free finding naming the path in either mode. This includes escaped
 * normalizer exceptions and temporary bundle directory creation and cleanup failures.
 *
 * @public
 */
export async function buildWithOutcome(
  targetPath: string,
  opts?: BuildOptions,
): Promise<BuildOutcome> {
  const { fs, hasFailures, findings: ioFindings } = observeRepositoryIo();
  const results: BuildResult[] = [];
  let buildValidation: ValidationResult;
  try {
    buildValidation = await runBuildWithReader(targetPath, fs, opts, results);
  } catch (error) {
    if (!hasFailures() || !canReturnBuildFindings(opts)) throw error;
    const findings = ioFindings();
    if (!isRepositoryReadError(fs, error) && !isRepositoryWriteError(fs, error)) {
      findings.push(validationFailure(error, targetPath));
    }
    return { results, validation: { findings, passed: false } };
  }
  enforceBuildValidation(buildValidation, opts);
  const validationReader = nextRepositoryReadPhase(fs);

  let findings: BuildOutcome['validation']['findings'];
  try {
    ({ findings } = await runValidateWithReader(targetPath, validationReader, {
      ci: Boolean(process.env['CI']),
    }));
  } catch (error) {
    findings =
      isRepositoryReadError(validationReader, error) ||
      isRepositoryWriteError(validationReader, error)
        ? []
        : [validationFailure(error, targetPath)];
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
