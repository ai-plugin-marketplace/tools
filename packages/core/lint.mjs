import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { checkCoreProjectFiles, coreLintFiles } from '../../eslint.config.mjs';

try {
  checkCoreProjectFiles();
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

const eslint = new URL('bin/eslint.js', import.meta.resolve('eslint/package.json'));
const { error, status } = spawnSync(
  process.execPath,
  [fileURLToPath(eslint), '--max-warnings=0', ...process.argv.slice(2), '--', ...coreLintFiles],
  { stdio: 'inherit' },
);
if (error) throw error;
process.exitCode = status ?? 1;
