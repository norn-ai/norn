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
  workspace_id text not null,
  cwd text,
  session text,
  cursor text,
  conversation text,
  leftover integer not null default 0,
  releasing integer not null default 0);
create index if not exists api_runs_started on api_runs(started_at);
create index if not exists api_runs_config on api_runs(config_id, started_at);
create index if not exists api_runs_state on api_runs(state);
create index if not exists api_runs_ended on api_runs(ended_at);`;

// The table as the previous version left it, when the runs followed their agents themselves, becomes the table of runs on sessions, once:
// session held the id of the agent's conversation, which is conversation now; the positions of the agent and its name go. agent stays for
// the runs whose agents are still to be closed (see ApiRuns.start), and leftover for the runs that are still to release what they used,
// which releasing says from now on.
const migration = `
alter table api_runs add column cursor text;
alter table api_runs add column conversation text;
alter table api_runs add column releasing integer not null default 0;
update api_runs set conversation = session, session = null;
alter table api_runs drop column agent_name;
alter table api_runs drop column state_seq;
alter table api_runs drop column reply_seq;`;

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
  'workspace_id',
  'cwd',
  'session',
  'cursor',
  'conversation',
  'leftover',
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
    ...(r.session !== null && { session: r.session }),
    ...(r.cursor !== null && { cursor: r.cursor }),
    ...(r.conversation !== null && { conversation: r.conversation }),
    // The previous version's leftover is what releasing says now.
    ...((r.releasing === 1 || r.leftover === 1) && { releasing: true as const }),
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
  run.workspaceId,
  run.cwd ?? null,
  run.session ?? null,
  run.cursor ?? null,
  run.conversation ?? null,
  0,
  run.releasing ? 1 : 0,
];

export class ApiRunRecords {
  #db: DatabaseSync;
  // Opens the database at path, the one of the task core (':memory:' for tests), and brings a table of the previous version up to date.
  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.exec(schema);
    this.#migrate();
  }
  #migrate() {
    const existing = (this.#db.prepare('pragma table_info(api_runs)').all() as Row[]).map((c) => c.name);
    if (existing.includes('conversation')) return;
    this.#db.exec('begin');
    try {
      this.#db.exec(migration);
      this.#db.exec('commit');
    } catch (e) {
      this.#db.exec('rollback');
      throw e;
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
