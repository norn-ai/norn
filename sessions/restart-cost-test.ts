import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Sessions } from './sessions.ts';
import { FakeAgentRuntime } from '../testing/fake-agent-runtime.ts';
import { assert } from '../testing/fixtures.ts';
import type { SessionSpec } from './session-types.ts';

// What a restart of the control plane costs the session layer while it runs on one thread: the start with every machine offline, and each
// machine whose client comes back. A machine keeps the sessions that ended in the last week (see retentionMs), thousands of them for one that
// runs schedules, and the work of a restart must not grow with them: the event loop does it all, and while it does, nothing else runs, so the
// calls to Feishu that were under way time out.

const spec: SessionSpec = {
  title: '巡检',
  labels: { plugin: 'schedule', run: 'r-1' },
  agent: { machine: 'm', start: { kind: 'claude', cwd: '/w/run', title: '巡检' } },
};
const offline = '机器 m 的客户端不在线';

// Sessions over the in-memory runtime of machine m, with their records in a database of a temporary directory.
function restartFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'norn-restart-cost-'));
  const database = path.join(dir, 'tasks.db');
  const runtime = new FakeAgentRuntime();
  const make = () => new Sessions({ runtime: () => runtime, database });
  return { database, runtime, make, close: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

// The database header no longer changes on every commit in WAL mode. Start with an empty log so
// reusing space after a checkpoint cannot make an older transaction count towards the reconnect.
function resetWal(database: string) {
  const db = new DatabaseSync(database);
  try {
    assert.equal(db.prepare('pragma wal_checkpoint(truncate)').get()?.busy, 0);
  } finally {
    db.close();
  }
}

// Each WAL frame has a 24-byte header and one page. Only the last frame of a transaction gives
// the new database size in the second word of its header.
function commitsOf(database: string) {
  const wal = fs.readFileSync(database + '-wal');
  const pageSize = wal.readUInt32BE(8);
  let commits = 0;
  for (let offset = 32; offset < wal.length; offset += 24 + pageSize) {
    if (wal.readUInt32BE(offset + 4) !== 0) commits++;
  }
  return commits;
}

// Copies the record of session id count times, in one transaction, under the ids prefix1, prefix2… and without a process, as the sessions
// that a machine gathers in a week: closed ones when id is closed, suspended ones when it is open.
function copy(database: string, id: string, count: number, prefix: string) {
  const db = new DatabaseSync(database);
  try {
    db.prepare(
      `with recursive n(i) as (select 1 union all select i + 1 from n where i < ?)
       insert into sessions(id, machine, process, closing, created_at, closed_at, data)
       select ? || i, machine, null, 0, created_at, closed_at, data from sessions, n where id = ?`,
    ).run(count, prefix, id);
  } finally {
    db.close();
  }
}

test('a machine that comes back costs one commit, however many sessions it ever had', async (t) => {
  const f = restartFixture();
  t.after(f.close);
  const sessions = f.make();
  t.after(() => sessions.stop());
  sessions.start();
  const { session: open } = await sessions.open(spec);
  const { session: ended } = await sessions.open(spec);
  await sessions.close(ended);
  await sessions.settled();
  copy(f.database, ended, 2000, 'ended-');
  sessions.unavailable('m', 'machine_offline', offline);
  await sessions.settled();

  resetWal(f.database);
  let ready = false;
  sessions.reconnect('m', f.runtime.head(), () => {
    ready = true;
  });
  await sessions.settled();
  assert.equal(ready, true);
  assert.equal(commitsOf(f.database), 1);
  // The machine is back for its open session: what comes for it goes to its agent.
  await sessions.send(open, { id: 'i1', text: '在吗' });
  await sessions.settled();
  assert.deepEqual(
    f.runtime.typed.map(([process, input]) => [process, input.text]),
    [['p1', '在吗']],
  );
});

test('the session layer starts at once while a machine with hundreds of open sessions is offline', async (t) => {
  const f = restartFixture();
  t.after(f.close);
  const first = f.make();
  first.start();
  const { session: idle } = await first.open(spec);
  const { session: ended } = await first.open(spec);
  await first.close(ended);
  await first.settled();
  await first.stop();
  copy(f.database, idle, 300, 'idle-');
  copy(f.database, ended, 2000, 'ended-');

  // As the control plane starts: every machine is offline until its client is back (see offline in server.ts), and then the sessions go on.
  const sessions = f.make();
  t.after(() => sessions.stop());
  const started = performance.now();
  sessions.unavailable('m', 'machine_offline', offline);
  sessions.start();
  await sessions.settled();
  const took = performance.now() - started;
  assert.ok(took < 1000, `the start took ${Math.round(took)} ms`);
  assert.equal((await sessions.get(`idle-1`)).status, 'suspended');
});

test('a machine that comes back with the events of its time away gets through them at once, however many consumers read', async (t) => {
  const f = restartFixture();
  t.after(f.close);
  const sessions = f.make();
  t.after(() => sessions.stop());
  sessions.start();
  const { session } = await sessions.open(spec);
  await sessions.subscribe(session, { external: 'topic' }, ['tool']);
  const read: string[] = [];
  sessions.consume('topic', (event) => {
    if (event.type === 'tool') read.push(`${event.call} ${event.phase}`);
  });
  // The consumers of the other topics, asks and runs, which have nothing to read now.
  for (let i = 0; i < 1000; i++) sessions.consume(`idle-${i}`, () => {});
  await sessions.settled();

  // The agent goes on while its machine is away, and its client hands the control plane what happened meanwhile at once.
  sessions.unavailable('m', 'machine_offline', offline);
  for (let i = 0; i < 20; i++) {
    f.runtime.emit('p1', { type: 'tool', call: `c${i}`, phase: 'start', name: 'Bash' });
    f.runtime.emit('p1', { type: 'tool', call: `c${i}`, phase: 'end', name: 'Bash' });
  }
  const started = performance.now();
  sessions.reconnect('m', f.runtime.head(), () => {});
  await sessions.settled();
  const took = performance.now() - started;
  assert.equal(read.length, 40);
  assert.deepEqual(read.slice(0, 2), ['c0 start', 'c0 end']);
  assert.ok(took < 2000, `the events took ${Math.round(took)} ms`);
});
