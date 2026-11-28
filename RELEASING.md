# Releasing `@ai-plugin-marketplace/*`

[Changesets](https://github.com/changesets/changesets) versions
`@ai-plugin-marketplace/core` and `@ai-plugin-marketplace/cli` independently. The CLI depends on
core via `workspace:^`, which pnpm rewrites to a caret range based on core's workspace version
when packaging the CLI.

## Publishing

The [Release workflow](.github/workflows/release.yml) publishes to npm using OIDC trusted
publishing. Configure the npm trusted publisher for each package to use the
`ai-plugin-marketplace/tools` repository, the `release.yml` workflow, and the `npm-publish` GitHub
environment. The workflow requests `id-token: write` to authenticate with npm.

1. Run `pnpm changeset` to record the bump for each affected package. Commit the changeset with the
   change.
2. On push to `main`, the Changesets action opens or updates the **Version Packages** pull request
   with the version and changelog updates.
3. Merge the Version Packages pull request. The next run builds and publishes the unpublished
   package versions. Maintainers can also run the workflow manually from the **Release** workflow
   page in GitHub Actions.

Release artifacts must go through `pnpm build` and `pnpm pack`. Changesets selects the
unpublished versions and their dist-tags. The release command runs the selected packages'
prepublish hooks, then packs and checks the selected tarballs. The verifier requires each
package's declared runtime, types, and binary files and follows every path in its root exports.
When core is selected, the verifier also checks its bundled CLI name and version against the
CLI tarball. Use package versions npm publishes unchanged. The pair verifier rejects versions
npm would rewrite, including versions with build identifiers.

The release command keeps the checked archives in memory and confirms their integrity against
npm's publish output. npm must accept the CLI before core uploads. If Changesets skips an
already-published CLI version, the command retrieves and checks that exact version's tarball
from the registry before uploading core. A CLI-only release packs and checks the CLI archive.
The release command runs publish and postpublish hooks after the uploads finish.

A raw TypeScript build cannot prepare a release. To pack and verify a local pair:

```sh
pnpm build
pnpm --filter @ai-plugin-marketplace/cli pack --out cli.tgz
pnpm --filter @ai-plugin-marketplace/core pack --out core.tgz
node .github/scripts/verify-npm-publish.mjs core.tgz cli.tgz
```

A **minor or patch** toolkit release never requires downstream plugin authors to change their
manifests (architecture spec §9.3). Major releases may require running
`pnpm exec aipm migrate` before `pnpm exec aipm build` (migration is a no-op today).

### Known limitations

- Export conditions are evaluated in package manifest order. A `default` condition introduced
  before `import` by `publishConfig.exports` can change which file consumers load. The verifier
  checks that all declared root export files exist in the tarball.
- When testing local CLI and core tarballs, pnpm can resolve the CLI's core dependency to an
  older registry version even with the local core tarball installed directly. That older core
  can cause `aipm init` to write the core version as the CLI range. Use a pnpm override to
  point the CLI's core dependency at the matching local core tarball when testing the pair.

## How downstream consumes this

A plugin repo (see `aipm init`, or the
[`template`](https://github.com/ai-plugin-marketplace/template)) depends on
`@ai-plugin-marketplace/cli` + `@ai-plugin-marketplace/core` via `^semver` and runs everything
through the `aipm` binary. Use this command when both versions fit their existing dependency
ranges and the selected core version satisfies the selected CLI release's core dependency range:

```sh
pnpm up @ai-plugin-marketplace/cli @ai-plugin-marketplace/core
pnpm exec aipm build
```

To cross a caret boundary, including a pre-1.0 minor line, select versions for both packages.
For example, CLI `0.8.0` depends on core `^0.11.0`. With an existing core range `^0.10.0`,
select a compatible pair explicitly:

```sh
pnpm add -D @ai-plugin-marketplace/cli@0.8.0 @ai-plugin-marketplace/core@0.11.0
pnpm exec aipm build
```
