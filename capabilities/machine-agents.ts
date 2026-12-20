export type { AgentReply, ListedAgent } from '../machines/runtime.ts';
import type { Machine } from '../machines/contracts.ts';
import type { MachineRuntime } from '../machines/machine-runtime.ts';
import type { AgentReply, AgentState } from '../machines/runtime.ts';

// The agents that run on a machine in its runtime, and what one of them said last. Only what the runtime itself lists is read here, so
// the agents that something else already follows and reads for itself are not the concern of this class.
export class MachineAgents {
  #runtime: Pick<MachineRuntime, 'list' | 'replies'>;

  constructor(runtime: Pick<MachineRuntime, 'list' | 'replies'>) {
    this.#runtime = runtime;
  }

  // The agents that the runtime of machine m lists. Rejects when the machine cannot be reached.
  list(m: Machine) {
    return this.#runtime.list(m);
  }

  // The latest reply of agent, as the list of machine m shows the agent, or nothing when the agent has said nothing or the runtime of the
  // machine keeps no replies.
  async latestReply(m: Machine, agent: AgentState): Promise<AgentReply | null> {
    if (agent.replySeq == null) return null;
    const replies = await this.#runtime.replies(m, agent.ref, agent.replySeq - 1);
    return replies.at(-1) ?? null;
  }
}
