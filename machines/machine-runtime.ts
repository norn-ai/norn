// The runtime of a machine as the control plane reaches it: each operation of the runtime (see runtime.ts) on machine m, through the
// client of m with the link method of that operation (see ClientApi in link.ts). This is the one place that names those methods and how
// long each may take. Every operation rejects with the code of the runtime's error, or with client_offline while the client of m is
// offline (see Clients.call).
import type { Call } from '../store/core.ts';
import type { Machine } from '../store/state.ts';
import type { RequestAnswer, StartParams } from './runtime.ts';

// A start opens the agent's place, may wait for a busy shell and waits for the agent to be ready (see Runtime.start); any other operation
// takes the link's default of 12 s.
const startTimeoutMs = 90000;

// The cursor of the replies or the tool calls to read after, left out to read all that the runtime keeps.
const after = (seq: number | undefined) => (seq === undefined ? {} : { after: seq });

export type MachineRuntime = ReturnType<typeof machineRuntime>;

export function machineRuntime(call: Call) {
  return {
    // Resolves to the reference of the new agent.
    async start(m: Machine, params: StartParams) {
      const { agent } = await call(m, 'agentStart', params, { timeoutMs: startTimeoutMs });
      return agent;
    },
    async list(m: Machine) {
      const { agents } = await call(m, 'agentList', {});
      return agents;
    },
    prompt(m: Machine, agent: string, text: string) {
      return call(m, 'agentPrompt', { agent, text });
    },
    async replies(m: Machine, agent: string, seq?: number) {
      const { replies } = await call(m, 'agentReplies', { agent, ...after(seq) });
      return replies;
    },
    async toolCalls(m: Machine, agent: string, seq?: number) {
      const { toolCalls } = await call(m, 'agentToolCalls', { agent, ...after(seq) });
      return toolCalls;
    },
    async requests(m: Machine, agent: string) {
      const { requests } = await call(m, 'agentRequests', { agent });
      return requests;
    },
    async answer(m: Machine, agent: string, request: number, answer: RequestAnswer) {
      await call(m, 'agentAnswer', { agent, request, answer });
    },
    async interrupt(m: Machine, agent: string) {
      await call(m, 'agentInterrupt', { agent });
    },
    async close(m: Machine, agent: string) {
      await call(m, 'agentClose', { agent });
    },
    async claim(m: Machine, agent: string) {
      await call(m, 'agentClaim', { agent });
    },
    async release(m: Machine, agent: string) {
      await call(m, 'agentRelease', { agent });
    },
  };
}
