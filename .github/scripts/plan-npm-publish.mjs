#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const [command, ...flags] = process.argv.slice(2);
const tool = basename(process.argv[1]);
if (
  (tool === 'npm' && ['info', 'profile'].includes(command)) ||
  (tool === 'pnpm' && command === '--version')
) {
  const result = spawnSync(tool, [command, ...flags], {
    env: { ...process.env, PATH: process.env.AIPM_RELEASE_PATH },
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} else if (tool === 'pnpm' && command === 'publish' && flags.includes('--tag')) {
  // Changesets supplies the working directory, dist-tag, access, and registry for each publish.
  const registry = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => /^npm_config_(?:@[^:]+:)?registry$/.test(key)),
  );
  writeFileSync(
    join(process.env.AIPM_RELEASE_PLAN, basename(process.cwd()) + '.json'),
    JSON.stringify({
      cwd: process.cwd(),
      flags: flags.filter((flag) => flag !== '--no-git-checks'),
      registry,
    }),
    { flag: 'wx' },
  );
} else {
  throw new Error(`Unexpected Changesets ${tool} command '${command}'.`);
}
