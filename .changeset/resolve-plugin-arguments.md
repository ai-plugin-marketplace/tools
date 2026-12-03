---
'@ai-plugin-marketplace/core': patch
'@ai-plugin-marketplace/cli': patch
---

The CLI and core accept bare plugin names for `build`, `validate`, `lint`,
`add-target`, and `check-support`. Existing paths and other operation errors
keep their usual behavior. `scaffold` takes the name of a new plugin.

When a bare name produces a missing-path error, core looks for the nearest
ancestor in the same Git worktree with an `aipm.repo.ts`, an
`aipm.workspace.ts`, or a `plugins/` directory. Core checks one path under
that layout's configured `pluginsRoot` (default `plugins/`), using the name
as supplied. If discovery recognizes a plugin there, the operation proceeds
as if it received that path. A miss or a Git query exceeding five seconds
keeps the original error.

Lookup can evaluate `aipm.repo.ts` and its imports once to read
`pluginsRoot`, in addition to the config loads for the selected path. It
uses the same config loader in the calling process. Each awaited call
runs a fresh lookup. Core releases CommonJS cache entries added by lookup
before continuing the operation. Native ES module imports keep Node's
process-wide lifetime, so a change to an imported ES module between calls
can leave the previous layout in use.

Parity covers output, return values, error fields, and filesystem changes
for configs and imports that are pure declarations, regular config and
Git files, and valid UTF-8 paths. It assumes the repository is untouched
by other activity during the operation and uses the default debugging,
warning, deprecation, module-cache, and compile-cache settings. Timing and
stack frames can vary.
