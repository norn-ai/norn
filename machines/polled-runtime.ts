import { enqueue, uuid } from '../store/core.ts';
import { SteadyWatch, claimedAgent, confirmedGone, readNew, turnEnded } from './agent-state.ts';
import { PolledRuntimeStore } from './polled-runtime-store.ts';
import type { Operations } from '../store/core.ts';
import type { Machine } from '../store/state.ts';
import type { MachineRuntime } from './machine-runtime.ts';
import type { AgentRequest as ListedRequest, AgentState } from './runtime.ts';
import type {
  AgentRequest,
  AgentRuntime,
  Cursor,
  DeliverResult,
  Input,
  RuntimeEvent,
  RuntimeEventBody,
  StartSpec,
} from './agent-runtime.ts';
import type { ProcessRecord } from './polled-runtime-store.ts';

// The runtime layer (see agent-runtime.ts) on top of the current Runtime of each machine, which the control plane reaches through its
// client (see machine-runtime.ts). The current Runtime reports the state of its agents when it is asked, so this derives the events of the
// layered design from the polls that the control plane makes every few seconds (see refresh in server.ts, which hands each poll to
// observe): a turn that ended, the replies, the requests, an agent stuck in its terminal or gone. It is the only part of the session
// layer's path that reads stateSeq, replySeq, request ids, claims and agent references.
//
// Its records are on disk (see polled-runtime-store.ts): the processes with where the polls left them, what deliver did with each input,
// and the events. Each poll writes its events and the new positions together, so after a restart of the control plane the stream goes on
// from the cursor that its reader saved and the next poll from where the last one left off; nothing is reported twice or lost. What two
// polls must confirm (a turn that ended without a reply, an agent stuck in its terminal) is in memory, and after a restart takes two polls
// again.
//
// The machines will keep these records and report these events themselves; this file goes away then.

// How long preparing the launch of an agent may take, as for the starts of topics (see startAgentSession).
const launchTimeoutMs = 60000;
// How many events the stream reads from its records at a time.
const readLimit = 100;
// The group that the runtime shows an agent under when its start names none.
const defaultGroup = 'norn';
// The kind of the record of an abandoned agent (see abandon): every start of this runtime names a kind.
const abandonedKind = '';

const coded = (code: string, message: string) => Object.assign(Error(message), { code });

// The reasons for which the current Runtime keeps a prompt from an agent, by its error code: the input did not reach the agent.
const keptReasons: Record<string, 'busy' | 'waiting' | 'gone'> = {
  agent_blocked: 'waiting',
  agent_not_ready: 'busy',
  agent_not_found: 'gone',
};

type Deps = {
  runtime: Pick<MachineRuntime, 'start' | 'list' | 'prompt' | 'replies' | 'requests' | 'close' | 'claim'>;
  prepareLaunch: Operations['prepareLaunch'];
  machine: (id: string) => Machine;
  // The path of the database that keeps the records.
  database: string;
  now?: () => number;
  log?: (line: string) => void;
};

// What prepareLaunch gets for start spec: the parts of the spec that it reads, and none that the spec leaves out.
function launchParams(spec: StartSpec) {
  return {
    kind: spec.kind,
    ...(spec.model && { model: spec.model }),
    ...(spec.kind === 'claude' && spec.permissionMode && { permissionMode: spec.permissionMode }),
    ...(spec.allowedCommands && { allowedCommands: spec.allowedCommands }),
    dir: spec.cwd,
    ...(spec.resume && { resume: spec.resume }),
    ...(spec.instructions && { prompt: spec.instructions }),
  };
}

// A request as the runtime lists it, in the shape of the runtime layer.
function requestOf(listed: ListedRequest): AgentRequest {
  const request: AgentRequest = {
    id: String(listed.id),
    kind: listed.kind,
    toolName: listed.toolName,
    ...(listed.description && { description: listed.description }),
    inputPreview: listed.inputPreview,
  };
  if (listed.kind === 'permission') request.decisions = listed.decisions;
  if (listed.kind === 'question') {
    request.questions = listed.questions.map((q) => ({
      question: q.question,
      options: q.options.map((option) => option.label),
      multiple: q.multiSelect,
    }));
  }
  return request;
}

