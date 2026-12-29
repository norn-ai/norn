import { openDatabase } from '../store/sqlite.ts';
import type { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import type { ApiRun } from './contracts.ts';

// The records of the runs that services ask for through the interface (see ApiRuns). They grow with every run, each holds a reply of up to
// 16000 characters, and the state file is written whole at every save, so they live in the database of the task core, in a table of their own
// that only this class reads and writes, like the judgments of drafts (see Judgments). The indexes serve what is asked of them: the list of a
// configuration newest first, the runs that are not over, those that wait to be released, and the removal of those that ended long ago.

type Row = Record<string, any>;

// The columns of the table: session is the run's session and conversation the id of its agent's conversation.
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
  conversation text,
  releasing integer not null default 0,
  background text,
  denials text)`;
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
  'background',
  'denials',
  'failure',
  'reason',
  'workspace_id',
  'cwd',
  'session',
  'conversation',
  'releasing',
];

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
    ...(r.background !== null && { background: JSON.parse(r.background as string) }),
    ...(r.denials !== null && { denials: JSON.parse(r.denials as string) }),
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
  run.background ? JSON.stringify(run.background) : null,
  run.denials ? JSON.stringify(run.denials) : null,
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
  // Opens the database at path, the one of the task core (':memory:' for tests). A table that the releases before this one wrote still has
  // the column cursor, how far a run read the events of its session before the session layer read for the runs; no release reads it any
  // more, and it goes.
  constructor(path: string) {
    this.#db = openDatabase(path);
    if (this.#columns().includes('cursor')) this.#db.exec('alter table api_runs drop column cursor');
    this.#db.exec(`create table if not exists api_runs${shape};${indexes}`);
    for (const column of ['background', 'denials'])
      if (!this.#columns().includes(column)) this.#db.exec(`alter table api_runs add column ${column} text`);
  }

  #columns() {
    return (this.#db.prepare('pragma table_info(api_runs)').all() as Row[]).map((c) => c.name as string);
  }

  #all(sql: string, ...params: SQLInputValue[]): ApiRun[] {
    return (this.#db.prepare(sql).all(...params) as Row[]).map(runOf);
  }
  // Writes run as it is now, a new record or the change of one.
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
