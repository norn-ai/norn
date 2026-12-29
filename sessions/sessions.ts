import { position } from '../machines/agent-runtime.ts';
import { enqueue, uuid } from '../store/core.ts';
import { SessionStore } from './session-store.ts';
import { handoffInput, renewedText } from './handoff.ts';
import { sameRequest } from './requests.ts';
import type { AgentRef, AgentRuntime, DeliverResult, RuntimeEvent } from '../machines/agent-runtime.ts';
import type { InputRecord, InputState, SessionOutline, SessionRecord } from './session-store.ts';
import type {
  Answer,
  CloseHow,
  Consumer,
  Cursor,
  FailureReason,
  FinalReply,
  Input,
  SessionEvent,
  SessionInput,
  SessionEventBody,
  SessionEventType,
  RestartSettings,
  SessionCaller,
  SessionConsumer,
  SessionId,
  SessionReport,
  SessionSpec,
  SessionStanding,
  SessionState,
  SessionStatus,
  StartSpec,
  StuckReason,
  AgentWaitReason,
  MachineWait,
  MachineWaitReason,
  PauseReason,
  RequestIdentity,
  WaitingRequest,
} from './session-types.ts';

// The session layer of the layered design (section 二): lasting agent sessions on top of the runtime layer (see machines/agent-runtime.ts),
// which it is the only part to call. A session keeps going while its agent's process exits and starts again; inputs go into its inbox and
// on to the agent at once, and each gets exactly one outcome; what happens in it goes to the consumers that subscribed to it, the outcomes
// of an input go to the consumer that the input names, and what names no consumer goes to the default consumer of the session, when it has
// one (see open). The session layer reads for the external consumers too (see consume), so that no plugin keeps its own cursor or reads
// again after a failure.
//
// Everything is on disk (see session-store.ts). The events of each machine's runtime are taken one at a time, and each changes the records
// together with the cursor of the runtime's stream, so a restart of the control plane neither takes an event twice nor loses one. Inputs on
// their way to the agent carry the id of the runtime input that carries them, which the runtime delivers at most once, so after a restart
// they are delivered again under the same id and never typed twice.
//
// What it knows nothing of: agent configurations, roles and skills, chat platforms, schedules, HTTP. The labels of a session and the names of
// the consumers come from the layers above, which this keeps and filters on without reading them.

// How long the sessions that ended, with their events, are kept.
export const retentionMs = 7 * 24 * 3600000;
// How many events a stream reads from the records at a time.
const readLimit = 100;
// How long the reading for an external consumer waits after a failure before it tries again: the first wait, which doubles with each
// failure in a row, up to the longest.
const firstRetryMs = 1000;
const longestRetryMs = 60000;
// How many events of a process that no session holds yet are kept in memory (see keep).

// How long an adopted session waits for its agent once the runtime that restarted under it is reachable (see reattach). The agents are back
// within seconds of the runtime, and within a minute or so when a machine that just booted reads long conversations; an agent that is not
// there after this long is not coming back by itself, and the conversation of whoever writes to it should not hang on any longer.
const reattachMs = 5 * 60000;

// What joins the texts of inputs that go to the agent together.
const inputSeparator = '\n\n';
// How long the texts of the inputs of one turn may be together; an input longer than that goes alone.
const maxTurnChars = 24000;

const eventTypes: SessionEventType[] = [
  'input',
  'turn.started',
  'reply',
  'reply.confirmed',
  'tool',
  'request.opened',
  'request.closed',
  'stuck',
  'turn.ended',
  'failed',
  'ended',
  'suspended',
  'journal.rebound',
  'resume.failed',
  'renewed',
  'closed',
];

const coded = (code: string, message: string) => Object.assign(Error(message), { code });

type Deps = {
  // The runtime of machine machine.
  runtime: (machine: string) => AgentRuntime;
  // The session layer could not follow the events of machine, for message (sync_failed, see unavailable), and follows them again by itself;
  // resumed says once it does, unless a reconnection of the client was under way, whose ready says it.
  failed?: (machine: string, message: string) => void;
  resumed?: (machine: string) => void;
  // The path of the database that keeps the records.
  database: string;
  now?: () => number;
  log?: (line: string, level?: 'info' | 'error') => void;
  // Whether the agent of session may read the full text of an input that has one (see SessionInput), as things stand now. It is asked as the
  // input goes to the agent, each time that it does. No agent may without it.
  readsFull?: (session: SessionCaller) => boolean;
  readsDiagnostic?: (session: SessionCaller) => boolean;
  // The calling application supplies the retry instructions for a turn error handed to another session.
  retryHint?: (source: SessionId) => string;
  // Asked once per new start operation after an exit. Without an answer the whole previous start still applies.
  restartSettings?: (session: SessionCaller, machine: string, kind: StartSpec['kind']) => RestartSettings | undefined;
  // Waits ms milliseconds, or until signal aborts (see consume); tests let it end when they choose.
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
};

// Waits ms milliseconds, or until signal aborts. The timer does not keep the process alive on its own.
function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref();
    signal.addEventListener('abort', done, { once: true });
  });
}

// How long the inputs of a session wait on its machine before the wait is told, for an outage (see notify) as for a journal or an
// integration (see machineWaits): a machine that comes back sooner, as one whose client restarts for an update, is nobody's concern.
const graceMs = 30000;

// Whether the inputs of a session that wait on reason, with journalReason for a paused journal, wait on the session's own agent, which its
// consumers hear of, rather than on its machine, which they do not (see AgentWaitReason and MachineWaitReason).
function ownWait(reason: StuckReason, journalReason?: string): reason is AgentWaitReason {
  if (reason === 'journal_paused') return journalReason === 'agent_busy';
  return reason === 'terminal' || reason === 'start_failed';
}

// Whether the session in state waits on its own agent: on a request, or stuck on the agent (see AgentWaitReason). A session that is stuck
// on its machine is stuck too, which the console shows, but its agent waits on nothing that anyone but the machine can give: what the
// machine does is told to the owner in person (see machineWaits), not to the agents or as a wait for the owner.
export function waitsOnAgent(state: Pick<SessionState, 'status' | 'stuck' | 'journalReason'>) {
  if (state.status === 'waiting') return true;
  return state.status === 'stuck' && state.stuck !== undefined && ownWait(state.stuck, state.journalReason);
}

// Whether a request to a machine that failed with e, such as an answer (see Sessions.answer), may have taken effect all the same: the machine
// did not answer in time, the connection to its client broke while the request was under way, or its runtime was out of its client's reach.
// To a client that was offline nothing was sent.
export const mayHaveTakenEffect = (e: Error & { code?: string; timedOut?: boolean; notSent?: boolean }) =>
  e.timedOut === true || e.code === 'runtime_unreachable' || (e.code === 'machine_offline' && e.notSent === false);

// Whether a start or a takeover of an agent that failed with e is tried again under its operation, which starts or takes over at most one
// agent: the machine was out of reach or did not answer in time, or its integration cannot take the agent just now. Any other failure is
// what became of the operation.
const triesAgain = (e: { code?: string }) =>
  ['machine_offline', 'runtime_unreachable', 'kind_unavailable', 'timed_out'].includes(e.code ?? '');

// Whether session s ended or is to end (see close): it takes nothing any more, and its agent gets nothing from it.
const ending = (s: Pick<SessionRecord, 'closedAt' | 'closeReason'>) =>
  s.closedAt !== undefined || s.closeReason !== undefined;

// The status of session s, for showing; what happens in it is told by its events. delivered says whether an input of it is in the turn under
// way (state current).
function statusOf(s: SessionOutline, delivered: boolean): SessionStatus {
  if (s.closedAt !== undefined) return 'closed';
  if (s.outage?.notified) return 'stuck';
  if (s.starting || s.reattach) return 'starting';
  if (s.stuck || s.journal) return 'stuck';
  if (!s.process) return 'suspended';
  if (s.requests.length) return 'waiting';
  if (s.inTurn || delivered) return 'working';
  return 'idle';
}

// The requests of session s whose answer the runtime did not take yet: one that it took waits for nobody (see answer).
const unanswered = (s: SessionRecord) => s.requests.filter((r) => !s.answered?.includes(r.id));

// Request request of session session, as #answering names it.
const answerKey = (session: string, request: RequestIdentity) => `${session} ${request.openedAt} ${request.id}`;

// Request request of session s is over, or another one opens under its id, which a runtime may count from 1 again.
function requestGone(s: SessionRecord, request: string) {
  s.requests = s.requests.filter((r) => r.id !== request);
  s.answered = s.answered?.filter((id) => id !== request);
  if (!s.answered?.length) delete s.answered;
}

// The event that request closed, how it did.
const closedRequest = ({ id, openedAt }: RequestIdentity, how: 'answered' | 'withdrawn'): SessionEventBody => ({
  type: 'request.closed',
  request: id,
  ...(openedAt !== undefined && { openedAt }),
  how,
});

// Whether input is a command for the agent: text that starts with /, which an agent takes as a command only at the start of a prompt of its
// own, and only between turns (see AgentRuntime.deliver).
const command = (input: InputRecord) => input.text?.startsWith('/') === true;

// How long the text of input may be when it goes to the agent, whichever of its texts that is (see SessionInput).
const lengthOf = (input: InputRecord) => Math.max(input.text?.length ?? 0, input.full?.length ?? 0);

// The inputs that go together in the next turn: those of queued in order while their texts stay within maxTurnChars, and at least one.
function nextTurn(queued: InputRecord[]) {
  const turn = [queued[0]];
  if (command(queued[0])) return turn;
  let chars = lengthOf(queued[0]);
  for (const input of queued.slice(1)) {
    chars += lengthOf(input);
    if (chars > maxTurnChars || command(input)) break;
    turn.push(input);
  }
  return turn;
}

const sameConsumer = (a: Consumer, b: Consumer) =>
  'session' in a ? 'session' in b && a.session === b.session : 'external' in b && a.external === b.external;

// A consumer that an event goes to, with the inputs that it knows the event by: those of its own that the event answers, none for an event
// that it gets as a subscriber.
type Recipient = { consumer: Consumer; inputs: string[] };

// A process that a session started for its agent: resuming names the conversation that the start asked to go on with, until the started
// event of the process says whether it did; lost names the conversation that the start fell back from (see Sessions.startResuming).
type StartedProcess = { process: string; repliesIncomplete?: true; resuming?: string; lost?: string };

// Adds consumer to recipients, for input when it is given, so that each consumer is in it once: a consumer session is brief only when every
// naming is.
function addRecipient(recipients: Recipient[], consumer: Consumer, input?: string) {
  const known = recipients.find((r) => sameConsumer(r.consumer, consumer));
  if (!known) {
    recipients.push({ consumer: { ...consumer }, inputs: input === undefined ? [] : [input] });
    return;
  }
  if (input !== undefined && !known.inputs.includes(input)) known.inputs.push(input);
  if ('session' in known.consumer && 'session' in consumer && !consumer.brief) delete known.consumer.brief;
}

// A subscriber only follows final replies. The default consumer also needs to know when the agent could not reply.
const concludes = (event: SessionEventBody, includeErrors = false) =>
  event.type !== 'turn.ended' || event.replied || (includeErrors && Boolean(event.error));

const isIdList = (ids: unknown) => Array.isArray(ids) && ids.every((id) => typeof id === 'string' && id !== '');

function checkedConsumer(consumer: Consumer | undefined, of: string) {
  const valid =
    consumer !== null &&
    typeof consumer === 'object' &&
    (('session' in consumer &&
      typeof consumer.session === 'string' &&
      consumer.session !== '' &&
      (consumer.brief === undefined || typeof consumer.brief === 'boolean')) ||
      ('external' in consumer && typeof consumer.external === 'string' && consumer.external !== ''));
  if (!valid) throw coded('invalid_params', '输入的消费方要是一个会话或者一个有名字的外部消费方');
  if ('session' in consumer && consumer.session === of) throw coded('invalid_params', '输入的结果不能交回它自己的会话');
  return consumer;
}

// The consumers that open names, each checked (see checkedConsumer), with event types that there are.
function checkedConsumers(consumers: { consumer: Consumer; types: SessionEventType[] }[] | undefined, of: string) {
  if (consumers === undefined) return [];
  const listed = Array.isArray(consumers) && consumers.every((entry) => typeof entry === 'object' && entry !== null);
  if (!listed) throw coded('invalid_params', '订阅的消费方要是一个列表');
  for (const { consumer, types } of consumers) {
    checkedConsumer(consumer, of);
    checkedTypes(types);
  }
  return consumers;
}

function checkedTypes(types: SessionEventType[]) {
  if (!Array.isArray(types) || !types.every((type) => eventTypes.includes(type)))
    throw coded('invalid_params', '事件类型不对');
  return types;
}

// The seq that cursor, the cursor of an event, stands for.
function checkedCursor(cursor: Cursor) {
  if (typeof cursor !== 'string' || !/^\d+$/.test(cursor)) throw coded('invalid_params', `不是事件的位置：${cursor}`);
  return Number(cursor);
}

// Whether session s took over an agent that runs rather than starting one (see SessionSpec).
const adopted = (s: SessionRecord) => 'adopt' in s.spec.agent;

const isLabels = (labels: unknown) =>
  labels !== null &&
  typeof labels === 'object' &&
  !Array.isArray(labels) &&
  Object.values(labels).every((value) => typeof value === 'string');

// A time in milliseconds, which must be above 0, or nothing.
const isDuration = (ms: unknown) => ms === undefined || (typeof ms === 'number' && ms > 0);

// Whether agent starts an agent on a machine, rather than taking one over.
const isStarted = (agent: unknown): agent is { machine: string; start: StartSpec } =>
  typeof agent === 'object' &&
  agent !== null &&
  'machine' in agent &&
  typeof agent.machine === 'string' &&
  'start' in agent &&
  typeof agent.start === 'object' &&
  agent.start !== null;

function checkedSpec(spec: SessionSpec) {
  const agent = spec?.agent;
  const adopting =
    typeof agent === 'object' && 'adopt' in agent && typeof agent.adopt === 'string' && agent.adopt !== '';
  const valid =
    typeof spec?.title === 'string' &&
    typeof agent?.machine === 'string' &&
    (isStarted(agent) || adopting) &&
    (spec.labels === undefined || isLabels(spec.labels)) &&
    isDuration(spec.idleExitAfter) &&
    isDuration(spec.startRetryAfter);
  if (!valid) throw coded('invalid_params', '会话的参数不完整');
  // Nobody but its owner starts an adopted agent, so it cannot be closed for sitting idle, or have its start tried again, either.
  if (adopting && spec.idleExitAfter !== undefined) throw coded('invalid_params', '接管的 Agent 不能空闲退出');
  if (adopting && spec.startRetryAfter !== undefined) throw coded('invalid_params', '接管的 Agent 不能重新启动');
  return spec;
}

// The changes of configure, checked: labels that are strings, an idleExitAfter above 0, and an agent that is started, not taken over.
function checkedChanges(changes: {
  labels?: Record<string, string>;
  idleExitAfter?: number;
  agent?: { machine: string; start: StartSpec };
}) {
  const { labels, idleExitAfter, agent } = changes ?? {};
  if (labels !== undefined && !isLabels(labels)) throw coded('invalid_params', '标签要是字符串');
  if (!isDuration(idleExitAfter)) throw coded('invalid_params', '空闲退出的时间要大于 0');
  if (agent !== undefined && !isStarted(agent)) throw coded('invalid_params', '会话的 Agent 要有机器和启动参数');
  return { labels, idleExitAfter, agent };
}

// Start without the conversation that it resumes. A session follows the conversation that its agent reports from then on (see
// SessionRecord.conversation), so that no later start goes back to the one it began on, such as after a renew.
function withoutResume(start: StartSpec): StartSpec {
  const { resume, ...fresh } = start;
  return fresh;
}

