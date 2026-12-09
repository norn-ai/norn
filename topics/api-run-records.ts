import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import type { ApiRun } from '../store/state.ts';

// The records of the runs that services ask for through the interface (see ApiRuns). They grow with every run, each holds a reply of up to
// 16000 characters, and the state file is written whole at every save, so they live in the database of the task core, in a table of their own
// that only this class reads and writes, like the judgments of drafts (see Judgments). The indexes serve what is asked of them: the list of a
// configuration newest first, the runs that are not over, those that wait to be released, and the removal of those that ended long ago.

type Row = Record<string, any>;

const schema = `
create table if not exists api_runs(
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
  agent text,
  agent_name text not null,
  workspace_id text not null,
  cwd text,
  session text,
  state_seq integer,
  reply_seq integer,
  leftover integer not null default 0);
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
  'agent',
  'agent_name',
  'workspace_id',
  'cwd',
  'session',
  'state_seq',
  'reply_seq',
  'leftover',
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
    ...(r.reply !== null && { reply: r.reply }),
    ...(r.failure !== null && { failure: r.failure }),
    ...(r.reason !== null && { reason: r.reason }),
    ...(r.agent !== null && { agent: r.agent }),
    agentName: r.agent_name,
    workspaceId: r.workspace_id,
    ...(r.cwd !== null && { cwd: r.cwd }),
    ...(r.session !== null && { session: r.session }),
    ...(r.state_seq !== null && { stateSeq: r.state_seq }),
    ...(r.reply_seq !== null && { replySeq: r.reply_seq }),
    ...(r.leftover === 1 && { leftover: true as const }),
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
  run.agent ?? null,
  run.agentName,
  run.workspaceId,
  run.cwd ?? null,
  run.session ?? null,
  run.stateSeq ?? null,
  run.replySeq ?? null,
  run.leftover ? 1 : 0,
];

export class ApiRunRecords {
  #db: DatabaseSync;
  // Opens the database at path, the one of the task core (':memory:' for tests).
  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.exec(schema);
  }
  #all(sql: string, ...params: SQLInputValue[]): ApiRun[] {
    return (this.#db.prepare(sql).all(...params) as Row[]).map(runOf);
  }
  // Writes run as it is now, a new record or the change of one.
  save(run: ApiRun) {
    const marks = columns.map(() => '?').join(',');
    this.#db.prepare(`insert or replace into api_runs(${columns.join(',')}) values(${marks})`).run(...valuesOf(run));
  }
  find(id: string): ApiRun | undefined {
    return this.#all('select * from api_runs where id=?', id)[0];
  }
  // The runs that are not over, and those that are over but whose agent or workspace is not released yet.
  unfinished(): ApiRun[] {
    return this.#all("select * from api_runs where state in ('starting','running') or leftover=1");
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
    this.#db.prepare('delete from api_runs where ended_at is not null and ended_at < ? and leftover=0').run(before);
  }
}
