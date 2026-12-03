---
'@ai-plugin-marketplace/core': patch
'@ai-plugin-marketplace/cli': patch
---

The CLI commands `build`, `validate`, `lint`, `add-target`, and `check-support`
and their core equivalents use the usual path handling first. `scaffold`
continues to take a new plugin name.

A plugin-not-found error for a bare name triggers a search for the nearest
ancestor marked by `aipm.repo.ts`, `aipm.workspace.ts`, or a `plugins/` directory
in the same Git worktree. Each Git query has a five-second deadline. The lookup
checks one path under the configured `pluginsRoot` (default `plugins/`) using the
name as supplied. It evaluates `aipm.repo.ts`, when present, in a separate process
just to read `pluginsRoot`. If marketplace discovery recognizes the candidate,
the operation proceeds with that explicit path.

A miss or Git timeout preserves the original error. Node startup hooks
(`--import`, `--require` or `-r`, `--loader`, and `--experimental-loader` in Node
arguments or `NODE_OPTIONS`) also preserve that error and skip the lookup.

Parity with the usual path handling covers pure config declarations and
separately awaited calls. It compares exit status, output, return values and
error fields, config evaluation by the operation, and the final filesystem
state after exit. Timing and stack frames are excluded.
