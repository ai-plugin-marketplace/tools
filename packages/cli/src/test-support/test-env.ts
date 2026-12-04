export function cliTestEnv(overrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...process.env, ...overrides };
  delete env['FORCE_COLOR'];
  env['NO_COLOR'] = '1';
  return env;
}
