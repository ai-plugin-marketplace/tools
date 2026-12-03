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
