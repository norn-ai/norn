import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { bridgeServer, bridgeClient, until, configFile, freePort } from '../testing/fixtures.ts';
import { SessionStore } from '../sessions/session-store.ts';
import { TaskStore } from '../tasks/task-store.ts';
import { Store } from './storage.ts';
import { prepare, seal, Cutover } from './cutover.ts';
import { refuseOlderState } from './migration.ts';
import { DurableRuntime } from '../runtimes/herdr/durable-runtime.ts';
import { agent, journalServer } from '../runtimes/herdr/fake-herdr-events.ts';
import { freeze, undo } from '../runtimes/herdr/cutover.ts';

function temporary(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cut-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function legacy(t: test.TestContext, ids = ['m']) {
  const dir = temporary(t),
    file = path.join(dir, 'tasks.db');
  const store = new Store(dir);
  store.data.machines = ids.map((id) => ({ id, name: id, enabled: true }));
  store.data.notices.push({
    machineId: 'm',
    keptAt: Date.now(),
    notice: { pane_id: 'w1:p1', agent: 'codex', call_id: 1, text: 'notice' },
  });
  store.save();
  new TaskStore(file).close();
  new SessionStore(file);
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  db.exec(`create table runtime_processes(process text primary key,machine text,state text,ref text,exited_at integer,data text);
 create table runtime_events(seq integer primary key,machine text,process text,at integer,type text,body text);
 create table runtime_deliveries(process text,input text,state text,primary key(process,input));`);
  for (const machine of ids) {
    const p = 'p-' + machine;
    db.prepare("insert into runtime_processes values(?,?,'live','w1:p1',null,?)").run(
      p,
      machine,
      JSON.stringify({
        kind: 'codex',
        cwd: '/project',
        resume: 'session-1',
        attached: true,
        requests: [],
        turn: null,
        lastStateSeq: 4,
        replySeq: 2,
        toolCallSeq: 3,
      }),
    );
    db.prepare("insert into runtime_processes values(?,?,'exited','old',42,?)").run(
      'old-' + machine,
      machine,
      JSON.stringify({ kind: 'codex', cwd: '/old', requests: [], turn: null }),
    );
    db.prepare("insert into runtime_deliveries values(?,'i','delivered'),(?,'j','unknown')").run(p, 'old-' + machine);
    db.prepare("insert into runtime_events values(null,?,?,1,'started','{}')").run(machine, p);
    db.prepare("insert into session_runtime_cursors values(?,'88')").run(machine);
    db.prepare("insert into sessions(id,machine,process,created_at,data) values(?,?,?,1,'{}')").run(
      's-' + machine,
      machine,
      p,
    );
  }
  db.exec(`insert into session_inputs(session,id,state,at) values('s-m','pending','queued',1),('s-m','done','done',1);
 insert into session_subscriptions(session,consumer,types,from_seq) values('s-m','external','["reply"]',0);
 insert into session_events(session,at,type,body) values('s-m',1,'reply','{}');
 insert into session_replies(consumer,seq,session,inputs) values('external',1,'s-m','["done"]');
 insert into session_consumer_cursors(consumer,seq) values('external',1)`);
  return { dir, file, db };
}
async function staged(
  t: test.TestContext,
  plan: ReturnType<typeof prepare>[number],
  address = 'ws://local',
  client = false,
  interrupt = false,
) {
  const root = temporary(t),
    env = { HOME: root, XDG_RUNTIME_DIR: root };
  const options = {
    root: client ? path.join(root, '.local/state/herdr-bridge') : root,
    env,
    session: 'default',
    machine: plan.machine,
    address,
    log: () => {},
    automatic: false,
  };
  const h = await journalServer(env);
  t.after(() => h.api.close());
  const a = Object.assign(agent(1), { remote_answers: true, state_change_seq: 4, reply_seq: 2, tool_call_seq: 3 });
  h.state.agents.push(a, agent(2));
  const transcript = path.join(root, '.codex/sessions/2026/01/01/rollout-0-session-1.jsonl');
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, '{}\n');
  h.state.after = (method) => {
    if (method === 'agent.events.open' && !h.state.info.journal.streams.length) {
      h.state.pause('log-term1', null);
      h.state.info.journal.streams = [
        {
          log_id: 'log-term1',
          position: 3,
          paused: null,
          recovery: null,
          continuity_verified: true,
          session_id: 'session-1',
          cli: 'codex',
        },
      ];
      if (interrupt) return null;
    }
  };
  if (interrupt) await assert.rejects(freeze(options, plan));
  const report = await freeze(options, plan);
  const open = () => DurableRuntime.open(options);
  return { report, h, a, open, options, transcript };
}
test('empty installation starts without a seal', (t) => {
  const dir = temporary(t);
  const c = new Cutover(dir);
  assert.equal(c.paused, false);
  assert.equal(c.pending('m'), undefined);
  c.close();
  assert.throws(() => refuseOlderState(dir), /6B/);
});
test('idle check precedes all writes and the seal binds both files', async (t) => {
  const { dir, file, db } = legacy(t);
  db.exec("update session_inputs set state='current' where id='pending'");
  assert.throws(() => prepare(dir), /input/);
  db.exec("update session_inputs set state='queued' where id='pending'");
  const [plan] = prepare(dir);
  const { report } = await staged(t, plan);
  seal(dir, [report]);
  const fileName = path.join(dir, 'runtime-seal.json');
  const original = fs.readFileSync(fileName, 'utf8');
  const changed = JSON.parse(original);
  changed.imports[0].receipt.processes++;
  fs.writeFileSync(fileName, JSON.stringify(changed));
  assert.throws(() => new Cutover(dir), /摘要/);
  const changedSession = JSON.parse(original);
  changedSession.reports[0].session = 'different';
  fs.writeFileSync(fileName, JSON.stringify(changedSession));
  assert.throws(() => new Cutover(dir), /摘要/);
  fs.writeFileSync(fileName, original);
  fs.appendFileSync(path.join(dir, 'state.json'), ' ');
  assert.throws(() => new Cutover(dir), /摘要/);
  db.exec("update runtime_processes set state='starting'");
  const before = fs.readFileSync(file);
  assert.throws(() => new Cutover(dir), /process/);
  assert.deepEqual(fs.readFileSync(file), before);
  refuseOlderState(dir);
});
test('offline import, lost receipt, duplicate and final DDL are atomic', async (t) => {
  const { dir, db } = legacy(t, ['m', 'remote']);
  const tables = [
    'sessions',
    'session_inputs',
    'session_events',
    'session_replies',
    'session_subscriptions',
    'session_consumer_cursors',
  ];
  const rows = () => tables.map((table) => db.prepare('select * from ' + table).all());
  const before = rows();
  const state = fs.readFileSync(path.join(dir, 'state.json'));
  const [one, two] = prepare(dir);
  const m = await staged(t, one),
    remote = await staged(t, two);
  seal(dir, [m.report, remote.report]);
  let c = new Cutover(dir);
  assert.equal(c.paused, true);
  const key = c.pending('m')!;
  assert.ok(key);
  const r = await m.open();
  const receipt = await r.importRuntime(key);
  assert.equal(r.store.get('process', 'p-m')?.ref, 'w1:p1');
  assert.equal(r.store.get('process', 'p-m')?.cwd, '/project');
  assert.equal(r.store.get('process', 'p-m')?.attached, true);
  assert.equal(r.store.get('process', 'p-m')?.session, 'session-1');
  assert.equal(r.store.get('process', 'old-m')?.state, 'exited');
  assert.deepEqual(await r.deliver('p-m', { id: 'i', text: 'old' }), { delivered: true });
  await assert.rejects(r.deliver('old-m', { id: 'j', text: 'old' }), /uncertain/);
  assert.deepEqual(r.store.read(), []);
  await r.stop();
  c.close();
  c = new Cutover(dir);
  const back = await m.open();
  assert.equal(back.store.get('process', 'p-m')?.paused, undefined);
  assert.deepEqual(back.store.read(), []);
  assert.deepEqual(await back.importRuntime(key), receipt);
  await assert.rejects(back.importRuntime({ ...key, digest: 'changed' }), /冲突/);
  assert.equal(back.store.db.prepare('select count(*) n from deliveries').get()?.n, 2);
  assert.equal(back.store.db.prepare('select count(*) n from processes').get()?.n, 2);
  await back.stop();
  assert.deepEqual(m.h.state.typed, []);
  assert.ok(
    !m.h.api.requests.some(
      (x) =>
        x.method === 'agent.control' ||
        x.method === 'pane.set_remote_answers' ||
        x.method === 'agent.start_in_new_workspace',
    ),
  );
  assert.throws(() => c.confirm('m', { ...receipt, deliveries: 99 }), /不匹配/);
  c.confirm('m', receipt);
  assert.equal(c.pending('m'), undefined);
  assert.equal(db.prepare('select count(*) n from runtime_processes').get()?.n, 4);
  assert.equal(db.prepare("select cursor from session_runtime_cursors where machine='m'").get()?.cursor, '88');
  const active = new SessionStore(path.join(dir, 'tasks.db'));
  assert.equal(active.runtimeCursor('m'), receipt.cursor);
  const advanced = receipt.cursor.replace(/:0$/, ':12');
  active.setRuntimeCursor('m', advanced);
  c.activate();
  c.close();
  c = new Cutover(dir);
  assert.equal(c.paused, false);
  const second = await remote.open();
  const other = await second.importRuntime(c.pending('remote')!);
  await second.stop();
  db.exec("create trigger fail before update on runtime_migration begin select raise(abort,'interrupted'); end");
  assert.throws(() => c.confirm('remote', other), /interrupted/);
  assert.ok(c.pending('remote'));
  assert.equal(db.prepare('select count(*) n from runtime_events').get()?.n, 2);
  db.exec('drop trigger fail');
  c.confirm('remote', other);
  assert.deepEqual(rows(), before);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'state.json')), state);
  assert.deepEqual(
    db
      .prepare('select cursor from session_runtime_cursors order by machine')
      .all()
      .map((r) => r.cursor),
    [advanced, other.cursor],
  );
  for (const table of ['runtime_processes', 'runtime_events', 'runtime_deliveries'])
    assert.throws(() => db.prepare('select * from ' + table), /no such table/);
  assert.equal(c.status().complete, true);
  c.close();
  const done = new Cutover(dir);
  assert.equal(done.pending('remote'), undefined);
  done.close();
});
test('changed source, claim, binding or observation refuses import and rollback only closes its own stream', async (t) => {
  const { dir } = legacy(t);
  const [plan] = prepare(dir);
  const { report, h, a, options, open, transcript } = await staged(t, plan);
  seal(dir, [report]);
  const c = new Cutover(dir);
  const key = c.pending('m')!;
  const runtime = await open();
  for (const change of [
    { terminal_id: 'different' },
    { remote_answers: false },
    { reply_seq: 4 },
    { agent_status: 'working' },
  ]) {
    const saved = { ...a };
    Object.assign(a, change);
    await assert.rejects(runtime.importRuntime(key), /p-m/);
    Object.assign(a, saved);
  }
  h.state.after = (method, response) => {
    if (method === 'agent.events.open') response.result.stream.binding.pid++;
  };
  await assert.rejects(runtime.importRuntime(key), /p-m/);
  h.state.after = () => undefined;
  const opens = () => h.api.requests.filter((x) => x.method === 'agent.events.open').length;
  const before = opens();
  h.state.info.server_instance = 'other';
  await assert.rejects(runtime.importRuntime(key), /身份/);
  h.state.info.server_instance = 'a';
  assert.equal(opens(), before);
  h.state.info.journal.streams[0].position++;
  await assert.rejects(runtime.importRuntime(key), /p-m/);
  h.state.info.journal.streams[0].position--;
  fs.appendFileSync(transcript, '{}\n');
  await assert.rejects(runtime.importRuntime(key), /p-m/);
  assert.equal(runtime.store.records().length, 0);
  await runtime.stop();
  await assert.rejects(undo(options, 'wrong'), /批次/);
  await undo(options, plan.batch);
  await undo(options, plan.batch);
  assert.deepEqual(h.state.closed, []);
  assert.deepEqual(h.state.typed, []);
  assert.equal(a.remote_answers, true);
  assert.deepEqual(
    h.api.requests.filter((x) => x.method === 'agent.events.close').map((x) => x.params.log_id),
    ['log-term1'],
  );
  assert.ok(!h.api.requests.some((x) => x.method === 'agent.control'));
  c.close();
});

