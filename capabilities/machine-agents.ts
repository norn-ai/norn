import type { Machine } from '../machines/contracts.ts';
import type { MachineRuntime } from '../machines/machine-runtime.ts';
export type { ProcessInfo } from '../machines/agent-runtime.ts';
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
