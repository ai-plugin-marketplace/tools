# @ai-plugin-marketplace/core

Build pipeline, validation, scaffolding, and `defineConfig` — the programmatic API behind the
`aipm` CLI.

> Most users should install [`@ai-plugin-marketplace/cli`](../cli) instead. Use this package
> directly only when you need to call the build/validate operations from your own scripts.

## Install

```sh
pnpm add -D @ai-plugin-marketplace/core
```

## Public API

All exports are available from the root import path — there are no public subpaths.

```ts
import {
  defineConfig,
  build,
  buildWithOutcome,
  validate,
  scaffold,
  init,
  migrate,
  checkSupport,
  addTarget,
  listTargets,
} from '@ai-plugin-marketplace/core';
```

### Config

| Export            | Description                                                              |
| ----------------- | ------------------------------------------------------------------------ |
| `defineConfig`    | Validates and brands an `AipmConfigInput`; use in every `aipm.config.ts` |
| `AipmConfigInput` | Input type: `{ version: string; targets: TargetId[] }`                   |
| `AipmConfig`      | Branded output type returned by `defineConfig`                           |

### Operations

| Export             | Description                                                        |
| ------------------ | ------------------------------------------------------------------ |
| `init`             | Scaffold a new plugin repo at a given directory                    |
| `build`            | Build artifacts for a plugin or all plugins under a repo root      |
| `buildWithOutcome` | Build artifacts and return standalone validation findings          |
| `validate`         | Inspect on-disk state and return `ValidationResult` (read-only)    |
| `scaffold`         | Create a new plugin directory from templates                       |
| `migrate`          | Apply schema migrations (no-op in v0.1.0; real in future releases) |
| `checkSupport`     | Report missing artifacts and expansion suggestions for a plugin    |
| `addTarget`        | Scaffold skeleton files for a new target in an existing plugin     |
| `listTargets`      | Return the `TargetId` values this toolkit version recognises       |

`buildWithOutcome(path, options?)` returns `{ results, validation }`, combining the
build results with standalone validation, including artifact freshness and the
published-surface check. For regular files, directories, and symlinks to them, a
passing outcome matches the artifact bytes, file modes, entry kinds, symlink targets, and
findings from compiled `origin/main`’s `build()` followed by `validate()` when both builds use
the same generator version. A fail-fast build preserves the error from `build()` when it
rejects. Without fail-fast, a build that stops after a recorded read failure returns completed
plugin results and hard findings for the failed reads and any separate build error. The fail-fast
option is read once after the build stops on this recovery path. A core write that stops the build
produces a hard finding without fail-fast and rejects with the original error in fail-fast mode.
Observed failures tolerated by post-build validation are included in the outcome, even if standalone
validation succeeds. For example, a failed repo-root bundle temp directory creation produces a hard,
plugin-free `freshness-io` finding at the attempted path prefix. Standalone validation failures,
including escaped normalizer exceptions and temporary bundle directory creation and cleanup, return
the completed results with a hard, plugin-free finding naming the path and set `validation.passed`
to false in either mode. Artifact drift is hard in CI and soft locally.

The invocation’s repository reader covers core’s own reads. It preserves native presence
decisions and missing optional inputs. When a presence check returns false, the reader checks
for a lookup error, such as denied access through a symlink. Failed reads produce hard,
plugin-free `freshness-io` findings at the lookup path and set `validation.passed` to false.
Repeated failures at the same path with the same error code produce one finding. Discovery
lookups blocked by the same directory produce one finding at the first lookup path. A failed
operation on a parent directory is reported at that directory. Sibling findings after a read
failure are best effort.

The reader’s scope excludes the normalizer’s internal reads and error handling, subprocess reads,
and config-loader reads. As on main, the normalizer may treat failed reads as absence or return
schema findings. A denied Kiro steering or Cursor rules lookup can be treated as absence.
An unreadable or oversized Open Plugins `mcp.json` produces a soft schema finding.
On a successful Git listing, the observer recognizes complete lines within the first 64 KiB of
stderr that start with `warning: unable to access ` or `warning: could not open directory `.
It does not recognize translated warnings under other locales. Stderr does not count toward
the listing size limit.

