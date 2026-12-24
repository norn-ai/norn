import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ApiRunRecords } from './api-run-records.ts';
import { assert } from '../testing/fixtures.ts';
import type { ApiRun } from './contracts.ts';

// The table of runs as the releases from the session layer up to this one wrote it: the columns of this version and cursor, how far a run
// read the events of its session in the releases before the session layer read for the runs.
const withCursor = `create table api_runs(id text primary key, config_id text not null, config_name text not null, label text,
  machine_id text not null, kind text not null, state text not null, started_at integer not null, ended_at integer,
  timeout_ms integer not null, reply text, failure text, reason text, workspace_id text not null, cwd text, session text, cursor text,
  conversation text, releasing integer not null default 0);
  create index api_runs_started on api_runs(started_at);
  create index api_runs_config on api_runs(config_id, started_at);
  create index api_runs_state on api_runs(state);
  create index api_runs_ended on api_runs(ended_at);`;
const insertWithCursor = `insert into api_runs(id, config_id, config_name, label, machine_id, kind, state, started_at, ended_at,
  timeout_ms, reply, failure, reason, workspace_id, cwd, session, cursor, conversation, releasing)
  values(?, 'c1', '分级', null, 'm', 'claude', ?, 1000, ?, 900000, ?, null, null, ?, ?, ?, ?, ?, ?)`;

function database() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'norn-api-runs-'));
  return { file: path.join(dir, 'tasks.db'), close: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const columnsOf = (file: string) => {
  const db = new DatabaseSync(file);
  const names = (db.prepare('pragma table_info(api_runs)').all() as { name: string }[]).map((c) => c.name);
  db.close();
  return names;
};
const run = (id: string, more: Partial<ApiRun> = {}): ApiRun => ({
  id,
  configId: 'c1',
  configName: '分级',
  machineId: 'm',
  kind: 'claude',
  state: 'running',
  startedAt: 1000,
  timeoutMs: 900000,
  workspaceId: `api-run-${id}`,
  ...more,
});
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
  'background',
  'denials',
];

test('a table that the release before this one wrote opens with every run as it was, also when it is opened again, and takes new runs', async () => {
  const db = database();
  try {
    const old = new DatabaseSync(db.file);
    old.exec(withCursor);
    const insert = old.prepare(insertWithCursor);
    // A run on a session that is going on, and one that is done and still releases its session.
    insert.run('going', 'running', null, null, 'api-run-going', '/ws/going', 'session-going', '7', 'conv-going', 0);
    insert.run('done', 'done', 3000, '做完了', 'api-run-done', '/ws/done', 'session-done', '9', 'conv-done', 1);
    old.close();

    const records = new ApiRunRecords(db.file);
    assert.deepEqual(columnsOf(db.file), columns);
    const going = { ...run('going', { cwd: '/ws/going' }), session: 'session-going', conversation: 'conv-going' };
    const done = {
      ...run('done', { state: 'done', endedAt: 3000, reply: '做完了', cwd: '/ws/done' }),
      session: 'session-done',
      conversation: 'conv-done',
      releasing: true as const,
    };
    assert.deepEqual([records.find('going'), records.find('done')], [going, done]);
    records.save({ ...going, label: '重跑' });
    records.save(run('new', { session: 'session-new' }));

    const again = new ApiRunRecords(db.file);
    assert.deepEqual(again.find('going'), { ...going, label: '重跑' });
    assert.deepEqual(again.find('done'), done);
    assert.deepEqual(
      again
        .unfinished()
        .map((r) => r.id)
        .sort(),
      ['done', 'going', 'new'],
    );
  } finally {
    db.close();
  }
});

test('a new table has the columns of this version, and a run reads back as it was saved', async () => {
  const db = database();
  try {
    const records = new ApiRunRecords(db.file);
    assert.deepEqual(columnsOf(db.file), columns);
    const saved = run('r', {
      label: '分级',
      cwd: '/ws/r',
      session: 's',
      conversation: 'c',
      background: { turns: ['t1'], original: '先给结论' },
      denials: { count: 1, event: '7', interrupts: true, input: 'r/denied-1', turns: ['t2'] },
      releasing: true,
    });
    records.save(saved);
    assert.deepEqual(records.find('r'), saved);
    records.save({ ...saved, state: 'done', endedAt: 2000, reply: '好了' });
    records.save({ ...run('gone', { state: 'done', endedAt: 1500 }) });
    records.prune(1800);
    assert.deepEqual(
      records.list(undefined, 10).map((r) => r.id),
      ['r'],
    );
  } finally {
    db.close();
  }
});