// Replace all three settings, even when the new start leaves one or all of them unspecified.
function restartSpec(start: StartSpec, settings?: RestartSettings): StartSpec {
  if (!settings) return start;
  const { model, permissionMode, allowedCommands, ...rest } = start;
  return { ...rest, ...settings };
}

// Spec as a session keeps it: its start without the conversation that it resumed (see withoutResume).
function keptSpec(spec: SessionSpec): SessionSpec {
  const agent = spec.agent;
  if (!('start' in agent)) return spec;
  return { ...spec, agent: { ...agent, start: withoutResume(agent.start) } };
}

export class Sessions {
  #deps: Deps;
  #store: SessionStore;
  #now: () => number;
  // In memory: the queue of each session, so that what is done for one session (delivering, starting its agent, closing) never overlaps.
  #queues = new Map<string, Promise<unknown>>();
  // In memory: the work under way, which settled waits for.
  #pending = new Set<Promise<unknown>>();
  // In memory: the reading of the stream of each machine's runtime.
  #loops = new Map<string, AbortController>();
  // Pause dispatch during an outage and until the reader reaches the reported head: why and since when (see unavailable).
  #paused = new Map<string, { reason: PauseReason; message: string; since: number }>();
  #boot: number;
  // The reconnections of the clients under way, by machine: the head that the reader must reach before the machine recovers (see
  // caughtUp), what to call once it did, and whether its recovery runs.
  #heads = new Map<string, { head: string; ready: () => void; recovering?: boolean }>();
  #alarms = new Map<string, NodeJS.Timeout>();
  #opening = new Set<string>();
  // In memory: the readings for the external consumers (see consume), by consumer, and those of them that wait for something new to read, by
  // consumer; the other waits for the next change (see changed).
  #readings = new Map<string, AbortController>();
  #readers = new Map<string, Set<() => void>>();
  #waiters = new Set<() => void>();
  // In memory: the requests that an answer is on its way to, by answerKey (see answer). An answer that a stop of the control plane cuts short
  // leaves the request waiting, marked as unsure, until the runtime says that it closed.
  #answering = new Set<string>();
  #interrupts = new Map<string, Promise<void>>();
  // In memory: the consumer sessions that the change under way handed something to, whose inboxes run once it is on disk (see change).
  #handedTo = new Set<string>();
  // In memory: the sessions whose idle agent could not be closed, which is logged once until it is closed.
  #suspendFailures = new Set<string>();
  // In memory: the sessions whose agent could not be closed for a renew, which is logged once until it is closed.
  #replaceFailures = new Set<string>();
  #stopped = false;

  constructor(deps: Deps) {
    this.#deps = deps;
    this.#store = new SessionStore(deps.database);
    this.#now = deps.now ?? Date.now;
    this.#boot = this.#now();
  }

  // Goes on from where the records are: reads the stream of every machine that has sessions from the cursor taken last, and gives the agents
  // the inputs that wait, among them those whose delivery a stop cut short. The sessions of a machine that is offline are left to its return,
  // which gives them what waits (see recover); what they wait on was looked at when it went offline (see unavailable) and is at each tick.
  // Running the inbox of each of them only looked at the waits of the whole machine again, once per session, which held the start up for
  // seconds on a machine with hundreds of open sessions.
  start() {
    for (const machine of this.#store.machinesInUse()) this.#follow(machine);
    for (const s of this.#store.sessions()) {
      if (s.closedAt !== undefined) continue;
      // No acknowledgement can reach this instance for a pre-restart RPC.
      if (s.interrupt || s.pendingEnds)
        this.#change(() => {
          this.#flushInterrupts(s);
          this.#store.saveSession(s);
        });
      if (ending(s)) this.#track(this.close(s.id, s.closeReason));
      else if (!this.#paused.has(s.spec.agent.machine)) this.#schedule(s.id);
    }
  }

