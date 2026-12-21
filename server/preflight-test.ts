import { promisify } from 'node:util';
import { execFile, spawnSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fakeHerdrApi } from '../runtimes/herdr/fake-herdr-api.ts';
import { herdrSocket } from '../runtimes/herdr/relay.ts';
import { probe, assess } from '../runtimes/herdr/preflight.ts';
import { checkSnapshot } from './preflight.ts';

import { SessionStore } from '../sessions/session-store.ts';
import { TaskStore } from '../tasks/task-store.ts';
import { protocol } from '../machines/link.ts';
import { refuseOlderState } from './migration.ts';

function temporary(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'norn-probe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Generation two is a fixture for the proposed capabilities, not a claim about installed services.
function info() {
  const common = { ready: true, failures: [], ownership: true, public_messages: true, answerable: [] };
  const interactive = {
    ...common,
    mode: 'interactive',
    progress: true,
    final: false,
    complete: false,
    cancel: false,
    tools: false,
    complete_paused: 'status_evidence_and_transcript_drain_pending',
  };
  return {
    server_instance: 'server',
    generation: 2,
    control: 'agent.control',
    max_wait_ms: 25000,
    wait_while_paused: true,
    log_id: 'log',
    replay_range: [1, 4],
    durable_accept: true,
    continuous_replay: true,
    ack: true,
    handoff: true,
    ready: true,
    active: [
      {
        cli: 'codex',
        session_id: 'conversation',
        instance: 'i',
        terminal_id: 't',
        generation: 'stream',
        cli_version: null,
      },
    ],
    registered: ['t'],
    retiring: [],
    exited: [],
    integrations: {
      claude: {
        ...interactive,
        format: 'assistant.text',
        owner_evidence: 'interactive_session_registry',
        identity: ['sessionId', 'uuid', 'apiBlockIndex'],
      },
      codex: {
        ...common,
        format: 'event_msg.item_completed',
        owner_evidence: 'writable_transcript',
        identity: ['thread_id', 'turn_id', 'item.id'],
        progress: ['commentary', 'delivery=async', 'final_answer before joined input'],
        final: 'final_answer + task_complete',
        complete: 'task_complete',
        cancel: 'turn_aborted',
        tools: 'CommandExecution',
      },
      agy: {
        ...interactive,
        format: 'PLANNER_RESPONSE.content',
        owner_evidence: 'writable_presence_lock',
        identity: ['session', 'step_index'],
        launch_options: ['--model', '--settings', '--conversation'],
        tool_start: false,
      },
    },
  };
}

test('the configured session answers only info, including before upgrade and after rollback', async (t) => {
  const dir = temporary(t),
    env = { XDG_CONFIG_HOME: dir };
  let response: object = { error: { code: 'invalid_request' } };
  const fake = await fakeHerdrApi(herdrSocket('work', env), { answer: () => response });
  try {
    const read = () => probe('m', 'work', env);
    assert.equal((await read()).status, 'unsupported');
    const reply = (data: object) => {
      response = { result: { type: 'agent_events_info', info: data } };
    };
    reply({
      ...info(),
      generation: 1,
      ready: false,
      log_id: null,
      replay_range: null,
      ack: false,
      durable_accept: false,
      continuous_replay: false,
      handoff: false,
    });
    const first = await read();
    assert.equal(first.status, 'first');
    assert.ok(first.missing.includes('ack'));
    const data = info();
    reply({
      ...data,
      integrations: { ...data.integrations, agy: { ...data.integrations.agy, public_messages: false } },
    });
    const partial = await read();
    assert.equal(partial.status, 'partial');
    assert.ok(partial.kinds.agy.includes('public_messages'));
    assert.deepEqual(partial.kinds.codex, []);
    reply(data);
    assert.equal((await read()).status, 'ready');
    reply({ ...data, ack: false });
    assert.ok((await read()).missing.includes('ack'));
    reply({ ...data, active: [{ ...data.active[0], paused: 'ownership' }] });
    assert.ok((await read()).kinds.codex.includes('ownership'));
    response = { error: { code: 'invalid_request' } };
    assert.equal((await read()).status, 'unsupported');
    assert.deepEqual(
      fake.requests.map(({ method, params }) => [method, params]),
      Array(7).fill(['agent.events.info', {}]),
    );
  } finally {
    await fake.close();
  }
  assert.equal((await probe('m', 'work', env)).status, 'unreachable');
  assert.equal(protocol, 23);
});

function snapshot(t: test.TestContext) {
  const dir = temporary(t),
    file = path.join(dir, 'tasks.db');
  fs.writeFileSync(
    path.join(dir, 'state.json'),
    JSON.stringify({
      machines: [{ id: 'm', enabled: false }],
      topics: [],
      asks: [],
      schedules: [],
      residentSessions: [],
    }),
  );
  const sessions = new SessionStore(file);
  new TaskStore(file).close();
  const db = new DatabaseSync(file);
  db.exec(`
create table if not exists runtime_processes(
  process text primary key,
  machine text not null,
  state text not null,
  ref text,
  exited_at integer,
  data text not null);
create index if not exists runtime_processes_machine on runtime_processes(machine, state);
create table if not exists runtime_deliveries(
  process text not null,
  input text not null,
  state text not null,
  primary key(process, input));
create table if not exists runtime_events(
  seq integer primary key autoincrement,
  machine text not null,
  process text not null,
  at integer not null,
  type text not null,
  body text not null);
create index if not exists runtime_events_machine on runtime_events(machine, seq);`);
  const runtime = {
    process: (id: string) =>
      JSON.parse(String(db.prepare('select data from runtime_processes where process=?').get(id)?.data)),
    setDelivery: (p: string, i: string, state: string) =>
      db.prepare('insert into runtime_deliveries values(?,?,?)').run(p, i, state),
  };
  db.prepare("insert into runtime_processes values('p','m','live','pane',null,?)").run(
    JSON.stringify({
      resume: 'conversation',
      attached: true,
      kind: 'codex',
      cwd: '/work',
      requests: [],
      turn: null,
      lastStateSeq: 0,
      replySeq: 0,
    }),
  );
  t.after(() => db.close());
  db.exec(
    `insert into sessions(id,machine,process,created_at,data) values('s','m','p',1,'{"starting":false,"requests":[],"inTurn":false}')`,
  );
  return { dir, file, db, runtime, sessions };
}

test('even disabled machines need capabilities for retained processes, unused kinds alone can be disabled', (t) => {
  const { dir, file, runtime } = snapshot(t),
    data = info();
  data.integrations.agy.public_messages = false;
  const check = () => checkSnapshot(dir, [assess('m', 'work', data)]);
  const before = fs.readFileSync(file);
  assert.equal(check().allowed, true);
  assert.deepEqual(check().disabled, [{ machine: 'm', kind: 'agy' }]);
  assert.deepEqual(checkSnapshot(dir, []).blockers, ['m:codex']);
  data.integrations.codex.ownership = false;
  assert.deepEqual(check().blockers, ['m:codex']);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(runtime.process('p')?.attached, true);
  refuseOlderState(dir);
});

test('sealing requires idle records, ownership, settled sends and drained streams', (t) => {
  for (const [blocker, sql] of [
    ['process:p', "update runtime_processes set state='starting'"],
    ['process:p', "update runtime_processes set data=json_set(data,'$.turn',json('{}'))"],
    ['process:p', "update runtime_processes set data=json_set(data,'$.requests',json('[1]'))"],
    ['delivery', "insert into runtime_deliveries values('p','i','sending')"],
    ['cursor:m', "insert into runtime_events(machine,process,at,type,body) values('m','p',1,'started','{}')"],
    ['process:p', 'delete from sessions'],
    ['owner', "update sessions set process='gone'"],
    [
      'subscriber',
      `insert into session_subscriptions(session,consumer,types,from_seq) values('s','c','["reply"]',0);insert into session_events(session,at,type,body) values('s',1,'reply','{}')`,
    ],
    ['api_runs', "create table api_runs(state text,releasing integer);insert into api_runs values('running',0)"],
    ['session', "update sessions set data=json_set(data,'$.inTurn',1)"],
    ['session', 'update sessions set closing=1'],
    ['session', "update sessions set data=json_set(data,'$.renew',json('{}'))"],
    ['input', "insert into session_inputs(session,id,state,at) values('s','i','current',1)"],
    ['reply', "insert into session_replies(consumer,seq,session,inputs) values('c',1,'s','[]')"],
    ['send', "insert into deliveries values('d','t','o','{}','{}','k','sending','{}',null,1)"],
  ]) {
    const { dir, db } = snapshot(t);
    db.exec(sql);
    const result = checkSnapshot(dir, [assess('m', 'work', info())]);
    assert.equal(result.allowed, false, sql);
    assert.ok(result.blockers.includes(blocker), sql);
  }
});

test('link 23 refuses nonempty runtime tables before writing any state', (t) => {
  const dir = temporary(t),
    file = path.join(dir, 'tasks.db');
  const db = new DatabaseSync(file);
  db.exec('create table runtime_migration(batch text primary key)');
  db.close();
  const old = new DatabaseSync(file);
  old.exec('create table runtime_events(seq integer);insert into runtime_events values(1)');
  old.close();
  assert.throws(() => refuseOlderState(dir), /6B/);
  const rollback = new DatabaseSync(file);
  rollback.exec('drop table runtime_migration');
  rollback.close();
  refuseOlderState(dir);
  const pristine = fs.readFileSync(file);
  const result = spawnSync(process.execPath, ['bin/bridge-server.ts'], {
    cwd: path.resolve(import.meta.dirname, '..'),
    env: { HOME: dir, BRIDGE_STATE: dir, PORT: 'invalid' },
    timeout: 10000,
  });
  assert.equal(result.status, 1);
  assert.ok(fs.readFileSync(file).equals(pristine), 'startup modified the database');
  assert.deepEqual(fs.readdirSync(dir), ['tasks.db']);
  assert.match(String(result.stderr), /6B-4/);
});

function coveredInfo() {
  const data = info();
  for (const cli of ['claude', 'agy']) {
    data.registered.push(cli);
    data.active.push({ ...data.active[0], cli, instance: cli, terminal_id: cli });
  }
  return data;
}

test('unmatched alone marks incomplete coverage without implying a paused stream', (t) => {
  const { dir } = snapshot(t);
  const data = coveredInfo();
  data.active[0].session_id = 'different';
  const report = assess('m', 'work', data);
  assert.equal(report.unverified, undefined);
  const result = checkSnapshot(dir, [report]);
  assert.equal(result.allowed, true);
  assert.equal(result.hasUnverified, true);
  assert.deepEqual(result.inventory[0].unmatched, ['p']);
  assert.equal(result.inventory[0].unverified, '未匹配的进程未验证实际文件读取。');
});

test('the standalone commands use a temporary client configuration and a frozen snapshot only', async (t) => {
  const { dir, db } = snapshot(t);
  const data = coveredInfo();
  const env = { HOME: dir, XDG_CONFIG_HOME: dir, BRIDGE_CLIENT_CONFIG: path.join(dir, 'client.json') };
  fs.writeFileSync(
    env.BRIDGE_CLIENT_CONFIG,
    JSON.stringify({ url: 'ws://localhost', token: 'fixture', runtime: { settings: { session: 'work' } } }),
    { mode: 0o600 },
  );
  const fake = await fakeHerdrApi(herdrSocket('work', env), {
    answer: () => ({ result: { type: 'agent_events_info', info: data } }),
  });
  try {
    const run = promisify(execFile);
    const { stdout } = await run(process.execPath, ['bin/preflight.ts', 'machine', 'm'], { env });
    const file = path.join(dir, 'report.json');
    fs.writeFileSync(file, stdout);
    assert.equal(JSON.parse(stdout).session, 'work');
    assert.equal(stdout.includes('fixture'), false);
    const check = await run(process.execPath, ['bin/preflight.ts', 'control', dir, file], { env });
    assert.equal(JSON.parse(check.stdout).allowed, true);
    assert.equal(JSON.parse(check.stdout).hasUnverified, false);
    assert.equal(JSON.parse(stdout).hasUnverified, false);
    db.exec("update runtime_processes set data=json_set(data,'$.kind','claude')");
    Object.assign(data.active[1], { paused: 'awaiting_metadata', instance: null });
    async function incomplete(...args: string[]) {
      let output = '';
      await assert.rejects(
        run(process.execPath, ['bin/preflight.ts', ...args], { env }),
        (e: { code: number; stdout: string }) => {
          output = e.stdout;
          return e.code === 3;
        },
      );
      const result = JSON.parse(output);
      assert.equal(result.hasUnverified, true);
      return result;
    }
    const machine = await incomplete('machine', 'm');
    assert.equal(machine.status, 'ready');
    assert.doesNotMatch(machine.unverified, /未匹配/);
    fs.writeFileSync(file, JSON.stringify(machine));
    const control = await incomplete('control', dir, file);
    assert.equal(control.allowed, true);
    assert.deepEqual(control.inventory[0].unmatched, ['p']);
    assert.match(control.inventory[0].unverified, /未匹配/);
    db.exec("update runtime_processes set data=json_set(data,'$.kind','codex')");
    await assert.rejects(
      run(process.execPath, ['bin/preflight.ts', 'control', dir], { env }),
      (e: { code: number; stdout: string }) => {
        const failure = JSON.parse(e.stdout);
        assert.equal(failure.allowed, false);
        assert.deepEqual(failure.blockers, ['m:codex']);
        return e.code === 1;
      },
    );
  } finally {
    await fake.close();
  }
});

test('a failed capability blocks retained history, and queued inputs survive a successful check', (t) => {
  const { dir, db } = snapshot(t);
  db.exec("insert into session_inputs(session,id,state,at) values('s','i','queued',1)");
  assert.equal(checkSnapshot(dir, [assess('m', 'work', info())]).allowed, true);
  assert.equal(db.prepare('select state from session_inputs').get()?.state, 'queued');
  db.exec(
    "delete from sessions;update runtime_processes set state='exited';insert into runtime_deliveries values('p','i','unknown')",
  );
  assert.deepEqual(checkSnapshot(dir, [assess('m', 'work', { ...info(), ack: false })]).blockers, ['m:codex']);
  assert.equal(checkSnapshot(dir, [assess('m', 'work', info())]).allowed, true);
});

test('a matching source is optional but ambiguous matches block sealing', (t) => {
  const { dir } = snapshot(t);
  const report = assess('m', 'work', info());
  assert.deepEqual(checkSnapshot(dir, [report, report]).blockers, ['report:m']);
  const check = (active: object[]) => checkSnapshot(dir, [assess('m', 'work', { ...info(), active })]).blockers;
  const feed = info().active[0];
  assert.deepEqual(check([]), []);
  assert.deepEqual(check([{ ...feed, session_id: 'another' }]), []);
  assert.deepEqual(check([feed, { ...feed, instance: 'j' }]), ['source:p']);
  assert.deepEqual(check([feed]), []);
});

test('a malformed replay range cannot certify a service', () => {
  assert.notEqual(assess('m', 'work', { ...info(), replay_range: [] }).status, 'ready');
});

test('exit history, empty logs and unregistered terminals do not gate a CLI', () => {
  const data = info();
  const result = assess('m', 'work', {
    ...data,
    replay_range: null,
    exited: [{ cli: 'agy', paused: 'old' }],
    active: [...data.active, { cli: 'codex', terminal_id: 'manual', cli_version: 'old', paused: 'checking' }],
  });
  assert.deepEqual(result.missing, []);
  assert.deepEqual(result.kinds, { claude: [], codex: [], agy: [] });
  assert.equal(result.status, 'ready');
  assert.equal(assess('m', 'work', { ...data, active: [], registered: [] }).status, 'ready');
  assert.deepEqual(assess('m', 'work', { ...data, retiring: data.active }).missing, ['retiring']);
});

test('missing integrations, evidence and registered failures are reported per kind', () => {
  const data = info();
  const check = (codex: unknown) => assess('m', 'work', { ...data, integrations: { ...data.integrations, codex } });
  assert.deepEqual(check(undefined).kinds.codex, ['integration']);
  assert.equal(check(undefined).status, 'partial');
  for (const key of [
    'format',
    'owner_evidence',
    'failures',
    'ownership',
    'public_messages',
    'identity',
    'progress',
    'final',
    'complete',
    'cancel',
    'tools',
    'answerable',
  ]) {
    assert.deepEqual(check({ ...data.integrations.codex, [key]: undefined }).kinds.codex, [key], key);
  }
  assert.deepEqual(
    check({
      ...data.integrations.codex,
      failures: [{ terminal_id: 't', reason: 'owner_changed', recovery: 'new_binding' }],
    }).kinds.codex,
    ['owner_changed'],
  );
  assert.deepEqual(assess('m', 'work', { ...data, generation: 1, ready: false }).kinds.claude, []);
  assert.deepEqual(assess('m', 'work', data).progressOnly, ['claude', 'agy']);
});

test('unsupported official servers and malformed or mismatched responses are distinct', async (t) => {
  const env = { HOME: temporary(t) };
  let response: object | string = '';
  const fake = await fakeHerdrApi(herdrSocket('default', env), { answer: () => response });
  try {
    for (const [answer, status] of [
      [{ id: '', error: { code: 'invalid_request' } }, 'unsupported'],
      [{ id: 'wrong', error: { code: 'invalid_request' } }, 'invalid'],
      [{ id: '', result: { type: 'agent_events_info', info: info() } }, 'invalid'],
      [{ error: { code: 'other' } }, 'invalid'],
      [{ result: { type: 'ok', info: info() } }, 'invalid'],
      [{ result: { type: 'agent_events_info', info: { generation: 99 } } }, 'invalid'],
      ['not JSON', 'invalid'],
    ] as const) {
      response = answer;
      assert.equal((await probe('m', 'default', env)).status, status);
    }
  } finally {
    await fake.close();
  }
});

function removedMachine(t: test.TestContext) {
  const { dir, sessions, db } = snapshot(t);
  db.exec("update runtime_processes set machine='gone'; update sessions set machine='gone'");
  return { sessions, db, check: () => checkSnapshot(dir, [assess('m', 'work', info())]) };
}

test('removed machines retain only settled history without blocking sealing, even without a cursor', (t) => {
  const { db, sessions, check } = removedMachine(t);
  db.exec(`insert into runtime_events(machine,process,at,type,body) values('gone','p',1,'started','{}');
update runtime_processes set state='exited';update sessions set closed_at=1;
insert into runtime_deliveries values('p','old','delivered'),('p','unknown','unknown')`);
  assert.equal(check().allowed, true);
  sessions.setRuntimeCursor('gone', '17');
  const result = check();
  assert.deepEqual(result.blockers, []);
  assert.deepEqual(result.historicalCursors, [{ machine: 'gone', cursor: '17' }]);
  assert.deepEqual(result.historicalRuntime, [{ machine: 'gone', processes: 1, events: 1 }]);
  assert.equal(result.inventory[0].processes, 0);
  assert.equal(sessions.runtimeCursor('gone'), '17');
});

test('removed machines cannot abandon open or closing sessions even without a process', (t) => {
  const { db, check } = removedMachine(t);
  db.exec(
    "delete from runtime_processes;update sessions set process=null;insert into session_inputs(session,id,state,at) values('s','i','queued',1)",
  );
  assert.equal(check().allowed, false);
  assert.deepEqual(check().blockers, ['removed:gone:session:s:open']);
  db.exec('update sessions set closing=1,closed_at=1');
  assert.ok(check().blockers.includes('removed:gone:session:s:closing'));
});

test('removed machines identify all live process owners and block orphaned starts', (t) => {
  const { db, check } = removedMachine(t);
  const result = check();
  assert.equal(result.allowed, false);
  assert.ok(result.blockers.includes('removed:gone:session:s:open'));
  assert.ok(result.blockers.includes('removed:gone:process:p:live:session:s'));
  assert.deepEqual(result.historicalRuntime, []);
  db.exec(`insert into sessions(id,machine,process,created_at,data) select 'other',machine,process,1,data from sessions;
update runtime_processes set data=json_set(data,'$.kind','unknown','$.requests',json('[1]'),'$.turn',json('{}'))`);
  for (const id of ['s', 'other']) assert.ok(check().blockers.includes('removed:gone:process:p:live:session:' + id));
  db.exec('delete from sessions');
  for (const state of ['starting', 'live']) {
    db.prepare('update runtime_processes set state=?').run(state);
    assert.deepEqual(check().blockers, ['removed:gone:process:p:' + state]);
  }
});

test('removed process and delivery identify a session on a different machine', (t) => {
  const { db, check } = removedMachine(t);
  db.exec("update sessions set machine='m';insert into runtime_deliveries values('p','i','pending')");
  const result = check();
  assert.equal(result.allowed, false);
  assert.ok(result.blockers.includes('removed:gone:process:p:live:session:s'));
  assert.ok(result.blockers.includes('removed:gone:delivery:p:i:pending:session:s'));
});

test('undelivered inputs on removed machines block even after exit and name the session', (t) => {
  const { db, check } = removedMachine(t);
  db.exec(
    "update runtime_processes set state='exited';update sessions set closed_at=1;insert into runtime_deliveries values('p','i','pending')",
  );
  for (const state of ['pending', 'sending']) {
    db.prepare('update runtime_deliveries set state=?').run(state);
    const result = check();
    assert.equal(result.allowed, false);
    assert.deepEqual(result.blockers, ['removed:gone:delivery:p:i:' + state + ':session:s']);
  }
  db.exec('delete from sessions');
  assert.deepEqual(check().blockers, ['removed:gone:delivery:p:i:sending']);
});

test('inventory binds the snapshot and registered stream to the migration counts', (t) => {
  const { dir, db, sessions, runtime } = snapshot(t);
  const data = info();
  const check = () => checkSnapshot(dir, [assess('m', 'work', data)]);
  const initial = check();
  assert.match(initial.digest, /^[a-f0-9]{64}$/);
  assert.equal(initial.digest, check().digest);
  const state = path.join(dir, 'state.json');
  fs.appendFileSync(state, '\n');
  const changed = check();
  assert.notEqual(changed.digest, initial.digest);
  db.exec("insert into runtime_events(seq,machine,process,at,type,body) values(9,'m','p',1,'started','{}')");
  sessions.setRuntimeCursor('m', '9');
  runtime.setDelivery('p', 'i', 'delivered');
  const result = check();
  assert.notEqual(changed.digest, result.digest);
  const [row] = result.inventory;
  assert.equal(row.unverified, '仅有声明的种类未验证实际文件读取。');
  assert.equal(result.hasUnverified, true);
  assert.match(row.evidence!, /^[a-f0-9]{64}$/);
  assert.deepEqual(result.inventory, [
    {
      machine: 'm',
      session: 'work',
      evidence: row.evidence,
      sources: { i: 'p' },
      sessions: [{ process: 'p', title: 's' }],
      registered: ['t'],
      unmatched: [],
      uncheckedStreams: [],
      declarationOnly: ['claude', 'agy'],
      unverified: row.unverified,
      cursor: '9',
      max: 9,
      processes: 1,
      deliveries: 1,
    },
  ]);
  data.active[0].generation = 'new';
  assert.notEqual(check().inventory[0].evidence, row.evidence);
  data.registered = [];
  data.active = [];
  const unregistered = check();
  assert.equal(unregistered.allowed, true);
  assert.deepEqual(unregistered.inventory[0].registered, []);
  assert.deepEqual(unregistered.inventory[0].unmatched, ['p']);
  assert.ok(unregistered.inventory[0].unverified);
  assert.deepEqual(unregistered.inventory[0].declarationOnly, ['claude', 'codex', 'agy']);
});

test('common capabilities and stream generations must be proved independently', () => {
  const data = info();
  for (const key of [
    'generation',
    'server_instance',
    'log_id',
    'durable_accept',
    'continuous_replay',
    'ack',
    'handoff',
    'ready',
    'replay_range',
    'registered',
    'active',
    'retiring',
  ]) {
    assert.deepEqual(assess('m', 'work', { ...data, [key]: undefined }).missing, [key], key);
  }
  for (const key of ['generation', 'instance', 'session_id']) {
    assert.deepEqual(
      assess('m', 'work', { ...data, active: [{ ...data.active[0], [key]: null }] }).kinds.codex,
      ['active'],
      key,
    );
  }
  for (const range of [
    [2, 1],
    [-1, 0],
    [1.2, 4],
    [1, 2, 3],
  ]) {
    assert.deepEqual(assess('m', 'work', { ...data, replay_range: range }).missing, ['replay_range']);
  }
});

test('progress-only integrations can migrate without registering a terminal or proving completion from a file', (t) => {
  const { dir, db } = snapshot(t);
  for (const kind of ['claude', 'agy']) {
    db.prepare("update runtime_processes set data=json_set(data,'$.kind',?)").run(kind);
    const report = assess('m', 'work', { ...info(), registered: [], active: [] });
    assert.equal(report.status, 'ready');
    assert.equal(checkSnapshot(dir, [report]).allowed, true);
    const data = info();
    data.integrations[kind as 'claude' | 'agy'].public_messages = false;
    assert.deepEqual(checkSnapshot(dir, [assess('m', 'work', data)]).blockers, ['m:' + kind]);
  }
});

test('checking terminal ownership or waiting for metadata is not an integration failure', (t) => {
  const { dir } = snapshot(t);
  for (const paused of ['checking', 'awaiting_metadata']) {
    const data = info();
    const report = assess('m', 'work', { ...data, active: [{ ...data.active[0], instance: null, paused }] });
    assert.equal(report.status, 'ready');
    const result = checkSnapshot(dir, [report]);
    assert.equal(result.allowed, true);
    assert.deepEqual(report.uncheckedStreams, [
      { kind: 'codex', terminal: 't', session: 'conversation', generation: 'stream', reason: paused },
    ]);
    assert.deepEqual(result.inventory[0].uncheckedStreams, report.uncheckedStreams);
    assert.deepEqual(result.inventory[0].unmatched, ['p']);
    assert.ok(report.unverified);
    assert.ok(result.inventory[0].unverified);
  }
});

test('source evidence ignores cache activity, sequence numbers and map iteration order', (t) => {
  const { dir } = snapshot(t),
    data = info();
  const feed = data.active[0],
    other = { ...feed, terminal_id: 'second', session_id: 'other', instance: 'j' };
  const evidence = (info: object) => checkSnapshot(dir, [assess('m', 'work', info)]).inventory[0].evidence;
  const first = evidence({
    ...data,
    registered: ['t', 'second'],
    active: [{ ...feed, cached_bytes: 1, first_seq: 1, last_seq: 5 }, other],
  });
  const second = evidence({
    ...data,
    registered: ['second', 't'],
    active: [other, { ...feed, cached_bytes: 23, first_seq: 2, last_seq: 7 }],
    replay_range: [2, 7],
    integrations: Object.fromEntries(Object.entries(data.integrations).reverse()),
  });
  assert.equal(first, second);
});

test('one source instance cannot attest two live processes', (t) => {
  const { dir, db } = snapshot(t);
  db.exec(`insert into runtime_processes(process,machine,state,ref,data) select 'q',machine,state,'other',data from runtime_processes;
insert into sessions(id,machine,process,created_at,data) select 'other',machine,'q',created_at,data from sessions`);
  assert.ok(checkSnapshot(dir, [assess('m', 'work', info())]).blockers.some((reason) => reason.startsWith('source:')));
});

test('the standalone check enforces the startup migration boundary', (t) => {
  const { dir, db } = snapshot(t);
  db.exec('create table runtime_migration(batch text primary key)');
  assert.throws(() => checkSnapshot(dir, []), /6B/);
});

test('pending starts, active asks, schedules and resident handoffs block a frozen snapshot', (t) => {
  const { dir } = snapshot(t),
    file = path.join(dir, 'state.json'),
    state = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const [key, value, reason] of [
    ['topics', { state: 'starting' }, 'starting or active'],
    ['asks', { state: 'starting', unanswered: [] }, 'starting or active'],
    ['asks', { state: 'open', unanswered: ['i'] }, 'starting or active'],
    ['asks', { state: 'closed', unanswered: [], releasing: true }, 'starting or active'],
    ['schedules', { active: {} }, 'starting or active'],
    ['residentSessions', { resident: { handingOff: true } }, 'handoff'],
    ['residentSessions', { resident: { handoffInput: 'i' } }, 'handoff'],
    ['residentSessions', { resident: { handoffRequestedAt: 1 } }, 'handoff'],
  ] as const) {
    fs.writeFileSync(file, JSON.stringify({ ...state, [key]: [value] }));
    assert.ok(checkSnapshot(dir, [assess('m', 'work', info())]).blockers.includes(reason), key);
  }
});

