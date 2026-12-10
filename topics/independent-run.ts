import { clip } from '../feishu/request-cards.ts';
import { workspaceOf } from './workspaces.ts';
import { workspaceTimeoutMs } from './agent-start.ts';
import type { Operations } from '../store/core.ts';
import type { Machine, Project } from '../store/state.ts';
import type { MachineRuntime } from '../machines/machine-runtime.ts';
import type { AgentState } from '../machines/runtime.ts';

// The steps that every independent run shares: a run of an automation task (see Schedules.startRun) and a run that a service asks for
// through the interface (see ApiRuns). Both start a fresh agent that belongs to no Feishu topic, follow it until its turn ends, take its
// final reply as the result, close it and remove its temporary workspace. What differs is what they record and whom they tell, and for a
// schedule whether the run counts as done, which its agent reports (see Schedules.finishRun); the steps themselves are here, once.

// The longest result that a schedule records for a run: the start of the final reply.
export const conclusionLimit = 2000;

// Why a run is stopped, in the words that a schedule records and that ApiRuns uses in the same cases.
export const blockedReason = 'Agent 在等待确认（权限请求或终端里的提示），没有人能回答，已中止';
export const exitedReason = 'Agent 会话意外退出';

// Whether the agent waits for an answer: it is blocked, or it has requests that nobody answered.
export const isBlocked = (agent: AgentState) => agent.status === 'blocked' || agent.requestIds.length > 0;

// Whether the turn that began at state sequence seq has ended: the agent is idle or done, waits for no answer, and its state changed since.
export const turnEnded = (seq: number | undefined, agent: AgentState) =>
  !isBlocked(agent) && ['idle', 'done'].includes(agent.status) && seq != null && agent.stateSeq > seq;

// Tells when an agent is really blocked: a block that two polls in a row see at the same state sequence, so that a flicker between two
// states, which the runtime reports now and then, does not stop a run. It follows one run per key.
export class BlockedWatch {
  declare seen: Map<string, number>;
  constructor() {
    this.seen = new Map();
  }
  blocked(key: string, agent: AgentState) {
    if (!isBlocked(agent)) {
      this.seen.delete(key);
      return false;
    }
    const previous = this.seen.get(key);
    this.seen.set(key, agent.stateSeq);
    return previous === agent.stateSeq;
  }
  forget(key: string) {
    this.seen.delete(key);
  }
}

// The final reply of the turn that ended, clipped to limit: the last reply of the agent after the one the run knew of when it prompted the
// agent (lastSeq), or an empty text when there is none. A runtime that counts replies from the start again (a sequence that went back) is read
// whole and cut at the sequence that the agent reports now.
export async function finalReply(
  runtime: MachineRuntime,
  m: Machine,
  ref: string,
  agent: AgentState,
  lastSeq: number,
  limit: number,
) {
  const seq = agent.replySeq;
  if (seq == null || seq === lastSeq) return '';
  const reset = seq < lastSeq;
  const replies = await runtime.replies(m, ref, reset ? undefined : lastSeq);
  const latest = (reset ? replies.filter((r) => r.seq <= seq) : replies).at(-1);
  return latest?.text.trim() ? clip(latest.text.trim(), limit) : '';
}

// Closes the agent of a run, and tells onError when that fails, as it does when the machine is offline: the run is over either way.
export async function closeAgentQuietly(runtime: MachineRuntime, m: Machine, ref: string, onError: (e: Error) => void) {
  try {
    await runtime.close(m, ref);
  } catch (e) {
    onError(e);
  }
}

// Removes the temporary workspace that a run prepared as workspaceId, and tells onError when that fails. A project whose directory its runs
// share, or that was adopted, has no workspace of the run to remove.
export async function removeTemporaryWorkspace(
  removeWorkspace: Operations['removeWorkspace'],
  m: Machine,
  { project, workspaceId, branch }: { project: Project | undefined; workspaceId: string; branch?: string },
  onError: (e: Error) => void,
) {
  if (project && (project.workMode === 'shared' || project.adopted)) return;
  try {
    await removeWorkspace(
      m,
      { project: workspaceOf(project, m.id), topicId: workspaceId, ...(branch && { branch }) },
      { timeoutMs: workspaceTimeoutMs },
    );
  } catch (e) {
    onError(e);
  }
}

// Whether the agent is really gone: a fresh list of the runtime has no claimed agent of this reference. A list that cannot be read says
// nothing, so the agent counts as still there.
export async function agentGone(runtime: MachineRuntime, m: Machine, ref: string) {
  try {
    const agents = await runtime.list(m);
    return !agents.some((x) => x.ref === ref && x.claimed);
  } catch {
    return false;
  }
}
