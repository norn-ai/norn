import type { Machine } from '../store/state.ts';

// Who holds an agent session. An agent of a machine, named by the reference that its runtime gives it, is held by at most one of: a Feishu
// topic (which includes a session of the resident agent), the run of an automation task that started it, a run that a service asked for
// through the interface, or a request that an agent made of another in the background (see asks/asks.ts). Each of them keeps the machine and the reference of its agent in its own records, and
// answers for those records alone; the lookup asks them in a fixed order, which the composition root chooses (see server.ts). Nothing here
// is stored: the answer comes from the records on every call, so it can never disagree with them.

// The holder of an agent, by the ids that its own records go by: a topic by its id, the run of an automation task by the id of the schedule
// and the number of the run, a run through the interface by its id, and a background ask by the id of its session, which is its own.
export type Owner =
  | { kind: 'topic'; topicId: string }
  | { kind: 'schedule-run'; scheduleId: string; run: number }
  | { kind: 'api-run'; runId: string }
  | { kind: 'ask'; session: string };

// The answer of one kind of holder: the holder among its records of the agent with reference ref on machine machineId, or nothing.
export type OwnerSource = (machineId: string, ref: string) => Owner | undefined;

// Who holds the agent with reference ref on machine machineId, or nothing when no topic or run does.
export type OwnerLookup = (machineId: string, ref: string) => Owner | undefined;

// The lookup over sources, asked in their order: the first that answers holds the agent. The order matters only while two records name
// the same agent, as when norn task bind has linked the agent of a run of an automation task to a topic and the run has not let it go yet
// (see Schedules.handOver).
export function ownerLookup(sources: OwnerSource[]): OwnerLookup {
  return (machineId, ref) => {
    for (const source of sources) {
      const owner = source(machineId, ref);
      if (owner) return owner;
    }
    return undefined;
  };
}

// The reference of the agent that runs an agent command (norn task, norn message, norn schedule, norn knowledge), as machine m, whose client
// passed the request on, reaches it. The command asked the runtime of its machine which agent runs it (see Runtime.caller) and put the
// reference in request.agent; the machine is the one of the client's connection, so an agent can only name the agents of its own machine.
// Who holds the agent is ownerOf(m.id, reference). Throws with what to tell the agent, naming command, when the request names no agent or
// Bridge has disconnected m.
export function callerRef(m: Machine, { agent }: { agent?: unknown }, command: string) {
  if (typeof agent !== 'string' || !agent) throw Error(`缺少 Agent 的引用：${command} 要由运行时里的 Agent 运行`);
  if (!m.enabled) throw Error(`Bridge 已断开机器 ${m.name} 的桥接`);
  return agent;
}