The reader checks for `aipm.config.ts`, `aipm.repo.ts`, and `aipm.workspace.ts`. Jiti handles
resolution, evaluation, transpilation, caching, and reads of config modules and their imports,
including `tsconfig.json`. Config load and schema failures prevent a pass and produce hard
findings naming the config path when an outcome is returned.

Compiled parity covers main’s Open Plugins root `plugin.json` requirement and Kiro’s migration
advisory for a legacy `POWER.md`. It compares generated bundle trees separately from reported
artifacts, including empty directories.

This release also changes legacy `validate()` cleanup. When freshness regeneration throws,
it removes its temporary bundle directory. Compiled `origin/main` leaves the partial directory.

Special entries such as FIFOs, devices, and entries on virtual filesystems are outside the
filesystem guarantees, including when reached through a symlink or from a dependency.
Validation assumes source inputs stay unchanged by other processes during the call.

Functions that receive repository contents, listings, presence, or stats
directly from the reader take its branded types, including when an optional lookup
finds no file or Git falls back to a filesystem walk. A type test checks the return types
of the reader methods. Outside `pipeline/repository-fs.ts`, the module making the build or
validation decision uses a reader accessor to unwrap the branded value. The reader also
accepts branded inputs through `parseRepositoryJson`, `parseRepositoryYaml`,
`repositoryBytesEqual`, and `repositoryBytesMatchArtifact`. These functions unwrap their
inputs and perform the parsing or byte comparison inside `pipeline/repository-fs.ts`.
Consumers can pass the plain text returned by `repositoryText` to general-purpose helpers for
position calculation, hashing, or removing a generator version.

Core production lint passes exactly the parsed core TypeScript project’s file list
to ESLint and ignores inline ESLint configuration in those files. Nx reruns core’s lint and package check targets so changes to included files
outside the package reach ESLint. Nx also runs the outer CLI check on every invocation so its
nested tests can select results for the current parity baseline. `pnpm check` fails if the resolved TypeScript program reaches a core file
without a corresponding linted project entry. Ownership uses both the logical path and the filesystem
real path, so the check also covers a core declaration imported through a symlink outside the package.
Core tests and test support run through ESLint separately with the existing rules.
The file list can include files outside
the package and files in symlinked directories. These paths and their parent
directories take precedence over workspace ignores. Ignored-file warnings fail
the lint command.
The repository reader rules therefore cover the same `.ts`, `.mts`, `.cts`, and `.tsx` files. Outside `pipeline/repository-fs.ts`, ESLint blocks imports,
re-exports, and requires of `fs`, `fs/promises`, `node:fs`, `node:fs/promises`,
`module`, and `node:module`, including type imports. Dynamic imports and
requires must use string literal specifiers, and passing `require` around is
forbidden. The same rule rejects identifiers, string literals, and template literal
segments named `getBuiltinModule` or `loadEnvFile`, including property keys. Reader
factories and pipeline entry points have designated callers. That rule matches
resolved pipeline paths. In core production code, including the reader,
TypeScript ESLint's
`consistent-type-assertions` uses `assertionStyle: 'never'` and allows
`as const`. ESLint fixtures cover all four extensions, and type tests check
that reader values stay branded at consumer boundaries. Bundle tree comparisons require
reader bytes on both sides. `repositoryBytesMatchArtifact` compares reader bytes with
generated repo-root artifact bytes.

The lint guarantee covers these rules. Deliberate circumvention through other
APIs, type-level tricks, and deliberate brand forgery are outside its scope.
Derived values such as parsed documents, converted hooks, validated config,
registry entries, artifacts, ownership records, and evidence passed between
internal functions do not carry reader provenance.

The API adds only `buildWithOutcome`, `BuildOutcome`, and
`BuildFreshnessIoFinding`. The compiled parity suite compares against a separate
build of `origin/main` and fails in CI if the baseline is missing.

### Key types

`TargetId`, `BuildOptions`, `BuildOutcome`, `BuildFreshnessIoFinding`, `BuildResult`, `GeneratedFile`, `ValidateOptions`,
`ValidationResult`, `Finding`, `FindingCode`, `ScaffoldOptions`, `InitOptions`,
`MigrateOptions`, `MigrateResult`, `SupportReport`.

## Links

- [Architecture spec](../../docs/specs/architecture.md) (§8.1 for the full public-API contract)
- [Repository](https://github.com/ai-plugin-marketplace/tools)

## License

MIT
