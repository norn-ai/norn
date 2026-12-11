import type { MachineRuntime } from '../machines/machine-runtime.ts';
import type { AgentState } from '../machines/runtime.ts';
import type { Machine } from '../store/state.ts';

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

// The agent of list agents with reference ref while Bridge holds it, or nothing. Bridge acts only on an agent that it claimed and that still
// reports the claim: the runtime drops the claim when the agent exits, is released or another agent takes its place, and may give the
// reference of an agent that ended to another agent later (see Runtime.claim).
export const claimedAgent = <A extends AgentState>(agents: A[], ref: string) =>
  agents.find((x) => x.ref === ref && x.claimed);

// Reads a fresh list of machine m and resolves to agent ref in it while Bridge still holds it, or to nothing once it is gone. The list that
// a poll handed out may be older than what happened since, such as the claim that made the agent Bridge's, so a decision that an agent is
// gone is taken on a list read now. Rejects when the list cannot be read.
export async function heldAgent(runtime: Pick<MachineRuntime, 'list'>, m: Machine, ref: string) {
  return claimedAgent(await runtime.list(m), ref);
}

// Whether a fresh list confirms that agent ref of machine m is gone (see heldAgent). A list that cannot be read says nothing, so the agent
// counts as still there.
export async function confirmedGone(runtime: Pick<MachineRuntime, 'list'>, m: Machine, ref: string) {
  try {
    return !(await heldAgent(runtime, m, ref));
  } catch {
    return false;
  }
}

// The replies or the tool calls of an agent that came after the one at seq last, which the holder of the agent already took: read(after)
// reads those after a seq from the runtime, or all that it keeps without one, and seq is the latest that a list reports now (its replySeq or
// toolCallSeq; none for a runtime that keeps none). A seq below last means that the runtime counts from 1 again, as herdr does after a
// restart or a handoff: then all that it keeps are read, and those after seq left out, since the list did not report them yet.
export async function readNew<T extends { seq: number }>(
  seq: number | undefined,
  last: number,
  read: (after?: number) => Promise<T[]>,
): Promise<T[]> {
  if (seq == null || seq === last) return [];
  if (seq > last) return read(last);
  const all = await read();
  return all.filter((x) => x.seq <= seq);
}

// Tells when an agent is stuck: it waits for an answer that nobody gives, and two polls in a row see that wait at the same state sequence.
// One poll is not enough: the runtime now and then reports a flicker between two states, which must not count. What counts as a wait that
// nobody answers is up to the holder of the agent: a run has nobody to answer anything, while a topic answers requests on its cards. It
// follows one agent per key, such as the id of a topic or a run.
export class BlockedWatch {
  declare private seen: Map<string, number>;

  constructor() {
    this.seen = new Map();
  }

  // Takes what the latest poll showed of the agent followed under key: seq, the state sequence at which it waits for an answer that nobody
  // gives, or nothing when it does not wait so. Returns whether the poll before saw the same wait.
  confirmed(key: string, seq: number | undefined) {
    const previous = this.seen.get(key);
    if (seq == null) {
      this.seen.delete(key);
      return false;
    }
    this.seen.set(key, seq);
    return previous === seq;
  }

  // Whether the latest poll saw the agent followed under key waiting, confirmed or not.
  waiting(key: string) {
    return this.seen.has(key);
  }

  // The state sequence at which the latest poll saw the agent followed under key waiting, confirmed or not, or nothing when it did not.
  waitingAt(key: string) {
    return this.seen.get(key);
  }

  forget(key: string) {
    this.seen.delete(key);
  }
}
