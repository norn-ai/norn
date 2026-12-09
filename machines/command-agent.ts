import os from 'node:os';
import { configPath, readConfig } from './client.ts';
import { loadRuntime } from './runtime-client.ts';
// The agent that runs a command of an agent (bridge-schedule, bridge-message, bridge-task): the reference that the runtime of this machine
// gives it. The runtime is the one in the config file that the client of this machine reads (see readConfig), and only it knows how an
// agent finds out where it runs (see Runtime.caller).

// {agent: agent} when the command was given its agent. Otherwise the runtime of the config file says which agent runs a process with env, or
// why it cannot tell: a command that runs in another session of the runtime than the one the client drives has an environment that the runtime
// does not know, for example. Rejects with why the runtime could not be loaded.
async function findAgent(
  env: NodeJS.ProcessEnv,
  agent: string | undefined,
): Promise<{ agent: string } | { reason: string }> {
  if (agent) return { agent };
  const config = readConfig(configPath(env));
  const runtime = await loadRuntime(config.runtime, { env, log: () => {} }, os.homedir());
  return runtime.caller(env);
}

// The agent that runs the command, as findAgent finds it. Rejects with the runtime's reason when none does, so that the operations that need
// an agent are refused before they reach Bridge.
export async function callingAgent(env: NodeJS.ProcessEnv, agent: string | undefined): Promise<{ agent: string }> {
  const found = await findAgent(env, agent);
  if ('reason' in found) throw Error(found.reason);
  return found;
}

// The agent that runs the command, as findAgent finds it, or no agent when the runtime cannot tell. For the operations that Bridge also
// answers for a caller that it has no record of (see AgentHistory).
export async function callingAgentIfKnown(
  env: NodeJS.ProcessEnv,
  agent: string | undefined,
): Promise<{ agent?: string }> {
  const found = await findAgent(env, agent);
  return 'reason' in found ? {} : found;
}
