import { position } from '../machines/agent-runtime.ts';
import { enqueue, uuid } from '../store/core.ts';
import { SessionStore } from './session-store.ts';
import { handoffText, renewedText } from './handoff.ts';
import type { AgentRuntime, DeliverResult, RuntimeEvent } from '../machines/agent-runtime.ts';
import type { InputRecord, InputState, SessionRecord } from './session-store.ts';
import type {
  Answer,
  CloseHow,
  Consumer,
  FailureReason,
  Input,
  SessionEvent,
  SessionEventBody,
  SessionEventType,
  SessionCaller,
  SessionConsumer,
  SessionId,
  SessionReport,
  SessionSpec,
  SessionState,
  SessionStatus,
  StartSpec,
  StuckReason,
} from './session-types.ts';

// The session layer of the layered design (section 二): lasting agent sessions on top of the runtime layer (see machines/agent-runtime.ts),
// which it is the only part to call. A session keeps going while its agent's process exits and starts again; inputs go into its inbox and
// on to the agent at once, and each gets exactly one outcome; what happens in it goes to the consumers that subscribed to it, and the
// outcomes of an input go to the consumer that the input names. The session layer reads for the external consumers too (see consume), so
// that no plugin keeps its own cursor or reads again after a failure.
//
// Everything is on disk (see session-store.ts). The events of each machine's runtime are taken one at a time, and each changes the records
// together with the cursor of the runtime's stream, so a restart of the control plane neither takes an event twice nor loses one. Inputs on
// their way to the agent carry the id of the runtime input that carries them, which the runtime delivers at most once, so after a restart
// they are delivered again under the same id and never typed twice.
//
// What it knows nothing of: agent configurations, roles and skills, Feishu, schedules, HTTP. The labels of a session and the names of the
// consumers come from the layers above, which this keeps and filters on without reading them.

// How long the sessions that ended, with their events, are kept.
export const retentionMs = 7 * 24 * 3600000;
// How many events a stream reads from the records at a time.
const readLimit = 100;
// How long the reading for an external consumer waits after a failure before it tries again: the first wait, which doubles with each
// failure in a row, up to the longest.
const firstRetryMs = 1000;
const longestRetryMs = 60000;
// How many events of a process that no session holds yet are kept in memory (see keep).

// What joins the texts of inputs that go to the agent together.
const inputSeparator = '\n\n';
// How long the texts of the inputs of one turn may be together; an input longer than that goes alone.
const maxTurnChars = 24000;

