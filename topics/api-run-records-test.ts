import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ApiRunRecords } from './api-run-records.ts';
import { assert } from '../testing/fixtures.ts';
import type { ApiRun } from '../store/state.ts';

// The table of runs as the previous version creates it, and the statement with which it saves a run: after a rollback (norn update --to an
// earlier release) the previous version opens the same table and saves its runs with it.
const previousSchema = `create table api_runs(id text primary key, config_id text not null, config_name text not null, label text,
  machine_id text not null, kind text not null, state text not null, started_at integer not null, ended_at integer,
  timeout_ms integer not null, reply text, failure text, reason text, agent text, agent_name text not null,
  workspace_id text not null, cwd text, session text, state_seq integer, reply_seq integer, leftover integer not null default 0)`;
const previousSave = `insert or replace into api_runs(id, config_id, config_name, label, machine_id, kind, state, started_at, ended_at,
  timeout_ms, reply, failure, reason, agent, agent_name, workspace_id, cwd, session, state_seq, reply_seq, leftover)
  values(?, 'c1', '分级', null, 'm', 'claude', ?, 1000, null, 900000, null, null, null, ?, ?, ?, ?, ?, ?, ?, ?)`;

function database() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'norn-api-runs-'));
  return { file: path.join(dir, 'tasks.db'), close: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const run = (id: string, more: Partial<ApiRun> = {}): ApiRun => ({
  id,
  configId: 'c1',
  configName: '分级',
  machineId: 'm',
  kind: 'claude',
  state: 'running',
  startedAt: 2000,
  timeoutMs: 900000,
  workspaceId: `api-run-${id}`,
  ...more,
});

test('the records stay readable and writable by the previous version, so that a rollback starts: it saves its runs, and reads the conversation of every run', async () => {
  const db = database();
  try {
    const previous = new DatabaseSync(db.file);
    previous.exec(previousSchema);
    previous
      .prepare(previousSave)
      .run('old', 'done', null, 'api-run-old', 'api-run-old', '/ws/old', 'conv-old', null, null, 0);
    previous.close();

    const records = new ApiRunRecords(db.file);
    records.save(run('new', { cwd: '/ws/new', session: 'session-new', cursor: '7', conversation: 'conv-new' }));
    assert.deepEqual(
      [records.find('old')?.conversation, records.find('new')?.session, records.find('new')?.conversation],
      ['conv-old', 'session-new', 'conv-new'],
    );

    // The previous version, after a rollback: it reads every run with a name and the id of its conversation, and saves its own runs.
    const rolledBack = new DatabaseSync(db.file);
    rolledBack.exec(previousSchema.replace('create table', 'create table if not exists'));
    const rows = rolledBack.prepare('select id, agent_name, session from api_runs order by id').all();
    assert.deepEqual(
      rows.map((r) => [r.id, typeof r.agent_name, r.session]),
      [
        ['new', 'string', 'conv-new'],
        ['old', 'string', 'conv-old'],
      ],
    );
    rolledBack
      .prepare(previousSave)
      .run('new', 'failed', null, 'api-run-new', 'api-run-new', '/ws/new', 'conv-new', 3, 1, 1);
    rolledBack
      .prepare(previousSave)
      .run('later', 'running', 'a2', 'api-run-later', 'api-run-later', null, null, 1, 0, 0);
    rolledBack.close();

    // This version again, after the rollback is undone.
    const again = new ApiRunRecords(db.file);
    assert.deepEqual(
      again.unfinished().map((r) => [r.id, r.state, r.agent, r.releasing]),
      [
        ['new', 'failed', undefined, true],
        ['later', 'running', 'a2', undefined],
      ],
    );
  } finally {
    db.close();
  }
});
