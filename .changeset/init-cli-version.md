---
'@ai-plugin-marketplace/core': minor
'@ai-plugin-marketplace/cli': patch
---

Scaffold with verified CLI release metadata while preserving programmatic `init(dir)` and
`init(dir, { name })` calls. The default CLI release comes from the toolkit build. The CLI
dependency range must include the bundled release. Programmatic `init` accepts compatible
`cliVersion` shorthand and SemVer build identifiers. It normalizes loose forms such as `0.08.0`
and rejects specifiers that could resolve to files or URLs. `aipm init` uses its own installed
manifest. The release workflow publishes CLI before core. After packaging hooks finish, it checks
the tarball pnpm passes to npm and downloads and verifies the CLI version named by core before
publishing core. CLI-only releases use the same verifier. It checks legacy `main` resolution,
declared types and binary files, and root export targets using Node's export rules. Versions must
survive npm publishing unchanged.

The check trusts the repository's lifecycle hooks and registry configuration. Hooks that remove
or bypass the check and configurations that send core and CLI to different registries are outside
this guarantee. npm reads the staged core tarball after verification, so the uploaded core bytes
may differ from the checked bytes.
