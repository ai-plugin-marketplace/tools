---
'@ai-plugin-marketplace/core': minor
'@ai-plugin-marketplace/cli': minor
---

Kiro powers follow the Agent Plugins layout, through `@ai-plugin-marketplace/normalizer` 0.3.

- A Kiro power's manifest is the plugin root's `plugin.json`, the same file Open Plugins reads, with `version`, `description`, `author.name` and `keywords`. `aipm scaffold` writes it instead of `POWER.md`, and when both `kiro` and `open-plugins` are scaffolded it writes one `plugin.json` with Kiro's fields. Its MCP servers go in the root `mcp.json` in the Agent Plugins shape, so a plugin with MCP servers can now declare both targets.
- `POWER.md` still satisfies the `kiro` target when there is no root `plugin.json`, with a soft warning that it is the legacy format. When `plugin.json` exists, Kiro reads it and ignores `POWER.md`. Name and version consistency read whichever file Kiro uses.
- `aipm add-target kiro` on a legacy power leaves it as it is, and on a plugin whose root `plugin.json` another target wrote it adds the fields Kiro needs (existing values never change, and a missing `version` is the one `aipm.config.ts` resolves to; the command refuses, changing nothing, if the config cannot be loaded or if rewriting the manifest would alter one of its numbers). Adding a target that writes a root `plugin.json` to a legacy Kiro power is refused with migration steps, since Kiro would read that file instead of `POWER.md`. A leftover `POWER.md` beside `plugin.json` is no longer frontmatter-checked.
- `aipm add-target` refuses, changing nothing, when the files the new target shares with the plugin's other targets (root `plugin.json`, `mcp.json`, `.mcp.json`) would not be valid for it, for example an Open Plugins `mcp.json` with a server Kiro rejects. It runs the target's validator on a temporary copy of the plugin first. It also refuses when a shared file is a symlink or not a regular file, or when a file it would write sits under a symlink.
- `aipm build` refuses to write a repo-root legacy `POWER.md` under a foreign repo-root `plugin.json`, which Kiro would read instead.
- The Kiro bundle and the repo-root Kiro power now carry `plugin.json` instead of `POWER.md`.
- `FindingCode` now includes every code the normalizer defines, so it can no longer fall behind the normalizer. This adds `skill-frontmatter-removed`, `skill-frontmatter-unenforced` and `skill-frontmatter-unrecorded`.

To migrate a Kiro power, move the `POWER.md` frontmatter into a root `plugin.json` with `"$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"`, add `author.name` and `keywords`, move any instructions from the `POWER.md` body into a skill, and delete `POWER.md`.