test('wire trial stays paused across restart and imports the offline machine before activating its reader', async (t) => {
  const { dir, db } = legacy(t);
  const port = await freePort(),
    url = 'ws://127.0.0.1:' + port + '/api/client';
  const state = new Store(dir);
  state.data.machines[0].tokenHash = createHash('sha256').update('test-token').digest('hex');
  state.save();
  db.prepare('update sessions set data=?').run(
    JSON.stringify({
      spec: { agent: { machine: 'm', start: { cwd: '/project', kind: 'codex', title: 'test' } } },
      requests: [],
      inTurn: false,
      starting: false,
      lastActiveAt: Date.now(),
    }),
  );
  db.exec('delete from session_inputs');
  const [plan] = prepare(dir);
  const { report, h, options, a } = await staged(t, plan, url, true);
  let notices = 0;
  h.state.before = (method) => {
    if (method === 'agent.deliver_call_notice') {
      notices++;
      return { result: { type: 'ok' } };
    }
  };
  seal(dir, [report]);
  let server = await bridgeServer(dir, port, { HOME: dir, BRIDGE_URL: '' });
  const api = async (body?: object) => {
    const key = fs.readFileSync(path.join(dir, 'access-key'), 'utf8').trim();
    return await fetch('http://127.0.0.1:' + port + '/api/migration', {
      method: body ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + key },
      body: body && JSON.stringify(body),
    });
  };
  let client: ReturnType<typeof bridgeClient> | undefined;
  try {
    assert.equal(((await (await api()).json()) as any).paused, true);
    await server.stop();
    server = await bridgeServer(dir, port, { HOME: dir, BRIDGE_URL: '' });
    assert.equal(((await (await api()).json()) as any).paused, true);
    a.remote_answers = false;
    client = bridgeClient(
      configFile(options.env.HOME, 'client.json', JSON.stringify({ url, token: 'test-token' })),
      options.env,
    );
    const status = async () => (await (await api()).json()) as any;
    await until(async () => (await status()).machines[0].error?.includes('p-m'), 'refusal', 8500);
    assert.equal((await api({ batch: plan.batch })).ok, false);
    assert.equal(h.state.typed.length, 0);
    a.remote_answers = true;
    await until(async () => (await status()).complete, 'retry', 10000);
    assert.equal((await status()).paused, true);
    assert.equal((await api({ batch: 'wrong' })).ok, false);
    assert.equal(notices, 0);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).notices.length, 1);
    assert.equal((await api({ batch: plan.batch })).ok, true);
    assert.equal((await status()).paused, false);
    await until(() => h.state.waits.size === 1 && notices > 0, 'reader and notice', 5000);
    assert.equal(notices, 1);
    assert.equal(db.prepare('select count(*) n from session_events').get()?.n, 1);
  } finally {
    client?.kill();
    await client?.exited;
    await server.stop();
  }
});