export class PolledRuntimes {
  #deps: Deps;
  #store: PolledRuntimeStore;
  #now: () => number;
  // In memory: the queue of each process, so that a poll, a delivery and a close of one process never overlap.
  #queues = new Map<string, Promise<unknown>>();
  // In memory: the processes whose start runs in this control plane. A process found starting that is not among them is one whose start a
  // restart cut short (see cleanUp).
  #starting = new Set<string>();
  // In memory: the readers of the streams that wait for the next event.
  #waiters = new Set<() => void>();
  // In memory: what two polls in a row must see, by process: an agent blocked in its terminal, and a turn that ended without a reply.
  #stuck = new SteadyWatch();
  #silence = new SteadyWatch();

  constructor(deps: Deps) {
    this.#deps = deps;
    this.#store = new PolledRuntimeStore(deps.database);
    this.#now = deps.now ?? Date.now;
  }

  // The runtime of machine machine, as the session layer uses it.
  of(machine: string): AgentRuntime {
    return {
      start: (spec) => this.#start(machine, spec),
      deliver: (process, input) => this.#deliver(machine, process, input),
      events: (after, options) => this.#events(machine, after, options?.signal),
      close: (process) => this.#close(machine, process),
      detach: (process) => this.#detach(machine, process),
      processOf: (ref) => this.#store.processByRef(machine, ref)?.process,
    };
  }

