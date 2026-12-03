import { runBuildWithReader } from './build.js';
import {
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
 * native presence decision. Before each normalizer validator or bundler call, the reader checks
 * tracked and unignored untracked plugin source entries, or all entries outside a Git checkout.
 * It follows symlinks with cycle protection, lists directories, and opens and closes regular
 * files for reading. Errors other than `ENOENT` produce hard findings. An unreadable source
 * entry in this selection fails validation even when no target uses that entry.
 *
 * Filesystem findings name the path passed to the reader and have no plugin field.
 * Repeated failures with the same path and error code produce one finding. When a native
 * operation reports a failure at a shared parent path, it is reported at that path.
 * A failed child operation is reported at the child path. Any hard finding sets
 * `validation.passed` to false in a returned outcome.
 *
 * The reader checks for the top-level config entries (`aipm.config.ts`, `aipm.repo.ts`,
 * and `aipm.workspace.ts`). Jiti handles the config module and its imports, including
 * resolution, evaluation, transpilation, and its own reads. The config module, its imports,
 * and other config-loader reads are outside reader provenance. A config load failure still
 * prevents a pass. Aipm checks the resolved default export of a present config. Config load and schema failures produce hard `freshness-io` findings naming
 * the config path. The reader covers core's own reads. The normalizer, subprocesses, and
 * config loader perform their own reads. Read failures surfaced by those calls reject a
 * fail-fast build or produce a hard finding in a returned outcome. Special filesystem entries
 * such as FIFOs and device files are outside the filesystem guarantees. Validation assumes source inputs stay
 * unchanged by other processes during the call.
 *
 * With {@link BuildOptions.failFast}, the build phase rejects with the same unmodified error as
 * `build()`. When `failFast` is disabled and a read failure interrupts the build, the outcome
 * includes the completed plugin results and the observed I/O findings. Findings are available
 * only in a returned outcome. Once the build succeeds, a failure in standalone validation
 * returns the completed results with a hard finding, even with `failFast` enabled.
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
    if (opts?.failFast || isRepositoryWriteError(fs, error) || !isRepositoryReadError(fs, error)) {
      throw error;
    }
    return { results, validation: { findings: ioFindings(), passed: false } };
  }
  const validationReader = nextRepositoryReadPhase(fs);

  let findings: BuildOutcome['validation']['findings'];
  try {
    ({ findings } = await runValidateWithReader(targetPath, validationReader, {
      ci: Boolean(process.env['CI']),
    }));
  } catch (error) {
    findings =
      isRepositoryWriteError(validationReader, error) ||
      !isRepositoryReadError(validationReader, error)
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
