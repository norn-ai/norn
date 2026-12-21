import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { Tasks } from '../tasks/task-core.ts';
import { checkSnapshot } from './preflight.ts';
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
import { agent, journalServer, fact, reply, end } from '../runtimes/herdr/fake-herdr-events.ts';
import { freeze, undo } from '../runtimes/herdr/cutover.ts';

function temporary(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cut-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function legacy(t: test.TestContext, ids = ['m']) {
  const dir = path.join(temporary(t), 'control'),
    file = path.join(dir, 'tasks.db');
  fs.mkdirSync(dir);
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
  skip = false,
) {
  // The client inherits the runner's XDG_CONFIG_HOME unless we give it the same socket directory as the fake Herdr.
  const root = temporary(t),
    env = { HOME: root, XDG_CONFIG_HOME: path.join(root, '.config'), XDG_RUNTIME_DIR: root };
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
  const report = skip ? undefined! : await freeze(options, plan);
  const open = () => DurableRuntime.open(options);
  return { report, h, a, open, options, transcript };
}
const apiId = '11111111-1111-4111-8111-111111111111';
const scheduleId = '22222222-2222-4222-8222-222222222222';

function historicalRun(t: test.TestContext, kind: 'api-run' | 'schedule', n = 1) {
  const fixture = legacy(t);
  const { db, dir } = fixture;
  db.exec(`alter table session_subscriptions drop column relay_replies;
    create table api_runs(id text primary key, session text, machine_id text, state text, ended_at integer, releasing integer)`);
  const api = kind === 'api-run';
  const consumer = api ? 'api-run:' + apiId : `schedule-${scheduleId}-${n}`;
  const labels = api ? { plugin: kind, run: apiId } : { plugin: kind, schedule: scheduleId, run: String(n) };
  db.prepare("insert into sessions(id,machine,created_at,closed_at,data) values('old','m',1,3,?)").run(
    JSON.stringify({ spec: { labels } }),
  );
  db.prepare("insert into session_inputs(session,id,state,at) values('old',?,'done',1)").run(api ? apiId : consumer);
  db.prepare(`insert into session_subscriptions values('old',?,'["reply","closed"]',0)`).run(consumer);
  db.exec(`insert into session_events(session,at,type,body) values('old',2,'reply','{}'),('old',3,'closed','{}')`);
  if (api) db.prepare("insert into api_runs values(?,'old','m','done',2,0)").run(apiId);
  const file = path.join(dir, 'state.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  const schedule = {
    id: scheduleId,
    mode: 'run',
    count: 385,
    runs: Array.from({ length: 20 }, (_, i) => ({ n: 366 + i, outcome: 'done', endedAt: 2 })),
  };
  function save(changes: object) {
    state.schedules = [{ ...schedule, ...changes }];
    fs.writeFileSync(file, JSON.stringify(state));
  }
  return { ...fixture, save, consumer };
}

test('6A run subscriptions remain intact through control, plan, seal and startup', (t) => {
  for (const kind of ['api-run', 'schedule'] as const) {
    const { db, dir, save } = historicalRun(t, kind);
    if (kind === 'schedule') {
      // A deleted schedule has no record. A live schedule retains only the most recent runs.
      assert.deepEqual(checkSnapshot(dir, [], 'plan').blockers, []);
      save({});
    } else db.exec("update api_runs set state='failed'");
    const history = () =>
      [
        'sessions',
        'session_inputs',
        'session_events',
        'session_subscriptions',
        'session_consumer_cursors',
        'session_replies',
        'api_runs',
      ].map((table) => db.prepare('select * from ' + table).all());
    const before = history();
    const command = spawnSync(
      process.execPath,
      [path.resolve(import.meta.dirname, '../bin/preflight.ts'), 'control', dir],
      { encoding: 'utf8' },
    );
    assert.equal(command.status, 1);
    const result = JSON.parse(command.stdout);
    assert.deepEqual(result.blockers, ['m:codex']);
    const [plan] = prepare(dir);
    assert.equal(plan.snapshot, result.digest);
    assert.equal(seal(dir, [], plan.batch).snapshot, result.digest);
    const cutover = new Cutover(dir);
    cutover.close();
    assert.deepEqual(history(), before);
  }
});

test('6A needs matching terminal evidence for every unread subscription, and always drains replies', (t) => {
  for (const kind of ['api-run', 'schedule'] as const) {
    const { db, dir, save, consumer } = historicalRun(t, kind, 385);
    if (kind === 'schedule') save({});
    const check = () => checkSnapshot(dir, [], 'plan').blockers;
    assert.deepEqual(check(), []);
    const changes = [
      "update sessions set closed_at=null where id='old'",
      "update sessions set closing=1 where id='old'",
      "update sessions set process='p-m' where id='old'",
      "update sessions set data='{}' where id='old'",
      "update session_subscriptions set consumer=consumer||'x' where session='old'",
      "insert into session_consumer_cursors select consumer,1 from session_subscriptions where session='old'",
      `insert into session_subscriptions values('old','watch','["closed"]',0)`,
      ...(kind === 'api-run'
        ? [
            "update api_runs set session='other'",
            "update api_runs set state='running'",
            'update api_runs set releasing=1',
            'update api_runs set ended_at=null',
            'drop table api_runs',
          ]
        : [
            "delete from session_inputs where session='old'",
            "delete from session_events where type='closed'",
            "update session_inputs set state='queued' where session='old'",
          ]),
    ];
    for (const sql of changes) {
      // Each check opens a separate read transaction, so commit each fault on its own copy.
      const copy = temporary(t);
      fs.copyFileSync(path.join(dir, 'state.json'), path.join(copy, 'state.json'));
      const file = path.join(copy, 'tasks.db');
      db.prepare('vacuum into ?').run(file);
      const changed = new DatabaseSync(file);
      changed.exec(sql);
      changed.close();
      assert.ok(checkSnapshot(copy, [], 'plan').blockers.includes('subscriber'), sql);
      assert.throws(() => seal(copy, []), /subscriber/);
    }
    if (kind === 'schedule') {
      for (const change of [
        { count: 384 },
        { active: { n: 385 } },
        { releasing: [{ n: 385 }] },
        { runs: [{ n: 385, outcome: 'running' }] },
      ]) {
        save(change);
        assert.ok(check().includes('subscriber'));
      }
      save({});
    }
    db.prepare("insert into session_replies(consumer,seq,session,inputs) values(?,2,'old','[]')").run(consumer);
    assert.deepEqual(check(), ['reply']);
  }
});

test('6A awaiting drafts survive cutover for approval or rejection, sending still blocks', async (t) => {
  const { dir, file, db } = legacy(t);
  const sent: unknown[] = [];
  const open = () =>
    new Tasks(file, {
      sinks: { 'as-owner': { send: async (_to, body) => sent.push(body) } },
      policy: { deliver: () => 'approve', end: () => 'allow' },
      now: Date.now,
    });
  const tasks = open();
  const task = tasks.create('drafts');
  const draft = (body: string) => tasks.deliver(tasks.addOutput(task.id, body).id, { sink: 'as-owner', to: 'test' });
  const approve = await draft('a'),
    reject = await draft('b');
  const before = tasks.get(task.id);
  await tasks.close();
  db.exec("update deliveries set state='sending' where rowid=1");
  assert.throws(() => prepare(dir), /send/);
  assert.throws(() => seal(dir, []), /send/);
  db.exec("update deliveries set state='awaiting'");
  assert.deepEqual(checkSnapshot(dir, []).blockers, ['m:codex']);
  const [plan] = prepare(dir);
  seal(dir, [], plan.batch);
  const cutover = new Cutover(dir);
  cutover.activate();
  cutover.close();
  const after = open();
  try {
    assert.deepEqual(after.get(task.id), before);
    assert.deepEqual(sent, []);
    assert.equal((await after.decide(approve.id, true)).state, 'delivered');
    assert.equal((await after.decide(reject.id, false)).state, 'rejected');
    assert.deepEqual(sent, ['a']);
  } finally {
    await after.close();
  }
});

test('empty installation starts without a seal', (t) => {
  const dir = temporary(t);
  assert.doesNotThrow(() => new Cutover(dir).close());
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
  assert.throws(() => new Cutover(dir), /摘要/); // receipt tamper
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
  assert.equal(c.status().complete, false);
  const key = c.pending('m')!;
  assert.ok(key);
  const r = await m.open();
  const receipt = await r.importRuntime(key);
  assert.equal(r.store.get('process', 'p-m')?.ref, 'w1:p1');
  assert.equal(r.store.get('process', 'p-m')?.cwd, '/project');
  assert.equal(r.store.get('process', 'p-m')?.attached, true);
  assert.equal(r.store.get('process', 'p-m')?.session, 'session-1');
  assert.equal(r.store.get('process', 'old-m')?.state, 'exited');
  assert.equal(r.store.get('process', 'old-m')?.ref, 'old');
  assert.deepEqual(await r.deliver('p-m', { id: 'i', text: 'old' }), { delivered: true });
  assert.deepEqual(await r.deliver('old-m', { id: 'j', text: 'old' }), { delivered: false, reason: 'uncertain' });
  assert.deepEqual(m.h.state.typed, []);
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
    // no claim or start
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
test('freeze accepts omitted event sequences only after 6A observed the restored state', async (t) => {
  const { dir } = legacy(t);
  const [plan] = prepare(dir);
  const original = structuredClone(plan);
  const { a, h, options, open } = await staged(t, plan, 'ws://local', false, false, true);
  Reflect.deleteProperty(a, 'reply_seq');
  a.tool_call_seq = 0;
  await assert.rejects(freeze(options, plan), /6A 最后观察位置已变化/);
  Reflect.deleteProperty(a, 'tool_call_seq');
  a.state_change_seq = 5;
  await assert.rejects(freeze(options, plan), /6A 最后观察位置已变化/);
  assert.equal(h.state.info.journal.streams.length, 0);

  a.state_change_seq = 4;
  const report = await freeze(options, plan);
  assert.deepEqual(plan, original);
  assert.equal(h.state.info.journal.streams.length, 1);
  const runtime = await open();
  t.after(() => runtime.stop());
  const receipt = await runtime.importRuntime(report.key);
  assert.deepEqual(receipt.issues, []);
  assert.equal(runtime.store.get('process', 'p-m')?.state, 'live');
});
test('a handoff and appended records keep the frozen process', async (t) => {
  const { dir } = legacy(t);
  const [plan] = prepare(dir);
  const { report, h, a, open, transcript } = await staged(t, plan);
  h.state.info.server_instance = 'replacement';
  a.state_change_seq = 0;
  a.reply_seq++;
  fs.appendFileSync(transcript, '{}\n');
  h.state.info.journal.streams[0].position += 3;
  const runtime = await open();
  const receipt = await runtime.importRuntime(report.key);
  assert.deepEqual(receipt.issues, []);
  assert.equal(runtime.store.get('process', 'p-m')?.state, 'live');
  await runtime.stop();
});
for (const change of ['claim', 'binding', 'terminal', 'position', 'content', 'missing log', 'ack', 'file identity'])
  test('isolate ' + change + ' change without rejecting the machine', async (t) => {
    const { dir } = legacy(t);
    const [plan] = prepare(dir);
    const { report, h, a, open, transcript } = await staged(t, plan);
    if (change === 'claim') a.remote_answers = false;
    if (change === 'binding')
      h.state.after = (method, response) => {
        if (method === 'agent.events.open') response.result.stream.binding.pid++;
      };
    if (change === 'terminal') a.terminal_id = 'changed';
    if (change === 'position') h.state.info.journal.streams[0].position--;
    if (change === 'ack')
      h.state.after = (method, response) => {
        if (method === 'agent.events') response.result.stream.ack = 1;
      };
    if (change === 'file identity') {
      fs.renameSync(transcript, transcript + '.old');
      fs.copyFileSync(transcript + '.old', transcript);
    }
    if (change === 'content') fs.writeFileSync(transcript, '[]\n');
    if (change === 'missing log')
      h.state.before = (m) => (m === 'agent.events' ? { error: { code: 'unknown_log' } } : undefined);
    const runtime = await open();
    await assert.doesNotReject(runtime.importRuntime(report.key));
    const receipt = await runtime.importRuntime(report.key);
    assert.equal(runtime.store.get('process', 'p-m')?.state, 'exited');
    assert.equal(receipt.issues[0].process, 'p-m');
    assert.match(receipt.issues[0].message, /不再管理/);
    assert.deepEqual(
      // retirement events
      runtime.store.read().map((e) => e.type),
      ['migration.notice', 'exited'],
    );
    assert.deepEqual(await runtime.importRuntime(report.key), receipt);
    assert.equal(runtime.store.read().length, 2);
    await runtime.stop();
  });
test('rollback only closes its own stream', async (t) => {
  const { dir } = legacy(t);
  const [plan] = prepare(dir);
  const { h, a, options } = await staged(t, plan);
  await assert.rejects(undo(options, 'wrong'), /批次/);
  await assert.rejects(undo(options, plan.batch), /撤销凭证/);
  const { cancel } = await import('./cutover.ts');
  const proof = cancel(dir, plan.batch);
  await undo(options, plan.batch, proof);
  await undo(options, plan.batch, proof);
  assert.deepEqual(h.state.closed, []);
  assert.deepEqual(h.state.typed, []);
  assert.equal(a.remote_answers, true);
  assert.deepEqual(
    // close exactly once
    h.api.requests.filter((x) => x.method === 'agent.events.close').map((x) => x.params.log_id),
    ['log-term1'],
  );
  assert.ok(!h.api.requests.some((x) => x.method === 'agent.control'));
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
    Object.assign(h.state.info.journal, { error: 'retry_storage' });
    client = bridgeClient(
      configFile(options.env.HOME, 'client.json', JSON.stringify({ url, token: 'test-token' })),
      options.env,
    );
    const status = async () => (await (await api()).json()) as any;
    await until(async () => (await status()).machines[0].error?.includes('retry_storage'), 'refusal', 8500);
    assert.equal((await api({ batch: 'wrong' })).ok, false);
    assert.equal(h.state.typed.length, 0);
    await until(() => h.api.relay, 'relay');
    h.api.send({ type: 'notice', id: 17, machine: 'm', pane_id: 'w1:p1', agent: 'codex', call_id: 2, text: 'later' });
    const reply = await until(() => h.api.replies.find((r) => r.id === 17), 'pause refusal');
    assert.equal(reply.type, 'refused');
    assert.equal((await status()).machines[0].online, true);

    assert.equal((await status()).paused, true);
    assert.equal((await api({ batch: 'wrong' })).ok, false);
    assert.equal(notices, 0);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).notices.length, 1);
    assert.equal((await api({ batch: plan.batch })).ok, true);
    assert.equal((await status()).paused, false);
    const outage = JSON.parse(String(db.prepare('select data from sessions').get()?.data)).outage;
    assert.equal(outage.reason, 'runtime_unreachable');
    assert.match(outage.message, /机器「m」.*retry_storage/);
    h.state.info.journal.error = null;
    await until(async () => (await status()).complete, 'retry', 10000);
    await until(() => h.state.waits.size === 1 && notices > 0, 'reader and notice', 5000);
    assert.equal(notices, 1);
    assert.equal(db.prepare('select count(*) n from session_events').get()?.n, 1);
  } catch (error) {
    if (client) t.diagnostic('bridge-client stderr:\n' + client.log);
    throw error;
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
  h.state.before = (method) =>
    method === 'agent.events.info'
      ? { result: { info: { generation: 1, journal: { error: 'retry_storage' } } } }
      : undefined;
  await assert.rejects(freeze(options, plan), /retry_storage/);
  h.state.before = () => undefined;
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
  const pending = staged(t, plan, 'ws://local', false, true);
  await assert.doesNotReject(pending);
  const { report, h, open } = await pending;
  const attempts = h.api.requests.filter((r) => r.method === 'agent.events.open');
  assert.equal(attempts[0].params.instance, attempts[1].params.instance);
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
  const { cancel } = await import('./cutover.ts');
  const proof = cancel(dir, plan.batch);
  await assert.rejects(undo(options, plan.batch, proof), /一致副本/);
  await assert.rejects(undo(options, plan.batch, proof, file), /身份/);
  assert.ok(!h.api.requests.some((x) => x.method === 'agent.events.close'));
  db.exec("update identity set id='journal'");
  await assert.rejects(undo(options, plan.batch, proof, file), /没有撤销/);
  db.prepare("insert into readers values('log-term1',?)").run(report.stream);
  db.close();
  await undo(options, plan.batch, proof, file);
  assert.deepEqual(
    h.api.requests.filter((x) => x.method === 'agent.events.close').map((x) => x.params.log_id),
    ['log-term1'],
  );
});

test('an unsaved empty 6A installation starts, but missing state cannot erase old processes', (t) => {
  const empty = legacy(t, []);
  fs.unlinkSync(path.join(empty.dir, 'state.json'));
  assert.doesNotThrow(() => new Cutover(empty.dir).close());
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
  assert.doesNotThrow(() => new Cutover(dir).close());
  const c = new Cutover(dir);
  assert.equal(c.status().batch, plan.batch);
  assert.ok(c.pending('m'));
  c.close();
});

test('absent machines freeze on connection and retain a stable late receipt', async (t) => {
  const { dir, db } = legacy(t);
  const [plan] = prepare(dir);
  const m = await staged(t, plan, 'ws://local', false, false, true);
  assert.doesNotThrow(() => seal(dir, [], plan.batch));
  let c = new Cutover(dir);
  c.activate();
  c.close();
  c = new Cutover(dir);
  const request = c.pending('m')!;
  assert.deepEqual(request.plan, plan);
  const { digest } = await import('../machines/cutover.ts');
  assert.equal(request.digest, digest(plan));
  const runtime = await DurableRuntime.open(m.options, true);
  m.h.state.before = (method) => (method === 'agent.events.open' ? { error: { code: 'retry_storage' } } : undefined);
  await assert.rejects(runtime.importRuntime(request), /retry_storage/);
  assert.equal(db.prepare('select count(*) n from runtime_processes').get()?.n, 2);
  m.h.state.before = () => undefined;
  const receipt = await runtime.importRuntime(request);
  assert.deepEqual(await runtime.importRuntime(request), receipt);
  assert.equal(runtime.store.read().filter((e) => e.type === 'migration.notice').length, 1);
  assert.equal(runtime.store.get('process', 'p-m')?.state, 'live');
  assert.throws(() => c.confirm('m', { ...receipt, digest: 'wrong' }), /不匹配/);
  c.confirm('m', receipt);
  assert.equal(c.status().complete, true);
  await runtime.stop();
  c.close();
});
test('storage failure is not a first generation service', async () => {
  const { assess } = await import('../runtimes/herdr/preflight.ts');
  const result = assess('m', 'default', { generation: 1, journal: { error: 'retry_storage' } });
  assert.equal(result.status, 'partial');
  assert.ok(result.missing.includes('retry_storage'));
});

test('cancellation survives restoring a stale seal and prevents activation', async (t) => {
  const { dir, file } = legacy(t);
  const [plan] = prepare(dir);
  seal(dir, [], plan.batch);
  fs.copyFileSync(file, file + '.before');
  const c = new Cutover(dir);
  const { cancel } = await import('./cutover.ts');
  assert.deepEqual(cancel(dir, plan.batch), { cancelled: plan.batch });
  assert.throws(() => c.activate(), /已撤销/);
  c.close();
  assert.throws(() => new Cutover(dir), /已撤销/);
  fs.renameSync(file + '.before', file);
  assert.throws(() => new Cutover(dir), /已撤销/);
});
test('activation prevents cancellation even with pending machines', async (t) => {
  const { dir } = legacy(t);
  const [plan] = prepare(dir);
  seal(dir, [], plan.batch);
  const c = new Cutover(dir);
  c.activate();
  c.close();
  const { cancel } = await import('./cutover.ts');
  assert.throws(() => cancel(dir, plan.batch), /已开放.*无损回滚.*向前修复/);
});
test('a second client explains local contention', async (t) => {
  const { dir } = legacy(t);
  const [plan] = prepare(dir);
  const m = await staged(t, plan);
  const active = await m.open();
  try {
    await assert.rejects(freeze(m.options, plan), /m.*客户端/);
    await assert.rejects(undo(m.options, plan.batch), /撤销凭证/);
  } finally {
    await active.stop();
  }
});
test('retry a cold failed open when storage becomes writable', async (t) => {
  const { dir } = legacy(t);
  const [plan] = prepare(dir);
  const m = await staged(t, plan, 'ws://local', false, false, true);
  let failed = true;
  m.h.state.before = (method) => {
    if (method === 'agent.events.info' && failed)
      return { result: { info: { generation: 1, journal: { error: 'retry_storage' } } } };
    if (method === 'agent.events.open') failed = false;
  };
  const runtime = await DurableRuntime.open(m.options, true);
  seal(dir, [], plan.batch);
  const c = new Cutover(dir);
  const receipt = await runtime.importRuntime(c.pending('m')!);
  assert.equal(receipt.processes, 2);
  assert.equal(failed, false);
  await runtime.stop();
  c.close();
});
test('a missing process cannot block its sibling on the same machine', async (t) => {
  const { dir } = legacy(t);
  const [plan] = prepare(dir);
  plan.processes.push({
    ...plan.processes.find((p) => p.state === 'live')!,
    process: 'stale',
    ref: 'gone',
    title: '示例',
  });
  const m = await staged(t, plan, 'ws://local', false, false, true);
  const { digest } = await import('../machines/cutover.ts');
  const runtime = await DurableRuntime.open(m.options, true);
  const receipt = await runtime.importRuntime({ plan, digest: digest(plan), batch: plan.batch });
  assert.equal(runtime.store.get('process', 'p-m')?.state, 'live');
  assert.equal(runtime.store.get('process', 'stale')?.state, 'exited');
  assert.match(receipt.issues.find((i) => i.process === 'stale')!.message, /示例.*不再管理/);
  assert.equal(runtime.store.read().filter((e) => e.type === 'exited').length, 1);
  await runtime.stop();
});
test('a broken binding paused by Herdr is retired', async (t) => {
  const { dir } = legacy(t);
  const [plan] = prepare(dir);
  const m = await staged(t, plan);
  m.h.state.pause('log-term1', 'binding_changed');
  const runtime = await m.open();
  await runtime.importRuntime(m.report.key);
  assert.equal(runtime.store.get('process', 'p-m')?.state, 'exited');
  await runtime.stop();
});

test('frozen suffix is drained through the exit before confirming the head', async (t) => {
  const { dir } = legacy(t);
  const [plan] = prepare(dir);
  const m = await staged(t, plan);
  m.h.state.agents.shift();
  m.h.state.pages.set('log-term1', [reply(1), end(2), fact(3, { type: 'exited', drain_complete: true })]);
  const runtime = await m.open();
  const receipt = await runtime.importRuntime(m.report.key);
  assert.deepEqual(receipt.issues, []);
  assert.deepEqual(
    runtime.store.read().map((e) => e.type),
    ['turn.started', 'reply', 'turn.ended', 'exited'],
  );
  assert.equal(runtime.store.get('process', 'p-m')?.state, 'exited');
  await runtime.stop();
});
test('a journal replaced between freeze and import retires the old instance', async (t) => {
  const { dir } = legacy(t);
  const [plan] = prepare(dir);
  const m = await staged(t, plan);
  m.h.state.info.log_id = m.h.state.info.journal.journal_id = 'other';
  const runtime = await m.open();
  await runtime.importRuntime(m.report.key);
  assert.equal(runtime.store.get('process', 'p-m')?.state, 'exited');
  await runtime.stop();
});
test('an unavailable service and an old version explain how to recover', async (t) => {
  const { dir } = legacy(t);
  const [plan] = prepare(dir);
  const m = await staged(t, plan, 'ws://local', false, false, true);
  m.h.state.before = (method) =>
    method === 'agent.events.info' ? { result: { info: { generation: 1, journal: {} } } } : undefined;
  await assert.rejects(freeze(m.options, plan), /升级后会自动继续/);
  await assert.rejects(freeze({ ...m.options, session: 'absent' }, plan), /Herdr.*连接.*自动/);
});
test('a failed request for another log cannot poison a healthy import', async (t) => {
  const { dir } = legacy(t);
  const [plan] = prepare(dir);
  const m = await staged(t, plan);
  Object.assign(m.h.state.info.journal, { error: 'history_conflict' });
  const runtime = await m.open();
  const receipt = await runtime.importRuntime(m.report.key);
  assert.deepEqual(receipt.issues, []);
  await runtime.stop();
});
test('handoff in progress must retry before assessing any bindings', async (t) => {
  const { dir } = legacy(t);
  const [plan] = prepare(dir);
  const m = await staged(t, plan);
  Object.assign(m.h.state.info.journal, { transfer: 'in_progress' });
  m.h.state.agents.shift();
  const runtime = await m.open();
  await assert.rejects(runtime.importRuntime(m.report.key), /交接/);
  assert.deepEqual(runtime.store.read(), []);
  m.h.state.agents.unshift(m.a);
  Object.assign(m.h.state.info.journal, { transfer: 'verified', handoff_error: 'writer_barrier_timeout' });
  const receipt = await runtime.importRuntime(m.report.key);
  assert.deepEqual(receipt.issues, []);
  await runtime.stop();
});
for (const code of ['binding_changed', 'invalid_target', 'source_changed', 'stream_closed', 'ownership_unverified']) {
  test('local rejection ' + code + ' retires only the affected process', async (t) => {
    const { dir } = legacy(t);
    const [plan] = prepare(dir);
    const m = await staged(t, plan);
    m.h.state.before = (method) => (method === 'agent.events.open' ? { error: { code } } : undefined);
    const runtime = await m.open();
    await assert.doesNotReject(runtime.importRuntime(m.report.key));
    assert.equal(runtime.store.get('process', 'p-m')?.state, 'exited');
    await runtime.stop();
  });
}
test('an unverified terminal left after CLI exit cannot stall late registration', async (t) => {
  const { dir } = legacy(t);
  const [plan] = prepare(dir);
  const m = await staged(t, plan, 'ws://local', false, false, true);
  Object.assign(m.a, { agent_status: 'unknown' });
  seal(dir, [], plan.batch);
  const c = new Cutover(dir);
  const runtime = await DurableRuntime.open(m.options, true);
  await assert.doesNotReject(runtime.importRuntime(c.pending('m')!));
  assert.equal(runtime.store.get('process', 'p-m')?.state, 'exited');
  await runtime.stop();
  c.close();
});

async function scanning(t: test.TestContext, samples: number, sibling = false) {
  const { dir } = legacy(t);
  const [plan] = prepare(dir);
  const { h, options, a, transcript } = await staged(t, plan, 'ws://local', false, false, true);
  const state = h.state;
  if (sibling) {
    plan.processes.push({
      ...plan.processes.find((p) => p.state === 'live')!,
      process: 'other',
      title: 'other',
      ref: 'w2:p1',
      resume: 'session-2',
    });
    Object.assign(state.agents[1], { remote_answers: true, state_change_seq: 4, reply_seq: 2, tool_call_seq: 3 });
    fs.copyFileSync(transcript, transcript.replace('session-1', 'session-2'));
  }
  let polls = 0;
  const after = state.after;
  state.after = (method, result) => {
    after(method, result);
    if (method === 'agent.events.open') {
      const rows = state.info.journal.streams;
      if (rows.length === 1 && result.result.stream.log_id === 'log-term2') {
        rows.push({ ...rows[0], log_id: 'log-term2', session_id: 'session-2' });
        state.pause('log-term2', null);
      }
    }
  };
  state.before = (method) => {
    if (method === 'agent.events.info' && state.bindings.size) {
      const waiting = ++polls <= samples;
      state.pause('log-term1', waiting ? 'waiting_for_idle' : null);
      state.info.journal.streams[0].position = waiting ? 0 : 3;
    }
  };
  return { dir, plan, options, state, a, transcript, polls: () => polls };
}

test('freeze waits past thirty samples for a stable takeover and seals a previously empty journal', async (t) => {
  const { dir, plan, options, state, polls } = await scanning(t, 31);
  const { probe } = await import('../runtimes/herdr/preflight.ts');
  const before = await probe(plan.machine, options.session, options.env);
  assert.equal(before.status, 'partial');
  assert.deepEqual(before.missing, ['ready']);
  assert.deepEqual(before.kinds.codex, ['ready']);
  assert.deepEqual(checkSnapshot(dir, [before]).blockers, ['m:codex']);
  const report = await freeze(options, plan);
  assert.ok(polls() >= 32);
  assert.equal(state.bindings.size, 1);
  assert.equal(state.acks.size, 0);
  seal(dir, [report]);
  const c = new Cutover(dir);
  assert.equal(c.status().paused, true);
  assert.deepEqual(c.pending('m'), report.key);
  c.close();
});

for (const [name, change, reason] of [
  ['busy', (m) => (m.a.agent_status = 'working'), /尚未空闲/],
  ['request', (m) => Object.assign(m.a, { request_ids: [1] }), /尚未空闲/],
  ['turn between snapshots', (m) => m.a.state_change_seq++, /状态序号/],
  ['reply', (m) => m.a.reply_seq++, /6A 最后观察位置/],
  ['tool', (m) => m.a.tool_call_seq++, /6A 最后观察位置/],
  ['claim', (m) => (m.a.remote_answers = false), /认领/],
  ['append', (m) => fs.appendFileSync(m.transcript, '{}\n'), /对话文件/],
  ['rewrite', (m) => fs.writeFileSync(m.transcript, '[]\n'), /对话文件/],
  ['journal', (m) => (m.state.info.log_id = m.state.info.journal.journal_id = 'replacement'), /日志身份/],
  ['event', (m) => m.state.pages.set('log-term1', [reply(1)]), /事件/],
  ['gap', (m) => m.state.gap('log-term1', 0), /不连续/],
  ['storage', (m) => m.state.pause('log-term1', 'retry_storage'), /retry_storage/],
  ['position', (m) => (m.state.info.journal.streams[0].position = 4), /位置/],
  ['sibling fault', (m) => m.state.pause('log-term2', 'binding_changed'), /other.*binding_changed/],
  ['sibling event', (m) => m.state.pages.set('log-term2', [reply(1)]), /other.*事件/],
] as [string, (m: Awaited<ReturnType<typeof scanning>>) => unknown, RegExp][]) {
  test('freeze detects ' + name + ' while another sample is pending', async (t) => {
    const m = await scanning(t, 2, name.startsWith('sibling'));
    const before = m.state.before;
    m.state.before = (method, params) => {
      before(method, params);
      if (method === 'agent.events.info' && m.polls() === 1) change(m);
    };
    await assert.rejects(freeze(m.options, m.plan), reason);
    assert.ok(m.polls() <= 2);
    assert.equal(m.state.acks.size, 0);
  });
}

test('freeze bounds the entire wait and resumes the same registration after timeout', async (t) => {
  const m = await scanning(t, 1);
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  const after = m.state.after;
  m.state.after = (method, result) => {
    after(method, result);
    if (method === 'agent.events.info' && m.polls() === 1) elapsed += 91000;
  };
  await assert.rejects(freeze(m.options, m.plan), /超时/);
  assert.equal(m.polls(), 1);
  await freeze(m.options, m.plan);
  assert.equal(m.state.bindings.size, 1);
});

test('history alone seals a healthy generation-two journal without streams or verified turns', async (t) => {
  const { dir, db } = legacy(t);
  db.exec("update runtime_processes set state='exited';update sessions set process=null");
  const [plan] = prepare(dir);
  const { report, h } = await staged(t, plan);
  assert.equal(h.state.bindings.size, 0);
  seal(dir, [report]);
  const c = new Cutover(dir);
  assert.deepEqual(c.pending('m'), report.key);
  c.close();
});

test('late registration drains an exit even if the new log has already left the active inventory', async (t) => {
  const m = await scanning(t, 0);
  seal(m.dir, [], m.plan.batch);
  const c = new Cutover(m.dir);
  t.after(() => c.close());
  const runtime = await DurableRuntime.open(m.options, true);
  t.after(() => runtime.stop());
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  const after = m.state.after;
  m.state.after = (method, result) => {
    after(method, result);
    if (method === 'agent.events.info' && m.polls()) {
      elapsed += 30000;
      result.result.info.journal.streams = [];
      m.state.pages.set('log-term1', [fact(1, { type: 'exited', drain_complete: true })]);
    }
  };
  const receipt = await runtime.importRuntime(c.pending('m')!);
  assert.equal(runtime.store.get('process', 'p-m')?.state, 'exited');
  assert.equal(receipt.issues.length, 1);
  assert.match(receipt.issues[0].message, /可能未同步/);
});

test('freeze rechecks the process binding once the scan catches up', async (t) => {
  const m = await scanning(t, 1);
  const after = m.state.after;
  m.state.after = (method, result) => {
    after(method, result);
    if (method === 'agent.events.open' && m.polls()) result.result.stream.binding.pid++;
  };
  await assert.rejects(freeze(m.options, m.plan), /进程实例已变化/);
  assert.equal(m.state.bindings.size, 1);
});
