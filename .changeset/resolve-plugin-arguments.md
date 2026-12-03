---
'@ai-plugin-marketplace/core': patch
'@ai-plugin-marketplace/cli': patch
---

The CLI commands `build`, `validate`, `lint`, `add-target`, and `check-support`
and their core equivalents keep the existing behavior for successful calls
and errors other than a missing bare plugin name. `scaffold` takes the name
of a new plugin.

When the usual path is missing for a bare name, lookup starts at the nearest
ancestor marked by `aipm.repo.ts`, `aipm.workspace.ts`, or a `plugins/` directory
in the same Git worktree. Each Git query has a five-second deadline. The lookup
checks one candidate under `pluginsRoot` (default `plugins/`). If discovery
recognizes the candidate as a plugin, the command behaves as if that path
had been supplied directly. A lookup miss or Git timeout keeps the original
missing-path error.

Lookup runs with default Node startup settings. Any Node command-line option
or non-empty `NODE_OPTIONS` disables lookup and leaves the original diagnostic
in place.

The parity guarantee covers regular-file configuration, valid UTF-8 paths,
separately awaited calls, and environments without debugging variables.
Lookup can evaluate `aipm.repo.ts` and its imports in a separate Node process
to read `pluginsRoot`. That evaluation is additional to the operation's
own config loads. Its stdout and stderr, including Node diagnostics, stay
in the lookup process. Config declarations used for lookup should be free
of side effects. The operation's output, return values, error fields, and
final filesystem state follow the usual path handling. Timing and stack
frames are excluded.
