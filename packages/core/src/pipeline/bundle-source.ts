import * as fs from 'node:fs';
import * as path from 'node:path';

import type { BundleOutput } from './bundle-output.js';

interface StagedFile {
  content: string;
  mode: number | undefined;
}

interface BundleInput {
  path: string;
  hook?: StagedFile;
  directory?: string[];
  removed?: true;
}

/** Read authored resources and the output available at this point in the build. */
export class BundleSource {
  constructor(
    private readonly resolve: (src: string, optional: boolean) => BundleInput | undefined = (
      src,
    ) => ({ path: src }),
    private readonly stagedNames: (dir: string) => Iterable<string> = () => [],
    private readonly hidden: (file: string) => boolean = () => false,
  ) {}

  exists(src: string): boolean {
    const input = this.resolve(src, true);
    return (
      input !== undefined &&
      (input.hook !== undefined || input.directory !== undefined || fs.existsSync(input.path))
    );
  }

  readText(src: string): string {
    const input = this.resolve(src, false);
    return input?.hook?.content ?? fs.readFileSync(input?.path ?? src, 'utf-8');
  }

  copyFile(src: string, dest: string, output: BundleOutput): void {
    this.copyResolvedFile(src, output.pathFor(dest), this.resolve(src, false));
    output.publish?.(dest);
  }

  private copyResolvedFile(src: string, dest: string, input: BundleInput | undefined): void {
    const hook = input?.hook;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (hook === undefined) {
      fs.copyFileSync(input?.path ?? src, dest);
    } else {
      fs.writeFileSync(dest, hook.content);
      if (hook.mode !== undefined) fs.chmodSync(dest, hook.mode & 0o7777);
    }
  }

  readDirectory(src: string): string[] {
    const input = this.resolve(src, false);
    const names = input?.directory ?? fs.readdirSync(input?.path ?? src);
    const additions = [...this.stagedNames(src)].filter(
      (name) => !fs.existsSync(path.join(input?.path ?? src, name)),
    );
    return [...new Set([...names, ...additions])].filter((name) => {
      const file = path.join(src, name);
      return !this.hidden(file) && !this.resolve(file, true)?.removed;
    });
  }

  private copyDir(
    src: string,
    dest: string,
    output: BundleOutput,
    input = this.resolve(src, false),
  ): void {
    const dir = input?.path ?? src;
    fs.mkdirSync(output.pathFor(dest), { recursive: true });
    output.publish?.(dest);
    if (input?.directory !== undefined) {
      for (const name of this.readDirectory(src)) {
        this.copyIfExists(path.join(src, name), path.join(dest, name), output);
      }
      return;
    }
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const srcPath = path.join(src, entry.name);
      if (this.hidden(srcPath)) continue;
      const destPath = path.join(dest, entry.name);
      const child = this.resolve(srcPath, false);
      if (child?.removed) continue;
      if (entry.isDirectory() || child?.directory !== undefined) {
        this.copyDir(srcPath, destPath, output, child);
      } else {
        this.copyResolvedFile(srcPath, output.pathFor(destPath), child);
        output.publish?.(destPath);
      }
    }
    for (const name of this.stagedNames(src)) {
      // An existing directory entry was already copied with its on-disk spelling.
      if (fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false }) === undefined) {
        this.copyIfExists(path.join(src, name), path.join(dest, name), output);
      }
    }
  }

  copyIfExists(src: string, dest: string, output: BundleOutput): boolean {
    const input = this.resolve(src, true);
    if (
      input === undefined ||
      (input.hook === undefined && input.directory === undefined && !fs.existsSync(input.path))
    ) {
      return false;
    }
    if (
      input.directory !== undefined ||
      (input.hook === undefined && fs.statSync(input.path).isDirectory())
    ) {
      this.copyDir(src, dest, output);
    } else {
      this.copyFile(src, dest, output);
    }
    return true;
  }
}
