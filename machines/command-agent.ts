import os from 'node:os';
import { configPath, readConfig } from './client.ts';
import { loadRuntime } from './runtime-client.ts';
// The agent that runs a command of an agent (bridge-schedule, bridge-message, bridge-task): the reference that the runtime of this machine
// gives it. The runtime is the one in the config file that the client of this machine reads (see readConfig), and only it knows how an
// agent finds out where it runs (see Runtime.caller).

// {agent: agent} when the command was given its agent. Otherwise the runtime of the config file says which agent runs a process with
// env. Rejects with the runtime's reason when none does, or with why the runtime could not be loaded.
export async function callingAgent(env: NodeJS.ProcessEnv, agent: string | undefined): Promise<{ agent: string }> {
  if (agent) return { agent };
  const config = readConfig(configPath(env));
  const runtime = await loadRuntime(config.runtime, { env, log: () => {} }, os.homedir());
  const caller = runtime.caller(env);
  if ('reason' in caller) throw Error(caller.reason);
  return caller;
}
