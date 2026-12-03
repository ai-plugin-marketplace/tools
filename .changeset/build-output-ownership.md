---
'@ai-plugin-marketplace/core': minor
'@ai-plugin-marketplace/cli': minor
---

Stage repo-root artifacts and Gemini and Kiro bundle members with exclusive creation on the output filesystem. Reject conflicting bytes and foreign entries before overwriting them. Equivalent bundle destinations share one installed tree when their staged members agree. Each plugin and each equivalent member keeps its artifact record. Core runs the published Gemini and Kiro bundlers in private temporary directories, then claims their files on the output filesystem. Kiro supports Agent Plugins and legacy powers.

Check each existing parent below the repository root before staging or publishing workspace files and bundles, and before removing retired workspace files. Refuse symlinked parents, including those of files listed in the generated-root manifest. Stage beside the output under a checked directory on the destination filesystem. Bundle destination symlinks can still be replaced at the leaf.

Inventory plugin trees, including the entries reached through source symlinks and the paths used to reach them, by device and inode before emission. Check each existing entry before replacement, in-place writing, or recursive cleanup; recursive checks treat links as leaves. Named builds inventory siblings from the configured plugins root. Use system temporary storage for transforms and private staging directories in output areas. The Claude hook marker stages beside the hook output so a read-only repository root does not block a rebuild. When the hooks directory denies staging, build checks each hook output name by device and inode before updating the existing marker in place.

Preserve the bytes, diagnostics, CLI output, and public API for builds without ownership conflicts. A source symlink into a generated bundle protects the linked entry from replacement on rebuild. If access prevents classifying a possible output or source alias, report the inaccessible path and refuse the build.

A refusal can leave partial output or change timestamps. When a directory denies staging, build checks the device and inode of each existing output before writing in place. It refuses two contributor names for the same entry and preserves entries that belong to a plugin. Access times, hard links to files outside the source inventory, leaf-symlink handling, and mount points within the repository, plugin sources, or bundle destinations are outside the ownership guarantee. Staging and publication require the same filename equivalence rules.
