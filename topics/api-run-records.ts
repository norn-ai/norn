import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import type { ApiRun } from '../store/state.ts';

// The records of the runs that services ask for through the interface (see ApiRuns). They grow with every run, each holds a reply of up to
// 16000 characters, and the state file is written whole at every save, so they live in the database of the task core, in a table of their own
// that only this class reads and writes, like the judgments of drafts (see Judgments). The indexes serve what is asked of them: the list of a
// configuration newest first, the runs that are not over, those that wait to be released, and the removal of those that ended long ago.

type Row = Record<string, any>;

// The table keeps the columns of the previous version, which followed the agents of its runs itself, so that a rollback to it (norn update
// --to an earlier release) still starts: it saves its runs with all of its columns, and reads session as the id of the agent's
// conversation. This version only adds columns, and writes the previous version's columns so that it can read them:
// - session is the id of the agent's conversation (conversation in a run), as it was; run_session is the run's session.
// - agent_name, state_seq and reply_seq are the previous version's alone: this version writes an empty name and no positions.
// - agent is the agent that the previous version recorded for a run, which is still to be closed (see ApiRuns.release).
// - leftover is what the previous version still has to release; this version writes releasing there too, so that after a rollback the
//   previous version removes the workspaces of the runs that were releasing, and reads it as releasing for the runs that it wrote.
// Step 2 of the session layer, once no release before this one is rolled back to, drops agent, agent_name, state_seq, reply_seq and
// leftover, and names session conversation and run_session session.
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
  leftover integer not null default 0,
  run_session text,
  cursor text,
  releasing integer not null default 0);
create index if not exists api_runs_started on api_runs(started_at);
create index if not exists api_runs_config on api_runs(config_id, started_at);
create index if not exists api_runs_state on api_runs(state);
create index if not exists api_runs_ended on api_runs(ended_at);`;

// The columns that this version adds to the table of the previous version, with their definitions.
const added: [string, string][] = [
  ['run_session', 'text'],
  ['cursor', 'text'],
  ['releasing', 'integer not null default 0'],
];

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
  'run_session',
  'cursor',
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
    ...(r.reply !== null && { reply: r.reply }),
    ...(r.failure !== null && { failure: r.failure }),
    ...(r.reason !== null && { reason: r.reason }),
    ...(r.agent !== null && { agent: r.agent }),
    workspaceId: r.workspace_id,
    ...(r.cwd !== null && { cwd: r.cwd }),
    ...(r.run_session !== null && { session: r.run_session }),
    ...(r.cursor !== null && { cursor: r.cursor }),
    ...(r.session !== null && { conversation: r.session }),
    ...((r.releasing === 1 || r.leftover === 1) && { releasing: true as const }),
  };
}

const valuesOf = (run: ApiRun): SQLInputValue[] => {
  const releasing = run.releasing ? 1 : 0;
  return [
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
    '',
    run.workspaceId,
    run.cwd ?? null,
    run.conversation ?? null,
    null,
    null,
    releasing,
    run.session ?? null,
    run.cursor ?? null,
    releasing,
  ];
};

export class ApiRunRecords {
  #db: DatabaseSync;
  // Opens the database at path, the one of the task core (':memory:' for tests), and adds the columns of this version to a table of the
  // previous version.
  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.exec(schema);
    const existing = (this.#db.prepare('pragma table_info(api_runs)').all() as Row[]).map((c) => c.name);
    for (const [name, definition] of added) {
      if (!existing.includes(name)) this.#db.exec(`alter table api_runs add column ${name} ${definition}`);
    }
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
  // The runs that are not over, and those that are over but have not released what they used yet.
  unfinished(): ApiRun[] {
    return this.#all("select * from api_runs where state in ('starting','running') or releasing=1 or leftover=1");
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
    this.#db
      .prepare('delete from api_runs where ended_at is not null and ended_at < ? and releasing=0 and leftover=0')
      .run(before);
  }
}
