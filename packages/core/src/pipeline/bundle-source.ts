import * as fs from 'node:fs';
import * as path from 'node:path';

import { hasErrorCode } from './output-path.js';

export class BundleInputCollision extends Error {}

interface StagedFile {
  content: string;
  mode: number | undefined;
}

interface BundleInput {
  path: string;
  hook?: StagedFile;
  directory?: string[];
  removed?: true;
  pending?: true;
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

  /** Expose the current bundle resources to the normalizer through a private input directory. */
  materialize(pluginDir: string, inputDir: string, target: 'gemini' | 'kiro'): string {
    fs.mkdirSync(inputDir);
    const copy = (relative: string, select?: (name: string) => boolean): void => {
      this.copy(path.join(pluginDir, relative), path.join(inputDir, relative), true, select);
    };
    if (target === 'gemini') {
      for (const file of ['gemini-extension.json', 'GEMINI.md', 'skills', 'agents']) copy(file);
      copy('commands', (name) => name.endsWith('.toml'));
      copy('hooks/claude.yaml');
      if (!fs.existsSync(path.join(inputDir, 'hooks/claude.yaml'))) copy('hooks/claude.yml');
    } else {
      copy('plugin.json');
      if (!fs.existsSync(path.join(inputDir, 'plugin.json'))) copy('POWER.md');
      for (const file of ['mcp.json', 'steering', 'skills']) copy(file);
      copy('agents', (name) => name.endsWith('.md'));
    }
    return inputDir;
  }

  private copy(
    src: string,
    dest: string,
    optional: boolean,
    select?: (name: string) => boolean,
  ): void {
    const input = this.resolve(src, optional);
    if (input?.removed) return;
    const physical = input?.path ?? src;
    if (
      optional &&
      (input === undefined ||
        (!input.pending &&
          input.hook === undefined &&
          input.directory === undefined &&
          !fs.existsSync(physical)))
    )
      return;

    // A resource can point at a member emitted earlier by this bundler. Let reads
    // resolve against its private output, including when that member is absent.
    if (input?.pending) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      this.createEntry(src, () => {
        fs.symlinkSync(path.relative(path.dirname(dest), physical), dest);
      });
      return;
    }
    const directory =
      input?.directory !== undefined ||
      (input?.hook === undefined &&
        (optional
          ? fs.statSync(physical)
          : (fs.lstatSync(src, { throwIfNoEntry: false }) ?? fs.statSync(physical))
        ).isDirectory());
    if (directory) {
      this.copyDirectory(src, dest, physical, input?.directory, select);
      return;
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (optional) this.resolve(src, false);
    if (input?.hook === undefined) {
      this.createEntry(src, () => {
        fs.copyFileSync(physical, dest, fs.constants.COPYFILE_EXCL);
      });
    } else {
      const { content } = input.hook;
      this.createEntry(src, () => {
        fs.writeFileSync(dest, content, { flag: 'wx' });
      });
      if (input.hook.mode !== undefined) fs.chmodSync(dest, input.hook.mode & 0o7777);
    }
  }

  private createEntry(src: string, create: () => void): void {
    try {
      create();
    } catch (error) {
      if (!hasErrorCode(error, 'EEXIST')) throw error;
      throw new BundleInputCollision(
        `Cannot stage bundle input '${src}': its name aliases another input.`,
        {
          cause: error,
        },
      );
    }
  }

  private copyDirectory(
    src: string,
    dest: string,
    physical: string,
    staged?: string[],
    select?: (name: string) => boolean,
  ): void {
    this.resolve(src, false);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    this.createEntry(src, () => {
      fs.mkdirSync(dest);
    });
    const names = staged ?? fs.readdirSync(physical);
    for (const name of names) {
      const child = path.join(src, name);
      if ((select === undefined || select(name)) && !this.hidden(child)) {
        this.copy(child, path.join(dest, name), staged !== undefined);
      }
    }
    for (const name of this.stagedNames(src)) {
      if (
        (select === undefined || select(name)) &&
        fs.lstatSync(path.join(physical, name), { throwIfNoEntry: false }) === undefined
      ) {
        this.copy(path.join(src, name), path.join(dest, name), true);
      }
    }
  }
}
