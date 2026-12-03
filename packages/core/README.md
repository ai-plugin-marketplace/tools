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
the same generator version. With `failFast: true`, `buildWithOutcome()` propagates the build
error unchanged wherever compiled `origin/main`’s `build()` rejects. When `failFast` is disabled, a read failure that
interrupts the build returns the completed plugin results and the observed I/O findings.
Findings are available only in a returned outcome. Once the build succeeds, any failure in
standalone validation returns the completed results with a hard `freshness-io` finding
naming the path, including when a temporary freshness directory cannot be created.
Legacy `validate()` also removes its own temporary bundle
directory when freshness regeneration fails. Aipm leaves Node’s filesystem exports
and the config loader untouched.

Every repository read used by the build or its validation goes through core’s
repository reader. The reader uses the same filesystem operations as build and
validation. An exception from a read produces a hard `freshness-io` finding naming
the lookup path, with no `plugin` field. Each finding sets `validation.passed` to
false in a returned outcome. The reader preserves the native result of presence
checks and the absence of optional inputs. Node can report absence for an
inaccessible or dangling entry during a presence check. After a failed copy, any failure
from the reader’s diagnostic source read is reported at the source path. Output
failures during the build reject it. Sibling findings after a read failure are best effort.
Artifact drift is hard in CI and soft locally.

Repeated failures with the same lookup path and error code produce one finding.
An operation that fails at a shared parent path reports that path. A failed child
operation reports its own lookup path.

During discovery, when a presence check returns false, the reader records a failed stat
lookup at that path while preserving the presence decision. Alternative plugin markers still
use the native presence checks after a denied config lookup.

The normalizer supplies target schemas, hook transforms, scaffolds, and bundle generation.
During synchronous target validation and bundling, the observing reader records filesystem
failures and restores Node's filesystem exports before returning. Open Plugins requires root
`plugin.json`. A legacy Kiro `POWER.md` contributes the normalizer's migration advisory.
Compiled parity compares reported artifacts and generated bundle directories, including empty
directories.

The reader checks for `aipm.config.ts`, `aipm.repo.ts`, and `aipm.workspace.ts`.
Aipm checks the resolved default export of a present config. Config load and schema failures
produce hard `freshness-io` findings naming the config path when an outcome is returned. When
a repo config resolves to `undefined`, the build uses the repo defaults and the outcome
includes a hard finding for the missing config value. Jiti handles the config module and its imports, including resolution, evaluation,
transpilation, and its own reads. These reads and reads by subprocesses such as
Git are outside the reader’s scope. Special filesystem entries such as FIFOs
and devices are out of scope. Validation assumes source inputs stay unchanged by
other processes during the call.

Functions that receive repository contents, listings, presence, or stats
directly from the reader take its branded types, including when an optional lookup
finds no file or Git falls back to a filesystem walk. A type test checks the return types
of the reader methods. The module making the build or validation decision unwraps the
value with a reader accessor. It can then pass plain text to general-purpose helpers for position calculation, hashing, or
removing a generator version.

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
forbidden. ESLint forbids `getBuiltinModule` and `loadEnvFile` in all positions,
including identifiers, property keys, string literals, and template literals. Reader
factories and pipeline entry points have designated callers. That rule matches
resolved pipeline paths. In core production code, including the reader,
TypeScript ESLint's
`consistent-type-assertions` uses `assertionStyle: 'never'` and allows
`as const`. ESLint fixtures cover all four extensions, and type tests check
that reader values stay branded at consumer boundaries. Bundle tree comparisons require
reader bytes on both sides. Generated repo-root artifacts use a separate comparison.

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
