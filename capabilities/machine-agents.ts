import type { Machine } from '../store/state.ts';
import type { MachineRuntime } from '../machines/machine-runtime.ts';
import type { AgentReply, AgentState } from '../machines/runtime.ts';

// What runs on a machine besides the agents of sessions: the agents of its runtime as it lists them, and what one of them said last. The
// picker of /adopt reads them to offer the agents that the owner can take over, and the topic that takes one over shows its latest reply
// (see topics/adoption.ts). An agent that a session holds is followed by the session layer, which reads it for itself; this is only for
// agents before anything takes them over.
export class MachineAgents {
  #runtime: Pick<MachineRuntime, 'list' | 'replies'>;

  constructor(runtime: Pick<MachineRuntime, 'list' | 'replies'>) {
    this.#runtime = runtime;
  }

  // The agents of the runtime of machine m. Rejects when the machine cannot be reached.
  list(m: Machine) {
    return this.#runtime.list(m);
  }

  // The latest reply of agent, as a list of machine m shows it, or nothing when it has none or its runtime keeps no replies.
  async latestReply(m: Machine, agent: AgentState): Promise<AgentReply | null> {
    if (agent.replySeq == null) return null;
    const replies = await this.#runtime.replies(m, agent.ref, agent.replySeq - 1);
    return replies.at(-1) ?? null;
  }
}
