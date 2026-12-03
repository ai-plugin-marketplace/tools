---
'@ai-plugin-marketplace/core': patch
'@ai-plugin-marketplace/cli': patch
---

The CLI commands `build`, `validate`, `lint`, `add-target`, and `check-support`
and their core equivalents keep the existing behavior for successful calls
and errors other than a missing bare plugin name. `scaffold` takes the name
of a new plugin.

When a bare name produces a missing-path error, lookup starts at the nearest
ancestor marked by `aipm.repo.ts`, `aipm.workspace.ts`, or a `plugins/` directory
in the same Git worktree. It checks only the supplied spelling under that
layout's `pluginsRoot` (default `plugins/`). If discovery recognizes a plugin there,
the command behaves as if that path had been supplied directly. Each Git query
has a five-second deadline. A lookup miss or Git timeout keeps the original error.

Lookup requires a plain Node invocation. Any Node command-line option or
non-empty `NODE_OPTIONS` keeps the original missing-path diagnostic.

Parity covers regular config and Git files, valid UTF-8 paths, serial calls
that are each awaited before the next, and environments without debugging
variables. The lookup can evaluate `aipm.repo.ts` and its imports in a separate
Node process to read `pluginsRoot`, in addition to the operation's own config
loads. The repo config and its imports must be pure declarations for this
lookup. They must leave external state untouched and derive their values
without reading arguments, the environment, the clock, the filesystem, or any
module surface beyond their own imports. Lookup output and Node diagnostics
stay in the child process. Output, return values, error fields, and final
filesystem state follow the usual path handling. Timing and stack frames are
excluded.