  // Stops reading the runtimes and for the external consumers. Work under way is left as it is; the records let the next Sessions go on.
  async stop() {
    this.#stopped = true;
    this.#heads.clear();
    for (const timer of this.#alarms.values()) clearTimeout(timer);
    for (const controller of this.#loops.values()) controller.abort();
    this.#loops.clear();
    for (const controller of this.#readings.values()) controller.abort();
    this.#readings.clear();
    this.#wake();
  }

  // Resolves once the Sessions have taken every event that the runtimes gave so far and done what follows from them. For tests.
  async settled() {
    for (;;) {
      await new Promise((resolve) => setImmediate(resolve));
      if (this.#pending.size === 0) return;
      await Promise.allSettled([...this.#pending]);
    }
  }

  // Opens a session: starts its agent, or takes over the agent that runs when the spec adopts one, and resolves once the agent is ready. An
  // agent that cannot start, or cannot be taken over, rejects with start_failed (or machine_offline), and leaves no session. id names the
  // session, for a layer above that gives out the id before the agent is ready; an id that a session has rejects with invalid_params and
  // starts nothing, and the id of a start that failed can be used again. consumers subscribe to the session in the change that records it,
  // so that they get every event of the session from its first one; a consumer session that is not there or ended rejects before anything
  // starts, as subscribe does. defaultConsumer is the consumer of what names no consumer of its own (see consumersOf): the outcomes of the
  // inputs that name none, such as what another session hands this one, and the ends of the turns that take no input, such as one that
  // someone typed into the terminal or one that reports background work. It is for the layer above that waits for whatever the session
  // concludes, as the asker of a background ask does; a consumer session that ended by then gets nothing, as it gets nothing of an input
  // that names it. A start spec that resumes a conversation starts a new one when the resume fails, as a start again does (see
  // startAgain); the session then says resume.failed, and is on no conversation until the agent reports its new one.
  async open(
    spec: SessionSpec,
    options: {
      id?: SessionId;
      consumers?: { consumer: Consumer; types: SessionEventType[] }[];
      defaultConsumer?: Consumer;
    } = {},
  ): Promise<{ session: SessionId }> {
    checkedSpec(spec);
    if (options.id !== undefined && (typeof options.id !== 'string' || !options.id))
      throw coded('invalid_params', '会话 ID 不能是空的');
    const id = options.id ?? uuid();
    const consumers = checkedConsumers(options.consumers, id);
    const defaultConsumer = options.defaultConsumer && checkedConsumer(options.defaultConsumer, id);
    if (this.#store.session(id)) throw coded('invalid_params', `会话 ID 已经在用：${id}`);
    for (const { consumer } of consumers) {
      if ('session' in consumer) this.#openConsumer(consumer.session);
    }
    const machine = spec.agent.machine;
    if (this.#paused.has(machine)) {
      const wait = this.#paused.get(machine)!;
      throw coded(wait.reason, wait.message);
    }
    this.#follow(machine);
    const runtime = this.#deps.runtime(machine);
    for (const row of this.#store.openings(machine)) {
      if (row.session === id && !this.#opening.has(row.operation)) await this.#cancelOpening(machine, row.operation);
    }
    const agent = spec.agent;
    let started: StartedProcess;
    const operation = uuid();
    this.#store.opening(machine, id, operation, 'adopt' in agent);
    this.#opening.add(operation);
    try {
      if ('adopt' in agent) started = await runtime.attach(agent.adopt, operation);
      else started = await this.#startResuming(runtime, agent.start, operation);
    } catch (e) {
      if (e.notSent || !['machine_offline', 'runtime_unreachable', 'timed_out'].includes(e.code))
        this.#store.opened(operation);
      else if (!e.superseded && e.code !== 'machine_offline')
        await this.#cancelOpening(machine, operation).catch((err) => this.#log(err.message));
      if (
        ['machine_offline', 'kind_unsupported', 'kind_unavailable', 'start_failed', 'runtime_unreachable'].includes(
          e.code,
        )
      )
        throw e;
      throw coded('start_failed', e.message);
    } finally {
      this.#opening.delete(operation);
    }
    const now = this.#now();
    const s: SessionRecord = {
      id,
      spec: keptSpec(spec),
      process: started.process,
      repliesIncomplete: started.repliesIncomplete,
      starting: false,
      inTurn: false,

      requests: [],
      closing: false,
      createdAt: now,
      lastActiveAt: now,
      ...(started.resuming && { resuming: started.resuming }),
      ...(defaultConsumer && { defaultConsumer }),
    };
    const saved = this.#change(() => {
      // Another open under the same id may have finished while this agent started.
      if (this.#store.session(id)) {
        this.#store.opened(operation);
        return false;
      }
      this.#store.saveSession(s);
      for (const { consumer, types } of consumers) {
        // A consumer session that ended while the agent started would get nothing; the session opens all the same.
        if ('session' in consumer && !this.#isOpen(consumer.session)) continue;
        this.#subscribeNow(id, consumer, types);
      }
      if (started.lost) this.#resumeFailed(s, started.lost);
      this.#applyKept(s);
      this.#store.opened(operation);
      this.#store.saveSession(s);
      return true;
    });
    if (!saved) {
      // An agent that this open took over is someone's agent that runs in its terminal: it is let go of, never closed.
      const letGo = 'adopt' in spec.agent ? runtime.detach(started.process) : runtime.close(started.process);
      await letGo.catch((e) => this.#log(`没能放开会话 ${id.slice(0, 8)} 多接手的 Agent，${e.message}`));
      throw coded('invalid_params', `会话 ID 已经在用：${id}`);
    }
    return { session: s.id };
  }

  // Undoes the starts and the takeovers that no session goes on with and that may have reached the runtime all the same.
  #cancelOpenings() {
    for (const { machine, operation } of this.#store.openings()) {
      if (this.#paused.has(machine) || this.#opening.has(operation)) continue;
      this.#track(this.#cancelOpening(machine, operation).catch((e) => this.#log(e.message)));
    }
  }

  async #cancelOpening(machine: string, operation: string) {
    for (const key of [operation, operation + '/fresh']) {
      if (this.#stopped || this.#paused.has(machine)) throw coded('machine_offline', '等待机器恢复');
      await this.#deps.runtime(machine).cancel(key);
    }
    this.#store.opened(operation);
  }

  // Starts the agent of start on runtime. A start that resumes a conversation and fails starts on a new conversation, unless the machine is
  // offline, which a start without it would meet too: lost names the conversation then. Otherwise resuming names it, since the runtime may
  // still start the agent on a new one, which the started event of the process tells (see apply). A start that fails both ways rejects with
  // the failure of the second. It fails with that of the first when wanted says that nobody needs the agent any more.
  async #startResuming(
    runtime: AgentRuntime,
    start: StartSpec,
    operation: string,
    wanted = () => true,
  ): Promise<StartedProcess> {
    const conversation = start.resume;
    if (conversation === undefined) return runtime.start(start, operation);
    try {
      const { process } = await runtime.start(start, operation);
      return { process, resuming: conversation };
    } catch (e) {
      if (e.code === 'kind_unsupported') throw e;
      if (triesAgain(e) || !wanted()) throw e;
      this.#log(`没能接着对话 ${conversation} 启动 Agent，改为新的对话：${e.message}`);
    }
    const { process } = await runtime.start(withoutResume(start), operation + '/fresh');
    return { process, lost: conversation };
  }

  // The agent of session s did not go on with conversation, within a change: it is on a new conversation, which the session follows once the
  // agent reports it (see apply), so that no later start goes back to the one it could not go on with; the consumers hear of it.
  #resumeFailed(s: SessionRecord, conversation: string) {
    delete s.conversation;
    this.#emit(s, { type: 'resume.failed', conversation });
  }

  // Takes input into the inbox of session id, on disk, and resolves to true; the agent gets it at once (see pump). An input whose id
  // the session has had before is left as it is, and resolves to false. replyTo names the consumer that gets the outcomes of the input (see
  // handOn): another session, which gets each as an input of its own, or an external consumer, which reads each in its stream with the ids
  // of its inputs that it answers. A consumer that waits for more than the outcomes of one input, as the agent that asked a session in the
  // background does for its later turns, subscribes to the session (see subscribe).
  //
  // The input goes to the agent at once, also while it works on a turn, as typing into its terminal does: the agent's own queue takes it into
  // the turn or keeps it for later, and it ends with the turn that the runtime lists it in, at the latest the turn that answers after it was
  // typed (see AgentRuntime.deliver), whose final reply its consumer gets. While the agent waits on a request or on its terminal, the input
  // waits. Which of the texts of an input with a full one the agent gets is decided as the input goes to it (see deliver).
  async send(id: SessionId, input: SessionInput, options: { replyTo?: Consumer } = {}) {
    const isText = typeof input?.text === 'string' && ['string', 'undefined'].includes(typeof input.full);
    if (typeof input?.id !== 'string' || !input.id || !isText) throw coded('invalid_params', '输入要有 id 和 text');
    const replyTo = options.replyTo === undefined ? undefined : checkedConsumer(options.replyTo, id);
    const added = this.#change(() => {
      const s = this.#session(id);
      if (ending(s)) throw coded('closed', `会话已经结束：${id}`);
      if (this.#store.input(id, input.id)) return false;
      const now = this.#now();
      this.#addInput(s, {
        session: id,
        id: input.id,
        text: input.text,
        ...(input.full !== undefined && { full: input.full }),
        state: 'queued',
        ...(replyTo && { replyTo }),
        at: now,
      });
      s.lastActiveAt = now;
      this.#store.saveSession(s);
      return true;
    });
    this.#schedule(id);
    return added;
  }

  // The final reply of the turn that event ended, which the event names by its seq only; nothing for a turn without one.
  finalReply(event: Extract<SessionEvent, { type: 'turn.ended' }>): FinalReply | undefined {
    return event.final ? this.#finalReply(event.session, event.final) : undefined;
  }

  #finalReply(session: string, final: string): FinalReply | undefined {
    const reply = this.#store.reply(session, Number(final));
    return reply && { text: reply.text, ...(reply.truncated && { truncated: true as const }) };
  }

  // Records whether nobody knows if the agent of session id got an answer to request request, as long as it waits on it.
  #sayUnsure(id: SessionId, request: RequestIdentity, unsure: boolean) {
    this.#change(() => {
      const s = this.#session(id);
      s.requests = s.requests.map((r) => {
        if (!sameRequest(r, request)) return r;
        const { unsure: _, ...known } = r;
        return unsure ? { ...known, unsure } : known;
      });
      this.#store.saveSession(s);
    });
  }

  // Answers request request of the agent of session id, which another one under the same id is not (see RequestIdentity); the request closes
  // as answered once the runtime says so. Who may answer is for the layers above, which may have several people answer at once: of their
  // answers only one goes to the runtime. While it is on its way every other one rejects with request_answering, and once the runtime took it
  // with request_not_found, as for a request that the agent no longer waits on, also one of an agent that exited. The request is then no
  // longer among those that the session waits on (see SessionState), although its request.closed event comes later. When the answer does not
  // get through, the request waits as before, and says from then on when nobody knows whether it did (unsure). A session that ended rejects
  // with closed.
  async answer(id: SessionId, request: RequestIdentity, answer: Answer) {
    const s = this.#session(id);
    if (ending(s)) throw coded('closed', `会话已经结束：${id}`);
    const asked = unanswered(s).find((r) => sameRequest(r, request));
    if (!s.process || !asked) throw coded('request_not_found', `Agent 没有在等这个请求：${request.id}`);
    const key = answerKey(id, request);
    if (this.#answering.has(key)) throw coded('request_answering', '这个请求正在处理');
    this.#answering.add(key);
    try {
      // Before the call, so that a stop of the control plane during it leaves this said.
      if (!asked.unsure) this.#sayUnsure(id, request, true);
      try {
        await this.#deps.runtime(s.spec.agent.machine).answer(s.process, request.id, answer);
      } catch (e) {
        // That this answer did not get through says nothing about an earlier one.
        if (!asked.unsure && !mayHaveTakenEffect(e)) this.#sayUnsure(id, request, false);
        throw e;
      }
      this.#change(() => {
        const current = this.#session(id);
        // The event that it closed may have come before the call returned, and another request that opened under the same id after it.
        if (current.process !== s.process || !current.requests.some((r) => sameRequest(r, request))) return;
        current.answered = [...(current.answered ?? []), request.id];
        this.#store.saveSession(current);
      });
    } finally {
      this.#answering.delete(key);
    }
  }

  // Interrupts the turn that the agent of session id works on, as Esc does in its terminal. A session without an agent has nothing to
  // interrupt; a session that ended rejects with closed.
  async interrupt(id: SessionId) {
    const s = this.#session(id);
    if (ending(s)) throw coded('closed', `会话已经结束：${id}`);
    if (!s.process) return;
    const existing = s.interrupt && this.#interrupts.get(s.interrupt);
    if (existing) return existing;
    const token = s.inTurn ? uuid() : undefined;
    if (token)
      this.#change(() => {
        s.interrupt = token;
        this.#store.saveSession(s);
      });
    const request = this.#interrupt(s, s.process, token);
    if (token) this.#interrupts.set(token, request);
    try {
      await request;
    } finally {
      if (token) this.#interrupts.delete(token);
      if (!this.#stopped && adopted(s) && !this.#session(id).process) this.#schedule(id);
    }
  }

  async #interrupt(s: SessionRecord, process: string, token?: string) {
    const timeout = new AbortController();
    let success = false;
    try {
      await Promise.race([
        this.#deps.runtime(s.spec.agent.machine).interrupt(process),
        (this.#deps.sleep ?? sleep)(30000, timeout.signal).then(() => {
          throw coded('timed_out', '等待中断确认超时');
        }),
      ]);
      success = true;
    } finally {
      timeout.abort();
      if (token && !this.#stopped)
        this.#change(() => {
          const current = this.#session(s.id);
          if (current.interrupt === token) {
            delete current.interrupt;
            if (success) current.turnInterrupted = true;
          } else {
            const end = current.pendingEnds?.find((x) => x.token === token);
            if (!end) return;
            const remaining = current.pendingEnds!.filter((x) => x !== end);
            if (remaining.length) current.pendingEnds = remaining;
            else delete current.pendingEnds;
            if (success) {
              if (current.lastTurnError?.id === end.event.error?.id && !end.event.superseded)
                delete current.lastTurnError;
              delete end.event.error;
              end.event.interrupted = true;
            }
            this.#emit(current, end.event);
          }
          this.#store.saveSession(current);
        });
    }
  }

  // A closed session cannot emit another outcome. As on restart, deliver
  // unresolved failures once in the transaction that removes the pending ends.
  #flushInterrupts(s: SessionRecord) {
    delete s.interrupt;
    for (const { event } of s.pendingEnds ?? []) this.#emit(s, event);
    delete s.pendingEnds;
  }

  // Lets consumer get the events of types of session id from now on: an external consumer reads them in its stream until the session closes,
  // and a consumer session gets each as an input of its own (see handoffText) until either session closes, the end of a turn only when it
  // has a final reply (see handOn). An event that the consumer also gets as the outcome of an input that names it reaches it once.
  // Subscribing again changes nothing; a consumer session that is not there rejects with session_not_found, one that ended with closed.
  async subscribe(id: SessionId, consumer: Consumer, types: SessionEventType[]) {
    checkedConsumer(consumer, id);
    checkedTypes(types);
    this.#store.tx(() => {
      this.#session(id);
      this.#subscribeNow(id, consumer, types);
    });
  }

  // Subscribes consumer to the events of types of session id, within a transaction (see subscribe).
  #subscribeNow(id: SessionId, consumer: Consumer, types: SessionEventType[]) {
    if ('external' in consumer) {
      this.#store.subscribe(id, consumer.external, types, this.#store.lastSeq());
      return;
    }
    this.#openConsumer(consumer.session);
    this.#store.subscribeSession(id, consumer, types);
  }

  // Consumer session id, which must be open to be subscribed: one that is not there rejects with session_not_found, one that ended with
  // closed.
  #openConsumer(id: SessionId) {
    const target = this.#session(id);
    if (ending(target)) throw coded('closed', `会话已经结束：${id}`);
    return target;
  }

  #isOpen(id: SessionId) {
    const s = this.#store.session(id);
    return s !== undefined && s.closedAt === undefined;
  }

  // Ends the subscription of consumer to session id; one that is not there changes nothing.
  async unsubscribe(id: SessionId, consumer: Consumer) {
    checkedConsumer(consumer, id);
    this.#store.tx(() => {
      this.#session(id);
      if ('external' in consumer) this.#store.unsubscribe(id, consumer.external);
      else this.#store.unsubscribeSession(id, consumer.session);
    });
  }

  // Gives the agent of session id a new context at its next turn boundary, keeping the session, its inbox and its consumers: the agent is
  // closed, and the next input starts it on a new conversation with the same start spec. That is at once when the agent is idle or has no
  // process, and once the turn under way ends when it works; inputs that come meanwhile wait for the new agent, also those meant for the
  // running turn.
  //
  // A handoff is an input that the agent gets on its present conversation first, ahead of the inputs that wait and in a turn of its own,
  // started again on its conversation when it has no process. When that turn ends, the agent is replaced, and what it replied in the turn
  // goes to the new agent before anything else (see renewedText). Its events go to the consumers like those of any turn. A handoff that
  // fails, for whatever reason, replaces the agent at once with nothing carried (see fail), so that the renew finishes all the same; each
  // renew that finishes says renewed, which tells the layers above that it did (see renewed). A handoff that waits for a start that failed,
  // in a session with startRetryAfter, does not fail (see startFailed): the renew waits until a start succeeds, or until a renew without a
  // handoff replaces the agent at once, which a layer above uses as the latest time for the handoff.
  //
  // A renew without a handoff while one with a handoff waits replaces the agent at once: the handoff fails as exited, under way or not.
  // Resolves to true when it started a renew or moved one on, and to false for a handoff whose id the session has had before, which changes
  // nothing. Another handoff while a renew waits, and a renew of an adopted agent, which cannot be started again, reject with invalid_params.
  // A session that ended rejects with closed.
  async renew(id: SessionId, options: { handoff?: Input } = {}): Promise<boolean> {
    const handoff = options.handoff;
    if (handoff !== undefined && (typeof handoff?.id !== 'string' || !handoff.id || typeof handoff.text !== 'string'))
      throw coded('invalid_params', '交接要有 id 和 text');
    const renewing = this.#change(() => {
      const s = this.#session(id);
      if (ending(s)) throw coded('closed', `会话已经结束：${id}`);
      if (adopted(s)) throw coded('invalid_params', '接管的 Agent 不能换新的上下文');
      if (handoff) {
        if (this.#store.input(id, handoff.id)) return false;
        if (s.renew) throw coded('invalid_params', `会话已经在等一次换上下文：${id}`);
        const at = this.#now();
        this.#addInput(s, { session: id, id: handoff.id, text: handoff.text, state: 'queued', ahead: true, at });
        s.renew = { handoff: handoff.id };
      } else if (s.renew?.handoff) {
        s.renew = { ...s.renew, now: true };
      } else if (!s.renew) {
        s.renew = {};
      }
      s.lastActiveAt = this.#now();
      this.#store.saveSession(s);
      return true;
    });
    this.#schedule(id);
    return renewing;
  }

  // Changes what session id is for. labels replace its labels, as when another plugin takes the session over: it relabels the session and
  // subscribes, after the plugin that held it forgot its consumer (see forget). idleExitAfter counts from now on (see tick). agent is the
  // agent that the next start of the session uses: the process that runs goes on as it is until it exits or a renew replaces it, so that
  // nothing it works on is cut short. A conversation goes on only with an agent of its kind on its machine, so an agent of another kind or on
  // another machine starts on a new conversation. defaultConsumer becomes the default consumer of the session (see open) from now on, for a
  // layer above whose sessions an earlier release opened without one. Rejects with session_not_found, with closed for a session that ended,
  // and with invalid_params for an agent or an idleExitAfter of an adopted session, which cannot be started again.
  async configure(
    id: SessionId,
    changes: {
      labels?: Record<string, string>;
      idleExitAfter?: number;
      agent?: { machine: string; start: StartSpec };
      defaultConsumer?: Consumer;
    },
  ) {
    const { labels, idleExitAfter, agent } = checkedChanges(changes);
    const defaultConsumer = changes.defaultConsumer && checkedConsumer(changes.defaultConsumer, id);
    this.#store.tx(() => {
      const s = this.#session(id);
      if (ending(s)) throw coded('closed', `会话已经结束：${id}`);
      if (adopted(s) && (agent || idleExitAfter !== undefined))
        throw coded('invalid_params', '接管的 Agent 不能重新启动，也不能空闲退出');
      s.spec = {
        ...s.spec,
        ...(labels && { labels }),
        ...(idleExitAfter !== undefined && { idleExitAfter }),
      };
      if (agent) s.nextAgent = { machine: agent.machine, start: withoutResume(agent.start) };
      if (defaultConsumer) s.defaultConsumer = defaultConsumer;
      this.#store.saveSession(s);
    });
  }

  // Takes back inputs of session id that still wait to be given to the agent: each fails as withdrawn, and the agent never gets it. Inputs
  // on their way to the agent, in a turn, with an outcome, or that the session does not have are left as they are, since the agent may have
  // them already. Resolves to the ids that it took back, in the order in which they waited; a session that ended has none that wait. A renew
  // whose handoff it takes back replaces the agent at once (see renew). Rejects with session_not_found.
  async withdraw(id: SessionId, inputs: string[]): Promise<string[]> {
    if (!isIdList(inputs)) throw coded('invalid_params', '要收回的输入要是输入 ID 的列表');
    const withdrawn = this.#change(() => {
      const s = this.#session(id);
      const waiting = this.#store.inputs(id, ['queued']).filter((input) => inputs.includes(input.id));
      this.#fail(s, waiting, 'withdrawn');
      this.#store.saveSession(s);
      return waiting.map((input) => input.id);
    });
    if (withdrawn.length) this.#schedule(id);
    return withdrawn;
  }

  // Forgets external consumer consumer: its reading ends for good (see consume), its subscriptions end, and what was handed to it and how far
  // it got go. A plugin that gives its session to another forgets its consumer and leaves the session open; it also keeps the events of a
  // consumer that stops reading from piling up. A consumer that subscribes again later starts from nothing.
  async forget(consumer: string) {
    if (typeof consumer !== 'string' || !consumer) throw coded('invalid_params', '外部消费方要有名字');
    this.#readings.get(consumer)?.abort();
    this.#readings.delete(consumer);
    this.#store.tx(() => this.#store.forget(consumer));
  }

  // Records report as what session id says of what it is for, as when its agent runs norn task end, and tells the consumers with ended. The
  // session goes on, and so does the turn under way: whether it closes is for the layer above. Each report is told; get gives the latest.
  // Rejects with session_not_found, and with closed for a session that ended.
  async end(id: SessionId, report: SessionReport) {
    if (typeof report?.achieved !== 'boolean' || typeof report.summary !== 'string')
      throw coded('invalid_params', '报告要有 achieved 和 summary');
    const { achieved, summary } = report;
    this.#change(() => {
      const s = this.#session(id);
      if (ending(s)) throw coded('closed', `会话已经结束：${id}`);
      s.report = { achieved, summary };
      s.lastActiveAt = this.#now();
      this.#emit(s, { type: 'ended', achieved, summary });
      this.#store.saveSession(s);
    });
  }

  // Ends session id: every input without an outcome fails as closed, and the session is closed. how says what becomes of its agent: close
  // closes it, release lets it go on in its terminal (see AgentRuntime.detach). When the runtime does not let the process go now, as when the
  // machine is offline, the session holds the process until a tick does it. Closing a closed session does nothing.
  //
  // That the session is to end is recorded at once, before what its queue is at: that can be a start or a takeover that takes a while, and
  // the agent must not get what waited for it any more, also when the control plane stops meanwhile.
  async close(id: SessionId, how: CloseHow = 'close') {
    if (!ending(this.#session(id)) && !this.#stopped)
      this.#update(id, (s) => {
        s.closeReason = how;
      });
    await this.#track(enqueue(this.#queues, id, () => this.#closeNow(id)));
  }

  // Reads for external consumer consumer: hands its events (the events of the types it subscribed to since it subscribed, and the outcomes
  // of the inputs that name it, see send) to handle one at a time, oldest first, each once handle resolved for the one before, and waits for
  // more when there are none. The session layer keeps how far the consumer got, and moves it past an event once handle resolved for it, so
  // after a restart a consumer that consumes again goes on after the last event it handled; an event whose handling a stop cut short comes
  // again, so handling must bear a repeat. A handle that rejects gets the same event again, and a reading of the records that fails is done
  // again from where the consumer got, each after a wait that starts at a second and doubles with each failure in a row, up to a minute.
  //
  // Returns a function that stops the reading; consuming again goes on where it stopped. forget ends it for good. A consumer that is read for
  // already rejects with invalid_params.
  consume(consumer: string, handle: (event: SessionEvent) => unknown): () => void {
    if (typeof consumer !== 'string' || !consumer) throw coded('invalid_params', '外部消费方要有名字');
    if (this.#readings.has(consumer)) throw coded('invalid_params', `已经在为外部消费方读事件：${consumer}`);
    const controller = new AbortController();
    const stop = () => {
      controller.abort();
      if (this.#readings.get(consumer) === controller) this.#readings.delete(consumer);
    };
    if (this.#stopped) return stop;
    this.#readings.set(consumer, controller);
    void this.#consume(consumer, handle, controller);
    return stop;
  }

  // The reading of consume, for as long as controller is the reading of consumer: an event whose handling ends after the reading stopped or
  // the consumer was forgotten leaves the cursor where it was, so that a forgotten consumer keeps nothing.
  async #consume(consumer: string, handle: (event: SessionEvent) => unknown, controller: AbortController) {
    const reading = () => !this.#stopped && this.#readings.get(consumer) === controller;
    let failures = 0;
    while (reading()) {
      try {
        const events = this.#store.consumerEvents(consumer, this.#store.consumerCursor(consumer), readLimit);
        if (events.length === 0) {
          await this.#changed(controller.signal, consumer);
          continue;
        }
        for (const event of events) {
          if (!reading()) return;
          await this.#track(Promise.resolve().then(() => handle(event)));
          if (!reading()) return;
          this.#store.setConsumerCursor(consumer, Number(event.cursor));
          failures = 0;
        }
      } catch (e) {
        const waitMs = Math.min(firstRetryMs * 2 ** failures, longestRetryMs);
        failures += 1;
        this.#log(`外部消费方 ${consumer} 的事件没能处理，${waitMs / 1000} 秒后再试，${e.message}`);
        await (this.#deps.sleep ?? sleep)(waitMs, controller.signal);
      }
    }
  }

  // An exit can follow a final reply before the consumer reads it. Check both in one synchronous call so the
  // consumer never takes the absence of a process for the absence of its last result.
  suspendedAndDrained(id: SessionId, consumer: string) {
    const s = this.#session(id);
    if (s.process || s.pendingEnds || !s.exitedProcess || s.starting || s.reattach || ending(s)) return false;
    if (this.#store.inputs(id, ['queued', 'delivering', 'current']).length) return false;
    return this.#store.consumerEvents(consumer, this.#store.consumerCursor(consumer), 1).length === 0;
  }

  async get(id: SessionId): Promise<SessionState> {
    return this.#stateOf(this.#session(id));
  }

  // The open sessions whose agent waits on a request or in its terminal, for whoever looks for them again and again among many (see
  // SessionStore.waiting); get tells what each waits on. The set is the one of this moment.
  async waiting(): Promise<Set<SessionId>> {
    return new Set(this.#store.waiting());
  }

  // How each of the sessions ids stands, by its id, for a view that shows hundreds of them and is read every few seconds; one that is gone or
  // whose record cannot be read is left out. It says what get says of each, but reads them all in two statements and nothing of them that it does not say, since the event
  // loop does nothing else meanwhile.
  async standings(ids: SessionId[]): Promise<Map<SessionId, SessionStanding>> {
    const delivered = this.#store.withCurrentInput(ids);
    return new Map(
      this.#store.outlines(ids).map((s) => [
        s.id,
        {
          status: statusOf(s, delivered.has(s.id)),
          ...(s.report && { report: s.report }),
          lastActiveAt: s.lastActiveAt,
        },
      ]),
    );
  }

  // The sessions, the oldest first: those with every label of labels, and open or closed ones only when open says so.
  async list(filter: { labels?: Record<string, string>; open?: boolean } = {}): Promise<SessionState[]> {
    const wanted = Object.entries(filter.labels ?? {});
    const matches = (s: SessionRecord) => {
      const labels = s.spec.labels ?? {};
      if (!wanted.every(([key, value]) => labels[key] === value)) return false;
      return filter.open === undefined || filter.open === (s.closedAt === undefined);
    };
    return this.#store
      .sessions()
      .filter(matches)
      .map((s) => this.#stateOf(s));
  }

  // At most limit events of the sessions ids, the oldest first, merged by when they happened (their seqs): of types, or of every type, and
  // without the retellings, which are copies of events for the external consumers that they are handed to (see retell). before and after
  // are the cursors of events: the page is the events right before before, right after after, or the latest when neither is given; more
  // says whether there are more that way, earlier ones without after and later ones with it. It only reads. The sessions that are gone are
  // left out, since a session goes with its events 7 days after it ended (see tick); none of them there rejects with session_not_found.
  // No ids, both cursors, a cursor that is none, an unknown type or a limit that is not a positive integer reject with invalid_params.
  async events(
    ids: SessionId[],
    options: { types?: SessionEventType[]; before?: Cursor; after?: Cursor; limit: number },
  ): Promise<{ events: SessionEvent[]; more: boolean }> {
    if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id) => typeof id === 'string'))
      throw coded('invalid_params', '要给出会话 ID');
    const types = options.types === undefined ? undefined : checkedTypes(options.types);
    if (options.before !== undefined && options.after !== undefined)
      throw coded('invalid_params', 'before 和 after 只能给一个');
    const before = options.before === undefined ? undefined : checkedCursor(options.before);
    const after = options.after === undefined ? undefined : checkedCursor(options.after);
    const limit = options.limit;
    if (!Number.isInteger(limit) || limit < 1) throw coded('invalid_params', 'limit 要是正整数');
    const present = [...new Set(ids)].filter((id) => this.#store.session(id));
    if (present.length === 0) throw coded('session_not_found', `没有这些会话：${ids.join('、')}`);
    // The page of all the sessions is among the pages of each, and one event past the page tells whether there is more.
    const read = present.flatMap((id) => this.#store.sessionEvents(id, { types, before, after, limit: limit + 1 }));
    read.sort((a, b) => Number(a.cursor) - Number(b.cursor));
    // The page is the events nearest to where the reading starts: the first ones reading on, the last ones reading back.
    const page = after === undefined ? read.slice(-limit) : read.slice(0, limit);
    return { events: page, more: read.length > limit };
  }

  caller(machine: string, process: string): SessionCaller {
    const s = this.#store.sessionByProcess(machine, process);
    if (!s) throw coded('process_not_found', 'Agent 进程已失效');
    return { session: s.id, labels: s.spec.labels ?? {} };
  }
  cursor(machine: string) {
    return this.#store.runtimeCursor(machine);
  }
  paused(machine: string) {
    return this.#paused.has(machine);
  }
  // How machine is paused (see unavailable): why and since when. The plugins tell the owner from it of work that waits on the machine
  // without a session yet, as a topic that starts (see OutageNotices), once it went on for 30 seconds.
  pause(machine: string): { reason: PauseReason; since: number } | undefined {
    const pause = this.#paused.get(machine);
    if (!pause) return undefined;
    return { reason: pause.reason, since: pause.since };
  }

  // What the sessions wait on of their machines, by machine and reason (see MachineWait): an outage of the machine or its runtime once a
  // session in a turn or with inputs waited on it for 30 seconds (see notify), and a journal or a kind of agent that has held the inputs of
  // an open session for 30 seconds, while the session is in a turn or still has inputs (see holdsWork). The consumers of the sessions hear
  // none of it; the plugins tell the owner from this, and take a wait that is no longer listed for one that ended. So an outage of the whole
  // machine stays listed until the machine is back, also when the sessions that waited on it closed meanwhile, as a run of a schedule does
  // when it times out. A journal or an integration stays listed only while it holds work: once the inputs went, as when they were taken
  // back, nothing retries what held them, and the wait ends with them. A journal or an integration that holds the inputs after an outage
  // recovered is a wait of its own, listed like any other: the owner was told that the outage ended.
  machineWaits(): MachineWait[] {
    const waits: MachineWait[] = [];
    const add = (s: SessionRecord, reason: MachineWaitReason, since: number, detail?: string) => {
      const machine = s.spec.agent.machine;
      const agent = s.spec.agent;
      const session = {
        session: s.id,
        labels: s.spec.labels ?? {},
        title: s.spec.title,
        ...('start' in agent && { kind: agent.start.kind }),
      };
      const wait = waits.find((w) => w.machine === machine && w.reason === reason);
      if (!wait) waits.push({ machine, reason, since, ...(detail && { detail }), sessions: [session] });
      else {
        wait.since = Math.min(wait.since, since);
        wait.sessions.push(session);
      }
    };
    for (const machine of new Set([...this.#store.machinesInUse(), ...this.#paused.keys()])) {
      // Only a machine that is out of reach has sessions that closed and still count; those of the others are left unread.
      const paused = this.#paused.has(machine);
      for (const s of this.#store.sessionsOn(machine, { open: !paused })) {
        const open = s.closedAt === undefined;
        if (s.outage?.notified) add(s, s.outage.reason, s.outage.since);
        else if (open && s.stuck && !ownWait(s.stuck, s.journalReason)) {
          // A journal that pauses for a while waits from the pause; the other waits from when they held the inputs.
          const since = (s.stuck === s.journal ? s.journalSince : undefined) ?? s.stuckSince ?? s.lastActiveAt;
          if (this.#holdsWork(s) && this.#waited(since)) add(s, s.stuck, since);
        } else if (open && s.deliveryFailure && this.#waitsForDelivery(s.id) && this.#waited(s.deliveryFailure.since))
          add(s, 'delivery_failed', s.deliveryFailure.since, s.deliveryFailure.detail);
      }
    }
    return waits;
  }
  // Whether session s has work that waits on its machine: it is in a turn, or an input of it is queued, in a delivery or being handled. Only
  // such a session waits on its machine (see notify and machineWaits): the session layer starts an agent and retries a journal only for
  // inputs, so a wait whose inputs went, as when they were taken back, would never end otherwise.
  #holdsWork(s: SessionRecord) {
    return s.inTurn || this.#store.inputs(s.id, ['queued', 'delivering', 'current']).length > 0;
  }
  // Whether an input of session id waits to be given to its agent: queued, as for an agent that has to start, or in a delivery.
  #waitsForDelivery(id: string) {
    return this.#store.inputs(id, ['queued', 'delivering']).length > 0;
  }
  // Whether a wait since then went on for the grace of 30 seconds, counted at the earliest from the start of the control plane, which gives
  // the clients the time to connect again, as after an update.
  #waited(since: number) {
    return this.#now() - Math.max(since, this.#boot) >= graceMs;
  }
  // The machine is paused for reason (see PauseReason): nothing is given to its agents until its client reports it back (see reconnect).
  // message is what the console shows and what an open on the machine rejects with, unavailableMs how long the machine had waited already,
  // which counts for the grace of 30 seconds.
  unavailable(machine: string, reason: PauseReason, message: string, unavailableMs = 0) {
    if (this.#stopped) return;
    this.#loops.get(machine)?.abort();
    this.#loops.delete(machine);
    const current = this.#paused.get(machine);
    // The control plane's own failure to follow the machine says nothing of a fault that its client reported and has not yet said is over
    // (a reconnection of the client says that), which stays the cause.
    if (reason === 'sync_failed' && current && current.reason !== 'sync_failed' && !this.#heads.has(machine)) return;
    // The session layer follows a machine that it could not follow again by itself (see synced), and a reconnection under way goes on from
    // where it was: its head stays. Any other cause ends the reconnection, which the client starts again once it says that it is back.
    if (reason !== 'sync_failed') this.#heads.delete(machine);
    // A cause said again changes nothing else, and the records of the sessions are not written again for it.
    if (current?.reason === reason && current.message === message) return;
    const since = this.#now() - (Number.isFinite(unavailableMs) ? Math.min(graceMs, Math.max(0, unavailableMs)) : 0);
    const earlier = current?.since ?? since;
    this.#paused.set(machine, { reason, message, since: Math.min(earlier, since) });
    if (reason === 'sync_failed') this.#deps.failed?.(machine, message);
    this.#change(() => {
      for (const s of this.#store.sessionsOn(machine, { open: true })) {
        const previous = this.#recentOutage(s);
        s.outage = {
          since: Math.min(s.outage?.since ?? previous?.since ?? this.#now(), since),
          reason,
          message,
          notified: s.outage?.notified ?? previous?.notified ?? (s.stuck === 'machine_offline' ? s.stuck : undefined),
        };
        this.#store.saveSession(s);
      }
    });
    this.#notify(machine);
  }
  // A brief reconnect before the next scheduling interval is not proof of recovery.
  // The link may be back while the first operation on the same runtime still fails.
  #recentOutage(s: SessionRecord) {
    const previous = s.lastOutage;
    delete s.lastOutage;
    return previous && this.#now() - previous.recovered < 10000 ? previous : undefined;
  }
  #notify(machine: string) {
    if (this.#stopped) return;
    clearTimeout(this.#alarms.get(machine));
    let delay = Infinity;
    for (const s of this.#store.sessionsOn(machine, { open: true })) {
      if (s.journal && s.journalSince !== undefined && !s.outage && s.stuck !== s.journal) {
        const left = s.journalSince + graceMs - this.#now();
        if (left > 0) delay = Math.min(delay, left);
        else if (this.#holdsWork(s))
          this.#change(() => {
            this.#stuckOn(s, s.journal!);
            this.#store.saveSession(s);
          });
      }
      const wait = s.outage;
      if ((s.journal && s.stuck === s.journal) || s.stuck === 'kind_unavailable' || !wait || wait.notified) continue;
      const left = Math.max(wait.since, this.#boot) + graceMs - this.#now();
      if (left > 0) {
        delay = Math.min(delay, left);
        continue;
      }
      if (!this.#holdsWork(s)) continue;
      // The wait is the machine's: no consumer of the session hears of it, and the machine waits list it from now on (see machineWaits).
      this.#change(() => {
        wait.notified = wait.reason;
        this.#store.saveSession(s);
      });
    }
    if (Number.isFinite(delay)) this.#alarms.set(machine, setTimeout(() => this.#notify(machine), delay).unref());
  }
  reconnect(machine: string, head: string, ready: () => void) {
    if (this.#stopped) return;
    const target = position(head);
    const previous = this.cursor(machine);
    if (previous) {
      const old = position(previous);
      if (old.stream !== target.stream || old.seq > target.seq) throw Error('runtime stream changed or truncated');
    } else this.#store.setRuntimeCursor(machine, target.stream + ':0');
    // Snapshot changes during replay must not move the recovery boundary or start another reconciliation.
    if (this.#heads.has(machine)) return;
    this.#heads.set(machine, { head, ready });
    this.#follow(machine);
    this.#caughtUp(machine);
  }
  #caughtUp(machine: string) {
    const current = this.#heads.get(machine);
    if (!current || current.recovering || !this.#reached(machine, current.head)) return;
    current.recovering = true;
    this.#track(this.#recover(machine, current)).catch((e) => {
      current.recovering = false;
      // A recovery that keeps failing is tried again at every tick and logged as it begins to fail, as a reading is (see read).
      const already = this.#paused.get(machine)?.reason === 'sync_failed';
      if (this.#heads.get(machine) === current) this.unavailable(machine, 'sync_failed', e.message);
      if (!already) this.#log(e.message);
    });
  }
  // Whether the reader of machine has taken the events up to head: its cursor is at head or past it. It is past it when a recovery that
  // failed is tried again (see synced), as the agents went on meanwhile; a recovery that waited for the cursor to be exactly at head never
  // came then, and the machine stayed paused until its client reconnected.
  #reached(machine: string, head: string) {
    const cursor = this.cursor(machine);
    if (!cursor) return false;
    const at = position(cursor);
    const target = position(head);
    return at.stream === target.stream && at.seq >= target.seq;
  }
  // A read of the events of machine came back. A machine that the session layer could not follow (sync_failed) is followed again: one whose
  // client was reconnecting recovers once the reader caught up (see caughtUp), and one that was running runs on at once, with nothing to
  // reconcile, as its client stayed connected and every request to it got its own answer.
  #synced(machine: string) {
    if (this.#paused.get(machine)?.reason !== 'sync_failed') return;
    if (this.#heads.has(machine)) return this.#caughtUp(machine);
    this.#resume(machine);
    this.#deps.resumed?.(machine);
  }
  async #recover(machine: string, current: { head: string; ready: () => void }) {
    for (const row of this.#store.openings(machine)) {
      const operation = String(row.operation);
      if (this.#opening.has(operation)) continue;
      for (const key of [operation, operation + '/fresh']) {
        if (this.#heads.get(machine) !== current || this.#stopped) return;
        await this.#deps.runtime(machine).cancel(key);
      }
      if (this.#stopped || this.#heads.get(machine) !== current) return;
      this.#store.opened(operation);
    }
    for (const { id } of this.#store.sessionsOn(machine, { open: true })) {
      if (this.#stopped || this.#heads.get(machine) !== current) return;
      // The session can have ended while the ones before it were recovered.
      const s = this.#store.session(id);
      if (!s || ending(s)) continue;
      // The inbox asks again for a takeover once the machine is resumed (see reattach); the agent may still take a while to be back.
      if (s.operation && !s.process && !s.reattach) await this.#startAgain(s);
      if (this.#heads.get(machine) !== current || this.#stopped) return;
      const deliveries = new Set(this.#store.inputs(s.id, ['delivering']).map((input) => input.delivery!));
      for (const delivery of s.journal ? [] : deliveries) {
        const now = this.#session(s.id);
        if (ending(now)) break;
        await this.#deliver(now, delivery);
        if (this.#heads.get(machine) !== current || this.#stopped) return;
      }
      if (this.#heads.get(machine) !== current || this.#stopped) return;
    }
    if (this.#heads.get(machine) !== current || this.#stopped) return;
    this.#resume(machine);
    current.ready();
  }
  // Machine is no longer paused: what its pause left on the sessions goes, and the sessions get their inputs and close what they close.
  #resume(machine: string) {
    this.#heads.delete(machine);
    clearTimeout(this.#alarms.get(machine));
    this.#paused.delete(machine);
    // The records that the outage left something on are written again, all in one transaction, and the others stay as they are. Each commit
    // waits for the disk on the only thread of the control plane, and a machine keeps the sessions that ended in the last week: writing every
    // one of them on its own held the control plane up for seconds whenever the machine's client came back.
    const open: string[] = [];
    const closing: string[] = [];
    this.#store.tx(() => {
      for (const s of this.#store.sessionsOn(machine)) {
        if (s.outage || s.stuck === 'machine_offline' || s.journal) {
          if (s.outage) s.lastOutage = { since: s.outage.since, notified: s.outage.notified, recovered: this.#now() };
          delete s.outage;
          if (s.stuck === 'machine_offline') delete s.stuck;
          if (s.journal) s.retryJournal = { at: 0, delay: 0 };
          this.#store.saveSession(s);
        }
        if (s.reattach) {
          s.reattach.since = this.#now();
          this.#store.saveSession(s);
        }
        if (s.closedAt === undefined) open.push(s.id);
        else if (s.closing && s.process) closing.push(s.id);
      }
    });
    for (const id of open) this.#schedule(id);
    for (const id of closing) this.#track(enqueue(this.#queues, id, () => this.#closeProcess(id)));
  }
  // Every 10 seconds (see server.ts): reads again the stream of every machine in use whose reading stopped, as on an error; gives the agents
  // the inputs that wait, as for a machine that was offline, and starts again at its time an agent that could not be started (see
  // startFailed); takes over again the agents that a restart of their runtime ended (see reattach); closes the agents that sat idle for the
  // idleExitAfter of their session (see suspend); closes the processes that closed sessions still hold; and removes the sessions that closed
  // more than 7 days ago, with their events. Never rejects.
  async tick() {
    if (this.#stopped) return;
    for (const machine of this.#paused.keys()) this.#notify(machine);
    this.#cancelOpenings();
    for (const machine of new Set([...this.#store.machinesInUse(), ...this.#paused.keys()])) this.#follow(machine);
    for (const s of this.#store.sessions()) {
      // Deliveries that failed end once no input waits for one, which a failed delivery ending its inputs does not tell by itself.
      if (s.deliveryFailure && (s.closedAt !== undefined || !this.#waitsForDelivery(s.id)))
        this.#deliveryFailureOver(s.id, '没有在等投递的输入了，不再记投递失败');
      if (this.#paused.has(s.spec.agent.machine)) continue;
      if (s.closedAt === undefined) {
        if (ending(s)) continue;
        // A close of an idle agent that a stop cut short is done again before the inputs that wait, which it holds back.
        if (s.suspending || this.#idleTooLong(s)) this.#track(enqueue(this.#queues, s.id, () => this.#suspend(s.id)));
        // A close for a renew that a stop cut short is done again, as the close of an idle agent is.
        else if (s.renewing) this.#track(enqueue(this.#queues, s.id, () => this.#replace(s.id)));
        else if (s.journal || s.renew || s.reattach || this.#store.inputs(s.id, ['queued', 'delivering']).length)
          this.#schedule(s.id);
      } else if (s.closing && s.process) {
        this.#track(enqueue(this.#queues, s.id, () => this.#closeProcess(s.id)));
      }
    }
    try {
      const before = this.#now() - retentionMs;
      this.#store.tx(() => {
        for (const id of this.#store.closedBefore(before)) this.#store.deleteSession(id);
      });
    } catch (e) {
      this.#log(`清理结束的会话出错，${e.message}`, 'error');
    }
  }

  // Whether the agent of open session s has sat idle for the idleExitAfter of the session: it runs, has no turn under way, no request, is
  // not stuck, nothing waits for it, and it is not to be replaced (see renew).
  #idleTooLong(s: SessionRecord) {
    const after = s.spec.idleExitAfter;
    if (after === undefined || !s.process || s.starting || s.inTurn || s.requests.length || s.stuck) return false;
    if (s.renew || s.renewing) return false;
    if (this.#store.inputs(s.id, ['queued', 'delivering', 'current']).length) return false;
    return this.#now() - s.lastActiveAt >= after;
  }

  // Closes the agent of session id, in its queue, once it has sat idle too long, or again when a stop or a failure cut the close short. The
  // exit that the runtime then reports makes the session suspended (see apply); until then no input goes to the agent. A runtime that does
  // not close it, as when the machine is offline, leaves it to the next tick; an input that comes meanwhile goes to the agent as before.
  async #suspend(id: string) {
    const s = this.#store.session(id);
    if (!s || s.closedAt !== undefined || !s.process) return;
    if (!s.suspending && !this.#idleTooLong(s)) return;
    this.#update(id, (x) => {
      x.suspending = true;
    });
    try {
      await this.#deps.runtime(s.spec.agent.machine).close(s.process);
      this.#suspendFailures.delete(id);
    } catch (e) {
      if (e.code === 'process_not_found') {
        this.#change(() => {
          const gone = this.#session(id);
          this.#lose(gone, 'exited');
          this.#emit(gone, { type: 'suspended' });
          this.#store.saveSession(gone);
        });
        // An input that came while the agent was being closed starts it again.
        this.#schedule(id);
        return;
      }
      this.#update(id, (x) => {
        delete x.suspending;
      });
      if (this.#suspendFailures.has(id)) return;
      this.#suspendFailures.add(id);
      this.#log(`会话 ${id.slice(0, 8)} 没能关掉空闲的 Agent，下一次 tick 再试，${e.message}`);
    }
  }

  #log(line: string, level: 'info' | 'error' = 'error') {
    this.#deps.log?.(line, level);
  }

  #session(id: string) {
    const s = this.#store.session(id);
    if (!s) throw coded('session_not_found', `没有这个会话：${id}`);
    return s;
  }

  #stateOf(s: SessionRecord): SessionState {
    const current = this.#store.inputs(s.id, ['current']);
    const queued = this.#store.inputs(s.id, ['queued', 'delivering']);
    const replyTo: Record<string, Consumer> = {};
    for (const input of [...current, ...queued]) {
      if (input.replyTo) replyTo[input.id] = input.replyTo;
    }
    const answering = s.requests
      .filter((r) => s.answered?.includes(r.id) || this.#answering.has(answerKey(s.id, r)))
      .map(({ id, openedAt }) => ({ id, ...(openedAt !== undefined && { openedAt }) }));
    return {
      session: s.id,
      ...(s.repliesIncomplete && { repliesIncomplete: true as const }),
      spec: s.spec,
      ...(s.journalReason && { journalReason: s.journalReason }),
      status: statusOf(s, current.length > 0),
      current: current.map((input) => input.id),
      queued: queued.map((input) => input.id),
      ...(s.inTurn && { turn: { ...(s.parent && { continues: s.parent }) } }),
      replyTo,
      requests: unanswered(s).filter((r) => !this.#answering.has(answerKey(s.id, r))),
      ...(answering.length && { answering }),
      ...(s.stuck === 'terminal' && s.stuckSince !== undefined && { terminalSince: s.stuckSince }),
      ...((s.outage?.notified || s.stuck || s.journal) &&
        s.closedAt === undefined && { stuck: s.outage?.notified ? s.outage.reason : (s.stuck ?? s.journal) }),
      ...(s.report && { report: s.report }),
      consumers: [
        ...this.#store.subscriptions(s.id).map(({ consumer, types }) => ({ consumer: { external: consumer }, types })),
        ...this.#store.subscriberSessions(s.id),
      ],
      ...(s.conversation && { conversation: s.conversation }),
      createdAt: s.createdAt,
      lastActiveAt: s.lastActiveAt,
    };
  }

  #track<T>(work: Promise<T>) {
    this.#pending.add(work);
    work.finally(() => this.#pending.delete(work)).catch(() => {});
    return work;
  }

  // Runs the inbox of session id in its queue (see pump).
  #schedule(id: string) {
    const work = enqueue(this.#queues, id, () => this.#pump(id)).catch((e) =>
      this.#log(`会话 ${id.slice(0, 8)} 交输入出错，${e.message}`),
    );
    this.#track(work);
  }

  // Runs change in one transaction, and once it is on disk lets the consumers' streams look for new events and runs the inboxes of the
  // consumer sessions that it handed something to.
  #change<T>(change: () => T): T {
    let result: T;
    try {
      result = this.#store.tx(change);
    } catch (e) {
      // What a change that rolled back handed to consumers is not on disk, and nothing is to run for it.
      this.#handedTo.clear();
      throw e;
    }
    const handedTo = [...this.#handedTo];
    this.#handedTo.clear();
    this.#wake(this.#store.takeReaders());
    for (const consumer of handedTo) this.#schedule(consumer);
    return result;
  }

  // Records event of session s, and hands it to the consumers of the inputs that it is an outcome of and to the sessions that subscribed to it.
  #emit(s: SessionRecord, event: SessionEventBody) {
    const seq = this.#store.append(s.id, this.#now(), event);
    this.#handOn(s, event, seq);
    return seq;
  }

  // Hands event, the one with seq seq of session s, to its consumers as an outcome (see consumersOf), and to each session that subscribed to
  // its type, once also when it is a consumer of the event as well: an external consumer reads it in its stream, a session gets it as an
  // input (see handoffText). Every outcome goes this way, so an outcome that the session layer adds reaches the consumers as well. A session
  // that only subscribed gets the end of a turn only when the turn has a final reply: an end without one, a cancel or an end that cannot be
  // confirmed tells only the consumers of the inputs of the turn what came of them, so that the consumer that subscribed does not spend a
  // turn on each turn that said nothing. A consumer session that ended gets nothing. (External consumers read the events that they
  // subscribed to from the session's own events, see SessionStore.consumerEvents.)
  #handOn(s: SessionRecord, event: SessionEventBody, seq: number) {
    const recipients = this.#consumersOf(s, event, this.#concerned(s, event));
    for (const { consumer, types } of this.#store.subscriberSessions(s.id, seq)) {
      if (concludes(event) && types.includes(event.type)) addRecipient(recipients, consumer);
    }
    this.#handToRecipients(s, event, seq, recipients);
  }

  #handToRecipients(s: SessionRecord, event: SessionEventBody, seq: number, recipients: Recipient[]) {
    for (const { consumer, inputs } of recipients) {
      if ('external' in consumer) this.#store.addReply(consumer.external, seq, s.id, inputs);
      else this.#handToSession(s, event, seq, consumer);
    }
  }

  // The consumers of event of session s as the outcome of inputs, each once, with the inputs of its own that it knows it by (see
  // addRecipient): the consumer that each input names, and the default consumer of s (see open) for the inputs that name none and for the
  // end of a turn that took no input. The default consumer receives both final replies and terminal errors.
  // An event whose inputs all name other consumers is none of its business.
  #consumersOf(s: SessionRecord, event: SessionEventBody, inputs: InputRecord[]) {
    const recipients: Recipient[] = [];
    let unnamed = event.type === 'turn.ended' && inputs.length === 0;
    for (const input of inputs) {
      if (input.replyTo) addRecipient(recipients, input.replyTo, input.id);
      else unnamed = true;
    }
    if (unnamed && s.defaultConsumer && concludes(event, true)) addRecipient(recipients, s.defaultConsumer);
    return recipients;
  }

  // The inputs of session s that event is an outcome of: those that it lists for the end of a turn or a failure, and every input without an
  // outcome for what keeps them all waiting; none for the other events. A reply is the outcome of no input (see the reply event), and the
  // end of a continuation is the outcome of the inputs that went into it only: the report of background work goes to the default consumer
  // of the session (see consumersOf).
  #concerned(s: SessionRecord, event: SessionEventBody): InputRecord[] {
    switch (event.type) {
      case 'turn.ended':
      case 'failed':
        return event.inputs.map((id) => this.#store.input(s.id, id)).filter((input) => input !== undefined);
      case 'stuck':
      case 'request.opened':
        return this.#store.inputs(s.id, ['queued', 'delivering', 'current']);
      default:
        return [];
    }
  }

  // Puts event of session s into the inbox of the consumer session, as an input of its own; briefly for a brief consumer (see handoffText).
  // The end of a turn carries the text of its final reply. Its id is made from the event, so that it is put there once, and says nothing to
  // the layers above.
  #handToSession(
    s: SessionRecord,
    event: SessionEventBody,
    seq: number,
    { session: consumer, brief }: SessionConsumer,
  ) {
    const final = event.type === 'turn.ended' && event.final ? this.#finalReply(s.id, event.final) : undefined;
    const error = event.type === 'turn.ended' ? event.error : undefined;
    const retryHint = error && this.#deps.retryHint?.(s.id);
    const input = handoffInput({ title: s.spec.title, id: s.id }, event, { brief: brief === true, final, retryHint });
    if (!input) return;
    const target = this.#store.session(consumer);
    if (!target || ending(target)) {
      this.#log(`会话 ${s.id.slice(0, 8)} 的 ${event.type} 没有交给会话 ${consumer.slice(0, 8)}：它已经结束`, 'info');
      return;
    }
    const id = error?.id ?? `handoff:${s.id}:${seq}`;
    if (this.#store.input(consumer, id)) return;
    const now = this.#now();
    this.#addInput(target, {
      session: consumer,
      id,
      ...input,
      state: 'queued',
      at: now,
    });
    target.lastActiveAt = now;
    this.#store.saveSession(target);
    this.#handedTo.add(consumer);
  }

  // Adds input to the inbox of session s, within a change; the caller saves s. An input that comes while s waits (see StuckReason), or on
  // requests that are open, tells its consumers what keeps it waiting at once (see retell), so that the input does not wait unseen behind a
  // wait that was told before it came. A new input also tries again at once a start that failed (see startFailed), so that someone who
  // writes does not wait out the time before the next try.
  //
  // Every input that the session takes comes this way, and the session records it with its text as an input event, which nobody is handed
  // (see the input event): the inbox keeps the text only while the input waits (see settle), and the event keeps it for whoever reads what
  // the session was given, until the session goes.
  #addInput(s: SessionRecord, input: InputRecord & { text: string }) {
    // An integration that held no work since the inputs that it held went (see holdsWork) holds this input from now: it waits the grace of
    // 30 seconds before the machine waits list it, as any wait does, not from when the integration first held an input.
    if (s.stuck === 'kind_unavailable' && !this.#holdsWork(s)) s.stuckSince = this.#now();
    this.#store.addInput(input);
    this.#emit(s, { type: 'input', input: input.id, text: this.#textsNow(s, [input])[0] });
    if (s.journal) s.retryJournal = { at: 0, delay: 0 };
    delete s.startRetryAt;
    const waits: { seq: number; event: SessionEventBody }[] = [];
    // Only a wait of the session's own agent was told; what the session waits on of its machine is told to nobody here.
    if (s.stuck && ownWait(s.stuck, s.journalReason)) {
      const stuck = this.#store
        .latestOfType(s.id, 'stuck')
        .find(({ event }) => event.type === 'stuck' && event.reason === s.stuck);
      if (stuck) waits.push(stuck);
    }
    const requests = unanswered(s);
    if (requests.length) {
      const opened = this.#store.latestOfType(s.id, 'request.opened');
      for (const request of requests) {
        const told = opened.find(({ event }) => event.type === 'request.opened' && event.request.id === request.id);
        if (told) waits.push(told);
      }
    }
    for (const { seq, event } of waits.sort((a, b) => a.seq - b.seq)) this.#retell(s, event, seq, input);
  }

  // Hands event, the one with seq seq of session s, which told the inputs that were there what keeps them waiting, to the consumers of input,
  // which came later, within a change. A consumer session gets it as the input that the event made for it (see handToSession), which it
  // gets once whenever it comes. An external consumer reads its events in the order of their seqs and may have read past seq already, as
  // one that reads other sessions too does, so it is handed a retelling of the event, the same event under a new seq after everything it
  // read (see SessionStore.retell); one that has the event or a retelling of it already gets nothing more. The subscribers of s do not read
  // retellings, so they hear nothing twice.
  #retell(s: SessionRecord, event: SessionEventBody, seq: number, input: InputRecord) {
    this.#retellTo(s, event, seq, this.#consumersOf(s, event, [input]));
  }

  #retellTo(s: SessionRecord, event: SessionEventBody, seq: number, recipients: Recipient[]) {
    let retelling: number | undefined;
    for (const { consumer, inputs } of recipients) {
      if ('session' in consumer) {
        this.#handToSession(s, event, seq, consumer);
        continue;
      }
      if (this.#store.heard(consumer.external, s.id, seq)) continue;
      retelling ??= this.#store.retell(seq, event);
      this.#store.addReply(consumer.external, retelling, s.id, inputs);
    }
  }

  // Wakes what waits for a change: every wait without a consumer, and the readings of readers, the external consumers that the change may
  // have given something new to read (see SessionStore.takeReaders), or of every consumer when it names none. Each reading that wakes runs
  // its query; waking all of them after every change cost hundreds of queries for each event of an agent, and a machine that came back with
  // the events of its time away held the control plane up for seconds.
  #wake(readers?: string[]) {
    const woken = [...this.#waiters];
    for (const consumer of readers ?? [...this.#readers.keys()]) woken.push(...(this.#readers.get(consumer) ?? []));
    for (const wake of woken) wake();
  }

  // Resolves at the next change, or, for the reading of consumer, at the next change that may give it something new to read (see wake); or
  // when signal aborts or the Sessions stop.
  #changed(signal: AbortSignal | undefined, consumer?: string) {
    return new Promise<void>((resolve) => {
      if (signal?.aborted || this.#stopped) return resolve();
      const waits = consumer === undefined ? this.#waiters : (this.#readers.get(consumer) ?? new Set<() => void>());
      if (consumer !== undefined) this.#readers.set(consumer, waits);
      const wake = () => {
        waits.delete(wake);
        if (consumer !== undefined && waits.size === 0 && this.#readers.get(consumer) === waits)
          this.#readers.delete(consumer);
        signal?.removeEventListener('abort', wake);
        resolve();
      };
      waits.add(wake);
      signal?.addEventListener('abort', wake);
    });
  }

  // Reads the stream of the runtime of machine, unless it is read already.
  // Reads the events of machine unless it is paused for its client, which says when it is back (see reconnect): a machine that the session
  // layer could not follow (sync_failed) is read again.
  #follow(machine: string) {
    const pause = this.#paused.get(machine);
    const waiting = pause && pause.reason !== 'sync_failed' && !this.#heads.has(machine);
    if (waiting || this.#stopped || this.#loops.has(machine)) return;
    const controller = new AbortController();
    this.#loops.set(machine, controller);
    void this.#read(machine, controller.signal);
  }

  // Reads the stream of the runtime of machine from the cursor taken last, until signal aborts. A reading that stops otherwise, as when the
  // stream fails or an event cannot be taken, is logged and left to the next tick, which reads again from the cursor (see tick).
  async #read(machine: string, signal: AbortSignal) {
    try {
      const runtime = this.#deps.runtime(machine);
      for await (const event of runtime.events(this.#store.runtimeCursor(machine), {
        signal,
        checkpoint: (previous) => {
          if (previous !== this.cursor(machine)) throw Error('runtime predecessor mismatch');
          this.#synced(machine);
        },
      })) {
        if (signal.aborted) return;
        this.#take(machine, event);
        this.#caughtUp(machine);
      }
    } catch (e) {
      if (signal.aborted) return;
      // A reading that keeps failing is logged as it begins to, not at every tick that reads again.
      const already = this.#paused.get(machine)?.reason === 'sync_failed';
      this.unavailable(machine, 'sync_failed', e.message);
      if (!already) this.#log(`读取机器 ${machine} 的运行时事件出错，下一次 tick 重新读，${e.message}`);
    } finally {
      if (this.#loops.get(machine)?.signal === signal) this.#loops.delete(machine);
    }
  }

  // Takes event of the runtime of machine: changes the session of its process, together with the cursor of the stream, and then gives the
  // agent what waits for it when the event may have freed it.
  #take(machine: string, event: RuntimeEvent) {
    // The store adds process and cursor outside the size-limited body. Never let a shortened
    // operation ID enter the early-event index, or match a prefix against a live reference.
    if (event.metadataTruncated) {
      const { process, at, cursor } = event;
      switch (event.type) {
        case 'exited':
          event = { process, at, cursor, type: 'exited' };
          break;
        case 'reply':
          // The text remains visible to subscribers without linking it to a truncated delivery ID.
          event = { ...event, deliveries: [] };
          break;
        case 'stuck':
        case 'journal':
          // These handlers only consume display text or a status, never body identifiers.
          break;
        case 'started':
        case 'resume':
        case 'turn.started':
        case 'turn.ended':
        case 'tool':
        case 'request.opened':
        case 'request.closed':
          event = { process, at, cursor, type: 'journal', status: 'gap', reason: 'metadata_truncated' };
          break;
        default:
          event satisfies never;
      }
    }
    const pump = this.#change(() => {
      const next = position(event.cursor),
        last = this.cursor(machine);
      const previous = last ? position(last) : { stream: next.stream, seq: 0 };
      if (next.stream !== previous.stream) throw Error('runtime stream changed');
      if (next.seq <= previous.seq) return;
      if (next.seq !== previous.seq + 1) throw Error('runtime stream gap');
      this.#store.setRuntimeCursor(machine, event.cursor);
      const s = this.#store.sessionByProcess(machine, event.process);
      if (!s) {
        this.#store.keep(machine, event);
        return undefined;
      }
      return this.#apply(s, event) ? s.id : undefined;
    });
    if (pump) this.#schedule(pump);
  }

  #applyKept(s: SessionRecord) {
    const kept = this.#store.take(s.spec.agent.machine, s.process!);
    for (const event of kept) this.#apply(s, event);
  }

  // Changes session s by event of its process and records it; returns whether the agent may be free for what waits. A closed session takes
  // only the exit of its process, which it held until then.
  #apply(s: SessionRecord, event: RuntimeEvent): boolean {
    if (s.closedAt !== undefined) {
      if (event.type !== 'exited') return false;
      delete s.process;
      s.closing = false;
      this.#store.saveSession(s);
      return false;
    }
    s.lastActiveAt = this.#now();
    let mayBeFree = false;
    switch (event.type) {
      case 'started':
        // The start asked to go on with a conversation; the runtime says whether the agent did.
        if (s.resuming !== undefined) {
          if (event.resume === s.resuming) s.conversation = s.resuming;
          else this.#resumeFailed(s, s.resuming);
          delete s.resuming;
        }
        break;
      case 'resume':
        s.conversation = event.resume;
        break;
      case 'journal': {
        if (event.status === 'gap' && event.recovery === 'new_binding') {
          this.#emit(s, { type: 'journal.rebound', reason: event.reason });
          break;
        }
        if (event.recovery === 'unreadable')
          this.#emit(s, { type: 'journal.rebound', reason: event.reason, unreadable: true });
        if (event.status === 'resumed') {
          if (s.stuck === s.journal) delete s.stuck;
          delete s.journal;
          delete s.retryJournal;
          delete s.journalReason;
          delete s.journalSince;
          delete s.lastOutage;
          mayBeFree = true;
        } else {
          const temporary =
            event.status === 'paused' &&
            (event.recovery === 'retry' ||
              (!event.recovery &&
                ['not_sampled', 'writer_conflict', 'continuity_unverified', 'waiting_for_idle'].includes(
                  event.reason,
                )));
          if (
            (s.journalSince !== undefined) !== temporary ||
            s.journalReason !== event.reason ||
            s.journal !== (event.status === 'gap' ? 'journal_gap' : 'journal_paused')
          ) {
            s.journal = event.status === 'gap' ? 'journal_gap' : 'journal_paused';
            s.journalReason = event.reason;
            if (temporary) s.journalSince ??= this.#now();
            else delete s.journalSince;
            s.retryJournal = { at: 0, delay: 0 };
            mayBeFree = true;
          }
        }
        break;
      }
      case 'turn.started': {
        s.parent = event.continuesTurnId;
        // The machine lists every input that the turn took as it started, the one that started it first.
        const inputs = (event.deliveries ?? []).flatMap((d) =>
          this.#moveDelivery(s.id, d, ['delivering', 'current'], 'current'),
        );
        s.inTurn = true;
        delete s.interrupt;
        const afterPendingInterrupt = s.pendingEnds?.some(({ event }) => !event.superseded);
        for (const { event } of s.pendingEnds ?? []) event.superseded = true;
        delete s.replies;
        delete s.turnInterrupted;
        if (s.stuck === 'terminal') delete s.stuck;
        this.#emit(s, {
          type: 'turn.started',
          ...(afterPendingInterrupt && { afterPendingInterrupt: true as const }),
          inputs,
          ...(event.turnId && { turnId: event.turnId }),
          ...(s.parent && { continuesTurnId: s.parent }),
        });
        break;
      }
      case 'reply': {
        const deliveries = event.deliveries ?? [];
        for (const d of deliveries) this.#moveDelivery(s.id, d, ['delivering'], 'current');
        const phase = event.phase ?? 'progress';
        const progress = phase === 'progress' ? (s.replies?.length ?? 0) + 1 : undefined;
        const reply: SessionEventBody = {
          type: 'reply',
          text: event.text,
          phase,
          ...(progress && { progress }),
          ...(s.parent && { continuesTurnId: s.parent }),
          ...((event.truncated || event.displayTruncated || event.sourceTruncated) && { truncated: true as const }),
        };
        const seq = this.#emit(s, reply);
        // The end of the turn names its final reply by the source of the segment.
        if (!event.metadataTruncated && s.inTurn && event.sourceId)
          (s.replies ??= []).push({
            source: event.text.trim() ? JSON.stringify(event.sourceId) : undefined,
            seq,
            progress,
          });
        break;
      }
      case 'tool': {
        const { process, at, cursor, ...tool } = event;
        this.#emit(s, tool);
        break;
      }
      case 'request.opened': {
        // A replay can open two generations of the same request in a single millisecond. Use the last
        // persisted opening as a lower bound even after the process, or the control plane, has restarted.
        const [last] = this.#store.sessionEvents(s.id, { types: ['request.opened'], limit: 1 });
        const previous = last?.type === 'request.opened' ? last.request.openedAt : undefined;
        const now = this.#now();
        const openedAt = previous === undefined ? now : Math.max(now, previous + 1);
        const request: WaitingRequest = { ...event.request, openedAt };
        requestGone(s, request.id);
        s.requests = [...s.requests, request];
        if (s.stuck === 'terminal') delete s.stuck;
        this.#emit(s, { type: 'request.opened', request });
        break;
      }
      case 'request.closed':
        this.#emit(
          s,
          closedRequest(s.requests.find((r) => r.id === event.request) ?? { id: event.request }, event.how),
        );
        requestGone(s, event.request);
        mayBeFree = true;
        break;
      case 'stuck':
        if (s.stuck !== 'terminal') s.stuckSince = this.#now();
        s.stuck = 'terminal';
        this.#emit(s, { type: 'stuck', reason: 'terminal' });
        break;
      case 'turn.ended': {
        // The inputs of the turn: those that started it, and those that went into it while it was under way.
        const deliveries = [...(event.input === undefined ? [] : [event.input]), ...(event.joined ?? [])];
        const reason = event.reason ?? 'completed';
        const final =
          reason === 'completed' && event.final
            ? s.replies?.find((r) => r.source === JSON.stringify(event.final))
            : undefined;
        // The confirmation that a progress segment was the final reply is only for the readers of the session's own events, who read the
        // segment as progress when it came (see concerned).
        if (final?.progress)
          this.#emit(s, {
            type: 'reply.confirmed',
            progress: final.progress,
            ...(s.parent && { continuesTurnId: s.parent }),
          });
        const inputs = deliveries.flatMap((delivery) =>
          this.#moveDelivery(s.id, delivery, ['delivering', 'current'], 'done'),
        );
        // Preserve each input's outcome, but reuse the notification ID until the error changes or a turn recovers.
        const error = reason === 'completed' && !s.turnInterrupted && !event.final && event.error;
        if (!error) delete s.lastTurnError;
        else if (error.message !== s.lastTurnError?.message || error.category !== s.lastTurnError.category)
          s.lastTurnError = { ...error, id: `turn-error:${uuid()}` };
        const end: Extract<SessionEventBody, { type: 'turn.ended' }> = {
          type: 'turn.ended',
          inputs,
          reason,
          ...(s.lastTurnError && { error: s.lastTurnError }),
          ...(event.turnId && { turnId: event.turnId }),
          ...(event.continuesTurnId && { continuesTurnId: event.continuesTurnId }),
          ...(event.backgroundPending !== undefined && { backgroundPending: event.backgroundPending }),
          ...(final && { final: String(final.seq) }),
          replied: Boolean(final),
          interrupted: s.turnInterrupted === true || event.reason === 'unconfirmed',
          ...(event.reason === 'unconfirmed' && { unconfirmed: true as const }),
        };
        // The runtime cursor, finished inputs and outcome are committed
        // together. Only publishing the ambiguous failure waits for Esc.
        if (end.error && s.interrupt) (s.pendingEnds ??= []).push({ token: s.interrupt, event: end });
        else this.#emit(s, end);
        delete s.interrupt;
        delete s.parent;
        s.inTurn = false;
        delete s.replies;
        delete s.turnInterrupted;
        if (s.stuck === 'terminal') delete s.stuck;
        // The answer to the handoff is the final reply of a turn that the agent started for it. A continuation that settles the handoff,
        // which went in just as the continuation started, reports background work, which the new context must not take for the handoff.
        if (s.renew?.handoff && inputs.includes(s.renew.handoff))
          this.#carry(s, final && !event.continuesTurnId ? this.#store.replyText(s.id, final.seq) : undefined);
        mayBeFree = true;
        break;
      }
      case 'exited': {
        if (s.drainUntil !== undefined) {
          delete s.process;
          delete s.drainUntil;
          if (!s.pendingEnds) this.#closeRecord(s, s.closeReason!);
          break;
        }
        const suspending = s.suspending;
        this.#gone(s, event);
        if (suspending) this.#emit(s, { type: 'suspended' });
        mayBeFree = true;
        break;
      }
      default:
        event satisfies never;
    }
    this.#store.saveSession(s);
    return mayBeFree;
  }

  // The process of session s is gone, as exited says when the runtime reported it, within a change. The session layer does not start an agent
  // that it took over, so the session ends with it, once no delivery needs reconciliation any more: closing must not overwrite the result
  // of a delivery that reached the agent. But when the runtime restarted under the agent and may bring it back, the session waits for it
  // (see reattach).
  #gone(s: SessionRecord, exited: { deliveries?: string[]; restored?: AgentRef } = {}) {
    this.#lose(s, 'exited', exited.deliveries);
    if (!adopted(s)) return;
    if (exited.restored) s.reattach = { agent: exited.restored, since: this.#now() };
    else if (!s.pendingEnds && !this.#store.inputs(s.id, ['delivering']).length)
      this.#closeRecord(s, s.closeReason ?? 'exited');
  }

  // The process of session s is gone: the requests of its agent close (see withdrawRequests), the inputs of its turn fail with reason, and
  // the session waits without a process for the next input, which starts the agent again (see pump). A renew that waited for the agent is
  // done with it, unless its handoff still waits to go to the agent on its present conversation, which then starts again for it.
  #lose(s: SessionRecord, reason: 'exited', deliveries?: string[]) {
    this.#withdrawRequests(s);
    // An exit can precede the delivery acknowledgement. Settle listed deliveries immediately.
    // Other in-flight deliveries await their response or reconciliation with this same process.
    if (s.process) s.exitedProcess = s.process;
    const ended = new Set(deliveries);
    const inputs = this.#store
      .inputs(s.id, ['current', 'delivering'])
      .filter((input) => input.state === 'current' || (input.delivery !== undefined && ended.has(input.delivery)));
    this.#fail(s, inputs, reason);
    if (s.stuck === s.journal) delete s.stuck;
    delete s.journal;
    delete s.retryJournal;
    delete s.journalReason;
    delete s.journalSince;
    delete s.parent;
    delete s.process;
    delete s.suspending;
    delete s.renewing;
    s.inTurn = false;
    delete s.replies;
    delete s.interrupt;
    delete s.turnInterrupted;
    if (s.stuck === 'terminal') delete s.stuck;
    if (s.renew && (s.renew.now || !this.#handoffWaits(s))) this.#renewed(s);
  }

  // The process of session s goes, within a change: every request that its agent waited on closes as withdrawn, before anything else of the
  // change, since nobody can answer it any more and whoever shows it as waiting must hear that it ended.
  #withdrawRequests(s: SessionRecord) {
    for (const request of s.requests) this.#emit(s, closedRequest(request, 'withdrawn'));
    s.requests = [];
    delete s.answered;
  }

  // Whether the handoff of the renew of session s has yet to go to the agent.
  #handoffWaits(s: SessionRecord) {
    const handoff = s.renew?.handoff && this.#store.input(s.id, s.renew.handoff);
    return Boolean(handoff && (handoff.state === 'queued' || handoff.state === 'delivering'));
  }

  // The handoff turn of the renew of session s ended, within a change: what the agent replied in it goes to the new agent before anything
  // else, and the agent is replaced now that its turn ended (see pump).
  #carry(s: SessionRecord, reply?: string) {
    const id = `renewed:${s.renew!.handoff}`;
    // The id of what is carried is the handoff's, so that it is carried once; an input that took that id before keeps it.
    if (reply && !this.#store.input(s.id, id)) {
      const text = renewedText({ title: s.spec.title, id: s.id }, [reply]);
      this.#addInput(s, { session: s.id, id, text, state: 'queued', ahead: true, at: this.#now() });
      s.renew = { carriedInput: id };
      return;
    }
    s.renew = {};
  }

  // The renew of session s is done, within a change, once its agent is gone: a handoff that has not reached the agent fails as exited, since
  // the conversation that it was for is over, and the next start is on a new conversation. The consumers hear that it finished, and whether
  // the new agent gets what the old one handed over, before anything goes to the new agent.
  #renewed(s: SessionRecord) {
    if (this.#handoffWaits(s)) this.#fail(s, [this.#store.input(s.id, s.renew!.handoff!)!], 'exited');
    const carried = s.renew?.carriedInput !== undefined;
    delete s.conversation;
    delete s.renew;
    delete s.renewing;
    this.#emit(s, { type: 'renewed', carried });
  }

  // Moves the inputs of session that went in runtime input delivery and are in one of from to state to, and returns their ids.
  #moveDelivery(session: string, delivery: string, from: InputState[], to: 'current' | 'done' | 'failed') {
    const inputs = this.#store.inputsOfDelivery(session, delivery).filter((input) => from.includes(input.state));
    this.#settle(inputs, to);
    return inputs.map((input) => input.id);
  }

  // Puts inputs in state, without their text, which only waiting inputs keep.
  #settle(inputs: InputRecord[], state: 'current' | 'done' | 'failed') {
    for (const input of inputs) {
      delete input.text;
      delete input.full;
      input.state = state;
      this.#store.saveInput(input);
    }
  }

  // The inbox of session id, in its queue: asks again about what is on its way to the agent, replaces the agent for a renew at its turn
  // boundary, starts the agent again when its process is gone, and gives the agent the inputs that wait at once, also while it works on a
  // turn, together as far as maxTurnChars lets them; the handoff of a renew goes in a turn of its own, and a command on its own. Bridge keeps
  // no queue of its own in front of the agent: the agent's own queue orders what it gets while it works. On 2026-12-22 two replies relayed
  // to an agent that never stopped between turns waited here for a turn end that never came, and the owner's message behind them waited too.
  // It stops when the agent waits on a request, the runtime did not type a batch, or the machine cannot be reached; the next event that may
  // change that, or the next tick, runs it again. A batch whose delivery the machine cannot confirm waits for its events without holding
  // back the inputs after it, and a command that a busy agent did not take waits for it to be free while the inputs after it go.
  async #pump(id: string) {
    // The deliveries that this run asked about, each once (see deliver).
    const asked = new Set<string>();
    // The commands that the busy agent did not take in this run.
    const skipped = new Set<string>();
    for (;;) {
      const s = this.#store.session(id);
      // A session that closes its agent, idle or to be replaced, gives nothing to it; the exit runs this again, which starts the agent again.
      if (!s || ending(s) || s.suspending || s.renewing) return;
      if (this.#paused.has(s.spec.agent.machine)) {
        this.#notify(s.spec.agent.machine);
        return;
      }
      // During replay the recovery pass owns reconciliation, including for a newly opened database.
      if (this.#stopped || this.#heads.has(s.spec.agent.machine)) return;
      if (s.journalSince !== undefined) this.#notify(s.spec.agent.machine);
      // A prompt refusal pauses the submission only. Retrying the journal
      // cannot resolve it, so keep probing with the original delivery ID.
      if (s.journal && s.journalReason !== 'agent_busy') {
        if (!s.process || !this.#store.inputs(id, ['queued', 'delivering', 'current']).length) return;
        const retry = s.retryJournal;
        if (!retry || retry.at > this.#now()) return;
        const delay = Math.min(60000, Math.max(5000, retry.delay * 2));
        this.#update(id, (x) => {
          x.retryJournal = { at: this.#now() + delay, delay };
        });

        try {
          await this.#deps.runtime(s.spec.agent.machine).retry(s.process);
          // The committed resumed event travels independently of the successful RPC.
          return;
        } catch (e) {
          if (e.code === 'kind_unsupported' && !this.#stopped && this.#session(id).process === s.process) {
            this.#unsupported(id);
            return;
          }
          this.#log(e.message);
        }
        if (this.#stopped || this.#paused.has(s.spec.agent.machine)) return;
        this.#change(() => {
          const x = this.#session(id);
          if (!x.journal || x.process !== s.process || x.closedAt !== undefined || x.journalReason !== s.journalReason)
            return;
          if (x.journalSince !== undefined) return;
          this.#stuckOn(x, x.journal);
          this.#store.saveSession(x);
        });
        return;
      }
      const unanswered = this.#store.inputs(id, ['delivering']).find((input) => !asked.has(input.delivery!));
      if (unanswered) {
        asked.add(unanswered.delivery!);
        if ((await this.#deliver(s, unanswered.delivery!)) === 'stop') return;
        continue;
      }
      if (adopted(s) && !s.process) {
        const agent = s.reattach ? await this.#reattach(s) : 'gone';
        if (agent === 'back') continue;
        if (agent === 'gone' && !s.pendingEnds) this.#endExited(id);
        return;
      }
      if (this.#replaceDue(s)) {
        if (!(await this.#replace(id))) return;
        continue;
      }
      const queued = this.#store.inputs(id, ['queued']).filter((input) => !skipped.has(input.id));
      if (queued.length === 0) return;
      if (!s.process) {
        // An agent that could not be started again is tried again at its time, or at a new input (see startFailed and addInput).
        if (s.startRetryAt !== undefined && this.#now() < s.startRetryAt) return;
        // A start that failed failed the inputs that waited; one that came meanwhile starts the agent again.
        if ((await this.#startAgain(s)) === 'waiting') return;
        continue;
      }
      if (s.requests.length) return;
      // While a renew waits, the turn under way is the last of its conversation, and nothing goes into it.
      if (s.renew && (s.inTurn || this.#store.inputs(id, ['current']).length)) return;
      const handoff = queued.findIndex((input) => input.id === s.renew?.handoff);
      const turn = handoff === 0 ? [queued[0]] : nextTurn(handoff > 0 ? queued.slice(0, handoff) : queued);
      const delivery = uuid();
      this.#store.tx(() => {
        for (const input of turn) this.#store.saveInput({ ...input, state: 'delivering', delivery });
      });
      asked.add(delivery);
      const outcome = await this.#deliver(s, delivery, true);
      if (outcome === 'refused' && command(turn[0])) {
        skipped.add(turn[0].id);
        continue;
      }
      if (outcome !== 'on') return;
    }
  }

  // Whether the agent of session s is to be replaced for a renew now: at once for a renew that does not wait, and otherwise at the agent's
  // turn boundary, once the handoff turn ended when there is one (see carry).
  #replaceDue(s: SessionRecord) {
    if (!s.renew) return false;
    if (!s.inTurn && this.#store.inputs(s.id, ['current']).length) return false;
    if (s.renew.now) return true;
    return !s.renew.handoff && !s.inTurn && !s.requests.length;
  }

  // Replaces the agent of session id for a renew, in its queue, and returns whether its inbox goes on now. A running agent is closed, and the
  // exit that the runtime reports finishes the renew (see lose); without a process it is finished at once. A runtime that does not close the
  // agent, as when the machine is offline, leaves it to the next tick.
  async #replace(id: string) {
    const s = this.#store.session(id);
    if (!s || s.closedAt !== undefined || !s.renew) return false;
    if (!s.process) {
      this.#change(() => {
        const replaced = this.#session(id);
        this.#renewed(replaced);
        this.#store.saveSession(replaced);
      });
      return true;
    }
    this.#update(id, (x) => {
      x.renewing = true;
    });
    try {
      await this.#deps.runtime(s.spec.agent.machine).close(s.process);
      this.#replaceFailures.delete(s.id);
      return false;
    } catch (e) {
      if (e.code === 'process_not_found') {
        this.#change(() => {
          const gone = this.#session(s.id);
          this.#lose(gone, 'exited');
          this.#store.saveSession(gone);
        });
        return true;
      }
      this.#update(s.id, (x) => {
        delete x.renewing;
      });
      // The inputs that wait for the new agent wait for the machine now, which their consumers hear of once, as when a delivery meets it.
      if (!e.superseded && e.code === 'machine_offline') this.unavailable(s.spec.agent.machine, e.code, e.message);
      if (!this.#replaceFailures.has(s.id)) {
        this.#replaceFailures.add(s.id);
        this.#log(`会话 ${s.id.slice(0, 8)} 没能关掉 Agent 来换新的上下文，下一次 tick 再试，${e.message}`);
      }
      return false;
    }
  }

  // Delivers the inputs of session s that go in runtime input delivery, their texts joined, and returns what the inbox does next: on, also
  // when the machine cannot confirm the delivery yet, whose events settle it; refused, when the runtime typed nothing (busy or waiting), and
  // the inputs wait again in their place in the queue, to go with the next ones; stop, when the machine cannot be reached. Replay the same
  // ID on the original process until the machine returns a definitive result. Each try gives the inputs the texts that the agent may read
  // then (see textsNow): the machine types a delivery at most once by its ID, so that the agent never gets both texts of an input.
  async #deliver(s: SessionRecord, delivery: string, first = false): Promise<'on' | 'refused' | 'stop'> {
    const inputs = this.#delivering(s.id, delivery);
    if (inputs.length === 0) return 'on';
    const text = this.#textsNow(s, inputs).join(inputSeparator);
    const target = s.process ?? s.exitedProcess;
    if (!target) throw Error('missing original delivery process');
    let result: DeliverResult;
    try {
      result = await this.#deps.runtime(s.spec.agent.machine).deliver(target, { id: delivery, text });
    } catch (e) {
      // An exit that settled this delivery also supersedes any late transport failure.
      if (this.#session(s.id).process !== s.process && !this.#delivering(s.id, delivery).length) return 'on';
      // The control plane did not reach the runtime this time, which says nothing of the machine: only its client says that the runtime is
      // out of reach. The inputs wait in delivery, and the next tick delivers them again with the same ID.
      if (e.code === 'runtime_unreachable') {
        this.#deliveryFailed(s.id, e, '没能把输入交给 Agent');
        return 'stop';
      }
      if (e.code === 'timed_out' && this.#session(s.id).exitedProcess === target) {
        this.#change(() => {
          const x = this.#session(s.id);
          this.#fail(x, this.#delivering(s.id, delivery), 'exited');
          this.#store.saveSession(x);
        });
        return 'on';
      }
      if (e.code === 'machine_offline') {
        if (e.superseded) return 'stop';
        if (first && e.notSent) this.#store.tx(() => this.#queueAgain(s.id, delivery));
        this.unavailable(s.spec.agent.machine, e.code, e.message);
        return 'stop';
      }
      if (e.code === 'process_not_found') {
        // A first refusal precedes typing. A later lookup cannot rule out a prior write.
        this.#change(() => {
          const lost = this.#session(s.id);
          if (first) this.#queueAgain(s.id, delivery);
          else this.#fail(lost, this.#delivering(s.id, delivery), lost.process ? 'not_delivered' : 'exited');
          if (lost.process === target) this.#gone(lost);
          this.#store.saveSession(lost);
        });
        return 'on';
      }
      this.#log(`会话 ${s.id.slice(0, 8)} 不确定 Agent 有没有收到输入，${e.message}`);
      // The inbox goes on when the inputs were the handoff of a renew, which then replaces the agent at once (see fail).
      return this.#change(() => {
        const failed = this.#session(s.id);
        this.#fail(failed, this.#delivering(s.id, delivery), 'not_delivered');
        this.#store.saveSession(failed);
        return failed.renew?.now === true ? 'on' : 'stop';
      });
    }
    this.#deliveryFailureOver(s.id, '的输入又能交给 Agent 了');
    if (!result.delivered) {
      // The machine may have typed the inputs: their events settle them, and the inputs after them do not wait for those.
      if (result.reason === 'uncertain') return 'on';
      this.#store.tx(() => this.#queueAgain(s.id, delivery));
      if (result.reason === 'gone') return s.process ? 'stop' : 'on';
      return 'refused';
    }
    this.#change(() => {
      const delivered = this.#session(s.id);
      // Inputs that joined the running turn have no turn.started of their own: when the stream told the exit of the process before this,
      // they went down with its turn.
      if (delivered.process !== target) {
        this.#fail(delivered, this.#delivering(s.id, delivery), 'exited');
        this.#store.saveSession(delivered);
        return;
      }
      delete delivered.lastOutage;
      this.#moveDelivery(s.id, delivery, ['delivering'], 'current');
      if (delivered.stuck === 'machine_offline') delete delivered.stuck;
      this.#store.saveSession(delivered);
    });
    return 'on';
  }

  // What the agent of session s would get of each of inputs if they went to it now: the full text of an input that has one, when the layer
  // above says that the agent may read it (see readsFull), and else the text.
  #textsNow(s: SessionRecord, inputs: InputRecord[]) {
    const caller = { session: s.id, labels: s.spec.labels ?? {} };
    let diagnostic: boolean | undefined, full: boolean | undefined;
    return inputs.map((input) => {
      if (input.full === undefined) return input.text ?? '';
      const allowed = input.id.startsWith('turn-error:')
        ? (diagnostic ??= this.#deps.readsDiagnostic?.(caller) === true)
        : (full ??= this.#deps.readsFull?.(caller) === true);
      return allowed ? input.full : (input.text ?? '');
    });
  }

  // The inputs of session that are on their way to the agent in runtime input delivery.
  #delivering(session: string, delivery: string) {
    return this.#store.inputsOfDelivery(session, delivery).filter((input) => input.state === 'delivering');
  }

  #queueAgain(session: string, delivery: string) {
    for (const input of this.#delivering(session, delivery)) {
      delete input.delivery;
      input.state = 'queued';
      this.#store.saveInput(input);
    }
  }

  // The inputs of session s wait on reason, within a change. A wait of the session's own agent tells its consumers once, until the wait ends
  // or its reason changes; a wait on its machine tells none of them, and the machine waits list it (see machineWaits).
  #stuckOn(s: SessionRecord, reason: StuckReason) {
    if (s.stuck === reason) return;
    s.stuck = reason;
    s.stuckSince = this.#now();
    if (!ownWait(reason, s.journalReason)) return;
    this.#emit(s, {
      type: 'stuck',
      reason,
      ...(reason === 'journal_paused' && s.journalReason && { journalReason: s.journalReason }),
    });
  }

  // Whether session id still goes on with the start or takeover operation, which it waited for. A session that ended meanwhile or is to end
  // does not take the process: the operation is undone, whatever became of it (see closeRecord).
  #goesOnWith(id: string, operation: string) {
    const s = this.#store.session(id);
    return s !== undefined && !ending(s) && s.operation === operation;
  }

  // Starts the agent of session s again, on its conversation when it has one and on a new one when that fails (see startResuming), and says
  // whether it runs (started), waits for its machine, which is offline, (waiting), or could not be started (failed, see startFailed). An
  // adopted session never gets here: the session layer does not start its agent (see gone).
  async #startAgain(s: SessionRecord): Promise<'started' | 'waiting' | 'failed'> {
    this.#update(s.id, (x) => {
      this.#takeNextAgent(x);
      // An operation whose answer was lost may already have a process. Keep its settings on reconnection.
      if (!x.operation) {
        const { agent, labels } = x.spec;
        x.operation = uuid();
        if ('start' in agent) {
          const settings = this.#deps.restartSettings?.(
            { session: x.id, labels: labels ?? {} },
            agent.machine,
            agent.start.kind,
          );
          x.restartSettings = settings && { operation: x.operation, settings };
        }
      }
      delete x.startRetryAt;
      x.starting = true;
    });
    const starting = this.#session(s.id);
    const operation = starting.operation!;
    const agent = starting.spec.agent;
    if (!('start' in agent)) return 'waiting';
    // The agent that configure gave may be on a machine whose events the session layer does not read yet.
    this.#follow(agent.machine);
    const runtime = this.#deps.runtime(agent.machine);
    // A release that only knows operation may have left settings from a previous start in the record.
    const settings = starting.restartSettings?.operation === operation ? starting.restartSettings.settings : undefined;
    const spec = restartSpec(agent.start, settings);
    const start = starting.conversation ? { ...spec, resume: starting.conversation } : spec;
    let started: StartedProcess;
    try {
      started = await this.#startResuming(runtime, start, operation, () => this.#goesOnWith(s.id, operation));
    } catch (e) {
      if (!this.#goesOnWith(s.id, operation)) return 'waiting';
      if (triesAgain(e)) {
        this.#change(() => {
          const x = this.#session(s.id);
          x.starting = false;
          // A rejected registration or an unsent first request left no process. An unsent replay says nothing about the first.
          if (e.code === 'kind_unavailable' || (!s.operation && e.notSent)) {
            delete x.operation;
            delete x.restartSettings;
          }
          if (e.code === 'kind_unavailable') this.#stuckOn(x, 'kind_unavailable');
          this.#store.saveSession(x);
        });
        // Only the client can say that the runtime is out of reach. A timeout leaves the operation to be checked again.
        if (!e.superseded && e.code === 'machine_offline') this.unavailable(agent.machine, e.code, e.message);
        if (!e.superseded && (e.code === 'runtime_unreachable' || e.code === 'timed_out'))
          this.#deliveryFailed(s.id, e, '没能启动 Agent');
        return 'waiting';
      }
      this.#update(s.id, (x) => {
        delete x.operation;
        delete x.restartSettings;
      });
      if (e.code === 'kind_unsupported') {
        this.#unsupported(s.id);
        return 'failed';
      }
      return this.#startFailed(s.id, e);
    }
    if (!this.#goesOnWith(s.id, operation)) return 'waiting';
    this.#change(() => {
      const x = this.#session(s.id);
      delete x.operation;
      delete x.restartSettings;
      if (settings) x.spec.agent = { ...agent, start: spec };
      x.process = started.process;
      x.starting = false;
      if (x.stuck === 'machine_offline' || x.stuck === 'start_failed' || x.stuck === 'kind_unavailable') delete x.stuck;
      if (started.resuming) x.resuming = started.resuming;
      if (started.lost) this.#resumeFailed(x, started.lost);
      this.#store.saveSession(x);
      this.#applyKept(x);
    });
    this.#deliveryFailureOver(s.id, '的输入又能交给 Agent 了');
    return 'started';
  }

  // Takes over again the agent of adopted session s, whose process ended because the runtime restarted under it, and says whether the session
  // has it (back), waits for it further (waiting), or cannot have it any more (gone). It may take the runtime a while to bring the agent
  // back, or the agent to be ready, so until reattachMs passed every tick and every new input tries again. That wait counts from when the
  // machine was last back (see resume), since nothing brings the agent back while the machine or its runtime is away.
  //
  // The runtime knows which agent it brought back for which, and that nobody else holds it: it refuses for good when someone else took the
  // agent over meanwhile. Every try goes under the same operation until the runtime took the agent over or the session ends, so that an
  // answer that was lost is asked for again, also by a control plane that restarted, and the agent is taken over once.
  async #reattach(s: SessionRecord): Promise<'back' | 'waiting' | 'gone'> {
    // The inbox asked about every delivery to the process that ended (see pump). Nobody can say of those that are left whether the agent got
    // them, so they fail like the rest of its turn, rather than go to the agent that is back.
    const unsettled = this.#store.inputs(s.id, ['delivering']);
    if (unsettled.length)
      this.#change(() => {
        const x = this.#session(s.id);
        this.#fail(x, unsettled, 'exited');
        this.#store.saveSession(x);
      });
    const { agent, since } = s.reattach!;
    const name = s.id.slice(0, 8);
    if (this.#now() - since >= reattachMs) {
      this.#log(`会话 ${name} 的 Agent 在运行时重启后没有恢复，会话结束`);
      return 'gone';
    }
    const operation = s.operation ?? uuid();
    if (!s.operation)
      this.#update(s.id, (x) => {
        x.operation = operation;
      });
    const machine = s.spec.agent.machine;
    let taken: StartedProcess;
    try {
      taken = await this.#deps.runtime(machine).attach(agent, operation);
    } catch (e) {
      if (!this.#goesOnWith(s.id, operation)) return 'waiting';
      if (!triesAgain(e)) {
        this.#log(`会话 ${name} 没能在运行时重启后重新接管 Agent，会话结束，${e.message}`);
        return 'gone';
      }
      if (e.superseded) return 'waiting';
      if (e.code === 'machine_offline') this.unavailable(machine, e.code, e.message);
      // A session without inputs records nothing: nobody waits for its agent, and every tick would drop the record again.
      else if (this.#waitsForDelivery(s.id)) this.#deliveryFailed(s.id, e, '还没能重新接管 Agent');
      return 'waiting';
    }
    if (!this.#goesOnWith(s.id, operation)) return 'waiting';
    this.#change(() => {
      const x = this.#session(s.id);
      delete x.operation;
      delete x.reattach;
      x.process = taken.process;
      if (taken.repliesIncomplete) x.repliesIncomplete = true;
      this.#store.saveSession(x);
      this.#applyKept(x);
    });
    this.#log(`会话 ${name} 在运行时重启后重新接管了 Agent`, 'info');
    this.#deliveryFailureOver(s.id, '的输入又能交给 Agent 了');
    return 'back';
  }

  // Ends adopted session id, whose agent is gone for good.
  #endExited(id: string) {
    this.#change(() => {
      const s = this.#session(id);
      this.#closeRecord(s, 'exited');
      this.#store.saveSession(s);
    });
    this.#cancelOpenings();
  }

  // A delivery, a start or a takeover of session id failed on the machine with a failure of its own (e), as a pane whose herdr answers
  // server_unavailable, and the next tick tries it again with the same ID. The session records since when and with what failure (see
  // SessionRecord.deliveryFailure) as it begins to fail and as the failure changes, which is when it is logged; a try that fails the same
  // way again writes nothing, neither the record nor the log, whose every line writes the state file. The owner hears of it once it went on
  // for 30 seconds (see machineWaits).
  #deliveryFailed(id: string, e: Error & { code?: string }, what: string) {
    const detail = /^[\w.]+$/.test(e.message) ? e.message : (e.code ?? 'runtime_unreachable');
    const s = this.#store.session(id);
    if (!s || s.closedAt !== undefined || s.deliveryFailure?.detail === detail) return;
    this.#log(`会话 ${id.slice(0, 8)} ${what}，每次调度再试，${e.message}`);
    this.#update(id, (x) => {
      x.deliveryFailure = { since: x.deliveryFailure?.since ?? this.#now(), detail };
    });
  }
  // The deliveries, the starts or the takeovers of session id no longer fail, as why says: the machine answered one, or no input of the
  // session waits for one any more, as when the inputs failed because their agent was gone or the session closed. The record goes, and with
  // it the wait.
  #deliveryFailureOver(id: string, why: string) {
    if (!this.#store.session(id)?.deliveryFailure) return;
    this.#log(`会话 ${id.slice(0, 8)} ${why}`);
    this.#update(id, (x) => {
      delete x.deliveryFailure;
    });
  }

  // The agent that configure gave becomes the agent of session s, which has no process, within a transaction (see configure). A conversation
  // goes on only with an agent of its kind on its machine, so an agent of another kind or on another machine starts on a new one.
  #takeNextAgent(s: SessionRecord) {
    const next = s.nextAgent;
    if (!next) return;
    const before = s.spec.agent;
    const moved = before.machine !== next.machine || !('start' in before) || before.start.kind !== next.start.kind;
    if (moved) delete s.conversation;
    s.spec = { ...s.spec, agent: next };
    delete s.nextAgent;
  }

  // The agent of session id could not be started again, neither way. A session with startRetryAfter keeps the inputs that wait, says once
  // that they wait on a start, and tries again after that long or at the next input (see addInput), since what waits may be what nobody can
  // send again, such as what a renew carried; without it, the inputs that wait fail as start_failed, and their consumers decide.
  #startFailed(id: string, failure: Error): 'waiting' | 'failed' {
    this.#log(`会话 ${id.slice(0, 8)} 的 Agent 没能再启动，${failure.message}`);
    return this.#change(() => {
      const s = this.#session(id);
      s.starting = false;
      const retryAfter = s.spec.startRetryAfter;
      if (retryAfter === undefined) {
        this.#fail(s, this.#store.inputs(id, ['queued']), 'start_failed');
        this.#store.saveSession(s);
        return 'failed';
      }
      s.startRetryAt = this.#now() + retryAfter;
      this.#stuckOn(s, 'start_failed');
      this.#store.saveSession(s);
      return 'waiting';
    });
  }

  #unsupported(id: string) {
    this.#change(() => {
      const s = this.#session(id);
      if (s.closedAt !== undefined) return;
      s.starting = false;
      delete s.startRetryAt;
      if (s.stuck === 'kind_unavailable' || s.stuck === 'start_failed') delete s.stuck;
      this.#fail(s, this.#store.inputs(id, ['queued', 'delivering', 'current']), 'kind_unsupported');
      this.#store.saveSession(s);
    });
  }

  // Inputs of session s fail for reason, within a change, each once. A renew whose handoff is among them replaces the agent at once, with
  // nothing carried: the handoff will never be answered, and the renew must still finish.
  #fail(s: SessionRecord, inputs: InputRecord[], reason: FailureReason) {
    if (inputs.length === 0) return;
    this.#settle(inputs, 'failed');
    this.#emit(s, {
      type: 'failed',
      inputs: inputs.map((input) => input.id),
      reason,
    });
    const handoff = s.renew?.handoff;
    if (handoff && inputs.some((input) => input.id === handoff)) s.renew = { now: true };
  }

  #update(id: string, change: (s: SessionRecord) => void) {
    this.#store.tx(() => {
      const s = this.#session(id);
      change(s);
      this.#store.saveSession(s);
    });
  }

  async #closeNow(id: string) {
    const s = this.#session(id);
    if (s.closedAt !== undefined || this.#stopped) return;
    if (s.drainUntil === undefined && s.process) {
      s.drainUntil = this.#now() + 30_000;
      this.#store.saveSession(s);
    }
    // RPC completion and event replay travel independently. Only exited proves we
    // consumed the tail. Keep the same deadline and operation across restarts.
    if (s.drainUntil !== undefined && s.drainUntil > this.#now()) {
      const timer = new AbortController();
      const { signal } = timer;
      const waitForExit = async () => {
        while (!this.#stopped && !signal.aborted && this.#session(id).drainUntil !== undefined)
          await this.#changed(signal);
      };
      const exit = waitForExit();
      const request = async () => {
        if (!signal.aborted && !this.#stopped && (await this.#closeProcess(id))) return exit;
      };
      try {
        await Promise.race([request(), exit, (this.#deps.sleep ?? sleep)(s.drainUntil - this.#now(), signal)]);
      } finally {
        timer.abort();
      }
    }
    // An exit can precede the Esc acknowledgement. Keep closed last and
    // wait only for the bounded requests that still own a failure.
    if (this.#stopped) return;
    const pending = this.#session(id).pendingEnds;
    if (pending) await Promise.allSettled(pending.map(({ token }) => this.#interrupts.get(token)));
    if (this.#stopped) return;
    this.#change(() => {
      const x = this.#session(id);
      if (x.closedAt !== undefined) return;
      this.#closeRecord(x, x.closeReason!);
      this.#store.saveSession(x);
    });
    this.#cancelOpenings();
  }

  // Ends session s within a change, for reason: every input without an outcome fails as closed, and the session is closed. closeReason controls
  // how to dispose of a process still held after the deadline (see closeProcess).
  #closeRecord(s: SessionRecord, reason: string) {
    delete s.drainUntil;
    this.#flushInterrupts(s);
    this.#withdrawRequests(s);
    this.#fail(s, this.#store.inputs(s.id, ['queued', 'delivering', 'current']), 'closed');
    this.#emit(s, { type: 'closed', reason });
    // The subscriptions between sessions end with either of them; external consumers read on up to closed, the last event.
    this.#store.dropSubscriberSessions(s.id);
    s.closedAt = this.#now();
    delete s.replies;
    s.closing = Boolean(s.process);
    s.starting = false;
    s.inTurn = false;
    delete s.stuck;
    delete s.suspending;
    delete s.renew;
    delete s.renewing;
    // The start or takeover that the session waited for may have reached the runtime unseen (see startAgain and reattach). It is undone, so
    // that no agent is left running or held that no session has.
    if (s.operation) {
      this.#store.opening(s.spec.agent.machine, s.id, s.operation, true);
      delete s.operation;
    }
    delete s.restartSettings;
    delete s.reattach;
  }

  // Closes the process that closed session id still holds, or lets it go when the session was released. The exit that the runtime then
  // reports lets the session go of it (see apply); a process that the runtime does not have any more is let go of at once; a runtime that
  // does not answer, as when the machine is offline, leaves it to the next tick.
  async #closeProcess(id: string) {
    const s = this.#store.session(id);
    if (!s?.process || (!s.closing && s.drainUntil === undefined)) return false;
    const runtime = this.#deps.runtime(s.spec.agent.machine);
    try {
      if (s.closeReason === 'release') await runtime.detach(s.process);
      else await runtime.close(s.process);
      return true;
    } catch (e) {
      if (this.#stopped) return false;
      if (e.code === 'process_not_found') {
        this.#update(id, (x) => {
          delete x.process;
          x.closing = false;
        });
        return;
      }
      this.#log(`会话 ${id.slice(0, 8)} 没能${s.closeReason === 'release' ? '放开' : '关闭'} Agent，${e.message}`);
    }
  }
}
