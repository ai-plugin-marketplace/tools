import {
  parseDocument,
  parseFrontmatterDocument,
  parseJsonDocument,
  parseYamlDocumentFile,
} from '../src/lint/document.js';
import {
  type InvocationRepositoryFs,
  type RepositoryResult,
  parseRepositoryJson,
  parseRepositoryYaml,
  repositoryBytesEqual,
  repositoryBytesMatchArtifact,
  repositoryDirent,
  repositoryFs,
  repositoryListing,
  repositoryOptional,
  repositoryPath,
  repositoryPresence,
  repositoryStat,
  repositoryText,
} from '../src/pipeline/repository-fs.js';
// @ts-expect-error The scanner that receives unwrapped Markdown is module-private.
import type { blankLiteralRegions } from '../src/lint/rules/plugin-self-containment.js';
import { collectBodyLinks } from '../src/lint/rules/plugin-self-containment.js';
import { hasRepoConfig, hasWorkspaceConfig } from '../src/pipeline/load-config.js';
import { generatedArtifactMatches, parseRepositorySentinel } from '../src/pipeline/sentinel.js';
import {
  fillMissingJsonFields,
  lacksScaffoldVersion,
  parseDeclaredTargets,
} from '../src/pipeline/scaffold.js';
import { decideManagedFile } from '../src/pipeline/scaffold-refresh.js';

type InvalidReaderMethods<Reader> = {
  [Method in keyof Reader]: Reader[Method] extends (...args: never[]) => infer Result
    ? [Result] extends [RepositoryResult<string, unknown>]
      ? never
      : [Result] extends [void]
        ? [void] extends [Result]
          ? never
          : Method
        : Method
    : never;
}[keyof Reader];

type AssertNever<T extends never> = T;
type RepositoryReads<Reader> = Omit<Reader, 'discoveryFailures' | 'runNormalizerValidation'>;
export type ReaderResultsStayBranded = AssertNever<
  | InvalidReaderMethods<RepositoryReads<InvocationRepositoryFs>>
  | InvalidReaderMethods<RepositoryReads<typeof repositoryFs>>
>;

declare const reader: InvocationRepositoryFs;
const repoConfig = hasRepoConfig('.', reader);
const workspaceConfig = hasWorkspaceConfig('.', reader);
repositoryPresence(repoConfig);
repositoryPresence(workspaceConfig);
// @ts-expect-error Repo config presence must be unwrapped before use.
const repoConfigExists: boolean = repoConfig;
// @ts-expect-error Workspace config presence must be unwrapped before use.
const workspaceConfigExists: boolean = workspaceConfig;
void repoConfigExists;
void workspaceConfigExists;

const createdDirectory: void = repositoryFs.mkdirSync('dist', { recursive: true });
void createdDirectory;
const gitFiles = repositoryOptional(repositoryFs.listGitFiles('.', '*.md'));
if (gitFiles !== undefined) repositoryListing(gitFiles);

const file = 'hooks/claude.yaml';
const text = repositoryFs.readFileSync(file, 'utf8');
parseDocument(file, text);
parseJsonDocument(file, text);
parseYamlDocumentFile(file, text);
parseFrontmatterDocument(file, text);
parseRepositorySentinel(text, 'sidecar');
generatedArtifactMatches(text, '{}', 'json-field');
collectBodyLinks(text);
lacksScaffoldVersion(text, '{"version":"0.0.1"}');
fillMissingJsonFields(text, '{"version":"0.0.1"}', '1.0.0');
// @ts-expect-error Existing manifest contents come from the repository reader.
lacksScaffoldVersion('{}', '{"version":"0.0.1"}');
// @ts-expect-error Existing manifest contents come from the repository reader.
fillMissingJsonFields('{}', '{"version":"0.0.1"}', '1.0.0');
// @ts-expect-error On-disk contents come from the repository reader.
generatedArtifactMatches('{}', '{}', 'json-field');
// @ts-expect-error Markdown text comes from the repository reader.
collectBodyLinks('[shared](../shared.md)');
repositoryListing(repositoryFs.readdirSync('.'));
repositoryPresence(repositoryFs.existsSync(file));
repositoryPresence(repositoryFs.discoveryPresence(file));
repositoryStat(repositoryFs.statSync(file));
const bytes = repositoryFs.readFileSync(file);
const generatedBytes = Buffer.from('{}');
repositoryBytesEqual(bytes, bytes);
repositoryBytesMatchArtifact(bytes, generatedBytes);

const optionalStat = repositoryFs.statSync(file, { throwIfNoEntry: false });
const optionalText = repositoryFs.readFileIfPresent(file, 'utf8');
const stat = repositoryOptional(optionalStat);
const contents = repositoryOptional(optionalText);
if (stat !== undefined) repositoryStat(stat);
if (contents !== undefined) repositoryText(contents);
// @ts-expect-error Absence must be returned by the repository reader.
repositoryOptional(undefined);
// @ts-expect-error A presence check must unwrap the optional stat.
const unwrappedStat: typeof stat = optionalStat;
// @ts-expect-error A presence check must unwrap the optional read.
const unwrappedText: typeof contents = optionalText;
void unwrappedStat;
void unwrappedText;
// @ts-expect-error Missing files still return an observation.
const absentStat: typeof optionalStat = undefined;
// @ts-expect-error Missing files still return an observation.
const absentText: typeof optionalText = undefined;
void absentStat;
void absentText;

// @ts-expect-error File text comes from the repository reader.
repositoryText('{}');
// @ts-expect-error The left file comes from the repository reader.
repositoryBytesEqual(generatedBytes, bytes);
// @ts-expect-error The right file comes from the repository reader.
repositoryBytesEqual(bytes, generatedBytes);
// @ts-expect-error The on-disk artifact comes from the repository reader.
repositoryBytesMatchArtifact(generatedBytes, generatedBytes);
// @ts-expect-error Listings come from the repository reader.
repositoryListing(['hooks']);
// @ts-expect-error Directory entries come from the repository reader.
repositoryDirent({ name: 'hooks', directory: true, file: false, symbolicLink: false });
// @ts-expect-error Presence checks come from the repository reader.
repositoryPresence(true);
// @ts-expect-error Discovery presence must be unwrapped before it can be used as a boolean.
const discovered: boolean = repositoryFs.discoveryPresence(file);
void discovered;
// @ts-expect-error Stats come from the repository reader.
repositoryStat({ mode: 0o644, directory: false, file: true });
// @ts-expect-error Resolved paths come from the repository reader.
repositoryPath('/plugins/demo');
// @ts-expect-error File text comes from the repository reader.
parseDocument(file, 'hooks: {}');
// @ts-expect-error File text comes from the repository reader.
parseJsonDocument(file, '{}');
// @ts-expect-error File text comes from the repository reader.
parseYamlDocumentFile(file, 'hooks: {}');
// @ts-expect-error File text comes from the repository reader.
parseFrontmatterDocument(file, '# Demo');
// @ts-expect-error File text comes from the repository reader.
parseRepositoryJson('{}');
// @ts-expect-error File text comes from the repository reader.
parseRepositoryYaml('hooks: {}');
// @ts-expect-error File text comes from the repository reader.
parseRepositorySentinel('version: 1', 'sidecar');
// @ts-expect-error File text comes from the repository reader.
parseDeclaredTargets("targets: ['claude']");
// @ts-expect-error Current scaffold contents come from the repository reader.
decideManagedFile({ render: '', current: '', recordedHash: null, force: false });