test('progress mode requires interactive Claude or agy with the documented settlement gap', () => {
  const data = info();
  for (const [kind, fields] of [
    ['claude', { mode: 'batch' }],
    ['agy', { complete_paused: 'other' }],
    ['codex', {}],
  ] as const) {
    const result = assess('m', 'work', {
      ...data,
      integrations: { ...data.integrations, [kind]: { ...data.integrations.claude, ...fields } },
    });
    assert.equal(result.status, 'partial', kind);
    assert.equal(result.progressOnly.includes(kind), false);
    assert.ok(result.kinds[kind].includes('complete'));
  }
});

test('global readiness cannot disable another supported integration during preflight', (t) => {
  const { dir } = snapshot(t);
  const data = info();
  data.ready = false;
  data.integrations.agy.ready = false;
  data.integrations.agy.ownership = false;
  const report = assess('m', 'work', data);
  assert.ok(report.missing.includes('ready'));
  const result = checkSnapshot(dir, [report]);
  assert.deepEqual(result.blockers, []);
  assert.deepEqual(result.disabled, [{ machine: 'm', kind: 'agy' }]);
  data.integrations.codex.ownership = false;
  assert.deepEqual(checkSnapshot(dir, [assess('m', 'work', data)]).blockers, ['m:codex']);
});
