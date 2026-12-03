---
'@ai-plugin-marketplace/core': patch
'@ai-plugin-marketplace/cli': patch
---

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
the caller’s config loader, module URLs, and hooks and skips jiti’s
transpile cache on disk. It releases new entries from Node’s
`require.cache` after lookup. Ordinary operations use the standard loader
and its caches.

Node can retain native ES modules at their original URLs across awaited
calls, including ES modules loaded through `createRequire`. After a build
loads one of these modules, a later build can see the same cached layout
even if the file has changed. A bare `check-support` can also populate
that cache during lookup. An explicit `check-support` reads the plugin
envelope without evaluating `aipm.repo.ts`, so a later build can see an
edit that the bare-name sequence does not see.

Lookup can emit Node diagnostics for its config evaluation, including
module loader debug output, warnings, and deprecations under the
caller’s Node settings. Compiled parity compares stdout and stderr in
full and checks return values, error fields, and filesystem changes.
Elapsed time and stack frames can vary.
