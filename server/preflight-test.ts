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
import { PolledRuntimeStore } from '../machines/polled-runtime-store.ts';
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
  const integration = {
    format: 'text',
    owner_evidence: 'writable_transcript',
    failures: [],
    ownership: true,
    public_messages: true,
    identity: ['id'],
    progress: ['progress'],
    final: 'final',
    complete: 'done',
    cancel: 'cancel',
    tools: 'result',
    answerable: [],
  };
  return {
    server_instance: 'server',
    generation: 2,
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
      claude: { ...integration, owner_evidence: 'interactive_session_registry', progress: true },
      codex: integration,
      agy: { ...integration, owner_evidence: 'writable_presence_lock', progress: true, tool_start: false },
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
      integrations: { ...data.integrations, agy: { ...data.integrations.agy, paused: 'visibility_unverified' } },
    });
    const partial = await read();
    assert.equal(partial.status, 'partial');
    assert.ok(partial.kinds.agy.includes('visibility_unverified'));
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
  assert.equal(protocol, 22);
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
  const runtime = new PolledRuntimeStore(file),
    sessions = new SessionStore(file);
  new TaskStore(file).close();
  runtime.saveProcess({
    machine: 'm',
    process: 'p',
    ref: 'pane',
    resume: 'conversation',
    state: 'live',
    attached: true,
    kind: 'codex',
    cwd: '/work',
    requests: [],
    turn: null,
    lastStateSeq: 0,
    replySeq: 0,
  });
  const db = new DatabaseSync(file);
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
  assert.deepEqual(checkSnapshot(dir, []).blockers, ['source:p', 'm:codex']);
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

test('a 6B trial cannot recreate runtime tables or write any server state', (t) => {
  const dir = temporary(t),
    file = path.join(dir, 'tasks.db');
  const db = new DatabaseSync(file);
  db.exec('create table runtime_migration(batch text primary key)');
  db.close();
  const before = fs.readFileSync(file);
  assert.throws(() => refuseOlderState(dir), /6B/);
  const result = spawnSync(process.execPath, ['bin/bridge-server.ts'], {
    cwd: path.resolve(import.meta.dirname, '..'),
    env: { HOME: dir, BRIDGE_STATE: dir, PORT: '0' },
    timeout: 10000,
  });
  assert.equal(result.status, 1);
  assert.deepEqual(fs.readdirSync(dir), ['tasks.db']);
  assert.deepEqual(fs.readFileSync(file), before);
});

test('the standalone commands use a temporary client configuration and a frozen snapshot only', async (t) => {
  const { dir } = snapshot(t);
  const env = { HOME: dir, XDG_CONFIG_HOME: dir, BRIDGE_CLIENT_CONFIG: path.join(dir, 'client.json') };
  fs.writeFileSync(
    env.BRIDGE_CLIENT_CONFIG,
    JSON.stringify({ url: 'ws://localhost', token: 'fixture', runtime: { settings: { session: 'work' } } }),
    { mode: 0o600 },
  );
  const fake = await fakeHerdrApi(herdrSocket('work', env), {
    answer: () => ({ result: { type: 'agent_events_info', info: info() } }),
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
    await assert.rejects(run(process.execPath, ['bin/preflight.ts', 'control', dir], { env }), { code: 1 });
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
  assert.deepEqual(checkSnapshot(dir, [assess('m', 'work', { ...info(), ready: false })]).blockers, ['m:codex']);
  assert.equal(checkSnapshot(dir, [assess('m', 'work', info())]).allowed, true);
});

test('a report must prove a unique loaded source for each live conversation', (t) => {
  const { dir } = snapshot(t);
  const report = assess('m', 'work', info());
  assert.deepEqual(checkSnapshot(dir, [report, report]).blockers, ['report:m']);
  const check = (active: object[]) => checkSnapshot(dir, [assess('m', 'work', { ...info(), active })]).blockers;
  const feed = info().active[0];
  assert.deepEqual(check([]), ['source:p']);
  assert.deepEqual(check([{ ...feed, session_id: 'another' }]), ['source:p']);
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
  const first = assess('m', 'work', {
    ...data,
    generation: 1,
    ready: false,
    integrations: {
      ...data.integrations,
      claude: {
        ...data.integrations.claude,
        complete: false,
        final: false,
        cancel: false,
        tools: false,
        complete_paused: 'pending',
      },
    },
  });
  assert.deepEqual(first.kinds.claude, ['final', 'complete', 'cancel', 'tools', 'pending']);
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
      [{ result: { type: 'ok' } }, 'invalid'],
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

test('removed machines leave historical cursors without excusing unknown processes or events', (t) => {
  const { dir, sessions, db } = snapshot(t);
  sessions.setRuntimeCursor('removed', '17');
  const check = () => checkSnapshot(dir, [assess('m', 'work', info())]);
  assert.equal(check().allowed, true);
  assert.deepEqual(check().historicalCursors, [{ machine: 'removed', cursor: '17' }]);
  assert.equal(sessions.runtimeCursor('removed'), '17');
  db.exec("insert into runtime_events(machine,process,at,type,body) values('removed','old',1,'started','{}')");
  assert.ok(check().blockers.includes('unknown:removed'));
  db.exec("update runtime_processes set machine='removed'");
  assert.ok(check().blockers.includes('unclassified:p'));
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
  assert.match(row.evidence!, /^[a-f0-9]{64}$/);
  assert.deepEqual(result.inventory, [
    {
      machine: 'm',
      session: 'work',
      evidence: row.evidence,
      sources: { i: 'p' },
      cursor: '9',
      max: 9,
      processes: 1,
      deliveries: 1,
    },
  ]);
  data.active[0].generation = 'new';
  assert.notEqual(check().inventory[0].evidence, row.evidence);
  data.registered = [];
  assert.ok(check().blockers.includes('source:p'));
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
