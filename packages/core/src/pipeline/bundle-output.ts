import * as fs from 'node:fs';
import * as path from 'node:path';

/** Store staged names independently of the temporary filesystem's filename policy. */
export class BundleOutput {
  private readonly spellings = new Map<string, string>();
  private readonly names = new Map<string, string>();

  constructor(
    readonly root: string,
    private readonly staged = false,
    readonly publish?: (file: string) => void,
  ) {}

  pathFor(file: string): string {
    if (!this.staged || file === this.root) return file;
    const parts = path
      .relative(this.root, file)
      .split(path.sep)
      .map((name) => {
        let spelling = this.spellings.get(name);
        if (spelling === undefined) {
          spelling = String(this.spellings.size);
          this.spellings.set(name, spelling);
          this.names.set(spelling, name);
        }
        return spelling;
      });
    return path.join(this.root, ...parts);
  }

  entries(directory: string): { name: string; directory: boolean }[] {
    const entries = fs
      .readdirSync(this.pathFor(directory), { withFileTypes: true })
      .map((entry) => ({
        name: this.names.get(entry.name) ?? entry.name,
        directory: entry.isDirectory(),
      }));
    return this.staged
      ? entries.sort((a, b) => Buffer.from(a.name).compare(Buffer.from(b.name)))
      : entries;
  }
}
