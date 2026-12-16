import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import type { ApiRun } from '../store/state.ts';

// The records of the runs that services ask for through the interface (see ApiRuns). They grow with every run, each holds a reply of up to
// 16000 characters, and the state file is written whole at every save, so they live in the database of the task core, in a table of their own
// that only this class reads and writes, like the judgments of drafts (see Judgments). The indexes serve what is asked of them: the list of a
// configuration newest first, the runs that are not over, those that wait to be released, and the removal of those that ended long ago.

type Row = Record<string, any>;

// The columns of the table: session is the run's session and conversation the id of its agent's conversation. cursor is how far a run read
// the events of its session in the releases before the session layer read for the runs. This version never writes it and reads it only for
// the migration (see oldCursors); it keeps it as the release before left it, so that after a rollback that release reads on from there.
const shape = `(
  id text primary key,
  config_id text not null,
  config_name text not null,
  label text,
  machine_id text not null,
  kind text not null,
  state text not null,
  started_at integer not null,
  ended_at integer,
  timeout_ms integer not null,
  reply text,
  failure text,
  reason text,
  workspace_id text not null,
  cwd text,
  session text,
  cursor text,
  conversation text,
  releasing integer not null default 0)`;
const indexes = `
create index if not exists api_runs_started on api_runs(started_at);
create index if not exists api_runs_config on api_runs(config_id, started_at);
create index if not exists api_runs_state on api_runs(state);
create index if not exists api_runs_ended on api_runs(ended_at);`;

const columns = [
  'id',
  'config_id',
  'config_name',
  'label',
  'machine_id',
  'kind',
  'state',
  'started_at',
  'ended_at',
  'timeout_ms',
  'reply',
  'failure',
  'reason',
  'workspace_id',
  'cwd',
  'session',
  'conversation',
  'releasing',
];

// The releases before this one wrote the table with the columns of the release before the session layer, which followed the agent of a run
// itself: agent (the agent still to be closed), agent_name, state_seq and reply_seq, session as the id of the agent's conversation and
// leftover for what was still to be released. The first release on the session layer added run_session (the run's session), cursor and
// releasing, and kept writing the columns before so that a rollback to the release before it would start; these are the columns that it
// added and that this version copies, which a table of the release before the session layer lacks.
const addedOnSessions: [string, string][] = [
  ['run_session', 'text'],
  ['cursor', 'text'],
  ['releasing', 'integer not null default 0'],
];
// The columns that this version writes and cursor, as a table of the releases before has them.
const copied = `id, config_id, config_name, label, machine_id, kind, state, started_at, ended_at, timeout_ms, reply, failure, reason,
  workspace_id, cwd, run_session, session, case when releasing = 1 or leftover = 1 then 1 else 0 end, cursor`;

function runOf(r: Row): ApiRun {
  return {
    id: r.id,
    configId: r.config_id,
    configName: r.config_name,
    ...(r.label !== null && { label: r.label }),
    machineId: r.machine_id,
    kind: r.kind,
    state: r.state,
    startedAt: r.started_at,
    ...(r.ended_at !== null && { endedAt: r.ended_at }),
    timeoutMs: r.timeout_ms,
    ...(r.reply !== null && { reply: r.reply }),
    ...(r.failure !== null && { failure: r.failure }),
    ...(r.reason !== null && { reason: r.reason }),
    workspaceId: r.workspace_id,
    ...(r.cwd !== null && { cwd: r.cwd }),
    ...(r.session !== null && { session: r.session }),
    ...(r.conversation !== null && { conversation: r.conversation }),
    ...(r.releasing === 1 && { releasing: true as const }),
  };
}

const valuesOf = (run: ApiRun): SQLInputValue[] => [
  run.id,
  run.configId,
  run.configName,
  run.label ?? null,
  run.machineId,
  run.kind,
  run.state,
  run.startedAt,
  run.endedAt ?? null,
  run.timeoutMs,
  run.reply ?? null,
  run.failure ?? null,
  run.reason ?? null,
  run.workspaceId,
  run.cwd ?? null,
  run.session ?? null,
  run.conversation ?? null,
  run.releasing ? 1 : 0,
];

