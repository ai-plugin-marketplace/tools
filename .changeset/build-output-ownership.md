---
'@ai-plugin-marketplace/core': minor
'@ai-plugin-marketplace/cli': minor
---

Stage repo-root artifacts and Gemini and Kiro bundle members with exclusive creation on the output filesystem. Reject conflicting bytes and foreign entries before overwriting them. Equivalent bundle destinations share one installed tree when their staged members agree. Each plugin and each equivalent member keeps its artifact record. Core runs the published Gemini and Kiro bundlers in private temporary directories, then claims their files on the output filesystem. Kiro supports Agent Plugins and legacy powers.

Resolve workspace and bundle output parents before staging, publication, and cleanup. Follow output directory symlinks, including a configured dist directory. Report the output and the symlinked parent when the resolved entry is in a plugin source or is used to reach one. Stage workspace and bundle outputs on the destination filesystem. Bundle cleanup can replace a symlink at the bundle destination itself.

Inventory plugin trees, including entries reached through source symlinks and the paths used to reach them, by device and inode. Check existing entries before replacement, in-place writes, and cleanup. Recursive cleanup treats links as leaves. Named builds inventory siblings from the configured plugins root. Create a new Claude hook marker exclusively at its final path and stage replacements in system temporary storage. If a rename cannot publish the replacement, check the other hook output names and the open marker's device and inode before updating it in place. Rebuilding under a read-only repository root requires no staging in the plugin's hooks directory.

Preserve the bytes, diagnostics, CLI output, and public API for builds without ownership conflicts. A source symlink into a generated bundle protects the linked entry from replacement on rebuild. If access prevents classifying a possible output or source alias, report the inaccessible path and refuse the build.

A refusal can leave partial output or change timestamps. When a directory denies staging, build checks the device and inode of each existing output before writing in place. It refuses two contributor names for the same entry and preserves entries that belong to a plugin. Access times, hard links to files outside the source inventory, leaf-symlink handling, and mount points within the repository, plugin sources, or bundle destinations are outside the ownership guarantee. Staging and publication require the same filename equivalence rules.
