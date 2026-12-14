import { clip } from '../feishu/request-cards.ts';
import { readNew } from '../machines/agent-state.ts';
import type { Machine } from '../store/state.ts';
import type { MachineRuntime } from '../machines/machine-runtime.ts';
import type { AgentState } from '../machines/runtime.ts';

// The steps of an independent run of an automation task (see Schedules.startRun): it starts a fresh agent that belongs to no Feishu topic,
// follows it until its turn ends, takes its final reply as the result, closes it and removes its temporary workspace (see
// AgentSpecs.removeWorkspace). A run that a service asks for through the interface does the same on a session (see ApiRuns) and shares only
// the words of its failures. How a turn ends, when an agent is stuck and when it is gone are what topics ask of their agents too, and are in
// machines/agent-state.ts.

// The longest result that a schedule records for a run: the start of the final reply.
export const conclusionLimit = 2000;

// Why a run is stopped, in the words that a schedule records and that ApiRuns uses in the same cases.
export const blockedReason = 'Agent 在等待确认（权限请求或终端里的提示），没有人能回答，已中止';
export const exitedReason = 'Agent 会话意外退出';

// The final reply of the turn that ended, clipped to limit: the last reply of the agent after the one the run knew of when it prompted the
// agent (lastSeq), also across a restart of the runtime (see readNew), or an empty text when there is none.
export async function finalReply(
  runtime: MachineRuntime,
  m: Machine,
  ref: string,
  agent: AgentState,
  lastSeq: number,
  limit: number,
) {
  const replies = await readNew(agent.replySeq, lastSeq, (after) => runtime.replies(m, ref, after));
  const latest = replies.at(-1);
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