export class ApiRunRecords {
  #db: DatabaseSync;
  // Opens the database at path, the one of the task core (':memory:' for tests), and rebuilds a table that a release before this one wrote
  // (see rebuild); abandon(machine, ref) takes over the agents that its runs still had to close.
  constructor(path: string, abandon?: (machine: string, ref: string) => void) {
    this.#db = new DatabaseSync(path);
    if (this.#columns().includes('agent_name')) this.#rebuild(abandon);
    this.#db.exec(`create table if not exists api_runs${shape};${indexes}`);
  }

  #columns() {
    return (this.#db.prepare('pragma table_info(api_runs)').all() as Row[]).map((c) => c.name as string);
  }

  // Rebuilds the table of a release before this one with the columns of this version, once. The agents that runs of the release before
  // the session layer still had to close go to abandon first, which has the runtime close them (see PolledRuntimes.abandon): it writes
  // through a connection of its own to the same database, which the transaction of the rebuild would block. A stop between the two hands
  // them over again, which closes each once. Then, in one transaction, the runs are copied into a table of the new shape, which takes the
  // place of the old one: the run's session from run_session, the conversation from session, and releasing from either releasing or
  // leftover.
  #rebuild(abandon: ((machine: string, ref: string) => void) | undefined) {
    const owed = this.#db.prepare('select machine_id, agent from api_runs where agent is not null').all() as Row[];
    for (const { machine_id, agent } of owed) abandon?.(machine_id, agent);
    const existing = this.#columns();
    this.#db.exec('begin');
    try {
      for (const [name, definition] of addedOnSessions) {
        if (!existing.includes(name)) this.#db.exec(`alter table api_runs add column ${name} ${definition}`);
      }
      this.#db.exec(`create table api_runs_rebuilt${shape}`);
      this.#db.exec(`insert into api_runs_rebuilt(${columns.join(',')}, cursor) select ${copied} from api_runs`);
      this.#db.exec('drop table api_runs');
      this.#db.exec('alter table api_runs_rebuilt rename to api_runs');
      this.#db.exec(indexes);
      this.#db.exec('commit');
    } catch (e) {
      this.#db.exec('rollback');
      throw e;
    }
  }

  // How far the runs that are not over read the events of their sessions, as the column cursor holds it from a release before the session
  // layer read for the runs. Transitional, for migrateConsumerCursors (see store/migration.ts).
  oldCursors(): { run: string; cursor: string }[] {
    const rows = this.#db
      .prepare("select id, cursor from api_runs where cursor is not null and state in ('starting','running')")
      .all() as Row[];
    return rows.map((row) => ({ run: row.id, cursor: row.cursor }));
  }

  #all(sql: string, ...params: SQLInputValue[]): ApiRun[] {
    return (this.#db.prepare(sql).all(...params) as Row[]).map(runOf);
  }
  // Writes run as it is now, a new record or the change of one. The change of one sets the columns of this version and leaves cursor as it
  // is (see shape).
  save(run: ApiRun) {
    const marks = columns.map(() => '?').join(',');
    const changes = columns
      .filter((column) => column !== 'id')
      .map((column) => `${column} = excluded.${column}`)
      .join(', ');
    this.#db
      .prepare(`insert into api_runs(${columns.join(',')}) values(${marks}) on conflict(id) do update set ${changes}`)
      .run(...valuesOf(run));
  }
  find(id: string): ApiRun | undefined {
    return this.#all('select * from api_runs where id=?', id)[0];
  }
  // The runs that are not over, and those that are over but have not released what they used yet.
  unfinished(): ApiRun[] {
    return this.#all("select * from api_runs where state in ('starting','running') or releasing=1");
  }
  // The runs newest first, of the configuration that config names by ID or name when it is given, at most limit.
  list(config: string | undefined, limit: number): ApiRun[] {
    if (config === undefined) return this.#all('select * from api_runs order by started_at desc limit ?', limit);
    return this.#all(
      'select * from api_runs where config_id=? or config_name=? order by started_at desc limit ?',
      config,
      config,
      limit,
    );
  }
  // Removes the records of the runs that ended before time.
  prune(before: number) {
    this.#db.prepare('delete from api_runs where ended_at is not null and ended_at < ? and releasing=0').run(before);
  }
}