  // Takes over agent ref of machine, which the control plane started and claimed before this runtime followed its agents, so that it is
  // closed: it is recorded as a process whose start this runtime does not run, which the next poll of the machine closes as one that a
  // restart cut short (see observe and cleanUp), again on each poll while the machine is offline. An agent that is recorded already, by an
  // earlier call or as a process of this runtime, is left as it is. This goes with this runtime when the machines follow their agents
  // themselves.
  abandon(machine: string, ref: string) {
    if (this.#store.processByRef(machine, ref)) return;
    // No start of this runtime made the agent, so neither its kind nor its directory is known.
    this.#store.saveProcess({
      process: uuid(),
      machine,
      state: 'starting',
      ref,
      kind: abandonedKind,
      cwd: '',
      lastStateSeq: 0,
      replySeq: 0,
      requests: [],
      turn: null,
    });
  }

  // Takes a poll of machine m: agents, the list of its runtime. Each running process of m is followed from it (see follow), and the starts
  // that a restart cut short are cleaned up. Never rejects.
  async observe(m: Machine, agents: AgentState[]) {
    const live = this.#store.processes(m.id, 'live');
    const cutShort = this.#store.processes(m.id, 'starting').filter((p) => !this.#starting.has(p.process));
    const work = [
      ...live.map((p) => this.#queue(p.process, () => this.#follow(m, p.process, agents))),
      ...cutShort.map((p) => this.#queue(p.process, () => this.#cleanUp(m, p.process, agents))),
    ];
    const results = await Promise.allSettled(work);
    for (const result of results) {
      if (result.status === 'rejected') this.#log(`${m.name}：跟进 Agent 出错，${result.reason?.message}`);
    }
  }

  // Deletes the events from before time before, and the processes that exited before it.
  prune(before: number) {
    this.#store.prune(before);
  }

  #queue<T>(process: string, task: () => T | Promise<T>) {
    return enqueue(this.#queues, process, task);
  }

  #log(line: string) {
    this.#deps.log?.(line);
  }

  // The process with id process of machine machine, or process_not_found.
  #processOn(machine: string, process: string) {
    const record = this.#store.process(process);
    if (!record || record.machine !== machine) throw coded('process_not_found', `没有这个进程：${process}`);
    return record;
  }

  // Writes record and appends events of it, together, and wakes the readers of the streams when there are events. delivered, when it is
  // given, is the id of the input that the events report as delivered, which is recorded as such in the same transaction (see deliver).
  #commit(record: ProcessRecord, events: RuntimeEventBody[], delivered?: string) {
    const at = this.#now();
    this.#store.tx(() => {
      if (delivered !== undefined) this.#store.setDelivery(record.process, delivered, 'delivered');
      this.#store.saveProcess(record);
      for (const event of events) this.#store.append(record.machine, record.process, at, event);
    });
    if (events.length) this.#wake();
  }

  async #start(machine: string, spec: StartSpec) {
    const record: ProcessRecord = {
      process: uuid(),
      machine,
      state: 'starting',
      kind: spec.kind,
      cwd: spec.cwd,
      lastStateSeq: 0,
      replySeq: 0,
      requests: [],
      turn: null,
    };
    this.#starting.add(record.process);
    this.#store.saveProcess(record);
    try {
      return await this.#queue(record.process, () => this.#launch(record, spec));
    } finally {
      this.#starting.delete(record.process);
    }
  }

  // Prepares the launch of spec's kind on the machine, starts the agent and claims it, so that its requests wait for norn. A start that
  // fails at any step closes the agent that it made, as far as the machine can be reached (see cleanUp for the rest).
  async #launch(record: ProcessRecord, spec: StartSpec) {
    const m = this.#deps.machine(record.machine);
    let resumed = false;
    try {
      const launch = await this.#deps.prepareLaunch(m, launchParams(spec), { timeoutMs: launchTimeoutMs });
      resumed = launch.resumed;
      record.ref = await this.#deps.runtime.start(m, {
        kind: spec.kind,
        name: `norn-${record.process.slice(0, 8)}`,
        cwd: spec.cwd,
        group: spec.group ?? defaultGroup,
        title: spec.title,
        command: launch.args,
      });
      this.#store.saveProcess(record);
      await this.#deps.runtime.claim(m, record.ref);
    } catch (e) {
      await this.#cleanUp(m, record.process);
      const code = e.code === 'client_offline' ? 'machine_offline' : 'start_failed';
      throw coded(code, e.message);
    }
    record.state = 'live';
    const started: RuntimeEventBody = {
      type: 'started',
      kind: spec.kind,
      cwd: spec.cwd,
      ...(resumed && spec.resume && { resume: spec.resume }),
    };
    this.#commit(record, [started]);
    return { process: record.process };
  }

  // Removes a process whose start did not finish, closing its agent when it has one. When the agent cannot be closed now, as while the
  // client of its machine is offline, the process stays, and the next poll of the machine tries again (see observe).
  //
  // An abandoned agent (see abandon) is closed only while it still holds its claim, in agents, a poll of m: once the claim is gone the
  // reference may name another agent, so the process is dropped without a close once a fresh list confirms it, as follow does.
  async #cleanUp(m: Machine, process: string, agents?: AgentState[]) {
    const record = this.#store.process(process);
    if (!record || record.state !== 'starting') return;
    if (agents && record.kind === abandonedKind && !claimedAgent(agents, record.ref!)) {
      if (await confirmedGone(this.#deps.runtime, m, record.ref!)) this.#store.deleteProcess(process);
      return;
    }
    if (record.ref) {
      try {
        await this.#deps.runtime.close(m, record.ref);
      } catch (e) {
        if (e.code !== 'agent_not_found') {
          this.#log(`${m.name}：没能关闭启动失败的 Agent ${record.ref}，${e.message}`);
          return;
        }
      }
    }
    this.#store.deleteProcess(process);
  }

  #deliver(machine: string, process: string, input: Input): Promise<DeliverResult> {
    return this.#queue(process, async () => {
      const record = this.#processOn(machine, process);
      const earlier = this.#store.delivery(process, input.id);
      if (earlier === 'delivered') return { delivered: true };
      if (earlier) throw coded('timed_out', `不确定 Agent 有没有收到输入 ${input.id}，不再重发`);
      if (record.state === 'exited') return { delivered: false, reason: 'gone' };
      if (record.turn) return { delivered: false, reason: 'busy' };
      if (record.requests.length || record.stuckAt !== undefined) return { delivered: false, reason: 'waiting' };
      return this.#prompt(record, input);
    });
  }

  // Types input into the agent of record, which is free for it. The prompt is marked as under way on disk first, so that a restart in the
  // middle never types it again (see deliver).
  async #prompt(record: ProcessRecord, input: Input): Promise<DeliverResult> {
    const m = this.#deps.machine(record.machine);
    this.#store.setDelivery(record.process, input.id, 'sending');
    let prompted: AgentState;
    try {
      prompted = await this.#deps.runtime.prompt(m, record.ref!, input.text);
    } catch (e) {
      const kept = keptReasons[e.code];
      if (kept || e.code === 'client_offline') this.#store.deleteDelivery(record.process, input.id);
      if (e.code === 'client_offline') throw coded('machine_offline', e.message);
      if (kept) return { delivered: false, reason: kept };
      this.#store.setDelivery(record.process, input.id, 'unknown');
      throw coded('timed_out', `不确定 Agent 有没有收到输入 ${input.id}：${e.message}`);
    }
    record.turn = { input: input.id, stateSeq: prompted.stateSeq, replySeq: record.replySeq };
    record.lastStateSeq = Math.max(record.lastStateSeq, prompted.stateSeq);
    this.#commit(record, [{ type: 'turn.started', input: input.id }], input.id);
    return { delivered: true };
  }

  #close(machine: string, process: string) {
    return this.#queue(process, async () => {
      const record = this.#processOn(machine, process);
      if (record.state === 'exited') return;
      try {
        await this.#deps.runtime.close(this.#deps.machine(machine), record.ref!);
      } catch (e) {
        if (e.code === 'client_offline') throw coded('machine_offline', e.message);
        if (e.code !== 'agent_not_found') throw e;
      }
      this.#exit(record, 'closed');
    });
  }

  // Stops following process of machine: it exits as detached, and the agent goes on as it is, claimed, since nothing is asked of the machine.
  // The claim stays because the one caller so far hands the agent to a holder that claimed it already through the machine's runtime, and a
  // claim is one flag per agent: releasing it would take the agent from that holder.
  #detach(machine: string, process: string) {
    return this.#queue(process, () => {
      const record = this.#processOn(machine, process);
      if (record.state === 'exited') return;
      this.#exit(record, 'detached');
    });
  }

  #exit(record: ProcessRecord, reason: string) {
    record.state = 'exited';
    record.exitedAt = this.#now();
    record.turn = null;
    record.requests = [];
    delete record.stuckAt;
    this.#stuck.forget(record.process);
    this.#silence.forget(record.process);
    this.#commit(record, [{ type: 'exited', reason }]);
  }

  async *#events(machine: string, after: Cursor | undefined, signal: AbortSignal | undefined) {
    let cursor = after === undefined ? 0 : Number(after);
    while (!signal?.aborted) {
      const events: RuntimeEvent[] = this.#store.eventsAfter(machine, cursor, readLimit);
      if (events.length === 0) {
        await this.#changed(signal);
        continue;
      }
      for (const event of events) {
        if (signal?.aborted) return;
        yield event;
        cursor = Number(event.cursor);
      }
    }
  }

  // Resolves at the next event of any machine, or when signal aborts.
  #changed(signal: AbortSignal | undefined) {
    return new Promise<void>((resolve) => {
      if (signal?.aborted) return resolve();
      const wake = () => {
        this.#waiters.delete(wake);
        signal?.removeEventListener('abort', wake);
        resolve();
      };
      this.#waiters.add(wake);
      signal?.addEventListener('abort', wake);
    });
  }

  #wake() {
    for (const wake of [...this.#waiters]) wake();
  }

  // Follows the process with id process from agents, a poll of its machine m, and reports what changed since the last poll, in the order
  // in which it happens: the conversation id, a turn typed in the terminal, the requests, the replies, a confirmation in the terminal, the
  // end of the turn. An agent that the poll does not show as Bridge's has exited once a fresh list confirms it.
  async #follow(m: Machine, process: string, agents: AgentState[]) {
    const record = this.#store.process(process);
    if (!record || record.state !== 'live') return;
    const agent = claimedAgent(agents, record.ref!);
    if (!agent) {
      if (await confirmedGone(this.#deps.runtime, m, record.ref!)) this.#exit(record, 'gone');
      return;
    }
    const events: RuntimeEventBody[] = [];
    if (agent.session && agent.session !== record.resume) {
      events.push({ type: 'resume', resume: agent.session });
      record.resume = agent.session;
    }
    // A turn that nobody gave through deliver: someone typed in the terminal.
    if (!record.turn && agent.status === 'working' && agent.stateSeq > record.lastStateSeq) {
      events.push({ type: 'turn.started' });
      record.turn = { stateSeq: record.lastStateSeq, replySeq: record.replySeq };
    }
    events.push(...(await this.#requests(m, record, agent)));
    events.push(...(await this.#replies(m, record, agent)));
    events.push(...this.#stuckEvents(record, agent));
    events.push(...this.#turnEnd(record, agent));
    record.lastStateSeq = Math.max(record.lastStateSeq, agent.stateSeq);
    this.#commit(record, events);
  }

  // The requests that closed since the last poll, and those that opened, with their details. Until the session layer answers requests, every
  // request that closes was answered in the terminal or withdrawn, which a poll cannot tell apart.
  async #requests(m: Machine, record: ProcessRecord, agent: AgentState) {
    const listed = agent.requestIds.map(String);
    const events: RuntimeEventBody[] = [];
    for (const id of record.requests.filter((id) => !listed.includes(id))) {
      events.push({ type: 'request.closed', request: id, how: 'withdrawn' });
    }
    record.requests = record.requests.filter((id) => listed.includes(id));
    const opened = listed.filter((id) => !record.requests.includes(id));
    if (opened.length === 0) return events;
    const details = await this.#deps.runtime.requests(m, record.ref!);
    for (const id of opened) {
      const request = details.find((r) => String(r.id) === id);
      // A request that is no longer there was answered meanwhile; the next poll does not list it either.
      if (!request) continue;
      events.push({ type: 'request.opened', request: requestOf(request) });
      record.requests.push(id);
    }
    return events;
  }

  // The replies up to the one that the poll reports, after those already reported (see readNew, which also covers a runtime that counts
  // from 1 again). A reply that the runtime keeps but the poll does not show yet comes with the next poll.
  async #replies(m: Machine, record: ProcessRecord, agent: AgentState) {
    const seq = agent.replySeq;
    const read = (after?: number) => this.#deps.runtime.replies(m, record.ref!, after);
    const replies = await readNew(seq, record.replySeq, read);
    if (seq != null) record.replySeq = seq;
    const shown = replies.filter((reply) => seq == null || reply.seq <= seq);
    return shown.map((reply): RuntimeEventBody => ({ type: 'reply', text: reply.text }));
  }

  // stuck, once two polls in a row see the agent blocked in its terminal at the same state without a request, and once per state.
  #stuckEvents(record: ProcessRecord, agent: AgentState): RuntimeEventBody[] {
    const blocked = agent.status === 'blocked' && agent.requestIds.length === 0;
    const confirmed = this.#stuck.confirmed(record.process, blocked ? agent.stateSeq : undefined);
    if (!blocked) {
      delete record.stuckAt;
      return [];
    }
    if (!confirmed || record.stuckAt === agent.stateSeq) return [];
    record.stuckAt = agent.stateSeq;
    return [{ type: 'stuck' }];
  }

  // The end of the turn under way, once the agent sits at its prompt after the state at which the turn began (see turnEnded). A turn whose
  // replies moved ends at once, after them; one without a reply ends once the next poll sees the agent at the same state, since the runtime
  // may see the agent idle a poll before it learns of the reply that ended the turn.
  #turnEnd(record: ProcessRecord, agent: AgentState): RuntimeEventBody[] {
    const turn = record.turn;
    if (!turn || !turnEnded(turn.stateSeq, agent)) {
      this.#silence.forget(record.process);
      return [];
    }
    const replied = record.replySeq !== turn.replySeq;
    if (!replied && !this.#silence.confirmed(record.process, agent.stateSeq)) return [];
    this.#silence.forget(record.process);
    record.turn = null;
    return [{ type: 'turn.ended', ...(turn.input !== undefined && { input: turn.input }) }];
  }
}
