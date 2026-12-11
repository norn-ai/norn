import type { AgentState } from '../machines/runtime.ts';

// What Bridge reads from the state that the runtime reports of an agent (see AgentState in runtime.ts), whatever holds the agent: a Feishu
// topic, a session of the resident agent, a run of an automation task or a run that a service asked for through the interface. Each of
// these follows its agent from the same lists, and asks the same questions of them, so each question is answered here, once.

// Whether the agent waits for an answer: it is blocked on something in its terminal, or it has requests that nobody answered yet.
export const waits = (agent: AgentState) => agent.status === 'blocked' || agent.requestIds.length > 0;

// Whether the agent sits at its prompt: it reports idle or done, and waits for no answer.
export const idleAgent = (agent: AgentState) => ['idle', 'done'].includes(agent.status) && !waits(agent);

// Whether the turn that a prompt started has ended, where seq is the stateSeq that the prompt returned (see Runtime.prompt): the agent sits
// at its prompt and its state changed since. An agent that reports idle while a request still waits for its answer has not ended its turn:
// it goes on once someone answers, and what it says then belongs to the same turn.
export const turnEnded = (seq: number | null | undefined, agent: AgentState) =>
  idleAgent(agent) && seq != null && agent.stateSeq > seq;
