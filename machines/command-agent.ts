import { configPath, readConfig } from './client.ts';
import { loadRuntime } from './runtime-client.ts';

export type Locator = { env: NodeJS.ProcessEnv; ref?: string; optional: boolean };
// Only the resident client has the current claim and instance mapping.
export async function locate(env: NodeJS.ProcessEnv, ref?: string, optional = false): Promise<Locator> {
  if (ref) return { ref, env: {}, optional };
  const config = readConfig(configPath(env));
  const runtime = await loadRuntime(config.runtime, { env: {}, log: () => {} });
  const fields = Object.fromEntries(runtime.fields.filter((k) => !!env[k]).map((k) => [k, env[k]]));
  return { env: fields, optional };
}
