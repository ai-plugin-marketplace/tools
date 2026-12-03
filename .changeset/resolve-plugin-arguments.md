---
'@ai-plugin-marketplace/cli': patch
---

The CLI looks up bare plugin names for `build`, `validate`, `lint`, `add-target`,
and `check-support` after the command reports that the plugin path does not exist.
Existing paths and other errors follow the usual command behavior. The core API
continues to take paths.

The CLI runs `git rev-parse --show-toplevel` with the caller’s environment and
a one-second deadline. It walks from the working directory to that top level
and uses the first directory with `aipm.repo.ts`, `aipm.workspace.ts`, or a
`plugins/` directory. It reads `pluginsRoot` with core’s repo config loader
(default `plugins/`) and checks exactly `<pluginsRoot>/<name>`, with the name as
given. If marketplace discovery recognizes the candidate as a plugin, the
command calls the same core operation with that explicit path. If Git cannot
identify a worktree in time or lookup fails, the command reports the original
error.

Lookup adds one repo config load before the command runs with the selected
path. When `aipm.repo.ts` is present, its evaluation and imports can emit Node
runtime diagnostics, including loader debug output, warnings, and deprecations
under the caller’s Node settings.
