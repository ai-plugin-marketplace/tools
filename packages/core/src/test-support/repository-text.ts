import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { repositoryFs, type RepositoryText } from '../pipeline/repository-fs.js';

export function readFixtureText(text: string, name = 'fixture'): RepositoryText {
  const dir = mkdtempSync(join(tmpdir(), 'aipm-text-'));
  try {
    const file = join(dir, name);
    writeFileSync(file, text);
    return repositoryFs.readFileSync(file, 'utf8');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
