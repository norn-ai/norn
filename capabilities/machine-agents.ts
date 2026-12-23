import { conversationRequired, conversationUnreadable } from '../machines/agent-runtime.ts';
import type { Machine } from '../machines/contracts.ts';
import type { MachineRuntime } from '../machines/machine-runtime.ts';
export type { ProcessInfo } from '../machines/agent-runtime.ts';
// Whether e says that an agent could not be taken over because it has not reported its conversation. The list of agents shows such an agent
// without resume, so this only tells of one that changed after it was listed, or that its machine judged otherwise.
export const lacksConversation = (e: { code?: unknown; message: string }) =>
  e.code === 'start_failed' && e.message === conversationRequired;
// Whether e says that an agent could not be taken over because its machine cannot read its records, so that no reply would arrive. Only the
// takeover finds out: the list of agents does not show it.
export const isUnreadable = (e: { code?: unknown; message: string }) =>
  e.code === 'start_failed' && e.message === conversationUnreadable;
export type AgentReply = { text: string; truncated: boolean };
export class MachineAgents {
  #runtime: Pick<MachineRuntime, 'processes' | 'latestReply'>;
  #ready: (m: Machine) => boolean;
  constructor(runtime: Pick<MachineRuntime, 'processes' | 'latestReply'>, ready: (m: Machine) => boolean) {
    this.#runtime = runtime;
    this.#ready = ready;
  }
  async list(m: Machine) {
    if (!this.#ready(m)) throw Error('机器运行时未就绪');
    return (await this.#runtime.processes(m)).agents;
  }
  latestReply(m: Machine, agent: { ref: string }) {
    return this.#runtime.latestReply(m, agent.ref);
  }
}
