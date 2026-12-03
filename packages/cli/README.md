# @ai-plugin-marketplace/cli

The `aipm` binary — a thin CLI wrapper around
[`@ai-plugin-marketplace/core`](../core).

## Install

First, establish a local `package.json` so the install below cannot land in the wrong place.
Use a bootstrap directory distinct from the plugin repo `aipm init` creates below — `aipm init`
refuses to scaffold into a directory that already has files in it:

```sh
mkdir aipm-bootstrap && cd aipm-bootstrap
npm init -y
pnpm add -D @ai-plugin-marketplace/cli
```

> **Workspace hazard.** If you skip `npm init -y` (or otherwise create a local `package.json`
> first) and run `pnpm add` from a directory that has no `package.json` of its own but sits
> under an existing pnpm workspace (an ancestor directory has a `pnpm-workspace.yaml`), pnpm
> will silently walk up and modify the ANCESTOR's `package.json` and lockfile instead — polluting
> an unrelated project with no warning. Always create a package boundary (`npm init -y`, or
> `aipm init`, which does this for you) before installing.

## Commands

| Command                             | Description                                                                                                                                         |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `aipm init [dir]`                   | Scaffold a new plugin repo (default: cwd)                                                                                                           |
| `aipm init --name <name> [dir]`     | Scaffold a new plugin repo with an explicit marketplace/package name                                                                                |
| `aipm init --refresh [dir]`         | Update toolkit-owned scaffold files in an existing repo                                                                                             |
| `aipm build [path]`                 | Build plugin artifacts (default: cwd); refuses to run with a toolkit older than the one that generated existing artifacts (see `--force-downgrade`) |
| `aipm validate [path]`              | Run validators on plugins (default: cwd)                                                                                                            |
| `aipm lint [path]`                  | Run the lint engine on plugins (default: cwd)                                                                                                       |
| `aipm scaffold <name>`              | Create a new plugin from templates                                                                                                                  |
| `aipm migrate [path]`               | Apply schema migrations (no-op in this version)                                                                                                     |
| `aipm check-support <plugin>`       | Diagnose a plugin's target support envelope                                                                                                         |
| `aipm add-target <plugin> <target>` | Scaffold target-specific files for an existing plugin                                                                                               |
| `aipm list-targets`                 | List target IDs this toolkit version knows about                                                                                                    |

### Plugin names

The CLI and core accept bare plugin names for `build`, `validate`, `lint`,
`add-target`, and `check-support`. Existing paths and other operation errors
keep their usual behavior. `scaffold` takes the name of a new plugin.

When a bare name produces a missing-path error, core reads the checkout
metadata to find the nearest ancestor in the same worktree with an
`aipm.repo.ts`, an `aipm.workspace.ts`, or a `plugins/` directory. It checks
one path under that layout’s `pluginsRoot` (default `plugins/`). A recognized
plugin is passed to the operation by path. A miss keeps the original error.

Lookup can evaluate `aipm.repo.ts` and its imports to read `pluginsRoot`, in
addition to the config evaluations for the selected path. Lookup uses
the caller’s config loader, module URLs, and hooks. The lookup uses a
per-call jiti instance and transformer, skips the disk transpile cache,
and clears the CommonJS cache entries it adds. Ordinary config loading
keeps its usual cache behavior.

For programs that call the core API several times in one process, an edit
to a dependency of `aipm.repo.ts` may still leave the first version in use.
This applies to ES modules cached by Node during name lookup, whether
loaded by native `import` or through `createRequire`. For example, a
bare-name `check-support` can load a layout module before an edit, so the
next build sees the earlier layout. With an explicit path,
`check-support` only reads the plugin envelope, and the next build sees
the edit. Each CLI invocation starts a new process and gets its own
module cache.

Lookup can emit Node diagnostics for its config evaluation, including
module loader debug output, warnings, and deprecations under the
caller’s Node settings. Compiled parity compares stdout and stderr in
full and checks return values, error fields, and filesystem changes.
Elapsed time and stack frames can vary.

### Flags

| Flag                           | Applies to           | Description                                                                                                             |
| ------------------------------ | -------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `--name <name>`                | `init`               | Sets the new repo's marketplace name AND package name (default: `$USER-ai-plugins`); must be unique across marketplaces |
| `--refresh`                    | `init`               | Refresh an existing repo instead of creating one                                                                        |
| `--force`                      | `init --refresh`     | Overwrite locally-modified scaffold files                                                                               |
| `--force-downgrade`            | `build`              | Proceed even when the installed toolkit is older than the version that generated existing artifacts (restamps with it)  |
| `--as <mode>`                  | `lint`               | Discovery mode (only `aipm-repo` is supported today)                                                                    |
| `--format <text\|json\|sarif>` | `lint`               | Output format (default: `text`)                                                                                         |
| `--rule <id>=<severity>`       | `lint`               | Override a rule's severity (`error`\|`warn`\|`info`\|`off`); repeatable                                                 |
| `--verbose`                    | `lint --format text` | Append each diagnostic's docs URL                                                                                       |
| `--help`, `-h`                 | any                  | Show the help message                                                                                                   |
| `--version`, `-V`              | any                  | Print the toolkit version                                                                                               |

## Quick start

Starting from the bootstrap directory above (`aipm init`'s target directory must not already
exist or must be empty, so it scaffolds a fresh subdirectory rather than the one you just
`npm init`'d):

```sh
pnpm exec aipm init my-plugins
cd my-plugins
pnpm install
pnpm exec aipm scaffold my-plugin
```

`aipm` isn't on `PATH` for a non-global dev-dependency install like this one — use `pnpm exec`
for every `aipm` invocation.

`aipm init` also warns (to stderr) if it detects an ancestor `pnpm-workspace.yaml` above the
target directory, since a later `pnpm install` there could still be swept into that workspace.

## Upgrading

```sh
pnpm up @ai-plugin-marketplace/cli
```

For major upgrades, run `aipm migrate` after updating to apply any schema migrations.

## Links

- [Architecture spec](https://github.com/ai-plugin-marketplace/tools/blob/main/docs/specs/architecture.md) (§8.2 for CLI contract details)
- [Repository](https://github.com/ai-plugin-marketplace/tools)

## License

MIT
