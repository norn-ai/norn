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
  for (let i = 0; i < 600; i++) {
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
  gamma = sandbox('gamma'),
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
async function seed(extra = false) {
  if (!extra) fs.mkdirSync(state);
  const store = new Store(state),
    sessions = new SessionStore(file),
    runtime = new PolledRuntimeStore(file);
  new TaskStore(file).close();
  for (const m of extra ? [gamma] : machines) {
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
    m.refs = {};
    const names = extra
      ? ['sleeping']
      : machine === 'alpha'
        ? ['resident', 'adopted', 'unrelated']
        : ['offline', 'caller', 'direct', 'ending'];
    for (const name of names) {
      const start = { kind: 'codex', title: name, cwd: home + '/work' };
      const ref = await adapter.start({ ...start, group: 'drill', name, command: [], timeoutMs: 16000 });
      m.refs[name] = ref;
      if (name === 'unrelated') continue;
      if (name === 'caller') {
        m.caller = ref;
        continue;
      }
      await adapter.claim({ agent: ref });
      const id = randomUUID();
      m.ids.set(ref, id);
      const attached = ['adopted', 'direct', 'ending', 'sleeping'].includes(name);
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
  if (extra) {
    store.save();
    return;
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
    if (m === gamma) {
      fs.chmodSync(gamma.home + '/config/herdr-dev', 0o500);
      assert.throws(() => execute(m.env, 'bin/migrate.ts', 'freeze', m.plan), /retry_storage/);
      const probe = spawnSync(process.execPath, ['bin/preflight.ts', 'machine', m.machine], {
        env: m.env,
        encoding: 'utf8',
      });
      const checked = JSON.parse(probe.stdout);
      assert.equal(checked.status, 'partial');
      assert(checked.missing.includes('retry_storage'));
      console.log('PASS gamma read-only storage refusal, omitted at seal');
      continue;
    }
    const report = execute(m.env, 'bin/migrate.ts', 'freeze', m.plan);
    const repeat = execute(m.env, 'bin/migrate.ts', 'freeze', m.plan);
    assert.deepEqual(repeat.key, report.key);
    const file = m.home + '/frozen.json';
    fs.writeFileSync(file, JSON.stringify(report));
    reports.push(file);
  }
  return migrate('seal', state, '--batch', plans[0].batch, ...reports);
}
async function rollback(round) {
  assert.throws(() => refuseOlderState(state), /6B/);
  const proof = root + '/cancel-' + round;
  const { batch } = JSON.parse(fs.readFileSync(alpha.plan));
  fs.writeFileSync(proof, JSON.stringify(migrate('cancel', state, batch)));
  for (const m of machines) {
    execute(m.env, 'bin/migrate.ts', 'undo', m.plan, proof);
    execute(m.env, 'bin/migrate.ts', 'undo', m.plan, proof);
    fs.renameSync(m.options.root + '/runtimes', m.home + '/archive' + round);
  }
  fs.renameSync(state, root + '/trial' + round);
  fs.cpSync(root + '/backup', state, { recursive: true });
  await verifyOriginal();
  assert.equal(snapshot().notices.length, 1);
  assert.equal(read("select * from session_inputs where state='queued'").length, 2);
}
function runHerdr(m, ...args) {
  const r = spawnSync(bin, args, { env: m.env, encoding: 'utf8', timeout: 30000 });
  assert.equal(r.status, 0, r.stderr);
}
async function check6A() {
  const { adapter, refs, ids } = alpha;
  const runtime = { prompt: (_, agent, text) => adapter.prompt({ agent, text }) };
  for (const method of ['requests', 'replies', 'toolCalls'])
    runtime[method] = (_, agent, after) => adapter[method]({ agent, after });
  const m = { id: 'alpha', name: 'alpha' };
  const polled = new PolledRuntimes({ database: file, machine: () => m, runtime, log: console.log });
  assert.deepEqual(
    await polled.of(m.id).deliver(ids.get(refs.adopted), { id: 'rollback-check', text: 'after-rollback' }),
    { delivered: true },
  );
  await until(async () => {
    await polled.observe(m, await adapter.list());
    return read("select * from runtime_events where type='turn.ended'").length > 0;
  }, '6A reply');
  const replies = read("select * from runtime_events where type='reply'");
  assert.equal(replies.length, 1);
  assert.match(replies[0].body, /received/);
  new SessionStore(file).setRuntimeCursor(
    m.id,
    String(read("select max(seq) n from runtime_events where machine='alpha'")[0].n),
  );
  fs.renameSync(alpha.home + '/typed', alpha.home + '/rollback-typed');
  console.log('PASS 6A delivered input and observed one real reply after rollback');
}
// Use the installed layout and the real pinned launcher. Only the release
// IDs are synthetic. The old client must fetch the new tarball over HTTP.
async function trial() {
  const ID = 'bbbbbbbbbbbb',
    OLD = 'aaaaaaaaaaaa';
  function install(name) {
    const base = root + '/' + name;
    fs.mkdirSync(base + '/versions', { recursive: true });
    fs.copyFileSync('releases/launcher.mts', base + '/launcher.mts');
    function version(src, id) {
      const version = base + '/versions/' + id;
      fs.cpSync(src, version, {
        recursive: true,
        filter: (p) => !['.git', 'node_modules', 'state'].includes(path.basename(p)),
      });
      fs.writeFileSync(version + '/release.json', JSON.stringify({ release: id, commit: id.padEnd(40, '0') }));
      return version;
    }
    version(old, OLD);
    fs.symlinkSync('versions/' + OLD, base + '/current');
    return { base, version };
  }
  const server = install('installed-control'),
    host = install('installed-alpha');
  const version = server.version(process.cwd(), ID);
  const launchCode = (code) => {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
      env: { ...control, ID, OLD },
      cwd: server.base,
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
  };
  fs.mkdirSync(server.base + '/assets');
  const archive = server.base + '/assets/norn-' + ID + '.tar.gz';
  const pack = spawnSync('tar', ['-czf', archive, '-C', version, '.'], { env: control });
  assert.equal(pack.status, 0, String(pack.stderr));
  fs.writeFileSync(
    archive + '.sha256',
    createHash('sha256').update(fs.readFileSync(archive)).digest('hex') + '  ' + path.basename(archive) + '\n',
  );
  fs.symlinkSync(path.resolve('node_modules'), version + '/node_modules', 'dir');
  launchCode(
    'import {startTrial} from "./current/releases/launcher.mts"; startTrial(process.cwd(), "server", {release:process.env.ID, previous:process.env.OLD})',
  );
  const serving = launch(process.execPath, [server.base + '/launcher.mts', 'server'], control);
  await until(async () => {
    try {
      return (await request()).paused;
    } catch {
      return false;
    }
  }, 'paused trial');
  const oldClient = launch(process.execPath, [host.base + '/launcher.mts', 'client'], alpha.env);
  const [code] = await once(oldClient, 'exit');
  assert.equal(code, 0);
  assert.equal(fs.readlinkSync(host.base + '/current'), 'versions/' + ID);
  assert.equal(JSON.parse(fs.readFileSync(host.base + '/update/trial-client.json')).previous, OLD);
  const following = launch(process.execPath, [host.base + '/launcher.mts', 'client'], alpha.env);
  const second = client(beta);
  await until(async () => (await request()).complete, 'both receipts');
  await until(
    () =>
      !fs.existsSync(server.base + '/update/trial-server.json') &&
      !fs.existsSync(host.base + '/update/trial-client.json'),
    'trial settlement',
  );
  assert.equal(fs.readlinkSync(server.base + '/current'), 'versions/' + ID);
  assert.equal(fs.readlinkSync(host.base + '/current'), 'versions/' + ID);
  assert.equal(migrate('status', state).paused, true);
  for (const child of [second, following, serving]) await stop(child);
  launchCode(
    'import {pointCurrent} from "./current/releases/launcher.mts"; pointCurrent(process.cwd(),process.env.OLD)',
  );
  assert.equal(fs.readlinkSync(server.base + '/current'), 'versions/' + OLD);
  console.log('PASS launcher trial, 4002 follow from 6A, both receipts while paused, pointCurrent');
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
  const firstBatch = await freeze(1);
  // Force dirty pages onto disk before killing the actual control process.
  const injection = `
    import {DatabaseSync} from 'node:sqlite';
    const exec=DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec=function(sql){
      const result=exec.call(this,sql);
      if(sql.includes('create table runtime_import_cursors')){
        exec.call(this,'pragma cache_size=1; create table spill(x); insert into spill values(zeroblob(500000))');
        process.kill(process.pid,'SIGKILL');
      }
      return result;
    };`;
  const killed = spawnSync(
    process.execPath,
    ['--import', 'data:text/javascript,' + encodeURIComponent(injection), 'bin/bridge-server.ts'],
    { env: control, timeout: 30000 },
  );
  assert.equal(killed.signal, 'SIGKILL', String(killed.stderr));
  assert(fs.existsSync(file + '-journal'));
  let server = await serve();
  assert.equal((await request()).batch, firstBatch.batch);
  console.log('PASS SIGKILL in first transaction, recovered same seal');
  await stop(server);
  server = await serve();
  const first = client(alpha);
  await until(async () => (await request()).machines[0].state === '已导入', 'first receipt');
  await stop(first);
  await stop(server);
  await rollback(1);
  console.log('PASS interrupted trial, post-write rollback, original panes, claims and 6A management');
  await freeze(2);
  await trial();
  await rollback(2);
  console.log('PASS post-cleanup rollback before activation, preserved input queue and notice');
  await check6A();
  machines.push(gamma);
  await seed(true);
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
  assert.equal(read('select count(*) n from runtime_processes')[0].n, 6);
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
  const blocked = client(gamma);
  await until(async () => (await request()).machines[2].error?.includes('retry_storage'), 'storage rejection');
  const waiting = migrate('status', state);
  assert.equal(waiting.complete, false);
  const pending = waiting.machines.find((m) => m.machine === 'gamma');
  assert.equal(pending.online, true);
  assert.match(pending.error, /gamma.*retry_storage/);
  assert.equal(pending.sessions[0].title, 'sleeping');
  fs.chmodSync(gamma.home + '/config/herdr-dev', 0o700);
  await until(async () => (await request()).machines[2].state === '已导入', 'late freeze');
  assert.equal(read("select count(*) n from runtime_processes where machine='beta'")[0].n, 3);
  await until(
    () => read("select * from session_events where type='migration.notice' and session='sleeping'").length === 1,
    'one gap',
  );
  console.log('PASS retry after activation, independent late import, one gap notice');
  runHerdr(beta, 'server', 'live-handoff', '--import-exe', bin);
  beta.handoff = true;
  await until(async () => {
    try {
      return (await inventory(beta)).agents.length === beta.original.agents.length;
    } catch {
      return false;
    }
  }, 'handoff');
  runHerdr(beta, 'pane', 'run', beta.refs.direct, 'terminal-input');
  await until(
    () =>
      fs.existsSync(beta.home + '/typed') && fs.readFileSync(beta.home + '/typed', 'utf8').includes('terminal-input'),
    'terminal',
  );
  const pid = Number(fs.readFileSync(beta.home + '/mock-' + beta.refs.ending, 'utf8'));
  assert.equal(fs.realpathSync('/proc/' + pid + '/cwd'), beta.home + '/work');
  process.kill(pid, 'SIGTERM');
  await until(() => !fs.existsSync('/proc/' + pid), 'CLI exit');
  await delay(4500);
  const late = client(beta);
  await until(async () => (await request()).complete, 'late receipt');
  assert.deepEqual((await request()).machines.find((row) => row.machine === 'beta').issues, []);
  await until(() => read("select * from session_inputs where id='new' and state='done'").length === 2, 'both settled');
  assert.equal(replies().length, 3);
  const direct = replies().find((r) => r.session === 'direct');
  assert.equal(JSON.parse(direct.body).terminal, true);
  assert.equal(read('select * from session_replies where seq=' + direct.seq).length, 0);
  assert.equal(read("select process from sessions where id='ending'")[0].process, null);
  assert.equal(read("select process from sessions where id='direct'")[0].process, beta.ids.get(beta.refs.direct));
  console.log('PASS real handoff, manual turn without recipient, exit and sibling delivery');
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
  assert.equal(read("select * from session_events where type='migration.notice' and session='sleeping'").length, 1);
  await stop(blocked);
  await stop(late);
  await stop(online);
  await stop(server);
  assert.throws(() => migrate('cancel', state, batch), /已开放.*无损回滚/);
  assert.throws(() => execute(alpha.env, 'bin/migrate.ts', 'undo', alpha.plan), /撤销凭证/);
  console.log('PASS refusal to cancel or undo after activation');
  for (const m of machines) {
    if (m === beta) {
      const current = await inventory(m);
      assert.deepEqual(
        current.agents.filter((a) => a[0] !== m.refs.ending),
        m.original.agents.filter((a) => a[0] !== m.refs.ending),
      );
    } else assert.deepEqual(await inventory(m), m.original);
    if (m === gamma) continue;
    const typed = fs
      .readFileSync(m.home + '/typed', 'utf8')
      .trim()
      .split('\n');
    assert.equal(typed.filter((x) => x.includes('after-migration')).length, 1);
    assert.equal(typed.filter((x) => x.includes('notice')).length, m === beta ? 1 : 0);
    assert.equal(typed.length, m === beta ? 3 : 1);
  }
  console.log('PASS late import, atomic cleanup, one notice, one delivery and one final reply per queued input');
}
try {
  await main();
} finally {
  if (fs.existsSync(gamma.home + '/config/herdr-dev')) fs.chmodSync(gamma.home + '/config/herdr-dev', 0o700);
  try {
    if (beta.handoff) runHerdr(beta, 'server', 'stop');
  } finally {
    for (const child of [...children].reverse()) await stop(child);
  }
  fs.rmSync(root, { recursive: true, force: true });
}
