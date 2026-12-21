// Linux. Pass a temporary build of herdr and an extracted 6A tree (see docs/releases.md).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { freePort } from './fixtures.ts';
import { DurableRuntime } from '../runtimes/herdr/durable-runtime.ts';
import { Cutover } from '../server/cutover.ts';

const [bin, old] = process.argv.slice(2).map((p) => fs.realpathSync(p));
assert(bin.startsWith('/tmp/') && old.startsWith('/tmp/'));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'norn-drill-'));
const state = root + '/control',
  file = state + '/tasks.db';
const port = await freePort(),
  url = 'ws://127.0.0.1:' + port + '/api/client';
const { Store } = await import(old + '/server/storage.ts');
const { SessionStore } = await import(old + '/sessions/session-store.ts');
const { TaskStore } = await import(old + '/tasks/task-store.ts');
const { PolledRuntimeStore } = await import(old + '/machines/polled-runtime-store.ts');
const { PolledRuntimes } = await import(old + '/machines/polled-runtime.ts');
const { refuseOlderState } = await import(old + '/server/migration.ts');
const { herdrRuntime } = await import(old + '/runtimes/herdr/herdr.ts');
const { checkSnapshot } = await import(old + '/server/preflight.ts');
const now = Date.now();
const children = new Set();
async function until(fn, label) {
  for (let i = 0; i < 200; i++) {
    if (await fn()) return;
    await delay(100);
  }
  throw Error('timeout: ' + label);
}
function launch(program, args, env) {
  const child = spawn(program, args, { env, cwd: env.HOME, stdio: 'inherit' });
  children.add(child);
  child.once('exit', () => children.delete(child));
  return child;
}
async function stop(child) {
  if (!children.has(child)) return;
  const done = once(child, 'exit');
  child.kill();
  await done;
}
function execute(env, ...args) {
  const result = spawnSync(process.execPath, args, { env, encoding: 'utf8', timeout: 60000 });
  if (result.status !== 0) throw Error(args.join(' ') + ' ' + result.stderr);
  return JSON.parse(result.stdout);
}
function sandbox(machine) {
  const home = root + '/' + machine;
  for (const d of ['config', 'data', 'cache', 'run', 'state', 'bin', 'work'])
    fs.mkdirSync(home + '/' + d, { recursive: true, mode: 0o700 });
  fs.symlinkSync('herdr-dev', home + '/config/herdr');
  fs.copyFileSync('testing/migration-codex.py', home + '/bin/codex');
  fs.chmodSync(home + '/bin/codex', 0o700);
  const env = {
    HOME: home,
    SHELL: '/bin/bash',
    TERM: 'xterm-256color',
    LANG: 'C.UTF-8',
    USER: 'tester',
    TMPDIR: home,
    PATH: home + '/bin:/usr/bin:/bin',
    XDG_CONFIG_HOME: home + '/config',
    XDG_STATE_HOME: home + '/state',
    XDG_DATA_HOME: home + '/data',
    XDG_CACHE_HOME: home + '/cache',
    XDG_RUNTIME_DIR: home + '/run',
    BRIDGE_CLIENT_CONFIG: home + '/client.json',
    PORT: String(port),
  };
  fs.writeFileSync(home + '/.bash_profile', 'export PATH=' + env.PATH + '\n');
  const token = randomUUID();
  fs.writeFileSync(env.BRIDGE_CLIENT_CONFIG, JSON.stringify({ url, token, runtime: { settings: { bin } } }), {
    mode: 0o600,
  });
  const adapter = herdrRuntime({ bin, env, session: 'default', log: console.log });
  return {
    machine,
    home,
    env,
    token,
    adapter,
    options: {
      env,
      session: 'default',
      root: home + '/.local/state/herdr-bridge',
      address: url,
      machine,
      automatic: false,
      log: console.log,
    },
  };
}
const alpha = sandbox('alpha'),
  beta = sandbox('beta'),
  machines = [alpha, beta];
