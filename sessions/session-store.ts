import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import type {
  AgentRequest,
  CloseHow,
  Consumer,
  SessionConsumer,
  SessionEvent,
  SessionEventBody,
  SessionEventType,
  SessionReport,
  SessionSpec,
  StartSpec,
  StuckReason,
} from './session-types.ts';

// The records of the session layer (see sessions.ts), in tables of their own in the database of the control plane's state directory: the
// sessions, their inputs, their events, the subscriptions of the external consumers and of the consumer sessions, the events handed to the
// external consumers that inputs named, how far each external consumer has been handed its events, and how far the session layer has read
// the event stream of each machine's runtime. Only this class reads and writes them, and every rule is in sessions.ts.

// A session as the session layer keeps it:
// - process: the process of its agent while it has one; starting while the agent starts or starts again.
// - replies keeps source references and membership for the active turn. The text stays in session_events. held marks a progress segment
//   whose hand-on to the consumers of its inputs waits until its phase is known: the next segment of the turn makes it progress, the end
//   of the turn makes it the final reply when the turn names it (see Sessions.releaseHeld). It is kept here, so that a restart keeps it.
// - requests: the requests that the agent waits on.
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
// - closedAt and closeReason: when and how the session ended (close or release); closing while its process is still to be closed or let go.
export type SessionRecord = {
  id: string;
  spec: SessionSpec;
  process?: string;
  repliesIncomplete?: true;
  exitedProcess?: string;
  starting: boolean;
  operation?: string;
  outage?: {
    local?: true;
    migrating?: boolean;
    since: number;
    reason: 'machine_offline' | 'runtime_unreachable';
    message: string;
    notified?: 'machine_offline' | 'runtime_unreachable';
  };
  lastOutage?: { since: number; recovered: number; notified?: 'machine_offline' | 'runtime_unreachable' };
  journal?: 'journal_gap' | 'journal_paused';
  journalReason?: string;
  journalSince?: number;
  retryJournal?: { at: number; delay: number };
  parent?: string;
  inherited?: string[];
  replies?: {
    source?: string;
    seq: number;
    deliveries: string[];
    progress?: number;
    pending?: { cursor: string; turnId: string };
    held?: true;
  }[];
  repliesUnattributed?: true;
  inTurn: boolean;

  turnInterrupted?: true;
  requests: AgentRequest[];
  stuck?: StuckReason;
  startRetryAt?: number;
  conversation?: string;
  resuming?: string;
  nextAgent?: { machine: string; start: StartSpec };
  report?: SessionReport;
  suspending?: boolean;
  renew?: { handoff?: string; carriedInput?: string; now?: true };
  renewing?: boolean;
  closing: boolean;
  createdAt: number;
  lastActiveAt: number;
  closedAt?: number;
  closeReason?: CloseHow;
  // Keep consuming through exited up to this deadline during explicit close.
  drainUntil?: number;
};

// An input of a session: queued while it waits, delivering while it is on its way to the agent in runtime input delivery, current in the
// turn under way, and done or failed once it has its outcome. Its text is kept only until then; replyTo is the consumer that gets its
// outcomes (see Sessions.send), and continues names the inputs of the same session whose consumers get them as well, for an input that
// brings back what came of an ask made while those inputs were worked on (see Consumer). into marks an input that goes into the running
// turn rather than waiting for it to end (see Sessions.send). ahead marks an input that goes before those that wait without the mark: the
// handoff of a renew, and what its turn carries to the new agent (see Sessions.renew).
export type InputState = 'queued' | 'delivering' | 'current' | 'done' | 'failed';
export type InputRecord = {
  session: string;
  id: string;
  text?: string;
  state: InputState;
  delivery?: string;
  replyTo?: Consumer;
  continues?: string[];
  into?: true;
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
  state text not null,
  delivery text,
  reply_to text,
  continues text,
  into_running_turn integer not null default 0,
  ahead integer not null default 0,
  at integer not null,
  primary key(session, id));
create table if not exists session_turns(
 session text not null, process text not null, turn text not null, inputs text not null,
 primary key(session,process,turn));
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
  relay_replies integer not null default 0,
  primary key(session, consumer));
create index if not exists session_subscriptions_consumer on session_subscriptions(consumer);
create table if not exists session_subscriber_sessions(
  session text not null,
  consumer text not null,
  continues text,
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
  continues text,
  primary key(consumer, seq));
create index if not exists session_replies_session on session_replies(session);
create table if not exists session_runtime_cursors(
  machine text primary key,
  cursor text not null);