test('history alone needs no live stream even when the journal has never opened', async (t) => {
  const { dir, db } = legacy(t);
  db.exec("update runtime_processes set state='exited';update sessions set process=null");
  const [plan] = prepare(dir);
  const root = temporary(t),
    env = { HOME: root };
  const h = await journalServer(env);
  t.after(() => h.api.close());
  h.state.initialized = false;
  const options = { root, env, session: 'default', machine: 'm', address: 'ws://local', log: () => {} };
  const report = await freeze(options, plan);
  seal(dir, [report]);
  const c = new Cutover(dir);
  const r = await DurableRuntime.open(options);
  const receipt = await r.importRuntime(c.pending('m')!);
  c.confirm('m', receipt);
  assert.equal(receipt.deliveries, 2);
  assert.equal(r.store.records().length, 0);
  assert.equal(h.state.bindings.size, 0);
  await r.stop();
  c.close();
});

test('a session with no retained processes still needs idle verification', (t) => {
  const { db, dir } = legacy(t);
  db.exec(
    'update sessions set process=null,closing=1;delete from runtime_deliveries;delete from runtime_processes;delete from runtime_events;delete from session_runtime_cursors',
  );
  assert.throws(() => new Cutover(dir), /6A/);
  assert.throws(() => prepare(dir), /session/);
  db.exec('update sessions set closing=0');
  seal(dir, []);
  const c = new Cutover(dir);
  assert.equal(c.status().complete, true);
  assert.equal(c.paused, true);
  c.close();
});

