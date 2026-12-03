import { findNamedPlugin } from './find-named-plugin.js';

const cliPluginLookup = Symbol.for('@ai-plugin-marketplace/core/cli-plugin-lookup');

export interface CliPluginLookup {
  readonly argument?: string;
  readonly select?: (path: string) => void;
}

export function findPluginForOperation(receiver: unknown, targetPath: unknown) {
  // The dispatcher supplies the original argument and consumes the selected path.
  // Read this context only when the operation reaches its missing-path check.
  const cli = (receiver as { [cliPluginLookup]?: CliPluginLookup } | undefined)?.[cliPluginLookup];
  if (cli === undefined) return findNamedPlugin(targetPath);

  const lookup = findNamedPlugin(cli.argument);
  if (typeof lookup === 'string') {
    cli.select?.(lookup);
    return lookup;
  }
  return lookup?.then((selected) => {
    if (selected !== undefined) cli.select?.(selected);
    return selected;
  });
}
