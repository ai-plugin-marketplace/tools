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
the same generator version. With `failFast: true`, the build phase preserves the error from
`build()` when it rejects. Without fail-fast, a read failure that interrupts the build returns
the completed plugin results and hard findings. An exception during standalone validation
returns the completed results with a hard finding, including when a temporary freshness
directory cannot be created. Output write failures during the build reject it.
Artifact drift is hard in CI and soft locally.

The invocation’s repository reader covers core’s own reads. It preserves native presence
decisions and missing optional inputs. When a presence check returns false, the reader checks
for a lookup error, such as denied access through a symlink. Failed reads produce hard,
plugin-free `freshness-io` findings at the lookup path and set `validation.passed` to false.
Repeated failures at the same path with the same error code produce one finding. A failed
operation at a shared parent is reported there. Per-child and per-plugin attribution for that
failure is outside the contract. Sibling findings after a read failure are best effort.

The normalizer supplies target rules, hook transforms, scaffolds, and bundles. Before each validator
or bundler call, core checks the plugin source using Git’s freshness selection of tracked files and
untracked files that Git does not ignore. Outside a Git checkout the check includes every source
entry. The reader skips Git-ignored entries, follows symlinks with cycle protection, lists directories,
and opens and closes regular files for reading without parsing them. An error other than `ENOENT`
produces a hard, plugin-free `freshness-io` finding at the exact path. Compared with main, an
unreadable entry in that selection now fails validation even when no target uses that entry.

The normalizer uses Node’s filesystem exports directly. Read failures surfaced by the normalizer,
subprocesses such as Git, or the config loader make the build reject or produce a hard finding. The
reader can use a native copy exception and a separate source read to distinguish a bundle input
error from an output write error. Compiled parity covers main’s Open Plugins root `plugin.json` requirement and
Kiro’s migration advisory for a legacy `POWER.md`. It compares generated bundle trees,
including empty directories, separately from reported artifacts.

The reader checks for `aipm.config.ts`, `aipm.repo.ts`, and `aipm.workspace.ts`. Jiti handles
resolution, evaluation, transpilation, caching, and its own reads, including imported
modules and `tsconfig.json`. The config module, its imports, and other config-loader reads are
outside reader provenance. Aipm checks the resolved default export. Config load and schema failures
prevent a pass and produce hard `freshness-io` findings naming the config path when an outcome is
returned. A repo config that resolves to `undefined` uses the repo defaults and adds a hard
finding.

This release also changes legacy `validate()` cleanup. When freshness regeneration throws,
it removes its temporary bundle directory. Compiled `origin/main` leaves the partial directory.

Special entries such as FIFOs, devices, and entries on virtual filesystems are outside the
filesystem guarantees, including when reached through a symlink or from a dependency.
Validation assumes source inputs stay unchanged by other processes during the call.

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
