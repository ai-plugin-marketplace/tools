# Contributing to `@ai-plugin-marketplace/tools`

## Prerequisites

- **Node.js ≥ 20** and **pnpm ≥ 10**
- A local checkout of this repo

## Setup

```bash
pnpm install   # installs deps and sets up the pre-commit hook via husky
```

## Development workflow

```bash
pnpm run build        # tsc + API Extractor rollup (Nx-cached)
pnpm run check        # full gate: typecheck + lint + knip + syncpack + format + api-report + test
pnpm run test         # run all tests (Nx-cached, per-package Vitest)
pnpm run fix:format   # auto-format everything
pnpm run fix:lint-ts  # auto-fix lint across packages
```

The workspace `test` and `check` commands build core from the local `origin/main` ref in a
temporary worktree for the compiled build outcome tests. Run `git fetch origin main` to refresh
that ref. The CLI parity tests use the CLI compiled in the same checkout. CI requires the
baseline. Local runs from source archives, without the ref, or without Git on PATH report
why parity was skipped.

A **pre-commit hook** (husky + lint-staged) auto-formats staged files and runs ESLint `--fix`
before each commit. If the hook fails, fix the reported issues then re-stage and retry.

## Adding a new target

Host-specific code lives in [`@ai-plugin-marketplace/normalizer`](https://github.com/ai-plugin-marketplace/normalizer),
which `core` depends on. A new target lands there first.

1. In the normalizer repository, create `src/targets/<id>/` with `schemas.ts`, `transform.ts`,
   `validate.ts`, `scaffold.ts`, and (if it produces a standalone bundle) `bundle.ts`; export what
   the pipeline needs from `src/index.ts`; add the target to the cross-import isolation rule in
   its `eslint.config.mjs`; release it.
2. Here, raise the `@ai-plugin-marketplace/normalizer` range in `packages/core/package.json`.
3. Add `<id>` to `TARGET_IDS` in `packages/core/src/pipeline/types.ts` and `TargetId` union.
4. Wire into the pipeline orchestrators (`build.ts`, `validate.ts`, `scaffold.ts`).
5. Run `pnpm run check` — green is the exit criterion.

See [`docs/specs/architecture.md`](./docs/specs/architecture.md) §12.4 and §12.5 for the internal
module interface and forward-compatibility seam.

## Bumping the pinned template revision

The `packages/core` gemini/kiro bundle parity suites compare this repo's bundler output against a
committed oracle in `ai-plugin-marketplace/template`. That revision is pinned as a single 40-char
SHA in [`.github/template-repo.rev`](./.github/template-repo.rev) — the **only** place the SHA
lives (never duplicated in workflow YAML or test code). CI's `check` job reads that file, checks
out `ai-plugin-marketplace/template` at that SHA, and points `AIPM_TEMPLATE_REPO` at it with
`AIPM_REQUIRE_TEMPLATE=1` set, so the parity suites run (not skip) and must pass.

To bump the pin:

1. Update `.github/template-repo.rev` to the new 40-char SHA (a plain one-line PR).
2. Push and let CI run. **A parity failure on a bump PR is a legitimate signal** that the template
   and this repo have drifted (e.g. the bundlers changed what they emit, or the template's
   `plugins/skill-evaluator` fixture/oracle changed) — investigate and reconcile before merging.
   Never merge a bump by weakening or deleting the parity assertions to force a pass.
3. Locally, `AIPM_TEMPLATE_REPO=<path-to-checkout-at-the-new-SHA> pnpm run check` reproduces the
   same suites without needing a CI run.

## Releasing

See [`RELEASING.md`](./RELEASING.md).
