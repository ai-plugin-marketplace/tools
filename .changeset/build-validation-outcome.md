---
'@ai-plugin-marketplace/core': minor
'@ai-plugin-marketplace/cli': patch
---

Add `buildWithOutcome(path, options?)` to return per-plugin build results and standalone validation, including freshness and the published-surface check. The public API adds `BuildOutcome` and `BuildFreshnessIoFinding`. Fail-fast builds propagate the original build rejection. When a repository read interrupts a build without fail-fast enabled, the outcome includes the completed plugin results and the recorded findings. A failure in standalone validation also returns the completed results with a hard finding.

The observing repository reader records hard `freshness-io` findings at failed lookup paths, with no `plugin` field. During discovery, a failed presence probe keeps its native Boolean decision and records I/O failures, so a denied config lookup can leave the plugin out of discovery and still fail outcome validation. Missing optional inputs retain their usual behavior. Output failures during the build reject it. Freshness regeneration removes its own partial bundle if it fails.

The pipeline uses the normalizer for target rules and bundling. Open Plugins requires the root `plugin.json` and Kiro reports a migration advisory for a legacy `POWER.md`. Compiled parity compares generated bundle trees separately from reported artifacts and includes empty directories, entry kinds, modes and symlink targets.

The repository reader brands core filesystem inputs. Core production lint covers the parsed TypeScript project and ignores inline ESLint configuration. Core tests and test support are linted separately. CI compiles `origin/main` separately for parity checks.