const control = { ...sandbox('server').env, BRIDGE_STATE: state, BIND: '127.0.0.1' };
const migrate = (...args) => execute(control, 'bin/migrate.ts', ...args);
const serve = async () => {
  const server = launch(process.execPath, [path.resolve('bin/bridge-server.ts')], control);
  await until(
    () =>
      fetch('http://127.0.0.1:' + port + '/health').then(
        (r) => r.ok,
        () => false,
      ),
    'listener',
  );
  return server;
};
const client = (m) => launch(process.execPath, [path.resolve('bin/bridge-client.ts')], m.env);
const read = (sql) => {
  const db = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
};
const snapshot = () => JSON.parse(fs.readFileSync(state + '/state.json'));
const request = async () => {
  const key = fs.readFileSync(state + '/access-key', 'utf8').trim();
  return (
    await fetch('http://127.0.0.1:' + port + '/api/migration', { headers: { authorization: 'Bearer ' + key } })
  ).json();
};
async function inventory(m) {
  const { stdout, status, stderr } = spawnSync(bin, ['api', 'snapshot'], { env: m.env, encoding: 'utf8' });
  assert.equal(status, 0, stderr);
  const { agents, panes } = JSON.parse(stdout).result.snapshot;
  return {
    agents: agents.map((a) => [a.pane_id, a.terminal_id, a.agent_session?.value, a.remote_answers]),
    panes: panes.map((p) => p.terminal_id),
  };
}
async function verifyOriginal() {
  refuseOlderState(state);
  const runtimes = new PolledRuntimes({ database: file });
  for (const m of machines) {
    const list = await m.adapter.list();
    await runtimes.observe({ id: m.machine }, list);
    for (const a of list.filter((x) => x.claimed))
      assert.equal(runtimes.of(m.machine).processOf(a.ref), m.ids.get(a.ref));
    assert.deepEqual(await inventory(m), m.original);
    assert(!fs.existsSync(m.home + '/typed'));
  }
}
async function seed() {
  fs.mkdirSync(state);
  const store = new Store(state),
    sessions = new SessionStore(file),
    runtime = new PolledRuntimeStore(file);
  new TaskStore(file).close();
  for (const m of machines) {
    const { machine, env, home, token, adapter } = m;
    launch(bin, ['server'], env);
    await until(() => fs.existsSync(home + '/config/herdr/herdr.sock'), 'isolated herdr');
    store.data.machines.push({
      id: machine,
      name: machine,
      enabled: true,
      tokenHash: createHash('sha256').update(token).digest('hex'),
    });
    m.ids = new Map();
    for (const name of machine === 'alpha' ? ['resident', 'adopted', 'unrelated'] : ['offline', 'caller']) {
      const start = { kind: 'codex', title: name, cwd: home + '/work' };
      const ref = await adapter.start({ ...start, group: 'drill', name, command: [], timeoutMs: 16000 });
      if (name === 'unrelated') continue;
      if (name === 'caller') {
        m.caller = ref;
        continue;
      }
      await adapter.claim({ agent: ref });
      const id = randomUUID();
      m.ids.set(ref, id);
      const attached = name === 'adopted';
      const a = (await adapter.list()).find((a) => a.ref === ref);
      assert(a.claimed && a.session);
      runtime.saveProcess({
        process: id,
        machine,
        state: 'live',
        ref,
        kind: a.kind,
        cwd: a.cwd,
        attached: attached || undefined,
        requests: [],
        turn: null,
        resume: a.session,
        lastStateSeq: a.stateSeq,
        replySeq: a.replySeq ?? 0,
        toolCallSeq: a.toolCallSeq ?? 0,
      });
      runtime.setDelivery(id, 'already-done', 'delivered');
      runtime.append(machine, id, now, { type: 'started', ...start });
      sessions.saveSession({
        id: name,
        process: id,
        starting: false,
        inTurn: false,
        requests: [],
        conversation: a.session,
        closing: false,
        lastActiveAt: now,
        createdAt: now,
        spec: { title: name, agent: attached ? { machine, adopt: ref } : { machine, start } },
      });
      sessions.addInput({ session: name, id: 'old', state: 'done', delivery: 'already-done', at: now });
      if (!attached) sessions.addInput({ session: name, id: 'new', text: 'after-migration', state: 'queued', at: now });
      sessions.subscribe(name, 'auditor', ['reply'], 0);
    }
    sessions.setRuntimeCursor(machine, String(read('select max(seq) n from runtime_events')[0].n));
    m.original = await inventory(m);
  }
  store.data.topics.push({
    id: 'resident',
    bindingId: 'private',
    appId: 'test',
    chatId: 'demo',
    rootId: 'demo',
    title: 'resident',
    state: 'open',
    machineId: 'alpha',
    error: '',
    messageIds: [],
    cards: [],
    reactions: [],
    createdAt: now,
    session: 'resident',
  });
  store.data.residentSessions.push({ topicId: 'resident', resident: { posted: ['old'] } });
  store.data.schedules.push({
    id: 'daily',
    bindingId: 'private',
    mode: 'run',
    cron: '0 8 * * *',
    task: 'daily',
    paused: true,
    createdBy: { api: true },
    createdAt: now,
    handledUntil: now,
    count: 0,
    runs: [],
  });
  store.data.notices.push({
    machineId: 'beta',
    keptAt: now,
    notice: { pane_id: beta.caller, agent: 'codex', call_id: 1, text: 'notice' },
  });
  store.save();
}
async function freeze(round) {
  const plans = migrate('plan', state, root + '/plans' + round);
  const reports = [];
  for (const m of machines) {
    m.plan = plans.find((p) => p.machine === m.machine).file;
    const report = execute(m.env, 'bin/migrate.ts', 'freeze', m.plan);
    const repeat = execute(m.env, 'bin/migrate.ts', 'freeze', m.plan);
    assert.deepEqual(repeat.key, report.key);
    const file = m.home + '/frozen.json';
    fs.writeFileSync(file, JSON.stringify(report));
    reports.push(file);
  }
  return migrate('seal', state, ...reports);
}
async function rollback(round) {
  assert.throws(() => refuseOlderState(state), /6B/);
  for (const m of machines) {
    execute(m.env, 'bin/migrate.ts', 'undo', m.plan);
    execute(m.env, 'bin/migrate.ts', 'undo', m.plan);
    fs.renameSync(m.options.root + '/runtimes', m.home + '/archive' + round);
  }
  fs.renameSync(state, root + '/trial' + round);
  fs.cpSync(root + '/backup', state, { recursive: true });
  await verifyOriginal();
  assert.equal(snapshot().notices.length, 1);
  assert.equal(read("select * from session_inputs where state='queued'").length, 2);
}
async function main() {
  await seed();
  await verifyOriginal();
  const reports = machines.map((m) => {
    const probe = spawnSync(process.execPath, [old + '/bin/preflight.ts', 'machine', m.machine], {
      env: m.env,
      encoding: 'utf8',
    });
    return JSON.parse(probe.stdout);
  });
  const files = reports.map((report, i) => {
    const file = root + '/probe-' + i + '.json';
    fs.writeFileSync(file, JSON.stringify(report));
    return file;
  });
  const result = spawnSync(process.execPath, [old + '/bin/preflight.ts', 'control', state, ...files], {
    env: control,
    encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  const check = JSON.parse(result.stdout);
  assert.deepEqual(check.blockers, checkSnapshot(state, reports).blockers);
  console.log(
    '6A preflight',
    check.blockers,
    reports.map((r) => r.missing),
  );
  assert.deepEqual(check.blockers, ['alpha:codex', 'beta:codex']);
  for (const report of reports) assert.equal(report.info.journal.error, 'journal_not_open');
  for (const m of machines) {
    assert(!fs.existsSync(m.options.root + '/runtimes'));
    fs.cpSync(m.home + '/.codex', root + '/backup-' + m.machine, { recursive: true });
  }
  fs.cpSync(state, root + '/backup', { recursive: true });
  const before = fs.readFileSync(file);
  assert.throws(() => new Cutover(state), /6B-4/);
  assert.deepEqual(fs.readFileSync(file), before);
  await verifyOriginal();
  console.log('PASS pre-write refusal, backup and 6A observation');
  await freeze(1);
  let server = await serve();
  await stop(server);
  server = await serve();
  const first = client(alpha);
  await until(async () => (await request()).machines[0].state === '已导入', 'first receipt');
  await stop(first);
  await stop(server);
  await rollback(1);
  console.log('PASS interrupted trial, post-write rollback, original panes, claims and 6A management');
  await freeze(2);
  server = await serve();
  const clients = machines.map(client);
  await until(async () => (await request()).complete, 'both receipts before activation');
  assert.equal(migrate('status', state).paused, true);
  for (const child of clients) await stop(child);
  await stop(server);
  await rollback(2);
  console.log('PASS post-cleanup rollback before activation, preserved input queue and notice');
  const { batch } = await freeze(3);
  const c = new Cutover(state);
  const key = c.pending('alpha');
  c.close();
  const local = await DurableRuntime.open(alpha.options);
  const receipt = await local.importRuntime(key);
  assert.deepEqual(await local.importRuntime(key), receipt);
  assert.deepEqual(local.store.read(), []);
  await local.stop();
  console.log('PASS local commit, duplicate import and lost acknowledgement');
  server = await serve();
  const online = client(alpha);
  await until(async () => (await request()).machines[0].state === '已导入', 'replayed receipt');
  assert.equal(read('select count(*) n from runtime_processes')[0].n, 3);
  assert.equal(snapshot().notices.length, 1);
  assert(!fs.existsSync(alpha.home + '/typed'));
  await stop(server);
  server = await serve();
  assert((await request()).paused);
  migrate('activate', state, batch);
  const replies = () => read("select * from session_events where type='reply'");
  await until(() => replies().length === 1, 'online delivery');
  assert.equal(snapshot().notices.length, 1);
  assert.equal(read("select state from session_inputs where session='offline' and id='new'")[0].state, 'queued');
  console.log('PASS control restart, active online machine, pending notice and offline queue');
  const late = client(beta);
  await until(async () => (await request()).complete, 'late receipt');
  await until(() => read("select * from session_inputs where id='new' and state='done'").length === 2, 'both settled');
  assert.equal(replies().length, 2);
  assert.equal(read("select * from session_events where type='started'").length, 0);
  assert.equal(
    read("select * from sqlite_schema where name in ('runtime_processes','runtime_events','runtime_deliveries')")
      .length,
    0,
  );
  assert.equal(snapshot().residentSessions.length, 1);
  assert.equal(snapshot().schedules.length, 1);
  await until(
    () => fs.existsSync(beta.home + '/typed') && fs.readFileSync(beta.home + '/typed', 'utf8').includes('notice'),
    'one notice',
  );
  assert.equal(snapshot().notices.length, 0);
  await stop(late);
  await stop(online);
  await stop(server);
  for (const m of machines) {
    assert.deepEqual(await inventory(m), m.original);
    const typed = fs
      .readFileSync(m.home + '/typed', 'utf8')
      .trim()
      .split('\n');
    assert.equal(typed.filter((x) => x.includes('after-migration')).length, 1);
    assert.equal(typed.filter((x) => x.includes('notice')).length, m === beta ? 1 : 0);
    assert.equal(typed.length, m === beta ? 2 : 1);
  }
  console.log('PASS late import, atomic cleanup, one notice, one delivery and one final reply per queued input');
}
try {
  await main();
} finally {
  for (const child of [...children].reverse()) await stop(child);
  fs.rmSync(root, { recursive: true, force: true });
}