test('interrupted registration and aborted import resume with one log and a complete batch', async (t) => {
  const { dir } = legacy(t);
  const [plan] = prepare(dir);
  const { report, h, open } = await staged(t, plan, 'ws://local', false, true);
  assert.equal(h.state.bindings.size, 1);
  const r = await open();
  r.store.db.exec("create trigger fail before insert on deliveries begin select raise(abort,'interrupted'); end");
  await assert.rejects(r.importRuntime(report.key), /runtime.db unavailable/);
  assert.equal(r.store.db.prepare('select count(*) n from processes').get()?.n, 0);
  r.store.db.exec('drop trigger fail');
  await r.stop();
  const back = await open();
  assert.equal((await back.importRuntime(report.key)).processes, 2);
  assert.equal(back.store.records().length, 1);
  assert.equal(h.state.bindings.size, 1);
  await back.stop();
});
test('schedule release blocks startup even without a retained process', (t) => {
  const { dir } = legacy(t, []);
  const file = path.join(dir, 'state.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  state.schedules = [{ releasing: [{ session: 's' }] }];
  fs.writeFileSync(file, JSON.stringify(state));
  assert.throws(() => prepare(dir), /active/);
  assert.throws(() => new Cutover(dir), /active/);
  refuseOlderState(dir);
});

test('a seal without the original tasks database cannot initialize an empty control plane', (t) => {
  const dir = temporary(t);
  fs.writeFileSync(path.join(dir, 'runtime-seal.json'), '{}');
  assert.throws(() => new Cutover(dir), /tasks.db/);
  assert.ok(!fs.existsSync(path.join(dir, 'tasks.db')));
});

test('undo finds an unacknowledged open only in a matching journal copy', async (t) => {
  const { dir } = legacy(t);
  const [plan] = prepare(dir);
  const { h, report, options, open } = await staged(t, plan);
  const local = await open();
  const { instance } = h.api.requests.find((x) => x.method === 'agent.events.open').params;
  // Reproduce the persisted intent when the reply to open never reached the client.
  local.store.db.exec(
    `update cutover set data=json_remove(data,'$.sources.p-m.log','$.sources.p-m.binding','$.journal')`,
  );
  await local.stop();
  const file = path.join(dir, 'events.db');
  const db = new DatabaseSync(file);
  db.exec(`create table identity(id text); insert into identity values('other');
    create table streams(log text,instance text);
    create table readers(log text,reader text);`);
  db.prepare("insert into streams values('log-term1',?)").run(instance);
  db.prepare("insert into readers values('log-term1',?)").run(report.stream);
  await assert.rejects(undo(options, plan.batch), /一致副本/);
  await assert.rejects(undo(options, plan.batch, file), /身份/);
  assert.ok(!h.api.requests.some((x) => x.method === 'agent.events.close'));
  db.exec("update identity set id='journal'");
  db.close();
  await undo(options, plan.batch, file);
  assert.deepEqual(
    h.api.requests.filter((x) => x.method === 'agent.events.close').map((x) => x.params.log_id),
    ['log-term1'],
  );
});

test('an unsaved empty 6A installation starts, but missing state cannot erase old processes', (t) => {
  const empty = legacy(t, []);
  fs.unlinkSync(path.join(empty.dir, 'state.json'));
  const c = new Cutover(empty.dir);
  assert.equal(c.paused, false);
  c.close();
  const saved = legacy(t);
  fs.unlinkSync(path.join(saved.dir, 'state.json'));
  assert.throws(() => new Cutover(saved.dir), /6B-4/);
});

test('WAL checkpoints keep the same snapshot digest', async (t) => {
  const { dir, file, db } = legacy(t);
  db.exec('pragma journal_mode=wal; update sessions set created_at=2');
  const [plan] = prepare(dir);
  db.exec('pragma wal_checkpoint(truncate)');
  assert.equal(prepare(dir)[0].snapshot, plan.snapshot);
});
test('a hot journal from SIGKILL before the first commit recovers the sealed batch', async (t) => {
  const { dir, file } = legacy(t);
  const [plan] = prepare(dir);
  const { report } = await staged(t, plan);
  seal(dir, [report]);
  const { spawnSync } = await import('node:child_process');
  const killed = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
 import {DatabaseSync} from 'node:sqlite';
 import {Cutover} from './server/cutover.ts';
 const exec=DatabaseSync.prototype.exec;
 DatabaseSync.prototype.exec=function(sql) {
   const result=exec.call(this,sql);
   if(sql.includes('create table runtime_import_cursors')){
    exec.call(this,'pragma cache_size=1; create table spill(x); insert into spill values(zeroblob(500000))');
    process.kill(process.pid,'SIGKILL');
   }
   return result;
 };
 new Cutover(process.env.DIR);
 `,
    ],
    { env: { DIR: dir, HOME: dir } },
  );
  assert.equal(killed.signal, 'SIGKILL', String(killed.stderr));
  assert.ok(fs.existsSync(file + '-journal'));
  const c = new Cutover(dir);
  assert.equal(c.status().batch, plan.batch);
  assert.ok(c.pending('m'));
  c.close();
});
