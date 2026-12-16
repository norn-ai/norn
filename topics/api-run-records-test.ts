import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ApiRunRecords } from './api-run-records.ts';
import { assert } from '../testing/fixtures.ts';
import type { ApiRun } from '../store/state.ts';

// The table of runs as the release before the session layer created it: it followed the agent of a run itself (agent, agent_name and the
// positions state_seq and reply_seq), session was the id of the agent's conversation, and leftover marked a run that still had something to
// release. The first release on the session layer added run_session (the run's session), cursor and releasing to it, and kept writing the
// columns before.
const beforeSessions = `create table api_runs(id text primary key, config_id text not null, config_name text not null, label text,
  machine_id text not null, kind text not null, state text not null, started_at integer not null, ended_at integer,
  timeout_ms integer not null, reply text, failure text, reason text, agent text, agent_name text not null,
  workspace_id text not null, cwd text, session text, state_seq integer, reply_seq integer, leftover integer not null default 0)`;
const firstOnSessions = `alter table api_runs add column run_session text;
  alter table api_runs add column cursor text;
  alter table api_runs add column releasing integer not null default 0;`;
const insertBeforeSessions = `insert into api_runs(id, config_id, config_name, label, machine_id, kind, state, started_at, ended_at,
  timeout_ms, reply, failure, reason, agent, agent_name, workspace_id, cwd, session, state_seq, reply_seq, leftover)
  values(?, 'c1', '分级', ?, 'm', 'claude', ?, 1000, ?, 900000, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
const insertOnSessions = `insert into api_runs(id, config_id, config_name, label, machine_id, kind, state, started_at, ended_at,
  timeout_ms, reply, failure, reason, agent, agent_name, workspace_id, cwd, session, state_seq, reply_seq, leftover, run_session, cursor,
  releasing) values(?, 'c1', '分级', null, 'm', 'claude', ?, 2000, ?, 900000, ?, null, null, ?, '', ?, ?, ?, null, null, ?, ?, ?, ?)`;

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
  'cursor',
  'conversation',
  'releasing',
];

test('a table of the first release on the session layer is rebuilt without the columns of the release before it: every run reads back as it was, the agents that runs of the release before still had are handed over to be closed, and opening it again changes nothing', async () => {
  const db = database();
  try {
    const old = new DatabaseSync(db.file);
    old.exec(beforeSessions);
    old.exec(firstOnSessions);
    const insert = old.prepare(insertOnSessions);
    // A run on a session that is going on, one that is done and still releases its session, and one that failed and released everything.
    insert.run(
      'going',
      'running',
      null,
      null,
      null,
      'api-run-going',
      '/ws/going',
      'conv-going',
      0,
      'session-going',
      '7',
      0,
    );
    insert.run(
      'done',
      'done',
      3000,
      '做完了',
      null,
      'api-run-done',
      '/ws/done',
      'conv-done',
      1,
      'session-done',
      '9',
      1,
    );
    insert.run('failed', 'failed', 3000, null, null, 'api-run-failed', null, null, 0, 'session-failed', '4', 0);
    // A run of the release before the session layer that was going on, with its agent, and one that ended with its agent still to close.
    insert.run('legacy', 'running', null, null, 'a9', 'api-run-legacy', '/ws/legacy', 'conv-legacy', 0, null, null, 0);
    insert.run('left', 'done', 3000, '早就做完了', 'a8', 'api-run-left', '/ws/left', 'conv-left', 1, null, null, 0);
    old.close();

    const abandoned: [string, string][] = [];
    const records = new ApiRunRecords(db.file, (machine, ref) => abandoned.push([machine, ref]));
    assert.deepEqual(abandoned, [
      ['m', 'a9'],
      ['m', 'a8'],
    ]);
    assert.deepEqual(columnsOf(db.file), columns);
    assert.deepEqual(records.find('going'), {
      ...run('going', { startedAt: 2000, cwd: '/ws/going' }),
      session: 'session-going',
      conversation: 'conv-going',
    });
    assert.deepEqual(records.find('done'), {
      ...run('done', { startedAt: 2000, state: 'done', endedAt: 3000, reply: '做完了', cwd: '/ws/done' }),
      session: 'session-done',
      conversation: 'conv-done',
      releasing: true,
    });
    assert.deepEqual(records.find('failed'), {
      ...run('failed', { startedAt: 2000, state: 'failed', endedAt: 3000 }),
      session: 'session-failed',
    });
    assert.deepEqual(records.find('legacy'), {
      ...run('legacy', { startedAt: 2000, cwd: '/ws/legacy' }),
      conversation: 'conv-legacy',
    });
    assert.deepEqual(records.find('left'), {
      ...run('left', { startedAt: 2000, state: 'done', endedAt: 3000, reply: '早就做完了', cwd: '/ws/left' }),
      conversation: 'conv-left',
      releasing: true,
    });
    assert.deepEqual(
      records
        .unfinished()
        .map((r) => r.id)
        .sort(),
      ['done', 'going', 'left', 'legacy'],
    );
    // How far the runs that are not over read in the release before stays in the column, for the migration (see migrateConsumerCursors)
    // and for a rollback to the release before, which reads on from there; this version saving a run leaves it as it is.
    records.save({ ...records.find('going')!, label: '重跑' });
    assert.deepEqual(records.oldCursors(), [{ run: 'going', cursor: '7' }]);
    records.save(run('new', { session: 'session-new' }));

    // Opened again, the table is as it is: nothing is handed over twice, and nothing is lost.
    const again = new ApiRunRecords(db.file, (machine, ref) => abandoned.push([machine, ref]));
    assert.equal(abandoned.length, 2);
    assert.deepEqual(columnsOf(db.file), columns);
    assert.deepEqual(
      again
        .list(undefined, 10)
        .map((r) => r.id)
        .sort(),
      ['done', 'failed', 'going', 'left', 'legacy', 'new'],
    );
    assert.deepEqual(again.find('done'), records.find('done'));
  } finally {
    db.close();
  }
});

test('a table of the release before the session layer is rebuilt the same way: its runs read back with their conversations, those that were releasing still are, and their agents are handed over to be closed', async () => {
  const db = database();
  try {
    const old = new DatabaseSync(db.file);
    old.exec(beforeSessions);
    const insert = old.prepare(insertBeforeSessions);
    insert.run(
      'going',
      '标签',
      'running',
      null,
      null,
      null,
      null,
      'a1',
      'n1',
      'api-run-going',
      '/ws/going',
      'conv-going',
      2,
      0,
      0,
    );
    insert.run(
      'done',
      null,
      'done',
      3000,
      '做完了',
      null,
      null,
      null,
      'n2',
      'api-run-done',
      '/ws/done',
      'conv-done',
      5,
      1,
      0,
    );
    insert.run(
      'left',
      null,
      'failed',
      3000,
      null,
      'timeout',
      '超时',
      'a3',
      'n3',
      'api-run-left',
      '/ws/left',
      null,
      4,
      0,
      1,
    );
    old.close();

    const abandoned: [string, string][] = [];
    const records = new ApiRunRecords(db.file, (machine, ref) => abandoned.push([machine, ref]));
    assert.deepEqual(abandoned, [
      ['m', 'a1'],
      ['m', 'a3'],
    ]);
    assert.deepEqual(columnsOf(db.file), columns);
    assert.deepEqual(records.find('going'), {
      ...run('going', { label: '标签', cwd: '/ws/going' }),
      conversation: 'conv-going',
    });
    assert.deepEqual(records.find('done'), {
      ...run('done', { state: 'done', endedAt: 3000, reply: '做完了', cwd: '/ws/done' }),
      conversation: 'conv-done',
    });
    assert.deepEqual(records.find('left'), {
      ...run('left', { state: 'failed', endedAt: 3000, failure: 'timeout', reason: '超时', cwd: '/ws/left' }),
      releasing: true,
    });
    assert.deepEqual(
      records
        .unfinished()
        .map((r) => r.id)
        .sort(),
      ['going', 'left'],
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
