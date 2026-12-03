---
'@ai-plugin-marketplace/core': minor
'@ai-plugin-marketplace/cli': patch
---

Add `buildWithOutcome(path, options?)` to return per-plugin build results and standalone validation, including freshness and the published-surface check. The public API adds `BuildOutcome` and `BuildFreshnessIoFinding`. Fail-fast builds propagate the original build rejection. When a repository read interrupts a build without fail-fast enabled, the outcome includes the completed plugin results and the recorded findings. A failure in standalone validation also returns the completed results with a hard finding.

The invocation’s reader covers core’s own repository reads. It preserves native presence decisions and records lookup errors as hard, plugin-free `freshness-io` findings. Findings name the lookup path and are deduplicated by path and error code. A shared-parent failure is reported at the parent path. Sibling findings are best effort after a read failure. Output write failures during the build reject it.

Before a normalizer validator or bundler runs, core checks the plugin source tree, including symlink targets, for failed lookups. The normalizer still uses native filesystem exports. Read failures surfaced by the normalizer, subprocesses, or the config loader reject a fail-fast build or produce a hard finding in a returned outcome. Special entries such as FIFOs, devices, and virtual filesystem entries are outside the filesystem guarantees. Validation assumes stable source inputs during the call.

Compiled parity covers the Open Plugins root `plugin.json` requirement and Kiro’s legacy `POWER.md` advisory on main. Bundle tree comparisons include empty directories, entry kinds, modes, symlink targets, and file bytes. Legacy `validate()` now removes its temporary bundle directory when freshness regeneration throws. Main leaves the partial directory.

Core production lint covers the parsed TypeScript project and ignores inline ESLint configuration. The reader brands raw filesystem inputs. Derived values and deliberate circumvention of the lint and type rules are outside that guarantee. Core tests and test support are linted separately. CI compiles `origin/main` separately for parity checks.
