import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { readJson } from './verify-npm-publish.mjs';

const changesets = createRequire(import.meta.url).resolve('@changesets/cli/bin.js');
const npmPath = fileURLToPath(new URL('./check-npm-publish.mjs', import.meta.url));
const workspace = new URL('../../', import.meta.url);
const cli = new URL('packages/cli/package.json', workspace);
const core = new URL('packages/core/package.json', workspace);

function publish(selected, excluded) {
  const original = readFileSync(excluded);
  const manifest = readJson(selected);
  // Changesets publishes every public workspace package. Keep the other package
  // visible to pnpm so it still resolves workspace dependencies when packing.
  writeFileSync(excluded, JSON.stringify({ ...JSON.parse(original), private: true }));
  try {
    execFileSync(process.execPath, [changesets, 'publish', ...process.argv.slice(2)], {
      cwd: fileURLToPath(workspace),
      stdio: 'inherit',
      env: {
        ...process.env,
        npm_config_npm_path: npmPath,
        AIPM_PUBLISH_IDENTITY: JSON.stringify({ name: manifest.name, version: manifest.version }),
        npm_config_ignore_scripts: 'false',
      },
    });
  } finally {
    writeFileSync(excluded, original);
  }
}

publish(cli, core);
publish(core, cli);
