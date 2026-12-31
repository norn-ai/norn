import { openDatabase } from '../store/sqlite.ts';
import type { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import type { AgentRef } from '../machines/agent-runtime.ts';
import type {
  CloseHow,
  Consumer,
  PauseReason,
  RestartSettings,
  SessionConsumer,
  SessionEvent,
  SessionEventBody,
  SessionEventType,
  SessionReport,
  SessionSpec,
  StartSpec,
  StuckReason,
  WaitingRequest,
  TurnError,
} from './session-types.ts';

// The records of the session layer (see sessions.ts), in tables of their own in the database of the control plane's state directory: the
// sessions, their inputs, their events, the subscriptions of the external consumers and of the consumer sessions, the events handed to the
// external consumers that inputs named, how far each external consumer has been handed its events, and how far the session layer has read
// the event stream of each machine's runtime. Only this class reads and writes them, and every rule is in sessions.ts.

// A session as the session layer keeps it:
// - process: the process of its agent while it has one; starting while the agent starts or starts again.
// - replies: the segments of the turn under way, by their source, so that the end of the turn finds the one that it names its final reply,
//   which it names by seq (see the turn.ended event). The text stays in session_events.
// - requests: the requests that the agent waits on, with when each opened; answered: the ids of those among them whose answer the runtime
//   took and whose end it has not told yet, which nobody can answer again.
// - stuck: what the inputs wait on (see StuckReason), said once until it changes or the wait ends.
// - startRetryAt: when an agent that could not be started again is tried again (see SessionSpec.startRetryAfter); a new input tries at once.
// - conversation: the agent's conversation, which the agent starts again on. resuming: the conversation that the start of the process asked
//   to go on with, until the runtime said whether it did (see the started event).
// - nextAgent: the agent that the next start uses, which configure gave while a process of the agent before ran (see Sessions.configure).
// - report: the latest report of the session (see Sessions.end).
// - suspending: the session closes its agent, which sat idle (see Sessions.tick), and takes no input until the process exits.
// - renew: a renew waits for the agent's next turn boundary (see Sessions.renew): handoff is the input whose turn comes first, carried what
//   the agent replied in that turn, carriedInput the input that took that to the new agent once the turn ended, and now that the agent is
//   replaced without waiting (a later renew, or a handoff that failed). renewing: the session closes the agent to replace it, and takes no
//   input until the process exits.
// - reattach: the runtime restarted, which ended the process of the agent that the session took over, and the session waits for that agent to
//   be back: agent names it for the runtime (see the exited event), and since is when the wait began to count, which is again each time the
//   machine is back (see Sessions.reattach). operation is that of the takeover then, once it was asked for.
// - closeReason: how the session is to end (close or release), from when that was asked for (see Sessions.close). closedAt: when it ended;
//   closing while its process is still to be closed or let go.
export type SessionRecord = {
  id: string;
  spec: SessionSpec;
  process?: string;
  repliesIncomplete?: true;
  exitedProcess?: string;
  starting: boolean;
  operation?: string;
  // The settings chosen for this operation survive a lost answer. They become part of spec only when the start succeeds.
  restartSettings?: { operation: string; settings: RestartSettings };
  outage?: {
    since: number;
    reason: PauseReason;
    message: string;
    notified?: PauseReason;
  };
  lastOutage?: { since: number; recovered: number; notified?: PauseReason };
  journal?: 'journal_gap' | 'journal_paused';
  journalReason?: string;
  journalSince?: number;
  // Since when the deliveries, the starts or the takeovers of the session have failed on the machine with a failure of its own (detail), which
  // the session layer tries again at every tick; recorded as they begin to fail and as the failure changes, and gone once one goes through.
  deliveryFailure?: { since: number; detail: string };
  retryJournal?: { at: number; delay: number };
  parent?: string;
  replies?: { source?: string; seq: number; progress?: number }[];
  inTurn: boolean;
  // Delivery acknowledgements only mean the agent received the text.
  // The runtime's turn start and replies tell which deliveries belong to this turn.
  turnDeliveries?: string[];

  turnInterrupted?: true;
  lastTurnError?: TurnError;
  requests: WaitingRequest[];
  answered?: string[];
  stuck?: StuckReason;
  // When the inputs began to wait on stuck, for the machine waits (see Sessions.machineWaits) and for an agent that waits in its terminal.
  stuckSince?: number;
  startRetryAt?: number;
  conversation?: string;
  resuming?: string;
  nextAgent?: { machine: string; start: StartSpec };
  report?: SessionReport;
  suspending?: boolean;
  renew?: { handoff?: string; carriedInput?: string; now?: true };
  renewing?: boolean;
  reattach?: { agent: AgentRef; since: number };
  closing: boolean;
  createdAt: number;
  lastActiveAt: number;
  closedAt?: number;
  closeReason?: CloseHow;
  // Keep consuming through exited up to this deadline during explicit close.
  drainUntil?: number;
  // The consumer of what names no consumer of its own (see Sessions.open).
  defaultConsumer?: Consumer;
};

// A session without its spec, for what looks at many sessions and needs nothing of their specs (see SessionStore.outlines).
export type SessionOutline = Omit<SessionRecord, 'spec'>;

// An input of a session: queued while it waits, delivering while it is on its way to the agent in runtime input delivery, current in the turn
// under way, and done or failed once it has its outcome. Its text is kept only until then, and so are full, what the agent reads in place of
// text when it may, and note, what it reads behind either (see SessionInput); replyTo is the consumer that gets its outcomes (see Sessions.send). ahead marks an input that goes
// before those that wait without the mark: the handoff of a renew, and what its turn carries to the new agent (see Sessions.renew).
export type InputState = 'queued' | 'delivering' | 'current' | 'done' | 'failed';
export type InputRecord = {
  session: string;
  id: string;
  text?: string;
  full?: string;
  note?: string;
  state: InputState;
  delivery?: string;
  replyTo?: Consumer;
  ahead?: true;
  at: number;
};

type Row = Record<string, any>;

const schema = `
create table if not exists session_early(machine text, process text,event text);
create index if not exists early_process on session_early(machine,process);
create table if not exists session_opening(machine text,operation text primary key,session text,adopt integer);

create table if not exists sessions(
  id text primary key,
  machine text not null,
  process text,
  closing integer not null default 0,
  created_at integer not null,
  closed_at integer,
  data text not null);
create index if not exists sessions_process on sessions(process);
create table if not exists session_inputs(
  session text not null,
  id text not null,
  text text,
  full_text text,
  note text,
  state text not null,
  delivery text,
  reply_to text,
  ahead integer not null default 0,
  at integer not null,
  primary key(session, id));
create table if not exists session_events(
  seq integer primary key autoincrement,
  session text not null,
  at integer not null,
  type text not null,
  body text not null,
  retells integer);
create index if not exists session_events_session on session_events(session, seq);
create table if not exists session_subscriptions(
  session text not null,
  consumer text not null,
  types text not null,
  from_seq integer not null,
  primary key(session, consumer));
create index if not exists session_subscriptions_consumer on session_subscriptions(consumer);
create table if not exists session_subscriber_sessions(
  session text not null,
  consumer text not null,
  brief integer not null default 0,
  from_seq integer not null default 0,
  types text not null,
  primary key(session, consumer));
create index if not exists session_subscriber_sessions_consumer on session_subscriber_sessions(consumer);
create table if not exists session_replies(
  consumer text not null,
  seq integer not null,
  session text not null,
  inputs text not null,
  primary key(consumer, seq));
create index if not exists session_replies_session on session_replies(session);
create table if not exists session_runtime_cursors(
  machine text primary key,
  cursor text not null);
create table if not exists session_consumer_cursors(
  consumer text primary key,
  seq integer not null);`;

function sessionOf(row: Row): SessionRecord {
  const data = withoutOldFields(JSON.parse(row.data));
  return {
    id: row.id,
    ...(row.process !== null && { process: row.process }),
    closing: row.closing === 1,
    createdAt: row.created_at,
    ...(row.closed_at !== null && { closedAt: row.closed_at }),
    ...data,
  };
}

// The fields of a session that a release up to ad87d5b kept: those that held the replies of a turn back from the consumers of its inputs until
// it knew their phase and their inputs, and the inputs of the turn that a continuation continues, whose consumers got its replies. The record
// reads without them, and the next save drops them. So does an outage of the session alone (local), which a release up to e84b08f recorded
// when a delivery or a start of the session found the runtime out of reach: that is no outage of the machine, and the session tries again.
function withoutOldFields(
  data: Omit<SessionRecord, 'id' | 'closing' | 'createdAt' | 'outage'> & {
    repliesUnattributed?: true;
    inherited?: string[];
    outage?: SessionRecord['outage'] & { local?: true };
  },
) {
  delete data.repliesUnattributed;
  delete data.inherited;
  if (data.outage?.local) delete data.outage;
  if (data.replies) data.replies = data.replies.map(({ source, seq, progress }) => ({ source, seq, progress }));
  return data;
}

// Whether session s is open and its agent waits on something that it cannot give itself: a request, or a confirmation in its terminal.
function waitsOnAnswer(s: SessionRecord) {
  return s.closedAt === undefined && (s.requests.length > 0 || s.stuck === 'terminal');
}

// The fields of a session that have no column of their own.
function dataOf(s: SessionRecord) {
  const { id, process, closing, createdAt, closedAt, ...data } = s;
  return JSON.stringify(data);
}

function inputOf(row: Row): InputRecord {
  return {
    session: row.session,
    id: row.id,
    ...(row.text !== null && { text: row.text }),
    ...(row.full_text !== null && { full: row.full_text }),
    ...(row.note !== null && { note: row.note }),
    state: row.state,
    ...(row.delivery !== null && { delivery: row.delivery }),
    ...(row.reply_to !== null && { replyTo: JSON.parse(row.reply_to) }),
    ...(row.ahead === 1 && { ahead: true as const }),
    at: row.at,
  };
}

// An event as the session recorded it.
function eventOf(row: Row): SessionEvent {
  return { session: row.session, at: row.at, cursor: String(row.seq), type: row.type, ...JSON.parse(row.body) };
}

// An event as an external consumer reads it: with the inputs of the consumer that it answers (answers), when it was handed to the consumer
// as their outcome.
function consumerEventOf(row: Row): SessionEvent {
  const answers: string[] | undefined = row.answers === null ? undefined : JSON.parse(row.answers);
  return {
    ...eventOf(row),
    // What was handed to an external consumer as the default consumer of the session answers none of its inputs (see Sessions.consumersOf).
    ...(answers && answers.length > 0 && { for: answers }),
  };
}

export class SessionStore {
  #db: DatabaseSync;
  get database() {
    return this.#db;
  }
  // In memory, since the last call of takeReaders: the sessions that got events and the external consumers that were handed events or
  // subscribed, which is what can give an external consumer something new to read (see consumerEvents).
  #eventsAddedTo = new Set<string>();
  #consumersTouched = new Set<string>();
  // In memory, once waiting was called: the sessions that it names. Nothing after a transaction rolled back, whose writes it may have, so that
  // the next call reads the records again.
  #waiting?: Set<string>;

  // Opens the database at path, the one of the state directory (a file of a temporary directory for tests).
  constructor(path: string) {
    this.#db = openDatabase(path);
    this.#db.exec(schema);
    this.#addInputColumns();
    this.#addEventColumns();
    if (!this.#all('pragma table_info(session_subscriber_sessions)').some((row) => row.name === 'from_seq'))
      this.#db.exec('alter table session_subscriber_sessions add column from_seq integer not null default 0');
    this.#followFinalReplies();
    this.#forgetContinuedInputs();
  }

  // Up to ad87d5b an input could continue others of its session (continues), so that what its turn did reached their consumers too, and a
  // continuation reached the consumers of the turn that it continues (session_turns). Now whoever waits for more than the outcomes of one
  // input is the default consumer of the session (see Sessions.open) or subscribes to it, and the columns and the table of such a release
  // go, each once.
  #forgetContinuedInputs() {
    for (const table of ['session_inputs', 'session_replies', 'session_subscriber_sessions'])
      if (this.#all(`pragma table_info(${table})`).some((row) => row.name === 'continues'))
        this.#db.exec(`alter table ${table} drop column continues`);
    this.#db.exec('drop table if exists session_turns');
  }

  // Up to ad87d5b a consumer that followed the replies of another session got each segment: an external consumer marked relay_replies, which
  // the session layer handed every reply that had inputs, and a consumer session that subscribed to reply, which got each as an input. Now
  // a reply is the outcome of no input, and such a consumer follows the ends of the turns, which carry their final replies (see
  // Sessions.subscribe). The column marks a database of such a release: it goes once the subscriptions moved, in one transaction.
  #followFinalReplies() {
    if (!this.#all('pragma table_info(session_subscriptions)').some((row) => row.name === 'relay_replies')) return;
    this.tx(() => {
      for (const row of this.#all('select session, consumer, types from session_subscriptions where relay_replies = 1'))
        this.#run(
          'update session_subscriptions set types = ? where session = ? and consumer = ?',
          JSON.stringify(withTurnEnds(JSON.parse(row.types))),
          row.session,
          row.consumer,
        );
      for (const row of this.#all('select session, consumer, types from session_subscriber_sessions')) {
        const types: SessionEventType[] = JSON.parse(row.types);
        if (!types.includes('reply')) continue;
        this.#run(
          'update session_subscriber_sessions set types = ? where session = ? and consumer = ?',
          JSON.stringify(withTurnEnds(types.filter((type) => type !== 'reply'))),
          row.session,
          row.consumer,
        );
      }
      this.#db.exec('alter table session_subscriptions drop column relay_replies');
    });
  }

  // Adds the columns of the consumers of the inputs, of those that go ahead, of their full texts and of their notes to a database that the
  // session layer wrote before inputs had them. A release from before the full texts gives the agent the text, which is fit for any agent,
  // and one from before the notes gives it the input without its note. It drops the
  // column that marked the inputs that went into the running turn, from before every input went to the agent at once; a release from before
  // adds it again.
  #addInputColumns() {
    const columns = this.#all('pragma table_info(session_inputs)').map((row) => row.name);
    if (!columns.includes('reply_to')) this.#db.exec('alter table session_inputs add column reply_to text');
    if (columns.includes('into_running_turn'))
      this.#db.exec('alter table session_inputs drop column into_running_turn');
    if (!columns.includes('ahead'))
      this.#db.exec('alter table session_inputs add column ahead integer not null default 0');
    if (!columns.includes('full_text')) this.#db.exec('alter table session_inputs add column full_text text');
    if (!columns.includes('note')) this.#db.exec('alter table session_inputs add column note text');
  }

  // Adds the column of the event that an event tells again (see retell) to a database that the session layer wrote before events had it.
  #addEventColumns() {
    const columns = this.#all('pragma table_info(session_events)').map((row) => row.name);
    if (!columns.includes('retells')) this.#db.exec('alter table session_events add column retells integer');
  }

  // Runs fn in one transaction: all its writes land together or none does. fn must not await.
  tx<T>(fn: () => T): T {
    this.#db.exec('begin');
    try {
      const result = fn();
      this.#db.exec('commit');
      return result;
    } catch (e) {
      this.#db.exec('rollback');
      this.#waiting = undefined;
      throw e;
    }
  }

  #all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.#db.prepare(sql).all(...params) as Row[];
  }

  #run(sql: string, ...params: SQLInputValue[]) {
    return this.#db.prepare(sql).run(...params);
  }

  // Writes session s as it is now, a new record or the change of one.
  saveSession(s: SessionRecord) {
    // An upsert, not insert or replace, which would give the row a new rowid and change the order of the sessions.
    this.#run(
      `insert into sessions(id, machine, process, closing, created_at, closed_at, data) values(?, ?, ?, ?, ?, ?, ?)
       on conflict(id) do update set
         machine = excluded.machine,
         process = excluded.process,
         closing = excluded.closing,
         closed_at = excluded.closed_at,
         data = excluded.data`,
      s.id,
      s.spec.agent.machine,
      s.process ?? null,
      s.closing ? 1 : 0,
      s.createdAt,
      s.closedAt ?? null,
      dataOf(s),
    );
    if (waitsOnAnswer(s)) this.#waiting?.add(s.id);
    else this.#waiting?.delete(s.id);
  }

  session(id: string): SessionRecord | undefined {
    return this.#all('select * from sessions where id = ?', id).map(sessionOf)[0];
  }

  // Those of the sessions ids that are there, read in one statement for a view of many. They come without their specs: the instructions of the
  // agent are most of a record, and a view of hundreds of sessions would spend most of its time on reading them. A record that cannot be read
  // is left out, since it would fail the statement for all of them.
  outlines(ids: string[]): SessionOutline[] {
    const sql = `select id, process, closing, created_at, closed_at, json_remove(data, '$.spec') as data from sessions
       where id in (select value from json_each(?)) and json_valid(data)`;
    return this.#all(sql, JSON.stringify(ids)).map(sessionOf);
  }

  // Those of the sessions ids that have an input in the turn under way (state current), read in one statement as in outlines.
  withCurrentInput(ids: string[]): Set<string> {
    const sql = `select distinct session from session_inputs
       where state = 'current' and session in (select value from json_each(?))`;
    return new Set(this.#all(sql, JSON.stringify(ids)).map((row) => row.session));
  }

  // The session whose agent runs as process, open or closing.
  sessionByProcess(machine: string, process: string): SessionRecord | undefined {
    return this.#all('select * from sessions where machine=? and process = ?', machine, process).map(sessionOf)[0];
  }

  // Every session, the oldest first.
  sessions(): SessionRecord[] {
    return this.#all('select * from sessions order by created_at, rowid').map(sessionOf);
  }

  // The sessions of the agents of machine, the oldest first: every one, or only those that are open. What is done for one machine reads
  // these rather than every session, most of which ended and are of other machines.
  sessionsOn(machine: string, { open = false } = {}): SessionRecord[] {
    const sql = `select * from sessions where machine = ? ${open ? 'and closed_at is null' : ''} order by created_at, rowid`;
    return this.#all(sql, machine).map(sessionOf);
  }

  // The open sessions whose agent waits on a request or in its terminal. A page asks for them every few seconds, and nearly every session waits
  // on nothing, so the records are read once and from then on the set follows their writes. A session whose record cannot be read is among
  // them, so that whoever goes on to read it finds out.
  waiting(): ReadonlySet<string> {
    this.#waiting ??= new Set(
      this.#all('select * from sessions where closed_at is null')
        .filter((row) => {
          try {
            return waitsOnAnswer(sessionOf(row));
          } catch {
            return true;
          }
        })
        .map((row) => row.id),
    );
    return this.#waiting;
  }

  // The machines whose runtime has something for the sessions: an open session, or a process that is still to be closed.
  machinesInUse(): string[] {
    const rows = this.#all('select distinct machine from sessions where closed_at is null or closing = 1');
    return rows.map((row) => row.machine);
  }

  // The sessions that closed before time before and have no process left to close.
  closedBefore(before: number): string[] {
    const rows = this.#all('select id from sessions where closed_at < ? and closing = 0', before);
    return rows.map((row) => row.id);
  }

  // Removes session id with its inputs, its events, the subscriptions to it and its own as a consumer, and what it handed to external
  // consumers.
  deleteSession(id: string) {
    this.#run('delete from session_inputs where session = ?', id);
    this.#run('delete from session_replies where session = ?', id);
    this.#run('delete from session_events where session = ?', id);
    this.#run('delete from session_subscriptions where session = ?', id);
    this.dropSubscriberSessions(id);
    this.#run('delete from sessions where id = ?', id);
    this.#waiting?.delete(id);
  }

  input(session: string, id: string): InputRecord | undefined {
    return this.#all('select * from session_inputs where session = ? and id = ?', session, id).map(inputOf)[0];
  }

  addInput(input: InputRecord) {
    this.#run(
      `insert into session_inputs(session, id, text, full_text, note, state, delivery, reply_to, ahead, at)
       values(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.session,
      input.id,
      input.text ?? null,
      input.full ?? null,
      input.note ?? null,
      input.state,
      input.delivery ?? null,
      input.replyTo ? JSON.stringify(input.replyTo) : null,
      input.ahead ? 1 : 0,
      input.at,
    );
  }

  saveInput(input: InputRecord) {
    this.#run(
      'update session_inputs set text = ?, full_text = ?, note = ?, state = ?, delivery = ? where session = ? and id = ?',
      input.text ?? null,
      input.full ?? null,
      input.note ?? null,
      input.state,
      input.delivery ?? null,
      input.session,
      input.id,
    );
  }

  // The inputs of session in one of states, in the order in which they go to the agent: those that go ahead first, each part in the order in
  // which they came.
  inputs(session: string, states: InputState[]): InputRecord[] {
    const marks = states.map(() => '?').join(', ');
    const sql = `select * from session_inputs where session = ? and state in (${marks}) order by ahead desc, rowid`;
    return this.#all(sql, session, ...states).map(inputOf);
  }

  // The inputs of session that went to the agent in runtime input delivery, in the order of inputs.
  inputsOfDelivery(session: string, delivery: string): InputRecord[] {
    const sql = 'select * from session_inputs where session = ? and delivery = ? order by ahead desc, rowid';
    return this.#all(sql, session, delivery).map(inputOf);
  }

  replyText(session: string, seq: number): string | undefined {
    return this.reply(session, seq)?.text;
  }

  reply(session: string, seq: number): Extract<SessionEventBody, { type: 'reply' }> | undefined {
    const row = this.#all(
      "select body from session_events where session=? and seq=? and type='reply'",
      session,
      seq,
    )[0];
    return row ? { type: 'reply', ...JSON.parse(row.body) } : undefined;
  }

  // Appends an event of session at time at, and returns its seq.
  append(session: string, at: number, event: SessionEventBody): number {
    const { type, ...body } = event;
    this.#eventsAddedTo.add(session);
    const result = this.#run(
      'insert into session_events(session, at, type, body) values(?, ?, ?, ?)',
      session,
      at,
      type,
      JSON.stringify(body),
    );
    return Number(result.lastInsertRowid);
  }

  // Hands the event with seq seq of session to external consumer consumer, as the outcome of its inputs inputs.
  addReply(consumer: string, seq: number, session: string, inputs: string[]) {
    this.#consumersTouched.add(consumer);
    this.#run(
      'insert or ignore into session_replies(consumer, seq, session, inputs) values(?, ?, ?, ?)',
      consumer,
      seq,
      session,
      JSON.stringify(inputs),
    );
  }

  // The events of session of type type, the latest first, each with its seq; the retellings of events are not among them (see retell).
  latestOfType(session: string, type: SessionEventType): { seq: number; event: SessionEventBody }[] {
    const rows = this.#all(
      'select seq, type, body from session_events where session = ? and type = ? and retells is null order by seq desc',
      session,
      type,
    );
    return rows.map((row) => ({ seq: Number(row.seq), event: { type: row.type, ...JSON.parse(row.body) } }));
  }

  // Appends a retelling of the event with seq seq, told as event, at the same time under the next seq, and returns that seq. Only the
  // external consumers that it is handed to read it (see addReply): the subscriptions to the session do not, so that they get nothing twice.
  retell(seq: number, event: SessionEventBody): number {
    const { type, ...body } = event;
    const result = this.#run(
      `insert into session_events(session, at, type, body, retells)
       select session, at, ?, ?, seq from session_events where seq = ?`,
      type,
      JSON.stringify(body),
      seq,
    );
    return Number(result.lastInsertRowid);
  }

  // Whether external consumer consumer has the event with seq seq of session among its events (see consumerEvents): it was handed to it, or
  // a retelling of it was, or the consumer subscribed to its type of the session before it.
  heard(consumer: string, session: string, seq: number): boolean {
    const rows = this.#all(
      `select 1 from session_replies r join session_events e on e.seq = r.seq
         where r.consumer = ? and (r.seq = ? or e.retells = ?)
       union all
       select 1 from session_subscriptions s join session_events e on e.seq = ?
         where s.session = ? and s.consumer = ? and s.from_seq < e.seq
           and e.type in (select value from json_each(s.types))`,
      consumer,
      seq,
      seq,
      seq,
      session,
      consumer,
    );
    return rows.length > 0;
  }

  // The external consumers that the writes since the last call may have given something new to read: those handed an event or subscribed,
  // and those that subscribed to a session that got an event. A write that rolled back may be among them, which costs a reading that finds
  // nothing.
  takeReaders(): string[] {
    const readers = new Set(this.#consumersTouched);
    for (const session of this.#eventsAddedTo)
      for (const row of this.#all('select consumer from session_subscriptions where session = ?', session))
        readers.add(row.consumer);
    this.#eventsAddedTo.clear();
    this.#consumersTouched.clear();
    return [...readers];
  }

  // The seq of the latest event, or 0 when there is none.
  lastSeq(): number {
    return this.#all('select max(seq) as seq from session_events')[0].seq ?? 0;
  }

  // The events of consumer after seq after, oldest first, at most limit: those that it subscribed to (of its sessions, of the types it asked
  // for, after it subscribed, without the retellings), and those that were handed to it as the outcomes of its inputs, with the inputs that
  // each answers. An event that is both comes once, with its inputs.
  consumerEvents(consumer: string, after: number, limit: number): SessionEvent[] {
    const rows = this.#all(
      `select * from (
         select e.*, null as answers from session_events e
         join session_subscriptions s on s.session = e.session
         where s.consumer = ? and e.seq > s.from_seq and e.seq > ? and e.retells is null
           and e.type in (select value from json_each(s.types))
           and not exists (select 1 from session_replies r where r.consumer = s.consumer and r.seq = e.seq)
         union all
         select e.*, r.inputs as answers from session_replies r
         join session_events e on e.seq = r.seq
         where r.consumer = ? and r.seq > ?)
       order by seq limit ?`,
      consumer,
      after,
      consumer,
      after,
      limit,
    );
    return rows.map(consumerEventOf);
  }

  // At most limit events of session of types, or of every type, without the retellings, which are copies for external consumers (see
  // retell): those right before seq before, or the latest when neither before nor after is given, the latest first; or those right after
  // seq after, the oldest first. The query walks the index of the events of the session from where it starts and stops once it has limit
  // of them, so that a page costs about the events that it skips, not every event of the session.
  sessionEvents(
    session: string,
    { types, before, after, limit }: { types?: SessionEventType[]; before?: number; after?: number; limit: number },
  ): SessionEvent[] {
    const conditions = ['session = ?', 'retells is null'];
    const params: SQLInputValue[] = [session];
    if (types) {
      conditions.push('type in (select value from json_each(?))');
      params.push(JSON.stringify(types));
    }
    if (before !== undefined) {
      conditions.push('seq < ?');
      params.push(before);
    }
    if (after !== undefined) {
      conditions.push('seq > ?');
      params.push(after);
    }
    const order = after === undefined ? 'desc' : 'asc';
    const sql = `select * from session_events where ${conditions.join(' and ')} order by seq ${order} limit ?`;
    return this.#all(sql, ...params, limit).map(eventOf);
  }

  // Subscribes consumer to the events of types of session after seq fromSeq; a consumer that subscribed to it before stays as it was.
  subscribe(session: string, consumer: string, types: SessionEventType[], fromSeq: number) {
    this.#consumersTouched.add(consumer);
    this.#run(
      'insert or ignore into session_subscriptions(session, consumer, types, from_seq) values(?, ?, ?, ?)',
      session,
      consumer,
      JSON.stringify(types),
      fromSeq,
    );
  }

  // The external consumers that subscribed to session, with the types of events that each reads, in the order in which they subscribed.
  subscriptions(session: string): { consumer: string; types: SessionEventType[] }[] {
    const rows = this.#all(
      'select consumer, types from session_subscriptions where session = ? order by rowid',
      session,
    );
    return rows.map((row) => ({ consumer: row.consumer, types: JSON.parse(row.types) }));
  }

  // Ends the subscription of external consumer consumer to session.
  unsubscribe(session: string, consumer: string) {
    this.#run('delete from session_subscriptions where session = ? and consumer = ?', session, consumer);
  }

  // Ends every subscription of external consumer consumer, and removes what was handed to it and how far it got.
  forget(consumer: string) {
    this.#run('delete from session_subscriptions where consumer = ?', consumer);
    this.#run('delete from session_replies where consumer = ?', consumer);
    this.#run('delete from session_consumer_cursors where consumer = ?', consumer);
  }

  // The seq of the last event that external consumer consumer was handed, 0 before the first.
  consumerCursor(consumer: string): number {
    return this.#all('select seq from session_consumer_cursors where consumer = ?', consumer)[0]?.seq ?? 0;
  }

  setConsumerCursor(consumer: string, seq: number) {
    this.#run(
      'insert into session_consumer_cursors(consumer, seq) values(?, ?) on conflict(consumer) do update set seq = excluded.seq',
      consumer,
      seq,
    );
  }

  // Subscribes consumer, a session, to the events of types of session; a consumer that subscribed to it before stays as it was.
  subscribeSession(session: string, consumer: SessionConsumer, types: SessionEventType[]) {
    this.#run(
      'insert or ignore into session_subscriber_sessions(session, consumer, brief, types, from_seq) values(?, ?, ?, ?, ?)',
      session,
      consumer.session,
      consumer.brief ? 1 : 0,
      JSON.stringify(types),
      this.lastSeq(),
    );
  }

  // Ends the subscription of session consumer to session.
  unsubscribeSession(session: string, consumer: string) {
    this.#run('delete from session_subscriber_sessions where session = ? and consumer = ?', session, consumer);
  }

  // The sessions that subscribed to session, in the order in which they subscribed, with the types that each asked for.
  subscriberSessions(
    session: string,
    seq = Number.MAX_SAFE_INTEGER,
  ): { consumer: SessionConsumer; types: SessionEventType[] }[] {
    const rows = this.#all(
      'select * from session_subscriber_sessions where session = ? and from_seq < ? order by rowid',
      session,
      seq,
    );
    return rows.map((row) => ({
      consumer: {
        session: row.consumer,
        ...(row.brief === 1 && { brief: true }),
      },
      types: JSON.parse(row.types),
    }));
  }

  // Ends every subscription of a session to session id, and every subscription of id to other sessions.
  dropSubscriberSessions(id: string) {
    this.#run('delete from session_subscriber_sessions where session = ? or consumer = ?', id, id);
  }

  // A process may emit its first events before the response to start or attach arrives.
  keep(machine: string, event: import('../machines/agent-runtime.ts').RuntimeEvent) {
    if (
      !this.#all(
        `select 1 from session_opening where machine=? union all select 1 from sessions
 where machine=? and json_extract(data,'$.operation') is not null limit 1`,
        machine,
        machine,
      ).length
    )
      return;
    this.#run('insert into session_early values(?,?,?)', machine, event.process, JSON.stringify(event));
  }
  take(machine: string, process: string): import('../machines/agent-runtime.ts').RuntimeEvent[] {
    const events = this.#all(
      'select event from session_early where machine=? and process=? order by rowid',
      machine,
      process,
    );
    this.#run('delete from session_early where machine=? and process=?', machine, process);
    return events.map((row) => JSON.parse(row.event));
  }
  opening(machine: string, id: string, operation: string, adopt: boolean) {
    this.#run('insert into session_opening values(?,?,?,?)', machine, operation, id, +adopt);
  }
  openings(machine?: string) {
    if (machine === undefined) return this.#all('select * from session_opening');
    return this.#all('select * from session_opening where machine=?', machine);
  }
  opened(operation: string) {
    this.#run(
      `delete from session_early where (machine,process) in (
 select machine,process from session_early where json_extract(event,'$.operationId') in (?,?))`,
      operation,
      operation + '/fresh',
    );
    this.#run('delete from session_opening where operation=?', operation);
  }
  runtimeCursor(machine: string): string | undefined {
    return this.#all('select cursor from session_runtime_cursors where machine = ?', machine)[0]?.cursor;
  }

  setRuntimeCursor(machine: string, cursor: string) {
    this.#run('insert or replace into session_runtime_cursors(machine, cursor) values(?, ?)', machine, cursor);
  }
}

// types, with turn.ended among them once.
function withTurnEnds(types: SessionEventType[]): SessionEventType[] {
  return types.includes('turn.ended') ? types : [...types, 'turn.ended'];
}