const eventTypes: SessionEventType[] = [
  'turn.started',
  'reply',
  'reply.confirmed',
  'tool',
  'request.opened',
  'request.closed',
  'stuck',
  'migration.notice',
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
  migrationObserver?: (session: string) => string | undefined;
  failed?: (machine: string, message: string) => void;
  // The path of the database that keeps the records.
  database: string;
  now?: () => number;
  log?: (line: string, level?: 'info' | 'error') => void;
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

// The status of session s, for showing; what happens in it is told by its events.
function statusOf(s: SessionRecord, delivered: boolean): SessionStatus {
  if (s.closedAt !== undefined) return 'closed';
  if (s.starting) return 'starting';
  if (s.stuck || s.journal) return 'stuck';
  if (!s.process) return 'suspended';
  if (s.requests.length) return 'waiting';
  if (s.inTurn || delivered) return 'working';
  return 'idle';
}

// The inputs that go together in the next turn: those of queued in order while their texts stay within maxTurnChars, and at least one.
// Whether input is a command for the agent: text that starts with /, which an agent takes as a command only at the start of a prompt of its
// own, and only between turns (see AgentRuntime.deliver).
const command = (input: InputRecord) => input.text?.startsWith('/') === true;

function nextTurn(queued: InputRecord[]) {
  const turn = [queued[0]];
  if (command(queued[0])) return turn;
  let chars = queued[0].text?.length ?? 0;
  for (const input of queued.slice(1)) {
    chars += input.text?.length ?? 0;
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

// A reply segment of the turn under way, as the session keeps it (see SessionRecord.replies).
type TurnReply = NonNullable<SessionRecord['replies']>[number];

// Reply, a segment that the agent said as progress, told as the final reply of its turn, which the end of the turn named it.
function asFinal(reply: Extract<SessionEventBody, { type: 'reply' }>): SessionEventBody {
  const { progress, ...told } = reply;
  return { ...told, phase: 'final' };
}

// A process that a session started for its agent: resuming names the conversation that the start asked to go on with, until the started
// event of the process says whether it did; lost names the conversation that the start fell back from (see Sessions.startResuming).
type StartedProcess = { process: string; repliesIncomplete?: true; resuming?: string; lost?: string };

// Adds consumer to recipients, for input when it is given, so that each consumer is in it once: a consumer that is named more than once
// continues the inputs of every naming, and a consumer session is brief only when every naming is.
function addRecipient(recipients: Recipient[], consumer: Consumer, input?: string) {
  const known = recipients.find((r) => sameConsumer(r.consumer, consumer));
  if (!known) {
    recipients.push({ consumer: { ...consumer }, inputs: input === undefined ? [] : [input] });
    return;
  }
  if (input !== undefined && !known.inputs.includes(input)) known.inputs.push(input);
  if (consumer.continues) {
    const continues = new Set([...(known.consumer.continues ?? []), ...consumer.continues]);
    known.consumer.continues = [...continues];
  }
  if ('session' in known.consumer && 'session' in consumer && !consumer.brief) delete known.consumer.brief;
}

const isIdList = (ids: unknown) => Array.isArray(ids) && ids.every((id) => typeof id === 'string' && id !== '');

function checkedConsumer(consumer: Consumer | undefined, of: string) {
  const valid =
    consumer !== null &&
    typeof consumer === 'object' &&
    (consumer.continues === undefined || isIdList(consumer.continues)) &&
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
  // An adopted agent that exits cannot be started again, so it cannot be closed for sitting idle, or have its start tried again, either.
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
  // Pause dispatch during an outage and until the reader reaches the reported head.
  #paused = new Map<string, { reason: 'machine_offline' | 'runtime_unreachable'; message: string }>();
  #boot: number;
  #heads = new Map<string, { head: string; ready: () => void }>();
  #alarms = new Map<string, NodeJS.Timeout>();
  #opening = new Set<string>();
  // In memory: the readings for the external consumers (see consume), by consumer, and those of them that wait for something new to read, by
  // consumer; the other waits for the next change (see changed).
  #readings = new Map<string, AbortController>();
  #readers = new Map<string, Set<() => void>>();
  #waiters = new Set<() => void>();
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
      if (s.drainUntil !== undefined) this.#track(this.close(s.id, s.closeReason));
      else if (s.closedAt === undefined && !this.#paused.has(s.spec.agent.machine)) this.#schedule(s.id);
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
  // starts, as subscribe does. A start spec that resumes a conversation starts a new one when the resume fails, as a start again does (see
  // startAgain); the session then says resume.failed, and is on no conversation until the agent reports its new one.
  async open(
    spec: SessionSpec,
    options: { id?: SessionId; consumers?: { consumer: Consumer; types: SessionEventType[] }[] } = {},
  ): Promise<{ session: SessionId }> {
    checkedSpec(spec);
    if (options.id !== undefined && (typeof options.id !== 'string' || !options.id))
      throw coded('invalid_params', '会话 ID 不能是空的');
    const id = options.id ?? uuid();
    const consumers = checkedConsumers(options.consumers, id);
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
  // the failure of the second.
  async #startResuming(runtime: AgentRuntime, start: StartSpec, operation: string): Promise<StartedProcess> {
    const conversation = start.resume;
    if (conversation === undefined) return runtime.start(start, operation);
    try {
      const { process } = await runtime.start(start, operation);
      return { process, resuming: conversation };
    } catch (e) {
      if (e.code === 'kind_unsupported') throw e;
      if (['machine_offline', 'runtime_unreachable', 'kind_unavailable', 'timed_out'].includes(e.code)) throw e;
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
  // of its inputs that it answers. A consumer that names inputs of its own to continue (see asConsumer and ExternalConsumer) has them back
  // with what it is handed; a consumer session passes them on as the inputs that what it is handed continues, and an external consumer may
  // do the same with continues.
  //
  // continues names inputs of the same session that the input continues: what the agent does on it reaches their consumers too, as outcomes
  // of those inputs, and so on back through what they continue. Ids that the session does not have are left out. This is how a session that
  // asks another for help keeps answering for the work it asked in: when its agent, working on an input of consumer X, asks another session
  // and its turn ends, the answer comes back as an input without a consumer of its own, and the reply that the agent writes on it would reach
  // nobody. Continuing ties that later turn to the input that the work was for, so X gets it as one more outcome of its input, in any chain
  // of asks, for every consumer whose input the agent was working on.
  //
  // The input goes to the agent at once, also while it works on a turn, as typing into its terminal does: the agent's own queue takes it into
  // the turn or keeps it for later, and it ends with the turn that the runtime lists it in, at the latest the turn that answers after it was
  // typed (see AgentRuntime.deliver), whose final reply its consumer gets. While the agent waits on a request or on its terminal, the input
  // waits.
  async send(id: SessionId, input: Input, options: { replyTo?: Consumer; continues?: string[] } = {}) {
    if (typeof input?.id !== 'string' || !input.id || typeof input.text !== 'string')
      throw coded('invalid_params', '输入要有 id 和 text');
    const replyTo = options.replyTo === undefined ? undefined : checkedConsumer(options.replyTo, id);
    if (options.continues !== undefined && !isIdList(options.continues))
      throw coded('invalid_params', '接着做的输入要是输入 ID 的列表');
    const added = this.#change(() => {
      const s = this.#session(id);
      if (s.closedAt !== undefined || s.drainUntil !== undefined) throw coded('closed', `会话已经结束：${id}`);
      if (this.#store.input(id, input.id)) return false;
      const continues = (options.continues ?? []).filter((earlier) => this.#store.input(id, earlier));
      const now = this.#now();
      this.#addInput(s, {
        session: id,
        id: input.id,
        text: input.text,
        state: 'queued',
        ...(replyTo && { replyTo }),
        ...(continues.length && { continues }),
        at: now,
      });
      s.lastActiveAt = now;
      this.#store.saveSession(s);
      return true;
    });
    this.#schedule(id);
    return added;
  }

  // Resolve the machine-selected conclusion without copying its text into the end event.
  finalReply(event: Extract<SessionEvent, { type: 'turn.ended' }>) {
    return event.final && (!event.for || event.replied)
      ? this.#store.replyText(event.session, Number(event.final))
      : undefined;
  }

  // Answers request request of the agent of session id; the request closes as answered once the runtime says so. Who may answer is for the
  // layers above. A request that the agent no longer waits on, also one of an agent that exited, rejects with request_not_found, and a session
  // that ended with closed.
  async answer(id: SessionId, request: string, answer: Answer) {
    const s = this.#session(id);
    if (s.closedAt !== undefined || s.drainUntil !== undefined) throw coded('closed', `会话已经结束：${id}`);
    if (!s.process) throw coded('request_not_found', `Agent 没有在等这个请求：${request}`);
    await this.#deps.runtime(s.spec.agent.machine).answer(s.process, request, answer);
  }

  // Interrupts the turn that the agent of session id works on, as Esc does in its terminal. A session without an agent has nothing to
  // interrupt; a session that ended rejects with closed.
  async interrupt(id: SessionId) {
    const s = this.#session(id);
    if (s.closedAt !== undefined || s.drainUntil !== undefined) throw coded('closed', `会话已经结束：${id}`);
    if (!s.process) return;
    await this.#deps.runtime(s.spec.agent.machine).interrupt(s.process);
    // Esc can also reach a stuck prompt between turns. Only record a successful interrupt of a running turn.
    if (!s.inTurn) return;
    this.#change(() => {
      const current = this.#session(id);
      if (current.process !== s.process || !current.inTurn) return;
      current.turnInterrupted = true;
      this.#store.saveSession(current);
    });
  }

  // The consumer that session id names when its agent asks something of another session now: the session, continuing the inputs of the turn
  // that its agent is working on, so that what it does on the answer reaches the consumers of those inputs (see send). The caller takes it
  // when the agent asks, not when the ask reaches the other session, which may be after that turn ended. A session whose agent works on no
  // input, as when someone types into its terminal, names itself alone. Rejects with session_not_found.
  async asConsumer(id: SessionId): Promise<Consumer> {
    const s = this.#session(id);
    const current = this.#store.inputs(s.id, ['current']).map((input) => input.id);
    return { session: s.id, ...(current.length && { continues: current }) };
  }

  // Lets consumer get the events of types of session id from now on: an external consumer reads them in its stream until the session closes,
  // and a consumer session gets each as an input of its own (see handoffText), continuing the inputs that it names, until either session
  // closes. An event that the consumer also gets as the outcome of an input that names it reaches it once. Subscribing again changes
  // nothing; a consumer session that ended rejects with closed. What an external consumer names to continue counts only where an input names
  // it (see ExternalConsumer).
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
      this.#store.subscribe(
        id,
        consumer.external,
        types,
        this.#store.lastSeq(),
        consumer.relayReplies && types.includes('reply'),
      );
      return;
    }
    this.#openConsumer(consumer.session);
    this.#store.subscribeSession(id, consumer, types);
  }

  // Consumer session id, which must be open to be subscribed: one that is not there rejects with session_not_found, one that ended with
  // closed.
  #openConsumer(id: SessionId) {
    const target = this.#session(id);
    if (target.closedAt !== undefined || target.drainUntil !== undefined) throw coded('closed', `会话已经结束：${id}`);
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
      const s = this.#session(id);
      if ('external' in consumer) {
        // Preserve receipt of pending and held originals before removing the subscription
        // used by heard(). An unread reply may still come through replyTo.
        const through = this.#store.consumerCursor(consumer.external);
        for (const { seq, pending, held } of s.replies ?? [])
          if ((pending || held) && seq <= through && this.#store.heard(consumer.external, id, seq))
            this.#store.addReply(consumer.external, seq, id, []);
        this.#store.unsubscribe(id, consumer.external);
      } else this.#store.unsubscribeSession(id, consumer.session);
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
      if (s.closedAt !== undefined || s.drainUntil !== undefined) throw coded('closed', `会话已经结束：${id}`);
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
  // another machine starts on a new conversation. Rejects with session_not_found, with closed for a session that ended, and with
  // invalid_params for an agent or an idleExitAfter of an adopted session, which cannot be started again.
  async configure(
    id: SessionId,
    changes: { labels?: Record<string, string>; idleExitAfter?: number; agent?: { machine: string; start: StartSpec } },
  ) {
    const { labels, idleExitAfter, agent } = checkedChanges(changes);
    this.#store.tx(() => {
      const s = this.#session(id);
      if (s.closedAt !== undefined || s.drainUntil !== undefined) throw coded('closed', `会话已经结束：${id}`);
      if (adopted(s) && (agent || idleExitAfter !== undefined))
        throw coded('invalid_params', '接管的 Agent 不能重新启动，也不能空闲退出');
      s.spec = {
        ...s.spec,
        ...(labels && { labels }),
        ...(idleExitAfter !== undefined && { idleExitAfter }),
      };
      if (agent) s.nextAgent = { machine: agent.machine, start: withoutResume(agent.start) };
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
      if (s.closedAt !== undefined || s.drainUntil !== undefined) throw coded('closed', `会话已经结束：${id}`);
      s.report = { achieved, summary };
      s.lastActiveAt = this.#now();
      this.#emit(s, { type: 'ended', achieved, summary });
      this.#store.saveSession(s);
    });
  }

  // Ends session id: every input without an outcome fails as closed, and the session is closed. how says what becomes of its agent: close
  // closes it, release lets it go on in its terminal (see AgentRuntime.detach). When the runtime does not let the process go now, as when the
  // machine is offline, the session holds the process until a tick does it. Closing a closed session does nothing.
  async close(id: SessionId, how: CloseHow = 'close') {
    this.#session(id);
    await this.#track(enqueue(this.#queues, id, () => this.#closeNow(id, how)));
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

  async get(id: SessionId): Promise<SessionState> {
    return this.#stateOf(this.#session(id));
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
  unavailable(
    machine: string,
    reason: 'machine_offline' | 'runtime_unreachable',
    message: string,
    unavailableMs = 0,
    migrating = false,
  ) {
    if (this.#stopped) return;
    this.#paused.set(machine, { reason, message });
    if (!migrating && reason === 'runtime_unreachable') this.#deps.failed?.(machine, message);
    this.#heads.delete(machine);
    this.#loops.get(machine)?.abort();
    this.#loops.delete(machine);
    this.#change(() => {
      for (const s of this.#store.sessionsOn(machine, { open: true })) {
        const previous = this.#recentOutage(s);
        s.outage = {
          since: Math.min(
            s.outage?.since ?? previous?.since ?? this.#now(),
            this.#now() - (Number.isFinite(unavailableMs) ? Math.min(30000, Math.max(0, unavailableMs)) : 0),
          ),
          reason,
          ...(migrating && { migrating }),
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
  #waitForRuntime(id: string) {
    if (this.#stopped) return;
    const x = this.#session(id);
    if (x.closedAt !== undefined || x.journal || this.#paused.has(x.spec.agent.machine)) return;
    const prior = this.#recentOutage(x);
    x.outage ??= {
      local: true,
      since: prior?.since ?? this.#now(),
      notified: prior?.notified,
      reason: 'runtime_unreachable',
      message: '运行时暂时不可用',
    };
    this.#store.saveSession(x);
    this.#notify(x.spec.agent.machine);
  }
  #notify(machine: string) {
    if (this.#stopped) return;
    clearTimeout(this.#alarms.get(machine));
    let delay = Infinity;
    for (const s of this.#store.sessionsOn(machine, { open: true })) {
      if (s.journal && s.journalSince !== undefined && !s.outage && s.stuck !== s.journal) {
        const left = s.journalSince + 30000 - this.#now();
        if (left > 0) delay = Math.min(delay, left);
        else if (s.inTurn || this.#store.inputs(s.id, ['queued', 'delivering', 'current']).length)
          this.#change(() => {
            this.#stuckOn(s, s.journal!);
            this.#store.saveSession(s);
          });
      }
      const wait = s.outage;
      if ((s.journal && s.stuck === s.journal) || s.stuck === 'kind_unavailable' || !wait || wait.notified) continue;
      const left = Math.max(wait.since, this.#boot) + 30000 - this.#now();
      if (left > 0) {
        delay = Math.min(delay, left);
        continue;
      }
      if (!s.inTurn && !this.#store.inputs(s.id, ['queued', 'delivering', 'current']).length) continue;
      this.#change(() => {
        wait.notified = wait.reason;
        this.#emit(s, { type: 'stuck', reason: wait.reason, ...(wait.migrating && { message: wait.message }) });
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
    if (!current || current.head !== this.cursor(machine)) return;
    this.#track(this.#recover(machine, current)).catch((e) => {
      if (this.#heads.get(machine) === current) this.unavailable(machine, 'runtime_unreachable', e.message);
      this.#log(e.message);
    });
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
    for (const s of this.#store.sessionsOn(machine, { open: true })) {
      if (s.drainUntil !== undefined) continue;
      if (this.#stopped || this.#heads.get(machine) !== current) return;
      if (s.operation && !s.process) await this.#startAgain(s);
      if (this.#heads.get(machine) !== current || this.#stopped) return;
      const deliveries = new Set(this.#store.inputs(s.id, ['delivering']).map((input) => input.delivery!));
      for (const delivery of s.journal ? [] : deliveries) {
        await this.#deliver(this.#session(s.id), delivery);
        if (this.#heads.get(machine) !== current || this.#stopped) return;
      }
      if (this.#heads.get(machine) !== current || this.#stopped) return;
    }
    if (this.#heads.get(machine) !== current || this.#stopped) return;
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
          if (s.journal) {
            s.retryJournal = { at: 0, delay: 0 };
            if (s.lastOutage?.notified) s.stuck = s.journal;
          }
          this.#store.saveSession(s);
        }
        if (s.closedAt === undefined) open.push(s.id);
        else if (s.closing && s.process) closing.push(s.id);
      }
    });
    for (const id of open) this.#schedule(id);
    for (const id of closing) this.#track(enqueue(this.#queues, id, () => this.#closeProcess(id)));
    current.ready();
  }
  // Every 10 seconds (see server.ts): reads again the stream of every machine in use whose reading stopped, as on an error; gives the agents
  // the inputs that wait, as for a machine that was offline, and starts again at its time an agent that could not be started (see
  // startFailed); closes the agents that sat idle for the idleExitAfter of their session (see suspend); closes the processes that closed
  // sessions still hold; and removes the sessions that closed more than 7 days ago, with their events. Never rejects.
  async tick() {
    if (this.#stopped) return;
    for (const machine of this.#paused.keys()) this.#notify(machine);
    for (const { machine, operation } of this.#store.openings()) {
      if (this.#paused.has(machine) || this.#opening.has(operation)) continue;
      this.#track(this.#cancelOpening(machine, operation).catch((e) => this.#log(e.message)));
    }
    for (const machine of this.#store.machinesInUse()) this.#follow(machine);
    for (const s of this.#store.sessions()) {
      if (this.#paused.has(s.spec.agent.machine)) continue;
      if (s.drainUntil !== undefined) continue;
      if (s.closedAt === undefined) {
        // A close of an idle agent that a stop cut short is done again before the inputs that wait, which it holds back.
        if (s.suspending || this.#idleTooLong(s)) this.#track(enqueue(this.#queues, s.id, () => this.#suspend(s.id)));
        // A close for a renew that a stop cut short is done again, as the close of an idle agent is.
        else if (s.renewing) this.#track(enqueue(this.#queues, s.id, () => this.#replace(s.id)));
        else if (s.journal || s.renew || this.#store.inputs(s.id, ['queued', 'delivering']).length)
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
    return {
      session: s.id,
      ...(s.repliesIncomplete && { repliesIncomplete: true as const }),
      spec: s.spec,
      ...(s.journalReason && { journalReason: s.journalReason }),
      status: s.outage?.notified && s.closedAt === undefined ? 'stuck' : statusOf(s, current.length > 0),
      current: current.map((input) => input.id),
      queued: queued.map((input) => input.id),
      replyTo,
      requests: s.requests,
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
  // A wait of the inputs (stuck, or a request that the agent opened) may last, so the consumers first hear what the agent said before it,
  // rather than only after the wait (see releaseHeld).
  #emit(s: SessionRecord, event: SessionEventBody) {
    if (event.type === 'stuck' || event.type === 'request.opened') this.#releaseHeld(s);
    const seq = this.#store.append(s.id, this.#now(), event);
    this.#handOn(s, event, seq);
    return seq;
  }

  // Hands on the reply segments of the turn of session s that were held until their phase was known (see SessionRecord.replies), within a
  // change: final, the segment that the turn named its final reply, as the final reply, and every other one as the progress that it was.
  // Each reaches each consumer that acts on it once: a consumer session gets it under the input id of the segment, and an external consumer,
  // which may have read past the segment, a telling of it after what it read, unless it read the segment itself as a subscriber (see
  // retellTo). A segment that waits for the machine to attribute it goes where it would have gone when it came: to the consumers of the
  // inputs that the turn continues, and nowhere when it continues none; its attribution hands it to the others later, as progress (see the
  // reply.attributed event).
  #releaseHeld(s: SessionRecord, final?: TurnReply) {
    for (const ref of s.replies ?? []) {
      if (!ref.held) continue;
      delete ref.held;
      if (ref.pending && !s.inherited?.length) continue;
      const reply = this.#store.reply(s.id, ref.seq);
      if (!reply) throw Error('missing held session reply');
      this.#handOn(s, ref === final ? asFinal(reply) : reply, ref.seq, ref.deliveries, true);
    }
  }

  // Hands event, the one with seq seq of session s, to each consumer that the inputs it is an outcome of name, once however many of its
  // inputs it answers, and to each session that subscribed to its type, once also when an input names it as well: an external consumer reads
  // it in its stream, a session gets it as an input (see handoffText). Every outcome of an input goes this way, so an outcome that the session
  // layer adds reaches the consumers as well. A consumer session that ended gets nothing. (External consumers read the events that they
  // subscribed to from the session's own events, see SessionStore.consumerEvents.)
  #handOn(s: SessionRecord, event: SessionEventBody, seq: number, deliveries?: string[], delayed = false) {
    const recipients = this.#consumersOf(s.id, this.#concerned(s, event, deliveries));
    for (const { consumer, types } of this.#store.subscriberSessions(s.id, seq)) {
      if (types.includes(event.type)) addRecipient(recipients, consumer);
    }
    if (event.type === 'reply' && !event.terminal)
      for (const external of this.#store.replyRelays(s.id, seq)) addRecipient(recipients, { external });
    if (delayed) this.#retellTo(s, event, seq, recipients);
    else this.#handToRecipients(s, event, seq, recipients);
  }

  #handToRecipients(s: SessionRecord, event: SessionEventBody, seq: number, recipients: Recipient[]) {
    for (const { consumer, inputs } of recipients) {
      if ('external' in consumer) this.#store.addReply(consumer.external, seq, s.id, inputs, consumer.continues);
      else {
        const projected =
          event.type === 'turn.ended' && event.withoutFinal && inputs.length
            ? { ...event, replied: !inputs.some((id) => event.withoutFinal!.includes(id)) }
            : event;
        this.#handToSession(s, projected, seq, consumer);
      }
    }
  }

  // The consumers of the outcomes of inputs of session id, each once, with the inputs that it knows them by: the consumer that an input
  // names, with the input's own id, and, for an input that continues others of the session (see send), the consumers of those, with their
  // ids, and so on back (see addRecipient).
  #consumersOf(id: string, inputs: InputRecord[]) {
    const consumers: Recipient[] = [];
    const seen = new Set<string>();
    const visit = (input: InputRecord) => {
      if (seen.has(input.id)) return;
      seen.add(input.id);
      if (input.replyTo) addRecipient(consumers, input.replyTo, input.id);
      for (const earlier of input.continues ?? []) {
        const continued = this.#store.input(id, earlier);
        if (continued) visit(continued);
      }
    };
    for (const input of inputs) visit(input);
    return consumers;
  }

  // The inputs of session s that event is an outcome of: those of the turn under way for a reply, those that it lists for the end of a turn
  // or a failure, and every input without an outcome for what keeps them all waiting; none for the other events. The confirmation that a
  // progress segment was the final reply is none's: the consumers of the inputs got the segment as the final reply (see releaseHeld), and it
  // stays for the readers of the session's own events.
  #concerned(s: SessionRecord, event: SessionEventBody, deliveries?: string[]): InputRecord[] {
    switch (event.type) {
      case 'reply': {
        const active = this.#store
          .inputs(s.id, ['current'])
          .filter((i) => !deliveries || (i.delivery && deliveries.includes(i.delivery)));
        return active.concat((s.inherited ?? []).map((id) => this.#store.input(s.id, id)!));
      }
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

  // Puts event of session s into the inbox of the consumer session, as an input that continues the inputs that the consumer names; briefly
  // for a brief consumer (see handoffText). Its id is made from the event, so that it is put there once, and says nothing to the layers
  // above.
  #handToSession(
    s: SessionRecord,
    event: SessionEventBody,
    seq: number,
    { session: consumer, continues, brief }: SessionConsumer,
  ) {
    const text = handoffText({ title: s.spec.title, id: s.id }, event, { brief: brief === true });
    if (text === undefined) return;
    const target = this.#store.session(consumer);
    if (!target || target.closedAt !== undefined || target.drainUntil !== undefined) {
      this.#log(`会话 ${s.id.slice(0, 8)} 的 ${event.type} 没有交给会话 ${consumer.slice(0, 8)}：它已经结束`, 'info');
      return;
    }
    const id = `handoff:${s.id}:${seq}`;
    if (this.#store.input(consumer, id)) return;
    const now = this.#now();
    this.#addInput(target, {
      session: consumer,
      id,
      text,
      state: 'queued',
      ...(continues && { continues }),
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
  #addInput(s: SessionRecord, input: InputRecord) {
    this.#store.addInput(input);
    if (s.journal) s.retryJournal = { at: 0, delay: 0 };
    delete s.startRetryAt;
    const waits: { seq: number; event: SessionEventBody }[] = [];
    for (const reason of [s.stuck, s.outage?.notified]) {
      if (!reason) continue;
      const stuck = this.#store
        .latestOfType(s.id, 'stuck')
        .find(({ event }) => 'reason' in event && event.reason === reason);
      if (stuck) waits.push(stuck);
    }
    if (s.requests.length) {
      const opened = this.#store.latestOfType(s.id, 'request.opened');
      for (const request of s.requests) {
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
    this.#retellTo(s, event, seq, this.#consumersOf(s.id, [input]));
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
      this.#store.addReply(consumer.external, retelling, s.id, inputs, consumer.continues);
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
  #follow(machine: string) {
    if ((this.#paused.has(machine) && !this.#heads.has(machine)) || this.#stopped || this.#loops.has(machine)) return;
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
        },
      })) {
        if (signal.aborted) return;
        this.#take(machine, event);
        this.#caughtUp(machine);
      }
    } catch (e) {
      if (signal.aborted) return;
      this.unavailable(machine, 'runtime_unreachable', e.message);
      this.#log(`读取机器 ${machine} 的运行时事件出错，下一次 tick 重新读，${e.message}`);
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
        case 'migration.notice':
        case 'stuck':
        case 'journal':
          // These handlers only consume display text or a status, never body identifiers.
          break;
        case 'started':
        case 'resume':
        case 'reply.attributed':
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
      case 'migration.notice': {
        // A 6A subscription cannot name this new event. Address only its
        // topic, without changing the subscription or attributing an answer.
        const seq = this.#store.append(s.id, this.#now(), { type: event.type, message: event.message });
        const consumer = this.#deps.migrationObserver?.(s.id);
        if (consumer) this.#store.addReply(consumer, seq, s.id, []);
        break;
      }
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
            if (s.outage?.local) delete s.outage;
            if (temporary) s.journalSince ??= this.#now();
            else delete s.journalSince;
            s.retryJournal = { at: 0, delay: 0 };
            mayBeFree = true;
          }
        }
        break;
      }
      case 'turn.started': {
        // A turn that starts before the one before it ended leaves no segment of that one held, which goes on as the progress that it was.
        // This comes first, while the inputs that it goes to are still those of that turn.
        this.#releaseHeld(s);
        s.parent = event.continuesTurnId;
        s.inherited = s.parent ? this.#store.inherited(s, s.parent) : [];
        const inputs = (event.deliveries ?? (event.input === undefined ? [] : [event.input])).flatMap((d) =>
          this.#moveDelivery(s.id, d, ['delivering', 'current'], 'current'),
        );
        // A native turn can start pages before its prompt marker. Show progress for
        // the outstanding batch, even if the delivery RPC has not returned. This
        // hint never moves an input or supplies recipients for a reply or outcome.
        if (event.input === undefined && event.deliveries === undefined && !s.parent) {
          const waiting = this.#store.inputs(s.id, ['current', 'delivering']);
          for (const i of waiting) if (i.delivery === waiting[0].delivery) inputs.push(i.id);
        }
        s.inTurn = true;
        delete s.replies;
        delete s.turnInterrupted;
        if (s.stuck === 'terminal') delete s.stuck;
        this.#emit(s, {
          type: 'turn.started',
          inputs,
          ...(event.turnId && { turnId: event.turnId }),
          ...(s.parent && { continuesTurnId: s.parent }),
        });
        break;
      }
      case 'reply.attributed': {
        // The process selected this session. A turn and original machine cursor
        // identify exactly one unresolved segment in it, even across restart.
        const ref = s.replies?.find(
          (r) => r.pending && r.pending.cursor === event.replyCursor && r.pending.turnId === event.turnId,
        );
        if (!ref) break;
        delete ref.pending;
        ref.deliveries = event.deliveries;
        for (const d of event.deliveries) this.#moveDelivery(s.id, d, ['delivering'], 'current');
        if (ref.held) {
          // A segment that is still held goes to the deliveries attributed now once its phase is known (see releaseHeld). One attributed
          // to no input stays with the readers of the session's own events, unless the turn continues inputs whose consumers get it.
          if (!event.deliveries.length && !s.inherited?.length) delete ref.held;
        } else if (event.deliveries.length) {
          const reply = this.#store.reply(s.id, ref.seq);
          if (!reply) throw Error('missing pending session reply');
          this.#handOn(s, reply, ref.seq, event.deliveries, true);
        }
        break;
      }
      case 'reply': {
        // A new segment of the turn tells that the one held before it was progress.
        this.#releaseHeld(s);
        const pending =
          event.attributionPending && !event.metadataTruncated && event.turnId
            ? { cursor: event.cursor, turnId: event.turnId }
            : undefined;
        const deliveries = event.deliveries ?? [];
        for (const d of deliveries) this.#moveDelivery(s.id, d, ['delivering'], 'current');
        const phase = event.phase ?? 'progress';
        const progress = phase === 'progress' ? (s.replies?.length ?? 0) + 1 : undefined;
        const terminal = !pending && !deliveries.length && !s.inherited?.length;
        const reply: SessionEventBody = {
          type: 'reply',
          text: event.text,
          phase,
          ...(terminal && { terminal: true as const }),
          ...(progress && { progress }),
          ...(s.parent && { continuesTurnId: s.parent }),
          ...((event.truncated || event.displayTruncated || event.sourceTruncated) && { truncated: true as const }),
        };
        // Direct subscribers see text now. Continuations already have recipients.
        const seq = this.#store.append(s.id, this.#now(), reply);
        const tracked = !event.metadataTruncated && s.inTurn && Boolean(pending || event.sourceId);
        // A progress segment that the end of the turn can name the final reply is held from the consumers that act on it until its phase
        // is known (see releaseHeld), so that each segment becomes one input of theirs, labelled as what it turned out to be, and no
        // confirmation without content follows it.
        const held = tracked && phase === 'progress' && !terminal;
        if (!held && (!pending || s.inherited?.length)) this.#handOn(s, reply, seq, deliveries);
        if (tracked)
          (s.replies ??= []).push({
            source: event.text.trim() ? JSON.stringify(event.sourceId) : undefined,
            seq,
            deliveries,
            progress,
            pending,
            ...(held && { held: true as const }),
          });
        break;
      }
      case 'tool': {
        const { process, at, cursor, ...tool } = event;
        this.#emit(s, tool);
        break;
      }
      case 'request.opened':
        s.requests = [...s.requests.filter((r) => r.id !== event.request.id), event.request];
        if (s.stuck === 'terminal') delete s.stuck;
        this.#emit(s, { type: 'request.opened', request: event.request });
        break;
      case 'request.closed':
        s.requests = s.requests.filter((r) => r.id !== event.request);
        this.#emit(s, { type: 'request.closed', request: event.request, how: event.how });
        mayBeFree = true;
        break;
      case 'stuck':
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
        // The segment held last goes on as the final reply when the turn names it, before the inputs have their outcome. The confirmation
        // that it was the final reply is only for the readers of the session's own events, who read the segment as progress when it came
        // (see concerned).
        this.#releaseHeld(s, final);
        if (final?.progress)
          this.#emit(s, {
            type: 'reply.confirmed',
            ...(!final.deliveries.length && !s.inherited?.length && { terminal: true as const }),
            progress: final.progress,
            ...(s.parent && { continuesTurnId: s.parent }),
          });
        const inputs = deliveries.flatMap((delivery) =>
          this.#moveDelivery(s.id, delivery, ['delivering', 'current'], 'done'),
        );
        // A handoff may itself continue an earlier input. Its consumer knows the earlier ID.
        const missing = inputs
          .map((id) => this.#store.input(s.id, id)!)
          .filter((input) => !final?.deliveries.includes(input.delivery!));
        const withoutFinal = [
          ...new Set([...missing.map((i) => i.id), ...this.#consumersOf(s.id, missing).flatMap((r) => r.inputs)]),
        ];
        if (event.turnId) this.#store.rememberTurn(s, event.turnId, [...new Set([...(s.inherited ?? []), ...inputs])]);
        this.#emit(s, {
          type: 'turn.ended',
          inputs,
          reason,
          ...(event.turnId && { turnId: event.turnId }),
          ...(event.continuesTurnId && { continuesTurnId: event.continuesTurnId }),
          ...(event.backgroundPending !== undefined && { backgroundPending: event.backgroundPending }),
          ...(final && { final: String(final.seq) }),
          ...(withoutFinal.length && { withoutFinal }),
          replied: Boolean(final) && !withoutFinal.length,
          interrupted: s.turnInterrupted === true || event.reason === 'unconfirmed',
          ...(event.reason === 'unconfirmed' && { unconfirmed: true as const }),
        });
        delete s.parent;
        delete s.inherited;
        s.inTurn = false;
        delete s.replies;
        delete s.turnInterrupted;
        if (s.stuck === 'terminal') delete s.stuck;
        if (s.renew?.handoff && inputs.includes(s.renew.handoff))
          this.#carry(
            s,
            final && !withoutFinal.includes(s.renew.handoff) ? this.#store.replyText(s.id, final.seq) : undefined,
          );
        mayBeFree = true;
        break;
      }
      case 'exited': {
        if (s.drainUntil !== undefined) {
          delete s.process;
          this.#closeRecord(s, s.closeReason!);
          break;
        }
        const suspending = s.suspending;
        this.#gone(s, event.deliveries);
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

  // An adopted process cannot be restarted. Keep its session open only while a delivery still needs
  // reconciliation, so that closing cannot overwrite the result of a delivery that reached the agent.
  #gone(s: SessionRecord, deliveries?: string[]) {
    this.#lose(s, 'exited', deliveries);
    if (adopted(s) && !this.#store.inputs(s.id, ['delivering']).length) this.#closeRecord(s, 'exited');
  }

  // The process of session s is gone: the requests of its agent close (see withdrawRequests), the inputs of its turn fail with reason, and
  // the session waits without a process for the next input, which starts the agent again (see pump). A renew that waited for the agent is
  // done with it, unless its handoff still waits to go to the agent on its present conversation, which then starts again for it.
  #lose(s: SessionRecord, reason: 'exited', deliveries?: string[]) {
    if (s.outage?.local) delete s.outage;
    this.#withdrawRequests(s);
    // The turn ends without a final reply: what the agent said in it goes on as progress before its inputs fail.
    this.#releaseHeld(s);
    // An exit can precede the delivery acknowledgement. Settle listed deliveries immediately.
    // Other in-flight deliveries await their response or reconciliation with this same process.
    if (s.replies?.some((r) => r.pending)) s.repliesUnattributed = true;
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
    delete s.inherited;
    delete s.process;
    delete s.suspending;
    delete s.renewing;
    s.inTurn = false;
    delete s.replies;
    delete s.turnInterrupted;
    if (s.stuck === 'terminal') delete s.stuck;
    if (s.renew && (s.renew.now || !this.#handoffWaits(s))) this.#renewed(s);
  }

  // The process of session s goes, within a change: every request that its agent waited on closes as withdrawn, before anything else of the
  // change, since nobody can answer it any more and whoever shows it as waiting must hear that it ended.
  #withdrawRequests(s: SessionRecord) {
    for (const request of s.requests) this.#emit(s, { type: 'request.closed', request: request.id, how: 'withdrawn' });
    s.requests = [];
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
      if (!s || s.closedAt !== undefined || s.drainUntil !== undefined || s.suspending || s.renewing) return;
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
          if (x.outage?.local) delete x.outage;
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
        this.#change(() => {
          this.#closeRecord(s, 'exited');
          this.#store.saveSession(s);
        });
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
  // ID on the original process until the machine returns a definitive result.
  async #deliver(s: SessionRecord, delivery: string, first = false): Promise<'on' | 'refused' | 'stop'> {
    const inputs = this.#delivering(s.id, delivery);
    if (inputs.length === 0) return 'on';
    const text = inputs.map((input) => input.text ?? '').join(inputSeparator);
    const target = s.process ?? s.exitedProcess;
    if (!target) throw Error('missing original delivery process');
    let result: DeliverResult;
    try {
      result = await this.#deps.runtime(s.spec.agent.machine).deliver(target, { id: delivery, text });
    } catch (e) {
      // An exit that settled this delivery also supersedes any late transport failure.
      if (this.#session(s.id).process !== s.process && !this.#delivering(s.id, delivery).length) return 'on';
      if (e.code === 'runtime_unreachable') {
        this.#waitForRuntime(s.id);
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
    if (this.#session(s.id).outage?.local)
      this.#update(s.id, (x) => {
        delete x.outage;
      });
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

  // The inputs of session s wait on reason, within a change: the consumers hear it once, until the wait ends or its reason changes.
  #stuckOn(s: SessionRecord, reason: StuckReason) {
    if (s.stuck === reason) return;
    s.stuck = reason;
    this.#emit(s, {
      type: 'stuck',
      reason,
      ...(reason === 'journal_paused' && s.journalReason && { journalReason: s.journalReason }),
    });
  }

  // Starts the agent of session s again, on its conversation when it has one and on a new one when that fails (see startResuming), and says
  // whether it runs (started), waits for its machine, which is offline, (waiting), or could not be started (failed, see startFailed). An
  // adopted session never gets here: it ends when its agent exits.
  async #startAgain(s: SessionRecord): Promise<'started' | 'waiting' | 'failed'> {
    this.#update(s.id, (x) => {
      this.#takeNextAgent(x);
      delete x.startRetryAt;
      x.starting = true;
      x.operation ??= uuid();
    });
    const starting = this.#session(s.id);
    const agent = starting.spec.agent;
    if (!('start' in agent)) return 'waiting';
    // The agent that configure gave may be on a machine whose events the session layer does not read yet.
    this.#follow(agent.machine);
    const runtime = this.#deps.runtime(agent.machine);
    const start = starting.conversation ? { ...agent.start, resume: starting.conversation } : agent.start;
    let started: StartedProcess;
    try {
      started = await this.#startResuming(runtime, start, starting.operation!);
    } catch (e) {
      if (['machine_offline', 'runtime_unreachable', 'kind_unavailable', 'timed_out'].includes(e.code)) {
        this.#change(() => {
          const x = this.#session(s.id);
          x.starting = false;
          if (e.code === 'kind_unavailable') {
            // A rejected registration is definitive for its operation, even when the integration can recover.
            delete x.operation;
            this.#stuckOn(x, 'kind_unavailable');
          }
          this.#store.saveSession(x);
        });
        if (!e.superseded && ['runtime_unreachable', 'timed_out'].includes(e.code)) this.#waitForRuntime(s.id);
        if (!e.superseded && e.code === 'machine_offline') this.unavailable(agent.machine, e.code, e.message);
        return 'waiting';
      }
      this.#update(s.id, (x) => {
        delete x.operation;
      });
      if (e.code === 'kind_unsupported') {
        this.#unsupported(s.id);
        return 'failed';
      }
      return this.#startFailed(s.id, e);
    }
    this.#change(() => {
      const x = this.#session(s.id);
      delete x.operation;
      if (x.outage?.local) delete x.outage;
      delete x.repliesUnattributed;
      x.process = started.process;
      x.starting = false;
      if (x.stuck === 'machine_offline' || x.stuck === 'start_failed' || x.stuck === 'kind_unavailable') delete x.stuck;
      if (started.resuming) x.resuming = started.resuming;
      if (started.lost) this.#resumeFailed(x, started.lost);
      this.#store.saveSession(x);
      this.#applyKept(x);
    });
    return 'started';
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
      if (s.outage?.local) delete s.outage;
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
      ...((reason === 'exited' || reason === 'closed') &&
        s.repliesUnattributed && { repliesUnattributed: true as const }),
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

  async #closeNow(id: string, how: CloseHow) {
    const s = this.#session(id);
    if (s.closedAt !== undefined || this.#stopped) return;
    if (s.drainUntil === undefined && s.process) {
      s.closeReason = how;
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
        while (!signal.aborted && !this.#stopped) {
          if (await this.#closeProcess(id)) return exit;
          if (signal.aborted || this.#stopped) return;
          const x = this.#session(id);
          if (!x.process || !x.replies?.some((r) => r.pending)) return;
          await sleep(1000, signal);
        }
      };
      try {
        await Promise.race([request(), exit, (this.#deps.sleep ?? sleep)(s.drainUntil - this.#now(), signal)]);
      } finally {
        timer.abort();
      }
    }
    if (this.#stopped) return;
    this.#change(() => {
      const x = this.#session(id);
      if (x.closedAt !== undefined) return;
      this.#closeRecord(x, x.closeReason ?? how);
      this.#store.saveSession(x);
    });
  }

  // Ends session s within a change, for reason: every input without an outcome fails as closed, and the session is closed. closeReason controls
  // how to dispose of a process still held after the deadline (see closeProcess).
  #closeRecord(s: SessionRecord, reason: string) {
    if (s.replies?.some((r) => r.pending)) s.repliesUnattributed = true;
    delete s.drainUntil;
    this.#withdrawRequests(s);
    // What the agent said in a turn that the close cut short goes on as progress before its inputs fail.
    this.#releaseHeld(s);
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
