import { computePluginHookArtifacts, computeRegistryArtifacts } from '../src/pipeline/build.js';
import {
  loadPluginConfig,
  loadRepoConfig,
  loadWorkspaceConfig,
} from '../src/pipeline/load-config.js';
import {
  observeRepositoryIo,
  repositoryFs,
  type InvocationRepositoryFs,
} from '../src/pipeline/repository-fs.js';
import { checkFreshness, validateTargetSchema } from '../src/pipeline/validate.js';

const pluginDir = 'plugins/demo';
const reader = observeRepositoryIo().fs;
const repo = await loadRepoConfig('.', reader);
const workspace = await loadWorkspaceConfig('.', reader);
if (workspace === undefined) throw new Error('Expected a workspace config');

const config = await loadPluginConfig(pluginDir, reader);
computePluginHookArtifacts(pluginDir, config, reader);
checkFreshness(pluginDir, 'dist', config, false, reader);
computeRegistryArtifacts('.', [], workspace);

// @ts-expect-error A repo config must pass schema validation.
const rawRepo: typeof repo = { pluginsRoot: 'plugins', distDir: 'dist' };
// @ts-expect-error A workspace config must pass schema validation.
const rawWorkspace: NonNullable<typeof workspace> = { marketplace: { name: 'demo' } };
void [rawRepo, rawWorkspace];

// @ts-expect-error A structurally valid plugin config still needs schema validation.
computePluginHookArtifacts(pluginDir, { version: '0.1.0', targets: ['claude'] }, reader);
// @ts-expect-error An individual target check requires a validated config.
validateTargetSchema('claude', pluginDir, { version: '0.1.0', targets: ['claude'] }, reader);
// @ts-expect-error Freshness requires the observing reader.
checkFreshness(pluginDir, 'dist', config, false, repositoryFs);
// @ts-expect-error The reader cannot be reconstructed with a spread.
const replacedReader: InvocationRepositoryFs = {
  ...reader,
  readFileSync: repositoryFs.readFileSync,
};
void replacedReader;
