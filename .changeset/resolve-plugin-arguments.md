---
'@ai-plugin-marketplace/core': patch
'@ai-plugin-marketplace/cli': patch
---

The CLI commands `build`, `validate`, `lint`, `add-target`, and `check-support`
and their core equivalents start with their usual path handling. Successful
calls and errors other than a missing plugin use that path throughout, including
config loading and file writes. `scaffold` continues to take a new plugin name.

When a bare name would produce the missing-plugin error, the lookup finds the
nearest marketplace in the current Git worktree. An `aipm.repo.ts`,
`aipm.workspace.ts`, or `plugins/` directory marks a marketplace. The lookup
reads `pluginsRoot` from `aipm.repo.ts` when present and checks that one root for
the name. If marketplace discovery recognizes the entry as a plugin, the
command proceeds as if called with that explicit path. Otherwise it reports the
original error.

Separately awaited calls resolve their arguments independently.
