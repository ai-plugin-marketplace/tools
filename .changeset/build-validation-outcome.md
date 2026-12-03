---
'@ai-plugin-marketplace/core': minor
'@ai-plugin-marketplace/cli': patch
---

Add `buildWithOutcome(path, options?)` to return per-plugin build results and standalone validation, including freshness and the published-surface check. The public API adds `BuildOutcome` and `BuildFreshnessIoFinding`. Fail-fast builds propagate the original build rejection. When a repository read interrupts a build without fail-fast enabled, the outcome includes completed plugin results and the recorded findings.

The invocation’s reader covers core’s own repository reads, including top-level config lookups. It preserves native presence decisions and records lookup errors as hard, plugin-free `freshness-io` findings. Findings name the lookup path and are deduplicated by path and error code. Discovery lookups blocked by the same directory produce one finding at the first lookup path. A failed operation on a parent directory is reported at that directory. Sibling findings are best effort after a read failure. Core writes during the build phase produce hard findings without fail-fast and reject with the original error in fail-fast mode. If standalone validation cannot create or remove a temporary bundle directory, the outcome includes completed plugin results and a hard, plugin-free finding naming the path in either mode. Git listings use stdout, and build outcomes record read warnings from the first 64 KiB of stderr.

The reader excludes the normalizer’s internal reads and error handling, subprocess reads, and config-loader reads. As on main, the normalizer may treat failed reads as absence or return schema findings, including a soft finding for an unreadable or oversized Open Plugins `mcp.json`. A config load failure prevents a pass. An exception that escapes the normalizer rejects with the original error in fail-fast mode or produces a hard finding otherwise. Special entries such as FIFOs, devices, and virtual filesystem entries are outside the filesystem guarantees. Validation assumes stable source inputs during the call.

Compiled parity covers the Open Plugins root `plugin.json` requirement and Kiro’s legacy `POWER.md` advisory on main. Bundle tree comparisons include empty directories, entry kinds, modes, symlink targets, and file bytes. Legacy `validate()` now removes its temporary bundle directory when freshness regeneration throws. Main leaves the partial directory.

Core production lint covers the parsed TypeScript project and ignores inline ESLint configuration. The reader brands raw filesystem inputs. Derived values and deliberate circumvention of the lint and type rules are outside that guarantee. Core tests and test support are linted separately. CI compiles `origin/main` separately for parity checks.