create table if not exists session_consumer_cursors(
  consumer text primary key,
  seq integer not null);`;

function sessionOf(row: Row): SessionRecord {
  const data = JSON.parse(row.data);
  return {
    id: row.id,
    ...(row.process !== null && { process: row.process }),
    closing: row.closing === 1,
    createdAt: row.created_at,
    ...(row.closed_at !== null && { closedAt: row.closed_at }),
    ...data,
  };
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
    state: row.state,
    ...(row.delivery !== null && { delivery: row.delivery }),
    ...(row.reply_to !== null && { replyTo: JSON.parse(row.reply_to) }),
    ...(row.continues !== null && { continues: JSON.parse(row.continues) }),
    ...(row.into_running_turn === 1 && { into: true as const }),
    ...(row.ahead === 1 && { ahead: true as const }),
    at: row.at,
  };
}

// An event as an external consumer reads it: with the inputs of the consumer that it answers (answers), and the inputs that those named
// for the consumer to continue (continues), when it was handed to the consumer as their outcome.
function eventOf(row: Row): SessionEvent {
  const body = JSON.parse(row.body);
  const answers: string[] | undefined = row.answers === null ? undefined : JSON.parse(row.answers);
  if (row.type === 'turn.ended' && answers?.length && body.withoutFinal)
    body.replied = !answers.some((id) => body.withoutFinal.includes(id));
  return {
    session: row.session,
    at: row.at,
    cursor: String(row.seq),
    type: row.type,
    ...body,
    ...(answers && { for: answers }),
    ...(row.continues !== null && { continues: JSON.parse(row.continues) }),
  };
}

export class SessionStore {
  #db: DatabaseSync;
  // In memory, since the last call of takeReaders: the sessions that got events and the external consumers that were handed events or
  // subscribed, which is what can give an external consumer something new to read (see consumerEvents).
  #eventsAddedTo = new Set<string>();
  #consumersTouched = new Set<string>();

  // Opens the database at path, the one of the state directory (a file of a temporary directory for tests).
  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.exec(schema);
    this.#addInputColumns();
    this.#addEventColumns();
    this.#addReplyColumns();
    if (!this.#all('pragma table_info(session_subscriber_sessions)').some((row) => row.name === 'from_seq'))
      this.#db.exec('alter table session_subscriber_sessions add column from_seq integer not null default 0');
    if (!this.#all('pragma table_info(session_subscriptions)').some((row) => row.name === 'relay_replies'))
      this.#db.exec('alter table session_subscriptions add column relay_replies integer not null default 0');
  }

  // Adds the columns of the consumers of the inputs, of the inputs that an input continues, of the inputs that go into the running turn and
  // of those that go ahead to a database that the session layer wrote before inputs had them.
  #addInputColumns() {
    const columns = this.#all('pragma table_info(session_inputs)').map((row) => row.name);
    if (!columns.includes('reply_to')) this.#db.exec('alter table session_inputs add column reply_to text');
    if (!columns.includes('continues')) this.#db.exec('alter table session_inputs add column continues text');
    if (!columns.includes('into_running_turn'))
      this.#db.exec('alter table session_inputs add column into_running_turn integer not null default 0');
    if (!columns.includes('ahead'))
      this.#db.exec('alter table session_inputs add column ahead integer not null default 0');
  }

  // Adds the column of the event that an event tells again (see retell) to a database that the session layer wrote before events had it.
  #addEventColumns() {
    const columns = this.#all('pragma table_info(session_events)').map((row) => row.name);
    if (!columns.includes('retells')) this.#db.exec('alter table session_events add column retells integer');
  }

  // Adds the column of the inputs that an outcome handed to an external consumer continues to a database that the session layer wrote before
  // outcomes had it.
  #addReplyColumns() {
    const columns = this.#all('pragma table_info(session_replies)').map((row) => row.name);
    if (!columns.includes('continues')) this.#db.exec('alter table session_replies add column continues text');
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
  }

  session(id: string): SessionRecord | undefined {
    return this.#all('select * from sessions where id = ?', id).map(sessionOf)[0];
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
    this.#run('delete from session_turns where session = ?', id);
    this.#run('delete from session_events where session = ?', id);
    this.#run('delete from session_subscriptions where session = ?', id);
    this.dropSubscriberSessions(id);
    this.#run('delete from sessions where id = ?', id);
  }

  input(session: string, id: string): InputRecord | undefined {
    return this.#all('select * from session_inputs where session = ? and id = ?', session, id).map(inputOf)[0];
  }

  addInput(input: InputRecord) {
    this.#run(
      `insert into session_inputs(session, id, text, state, delivery, reply_to, continues, into_running_turn, ahead, at)
       values(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.session,
      input.id,
      input.text ?? null,
      input.state,
      input.delivery ?? null,
      input.replyTo ? JSON.stringify(input.replyTo) : null,
      input.continues ? JSON.stringify(input.continues) : null,
      input.into ? 1 : 0,
      input.ahead ? 1 : 0,
      input.at,
    );
  }

  saveInput(input: InputRecord) {
    this.#run(
      'update session_inputs set text = ?, state = ?, delivery = ? where session = ? and id = ?',
      input.text ?? null,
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

  // Appends an event of session at time at, and returns its seq.
  rememberTurn(s: SessionRecord, turn: string, inputs: string[]) {
    this.#run(
      'insert into session_turns(session,process,turn,inputs) values(?,?,?,?)',
      s.id,
      s.process!,
      turn,
      JSON.stringify(inputs),
    );
  }

  inherited(s: SessionRecord, turn: string): string[] {
    const row = this.#all(
      'select inputs from session_turns where session=? and process=? and turn=?',
      s.id,
      s.process!,
      turn,
    )[0];
    return row ? JSON.parse(row.inputs) : [];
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

  // Hands the event with seq seq of session to external consumer consumer, as the outcome of its inputs inputs, which named continues for it
  // to continue.
  addReply(consumer: string, seq: number, session: string, inputs: string[], continues?: string[]) {
    this.#consumersTouched.add(consumer);
    this.#run(
      'insert or ignore into session_replies(consumer, seq, session, inputs, continues) values(?, ?, ?, ?, ?)',
      consumer,
      seq,
      session,
      JSON.stringify(inputs),
      continues?.length ? JSON.stringify(continues) : null,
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

  // Appends a retelling of the event with seq seq, told as event, at the same time under the next seq, and returns that seq. event is the
  // event itself, or a reply segment that was held and is told as what it turned out to be (see Sessions.releaseHeld). Only the external
  // consumers that it is handed to read it (see addReply): the subscriptions to the session do not, so that they get nothing twice.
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
         select e.*, null as answers, null as continues from session_events e
         join session_subscriptions s on s.session = e.session
         where s.consumer = ? and e.seq > s.from_seq and e.seq > ? and e.retells is null
           and e.type in (select value from json_each(s.types))
           and not exists (select 1 from session_replies r where r.consumer = s.consumer and r.seq = e.seq)
         union all
         select e.*, r.inputs as answers, r.continues as continues from session_replies r
         join session_events e on e.seq = r.seq
         where r.consumer = ? and r.seq > ?)
       order by seq limit ?`,
      consumer,
      after,
      consumer,
      after,
      limit,
    );
    return rows.map(eventOf);
  }

  // Subscribes consumer to the events of types of session after seq fromSeq; a consumer that subscribed to it before stays as it was.
  subscribe(session: string, consumer: string, types: SessionEventType[], fromSeq: number, relay = false) {
    // A forwarding subscription must wait for attribution. Deliver these through
    // session_replies instead of reading the topic's immediate copy.
    const subscribed = relay ? types.filter((t) => t !== 'reply') : types;
    this.#consumersTouched.add(consumer);
    this.#run(
      'insert or ignore into session_subscriptions(session, consumer, types, from_seq,relay_replies) values(?, ?, ?, ?,?)',
      session,
      consumer,
      JSON.stringify(subscribed),
      fromSeq,
      relay ? 1 : 0,
    );
  }

  replyRelays(session: string, seq: number): string[] {
    return this.#all(
      'select consumer from session_subscriptions where session=? and relay_replies=1 and from_seq<?',
      session,
      seq,
    ).map((row) => row.consumer);
  }
  subscriptions(session: string): { consumer: string; types: SessionEventType[] }[] {
    const rows = this.#all(
      'select consumer, types,relay_replies from session_subscriptions where session = ? order by rowid',
      session,
    );
    return rows.map((row) => ({
      consumer: row.consumer,
      types: row.relay_replies ? ['reply', ...JSON.parse(row.types)] : JSON.parse(row.types),
    }));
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
      'insert or ignore into session_subscriber_sessions(session, consumer, continues, brief, types, from_seq) values(?, ?, ?, ?, ?, ?)',
      session,
      consumer.session,
      consumer.continues ? JSON.stringify(consumer.continues) : null,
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
        ...(row.continues !== null && { continues: JSON.parse(row.continues) }),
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
  // While another machine is offline, advance only link 23 positions. The final
  // receipt publishes this table in the same transaction that drops the polled records.
  #cursorTable() {
    return this.#all("select 1 from sqlite_schema where name='runtime_import_cursors'").length
      ? 'runtime_import_cursors'
      : 'session_runtime_cursors';
  }
  runtimeCursor(machine: string): string | undefined {
    return this.#all('select cursor from ' + this.#cursorTable() + ' where machine = ?', machine)[0]?.cursor;
  }

  setRuntimeCursor(machine: string, cursor: string) {
    this.#run('insert or replace into ' + this.#cursorTable() + '(machine, cursor) values(?, ?)', machine, cursor);
  }
}
