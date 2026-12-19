import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import type { RuntimeEvent, RuntimeEventBody } from './agent-runtime.ts';

// The records of the polled runtime (see polled-runtime.ts), in tables of their own in the database of the control plane's state directory:
// the processes with where the polls left them, what deliver did with each input, and the events. Only this class reads and writes them,
// and every rule is in polled-runtime.ts. They go away when the machines keep these records themselves.

// The turn that a process works on: for the input with id input, or one typed in the terminal without one, which began when the agent was at
// state stateSeq and had given replySeq replies. joined lists the inputs typed into the turn while it was under way; stateSeq is then the
// state at which the latest of them was typed, so that the turn ends only once the agent has gone on after it.
// replyWaitSince is the first poll at the prompt without a reply sequence, kept across control plane restarts.
export type OpenTurn = {
  input?: string;
  stateSeq: number;
  replySeq: number;
  joined?: string[];
  replyWaitSince?: number;
};

// A process: its machine and the agent reference that the runtime gave it, what it started as (kind, cwd), and where the polls left it:
// - lastStateSeq: the highest state of the agent seen;
// - replySeq and toolCallSeq: the seqs of the latest reply and tool call already reported;
// - requests: the ids of the requests already reported open, and answered, those among them that norn answered;
// - turn: the turn under way, if any;
// - stuckAt: the state at which it was reported stuck, while it stays there;
// - resume: the conversation id last reported.
// attached marks the process of an agent that norn took over rather than started (see attach), which is let go of rather than closed when
// a restart cut its attach short. A process is starting until the agent is claimed, live while it runs, and exited after.
export type ProcessRecord = {
  process: string;
  machine: string;
  state: 'starting' | 'live' | 'exited';
  ref?: string;
  kind: string;
  cwd: string;
  attached?: true;
  lastStateSeq: number;
  replySeq: number;
  toolCallSeq?: number;
  requests: string[];
  answered?: string[];
  turn: OpenTurn | null;
  stuckAt?: number;
  resume?: string;
  exitedAt?: number;
};

// What deliver did with an input of a process: delivered, unknown (the text may or may not have reached the agent), or sending while the
// prompt is under way.
export type DeliveryState = 'sending' | 'delivered' | 'unknown';

type Row = Record<string, any>;

const schema = `
create table if not exists runtime_processes(
  process text primary key,
  machine text not null,
  state text not null,
  ref text,
  exited_at integer,
  data text not null);
create index if not exists runtime_processes_machine on runtime_processes(machine, state);
create table if not exists runtime_deliveries(
  process text not null,
  input text not null,
  state text not null,
  primary key(process, input));
create table if not exists runtime_events(
  seq integer primary key autoincrement,
  machine text not null,
  process text not null,
  at integer not null,
  type text not null,
  body text not null);
create index if not exists runtime_events_machine on runtime_events(machine, seq);`;

function processOf(row: Row): ProcessRecord {
  const data = JSON.parse(row.data);
  return {
    process: row.process,
    machine: row.machine,
    state: row.state,
    ...(row.ref !== null && { ref: row.ref }),
    ...(row.exited_at !== null && { exitedAt: row.exited_at }),
    ...data,
  };
}

// The fields of a process that have no column of their own.
function dataOf(p: ProcessRecord) {
  const { process, machine, state, ref, exitedAt, ...data } = p;
  return JSON.stringify(data);
}

function eventOf(row: Row): RuntimeEvent {
  const body = JSON.parse(row.body);
  return { process: row.process, at: row.at, cursor: String(row.seq), type: row.type, ...body };
}

export class PolledRuntimeStore {
  #db: DatabaseSync;

  // Opens the database at path, the one of the state directory (a file of a temporary directory for tests).
  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.exec(schema);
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
    this.#db.prepare(sql).run(...params);
  }

  // Writes process p as it is now, a new record or the change of one.
  saveProcess(p: ProcessRecord) {
    this.#run(
      'insert or replace into runtime_processes(process, machine, state, ref, exited_at, data) values(?, ?, ?, ?, ?, ?)',
      p.process,
      p.machine,
      p.state,
      p.ref ?? null,
      p.exitedAt ?? null,
      dataOf(p),
    );
  }

  process(id: string): ProcessRecord | undefined {
    return this.#all('select * from runtime_processes where process = ?', id).map(processOf)[0];
  }

  // The processes of machine in state.
  processes(machine: string, state: ProcessRecord['state']): ProcessRecord[] {
    return this.#all('select * from runtime_processes where machine = ? and state = ?', machine, state).map(processOf);
  }

  // The process of machine whose agent is ref and that has not exited.
  processByRef(machine: string, ref: string): ProcessRecord | undefined {
    const rows = this.#all(
      "select * from runtime_processes where machine = ? and ref = ? and state != 'exited'",
      machine,
      ref,
    );
    return rows.map(processOf)[0];
  }

  deleteProcess(id: string) {
    this.#run('delete from runtime_processes where process = ?', id);
    this.#run('delete from runtime_deliveries where process = ?', id);
  }

  delivery(process: string, input: string): DeliveryState | undefined {
    const rows = this.#all('select state from runtime_deliveries where process = ? and input = ?', process, input);
    return rows[0]?.state;
  }

  setDelivery(process: string, input: string, state: DeliveryState) {
    this.#run(
      'insert or replace into runtime_deliveries(process, input, state) values(?, ?, ?)',
      process,
      input,
      state,
    );
  }

  deleteDelivery(process: string, input: string) {
    this.#run('delete from runtime_deliveries where process = ? and input = ?', process, input);
  }

  // Appends an event of process on machine at time at.
  append(machine: string, process: string, at: number, event: RuntimeEventBody) {
    const { type, ...body } = event;
    this.#run(
      'insert into runtime_events(machine, process, at, type, body) values(?, ?, ?, ?, ?)',
      machine,
      process,
      at,
      type,
      JSON.stringify(body),
    );
  }

  // The events of machine after seq after, oldest first, at most limit.
  eventsAfter(machine: string, after: number, limit: number): RuntimeEvent[] {
    const rows = this.#all(
      'select * from runtime_events where machine = ? and seq > ? order by seq limit ?',
      machine,
      after,
      limit,
    );
    return rows.map(eventOf);
  }

  // Deletes the events from before time before, and the processes that exited before it with what deliver did with their inputs.
  prune(before: number) {
    this.tx(() => {
      this.#run('delete from runtime_events where at < ?', before);
      const exited = this.#all(
        "select process from runtime_processes where state = 'exited' and exited_at < ?",
        before,
      );
      for (const row of exited) this.deleteProcess(row.process);
    });
  }
}
