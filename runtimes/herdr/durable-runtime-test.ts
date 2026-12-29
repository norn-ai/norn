import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { machineRuntime } from '../../machines/machine-runtime.ts';
import { runtimeMethods } from '../../machines/runtime-client.ts';
import { conversationUnreadable } from '../../machines/agent-runtime.ts';
import herdr from './herdr.ts';
import { askHerdr } from './relay.ts';
import { assess } from './admission.ts';
import { protocol } from '../../machines/link.ts';
import {
  readerlessExit,
  statusExit,
  continuation,
  statusFact,
  agent,
  journalServer,
  reply,
  end,
  fact,
  progress,
} from './fake-herdr-events.ts';
import { DurableRuntime } from './durable-runtime.ts';
import { databasePath } from './runtime-store.ts';
import type { Registration } from './runtime-store.ts';
import { Sessions } from '../../sessions/sessions.ts';
import type { SessionEvent } from '../../sessions/session-types.ts';

async function setup(
  t: test.TestContext,
  automatic = false,
  changed?: (error?: string, unavailableMs?: number) => void,
  session = 'default',
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'events-'));
  const env = { HOME: root, XDG_CONFIG_HOME: root, CLAUDE_CONFIG_DIR: root };
  const { state, api } = await journalServer(env, session);
  const logs: string[] = [];
  const options = {
    root,
    env,
    address: 'https://example.org',
    machine: 'm',
    session,
    automatic,
    changed,
    log: (line: string) => logs.push(line),
  };
  const file = databasePath(options);
  let runtime = await DurableRuntime.open(options, true);
  const spec = { cwd: root, kind: 'codex' as const, title: 'example' };
  t.after(async () => {
    await runtime.stop();
    await api.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    state,
    api,
    logs,
    spec,
    file,
    options,
    get runtime() {
      return runtime;
    },
    async restart() {
      await runtime.stop();
      runtime = await DurableRuntime.open(options);
    },
    async rows() {
      await runtime.stop();
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        return db
          .prepare('select body from events order by seq')
          .all()
          .map((row) => JSON.parse(String(row.body)));
      } finally {
        db.close();
      }
    },
  };
}
async function select(runtime: DurableRuntime, pane: string) {
  const row = (await runtime.processes()).find((x) => x.displayRef === pane);
  assert.ok(row && !row.attached);
  return row.ref;
}
const input = { id: 'one', text: 'example' };
const log = 'log-term1';
test('link 23 loads the durable runtime and removes the polling loop', () => {
  assert.equal(protocol, 24);
  const source = (file: string) => fs.readFileSync(path.join(import.meta.dirname, '../..', file), 'utf8');
  assert.doesNotMatch(source('server/server.ts'), /PolledRuntimes|setInterval\(.*refresh/);
  assert.match(source('runtimes/herdr/herdr.ts'), /DurableRuntime.open/);
});
test('private exclusive store requires explicit initialization and detects loss', async (t) => {
  const f = await setup(t);
  assert.notEqual(databasePath({ ...f.options, session: 'other' }), f.file);
  for (const key of ['machine', 'address']) assert.equal(databasePath({ ...f.options, [key]: 'other' }), f.file);
  assert.equal(fs.statSync(f.file).mode & 511, 384);
  assert.equal(fs.statSync(path.dirname(f.file)).mode & 511, 448);
  await assert.rejects(DurableRuntime.open(f.options));
  const p = await f.runtime.start(f.spec, 'create');
  fs.unlinkSync(f.file);
  await assert.rejects(f.runtime.deliver(p.process, input));
  assert.deepEqual(f.state.inputs, []);
  await f.runtime.stop();
  await assert.rejects(DurableRuntime.open(f.options), /runtime.db/);
  assert.equal(fs.existsSync(f.file), false);
});
// The cutover from the polled runtime of 6A kept its stage in runtime.db: the frozen plan, the sources and the receipt of the import. Once
// the cutover is done nothing reads it, and opening the store takes it away, leaving the processes and the stream as they are.
test('opening the store takes away what the cutover from the polled runtime left and keeps the processes', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  const head = f.runtime.head();
  await f.runtime.stop();
  const left = new DatabaseSync(f.file);
  left.exec(
    `create table cutover(id integer primary key, data text not null); insert into cutover values(1, '{"plan":{}}')`,
  );
  left.close();
  await f.restart();
  const held = (await f.runtime.processes()).flatMap((row) => (row.attached ? [row.process] : []));
  assert.deepEqual(held, [p.process]);
  assert.equal(f.runtime.head(), head);
  await f.runtime.stop();
  const db = new DatabaseSync(f.file, { readOnly: true });
  try {
    assert.equal(db.prepare("select 1 from sqlite_schema where name = 'cutover'").get(), undefined);
  } finally {
    db.close();
  }
});
// Up to ad87d5b the runtime matched deliveries to turns by the markers of herdr: it kept the native inputs that it had matched
// (native_inputs) and the replies that waited for the boundary of their turn (pending_replies). Every machine has opened its runtime.db
// with a release that settled them since, and no control plane reads what they stood for any more: opening the store takes away what is
// left of them without announcing anything, and the turn under way goes on.
test('opening the store takes away the tables of the runtime that matched markers without adding an event', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start(f.spec, 'op');
  await f.runtime.deliver(process, input);
  f.state.pages.set(log, [reply(1)]);
  await f.runtime.collect();
  const waiting = f.runtime.store.read().find((e) => e.type === 'reply')!;
  const head = f.runtime.head();
  await f.runtime.stop();
  const left = new DatabaseSync(f.file);
  left.exec(`create table native_inputs(process text, native text, primary key(process,native));
    create table pending_replies(process text, seq integer, inputs text, primary key(process,seq))`);
  left
    .prepare('insert into pending_replies values(?,?,?)')
    .run(process, Number(waiting.cursor.split(':')[1]), '["native"]');
  left.close();
  await f.restart();
  assert.equal(f.runtime.head(), head);
  assert.equal(
    f.runtime.store.db.prepare("select 1 from sqlite_schema where name in ('pending_replies','native_inputs')").get(),
    undefined,
  );
  f.state.pages.set(log, [reply(1), end(2)]);
  await f.runtime.collect();
  assert.deepEqual(turnEnds(f), [['completed', 'task_complete', ['one']]]);
});
test('production registration survives SIGKILL after an EXTRA commit', async (t) => {
  const f = await setup(t);
  await f.runtime.stop();
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
 import {DurableRuntime} from './durable-runtime.ts';
 const r=await DurableRuntime.open({... ${JSON.stringify(f.options)},log:()=>{}});
 await r.start(${JSON.stringify(f.spec)},'kill');
 if(r.store.db.prepare('pragma synchronous').get().synchronous!==3)throw Error('unsafe');
 process.kill(process.pid,'SIGKILL');
 `,
    ],
    { cwd: import.meta.dirname, stdio: 'inherit' },
  );
  assert.equal(await new Promise((resolve) => child.once('exit', (_, s) => resolve(s))), 'SIGKILL');
  await f.restart();
  assert.equal(f.runtime.store.get('operation', 'kill')?.state, 'live');
  assert.equal(f.runtime.store.read()[0].type, 'started');
});
for (const point of ['before', 'after'] as const)
  test('lost prompt ' + point + ' typing freezes the input across restart', async (t) => {
    const f = await setup(t);
    const { process: p } = await f.runtime.start(f.spec, 'create');
    f.state[point] = (method) => (method === 'agent.prompt' ? null : undefined);
    assert.deepEqual(await f.runtime.deliver(p, input), { delivered: false, reason: 'uncertain' });
    f.state[point] = () => undefined;
    await f.restart();
    assert.deepEqual(await f.runtime.deliver(p, input), { delivered: false, reason: 'uncertain' });
    assert.equal(f.state.inputs.length, point === 'before' ? 0 : 1);
    assert.deepEqual(
      (await f.rows()).map((e) => e.type),
      ['started', 'resume'],
    );
    const db = new DatabaseSync(f.file);
    assert.equal(db.prepare('select status from deliveries').get()?.status, 'unknown');
    db.close();
  });
test('start and attach recover the exact operation after losing their answers', async (t) => {
  const f = await setup(t);
  f.state.after = (m) => (m === 'agent.start_in_new_workspace' ? null : undefined);
  await assert.rejects(f.runtime.start(f.spec, 'create'));
  f.state.agents.unshift(agent(9, f.state.agents[0].name + 'x'));
  await f.restart();
  const p = await f.runtime.start(f.spec, 'create');
  assert.deepEqual(await f.runtime.caller({}, 'w1:p1'), { process: p.process });
  assert.equal(f.state.agents.length, 2);
  f.state.after = (m) => (m === 'pane.set_remote_answers' ? null : undefined);
  const chosen = await select(f.runtime, 'w9:p1');
  await assert.rejects(f.runtime.attach(chosen, 'adopt'));
  f.state.after = () => undefined;
  await f.restart();
  const q = await f.runtime.attach(chosen, 'adopt');
  assert.deepEqual(await f.runtime.caller({}, 'w9:p1'), { process: q.process });
  assert.ok(f.api.requests.some((r) => r.method === 'agent.events.open' && r.params.start === 'takeover'));
  assert.deepEqual(f.state.closed, []);
});
test('cancel closes only the created instance and failed takeover releases only its own claim', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'create');
  f.state.agents.push(agent(2));
  f.state.before = (m) => (m === 'agent.events.open' ? { error: { code: 'invalid_target' } } : undefined);
  await assert.rejects(f.runtime.attach(await select(f.runtime, 'w2:p1'), 'take'));
  assert.equal(f.state.agents[1].remote_answers, false);
  assert.equal(f.state.agents[0].remote_answers, true);
  f.state.before = () => undefined;
  await f.runtime.cancel('create');
  assert.deepEqual(f.state.closed, ['term1']);
  assert.deepEqual(
    (await f.runtime.processes()).map((a) => a.attached),
    [false],
  );
});
test('missing completion blocks that kind before creating anything', async (t) => {
  const f = await setup(t);
  Object.assign(f.state.info.integrations.agy, progress);
  await assert.rejects(f.runtime.start({ ...f.spec, kind: 'agy' }, 'x'), /complete/);
  assert.equal(f.state.agents.length, 0);
  assert.deepEqual(f.state.closed, []);
  assert.ok(!f.api.requests.some((r) => r.method === 'agent.start_in_new_workspace' || r.method === 'agent.control'));
  assert.equal(f.runtime.store.get('operation', 'x'), undefined);
});
test('a handoff preserves identity and a reused pane never inherits a claim', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  f.state.info.server_instance = 'b';
  await f.restart();
  assert.deepEqual(await f.runtime.caller({}, 'w1:p1'), { process: p.process });
  f.state.agents[0].terminal_id = 'other';
  f.state.info.server_instance = 'c';
  f.state.pages.set(log, [fact(1, { type: 'exited', drain_complete: true })]);
  await f.restart();
  await assert.rejects(f.runtime.caller({}, 'w1:p1'));
  await f.runtime.close(p.process);
  assert.deepEqual(f.state.closed, []);
  assert.equal((await f.rows()).at(-1).type, 'exited');
});
for (const fault of [
  'cursor_expired',
  'cursor_not_delivered',
  'journal_gap',
  'identity',
  'sequence',
  'private',
  'database',
  'full',
]) {
  test('stop without skipping or typing on ' + fault, async (t) => {
    const f = await setup(t);
    const p = await f.runtime.start(f.spec, 'op');
    f.state.pages.set(log, [reply(1)]);
    if (fault === 'database') f.state.info.log_id = f.state.info.journal.journal_id = 'other';
    else if (fault === 'full')
      f.runtime.store.db.exec(
        'pragma max_page_count=' + f.runtime.store.db.prepare('pragma page_count').get()!.page_count,
      );
    if (fault === 'full')
      f.state.pages.set(log, [fact(1, { type: 'reply', phase: 'progress', text: 'x'.repeat(64000), id: 'big' })]);
    f.state.after = (m, r) => {
      if (m !== 'agent.events') return;
      const page = r.result.stream;
      if (!page.events.length) return;
      if (fault === 'identity') page.log_id = 'other';
      else if (fault === 'sequence') page.events[0].seq = 2;
      else if (fault === 'private') page.events[0].event.phase = 'reasoning';
      else if (fault !== 'full' && fault !== 'database') return { error: { code: fault, message: 'private content' } };
    };
    await assert.rejects(f.runtime.collect());
    // Recovering free space alone must not silently resume a failed writer.
    if (fault === 'full') f.runtime.store.db.exec('pragma max_page_count=10000');
    f.state.after = () => undefined;
    await assert.rejects(f.runtime.deliver(p.process, input));
    assert.deepEqual(f.state.inputs, []);
    assert.equal(f.state.acks.size, 0);
    assert.ok(f.logs.length);
    assert.doesNotMatch(f.logs.join(' '), /hello|private content/);
    assert.equal((await f.rows()).filter((e) => e.type !== 'journal').length, 2);
  });
}
test('a failed page rolls back position, turn, source keys and derived events together', async (t) => {
  const f = await setup(t);
  const { process: p } = await f.runtime.start(f.spec, 'op');
  await f.runtime.deliver(p, input);
  f.state.pages.set(log, [reply(1), end(2)]);
  const db = f.runtime.store.db;
  db.exec(
    "create trigger stop before insert on events when json_extract(new.body,'$.type')='turn.ended' begin select raise(abort,'stop'); end",
  );
  await assert.rejects(f.runtime.collect());
  assert.equal(db.prepare('select count(*) n from sources').get()?.n, 0);
  assert.equal(db.prepare('select count(*) n from events').get()?.n, 2);
  assert.equal(f.state.acks.size, 0);
  db.exec('drop trigger stop');
  await f.restart();
  assert.equal((await f.rows()).at(-1).input, 'one');
});
for (const point of ['baseline', 'before', 'after', 'afterCommit', 'early']) {
  test('ordered replay and final acknowledgement: ' + point, async (t) => {
    const f = await setup(t);
    const page = [reply(1), reply(2), reply(3, 'other'), end(4)];
    if (point === 'early') f.state.pages.set(log, page);
    const started = f.runtime.start(f.spec, 'op');
    if (point === 'early') {
      for await (const e of f.runtime.events()) {
        assert.equal(e.type, 'started');
        assert.equal(e.operationId, 'op');
        break;
      }
    }
    const p = await started;
    f.state.pages.set(log, page);
    if (point === 'before' || point === 'after') f.state[point] = (m) => (m === 'agent.ack' ? null : undefined);
    if (point === 'afterCommit')
      f.state.before = (m) => {
        if (m === 'agent.ack') {
          assert.equal(f.runtime.store.db.prepare('select count(*) n from sources').get()?.n, 4);
          return null;
        }
      };
    if (point === 'baseline' || point === 'early') await f.runtime.collect();
    else await assert.rejects(f.runtime.collect());
    f.state.before = f.state.after = () => undefined;
    await f.restart();
    assert.deepEqual(await f.runtime.start(f.spec, 'op'), p);
    assert.equal(f.state.acks.get(log), 4);
    assert.equal(f.state.agents.length, 1);
    assert.deepEqual(f.state.closed, []);
    const rows = await f.rows();
    assert.deepEqual(
      rows.map((e) => e.type),
      ['started', 'resume', 'turn.started', 'reply', 'reply', 'turn.ended'],
    );
    assert.deepEqual(rows.at(-1).final, page[0].source_id);
  });
}
test('delivery and joins are durable, collection runs without readers', async (t) => {
  const f = await setup(t, true);
  const { process: p } = await f.runtime.start(f.spec, 'op');
  await Promise.all([f.runtime.deliver(p, input), f.runtime.deliver(p, input)]);
  await f.runtime.deliver(p, { ...input, id: 'two' });
  f.state.pages.set(log, [reply(1), end(2)]);
  for (let i = 0; i < 100 && !f.state.acks.size; i++) await delay(20);
  assert.equal(f.state.acks.get(log), 2);
  await f.restart();
  assert.deepEqual(await f.runtime.deliver(p, input), { delivered: true });
  assert.equal(f.state.inputs.length, 2);
  const rows = await f.rows();
  assert.deepEqual(rows.at(-1).joined, ['two']);
  assert.deepEqual(rows.at(-2).deliveries, ['one', 'two']);
});

// The fake lives in the parent, so its terminal and journal outlive an abrupt client exit.
for (const point of [
  'before typing',
  'after typing',
  'before commit',
  'after commit',
  'before ack',
  'after ack',
  'before start returns',
]) {
  test('SIGKILL ' + point, async (t) => {
    const f = await setup(t);
    await f.runtime.stop();
    const typing = point.endsWith('typing');
    const early = point === 'before start returns';
    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
 import {DurableRuntime} from './durable-runtime.ts';
 const runtime=await DurableRuntime.open({... ${JSON.stringify(f.options)},log:()=>{}});
 const db=runtime.store.db;
 const exec=db.exec.bind(db);
 db.exec=sql=>{
 const page=sql==='commit'&&db.prepare('select count(*) n from sources').get().n>0;
 if(page&&'${point}'==='before commit')process.kill(process.pid,'SIGKILL');
 exec(sql);
 if(page&&'${point}'==='after commit')process.kill(process.pid,'SIGKILL');
 };
 const p=await runtime.start(${JSON.stringify(f.spec)},'op');
 await runtime.deliver(p.process,${JSON.stringify(input)});
 await runtime.collect();
 `,
      ],
      { cwd: import.meta.dirname, stdio: 'inherit' },
    );
    const kill = () => {
      child.kill('SIGKILL');
      return null;
    };
    f.state.before = (m) => {
      if ((point === 'before typing' && m === 'agent.prompt') || (point === 'before ack' && m === 'agent.ack'))
        return kill();
    };
    f.state.after = (m) => {
      if (m === 'agent.prompt' && !typing) f.state.pages.set(log, [reply(1), end(2)]);
      if (early && m === 'agent.start_in_new_workspace') f.state.pages.set(log, [reply(1), end(2)]);
      if (
        (point === 'after typing' && m === 'agent.prompt') ||
        (point === 'after ack' && m === 'agent.ack') ||
        (early && m === 'agent.events')
      )
        return kill();
    };
    const signal = await new Promise((resolve) => child.once('exit', (_, s) => resolve(s)));
    assert.equal(signal, 'SIGKILL');
    f.state.before = f.state.after = () => undefined;
    if (point === 'before commit') assert.equal(f.state.acks.size, 0);
    await f.restart();
    const p = await f.runtime.start(f.spec, 'op');
    if (typing) {
      assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: false, reason: 'uncertain' });
      assert.equal(f.runtime.store.db.prepare('select status from deliveries').get()?.status, 'unknown');
    } else {
      if (!early) assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: true });
      assert.equal(f.state.acks.get(log), 2);
    }
    assert.equal(f.state.agents.length, 1);
    assert.equal(f.state.inputs.length, point === 'before typing' || early ? 0 : 1);
    assert.deepEqual(f.state.closed, []);
    const rows = await f.rows();
    assert.deepEqual(
      rows.map((e) => e.type),
      ['started', 'resume', ...(typing ? [] : ['turn.started', 'reply', 'turn.ended'])],
    );
  });
}

const hook = (seq: number, action: string) => ({
  seq,
  source_id: ['hook', 'session-1', 'turn', 'call', action],
  event: {
    type: 'integration',
    session_id: 'session-1',
    turn_id: 'turn',
    id: 'call',
    action,
    request_id: 4,
    text: 'private',
  },
});
test('only durable public replies, tool observations and real requests reach the stream', async (t) => {
  const f = await setup(t);
  const { process: p } = await f.runtime.start(f.spec, 'op');
  f.state.requests.push({
    kind: 'question',
    id: 4,
    tool_name: 'Ask',
    input_preview: '',
    questions: [{ question: 'choose', multi_select: true }],
  });
  const events = [
    hook(1, 'request_open'),
    hook(2, 'completed'),
    fact(3, { type: 'tool', id: 'command', phase: 'end', name: 'CommandExecution', result: 'failed', ended_at_ms: 10 }),
    fact(4, {
      type: 'reply',
      phase: 'final',
      text: 'result',
      id: 'message',
      source_at_ms: 8,
      truncated: true,
      display_truncated: true,
    }),
  ];
  f.state.pages.set(log, events);
  await f.runtime.collect();
  await f.runtime.answer(p, '4', { answers: { choose: ['yes'] } });
  await assert.rejects(f.runtime.answer(p, '4', { answers: {} }), { code: 'request_not_found' });
  await f.runtime.interrupt(p);
  assert.equal(
    f.runtime.store.read().some((e) => e.type === 'turn.ended'),
    false,
  );
  events.push(end(5), fact(6, { type: 'exited', drain_complete: true }));
  f.state.pages.set(log, events);
  await f.runtime.collect();
  const rows = await f.rows();
  assert.doesNotMatch(JSON.stringify(rows), /private/);
  assert.equal(rows.find((e) => e.type === 'request.opened').request.questions[0].multiple, true);
  assert.equal(rows.find((e) => e.type === 'request.closed').how, 'answered');
  const tool = rows.find((e) => e.type === 'tool' && e.phase === 'end');
  assert.equal(tool.result, 'failed');
  assert.equal(tool.startedAt, undefined);
  assert.equal(tool.endedAt, 10);
  const response = rows.find((e) => e.type === 'reply');
  assert.equal(response.sourceAt, 8);
  assert.equal(response.displayTruncated, true);
  assert.equal(response.phase, 'final');
  assert.equal(rows.at(-1).type, 'exited');
  assert.equal(rows.at(-1).reason, undefined);
});

// herdr publishes a command of Codex only once it ended, with no record of its start. The runtime reports the start of such a call
// itself, so that every call that a session sees starts before it ends.
test('a tool call of Codex that has only its end record starts before it ends, once across rereads and restarts', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  const command = fact(1, {
    type: 'tool',
    id: 'exec-1',
    name: 'CommandExecution',
    title: 'npm test',
    phase: 'end',
    result: 'failed',
    started_at_ms: 5,
    ended_at_ms: 10,
  });
  f.state.pages.set(log, [command]);
  await f.runtime.collect();
  await f.restart();
  f.state.pages.set(log, [command, reply(2)]);
  await f.runtime.collect();
  assert.deepEqual(
    (await f.rows())
      .filter((e) => e.type === 'tool')
      .map((e) => [e.call, e.name, e.title, e.phase, e.result, e.failed, e.startedAt, e.endedAt]),
    [
      ['exec-1', 'CommandExecution', 'npm test', 'start', 'unknown', undefined, 5, undefined],
      ['exec-1', 'CommandExecution', 'npm test', 'end', 'failed', true, 5, 10],
    ],
  );
});

test('cancel after lost start finds only the persisted random name', async (t) => {
  const f = await setup(t);
  f.state.after = (m) => (m === 'agent.start_in_new_workspace' ? null : undefined);
  await assert.rejects(f.runtime.start(f.spec, 'op'));
  f.state.agents.unshift(agent(9, f.state.agents[0].name + 'x'));
  await f.runtime.cancel('op');
  assert.deepEqual(f.state.closed, ['term1']);
});
test('lost claim followed by pane reuse cannot release a successor', async (t) => {
  const f = await setup(t);
  f.state.agents.push(agent(1));
  f.state.after = (m) => (m === 'pane.set_remote_answers' ? null : undefined);
  await assert.rejects(f.runtime.attach(await select(f.runtime, 'w1:p1'), 'op'));
  f.state.agents[0].terminal_id = 'replacement';
  await f.runtime.cancel('op');
  assert.equal(f.state.agents[0].remote_answers, true);
  assert.deepEqual(f.state.closed, []);
});
test('a changed binding freezes the stream even if pane and native session match', async (t) => {
  const f = await setup(t);
  const { process: p } = await f.runtime.start(f.spec, 'op');
  f.state.after = (m, result) => {
    if (m === 'agent.events.open') result.result.stream.binding.pid++;
  };
  await assert.rejects(f.runtime.deliver(p, input), { code: 'runtime_unreachable' });
  f.state.after = () => undefined;
  f.state.pages.set(log, [reply(1)]);
  await f.runtime.collect();
  assert.equal(f.state.acks.size, 0);
});
test('revoked public classification prevents reading or delivering', async (t) => {
  const f = await setup(t);
  const { process: p } = await f.runtime.start(f.spec, 'op');
  f.state.info.integrations.codex.public_messages = false;
  f.state.pages.set(log, [reply(1)]);
  await assert.rejects(f.runtime.collect());
  await assert.rejects(f.runtime.deliver(p, input));
  assert.equal(f.state.acks.size, 0);
});
test('replay precedes a cold exit and a new stream rejects the previous cursor', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  const first = f.runtime.store.read()[0];
  f.state.pages.set(log, [reply(1), end(2), fact(3, { type: 'exited', drain_complete: true })]);
  f.state.agents = [];
  await f.restart();
  assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: false, reason: 'gone' });
  assert.deepEqual(
    f.runtime.store.read(first.cursor).map((e) => e.type),
    ['resume', 'turn.started', 'reply', 'turn.ended', 'exited'],
  );
  assert.throws(() => f.runtime.store.read('other:1'), { code: 'invalid_params' });
});
for (const kind of ['codex', 'claude', 'agy'] as const)
  test('first journal bootstrap ' + kind, async (t) => {
    const f = await setup(t);
    f.state.initialized = false;
    await f.runtime.start({ ...f.spec, kind }, 'op');
    assert.equal(f.state.initialized, true);
    assert.equal(f.runtime.store.db.prepare('select journal from metadata').get()?.journal, 'journal');
    f.state.initialized = false;
    await assert.rejects(f.runtime.start(f.spec, 'other'));
    assert.equal(f.state.agents.length, 1);
  });
test('each side effect observes a committed operation or position', async (t) => {
  const f = await setup(t);
  const observed: string[] = [];
  const db = f.runtime.store.db;
  f.state.before = (method, params) => {
    if (db.isTransaction) return;
    if (
      method === 'agent.start_in_new_workspace' &&
      f.runtime.store.get('operation', 'start')?.name === params.name &&
      f.runtime.store.get('operation', 'start')?.launchUntil
    )
      observed.push('start');
    if (
      method === 'pane.set_remote_answers' &&
      params.pane_id === 'w2:p1' &&
      f.runtime.store.get('operation', 'attach')?.state === 'claiming'
    )
      observed.push('attach');
    if (method === 'agent.ack') {
      const p = f.runtime.store.get('operation', 'start')!;
      if (p.position === params.through && db.prepare('select count(*) n from sources').get()?.n === params.through)
        observed.push('ack');
    }
  };
  const p = await f.runtime.start(f.spec, 'start');
  f.state.agents.push(agent(2));
  await f.runtime.attach(await select(f.runtime, 'w2:p1'), 'attach');
  f.state.pages.set(log, [...Array.from({ length: 65 }, (_, i) => reply(i + 1, 'item' + i)), end(66)]);
  f.state.pages.get(log)![65].event.final = null;
  await f.runtime.collect();
  assert.deepEqual(observed, ['start', 'attach', 'ack', 'ack']);
  assert.equal(f.runtime.store.read().filter((e) => e.process === p.process && e.type === 'reply').length, 65);
});

test('an unavailable snapshot during recovery never invents an exit or accepts work', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  f.state.before = (m) => (m === 'session.snapshot' ? null : undefined);
  await f.restart();
  await assert.rejects(f.runtime.deliver(p.process, input));
  f.state.before = () => undefined;
  await f.restart();
  assert.deepEqual(await f.runtime.caller({}, 'w1:p1'), { process: p.process });
  assert.equal(
    f.runtime.store.read().some((e) => e.type === 'exited'),
    false,
  );
});

test('journal stream faults block only that log and never skip its position', async (t) => {
  const f = await setup(t);
  const first = await f.runtime.start(f.spec, 'one');
  await f.runtime.start(f.spec, 'two');
  f.state.pause(log, 'file_truncated');
  f.state.pages.set(log, [reply(1)]);
  f.state.pages.set('log-term2', [fact(1, { type: 'reply', phase: 'progress', text: 'ok', id: 'item' }, 'session-2')]);
  await assert.rejects(f.runtime.collect());
  assert.equal(f.state.acks.get('log-term2'), 1);
  await assert.rejects(f.runtime.deliver(first.process, input));
  assert.equal(f.state.acks.get(log), 1);
});
test('cancellation, uncertain claims and stale requests leave other terminals alone', async (t) => {
  const f = await setup(t);
  const a = { ...agent(1), request_ids: [3], agent_status: 'working' };
  f.state.agents.push(a);
  f.state.requests.push({ kind: 'permission', id: 3, tool_name: 'Run', input_preview: '', decisions: ['allow'] });
  const p = await f.runtime.attach(await select(f.runtime, a.pane_id), 'takeover');
  assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: false, reason: 'waiting' });
  f.state.requests = [];
  a.request_ids = [];
  await f.restart();
  assert.equal(f.runtime.store.read().at(-1)?.type, 'request.closed');
  await f.runtime.detach(p.process);
  assert.equal(a.remote_answers, false);
  assert.equal(f.state.closed.length, 0);
});
test('a stale cursor or changed native identity cannot settle another turn', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  f.state.pages.set(log, [
    reply(1),
    end(2),
    {
      seq: 3,
      source_id: ['file', 'codex', 'session-1', 'turn.ended', 'second', null, null],
      event: {
        session_id: 'session-1',
        source: 'codex',
        type: 'turn.ended',
        turn_id: 'second',
        evidence: 'task_complete',
        reason: 'completed',
        final: reply(1).source_id,
      },
    },
  ]);
  await assert.rejects(f.runtime.collect());
  assert.equal(f.state.acks.size, 0);
});
test('the same input remains retryable after a definite refusal, while cancellation needs a source event', async (t) => {
  const f = await setup(t);
  const { process: p } = await f.runtime.start(f.spec, 'op');
  f.state.before = (m) => (m === 'agent.prompt' ? { error: { code: 'agent_blocked' } } : undefined);
  assert.deepEqual(await f.runtime.deliver(p, input), { delivered: false, reason: 'waiting' });
  f.state.before = () => undefined;
  assert.deepEqual(await f.runtime.deliver(p, input), { delivered: true });
  assert.deepEqual(await f.runtime.deliver(p, { id: 'later', text: '/later' }), { delivered: false, reason: 'busy' });
  await f.runtime.interrupt(p);
  assert.ok(!f.runtime.store.read().some((e) => e.type === 'turn.started'));
  f.state.pages.set(log, [fact(1, { type: 'turn.ended', reason: 'cancelled', evidence: 'turn_aborted', final: null })]);
  await f.runtime.collect();
  const last = (await f.rows()).at(-1);
  assert.equal(last.reason, 'cancelled');
  assert.equal(last.final, null);
  assert.equal(last.input, input.id);
});
test('a renamed agent cannot receive another agent’s prompt by name', async (t) => {
  const f = await setup(t);
  const { process: p } = await f.runtime.start(f.spec, 'op');
  const original = f.state.agents[0];
  f.state.agents.push(agent(2, original.name));
  original.name = 'renamed';
  await f.runtime.deliver(p, input);
  assert.equal(
    f.api.requests.find((r) => r.params.operation === 'agent.prompt')?.params.params.target,
    original.pane_id,
  );
});

for (const kind of ['claude', 'agy'] as const) {
  test(
    kind + ' status settlement references acknowledged progress across restart and distinguishes turns',
    async (t) => {
      const f = await setup(t);
      await f.runtime.start({ ...f.spec, kind }, 'create');
      const block = kind === 'claude' ? 2 : null;
      const source = ['file', kind, 'session-1', 'reply', null, '42', block];
      const first = {
        seq: 1,
        source_id: source,
        event: {
          session_id: 'session-1',
          source: kind,
          turn_id: 'first',
          inputs: ['first'],
          type: 'reply',
          phase: 'progress',
          id: '42',
          ...(block !== null && { apiBlockIndex: block }),
          text: 'visible now',
        },
      };
      f.state.pages.set(log, [first]);
      await f.runtime.collect();
      assert.equal(f.state.acks.get(log), 1);
      const reply = f.runtime.store.read().at(-1);
      assert.ok(reply?.type === 'reply');
      assert.equal(reply.phase, 'progress');
      assert.deepEqual(reply.sourceId, source);
      function ended(seq: number, turn: string, reason: string, final: typeof source | null) {
        return {
          seq,
          source_id: ['file', kind, 'session-1', 'turn.ended', turn, null, null],
          event: {
            session_id: 'session-1',
            source: kind,
            turn_id: turn,
            type: 'turn.ended',
            inputs: [turn],
            evidence: 'status_idle',
            reason,
            final,
          },
        };
      }
      f.state.pages.set(log, [
        first,
        ended(2, 'first', 'completed', source),
        ended(3, 'second', 'cancelled', null),
        ended(4, 'third', 'completed', null),
      ]);
      await f.restart();
      assert.equal(f.state.acks.get(log), 4);
      const rows = f.runtime.store.read();
      assert.equal(rows.filter((e) => e.type === 'reply').length, 1);
      assert.deepEqual(
        rows.filter((e) => e.type === 'turn.ended').map((e) => [e.turnId, e.evidence, e.reason, e.final]),
        [
          ['first', 'status_idle', 'completed', source],
          ['second', 'status_idle', 'cancelled', null],
          ['third', 'status_idle', 'completed', null],
        ],
      );
    },
  );
}
for (const [reason, evidence] of [
  ['completed', 'status_idle'],
  ['cancelled', 'task_complete'],
  ['completed', 'turn_aborted'],
  ['unconfirmed', 'next_input'],
]) {
  test('Codex rejects mismatched settlement ' + reason + ' ' + evidence, async (t) => {
    const f = await setup(t);
    await f.runtime.start(f.spec, 'create');
    f.state.pages.set(log, [fact(1, { type: 'turn.ended', reason, evidence, final: null })]);
    await assert.rejects(f.runtime.collect());
    assert.equal(f.state.acks.size, 0);
  });
}

for (const [name, change] of [
  ['Codex evidence', { evidence: 'task_complete' }],
  ['missing final', { final: undefined }],
  ['wrong reply block', { final: ['file', 'claude', 'session-1', 'reply', null, '42', 1] }],
] as const) {
  test('Claude rejects status settlement with ' + name + ' before acknowledgement', async (t) => {
    const f = await setup(t);
    await f.runtime.start({ ...f.spec, kind: 'claude' }, 'create');
    const common = { session_id: 'session-1', source: 'claude', turn_id: 'first' };
    f.state.pages.set(log, [
      {
        seq: 1,
        source_id: ['file', 'claude', 'session-1', 'reply', null, '42', 0],
        event: { ...common, type: 'reply', phase: 'progress', id: '42', apiBlockIndex: 0, text: 'progress' },
      },
      {
        seq: 2,
        source_id: ['file', 'claude', 'session-1', 'turn.ended', 'first', null, null],
        event: { ...common, type: 'turn.ended', reason: 'completed', evidence: 'status_idle', final: null, ...change },
      },
    ]);
    await assert.rejects(f.runtime.collect());
    assert.equal(f.state.acks.size, 0);
    assert.ok(!f.runtime.store.read().some((e) => e.type === 'reply' || e.type === 'turn.ended'));
  });
}
test('caller rejects reused, ambiguous, unconfirmed and unavailable panes without disclosing the environment', async (t) => {
  const f = await setup(t);
  const a = agent(1);
  f.state.agents.push(a);
  const env = { HERDR_PANE_ID: a.pane_id, OTHER: 'sensitive' };
  const ref = await select(f.runtime, a.pane_id);
  assert.deepEqual(await f.runtime.caller(env), { agent: ref });
  await assert.rejects(f.runtime.caller({ ...env, HERDR_SESSION: 'other' }), /session/);
  f.state.agents.push({ ...a });
  await assert.rejects(f.runtime.caller(env), /冲突/);
  f.state.agents.pop();
  a.remote_answers = true;
  await assert.rejects(f.runtime.caller(env), /认领冲突/);
  a.remote_answers = false;
  a.terminal_id = 'successor';
  await assert.rejects(f.runtime.attach(ref, 'stale'), /已更换/);
  const next = await select(f.runtime, a.pane_id);
  f.state.after = (m) => (m === 'pane.set_remote_answers' ? null : undefined);
  await assert.rejects(f.runtime.attach(next, 'takeover'));
  await assert.rejects(f.runtime.caller(env), /接管/);
  f.state.after = () => undefined;
  const { process } = await f.runtime.attach(next, 'takeover');
  assert.deepEqual(await f.runtime.caller(env), { process });
  a.terminal_id = 'again';
  a.remote_answers = false;
  await assert.rejects(f.runtime.caller({}, a.pane_id), /更换/);
  f.state.before = (m) => (m === 'session.snapshot' ? { error: { code: 'unavailable' } } : undefined);
  await assert.rejects(f.runtime.caller(env));
  assert.ok(!JSON.stringify(f.logs).includes('sensitive'));
});

for (const kind of ['codex', 'agy', 'claude'] as const) {
  test(kind + ' commits a fresh registration before the first prompt and binds once', async (t) => {
    const f = await setup(t);
    const delayed = kind !== 'claude';
    f.state.after = (m) => {
      if (delayed && m === 'agent.start_in_new_workspace') f.state.agents[0].agent_session.value = '';
    };
    const { process: p } = await f.runtime.start({ ...f.spec, kind }, 'new');
    const first = f.api.requests.find((r) => r.method === 'agent.events.open');
    assert.ok(first && !('session_id' in first.params));
    if (delayed) await f.restart();
    const db = f.runtime.store.db;
    let committed = false;
    f.state.before = (m) => {
      if (m === 'agent.prompt') {
        const row = db.prepare("select record from processes where operation='new'").get();
        const stored = JSON.parse(String(row?.record));
        committed =
          !db.isTransaction &&
          stored.state === 'live' &&
          stored.log === log &&
          stored.binding.cli === kind &&
          db.prepare("select count(*) n from events where json_extract(body,'$.type')='started'").get()?.n === 1;
      }
    };
    assert.deepEqual(await f.runtime.deliver(p, input), { delivered: true });
    assert.ok(committed);
    if (delayed)
      assert.equal(
        f.runtime.store.read().some((e) => e.type === 'resume'),
        false,
      );
    f.state.agents[0].agent_session.value = 'session-1';
    Object.assign(f.state.info.journal, {
      streams: [{ log_id: log, cli: kind, session_id: 'session-1', paused: null }],
    });
    await f.runtime.collect();
    await f.restart();
    assert.deepEqual(
      f.runtime.store
        .read()
        .filter((e) => e.type === 'resume')
        .map((e) => e.resume),
      ['session-1'],
    );
    assert.deepEqual(await f.runtime.caller({}, 'w1:p1'), { process: p });
  });
}
test('takeover requires a native session before claiming', async (t) => {
  const f = await setup(t);
  const a = agent(1);
  a.agent_session.value = '';
  f.state.agents.push(a);
  // The list shows the agent without a conversation, so that nothing offers what attach refuses.
  const row = (await f.runtime.processes()).find((x) => x.displayRef === a.pane_id);
  assert.ok(row && !row.resume);
  await assert.rejects(f.runtime.attach(await select(f.runtime, a.pane_id), 'op'), {
    code: 'start_failed',
    message: 'session_required',
  });
  assert.equal(f.runtime.store.get('operation', 'op'), undefined);
  assert.equal(
    f.api.requests.some((r) => r.method === 'agent.control'),
    false,
  );
});
test('unverified and awaiting records do not block admission but class failures do', async (t) => {
  const f = await setup(t);
  f.state.info.ready = f.state.info.integrations.codex.ready = false;
  await f.runtime.start(f.spec, 'one');
  Object.assign(f.state.info.journal, { streams: [{ log_id: log, cli: 'codex', paused: 'awaiting_records' }] });
  await f.runtime.start(f.spec, 'two');
  Object.assign(f.state.info.integrations.codex, { failures: [{ reason: 'broken' }] });
  await assert.rejects(f.runtime.start(f.spec, 'three'), { code: 'kind_unavailable' });
  assert.equal(f.state.agents.length, 2);
  assert.equal(f.api.requests.filter((r) => r.method === 'agent.start_in_new_workspace').length, 2);
  assert.deepEqual(f.state.closed, []);
});
for (const where of ['open', 'info', 'page']) {
  test('history_conflict at ' + where + ' persists without input', async (t) => {
    const f = await setup(t);
    if (where === 'open')
      f.state.before = (m) => (m === 'agent.events.open' ? { error: { code: 'history_conflict' } } : undefined);
    else await f.runtime.start(f.spec, 'op');
    if (where === 'info')
      Object.assign(f.state.info.journal, { streams: [{ log_id: log, paused: 'history_conflict' }] });
    if (where === 'page')
      f.state.after = (m, r) => {
        if (m === 'agent.events') r.result.stream.paused = 'history_conflict';
      };
    const proc = () => f.runtime.store.get('operation', 'op')!;
    await assert.rejects(
      where === 'open'
        ? f.runtime.start(f.spec, 'op')
        : where === 'info'
          ? f.runtime.collect()
          : f.runtime.deliver(proc().process, input),
      /history_conflict/,
    );
    if (where === 'open') {
      await assert.rejects(f.runtime.start(f.spec, 'op'), { code: 'start_failed' });
      assert.deepEqual(f.state.closed, ['term1']);
      return;
    }
    assert.equal(proc().paused, 'history_conflict');
    assert.ok(f.logs.some((l) => l.includes('history_conflict')));
    f.state.after = f.state.before = () => undefined;
    await f.restart();
    await assert.rejects(f.runtime.start(f.spec, 'op'), /history_conflict/);
    assert.deepEqual(f.state.inputs, []);
  });
}
test('timestamps are nullable and never change source identity or sequence', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  const a = reply(1);
  const b = reply(2);
  Object.assign(b.event, { source_at_ms: 1, observed_at_ms: 2, committed_at_ms: 3 });
  const c = reply(3, 'next');
  Object.assign(c.event, { source_at_ms: 9, observed_at_ms: 0, committed_at_ms: 4 });
  f.state.pages.set(log, [a, b, c]);
  await f.runtime.collect();
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.type === 'reply')
      .map((e) => [e.sourceAt, e.observedAt, e.committedAt]),
    [
      [null, null, null],
      [9, 0, 4],
    ],
  );
});
test('long waits renew empty cursors independently and drain exit without a reader', async (t) => {
  const f = await setup(t, true);
  const p = await f.runtime.start(f.spec, 'a');
  await f.runtime.start(f.spec, 'b');
  const waits = () => f.api.requests.filter((r) => r.params.wait_ms === 25000 && r.params.log_id === log);
  for (let i = 0; i < 100 && f.state.waits.size < 2; i++) await delay(5);
  assert.equal(f.state.waits.size, 2);
  f.state.waits.get(log)!();
  for (let i = 0; i < 100 && waits().length < 2; i++) await delay(5);
  assert.deepEqual(
    waits().map((r) => r.params.after_seq),
    [0, 0],
  );
  await f.runtime.deliver(p.process, input);
  f.state.pages.set(log, [reply(1), fact(2, { type: 'exited', drain_complete: true })]);
  for (let i = 0; i < 100 && !f.state.acks.size; i++) await delay(10);
  assert.equal(f.state.acks.get(log), 2);
  await f.restart();
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.process === p.process)
      .map((e) => e.type),
    ['started', 'resume', 'turn.started', 'reply', 'exited'],
  );
});
for (const operation of ['agent.prompt', 'agent.send_keys', 'agent.answer', 'pane.close', 'pane.set_remote_answers']) {
  test('instance mismatch never retries ' + operation + ' unconditionally', async (t) => {
    const f = await setup(t);
    const { process: p } = await f.runtime.start(f.spec, 'op');
    if (operation === 'agent.answer') {
      f.state.requests.push({ kind: 'permission', id: 4, tool_name: 'Run', input_preview: '', decisions: ['allow'] });
      f.state.pages.set(log, [hook(1, 'request_open')]);
      await f.runtime.collect();
    }
    f.state.before = (m, r) => {
      if (m === 'agent.control' && r.operation === operation) {
        f.state.agents[0].terminal_id = 'other';
        const old = f.state.pages.get(log) ?? [];
        f.state.pages.set(log, [
          ...old,
          reply(old.length + 1),
          fact(old.length + 2, { type: 'exited', drain_complete: true }),
        ]);
      }
    };
    if (operation === 'agent.prompt')
      assert.deepEqual(await f.runtime.deliver(p, input), { delivered: false, reason: 'gone' });
    if (operation === 'agent.answer')
      await assert.rejects(f.runtime.answer(p, '4', { decision: 'allow' }), { code: 'process_not_found' });
    if (operation === 'agent.send_keys') await assert.rejects(f.runtime.interrupt(p), { code: 'process_not_found' });
    if (operation === 'pane.close') await f.runtime.close(p);
    if (operation === 'pane.set_remote_answers') await f.runtime.detach(p);
    assert.equal(
      (await f.runtime.processes()).some((x) => x.attached && x.process === p),
      false,
    );
    if (operation === 'agent.prompt') assert.ok(!f.runtime.store.read().at(-1)?.deliveries?.includes(input.id));
    assert.equal(f.runtime.store.read().at(-1)?.type, 'exited');
    assert.ok(f.runtime.store.read().some((e) => e.type === 'reply'));
    assert.equal(f.state.acks.get(log), f.state.pages.get(log)?.length);
    assert.equal(
      f.api.requests.some((r) =>
        ['agent.prompt', 'agent.send_keys', 'agent.answer', 'pane.close', 'pane.set_remote_answers'].includes(r.method),
      ),
      false,
    );
    assert.deepEqual(f.state.inputs, []);
    assert.deepEqual(f.state.closed, []);
    assert.equal(f.state.agents[0].remote_answers, true);
  });
}

test('a lost open response cannot authorize the first prompt', async (t) => {
  const f = await setup(t);
  f.state.after = (m) => (m === 'agent.events.open' ? null : undefined);
  await assert.rejects(f.runtime.start(f.spec, 'new'));
  const p = f.runtime.store.get('operation', 'new')!;
  assert.equal(p.state, 'claimed');
  assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: false, reason: 'gone' });
  assert.equal(f.state.inputs.length, 0);
});
test('a resumed process opens with the requested session even before detection', async (t) => {
  const f = await setup(t);
  const resume = '00000000-0000-4000-8000-000000000001';
  const dir = path.join(f.spec.cwd, '.codex', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'rollout-' + resume + '.jsonl'),
    JSON.stringify({ payload: { cwd: f.spec.cwd } }) + '\n',
  );
  f.state.after = (m) => {
    if (m === 'agent.start_in_new_workspace') f.state.agents[0].agent_session.value = '';
  };
  f.state.before = (m) => (m === 'agent.events.open' ? null : undefined);
  await assert.rejects(f.runtime.start({ ...f.spec, resume }, 'resume'));
  f.state.before = () => undefined;
  await f.restart();
  await f.runtime.start({ ...f.spec, resume }, 'resume');
  assert.equal(f.api.requests.find((r) => r.method === 'agent.events.open')?.params.session_id, resume);
  assert.equal(f.runtime.store.get('operation', 'resume')?.session, resume);
  assert.equal(f.state.agents.length, 1);
});
test('a successful fresh open followed by a failed local commit cannot deliver', async (t) => {
  const f = await setup(t);
  const db = f.runtime.store.db;
  db.exec(
    "create trigger reject_registration before insert on events when json_extract(new.body,'$.type')='started' begin select raise(abort,'full'); end",
  );
  await assert.rejects(f.runtime.start(f.spec, 'op'));
  const p = f.runtime.store.get('operation', 'op')!;
  assert.equal(p.state, 'claimed');
  await assert.rejects(f.runtime.deliver(p.process, input));
  assert.equal(f.state.inputs.length, 0);
  db.exec('drop trigger reject_registration');
  await f.restart();
  assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: true });
  assert.equal(f.state.agents.length, 1);
});
test('delayed binding survives retirement with only the journal available', async (t) => {
  const f = await setup(t);
  f.state.after = (m) => {
    if (m === 'agent.start_in_new_workspace') f.state.agents[0].agent_session.value = '';
  };
  await f.runtime.start(f.spec, 'new');
  f.state.agents = [];
  f.state.pages.set(log, [reply(1), fact(2, { type: 'exited', drain_complete: true, committed_at_ms: 99 })]);
  await f.restart();
  assert.deepEqual(
    f.runtime.store.read().map((e) => e.type),
    ['started', 'resume', 'turn.started', 'reply', 'exited'],
  );
  assert.equal(f.runtime.store.read().at(-1)?.committedAt, 99);
  assert.equal(f.state.acks.get(log), 2);
});
test('a replacement during initial claim is never enabled or closed', async (t) => {
  const f = await setup(t);
  f.state.before = (m) => {
    if (m === 'agent.control') f.state.agents[0].terminal_id = 'other';
  };
  await assert.rejects(f.runtime.start(f.spec, 'op'), { code: 'start_failed' });
  assert.equal(f.state.agents[0].remote_answers, false);
  assert.equal(f.api.requests.filter((r) => r.method === 'agent.control').length, 1);
  assert.deepEqual(f.state.closed, []);
});
test('an empty long wait does not reopen a verified instance', async (t) => {
  const f = await setup(t, true);
  await f.runtime.start(f.spec, 'new');
  for (let i = 0; i < 100 && !f.state.waits.size; i++) await delay(5);
  f.state.waits.get(log)!();
  for (let i = 0; i < 100 && !f.state.waits.size; i++) await delay(5);
  assert.equal(f.api.requests.filter((r) => r.method === 'agent.events.open').length, 1);
  await f.runtime.stop();
  for (let i = 0; i < 100 && f.state.waits.size; i++) await delay(5);
  assert.equal(f.state.waits.size, 0);
});

test('a foreground drain invalidates an older long wait page', async (t) => {
  const f = await setup(t, true);
  await f.runtime.start(f.spec, 'op');
  for (let i = 0; i < 100 && !f.state.waits.size; i++) await delay(5);
  assert.equal(f.state.waits.size, 1);
  // Make the next commit visible to the immediate read before waking its older waiter.
  Map.prototype.set.call(f.state.pages, log, [reply(1)]);
  await f.runtime.collect();
  f.state.waits.get(log)!();
  for (let i = 0; i < 100 && !f.state.waits.size; i++) await delay(5);
  assert.equal(f.state.waits.size, 1);
  assert.equal(f.runtime.store.get('operation', 'op')?.paused, undefined);
  assert.equal(f.api.requests.at(-1)?.params.after_seq, 1);
  assert.equal(f.runtime.store.read().filter((e) => e.type === 'reply').length, 1);
});
test('stream session changes pause before delivery', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  Object.assign(f.state.info.journal, { streams: [{ log_id: log, session_id: 'another' }] });
  await assert.rejects(f.runtime.collect(), /binding_changed/);
  await assert.rejects(f.runtime.deliver(p.process, input));
  assert.equal(f.state.inputs.length, 0);
});
test('a long wait history conflict stops that reader and persists the reason', async (t) => {
  const f = await setup(t, true);
  const p = await f.runtime.start(f.spec, 'op');
  for (let i = 0; i < 100 && !f.state.waits.size; i++) await delay(5);
  f.state.before = (m) => (m === 'agent.events' ? { error: { code: 'history_conflict' } } : undefined);
  f.state.waits.get(log)!();
  for (let i = 0; i < 100 && !f.runtime.store.get('operation', 'op')?.paused; i++) await delay(5);
  assert.equal(f.runtime.store.get('operation', 'op')?.paused, 'history_conflict');
  assert.equal(f.state.waits.size, 0);
  await assert.rejects(f.runtime.deliver(p.process, input), /history_conflict/);
  assert.deepEqual(f.state.inputs, []);
});
test('an exit page with a request can drain after the pane has disappeared', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  f.state.agents = [];
  f.state.before = (m) => (m === 'agent.requests' ? { error: { code: 'agent_not_found' } } : undefined);
  f.state.pages.set(log, [hook(1, 'request_open'), fact(2, { type: 'exited', drain_complete: true })]);
  await f.restart();
  assert.equal(f.state.acks.get(log), 2);
  assert.equal(
    f.api.requests.some((r) => r.method === 'agent.requests'),
    false,
  );
  assert.equal(f.runtime.store.read().at(-1)?.type, 'exited');
});
test('takeover recovery keeps its original session and refuses a replacement', async (t) => {
  const f = await setup(t);
  f.state.agents.push(agent(1));
  f.state.before = (m) => (m === 'pane.set_remote_answers' ? null : undefined);
  const pending = await select(f.runtime, 'w1:p1');
  await assert.rejects(f.runtime.attach(pending, 'pending'));
  f.state.before = () => undefined;
  f.state.agents[0].agent_session.value = 'other';
  await assert.rejects(f.runtime.attach(pending, 'pending'));
  assert.equal(f.state.agents[0].remote_answers, false);
});
test('offline reopen checks ownership and allows explicit migration', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  await f.runtime.stop();
  for (const key of ['address', 'machine'])
    await assert.rejects(DurableRuntime.open({ ...f.options, [key]: 'next' }), /identity/);
  f.state.pages.set(log, [reply(1)]);
  const offline = await DurableRuntime.open({ ...f.options, address: undefined, machine: undefined });
  try {
    assert.equal(f.state.acks.get(log), 1);
    assert.throws(
      () => offline.store.rebind({ address: 'wrong', machine: 'm' }, { address: 'wrong', machine: 'm' }),
      /mismatch/,
    );
    offline.store.rebind(
      { address: f.options.address, machine: 'm' },
      { address: 'https://next.example', machine: 'next' },
    );
  } finally {
    await offline.stop();
  }
  await assert.rejects(f.restart(), /identity/);
  const r = await DurableRuntime.open({ ...f.options, address: 'https://next.example', machine: 'next' });
  assert.equal(r.store.file, f.file);
  await r.stop();
});
for (const code of [
  'retry_storage',
  'checkpoint_changed',
  'journal_busy',
  'journal_checking',
  'writer_busy',
  'journal_failed',
  'writer_lock_stalled',
  'server_unavailable',
  'writer_conflict',
  'new_code',
]) {
  test('retryable ' + code + ' on read and reopen never pauses', async (t) => {
    const f = await setup(t);
    const p = await f.runtime.start(f.spec, 'one');
    for (const method of ['agent.events', 'agent.events.open']) {
      f.state.before = (m) =>
        m === method
          ? {
              error: {
                code,
                message:
                  code === 'new_code'
                    ? 'retry'
                    : code === 'journal_failed' || code === 'writer_lock_stalled'
                      ? 'unavailable'
                      : undefined,
              },
            }
          : undefined;
      await assert.rejects(f.runtime.deliver(p.process, input), { code: 'runtime_unreachable' });
      assert.equal(f.runtime.store.get('operation', 'one')?.paused, undefined);
    }
    f.state.before = () => undefined;
    assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: true });
  });
}
test('recovery isolates lost launch and vanished claim from a healthy stream', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'healthy');
  f.state.before = (m) => (m === 'agent.start_in_new_workspace' ? null : undefined);
  await assert.rejects(f.runtime.start(f.spec, 'lost'));
  f.state.before = (m) => (m === 'agent.events.open' ? null : undefined);
  await assert.rejects(f.runtime.start(f.spec, 'vanished'));
  f.state.agents.pop();
  f.state.before = () => undefined;
  f.state.pages.set(log, [reply(1)]);
  await f.restart();
  await assert.rejects(f.runtime.start(f.spec, 'lost'), { code: 'runtime_unreachable' });
  assert.equal(f.runtime.store.get('operation', 'vanished')?.state, 'failed');
  assert.ok(!f.runtime.store.read().some((e) => e.type === 'exited'));
  await assert.rejects(f.runtime.start(f.spec, 'vanished'), {
    code: 'start_failed',
    message: 'gone_before_registration',
  });
  assert.equal(f.state.acks.get(log), 1);
  assert.equal(f.state.agents.length, 1);
});
test('moved terminal uses its current pane with the original terminal guard', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  f.state.agents[0].pane_id = 'new';
  assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: true });
  assert.deepEqual(await f.runtime.caller({}, 'new'), p);
  await f.runtime.close(p.process);
  assert.deepEqual(f.state.closed, ['term1']);
});
test('a missing agent waits for the journal tail across restart', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  f.state.agents = [];
  await f.restart();
  assert.equal(f.runtime.store.read().at(-1)?.type, 'resume');
  f.state.pages.set(log, [reply(1), fact(2, { type: 'exited', drain_complete: true })]);
  await f.runtime.collect();
  assert.deepEqual(
    f.runtime.store
      .read()
      .slice(-2)
      .map((e) => e.type),
    ['reply', 'exited'],
  );
  assert.equal(f.state.acks.get(log), 2);
});
test('verified replies precede the reported gap and exit across pages', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  f.state.pages.set(log, [
    ...Array.from({ length: 65 }, (_, i) => reply(i + 1, 'id' + i)),
    fact(66, { type: 'exited', drain_complete: false, gap_from_byte: 17 }),
  ]);
  f.state.after = (m, r) => {
    if (m === 'agent.events') r.result.stream.gap_from_byte = 17;
  };
  await f.runtime.collect();
  const rows = f.runtime.store.read();
  assert.equal(rows.filter((e) => e.type === 'reply').length, 65);
  const gap = rows.at(-2);
  assert.ok(gap?.type === 'journal' && gap.status === 'gap' && gap.gapFromByte === 17);
  assert.equal(rows.at(-1)?.type, 'exited');
  assert.equal(f.state.acks.get(log), 66);
});
for (const action of ['close', 'detach', 'retry'] as const)
  test('paused stream can ' + action, async (t) => {
    const f = await setup(t);
    const p = await f.runtime.start(f.spec, 'p');
    f.state.before = (m) =>
      m === 'agent.events' ? { error: { code: 'cursor_expired', message: 'rejected' } } : undefined;
    await assert.rejects(f.runtime.collect());
    const row = f.runtime.store.read().at(-1);
    assert.ok(row?.type === 'journal' && row.status === 'paused' && row.reason === 'cursor_expired');
    if (action === 'retry') f.state.before = () => undefined;
    await f.runtime[action](p.process);
    if (action === 'close') assert.deepEqual(f.state.closed, ['term1']);
    if (action === 'detach') assert.equal(f.state.agents[0].remote_answers, false);
    if (action === 'retry') assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: true });
  });
test('isolation allows fresh input and a new native turn', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  await f.runtime.deliver(p.process, { id: 'isolated', text: 'previous' });
  f.state.pages.set(log, [reply(1)]);
  await f.runtime.collect();
  await f.runtime.deliver(p.process, { id: 'joined', text: 'more' });
  const isolated = fact(2, {
    type: 'turn.ended',
    reason: 'unconfirmed',
    evidence: 'isolated',
    inputs: ['native', 'joined'],
  });
  f.state.pause(log, 'waiting_for_clean_turn');
  f.state.pages.set(log, [reply(1), isolated]);
  f.state.before = (m) => (m === 'agent.ack' ? null : undefined);
  await assert.rejects(f.runtime.collect());
  f.state.before = () => undefined;
  await f.restart();
  assert.equal(f.state.acks.get(log), 2);
  assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: true });
  await f.runtime.collect();
  assert.equal(
    f.runtime.store.read().some((e) => e.type === 'journal'),
    false,
  );
  const ends = f.runtime.store.read().filter((e) => e.type === 'turn.ended');
  assert.deepEqual(
    ends.map((e) => [e.reason, e.evidence, e.final, e.deliveries]),
    [['unconfirmed', 'isolated', null, ['isolated']]],
  );
  f.state.pause(log, null);
  const next = reply(3, 'next');
  next.event.turn_id = 'new';
  next.event.inputs = ['next'];
  next.source_id[4] = 'new';
  const completed = fact(4, {
    type: 'turn.ended',
    reason: 'completed',
    turn_id: 'new',
    inputs: ['next'],
    evidence: 'task_complete',
    final: null,
  });
  completed.source_id[4] = 'new';
  f.state.pages.set(log, [reply(1), isolated, next, completed]);
  await f.runtime.collect();
  assert.equal(f.state.acks.get(log), 4);
  // joined was typed after the last reply of the isolated turn, so the turn that starts next takes it.
  assert.deepEqual(f.runtime.store.read().at(-1)?.deliveries, ['joined', 'one']);
});
test('global publication failures and retiring cannot block local operations', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  Object.assign(f.state.info, { retiring: [{}] });
  await f.runtime.start(f.spec, 'another');
  f.state.pages.set(log, [reply(1), end(2)]);
  await f.runtime.collect();
  const n = f.api.requests.length;
  f.state.before = (m) =>
    m === 'agent.events.info' ? { error: { code: 'journal_busy', message: 'retry' } } : undefined;
  assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: true });
  await f.runtime.close(p.process);
  assert.equal(f.api.requests.slice(n).filter((r) => r.method === 'agent.events.info').length, 0);
});
test('exit with lost acknowledgement is retried after restart', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  f.state.pages.set(log, [fact(1, { type: 'exited', drain_complete: true })]);
  f.state.before = (m) => (m === 'agent.ack' ? null : undefined);
  await assert.rejects(f.runtime.collect());
  f.state.before = () => undefined;
  await f.restart();
  assert.equal(f.state.acks.get(log), 1);
  assert.equal(f.runtime.store.read().filter((e) => e.type === 'exited').length, 1);
});
for (const [method, key, value] of [
  ['agent.ack', 'log_id', 'another'],
  ['agent.ack', 'ack', 0],
  ['agent.ack', 'floor', 2],
  ['agent.ack', 'floor', -1],
  ['agent.ack', 'floor', 0.5],
  ['agent.events', 'floor', 1],
  ['agent.events', 'floor', -1],
  ['agent.events', 'ack', 2],
  ['agent.events', 'ack', 0.5],
  ['agent.events', 'after_seq', 0],
  ['agent.events', 'last_seq', 1],
  ['agent.events', 'through', 1],
] as const)
  test('invalid ' + method + ' ' + key + ' ' + value + ' freezes the cursor', async (t) => {
    const f = await setup(t);
    await f.runtime.start(f.spec, 'op');
    f.state.pages.set(log, [reply(1)]);
    await f.runtime.collect();
    f.state.pages.set(log, [reply(1), reply(2, 'b')]);
    f.state.after = (m, r) => {
      if (m === method) r.result.stream[key] = key === 'floor' && value > 0 ? value + 1 : value;
    };
    await assert.rejects(f.runtime.collect());
    const p = f.runtime.store.get('operation', 'op')!;
    assert.equal(p.ack, 1);
    assert.equal(p.position, method === 'agent.ack' ? 2 : 1);
    assert.ok(p.paused);
  });

for (const what of ['reader', 'cursor', 'ack', 'ready'])
  test('Herdr socket contract ' + what, async (t) => {
    const f = await setup(t);
    f.state.agents.push(agent(1));
    const call = async (method: string, params: object = {}) =>
      (await askHerdr(f.api.socket, { id: 'test', method, params }, 1000)) as any;
    const open = { target: 'term1', instance: 'instance', reader: 'reader', start: 'process' };
    const stream = (await call('agent.events.open', open)).result.stream;
    const params = { log_id: stream.log_id, reader: open.reader };
    f.state.pages.set(log, [reply(1), end(2)]);
    if (what === 'reader') {
      assert.equal((await call('agent.events', { ...params, reader: 'other' })).error.code, 'unknown_reader');
      assert.equal((await call('agent.ack', { ...params, reader: 'other', through: 0 })).error.code, 'unknown_reader');
    }
    if (what === 'cursor') {
      assert.equal((await call('agent.events', { ...params, after_seq: 1 })).error.code, 'cursor_not_delivered');
      assert.equal((await call('agent.events', params)).result.stream.through, 2);
      assert.equal((await call('agent.events', { ...params, after_seq: 2 })).result.stream.events.length, 0);
      await call('agent.ack', { ...params, through: 2 });
      f.state.floors.set(log, 1);
      assert.equal((await call('agent.events', { ...params, after_seq: 0 })).error.code, 'cursor_expired');
    }
    if (what === 'ack') {
      assert.equal((await call('agent.ack', { ...params, through: 1 })).error.code, 'cursor_not_delivered');
      await call('agent.events', params);
      for (const through of [2, 1])
        assert.equal((await call('agent.ack', { ...params, through })).result.stream.ack, 2);
      await call('agent.events.open', { ...open, reader: 'second' });
      assert.equal((await call('agent.events', { ...params, reader: 'second' })).result.stream.ack, 0);
    }
    if (what === 'ready') {
      const health = async () => (await call('agent.events.info')).result.info.integrations.codex.ready;
      assert.equal(await health(), false);
      await call('agent.events', params);
      assert.equal(await health(), true);
      Object.assign(f.state.info.journal, { streams: [{ cli: 'codex', paused: 'awaiting_records' }] });
      assert.equal(await health(), false);
      f.state.info.journal.streams = [];
      f.state.info.server_instance = 'next';
      assert.equal(await health(), false);
    }
  });

test('an empty long wait and a commit never poll global info', async (t) => {
  const f = await setup(t, true);
  await f.runtime.start(f.spec, 'op');
  for (let i = 0; i < 100 && !f.state.waits.size; i++) await delay(5);
  const n = f.api.requests.length;
  f.state.waits.get(log)!();
  for (let i = 0; i < 100 && !f.state.waits.size; i++) await delay(5);
  f.state.pages.set(log, [reply(1)]);
  for (let i = 0; i < 100 && !f.state.acks.size; i++) await delay(5);
  assert.equal(f.state.acks.get(log), 1);
  assert.ok(!f.api.requests.slice(n).some((r) => r.method === 'agent.events.info'));
});
test('a stalled wait backs off and recovers without user action', async (t) => {
  const f = await setup(t, true);
  await f.runtime.start(f.spec, 'op');
  for (let i = 0; i < 100 && !f.state.waits.size; i++) await delay(5);
  let count = 0;
  f.state.before = (m) =>
    m === 'agent.events' && count++ === 0 ? { error: { code: 'server_unavailable' } } : undefined;
  f.state.pages.set(log, [reply(1)]);
  await delay(150);
  assert.equal(count, 1);
  for (let i = 0; i < 300 && !f.state.acks.size; i++) await delay(25);
  assert.equal(f.state.acks.get(log), 1);
  assert.ok(!f.runtime.store.read().some((e) => e.type === 'journal'));
});
test('exit timeout reports a gap before ending', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  await f.runtime.deliver(p.process, input);
  f.state.agents = [];
  await f.restart();
  const since = f.runtime.store.get('operation', 'op')!.ending!;
  let now = since + 24999;
  t.mock.method(Date, 'now', () => now);
  await f.runtime.collect();
  assert.equal(f.runtime.store.get('operation', 'op')!.state, 'live');
  now++;
  await f.runtime.collect();
  const gap = f.runtime.store.read().at(-2);
  assert.ok(gap?.type === 'journal' && gap.reason === 'exit_timeout');
  assert.deepEqual(f.runtime.store.read().at(-1)?.deliveries, ['one']);
  assert.equal(f.runtime.store.read().at(-1)?.type, 'exited');
});
test('transient page status preserves already verified replies and permits retry', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  f.state.pages.set(log, [reply(1)]);
  f.state.after = (m, r) => {
    if (m === 'agent.events') r.result.stream.paused = 'writer_conflict';
  };
  await assert.rejects(f.runtime.collect());
  assert.equal(f.state.acks.get(log), 1);
  assert.equal(f.runtime.store.get('operation', 'op')?.paused, undefined);
  f.state.after = () => undefined;
  f.state.pages.set(log, [reply(1), end(2)]);
  await f.runtime.collect();
  assert.equal(f.state.acks.get(log), 2);
});
test('an unrelated registered terminal does not block new or existing streams', async (t) => {
  const f = await setup(t);
  Object.assign(f.state.info, {
    registered: ['other'],
    active: [{ terminal_id: 'other', cli: 'codex', paused: 'file_truncated' }],
  });
  Object.assign(f.state.info.integrations.codex, { failures: [{ terminal_id: 'other', reason: 'file_truncated' }] });
  await f.runtime.start(f.spec, 'op');
  f.state.pages.set(log, [reply(1)]);
  await f.runtime.collect();
  assert.equal(f.state.acks.get(log), 1);
});
test('a registration that loses its pane after opening still drains its log', async (t) => {
  const f = await setup(t);
  f.state.before = (m) => (m === 'agent.events' ? null : undefined);
  await assert.rejects(f.runtime.start(f.spec, 'op'));
  f.state.before = () => undefined;
  f.state.agents = [];
  f.state.pages.set(log, [reply(1), fact(2, { type: 'exited', drain_complete: true })]);
  await f.restart();
  assert.equal(f.state.acks.get(log), 2);
  assert.deepEqual(
    f.runtime.store
      .read()
      .slice(-2)
      .map((e) => e.type),
    ['reply', 'exited'],
  );
});
test('startup history conflict on a takeover page immediately releases the claim', async (t) => {
  const f = await setup(t);
  const a = agent(1);
  f.state.agents.push(a);
  f.state.after = (m, r) => {
    if (m === 'agent.events') r.result.stream.paused = 'history_conflict';
  };
  await assert.rejects(f.runtime.attach(await select(f.runtime, a.pane_id), 'op'), {
    code: 'start_failed',
    message: 'history_conflict',
  });
  assert.equal(a.remote_answers, false);
  assert.deepEqual(f.state.closed, []);
  assert.equal(f.runtime.store.read().length, 0);
});
test('a failed pending takeover can be cancelled before runtime recovery', async (t) => {
  const f = await setup(t);
  const a = agent(1);
  f.state.agents.push(a);
  f.state.before = (m) =>
    m === 'agent.events.open' ? { error: { code: 'retry_storage', message: 'retry' } } : undefined;
  await assert.rejects(f.runtime.attach(await select(f.runtime, a.pane_id), 'op'));
  await f.restart();
  assert.equal(a.remote_answers, true);
  await f.runtime.cancel('op');
  assert.equal(a.remote_answers, false);
});
test('a first open rejects an unverified settlement declaration and cleans up', async (t) => {
  const f = await setup(t);
  f.state.initialized = false;
  Object.assign(f.state.info.integrations.agy, progress);
  await assert.rejects(f.runtime.start({ ...f.spec, kind: 'agy' }, 'op'), {
    code: 'kind_unsupported',
    message: /complete/,
  });
  await assert.rejects(f.runtime.start({ ...f.spec, kind: 'agy' }, 'op'), {
    code: 'kind_unsupported',
    message: /complete/,
  });
  assert.deepEqual(f.state.closed, ['term1']);
});
test('ack cannot move back on a later page', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  f.state.pages.set(log, [reply(1)]);
  await f.runtime.collect();
  f.state.after = (m, r) => {
    if (m === 'agent.events') r.result.stream.ack = 0;
  };
  await assert.rejects(f.runtime.collect());
  assert.equal(f.runtime.store.get('operation', 'op')?.paused, 'journal_gap');
});
test('lost journal publication pauses existing logs rather than using cached identity', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'one');
  f.state.initialized = false;
  f.state.pages.set(log, [reply(1)]);
  await assert.rejects(f.runtime.collect());
  assert.equal(f.state.acks.size, 0);
  await assert.rejects(f.runtime.deliver(p.process, input));
  assert.equal(f.state.inputs.length, 0);
});
test('a page refusal must obey the explicit recovery category', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'one');
  f.state.before = (m) => (m === 'agent.events' ? { error: { code: 'journal_busy', message: 'review' } } : undefined);
  await assert.rejects(f.runtime.collect());
  assert.equal(f.runtime.store.get('operation', 'one')?.paused, 'journal_busy');
});
test('vanished request during replay cannot discard the last reply', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'one');
  f.state.pages.set(log, [hook(1, 'request_open'), reply(2), fact(3, { type: 'exited', drain_complete: true })]);
  f.state.before = (m) => (m === 'agent.requests' ? { error: { code: 'agent_not_found' } } : undefined);
  await f.runtime.collect();
  assert.equal(f.state.acks.get(log), 3);
  assert.equal(f.runtime.store.read().at(-2)?.type, 'reply');
});
test('paused sessions are notified once and resume at the same place', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  f.state.pages.set(log, [reply(1)]);
  await f.runtime.collect();
  f.state.before = (m) => (m === 'agent.events' ? { error: { code: 'cursor_expired' } } : undefined);
  await assert.rejects(f.runtime.collect());
  await f.restart();
  await assert.rejects(f.runtime.retry(p.process));
  f.state.before = () => undefined;
  await f.runtime.retry(p.process);
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.type === 'journal')
      .map((e) => e.status),
    ['paused', 'resumed'],
  );
  assert.equal(f.runtime.store.get('operation', 'op')?.position, 1);
});
test('a recovering journal failure does not gate reads or acknowledgement', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  f.state.before = (m) =>
    m === 'agent.events.info' ? { error: { code: 'journal_failed', message: 'unavailable' } } : undefined;
  f.state.pages.set(log, [reply(1)]);
  await f.runtime.collect();
  assert.equal(f.state.acks.get(log), 1);
});
test('a paused process can close even when the terminal changes during cleanup', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  f.state.before = (m) => (m === 'agent.events' ? { error: { code: 'cursor_expired' } } : undefined);
  await assert.rejects(f.runtime.collect());
  f.state.before = (m) => {
    if (m === 'agent.control') f.state.agents[0].terminal_id = 'replacement';
  };
  await f.runtime.close(p.process);
  assert.deepEqual(f.state.closed, []);
  assert.equal(f.runtime.store.get('operation', 'op')?.state, 'exited');
});
test('startup history conflict remains definitive if cleanup loses its answer', async (t) => {
  const f = await setup(t);
  f.state.before = (m) => (m === 'agent.events.open' ? { error: { code: 'history_conflict' } } : undefined);
  f.state.after = (m) => (m === 'pane.close' ? null : undefined);
  await assert.rejects(f.runtime.start(f.spec, 'op'), { code: 'start_failed', message: 'history_conflict' });
  await f.restart();
  assert.equal(f.runtime.store.get('operation', 'op')?.state, 'failed');
  assert.deepEqual(f.state.closed, ['term1']);
});

function statusEnd(
  kind: 'claude' | 'agy',
  seq: number,
  turn: string,
  reason: string,
  evidence: string,
  background = false,
) {
  return statusFact(kind, seq, turn, {
    type: 'turn.ended',
    reason,
    evidence,
    inputs: [turn],
    background_pending: background,
    final: null,
  });
}
for (const kind of ['claude', 'agy'] as const) {
  for (const evidence of ['isolated', 'next_input']) {
    test(kind + ' unconfirmed ' + evidence + ' settles an input once even across replay', async (t) => {
      const f = await setup(t);
      const p = await f.runtime.start({ ...f.spec, kind }, 'op');
      await f.runtime.deliver(p.process, input);
      const ended = statusEnd(kind, 1, 'original', 'unconfirmed', evidence, true);
      f.state.pages.set(log, [ended]);
      f.state.before = (m) => (m === 'agent.ack' ? null : undefined);
      await assert.rejects(f.runtime.collect());
      f.state.before = () => undefined;
      await f.restart();
      assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: true });
      assert.deepEqual(await f.runtime.deliver(p.process, { id: 'next', text: 'another' }), { delivered: true });
      f.state.pages.set(log, [ended, { ...ended, seq: 2 }, statusEnd(kind, 3, 'second', 'completed', 'status_idle')]);
      await f.runtime.collect();
      const ends = f.runtime.store.read().filter((e) => e.type === 'turn.ended');
      assert.deepEqual(
        ends.map((e) => [e.turnId, e.input, e.deliveries, e.reason, e.evidence, e.final, e.backgroundPending]),
        [
          ['original', 'one', ['one'], 'unconfirmed', evidence, null, true],
          ['second', 'next', ['next'], 'completed', 'status_idle', null, false],
        ],
      );
      assert.deepEqual(f.state.inputs, ['example', 'another']);
      assert.equal(f.state.acks.get(log), 3);
    });
  }
  test(kind + ' continuation keeps the parent across restart and chains without deliveries', async (t) => {
    const f = await setup(t);
    const p = await f.runtime.start({ ...f.spec, kind }, 'op');
    await f.runtime.deliver(p.process, input);
    const original = statusEnd(kind, 1, 'original', 'completed', 'next_input', true);
    const other = statusEnd(kind, 2, 'other', 'cancelled', 'next_input');
    const [start, reply, finish] = continuation(kind, 3, 'original', 'continuation:a');
    const chain = continuation(kind, 6, 'continuation:a', 'continuation:b');
    f.state.pages.set(log, [original, other, start]);
    await f.runtime.collect();
    assert.equal(f.state.acks.get(log), 3);
    await f.restart();
    f.state.pages.set(log, [original, other, start, reply]);
    await f.runtime.collect();
    assert.equal(f.state.acks.get(log), 4);
    f.state.pages.set(log, [original, other, start, reply, finish, ...chain]);
    await f.restart();
    const rows = f.runtime.store.read();
    const continued = rows.filter((e) => e.turnId?.startsWith('continuation:'));
    assert.deepEqual(
      continued.map((e) => e.type),
      ['turn.started', 'reply', 'turn.ended', 'turn.started', 'reply', 'turn.ended'],
    );
    for (const e of continued) {
      assert.deepEqual(e.deliveries, []);
      if (e.type === 'turn.started' || e.type === 'turn.ended') {
        assert.equal(e.continuesTurnId, e.turnId === 'continuation:a' ? 'original' : 'continuation:a');
        assert.equal(e.input, undefined);
      }
      if (e.type === 'turn.ended') {
        assert.equal(e.joined, undefined);
        assert.equal(e.backgroundPending, false);
        assert.deepEqual(e.final, e.turnId === 'continuation:a' ? reply.source_id : chain[1].source_id);
      }
    }
    assert.deepEqual(
      rows.filter((e) => e.type === 'turn.ended').map((e) => e.input),
      ['one', undefined, undefined, undefined],
    );
    assert.equal(f.state.acks.get(log), 8);
  });
}
test('a continuation racing a submitted input cannot consume that delivery', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start({ ...f.spec, kind: 'claude' }, 'op');
  const first = statusEnd('claude', 1, 'old', 'completed', 'status_idle', true);
  f.state.pages.set(log, [first]);
  await f.runtime.collect();
  f.state.after = (m) => {
    if (m === 'agent.prompt')
      f.state.pages.set(log, [
        first,
        ...continuation('claude', 2, 'old', 'continuation:a'),
        statusEnd('claude', 5, 'next', 'unconfirmed', 'isolated'),
      ]);
  };
  await f.runtime.deliver(p.process, input);
  await f.runtime.collect();
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.type === 'turn.ended')
      .map((e) => [e.turnId, e.deliveries]),
    [
      ['old', []],
      ['continuation:a', []],
      ['next', ['one']],
    ],
  );
});
for (const issue of ['parent', 'final', 'evidence', 'background', 'codex']) {
  test('invalid continuation or settlement ' + issue + ' cannot advance the cursor', async (t) => {
    const f = await setup(t);
    await f.runtime.start({ ...f.spec, kind: issue === 'codex' ? 'codex' : 'agy' }, 'op');
    const first = statusEnd('agy', 1, 'old', 'completed', 'status_idle', true);
    const [start, reply, finish] = continuation('agy', 2, 'old', 'continuation:x');
    if (issue === 'parent') Object.assign(finish.event, { continues_turn_id: 'other' });
    if (issue === 'final') Object.assign(finish.event, { reason: 'unconfirmed', evidence: 'isolated' });
    if (issue === 'evidence')
      Object.assign(finish.event, { reason: 'unconfirmed', evidence: 'status_idle', final: null });
    if (issue === 'background') Object.assign(finish.event, { background_pending: 'false' });
    f.state.pages.set(
      log,
      issue === 'codex'
        ? [fact(1, { type: 'turn.ended', reason: 'unconfirmed', evidence: 'isolated', final: reply.source_id })]
        : [first, start, reply, finish],
    );
    await assert.rejects(f.runtime.collect());
    assert.equal(f.state.acks.size, 0);
    assert.equal(f.runtime.store.get('operation', 'op')?.position, 0);
  });
}
test('isolating a continuation does not discard a newly queued input', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start({ ...f.spec, kind: 'agy' }, 'op');
  const first = statusEnd('agy', 1, 'old', 'completed', 'status_idle', true);
  const [start, reply, finish] = continuation('agy', 2, 'old', 'continuation:a');
  Object.assign(finish.event, { reason: 'unconfirmed', evidence: 'isolated', final: null });
  f.state.pages.set(log, [first, start, reply]);
  await f.runtime.collect();
  assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: true });
  f.state.pause(log, 'waiting_for_clean_turn');
  f.state.pages.set(log, [first, start, reply, finish]);
  await f.runtime.collect();
  f.state.pause(log, null);
  f.state.pages.set(log, [first, start, reply, finish, statusEnd('agy', 5, 'next', 'completed', 'status_idle')]);
  await f.restart();
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.type === 'turn.ended')
      .map((e) => [e.turnId, e.continuesTurnId, e.deliveries]),
    [
      ['old', undefined, []],
      ['continuation:a', 'old', []],
      ['next', undefined, ['one']],
    ],
  );
});
test('idle display makes no info or snapshot requests and a change is pushed once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let changes = 0;
  const f = await setup(t, true, () => changes++);
  const initial = f.api.requests.length;
  await f.runtime.collect();
  assert.equal(f.api.requests.length, initial);
  f.state.info.integrations.codex.ready = false;
  await f.runtime.processes();
  assert.deepEqual(f.runtime.unavailable, {});
  // The list read one snapshot. The runtime reads another, once for this server of herdr, to look for panes that herdr restored.
  await eventually(() => f.api.requests.filter((r) => r.method === 'session.snapshot').length === 2);
  const count = f.api.requests.length;
  t.mock.timers.tick(60000);
  await delay(30);
  assert.equal(f.api.requests.length, count);
  assert.equal(changes, 0);
  await f.runtime.start(f.spec, 'first');
  assert.equal(changes, 1);
});
test('paused processes retain their owners and do not block other kinds', async (t) => {
  const f = await setup(t, false, () => {});
  const { process } = await f.runtime.start(f.spec, 'first');
  const p = f.runtime.store.get('process', process)!;
  p.paused = 'history_conflict';
  f.runtime.store.tx(() => f.runtime.store.save(p));
  await f.runtime.collect();
  assert.deepEqual(await f.runtime.caller({}, 'w1:p1'), { process });
  assert.ok((await f.runtime.processes())[0].attached);
  await f.runtime.start({ ...f.spec, kind: 'claude' }, 'second');
});
test('link 23 sends managed operations through instance-conditional control and streams committed replies', async (t) => {
  const f = await setup(t);
  const controller = new AbortController();
  const methods = runtimeMethods(herdr({}, f.options), () => f.runtime, new AbortController().signal);
  const remote = machineRuntime(async (_m, method, params) =>
    (methods[method as keyof typeof methods] as Function)(params),
  ).of({ id: 'm', name: 'm', enabled: true });
  const { process: p } = await remote.start(f.spec, 'one');
  const start = f.api.requests.find((r) => r.method === 'agent.start_in_new_workspace').params;
  assert.equal(start.hidden, true);
  assert.equal(start.label, 'norn · example');
  assert.equal(start.cwd, f.spec.cwd);
  assert.equal(f.api.requests.find((r) => r.method === 'agent.events.open').params.session_id, undefined);
  const cursor = f.runtime.head();
  await remote.deliver(p, input);
  f.state.requests.push({ kind: 'permission', id: 4, tool_name: 'Run', input_preview: '', decisions: ['allow'] });
  const page = reply(1);
  Object.assign(page.event, { source_at_ms: null, observed_at_ms: 0, committed_at_ms: 42 });
  f.state.pages.set(log, [page, hook(2, 'request_open')]);
  await f.runtime.collect();
  const stream = remote.events(cursor, { signal: controller.signal })[Symbol.asyncIterator]();
  assert.equal((await stream.next()).value.type, 'turn.started');
  const event = (await stream.next()).value;
  controller.abort();
  assert.equal(event.type, 'reply');
  assert.deepEqual([event.sourceAt, event.observedAt, event.committedAt], [null, 0, 42]);
  await remote.answer(p, '4', { decision: 'allow', message: 'ok' });
  await remote.interrupt(p);
  await remote.detach(p);
  const second = await remote.start(f.spec, 'two');
  await remote.close(second.process);
  const controls = f.api.requests.filter((r) => r.method === 'agent.control').map((r) => r.params);
  assert.deepEqual(
    controls.map((c) => [c.terminal_id, c.operation, c.params]),
    [
      ['term1', 'pane.set_remote_answers', { pane_id: 'w1:p1', enabled: true }],
      ['term1', 'agent.prompt', { target: 'w1:p1', text: input.text }],
      ['term1', 'agent.answer', { target: 'w1:p1', request_id: 4, decision: 'allow', message: 'ok' }],
      ['term1', 'agent.send_keys', { target: 'w1:p1', keys: ['esc'] }],
      ['term1', 'pane.set_remote_answers', { pane_id: 'w1:p1', enabled: false }],
      ['term2', 'pane.set_remote_answers', { pane_id: 'w2:p1', enabled: true }],
      ['term2', 'pane.close', { pane_id: 'w2:p1' }],
    ],
  );
  assert.equal(
    f.api.requests.some((r) => controls.some((c) => c.operation === r.method)),
    false,
  );
});

test('caller checks a live pane outside the launch queue and distinguishes ordinary shells', async (t) => {
  const f = await setup(t, false, undefined, 'work');
  const a = agent(1);
  f.state.agents.push(a);
  assert.match(((await f.runtime.caller({})) as { reason: string }).reason, /HERDR_PANE_ID/);

  assert.deepEqual(await f.runtime.caller({ HERDR_SESSION: 'work', HERDR_PANE_ID: a.pane_id }), {
    agent: await select(f.runtime, a.pane_id),
  });
  f.state.after = (m, r) => {
    if (m === 'session.snapshot') r.result.snapshot.panes.push({ pane_id: 'shell', terminal_id: 'term-shell' });
  };
  assert.ok('reason' in (await f.runtime.caller({ HERDR_SESSION: 'work', HERDR_PANE_ID: 'shell' }, undefined, true)));
  assert.ok('reason' in (await f.runtime.caller({ HERDR_SESSION: 'other', HERDR_PANE_ID: 'shell' }, undefined, true)));
  await assert.rejects(f.runtime.caller({}, 'gone', true), /失效/);
  await assert.rejects(f.runtime.caller({}, 'shell'), /失效/);

  await assert.rejects(f.runtime.caller({ HERDR_SESSION: 'work', HERDR_PANE_ID: 'missing' }, undefined, true), {
    code: 'invalid_params',
  });
  await assert.rejects(f.runtime.caller({ HERDR_SESSION: 'other', HERDR_PANE_ID: a.pane_id }), {
    code: 'invalid_params',
    message: 'Herdr session 不匹配',
  });
  const pending = f.runtime.start(f.spec, 'slow');
  const order: string[] = [];
  const launched = pending.then(() => order.push('launch'));
  await f.runtime.caller({}, a.pane_id);
  order.push('caller');
  await launched;
  assert.deepEqual(order, ['caller', 'launch']);
  const row = f.runtime.store.get('operation', 'slow')!;
  const env = { HERDR_SESSION: 'work', HERDR_PANE_ID: row.ref };
  assert.ok('process' in (await f.runtime.caller(env, undefined, true)));
  row.state = 'claiming';
  f.runtime.store.tx(() => f.runtime.store.save(row));
  await assert.rejects(f.runtime.caller(env, undefined, true), { code: 'invalid_params' });
  f.state.after = (m, r) => {
    if (m === 'session.snapshot') {
      r.result.snapshot.agents = [];
      r.result.snapshot.panes = [{ pane_id: row.ref }];
    }
  };
  await assert.rejects(f.runtime.caller(env, undefined, true), { code: 'invalid_params' });
});

for (const kind of ['claude', 'agy'] as const) {
  test(kind + ' pending exit terminates primary and queued deliveries once after verified replies', async (t) => {
    const f = await setup(t);
    const p = await f.runtime.start({ ...f.spec, kind }, 'op');
    await f.runtime.deliver(p.process, input);
    const first = statusFact(kind, 1, 'native', {
      type: 'reply',
      id: 'msg',
      phase: 'progress',
      text: 'last',
      inputs: ['native'],
    });
    f.state.pages.set(log, [first]);
    await f.runtime.deliver(p.process, { id: 'two', text: 'more' });
    f.state.pages.set(log, [first, statusExit(kind, 2, { turn_id: 'native', inputs: ['native', 'joined'] })]);
    f.state.before = (m) => (m === 'agent.ack' ? null : undefined);
    await assert.rejects(f.runtime.collect());
    f.state.before = () => undefined;
    await f.restart();
    assert.equal(f.state.acks.get(log), 2);
    f.state.info.server_instance = 'new';
    await f.runtime.collect();
    assert.deepEqual(await f.runtime.deliver(p.process, { id: 'two', text: 'more' }), { delivered: true });
    assert.equal(f.state.inputs.length, 2);
    assert.deepEqual(
      f.runtime.store
        .read()
        .filter((e) => e.type === 'reply' || e.type === 'turn.ended' || e.type === 'exited')
        .map((e) => [e.type, e.turnId, e.deliveries]),
      [
        ['reply', 'native', ['one']],
        ['exited', 'native', ['one', 'two']],
      ],
    );
  });
  test(kind + ' settled deliveries never terminate again on exit', async (t) => {
    const f = await setup(t);
    const p = await f.runtime.start({ ...f.spec, kind }, 'op');
    await f.runtime.deliver(p.process, input);
    f.state.pages.set(log, [statusEnd(kind, 1, 'old', 'unconfirmed', 'next_input'), statusExit(kind, 2)]);
    await f.runtime.collect();
    assert.deepEqual(
      f.runtime.store
        .read()
        .filter((e) => e.type === 'turn.ended' || e.type === 'exited')
        .map((e) => [e.type, e.turnId, e.deliveries]),
      [
        ['turn.ended', 'old', ['one']],
        ['exited', undefined, undefined],
      ],
    );
  });
}
test('pending exit without a reply binds only the new delivery', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start({ ...f.spec, kind: 'agy' }, 'op');
  await f.runtime.deliver(p.process, input);
  const previous = statusEnd('agy', 1, 'old', 'completed', 'status_idle');
  f.state.pages.set(log, [previous]);
  await f.runtime.deliver(p.process, { id: 'two', text: 'next' });
  f.state.pages.set(log, [previous, statusExit('agy', 2, { turn_id: 'new', inputs: ['new'] })]);
  await f.runtime.collect();
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.type === 'turn.ended' || e.type === 'exited')
      .map((e) => [e.turnId, e.deliveries]),
    [
      ['old', ['one']],
      ['new', ['two']],
    ],
  );
});
test('continuation exit ends the queued delivery but not the parent', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start({ ...f.spec, kind: 'claude' }, 'op');
  await f.runtime.deliver(p.process, input);
  const [start, reply] = continuation('claude', 2, 'old', 'system');
  const page = [statusEnd('claude', 1, 'old', 'completed', 'status_idle', true), start, reply];
  f.state.pages.set(log, page);
  await f.runtime.deliver(p.process, { id: 'two', text: 'queued' });
  f.state.pages.set(log, [...page, statusExit('claude', 4, { turn_id: 'system', inputs: [] })]);
  await f.runtime.collect();
  const last = f.runtime.store.read().at(-1);
  assert.deepEqual([last?.type, last?.turnId, last?.deliveries], ['exited', 'system', ['two']]);
});

for (const mode of ['start', 'attach'] as const) {
  for (const dir of ['project', 'missing', 'file']) {
    test(mode + ' working directory ' + dir, async (t) => {
      const f = await setup(t);
      t.mock.method(os, 'homedir', () => f.spec.cwd);
      const cwd = '~/' + dir;
      const expanded = path.join(f.spec.cwd, dir);
      if (dir === 'project') fs.mkdirSync(expanded);
      if (dir === 'file') fs.writeFileSync(expanded, '');
      const a = { ...agent(1), cwd: f.spec.cwd, foreground_cwd: cwd };
      if (mode === 'attach') f.state.agents.push(a);
      const calls: string[] = [];
      f.state.before = (method, params) => {
        if (method === 'agent.start_in_new_workspace') calls.push(params.cwd);
        if (method === 'agent.control') calls.push(params.operation);
      };
      const run = async () =>
        mode === 'start'
          ? f.runtime.start({ ...f.spec, cwd }, 'op')
          : f.runtime.attach(await select(f.runtime, a.pane_id), 'op');
      if (dir !== 'project') {
        await assert.rejects(run(), { code: 'start_failed' });
        assert.deepEqual(calls, []);
        assert.equal(a.remote_answers, false);
        return;
      }
      await run();
      if (mode === 'start') assert.equal(calls[0], expanded);
      assert.equal(f.runtime.store.get('operation', 'op')?.cwd, expanded);
      const event = f.runtime.store.read().find((e) => e.type === 'started');
      assert.equal(event?.cwd, expanded);
    });
  }
}

test('same page exit of a manual turn cannot repeat a settled delivery', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start({ ...f.spec, kind: 'claude' }, 'op');
  await f.runtime.deliver(p.process, input);
  const reply = statusFact('claude', 1, 'old', {
    type: 'reply',
    id: 'msg',
    phase: 'progress',
    text: 'last',
    inputs: ['old'],
  });
  f.state.pages.set(log, [
    reply,
    statusEnd('claude', 2, 'old', 'completed', 'next_input'),
    statusFact('claude', 3, 'manual', {
      type: 'reply',
      phase: 'progress',
      id: 'new',
      text: 'manual',
      inputs: ['manual'],
    }),
    statusExit('claude', 4, { turn_id: 'manual', inputs: ['manual'] }),
  ]);
  await f.runtime.collect();
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.type === 'reply' || e.type === 'turn.ended' || e.type === 'exited')
      .map((e) => [e.type, e.turnId, e.deliveries]),
    [
      ['reply', 'old', ['one']],
      ['turn.ended', 'old', ['one']],
      ['reply', 'manual', []],
      ['exited', 'manual', []],
    ],
  );
});

const eventLimit = 1024 * 1024;
test('oversized reply commits a Unicode prefix and keeps the following turn end across restart', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  await f.runtime.deliver(p.process, input);
  const first = reply(1);
  const text = '🦊中文"\\\n\u0000'.repeat(500000);
  Object.assign(first.event, { text, source_truncated: true });
  f.state.pages.set(log, [first, end(2)]);
  await f.runtime.collect();
  assert.equal(f.state.acks.get(log), 2);
  await f.restart();
  const rows = f.runtime.store.read();
  const e = rows.find((e) => e.type === 'reply')!;
  assert.equal(e.truncated, true);
  assert.equal(e.displayTruncated, true);
  assert.equal(e.sourceTruncated, true);
  assert.ok(e.text.length > 0 && e.text.isWellFormed() && text.startsWith(e.text));
  const size = Buffer.byteLength(JSON.stringify(e));
  assert.ok(size <= eventLimit && size > eventLimit - 32);
  assert.deepEqual(e.deliveries, ['one']);
  assert.deepEqual(e.sourceId, first.source_id);
  assert.equal(e.metadataTruncated, undefined);
  const last = rows.at(-1);
  assert.ok(last?.type === 'turn.ended');
  assert.deepEqual(last.final, e.sourceId);
  assert.ok(
    Number(
      f.runtime.store.db
        .prepare("select length(cast(body as blob)) as bytes from events where json_extract(body,'$.type')='reply'")
        .get()!.bytes,
    ) <= eventLimit,
  );
});

test('invalid and oversized tool titles do not interrupt the journal', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  const name = 'CommandExecution';
  const title = '🔧'.repeat(300000);
  f.state.pages.set(log, [
    fact(1, { type: 'tool', id: 'one', name, phase: 'end', title: { text: 'bad' } }),
    fact(2, { type: 'tool', id: 'two', name, phase: 'end', title }),
    reply(3),
    end(4),
  ]);
  await f.runtime.collect();
  const rows = f.runtime.store.read();
  const tools = rows.filter((e) => e.type === 'tool');
  assert.equal(tools.length, 4);
  assert.equal(tools[0].title, undefined);
  for (const tool of tools.slice(2)) {
    assert.ok(tool.title && tool.title.isWellFormed() && title.startsWith(tool.title));
    assert.ok(Buffer.byteLength(JSON.stringify(tool)) <= eventLimit);
    assert.equal(tool.displayTruncated, true);
    assert.equal(tool.name, name);
  }
  assert.equal(rows.at(-1)?.type, 'turn.ended');
});

test('oversized tool keeps its result and subsequent events', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  const name = '🔧'.repeat(300000);
  f.state.pages.set(log, [
    fact(1, { type: 'tool', id: 'cmd', name, phase: 'end', result: 'failed' }),
    reply(2),
    end(3),
  ]);
  await f.runtime.collect();
  const rows = f.runtime.store.read();
  const tool = rows.findLast((e) => e.type === 'tool')!;
  assert.ok(Buffer.byteLength(JSON.stringify(tool)) <= eventLimit);
  assert.ok(tool.name.length > 0 && tool.name.isWellFormed() && name.startsWith(tool.name));
  assert.equal(tool.truncated, true);
  assert.equal(tool.displayTruncated, true);
  assert.deepEqual([tool.call, tool.result, tool.failed], ['cmd', 'failed', true]);
  assert.deepEqual(
    rows.slice(-3).map((e) => e.type),
    ['tool', 'reply', 'turn.ended'],
  );
});

test('oversized request bounds nested content without mutating the original', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  const p = f.runtime.store.get('operation', 'op')!;
  const long = '\u0000'.repeat(120000);
  const request = {
    id: '4',
    kind: 'question' as const,
    toolName: 'Ask',
    inputPreview: long,
    questions: [{ question: 'choose', multiple: false, options: [{ label: 'yes', description: long }] }],
  };
  f.runtime.store.tx(() => {
    f.runtime.store.append(p, { type: 'request.opened', request });
    f.runtime.store.append(p, { type: 'request.closed', request: '4', how: 'withdrawn' });
  });
  const rows = f.runtime.store.read();
  const e = rows.find((e) => e.type === 'request.opened')!;
  assert.ok(Buffer.byteLength(JSON.stringify(e)) <= eventLimit);
  assert.equal(e.truncated, true);
  assert.equal(e.request.id, '4');
  assert.equal(e.metadataTruncated, undefined);
  assert.ok(
    e.request.inputPreview.length < long.length && e.request.questions![0].options[0].description!.length < long.length,
  );
  assert.equal(e.request.questions![0].options[0].label, 'yes');
  assert.ok(e.request.inputPreview.length > 0 && e.request.questions![0].options[0].description!.length > 0);
  assert.equal(request.inputPreview, long);
  assert.equal(rows.at(-1)?.type, 'request.closed');
});

test('event limit includes process timestamp and cursor and leaves an exact fit unchanged', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  const p = f.runtime.store.get('operation', 'op')!;
  const body = { type: 'reply' as const, text: '' };
  const base = Buffer.byteLength(
    JSON.stringify({ ...body, process: p.process, at: Date.now(), cursor: f.runtime.store.stream + ':3' }),
  );
  const text = 'a'.repeat(eventLimit - base);
  f.runtime.store.tx(() => {
    f.runtime.store.append(p, { ...body, text });
    f.runtime.store.append(p, { ...body, text: text + 'b' });
  });
  const [exact, over] = f.runtime.store.read().filter((e) => e.type === 'reply');
  assert.equal(Buffer.byteLength(JSON.stringify(exact)), eventLimit);
  assert.equal(exact.truncated, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(over)) <= eventLimit);
  assert.equal(over.truncated, true);
  assert.equal(over.displayTruncated, true);
  assert.equal(over.sourceTruncated, undefined);
});

test('oversized option lists retain a marked prefix and the following event', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  const p = f.runtime.store.get('operation', 'op')!;
  const options = Array.from({ length: 90000 }, (_, i) => ({ label: String(i) }));
  const request = {
    id: '7',
    kind: 'question' as const,
    toolName: 'Ask',
    inputPreview: 'choose',
    questions: [{ question: 'number', multiple: false, options }],
  };
  f.runtime.store.tx(() => {
    f.runtime.store.append(p, { type: 'request.opened', request });
    f.runtime.store.append(p, { type: 'request.closed', request: '7', how: 'withdrawn' });
  });
  const rows = f.runtime.store.read();
  const e = rows.find((e) => e.type === 'request.opened')!;
  assert.ok(Buffer.byteLength(JSON.stringify(e)) <= eventLimit);
  assert.equal(e.truncated, true);
  assert.equal(e.metadataTruncated, undefined);
  const shown = e.request.questions![0].options;
  assert.ok(shown.length > 0 && shown.length < options.length);
  assert.equal(shown.at(-1)?.label, String(shown.length - 1));
  assert.equal(rows.at(-1)?.type, 'request.closed');
});

test('oversized tool call alone cannot block an unrelated reply', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  const p = f.runtime.store.get('operation', 'op')!;
  const call = 'z'.repeat(eventLimit + 1);
  f.runtime.store.tx(() => {
    f.runtime.store.append(p, { type: 'tool', name: 'CommandExecution', call, phase: 'end', result: 'success' });
    f.runtime.store.append(p, { type: 'reply', text: 'next' });
  });
  const rows = f.runtime.store.read();
  const e = rows.find((e) => e.type === 'tool')!;
  assert.ok(Buffer.byteLength(JSON.stringify(e)) <= eventLimit);
  assert.equal(e.truncated, true);
  assert.equal(e.metadataTruncated, true);
  assert.ok(e.call.length > 0 && call.startsWith(e.call));
  assert.equal(e.name, 'CommandExecution');
  assert.equal(rows.at(-1)?.type, 'reply');
});

test('takeover preserves all replies after the picker boundary despite a changing title and sequence', async (t) => {
  const f = await setup(t);
  const a = { ...agent(1), title: 'ttl 5', reply_seq: 1 };
  f.state.agents.push(a);
  const ref = await select(f.runtime, a.pane_id);
  a.title = 'ttl 4';
  a.reply_seq = 2;
  f.state.after = (m) => {
    if (m === 'pane.set_remote_answers') a.reply_seq = 3;
  };
  f.state.before = (m, p) => {
    if (m === 'agent.replies')
      return {
        result: {
          type: 'agent_replies',
          agent: a,
          replies: [1, 2, 3]
            .filter((seq) => seq > p.after_seq && seq <= a.reply_seq)
            .map((seq) => ({ seq, text: 'reply ' + seq, truncated: false })),
        },
      };
  };
  const proc = await f.runtime.attach(ref, 'adopt');
  assert.equal(f.api.requests.find((r) => r.method === 'agent.replies')?.params.target, a.pane_id);
  assert.equal(proc.repliesIncomplete, undefined);
  assert.deepEqual(await f.runtime.attach(ref, 'adopt'), proc);
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.type === 'reply')
      .map((e) => e.text),
    ['reply 2', 'reply 3'],
  );
});
test('takeover refuses an instance replaced after preview, including after claim', async (t) => {
  const f = await setup(t),
    a = agent(1);
  f.state.agents.push(a);
  const ref = await select(f.runtime, a.pane_id);
  const original = a.terminal_id;
  a.terminal_id = 'replacement';
  await assert.rejects(f.runtime.attach(ref, 'before'));
  assert.equal(f.api.requests.filter((r) => r.method === 'agent.control').length, 0);
  a.terminal_id = original;
  f.state.after = (m) => {
    if (m === 'agent.events.open') a.terminal_id = 'successor';
  };
  await assert.rejects(f.runtime.attach(ref, 'op'), /已更换/);
  assert.equal(f.api.requests.filter((r) => r.method === 'agent.control').length, 1);
});
test('launch maps StartSpec by kind and invalid answers never reach control', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start(
    { ...f.spec, group: 'team', permissionMode: 'dontAsk', model: 'gpt-5' },
    'one',
  );
  t.mock.method(os, 'homedir', () => f.spec.cwd);
  await f.runtime.start(
    { ...f.spec, kind: 'claude', permissionMode: 'dontAsk', allowedCommands: ['helper'], instructions: 'review this' },
    'two',
  );
  const [first, second] = f.api.requests
    .filter((r) => r.method === 'agent.start_in_new_workspace')
    .map((r) => r.params);
  assert.equal(first.label, 'team · example');
  assert.ok(first.args.includes('gpt-5'));
  assert.ok(!first.args.includes('dontAsk'));
  assert.ok(second.args.includes('dontAsk'));
  const value = (key: string) => {
    assert.ok(second.args.includes(key));
    return second.args[second.args.indexOf(key) + 1];
  };
  assert.deepEqual(JSON.parse(fs.readFileSync(value('--settings'), 'utf8')).permissions.allow, ['Bash(helper *)']);
  assert.equal(fs.readFileSync(value('--append-system-prompt-file'), 'utf8'), 'review this\n');
  f.state.requests.push({ kind: 'permission', id: 4, tool_name: 'Run', input_preview: '', decisions: ['allow'] });
  f.state.pages.set(log, [hook(1, 'request_open')]);
  await f.runtime.collect();
  for (const answer of [{ decision: 'maybe' }, { answers: { x: 2 } }, { decision: 'allow', message: 4 }]) {
    await assert.rejects(f.runtime.answer(process, '4', answer as any), { code: 'invalid_params' });
  }
  assert.equal(
    f.api.requests.some((r) => r.params.operation === 'agent.answer'),
    false,
  );
});
test('healthy retry never fabricates recovery', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  await f.runtime.retry(p.process);
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.type === 'journal')
      .map((e) => e.status),
    [],
  );
});
for (const kind of ['claude', 'agy'] as const)
  test(kind + ' an input typed while a continuation runs ends with it across restart', async (t) => {
    const f = await setup(t);
    const p = await f.runtime.start({ ...f.spec, kind }, 'op');
    const old = statusEnd(kind, 1, 'old', 'completed', 'status_idle', true);
    const [start, reply, end] = continuation(kind, 2, 'old', 'continuation:a', ['native']);
    Object.assign(end.event, { reason: 'unconfirmed', evidence: 'next_input', final: null });
    f.state.pages.set(log, [old, start]);
    await f.runtime.deliver(p.process, input);
    f.state.pages.set(log, [old, start, reply]);
    await f.restart();
    await f.runtime.deliver(p.process, { id: 'two', text: '2' });
    f.state.pages.set(log, [old, start, reply, end, statusEnd(kind, 5, 'next', 'completed', 'status_idle')]);
    await f.runtime.collect();
    await f.restart();
    const rows = f.runtime.store.read();
    assert.deepEqual(
      rows
        .filter((e) => e.turnId === 'continuation:a')
        .map((e) => [e.type, 'continuesTurnId' in e ? e.continuesTurnId : undefined, e.deliveries]),
      [
        ['turn.started', 'old', []],
        ['reply', undefined, ['one']],
        ['turn.ended', 'old', ['one']],
      ],
    );
    assert.deepEqual(rows.at(-1)?.deliveries, ['two']);
    assert.equal(f.state.acks.get(log), 5);
  });
for (const session of ['', 'session-1'])
  test('readerless close commits gap and exit before ack ' + (session ? 'known' : 'fresh'), async (t) => {
    const f = await setup(t);
    f.state.after = (m) => {
      if (m === 'agent.start_in_new_workspace') f.state.agents[0].agent_session.value = session;
    };
    const p = await f.runtime.start({ ...f.spec, kind: 'claude' }, 'op');
    await f.runtime.deliver(p.process, input);
    let atAck: string[] = [];
    f.state.before = (m) => {
      if (m === 'agent.ack')
        atAck = f.runtime.store
          .read()
          .slice(-2)
          .map((e) => e.type);
    };
    f.state.after = (m) => {
      if (m === 'pane.close') f.state.pages.set(log, [readerlessExit(session)]);
    };
    await f.runtime.close(p.process);
    assert.deepEqual(atAck, ['journal', 'exited']);
    const rows = f.runtime.store.read();
    const gap = rows.at(-2);
    assert.ok(gap?.type === 'journal' && gap.status === 'gap' && gap.gapFromByte === 12);
    assert.deepEqual(rows.at(-1)?.deliveries, ['one']);
    assert.equal(f.state.acks.get(log), 1);
    await f.restart();
    assert.equal(f.runtime.store.read().filter((e) => e.type === 'exited').length, 1);
    f.state.after = () => undefined;
    const next = await f.runtime.start({ ...f.spec, kind: 'claude' }, 'second');
    assert.notEqual(f.runtime.store.get('operation', 'second')?.log, log);
    assert.deepEqual(await f.runtime.deliver(next.process, { id: 'second', text: 'ok' }), { delivered: true });
  });
test('readerless exit rejects a different session', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  f.state.pages.set(log, [readerlessExit('other')]);
  await assert.rejects(f.runtime.collect());
  assert.equal(f.state.acks.size, 0);
});
test('close reads the codex tail and terminates all pending deliveries', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  await f.runtime.deliver(p.process, input);
  await f.runtime.deliver(p.process, { id: 'two', text: 'more' });
  f.state.after = (m) => {
    if (m === 'pane.close')
      f.state.pages.set(log, [reply(1), fact(2, { type: 'exited', drain_complete: true, tail_excluded: true })]);
  };
  await f.runtime.close(p.process);
  const rows = f.runtime.store.read();
  assert.deepEqual(
    rows.slice(-3).map((e) => e.type),
    ['reply', 'journal', 'exited'],
  );
  assert.deepEqual(rows.at(-1)?.deliveries, ['one', 'two']);
  assert.equal(f.state.acks.get(log), 2);
});
test('permanent unavailable pauses and close terminates the outstanding delivery', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  await f.runtime.deliver(p.process, input);
  f.state.before = (m) =>
    m === 'agent.events' ? { error: { code: 'sequence_exhausted', message: 'unavailable' } } : undefined;
  await assert.rejects(f.runtime.collect());
  assert.equal(f.runtime.store.get('operation', 'op')?.paused, 'sequence_exhausted');
  await f.runtime.close(p.process);
  assert.deepEqual(f.runtime.store.read().at(-1)?.deliveries, ['one']);
});
test('source_conflict rolls back a changed replay without losing the original', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  const first = reply(1);
  f.state.pages.set(log, [first]);
  await f.runtime.collect();
  const conflict = reply(2);
  Object.assign(conflict.event, { text: 'different' });
  f.state.pages.set(log, [first, conflict]);
  await assert.rejects(f.runtime.collect());
  assert.equal(f.runtime.store.get('operation', 'op')?.paused, 'source_conflict');
  assert.equal(f.state.acks.get(log), 1);
  assert.equal(f.runtime.store.read().filter((e) => e.type === 'reply').length, 1);
});

for (const outcome of ['arrives', 'timeout', 'cancel'] as const)
  test('uncertain launch ' + outcome + ' reconciles by exact name without a second launch', async (t) => {
    const f = await setup(t);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    f.state.before = (m) => (m === 'agent.start_in_new_workspace' ? null : undefined);
    await assert.rejects(f.runtime.start(f.spec, 'op'));
    f.state.before = () => undefined;
    const pending = f.runtime.store.get('operation', 'op')!;
    now += 89999;
    await f.restart();
    await assert.rejects(f.runtime.start(f.spec, 'op'), { code: 'runtime_unreachable' });
    assert.equal(f.runtime.store.get('operation', 'op')?.state, 'creating');
    if (outcome === 'cancel') await f.runtime.cancel('op');
    if (outcome === 'timeout') now++;
    if (outcome !== 'arrives') await assert.rejects(f.runtime.start(f.spec, 'op'), { code: 'start_failed' });
    await f.restart();
    f.state.agents.push(agent(1, pending.name + 'x'), agent(2, pending.name));
    await f.runtime.collect();
    if (outcome === 'arrives') {
      assert.deepEqual(await f.runtime.start(f.spec, 'op'), { process: pending.process });
      assert.equal(f.state.agents[1].remote_answers, true);
    } else {
      await assert.rejects(f.runtime.start(f.spec, 'op'), { code: 'start_failed' });
      assert.deepEqual(f.state.closed, ['term2']);
      assert.equal(f.state.agents[0].remote_answers, false);
    }
    assert.equal(f.api.requests.filter((r) => r.method === 'agent.start_in_new_workspace').length, 1);
  });
test('vanished registration fails consistently without unmatched events', async (t) => {
  const f = await setup(t);
  f.state.before = (m) => (m === 'agent.events.open' ? null : undefined);
  await assert.rejects(f.runtime.start(f.spec, 'op'));
  f.state.agents = [];
  f.state.before = () => undefined;
  for (let i = 0; i < 2; i++) {
    await assert.rejects(f.runtime.start(f.spec, 'op'), { code: 'start_failed', message: 'gone_before_registration' });
    await f.restart();
  }
  assert.deepEqual(f.runtime.store.read(), []);
});
test('single request journal error cannot pause healthy logs or block admission', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  Object.assign(f.state.info.journal, { error: 'history_conflict' });
  f.state.pages.set(log, [reply(1)]);
  await f.restart();
  assert.equal(f.state.acks.get(log), 1);
  await f.runtime.start(f.spec, 'other');
});
for (const problem of ['journal_missing', 'journal_invalid', 'journal_changed', 'journal_not_open']) {
  test('lost journal identity ' + problem + ' still blocks recovery', async (t) => {
    const f = await setup(t);
    await f.runtime.start(f.spec, 'op');
    Object.assign(f.state.info.journal, { error: problem });
    await f.restart();
    assert.equal(f.runtime.store.get('operation', 'op')?.paused, 'journal_changed');
  });
}
test('historical handoff_error allows reads, admission and snapshots after recovery', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  Object.assign(f.state.info.journal, { transfer: 'verified', error: null, handoff_error: 'barrier_timeout' });
  f.state.pages.set(log, [reply(1)]);
  await f.restart();
  assert.equal(f.state.acks.get(log), 1);
  await f.runtime.start(f.spec, 'second');
  await f.runtime.processes();
  assert.equal(f.state.agents.length, 2);
});
for (const key of ['transfer']) {
  test('transient handoff ' + key + ' blocks new work and retries recovery', async (t) => {
    const f = await setup(t);
    await f.runtime.start(f.spec, 'op');
    Object.assign(f.state.info.journal, { [key]: 'in_progress' });
    f.state.pages.set(log, [reply(1)]);
    await f.restart();
    assert.equal(f.state.acks.size, 0);
    assert.equal(f.runtime.store.get('operation', 'op')?.paused, undefined);
    await assert.rejects(f.runtime.start(f.spec, 'second'), { code: 'runtime_unreachable' });
    assert.equal(f.state.agents.length, 1);
    Object.assign(f.state.info.journal, { transfer: 'recovered', handoff_error: null });
    await f.runtime.collect();
    assert.equal(f.state.acks.get(log), 1);
    Object.assign(f.state.info.journal, { transfer: 'verified' });
    await f.runtime.start(f.spec, 'second');
  });
}
test('delivery count and byte budgets reject before typing and reset each turn', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  const send = (id: string) => f.runtime.deliver(p.process, { id, text: 'x' });
  for (let i = 0; i < 64; i++) assert.deepEqual(await send(String(i)), { delivered: true });
  assert.deepEqual(await send('64'), { delivered: false, reason: 'busy' });
  assert.equal(f.state.inputs.length, 64);
  f.state.pages.set(log, [reply(1), end(2)]);
  await f.runtime.collect();
  const last = f.runtime.store.read().at(-1)!;
  assert.equal(last.deliveries?.length, 64);
  assert.equal(last.metadataTruncated, undefined);
  assert.deepEqual(await send('64'), { delivered: true });
  assert.deepEqual(await send('\u0000'.repeat(50000)), { delivered: false, reason: 'busy' });
  assert.equal(f.state.inputs.length, 65);
});
test('paused wait backs off instead of immediately requesting another page', async (t) => {
  const f = await setup(t, true);
  f.state.pause(log, 'awaiting_records');
  await f.runtime.start(f.spec, 'op');
  await delay(160);
  const requests = f.api.requests.filter((r) => r.method === 'agent.events' && r.params.wait_ms);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].params.wait_while_paused, 'awaiting_records');
});
test('missing log backs off before checking an uncertain launch', async (t) => {
  const f = await setup(t, true);
  f.state.before = (m) => (m === 'agent.start_in_new_workspace' ? null : undefined);
  await assert.rejects(f.runtime.start(f.spec, 'op'));
  await delay(160);
  // One for the start and one, once for each server of herdr, to look for panes that herdr restored. None checks on the launch yet.
  assert.equal(f.api.requests.filter((r) => r.method === 'session.snapshot').length, 2);
});

test('exiting after a continuation join lists both joined and queued deliveries', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start({ ...f.spec, kind: 'agy' }, 'op');
  const [start, reply] = continuation('agy', 1, 'old', 'system', ['native']);
  f.state.pages.set(log, [start]);
  await f.runtime.deliver(p.process, input);
  f.state.pages.set(log, [start, reply]);
  await f.runtime.deliver(p.process, { id: 'two', text: 'two' });
  f.state.pages.set(log, [start, reply, statusExit('agy', 3)]);
  await f.runtime.collect();
  assert.deepEqual(f.runtime.store.read().at(-1)?.deliveries, ['one', 'two']);
});
test('metadata truncation cannot shorten managed delivery IDs', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  const id = 'x'.repeat(200000);
  await f.runtime.deliver(p.process, { id, text: 'ok' });
  const e = reply(1, '\u0000'.repeat(200000));
  f.state.pages.set(log, [
    e,
    fact(2, { type: 'turn.ended', reason: 'completed', evidence: 'task_complete', final: null }),
  ]);
  await f.runtime.collect();
  const row = f.runtime.store.read().at(-2)!;
  assert.ok(row.deliveries?.length === 1 && row.deliveries[0] === id);
  assert.equal(row.metadataTruncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(row)) <= eventLimit);
});

// Both prompts are typed while a continuation is under way. The continuation answers after both, so both end with it, also the one that
// a record names only in the next turn: Bridge does not wait to learn which turn answered which input.
test('a queued pair typed into a continuation ends with it without a phantom start', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start({ ...f.spec, kind: 'claude' }, 'op');
  const [start, reply, end] = continuation('claude', 1, 'old', 'system', ['native']);
  f.state.pages.set(log, [start]);
  for (const id of ['one', 'two']) await f.runtime.deliver(p.process, { id, text: id });
  f.state.pages.set(log, [start, reply, end]);
  await f.runtime.collect();
  f.state.pages.set(log, [start, reply, end, statusEnd('claude', 4, 'next', 'completed', 'status_idle')]);
  await f.restart();
  const rows = f.runtime.store.read();
  assert.deepEqual(
    rows.filter((e) => e.type === 'turn.started').map((e) => [e.turnId, e.input]),
    [
      ['system', undefined],
      ['next', undefined],
    ],
  );
  assert.deepEqual(
    rows.filter((e) => e.type === 'turn.ended').map((e) => [e.turnId, e.joined, e.deliveries]),
    [
      ['system', ['one', 'two'], ['one', 'two']],
      ['next', undefined, []],
    ],
  );
});
test('handoff blocks repeated registration before claiming a recovered instance', async (t) => {
  const f = await setup(t);
  f.state.after = (m) => (m === 'agent.start_in_new_workspace' ? null : undefined);
  await assert.rejects(f.runtime.start(f.spec, 'op'));
  f.state.after = () => undefined;
  Object.assign(f.state.info.journal, { transfer: 'in_progress' });
  await f.restart();
  await assert.rejects(f.runtime.start(f.spec, 'op'), { code: 'runtime_unreachable' });
  assert.equal(f.state.agents[0].remote_answers, false);
  Object.assign(f.state.info.journal, { transfer: 'verified' });
  await f.runtime.start(f.spec, 'op');
  assert.equal(f.state.agents[0].remote_answers, true);
});

async function eventually(condition: () => boolean) {
  for (let i = 0; i < 300; i++) {
    if (condition()) return;
    await delay(5);
  }
  assert.ok(condition());
}
test('working takeover waits on the stream across restart without a phantom turn', async (t) => {
  const f = await setup(t, true);
  const a = agent(1);
  a.agent_status = 'working';
  f.state.agents.push(a);
  const p = await f.runtime.attach(await select(f.runtime, a.pane_id), 'op');
  assert.ok(!f.runtime.store.read().some((e) => e.type === 'turn.started'));
  await eventually(() => f.state.waits.has(log));
  const lastWait = () => f.api.requests.filter((r) => r.params.wait_ms).at(-1)!.params;
  assert.equal(lastWait().wait_while_paused, 'waiting_for_idle');
  a.agent_status = 'idle';
  await f.restart();
  assert.deepEqual(await f.runtime.deliver(p.process, input), {
    delivered: false,
    reason: 'busy',
  });
  assert.ok(!f.api.requests.some((r) => r.params.operation === 'agent.prompt'));
  await eventually(() => f.state.waits.has(log));
  const n = f.api.requests.length;
  f.state.pause(log, null);
  await eventually(() => f.state.waits.has(log) && !('wait_while_paused' in lastWait()));
  assert.equal(lastWait().after_seq, 0);
  assert.equal(
    f.api.requests.slice(n).some((r) => r.method === 'agent.events.info'),
    false,
  );
  assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: true });
  assert.deepEqual(f.state.inputs, ['example']);
  assert.equal(f.runtime.store.read().filter((e) => e.type === 'turn.started').length, 0);
});
test('takeover requires an actual null even when the reason changes', async (t) => {
  const f = await setup(t);
  const a = agent(1);
  f.state.agents.push(a);
  const p = await f.runtime.attach(await select(f.runtime, a.pane_id), 'op');
  f.state.pause(log, 'awaiting_metadata');
  assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: false, reason: 'busy' });
  assert.ok(!f.api.requests.some((r) => r.params.operation === 'agent.prompt'));
  f.state.pause(log, null);
  let race = true;
  f.state.before = (m, params) => {
    if (m === 'agent.control' && params.operation === 'agent.prompt' && race) {
      race = false;
      f.state.pause(log, 'waiting_for_idle');
    }
  };
  assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: false, reason: 'busy' });
  assert.equal(race, false);
  assert.deepEqual(f.state.inputs, []);
  f.state.pause(log, 'awaiting_metadata');
  assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: false, reason: 'busy' });
  assert.equal(f.api.requests.filter((r) => r.params.operation === 'agent.prompt').length, 1);
  f.state.pause(log, null);
  assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: true });
  assert.deepEqual(f.state.inputs, ['example']);
});
for (const reason of ['invalid_record', 'oversized_record', 'session_mismatch']) {
  test('sampled fault ' + reason + ' blocks only that process and wakes on a clean empty page', async (t) => {
    const f = await setup(t, true);
    const p = await f.runtime.start(f.spec, 'op');
    const healthy = await f.runtime.start(f.spec, 'other');
    await eventually(() => f.state.waits.size === 2);
    const n = f.api.requests.length;
    f.state.pause(log, reason);
    const last = () => f.api.requests.filter((r) => r.params.wait_ms && r.params.log_id === log).at(-1)!.params;
    await eventually(() => f.state.waits.has(log) && last().wait_while_paused === reason);
    assert.equal(last().after_seq, 0);
    await assert.rejects(f.runtime.deliver(p.process, input), { code: 'runtime_unreachable' });
    assert.deepEqual(await f.runtime.deliver(healthy.process, input), { delivered: true });
    f.state.pause(log, null);
    await eventually(() => f.state.waits.has(log) && !('wait_while_paused' in last()));
    assert.equal(last().after_seq, 0);
    assert.ok(!f.api.requests.slice(n).some((r) => r.method === 'agent.events.info'));
    assert.deepEqual(
      f.runtime.store
        .read()
        .filter((e) => e.type === 'journal')
        .map((e) => [e.status, e.reason]),
      [
        ['paused', reason],
        ['resumed', reason],
      ],
    );
    assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: true });
  });
}
test('sample changes while paused and events and gaps all wake the same cursor', async (t) => {
  const f = await setup(t, true);
  await f.runtime.start(f.spec, 'op');
  const waits = () => f.api.requests.filter((r) => r.params.wait_ms);
  await eventually(() => f.state.waits.has(log));
  f.state.pause(log, 'awaiting_records');
  await eventually(() => f.state.waits.has(log) && waits().at(-1)?.params.wait_while_paused === 'awaiting_records');
  f.state.pause(log, 'waiting_for_clean_turn');
  await eventually(
    () => f.state.waits.has(log) && waits().at(-1)?.params.wait_while_paused === 'waiting_for_clean_turn',
  );
  f.state.pages.set(log, [reply(1)]);
  await eventually(() => f.state.waits.has(log) && f.state.acks.get(log) === 1);
  assert.deepEqual(
    waits().map((r) => r.params.after_seq),
    [0, 0, 0, 1],
  );
  assert.equal(waits().at(-1)?.params.wait_while_paused, 'waiting_for_clean_turn');
  f.state.gap(log, 0);
  await eventually(() => f.runtime.store.get('operation', 'op')?.paused === 'journal_gap');
  assert.equal(f.runtime.store.read().filter((e) => e.type === 'reply').length, 1);
});
test('wait request arriving after recovery returns immediately without reading info', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  Object.assign(f.state.info.journal, { streams: [{ log_id: log, paused: 'invalid_record' }] });
  const params = {
    log_id: log,
    reader: f.runtime.store.stream,
    after_seq: 0,
    wait_ms: 25000,
    wait_while_paused: 'invalid_record',
  };
  const r = (await askHerdr(f.api.socket, { id: 'test', method: 'agent.events', params }, 1000)) as any;
  assert.equal(r.result.stream.paused, null);
  assert.deepEqual(r.result.stream.events, []);
});
test('takeover exit and gap cannot authorize a prompt', async (t) => {
  for (const gap of [true, false]) {
    const f = await setup(t);
    const a = agent(1);
    f.state.agents.push(a);
    const p = await f.runtime.attach(await select(f.runtime, a.pane_id), 'op');
    f.state.pause(log, null);
    if (gap) f.state.gap(log, 0);
    else f.state.pages.set(log, [fact(1, { type: 'exited', drain_complete: true })]);
    if (gap) await assert.rejects(f.runtime.deliver(p.process, input));
    else assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: false, reason: 'gone' });
    assert.ok(!f.api.requests.some((r) => r.params.operation === 'agent.prompt'));
  }
});

test('missing sampled status cannot release a takeover', async (t) => {
  const f = await setup(t);
  const a = agent(1);
  f.state.agents.push(a);
  const p = await f.runtime.attach(await select(f.runtime, a.pane_id), 'op');
  f.state.after = (m, r) => {
    if (m === 'agent.events') delete r.result.stream.paused;
  };
  await assert.rejects(f.runtime.deliver(p.process, input));
  assert.equal(f.runtime.store.get('operation', 'op')?.paused, 'invalid_event');
  assert.ok(!f.api.requests.some((r) => r.params.operation === 'agent.prompt'));
});
test('a working turn takes the next input at once after a paused page clears', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  await f.runtime.deliver(p.process, input);
  f.state.pause(log, 'awaiting_metadata');
  await assert.rejects(f.runtime.collect());
  f.state.pause(log, null);
  assert.deepEqual(await f.runtime.deliver(p.process, { id: 'next', text: 'next' }), { delivered: true });
  assert.deepEqual(f.state.inputs, ['example', 'next']);
});
test('a sampled pause cannot clear a prompt before its isolation boundary', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  await f.runtime.deliver(p.process, input);
  f.state.pause(log, 'waiting_for_clean_turn');
  await f.runtime.collect();
  f.state.pages.set(log, [fact(1, { type: 'turn.ended', reason: 'unconfirmed', evidence: 'isolated' })]);
  await f.runtime.collect();
  const rows = f.runtime.store.read().filter((e) => e.type === 'turn.ended');
  assert.deepEqual(
    rows.map((e) => e.deliveries),
    [['one']],
  );
});
test('a fault on the first page remains observable and resumes without a new process', async (t) => {
  const f = await setup(t, true);
  f.state.pause(log, 'invalid_record');
  const p = await f.runtime.start(f.spec, 'op');
  await eventually(() => f.state.waits.has(log));
  await f.restart();
  await eventually(() => f.state.waits.has(log));
  f.state.pause(log, 'oversized_record');
  await eventually(
    () => f.state.waits.has(log) && f.api.requests.at(-1)?.params.wait_while_paused === 'oversized_record',
  );
  f.state.pause(log, null);
  await eventually(() => f.runtime.store.read().some((e) => e.type === 'journal' && e.status === 'resumed'));
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.type === 'journal')
      .map((e) => [e.status, e.reason]),
    [
      ['paused', 'invalid_record'],
      ['paused', 'oversized_record'],
      ['resumed', 'oversized_record'],
    ],
  );
  assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: true });
});

test('sampled wait shares info status and wakes on timeout or reader loss', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  f.state.pause(log, 'awaiting_records');
  const call = async (method: string, params: object = {}) =>
    (await askHerdr(f.api.socket, { id: 'id', method, params }, 1500)) as any;
  const info = (await call('agent.events.info')).result.info;
  assert.equal(info.wait_while_paused, true);
  assert.equal(info.journal.streams[0].paused, 'awaiting_records');
  const params = {
    log_id: log,
    reader: f.runtime.store.stream,
    after_seq: 0,
    wait_ms: 100,
    wait_while_paused: 'awaiting_records',
  };
  const timed = call('agent.events', params);
  await eventually(() => f.state.waits.has(log));
  const page = (await timed).result.stream;
  assert.equal(page.through, 0);
  assert.equal(page.paused, 'awaiting_records');
  const waiting = call('agent.events', { ...params, wait_ms: 25000 });
  await eventually(() => f.state.waits.has(log));
  f.state.loseReader(log, params.reader);
  assert.equal((await waiting).error.code, 'unknown_reader');
});
test('an empty foreground sample supersedes a wait at the same cursor', async (t) => {
  const f = await setup(t, true);
  await f.runtime.start(f.spec, 'op');
  await eventually(() => f.state.waits.has(log));
  // The old wait and the foreground read use the same position. The
  // foreground read observes the fault first, before the waiter is notified.
  f.state.after = (m, r) => {
    if (m === 'agent.events') Object.assign(r.result.stream, { paused: 'invalid_record', recovery: 'new_binding' });
  };
  await assert.rejects(f.runtime.collect());
  f.state.after = () => undefined;
  f.state.waits.get(log)!();
  await eventually(() => f.runtime.store.read().some((e) => e.type === 'journal' && e.status === 'resumed'));
  assert.equal(f.runtime.store.get('operation', 'op')?.position, 0);
  assert.ok(f.api.requests.some((r) => r.params.wait_while_paused === 'invalid_record'));
});
test('a missing integration is unsupported and fails before launch', async (t) => {
  const f = await setup(t);
  f.state.after = (method, r) => {
    if (method === 'agent.events.info') delete r.result.info.integrations.codex;
  };
  await assert.rejects(f.runtime.start(f.spec, 'unsupported'), { code: 'kind_unsupported', message: /不支持.*codex/ });
  assert.deepEqual(f.state.agents, []);
});
test('a transport loss during an idle journal wait reports failure and recovery without another event', async (t) => {
  const status: (string | undefined)[] = [];
  const f = await setup(t, true, (e) => status.push(e));
  await f.runtime.start(f.spec, 'op');
  await eventually(() => f.state.waits.has(log));
  status.length = 0;
  f.state.before = () => null;
  f.state.waits.get(log)!();
  await eventually(() => status.some(Boolean));
  await assert.rejects(f.runtime.processes());
  assert.equal(status.length, 1);
  f.state.before = () => undefined;
  await f.runtime.processes();
  await eventually(() => status.length === 2);
  assert.equal(status[1], undefined);
});
for (const scenario of ['handoff', 'rollback', 'limit', 'missing tail']) {
  test('takeover reports potentially missing replies after ' + scenario, async (t) => {
    const f = await setup(t);
    const a = { ...agent(1), reply_seq: 2 };
    f.state.agents.push(a);
    const ref = await select(f.runtime, a.pane_id);
    if (scenario === 'handoff') f.state.info.server_instance = 'next';
    if (scenario === 'rollback') a.reply_seq = 0;
    if (scenario === 'limit' || scenario === 'missing tail') {
      a.reply_seq = 10;
      f.state.before = (m) =>
        m === 'agent.replies'
          ? {
              result: {
                type: 'agent_replies',
                agent: a,
                replies: Array.from({ length: scenario === 'limit' ? 8 : 3 }, (_, i) => ({
                  seq: i + 3,
                  text: 'reply',
                })),
              },
            }
          : undefined;
    }
    const attached = await f.runtime.attach(ref, 'op');
    assert.deepEqual(attached, { process: attached.process, repliesIncomplete: true });
    assert.deepEqual(await f.runtime.attach(ref, 'op'), attached);
  });
}

test('readerless close learns a late session before ack', async (t) => {
  const f = await setup(t);
  f.state.after = (m) => {
    if (m === 'agent.start_in_new_workspace') f.state.agents[0].agent_session.value = '';
    if (m === 'pane.close') f.state.pages.set(log, [readerlessExit('late')]);
  };
  const p = await f.runtime.start(f.spec, 'op');
  let atAck;
  f.state.before = (m) => {
    if (m === 'agent.ack') atAck = f.runtime.store.get('operation', 'op')?.binding;
  };
  await f.runtime.close(p.process);
  assert.partialDeepStrictEqual(atAck, { session: 'late' });
  assert.equal(f.state.acks.get(log), 1);
  await f.restart();
  assert.equal(f.runtime.store.get('operation', 'op')?.session, 'late');
  assert.deepEqual(
    f.runtime.store.read().map((e) => e.type),
    ['started', 'resume', 'journal', 'exited'],
  );
  f.state.after = () => undefined;
  const next = await f.runtime.start(f.spec, 'second');
  assert.notEqual(f.runtime.store.get('operation', 'second')?.log, log);
  assert.deepEqual(await f.runtime.deliver(next.process, input), { delivered: true });
});

test('cleanup expires after a second launch window', async (t) => {
  const f = await setup(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  f.state.before = (m) => (m === 'agent.start_in_new_workspace' ? null : undefined);
  await assert.rejects(f.runtime.start(f.spec, 'op'));
  f.state.before = () => undefined;
  const timeout = { code: 'start_failed', message: 'launch_timeout' };
  now += 90000;
  await assert.rejects(f.runtime.start(f.spec, 'op'), timeout);
  now += 89999;
  await f.restart();
  assert.equal(f.runtime.store.get('operation', 'op')?.state, 'cleanup');
  now++;
  await f.runtime.collect();
  const p = f.runtime.store.get('operation', 'op')!;
  assert.equal(p.state, 'failed');
  assert.equal(p.cleanupAbandonedAt, now);
  f.state.agents.push(agent(1, p.name));
  const n = f.api.requests.length;
  await f.restart();
  await f.runtime.collect();
  await assert.rejects(f.runtime.start(f.spec, 'op'), timeout);
  assert.deepEqual(f.api.requests.slice(n), []);
});

test('loading waits on first open', async (t) => {
  const f = await setup(t);
  f.state.initialized = false;
  let reads = 0;
  f.state.after = (m, r) => {
    if (m === 'agent.events.info' && f.state.initialized) r.result.info.journal.loading = ++reads <= 2;
  };
  await f.runtime.start(f.spec, 'op');
  assert.equal(reads, 3);
  const opens = f.api.requests.filter((r) => r.method === 'agent.events.open');
  assert.equal(new Set(opens.map((r) => r.params.instance)).size, 1);
  assert.equal(f.state.bindings.size, 1);
  for (const m of ['agent.start_in_new_workspace', 'agent.events'])
    assert.equal(f.api.requests.filter((r) => r.method === m).length, 1);
});
for (const key of [
  'control',
  'max_wait_ms',
  'wait_while_paused',
  'ack',
  'handoff',
  'durable_accept',
  'continuous_replay',
]) {
  test('admission ' + key, async (t) => {
    const f = await setup(t);
    Object.assign(f.state.info, { [key]: key === 'max_wait_ms' ? 24999 : undefined });
    assert.ok(assess(f.state.info).missing.includes(key));
    const expected = { code: 'kind_unsupported', message: new RegExp('Herdr.*版本.*' + key) };
    await assert.rejects(f.runtime.start(f.spec, 'op'), expected);
    const a = agent(1);
    f.state.agents.push(a);
    if (['control', 'max_wait_ms', 'wait_while_paused'].includes(key)) f.state.initialized = false;
    await assert.rejects(f.runtime.attach(a.pane_id, 'claim'), expected);
    assert.ok(f.api.requests.every((r) => r.method === 'agent.events.info'));
  });
}

test('observed external continuation input is not counted twice', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start({ ...f.spec, kind: 'claude' }, 'op');
  const [start, response, finish] = continuation('claude', 1, 'old', 'system', ['external']);
  f.state.pages.set(log, [start, response]);
  await f.runtime.collect();
  await f.restart();
  await f.runtime.deliver(p.process, input);
  f.state.pages.set(log, [start, response, finish]);
  await f.runtime.collect();
  f.state.pages.set(log, [start, response, finish, statusEnd('claude', 4, 'next', 'completed', 'status_idle')]);
  await f.runtime.collect();
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.type === 'turn.ended')
      .map((e) => e.deliveries),
    [[], ['one']],
  );
});

test('continuation counts toward the delivery limit', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start({ ...f.spec, kind: 'agy' }, 'op');
  const [start, response] = continuation('agy', 1, 'old', 'system', ['native']);
  f.state.pages.set(log, [start]);
  await f.runtime.deliver(p.process, input);
  f.state.pages.set(log, [start, response]);
  for (let i = 1; i < 64; i++)
    assert.deepEqual(await f.runtime.deliver(p.process, { ...input, id: String(i) }), {
      delivered: true,
    });
  assert.deepEqual(await f.runtime.deliver(p.process, { ...input, id: 'over' }), {
    delivered: false,
    reason: 'busy',
  });
  assert.equal(f.state.inputs.length, 64);
});
test('multibyte delivery limit', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  assert.deepEqual(await f.runtime.deliver(p.process, { ...input, id: '中'.repeat(90000) }), {
    delivered: false,
    reason: 'busy',
  });
  assert.deepEqual(f.state.inputs, []);
});
test('fault pages with replies notify only once', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  f.state.pause(log, 'invalid_record');
  await assert.rejects(f.runtime.collect());
  f.state.pages.set(log, [reply(1)]);
  await assert.rejects(f.runtime.collect());
  assert.equal(f.state.acks.get(log), 1);
  f.state.pause(log, null);
  await f.runtime.collect();
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.type === 'journal')
      .map((e) => e.status),
    ['paused', 'resumed'],
  );
});
test('handoff background reader backs off', async (t) => {
  const f = await setup(t, true);
  await f.runtime.start(f.spec, 'op');
  await eventually(() => f.state.waits.has(log));
  Object.assign(f.state.info.journal, { transfer: 'release_unconfirmed' });
  f.state.unverified.add(log);
  const n = f.api.requests.length;
  await f.restart();
  await delay(150);
  // Each is asked once, in no order: the reader and the look for panes that herdr restored, which is the snapshot and comes once for each
  // server of herdr that the runtime meets, run side by side.
  assert.deepEqual(
    f.api.requests
      .slice(n)
      .map((r) => r.method)
      .sort(),
    ['agent.events', 'agent.events.info', 'session.snapshot'],
  );
});
test('per log failures and raw isolation reasons', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  for (const reason of [
    'missing_block',
    'unknown_phase',
    'missing_identity',
    'awaiting_records',
    'awaiting_metadata',
  ]) {
    f.state.pause(log, reason);
    const read = async (method: string, params = {}) =>
      ((await askHerdr(f.api.socket, { id: 'test', method, params }, 1000)) as any).result;
    const page = await read('agent.events', { log_id: log, reader: f.runtime.store.stream, after_seq: 0 });
    assert.equal(page.stream.paused, reason);
    const { info } = await read('agent.events.info');
    const failed = !reason.startsWith('awaiting');
    assert.deepEqual(info.integrations.codex.failures, failed ? [{ log_id: log, reason }] : []);
    assert.deepEqual(info.integrations.agy.failures, []);
    assert.deepEqual(assess(info).kinds.codex, []);
  }
});
test('unique waiter per log', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  const wait = async (id: string) =>
    (await askHerdr(
      f.api.socket,
      {
        id,
        method: 'agent.events',
        params: { log_id: log, reader: f.runtime.store.stream, after_seq: 0, wait_ms: 300 },
      },
      1000,
    )) as any;
  const first = wait('first');
  await eventually(() => f.state.waits.has(log));
  const next = await wait('second');
  f.state.pause(log, 'missing_block');
  assert.equal((await first).result.stream.paused, 'missing_block');
  assert.equal(next.error.code, 'journal_busy');
});
test('idle sequence changes after a clean takeover sample', async (t) => {
  const f = await setup(t);
  const a = agent(1);
  f.state.agents.push(a);
  const p = await f.runtime.attach(await select(f.runtime, a.pane_id), 'op');
  f.state.pause(log, null);
  f.state.invalidateIdle(log);
  assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: false, reason: 'busy' });
  assert.deepEqual(f.state.inputs, []);
  assert.equal(f.api.requests.filter((r) => r.params.operation === 'agent.prompt').length, 1);
  f.state.pause(log, null);
  assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: true });
  assert.deepEqual(f.state.inputs, ['example']);
});

test('cancellation during admission loading prevents a late launch', async (t) => {
  const f = await setup(t);
  Object.assign(f.state.info.journal, { loading: true });
  const started = f.runtime.start(f.spec, 'op');
  await eventually(() => f.api.requests.some((r) => r.method === 'agent.events.info'));
  await f.runtime.cancel('op');
  Object.assign(f.state.info.journal, { loading: false });
  await assert.rejects(started, { code: 'start_failed' });
  assert.deepEqual(f.state.agents, []);
});
test('cleanup transport loss preserves timeout', async (t) => {
  const f = await setup(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  f.state.before = (m) => (m === 'agent.start_in_new_workspace' ? null : undefined);
  await assert.rejects(f.runtime.start(f.spec, 'op'));
  now += 90000;
  // The first snapshot says that the agent is not there, the second one is for the cleanup.
  let snapshots = 0;
  f.state.before = (m) => (m === 'session.snapshot' && ++snapshots > 1 ? null : undefined);
  await assert.rejects(f.runtime.start(f.spec, 'op'), { code: 'start_failed', message: 'launch_timeout' });
  assert.equal(f.runtime.store.get('operation', 'op')?.state, 'cleanup');
});

test('transient journal checking does not imply an outdated Herdr version', async (t) => {
  const f = await setup(t);
  f.state.initialized = false;
  f.state.after = (m, r) => {
    if (m === 'agent.events.info') r.result.info.journal.error = 'journal_checking';
  };
  await assert.rejects(f.runtime.start(f.spec, 'op'), { code: 'runtime_unreachable' });
  assert.deepEqual(f.state.agents, []);
  f.state.after = () => undefined;
  await f.runtime.start(f.spec, 'op');
  assert.equal(f.state.agents.length, 1);
});

test('takeover conflict after runtime.db loss preserves the old stream without retry', async (t) => {
  const f = await setup(t);
  const a = agent(1);
  f.state.agents.push(a);
  const ref = await select(f.runtime, a.pane_id);
  const original = await f.runtime.attach(ref, 'first');
  const reader = f.runtime.store.stream;
  await f.runtime.stop();
  // The owner has disabled remote answers while the CLI and its journal remain live.
  a.remote_answers = false;
  fs.renameSync(path.dirname(f.file), path.dirname(f.file) + '.lost');
  let fresh = await DurableRuntime.open(f.options, true);
  t.after(() => fresh.stop());
  assert.notEqual(fresh.store.stream, reader);
  const n = f.api.requests.length;
  const expected = { code: 'start_failed', message: /instance_conflict.*本机.*runtime\.db.*丢失/ };
  await assert.rejects(fresh.attach(ref, 'again'), expected);
  assert.equal(a.remote_answers, false);
  assert.equal(fresh.store.get('operation', 'again')?.state, 'failed');
  assert.deepEqual(fresh.store.read(), []);
  await fresh.stop();
  fresh = await DurableRuntime.open(f.options);
  await fresh.collect();
  await assert.rejects(fresh.attach(ref, 'again'), expected);
  const calls = f.api.requests.slice(n);
  const opens = calls.filter((r) => r.method === 'agent.events.open');
  assert.equal(opens.length, 1);
  assert.notEqual(opens[0].params.instance, original.process);
  assert.deepEqual(
    calls.filter((r) => r.method === 'agent.control').map((r) => [r.params.operation, r.params.params.enabled]),
    [
      ['pane.set_remote_answers', true],
      ['pane.set_remote_answers', false],
    ],
  );
  assert.deepEqual([...f.state.bindings.keys()], [original.process]);
  assert.equal(f.state.readers.size, 1);
  assert.deepEqual(f.state.closed, []);
  assert.deepEqual(f.state.inputs, []);
});

test('takeover conflict survives lost release reply', async (t) => {
  const f = await setup(t);
  const a = agent(1);
  f.state.agents.push(a);
  f.state.before = (m) =>
    m === 'agent.events.open' ? { error: { code: 'instance_conflict', message: 'rejected' } } : undefined;
  f.state.after = (m) => (m === 'pane.set_remote_answers' && !a.remote_answers ? null : undefined);
  const expected = { code: 'start_failed', message: /instance_conflict.*本机.*runtime\.db.*丢失/ };
  const ref = await select(f.runtime, a.pane_id);
  await assert.rejects(f.runtime.attach(ref, 'op'), expected);
  assert.equal(a.remote_answers, false);
  await f.restart();
  await assert.rejects(f.runtime.attach(ref, 'op'), expected);
  assert.equal(f.api.requests.filter((r) => r.method === 'agent.events.open').length, 1);
  assert.equal(f.runtime.store.get('operation', 'op')?.state, 'failed');
});

test('Herdr instance conflict only guards a live CLI with matching session', async (t) => {
  const f = await setup(t);
  const a = agent(1);
  f.state.agents.push(a);
  const open = async (instance: string) =>
    (await askHerdr(
      f.api.socket,
      {
        id: 'test',
        method: 'agent.events.open',
        params: {
          target: a.terminal_id,
          instance,
          reader: 'reader',
          start: 'takeover',
          session_id: a.agent_session.value,
        },
      },
      1000,
    )) as any;
  const stream = (await open('first')).result.stream;
  assert.equal((await open('first')).result.stream.log_id, stream.log_id);
  assert.equal((await open('duplicate')).error.code, 'instance_conflict');
  a.agent_session.value = 'next';
  const next = (await open('next')).result.stream;
  f.state.pages.set(next.log_id, [fact(1, { type: 'exited', drain_complete: true }, 'next')]);
  assert.ok((await open('after-exit')).result.stream);
  f.state.agents[0] = { ...agent(1), agent_session: { value: 'next' } };
  assert.ok((await open('new-process')).result.stream);
});

for (const reason of ['missing_block', 'unknown_phase', 'missing_identity']) {
  test('recovery category releases ' + reason, async (t) => {
    const f = await setup(t);
    const p = await f.runtime.start(f.spec, 'op');
    await f.runtime.deliver(p.process, input);
    f.state.pause(log, reason);
    f.state.pages.set(log, [fact(1, { type: 'turn.ended', reason: 'unconfirmed', evidence: 'isolated' })]);
    await f.runtime.collect();
    assert.deepEqual(await f.runtime.deliver(p.process, { id: 'two', text: 'go' }), { delivered: true });
    assert.deepEqual(
      f.runtime.store
        .read()
        .filter((e) => e.type === 'turn.ended')
        .map((e) => e.deliveries),
      [['one']],
    );
  });
}
test('unknown recovery waits once and recovers at the same pause', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  f.state.pause(log, 'missing_block');
  let recovery = 'future';
  f.state.after = (m, r) => {
    if (m === 'agent.events') r.result.stream.recovery = recovery;
  };
  for (let i = 0; i < 2; i++)
    await assert.rejects(f.runtime.deliver(p.process, input), { code: 'runtime_unreachable' });
  assert.equal(f.state.inputs.length, 0);
  recovery = 'next_turn';
  assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: true });
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.type === 'journal')
      .map((e) => e.status),
    ['paused', 'resumed'],
  );
});
test('continuity guard blocks one log during interrupted handoff', async (t) => {
  const f = await setup(t, true);
  const p = await f.runtime.start(f.spec, 'op');
  await f.runtime.start(f.spec, 'other');
  await eventually(() => f.state.waits.size === 2);
  Object.assign(f.state.info.journal, { transfer: 'handoff_interrupted' });
  f.state.info.server_instance = 'successor';
  let verified = false;
  f.state.after = (m, r) => {
    if (m === 'agent.events' && r.result.stream.log_id === log) r.result.stream.continuity_verified = verified;
  };
  f.state.pages.set(log, [reply(1)]);
  f.state.pages.set('log-term2', [fact(1, { type: 'reply', id: 'msg', phase: 'progress', text: 'kept' }, 'session-2')]);
  await f.restart();
  await assert.rejects(f.runtime.deliver(p.process, input));
  assert.equal(f.state.acks.get('log-term2'), 1);
  assert.equal(f.state.acks.get(log), undefined);
  await f.runtime.start(f.spec, 'new');
  verified = true;
  await f.runtime.collect();
  assert.equal(f.state.acks.get(log), 1);
  assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: true });
  assert.equal(f.runtime.store.read().filter((e) => e.type === 'reply').length, 2);
});
test('binding change exit drains previous replies through a paused gap exactly once', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  await f.runtime.deliver(p.process, input);
  f.state.agents[0].agent_session.value = 'new';
  f.state.pause(log, 'binding_changed');
  f.state.gap(log, 42);
  f.state.pages.set(log, [
    reply(1),
    fact(2, { type: 'exited', reason: 'binding_changed', gap_from_byte: 42, drain_complete: false }),
  ]);
  await f.runtime.collect();
  await f.restart();
  const rows = f.runtime.store.read();
  assert.deepEqual(
    rows
      .filter((e) => e.type === 'reply' || e.type === 'turn.ended' || e.type === 'exited')
      .map((e) => [e.type, e.deliveries]),
    [
      ['reply', ['one']],
      ['turn.ended', ['one']],
    ],
  );
  assert.ok(rows.some((e) => e.type === 'journal' && e.status === 'gap' && e.reason === 'binding_changed'));
  assert.equal(f.runtime.store.get('process', p.process)?.session, 'new');
  assert.equal(f.state.agents.length, 1);
  assert.deepEqual(
    f.api.requests.filter((r) => r.params.operation === 'pane.set_remote_answers').map((r) => r.params.params.enabled),
    [true, false, true],
  );
  assert.equal(f.state.acks.get(log), 2);
});
for (const kind of ['claude', 'agy'] as const)
  test('exit evidence settles before ' + kind + ' exit', async (t) => {
    const f = await setup(t);
    const p = await f.runtime.start({ ...f.spec, kind }, 'op');
    await f.runtime.deliver(p.process, input);
    f.state.pages.set(log, [statusEnd(kind, 1, 'done', 'completed', 'exit'), statusExit(kind, 2)]);
    await f.runtime.collect();
    assert.deepEqual(
      f.runtime.store
        .read()
        .slice(-2)
        .map((e) => [e.type, e.deliveries]),
      [
        ['turn.ended', ['one']],
        ['exited', undefined],
      ],
    );
  });
test('journal publication after first open waits for stream inventory', async (t) => {
  const f = await setup(t);
  f.state.initialized = false;
  let partial = true;
  f.state.after = (m, r) => {
    if (m === 'agent.events.info' && f.state.initialized && partial) {
      delete r.result.info.journal.streams;
      partial = false;
    }
  };
  await f.runtime.start(f.spec, 'op');
  assert.equal(f.state.agents.length, 1);
});

test('native prompt recovery attributes a lost response without typing twice', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');
  f.state.after = (m) => (m === 'agent.prompt' ? null : undefined);
  assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: false, reason: 'uncertain' });
  f.state.pages.set(log, [reply(1), end(2)]);
  await f.restart();
  assert.deepEqual(f.runtime.store.read().at(-1)?.deliveries, ['one']);
  assert.deepEqual(await f.runtime.deliver(p.process, input), { delivered: false, reason: 'uncertain' });
  assert.equal(f.state.inputs.length, 1);
});
test('handoff verification resumes an independent reader after backoff', async (t) => {
  const f = await setup(t, true);
  const p = await f.runtime.start(f.spec, 'op');
  await eventually(() => f.state.waits.has(log));
  f.state.unverified.add(log);
  Object.assign(f.state.info.journal, { transfer: 'release_unconfirmed' });
  f.state.info.server_instance = 'after';
  f.state.pages.set(log, [reply(1)]);
  await f.restart();
  assert.equal(f.state.acks.size, 0);
  assert.equal(f.runtime.store.get('process', p.process)?.unverified, true);
  f.state.unverified.clear();
  await delay(5100);
  await eventually(() => f.state.acks.get(log) === 1);
  assert.equal(f.runtime.store.read().filter((e) => e.type === 'reply').length, 1);
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.type === 'journal')
      .map((e) => e.status),
    ['paused', 'resumed'],
  );
});

test('an unverified stream still retries the final ack on a binding change', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'op');

  f.state.unverified.add(log);
  await assert.rejects(f.runtime.collect());
  assert.equal(f.runtime.store.get('process', p.process)?.unverified, true);
  let rejected = false;
  f.state.before = (m) => {
    if (m === 'agent.ack' && !rejected) {
      rejected = true;
      return null;
    }
  };
  f.state.pause(log, 'binding_changed');
  f.state.gap(log, 20);
  f.state.pages.set(log, [
    fact(1, {
      type: 'exited',
      turn_id: null,
      reason: 'binding_changed',
      drain_complete: false,
      inputs: [],
    }),
  ]);
  await f.runtime.collect().catch(() => {});
  assert.ok(rejected);
  assert.equal(f.runtime.store.get('process', p.process)?.unverified, undefined);
  await f.restart();
  assert.equal(f.state.acks.get(log), 1);
  assert.equal(f.runtime.store.read().filter((e) => e.type === 'exited').length, 0);
  assert.notEqual(f.runtime.store.get('process', p.process)?.log, log);
});

test('fixed integration limitations reject starts before launching', async (t) => {
  for (const kind of ['codex', 'agy', 'claude'] as const) {
    const f = await setup(t);
    Object.assign(f.state.info.integrations[kind], kind === 'codex' ? { ownership: false } : progress);
    await assert.rejects(f.runtime.start({ ...f.spec, kind }, 'op'), {
      code: 'kind_unsupported',
      message: kind === 'codex' ? /ownership/ : /complete/,
    });
    assert.equal(f.state.agents.length, 0);
  }
});

const lostHerdr = 'norn 客户端与 herdr 断开连接';
// herdr answers each of these itself, so its server is there: one of them is not an outage. Only when they go on for a minute and the server
// does not answer a ping either is the runtime out of reach, and the head waits until it answers again.
for (const code of ['server_unavailable', 'journal_failed', 'writer_lock_stalled', 'journal_checking']) {
  test(
    'global failures report the runtime unavailable only once they last and herdr stops answering ' + code,
    async (t) => {
      const status: (string | undefined)[] = [];
      const f = await setup(t, false, (e) => status.push(e));
      await f.runtime.start(f.spec, 'first');
      status.length = 0;
      let now = Date.now();
      t.mock.method(Date, 'now', () => now);
      f.state.before = (m) =>
        m === 'agent.events.info' ? { error: { code, message: 'unavailable' } } : m === 'ping' ? null : undefined;
      await assert.rejects(f.runtime.processes());
      assert.deepEqual(status, []);
      now += 61000;
      await assert.rejects(f.runtime.processes());
      assert.deepEqual(status, [lostHerdr]);
      const p = f.runtime.store.get('operation', 'first')!;
      f.runtime.store.tx(() => f.runtime.store.append(p, { type: 'reply', text: 'new' }));
      await assert.rejects(f.runtime.processes());
      assert.equal(status.length, 1);
      f.state.before = () => undefined;
      await f.runtime.processes();
      assert.deepEqual(status, [lostHerdr, undefined]);
    },
  );
}
test('a journal handoff of herdr suspends head publication at once until it is done', async (t) => {
  const status: (string | undefined)[] = [];
  const f = await setup(t, false, (e) => status.push(e));
  await f.runtime.start(f.spec, 'first');
  status.length = 0;
  Object.assign(f.state.info.journal, { transfer: 'in_progress' });
  await assert.rejects(f.runtime.processes());
  assert.deepEqual(status, [lostHerdr]);
  const p = f.runtime.store.get('operation', 'first')!;
  f.runtime.store.tx(() => f.runtime.store.append(p, { type: 'reply', text: 'new' }));
  await assert.rejects(f.runtime.processes());
  assert.equal(status.length, 1);
  Object.assign(f.state.info.journal, { transfer: 'verified' });
  await f.runtime.processes();
  assert.deepEqual(status, [lostHerdr, undefined]);
});
// 2026-12-23 a test run saturated the disk of a machine: herdr's journal reads took longer than the 5 seconds that herdr gives its own
// answers, and it answered them server_unavailable, while its server answered and the agents worked on. The runtime took each such answer
// for a lost connection, and the control plane told every topic of the machine that its runtime was unavailable. herdr that answers a ping
// is there, whatever it answers to the reads of its journal.
for (const code of ['server_unavailable', 'writer_lock_stalled', 'journal_checking'])
  test(
    'journal reads that herdr answers with ' +
      code +
      ' for minutes report nothing unavailable while its server answers a ping, and lose no events',
    async (t) => {
      const status: (string | undefined)[] = [];
      const f = await setup(t, false, (e) => status.push(e));
      await f.runtime.start(f.spec, 'op');
      status.length = 0;
      let now = Date.now();
      t.mock.method(Date, 'now', () => now);
      f.state.pages.set(log, [reply(1)]);
      f.state.before = (m) => (m === 'ping' ? undefined : { error: { code, message: 'journal unavailable' } });
      for (let minute = 0; minute < 5; minute++) {
        await assert.rejects(f.runtime.collect());
        now += 60000;
      }
      assert.ok(f.api.requests.some((r) => r.method === 'ping'));
      assert.deepEqual(status, []);
      f.state.before = () => undefined;
      await f.runtime.collect();
      assert.ok(f.runtime.store.read().some((e) => e.type === 'reply' && e.text === 'hello'));
      assert.ok(!status.some(Boolean));
    },
  );
test('herdr that answered with a failure of its own is asked again which server it is before its next journal page is taken', async (t) => {
  const f = await setup(t, true);
  await f.runtime.start(f.spec, 'op');
  await eventually(() => f.state.waits.has(log));
  const infos = () => f.api.requests.filter((r) => r.method === 'agent.events.info').length;
  f.state.before = (m) =>
    m === 'agent.events.info' ? { error: { code: 'server_unavailable', message: 'unavailable' } } : undefined;
  await assert.rejects(f.runtime.processes());
  f.state.before = () => undefined;
  const before = infos();
  f.state.waits.get(log)!();
  await eventually(() => infos() > before);
});
test('herdr that stops answering at all is reported unavailable at once', async (t) => {
  const status: (string | undefined)[] = [];
  const f = await setup(t, false, (e) => status.push(e));
  await f.runtime.start(f.spec, 'op');
  status.length = 0;
  await f.api.close();
  await assert.rejects(f.runtime.processes());
  assert.deepEqual(status, [lostHerdr]);
});
test('one failed journal cannot take a healthy stream offline', async (t) => {
  const status: (string | undefined)[] = [];
  const f = await setup(t, true, (e) => status.push(e));
  const p = await f.runtime.start(f.spec, 'one'),
    q = await f.runtime.start(f.spec, 'two');
  await eventually(() => f.state.waits.has(log));
  status.length = 0;
  f.state.before = (m, args) =>
    m === 'agent.events' && args.log_id === log
      ? { error: { code: 'journal_failed', message: 'unavailable' } }
      : undefined;
  f.state.waits.get(log)!();
  await eventually(() => status.length > 0);
  assert.ok(!status.some(Boolean));
  assert.ok(
    f.runtime.store
      .read()
      .some(
        (e) =>
          e.type === 'journal' && e.status === 'paused' && e.process === p.process && e.reason === 'journal_failed',
      ),
  );
  await f.runtime.processes();
  assert.deepEqual(await f.runtime.deliver(q.process, input), { delivered: true });
  assert.ok(!status.some(Boolean));
  f.state.before = () => undefined;
  await f.runtime.retry(p.process);
  assert.ok(
    f.runtime.store.read().some((e) => e.type === 'journal' && e.status === 'resumed' && e.process === p.process),
  );
});
for (const fault of ['missing', 'refused'])
  test('handoff before connect ' + fault + ' releases the prompt across restart', async (t) => {
    const f = await setup(t);
    const { process } = await f.runtime.start(f.spec, 'op');
    const socket = f.api.socket;
    f.state.after = (method) => {
      if (method === 'agent.events.open') {
        fs.renameSync(socket, socket + '.old');
        if (fault === 'refused') fs.writeFileSync(socket, '');
      }
    };
    try {
      await assert.rejects(f.runtime.deliver(process, input), { code: 'runtime_unreachable' });
    } finally {
      f.state.after = () => undefined;
      fs.renameSync(socket + '.old', socket);
    }
    assert.equal(f.runtime.store.db.prepare('select status from deliveries').get(), undefined);
    assert.equal(f.runtime.store.get('process', process)?.pending?.length, 0);
    await f.restart();
    assert.deepEqual(await f.runtime.deliver(process, input), { delivered: true });
    assert.equal(f.state.inputs.length, 1);
  });

for (const code of ['instance_conflict', 'binding_mismatch'])
  test('foreground reopen ' + code + ' resamples the original stream', async (t) => {
    const f = await setup(t);
    const { process } = await f.runtime.start(f.spec, 'op');
    f.state.before = (m) => {
      if (m === 'agent.events.open') {
        f.state.pause(log, 'agent_suspended');
        return { error: { code, message: 'rejected' } };
      }
    };
    await assert.rejects(f.runtime.deliver(process, input), { code: 'runtime_unreachable' });
    const saved = f.runtime.store.get('process', process);
    assert.equal(saved?.paused, undefined);
    assert.equal(saved?.recovery, 'retry');
    assert.equal(f.state.inputs.length, 0);
    f.state.before = () => undefined;
    f.state.pause(log, null);
    assert.deepEqual(await f.runtime.deliver(process, input), { delivered: true });
  });

test('foreground reopen observes new_binding without freezing the reader', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start(f.spec, 'op');
  f.state.before = (m) => {
    if (m === 'agent.events.open') {
      f.state.pause(log, 'source_changed');
      return { error: { code: 'instance_conflict', message: 'rejected' } };
    }
  };
  await assert.rejects(f.runtime.deliver(process, input), { code: 'runtime_unreachable' });
  assert.equal(f.runtime.store.get('process', process)?.recovery, 'new_binding');
  assert.equal(f.runtime.store.get('process', process)?.paused, undefined);
  assert.equal(f.state.inputs.length, 0);
});

test('foreground epoch advances only for the same identity and cannot regress', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start(f.spec, 'op');
  f.state.after = (m, r) => {
    if (m === 'agent.events.open') r.result.stream.binding.epoch++;
  };
  f.state.info.server_instance = 'new-server';
  await f.runtime.collect();
  assert.equal(Reflect.get(f.runtime.store.get('process', process)!.binding!, 'epoch'), 2);
  assert.deepEqual(await f.runtime.deliver(process, input), { delivered: true });
  f.state.after = () => undefined;
  await assert.rejects(f.runtime.deliver(process, { ...input, id: 'next' }), /binding_changed/);
  assert.equal(f.state.inputs.length, 1);
});

test('foreground return restores remote answers only after verified epoch advancement', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start(f.spec, 'op');
  const a = f.state.agents[0];
  a.remote_answers = false;
  f.state.after = (m, r) => {
    if (m === 'agent.events.open') r.result.stream.binding.epoch++;
  };
  assert.deepEqual(await f.runtime.deliver(process, input), { delivered: true });
  assert.equal(a.remote_answers, true);
  a.remote_answers = false;
  assert.deepEqual(await f.runtime.deliver(process, { ...input, id: 'later' }), {
    delivered: false,
    reason: 'gone',
  });
  assert.equal(a.remote_answers, false);
});
test('foreground return never reclaims another process with a higher epoch', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start(f.spec, 'op');
  const a = f.state.agents[0];
  a.remote_answers = false;
  f.state.after = (m, r) => {
    if (m === 'agent.events.open') {
      r.result.stream.binding.epoch++;
      r.result.stream.binding.pid++;
    }
  };
  await assert.rejects(f.runtime.deliver(process, input), /binding_changed/);
  assert.equal(a.remote_answers, false);
  assert.equal(f.state.inputs.length, 0);
});
test('foreground suspension during handoff keeps the original reader alive', async (t) => {
  const f = await setup(t, true);
  const { process } = await f.runtime.start(f.spec, 'op');
  for (let i = 0; i < 100 && !f.state.waits.size; i++) await delay(5);
  f.state.agents.pop();
  f.state.info.server_instance = 'b';
  f.state.pause(log, 'agent_suspended');
  await f.restart();
  for (let i = 0; i < 100 && !f.state.waits.size; i++) await delay(5);
  f.state.waits.get(log)!();
  for (let i = 0; i < 100 && !f.state.waits.size; i++) await delay(5);
  assert.equal(f.runtime.store.get('process', process)?.recovery, 'retry');
  assert.equal(f.runtime.store.get('process', process)?.ending, undefined);
});
test('foreground conflict before the next sample never authorizes a prompt', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start(f.spec, 'op');
  f.state.before = (m) =>
    m === 'agent.events.open' ? { error: { code: 'instance_conflict', message: 'rejected' } } : undefined;
  await assert.rejects(f.runtime.deliver(process, input), { code: 'runtime_unreachable' });
  assert.equal(f.runtime.store.get('process', process)?.paused, undefined);
  assert.equal(f.state.inputs.length, 0);
  f.state.before = () => undefined;
  assert.deepEqual(await f.runtime.deliver(process, input), { delivered: true });
});

test('detach commits the tail and outstanding inputs before closing exactly one instance', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start(f.spec, 'op');
  await f.runtime.deliver(process, input);
  await f.runtime.deliver(process, { ...input, id: 'two' });
  // The turn answered before two was typed, so two is still outstanding when the agent goes.
  const answered = reply(1);
  Object.assign(answered.event, { source_at_ms: 1 });
  f.state.pages.set(log, [answered, end(2)]);
  let atClose: unknown;
  f.state.after = (m) => {
    if (m === 'pane.set_remote_answers') f.state.pages.set(log, [...f.state.pages.get(log)!, reply(3, 'tail')]);
  };
  f.state.before = (m, params) => {
    if (m === 'agent.events.close')
      atClose = [
        params,
        f.state.acks.get(log),
        f.runtime.store.get('process', process)?.closePending,
        f.runtime.store.get('process', process)?.pending?.map((x) => x.input),
        f.runtime.store
          .read()
          .filter((e) => e.type === 'reply' || e.type === 'turn.ended' || e.type === 'exited')
          .map((e) => (e.type === 'reply' ? e.type : [e.type, e.reason, e.deliveries])),
      ];
  };
  await f.runtime.detach(process);
  assert.deepEqual(atClose, [
    { log_id: log, instance: process },
    3,
    'drain',
    ['two'],
    ['reply', ['turn.ended', 'completed', ['one']], 'reply'],
  ]);
  const last = f.runtime.store.read().at(-1);
  assert.ok(last?.type === 'exited' && last.reason === 'detached');
  assert.deepEqual(last.deliveries, ['two']);
  assert.equal(f.state.acks.get(log), 4);
  const a = f.state.agents[0];
  assert.equal(a.remote_answers, false);
  const next = await f.runtime.attach(await select(f.runtime, a.pane_id), 'new');
  assert.notEqual(next.process, process);
  assert.notEqual(f.runtime.store.get('process', next.process)?.log, log);
  await f.runtime.detach(process);
  await f.restart();
  assert.equal(a.remote_answers, true);
  assert.equal(f.runtime.store.read().filter((e) => e.type === 'exited').length, 1);
  assert.equal(f.api.requests.filter((r) => r.method === 'agent.events.close').length, 1);
});
for (const point of ['before', 'after'] as const)
  test('detach retries only the same close ' + point + ' a lost response', async (t) => {
    const f = await setup(t);
    const { process } = await f.runtime.start(f.spec, 'op');
    await f.runtime.deliver(process, input);
    f.state[point] = (m) => (m === 'agent.events.close' ? null : undefined);
    await assert.rejects(f.runtime.detach(process), { code: 'runtime_unreachable', message: /agent.events.close/ });
    assert.equal(
      f.runtime.store.read().some((e) => e.type === 'exited'),
      false,
    );
    assert.equal(f.runtime.store.get('process', process)?.closePending, 'drain');
    f.state[point] = () => undefined;
    if (point === 'before') await f.restart();
    else {
      f.state.agents[0].remote_answers = true;
      await f.runtime.detach(process);
      assert.equal(f.state.agents[0].remote_answers, true);
      f.state.agents[0].remote_answers = false;
    }
    const attempts = () => f.api.requests.filter((r) => r.method === 'agent.events.close').map((r) => r.params);
    assert.deepEqual(attempts(), Array(2).fill({ log_id: log, instance: process }));
    await f.runtime.attach(await select(f.runtime, 'w1:p1'), 'again');
    await f.restart();
    await f.runtime.detach(process);
    assert.equal(attempts().length, 2);
    assert.equal(f.state.agents[0].remote_answers, true);
    assert.equal(f.state.pages.get(log)?.filter((r) => r.event.type === 'exited').length, 1);
    assert.deepEqual(
      f.runtime.store
        .read()
        .filter((e) => e.type === 'exited')
        .map((e) => [e.reason, e.deliveries]),
      [['detached', ['one']]],
    );
  });
test('detach cannot close past a transient read failure', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start(f.spec, 'op');
  f.state.pages.set(log, [reply(1)]);
  f.state.before = (m) => (m === 'agent.events' ? null : undefined);
  await assert.rejects(f.runtime.detach(process), { code: 'runtime_unreachable' });
  assert.equal(f.state.agents[0].remote_answers, true);
  assert.equal(
    f.api.requests.some((r) => r.method === 'agent.events.close'),
    false,
  );
  f.state.before = () => undefined;
  await f.runtime.detach(process);
  assert.deepEqual(
    f.runtime.store
      .read()
      .slice(-3)
      .map((e) => e.type),
    ['reply', 'journal', 'exited'],
  );
});
for (const field of ['log_id', 'instance', 'closed', 'unknown_log', 'instance_mismatch'])
  test('detach rejects invalid close ' + field, async (t) => {
    const f = await setup(t);
    const { process } = await f.runtime.start(f.spec, 'op');
    f.state.after = (m, r) => {
      if (m !== 'agent.events.close') return;
      if (field === 'unknown_log' || field === 'instance_mismatch')
        return { error: { code: field, message: 'rejected' } };
      r.result.stream[field] = field === 'closed' ? 1 : 'other';
    };
    await assert.rejects(f.runtime.detach(process), {
      code: 'runtime_unreachable',
      message: new RegExp(field.includes('_') && field !== 'log_id' ? field : 'agent.events.close'),
    });
    f.state.after = () => undefined;
    await f.runtime.detach(process);
    assert.equal(f.api.requests.filter((r) => r.method === 'agent.events.close').length, 2);
  });
test('detach peer close is conditional, replayable and distinct from agent death', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start(f.spec, 'op');
  const close = async (log_id: string, instance: string) =>
    (await askHerdr(
      f.api.socket,
      { id: 'x', method: 'agent.events.close', params: { log_id, instance } },
      1000,
    )) as any;
  f.state.pages.set(log, [reply(1)]);
  await f.runtime.collect();
  assert.equal((await close('absent', process)).error.code, 'unknown_log');
  assert.equal((await close(log, 'other')).error.code, 'instance_mismatch');
  assert.equal(f.state.pages.get(log)?.length, 1);
  const result = await close(log, process);
  assert.deepEqual(result.result.stream, { log_id: log, instance: process, closed: true });
  assert.deepEqual(await close(log, process), result);
  assert.equal(f.state.pages.get(log)?.length, 2);
  assert.equal(f.state.acks.get(log), 1);
  assert.equal(f.state.pages.get(log)?.[1].event.drain_complete, false);
  assert.equal(typeof f.state.pages.get(log)?.[1].event.gap_from_byte, 'number');
  await f.runtime.collect();
  assert.equal(f.state.acks.get(log), 2);
  const last = f.runtime.store.read().at(-1);
  assert.ok(last?.type === 'exited' && last.reason === 'detached');
});
test('not_sampled waits for recovery; permanent source fault permits a fresh instance', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start(f.spec, 'op');
  f.state.pause(log, 'not_sampled');
  await assert.rejects(f.runtime.deliver(process, input), { code: 'runtime_unreachable' });
  assert.equal(f.runtime.store.get('process', process)?.recovery, 'retry');
  f.state.pause(log, null);
  assert.deepEqual(await f.runtime.deliver(process, input), { delivered: true });
  const open = async () =>
    (await askHerdr(
      f.api.socket,
      {
        id: 'x',
        method: 'agent.events.open',
        params: { target: 'term1', reader: 'reader', instance: 'replacement', start: 'process' },
      },
      1000,
    )) as any;
  f.state.pause(log, 'agent_suspended');
  assert.equal((await open()).error.code, 'instance_conflict');
  f.state.pause(log, 'source_changed');
  assert.notEqual((await open()).result.stream.log_id, log);
});
test('detach drains verified Codex progress flushed only by close before settling', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start(f.spec, 'op');
  await f.runtime.deliver(process, input);
  f.state.before = (m) => {
    if (m === 'agent.events.close') f.state.pages.set(log, [reply(1)]);
  };
  await f.runtime.detach(process);
  assert.deepEqual(
    f.runtime.store
      .read()
      .slice(-3)
      .map((e) => e.type),
    ['reply', 'journal', 'exited'],
  );
  assert.equal(f.state.acks.get(log), 2);
});
test('detach final ack loss retries only the cursor', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start(f.spec, 'op');
  f.state.after = (m) => (m === 'agent.ack' ? null : undefined);
  await assert.rejects(f.runtime.detach(process), { code: 'runtime_unreachable' });
  f.state.after = () => undefined;
  await f.runtime.detach(process);
  assert.equal(f.api.requests.filter((r) => r.method === 'agent.events.close').length, 1);
  assert.equal(f.api.requests.filter((r) => r.method === 'agent.ack').length, 2);
  assert.equal(f.runtime.store.read().filter((e) => e.type === 'exited').length, 1);
});
test('detach during suspension closes the exact log even without a visible agent', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start(f.spec, 'op');
  f.state.pause(log, 'agent_suspended');
  f.state.agents.pop();
  await f.runtime.detach(process);
  assert.equal(f.runtime.store.get('process', process)?.state, 'exited');
  assert.equal(f.state.acks.get(log), 1);
  assert.equal(f.state.closed.length, 0);
});
test('detach marks its intentional gap and never repeats terminal operations after restart', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start(f.spec, 'op');
  let closing = false;
  f.state.before = (m) => {
    if (m === 'agent.events.close') closing = true;
    if (m === 'agent.events' && closing) return null;
  };
  await assert.rejects(f.runtime.detach(process), { code: 'runtime_unreachable' });
  const a = f.state.agents[0];
  a.remote_answers = true;
  f.state.before = () => undefined;
  await f.restart();
  assert.equal(a.remote_answers, true);
  const last = f.runtime.store.read().slice(-2);
  assert.ok(last[0].type === 'journal' && last[0].status === 'gap' && last[0].reason === 'detached');
  assert.ok(last[1].type === 'exited' && last[1].reason === 'detached');
});
test('detach cannot report success without the terminal record', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start(f.spec, 'op');
  f.state.before = (m) =>
    m === 'agent.events.close'
      ? { result: { type: 'agent_events', stream: { log_id: log, instance: process, closed: true } } }
      : undefined;
  await assert.rejects(f.runtime.detach(process), /pending exit/);
  f.state.before = () => undefined;
  await f.runtime.detach(process);
  assert.equal(f.state.acks.get(log), 1);
});
test('detach rejects an unverified tail before releasing ownership', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start(f.spec, 'op');
  f.state.unverified.add(log);
  await assert.rejects(f.runtime.detach(process), /continuity_unverified/);
  assert.equal(f.state.agents[0].remote_answers, true);
  f.state.unverified.clear();
  f.state.after = (m) => {
    if (m === 'pane.set_remote_answers') f.state.unverified.add(log);
  };
  await assert.rejects(f.runtime.detach(process), /continuity_unverified/);
  assert.equal(f.api.requests.filter((r) => r.method === 'agent.events.close').length, 0);
  f.state.unverified.clear();
  await f.runtime.detach(process);
  assert.equal(f.state.acks.get(log), 1);
});
test('detach recovers a paused close without advancing a broken cursor', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start(f.spec, 'op');
  f.state.before = (m) =>
    m === 'agent.events' ? { error: { code: 'cursor_expired', message: 'rejected' } } : undefined;
  await assert.rejects(f.runtime.collect());
  f.state.before = (m) => (m === 'agent.events.close' ? null : undefined);
  await assert.rejects(f.runtime.detach(process));
  f.state.before = () => undefined;
  await f.restart();
  const last = f.runtime.store.read().at(-1);
  assert.ok(last?.type === 'exited' && last.reason === 'detached');
  assert.equal(f.state.acks.size, 0);
});

for (const kind of ['claude', 'codex', 'agy'] as const)
  test(kind + ' replies carry the input of their turn from the first, across restart and a lost ack', async (t) => {
    const f = await setup(t);
    const p = await f.runtime.start({ ...f.spec, kind }, 'op');
    await f.runtime.deliver(p.process, input);
    const segment = (seq: number) =>
      kind === 'codex'
        ? reply(seq, String(seq))
        : statusFact(kind, seq, 'native', {
            type: 'reply',
            phase: 'progress',
            id: String(seq),
            text: 'hello',
            inputs: ['native'],
          });
    const pages = [segment(1)];
    f.state.pages.set(log, pages);
    await f.runtime.collect();
    await f.restart();
    pages.push(segment(2));
    await f.runtime.collect();
    const finish = kind === 'codex' ? end(4) : statusEnd(kind, 4, 'native', 'completed', 'status_idle');
    const last = segment(3);
    Object.assign(finish.event, { final: last.source_id });
    f.state.pages.set(log, [...pages, last, finish]);
    f.state.before = (m) => (m === 'agent.ack' ? null : undefined);
    await assert.rejects(f.runtime.collect());
    f.state.before = () => undefined;
    await f.restart();
    assert.deepEqual(
      f.runtime.store
        .read()
        .filter((e) => e.type === 'reply' || e.type === 'turn.ended')
        .map((e) => [e.type, e.deliveries]),
      [
        ['reply', ['one']],
        ['reply', ['one']],
        ['reply', ['one']],
        ['turn.ended', ['one']],
      ],
    );
  });

test('agy background_stop ends a turn with its input before a continuation', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start({ ...f.spec, kind: 'agy' }, 'op');
  await f.runtime.deliver(p.process, input);
  const first = statusFact('agy', 1, 'old', {
    type: 'reply',
    phase: 'progress',
    id: 'a',
    text: 'text',
    inputs: ['old'],
  });
  f.state.pages.set(log, [first]);
  await f.runtime.collect();
  const last = statusEnd('agy', 2, 'old', 'completed', 'background_stop', true);
  Object.assign(last.event, { final: first.source_id });
  f.state.pages.set(log, [first, last, ...continuation('agy', 3, 'old', 'system')]);
  await f.runtime.collect();
  assert.deepEqual(
    f.runtime.store
      .read()
      .slice(-5)
      .map((e) => [e.type, e.deliveries]),
    [
      ['reply', ['one']],
      ['turn.ended', ['one']],
      ['turn.started', []],
      ['reply', []],
      ['turn.ended', []],
    ],
  );
});

for (const kind of ['claude', 'agy'] as const)
  test(
    'first journal advertises a provisional start for ' + kind + ' and verifies settlement after opening',
    async (t) => {
      const f = await setup(t);
      f.state.initialized = false;
      const integration = f.state.info.integrations[kind];
      const complete = { ...integration };
      Object.assign(integration, progress);
      await f.runtime.processes();
      assert.equal(f.runtime.unavailable[kind], undefined);
      f.state.before = (method) => {
        if (method === 'agent.events.open') f.state.info.integrations[kind] = complete;
      };
      await f.runtime.start({ ...f.spec, kind }, 'first');
      assert.equal(f.state.initialized, true);
      assert.equal(f.runtime.unavailable[kind], undefined);
    },
  );

test('a temporary stream retry is not a permanent failure or a fabricated resume', async (t) => {
  const f = await setup(t);
  const p = await f.runtime.start(f.spec, 'one');
  f.state.pause(log, 'writer_conflict');
  await f.runtime.retry(p.process);
  await f.runtime.retry(p.process);
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.type === 'journal')
      .map((e) => [e.status, e.recovery]),
    [['paused', 'retry']],
  );
  f.state.pause(log, null);
  await f.runtime.retry(p.process);
  await f.runtime.retry(p.process);
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.type === 'journal')
      .map((e) => e.status),
    ['paused', 'resumed'],
  );
});

// Silence during a long read counts from the start of the read, before its transport timeout: a server that hangs is found once it has been
// silent for a minute and does not answer a ping, and silence for less is no outage.
test('herdr that goes silent during a long read is reported once it stayed silent for a minute and does not answer a ping', async (t) => {
  const alerts: string[] = [];
  const f = await setup(t, true, (error) => {
    if (error) alerts.push(error);
  });
  await f.runtime.start(f.spec, 'op');
  await eventually(() => f.state.waits.has(log));
  const schedule = globalThis.setTimeout;
  let fire: (() => void) | undefined;
  t.mock.method(globalThis, 'setTimeout', (cb: () => void, ms: number, ...args: unknown[]) => {
    if (ms === 30000) fire = cb;
    return Reflect.apply(schedule, globalThis, [cb, ms, ...args]);
  });
  f.state.waits.get(log)!();
  await eventually(() => f.state.waits.has(log));
  assert.ok(fire);
  fire();
  assert.deepEqual(alerts, []);
  const now = Date.now() + 61000;
  t.mock.method(Date, 'now', () => now);
  f.state.before = (m) => (m === 'ping' ? null : undefined);
  fire();
  await eventually(() => alerts.length > 0);
  assert.deepEqual(alerts, ['norn 客户端与 herdr 断开连接']);
});

for (const gap of [false, true])
  test('new binding persists and releases the old stream before reopening ' + gap, async (t) => {
    const f = await setup(t);
    const { process } = await f.runtime.start(f.spec, 'op');
    await f.runtime.deliver(process, input);
    f.state.pause(log, 'invalid_record');
    if (gap) f.state.gap(log, 32);
    await f.runtime.collect().catch(() => {});
    assert.equal(f.runtime.store.get('process', process)?.recovery, 'new_binding');
    let lost = true;
    f.state.after = (method, res) => {
      if (method === 'agent.events.open' && lost) {
        lost = false;
        return null;
      }
    };
    await assert.rejects(f.runtime.retry(process));
    await f.restart();
    await f.runtime.retry(process);
    const p = f.runtime.store.get('process', process)!;
    assert.notEqual(p.log, log);
    const attempts = f.api.requests.filter((r) => r.method === 'agent.events.open' && r.params.instance !== process);
    assert.ok(attempts.length >= 2);
    assert.equal(new Set(attempts.map((r) => r.params.instance)).size, 1);
    assert.equal(attempts[0].params.start, 'process');
    assert.equal(attempts[0].params.session_id, 'session-1');
    assert.ok(f.api.requests.findIndex((r) => r.method === 'agent.events.close') < f.api.requests.indexOf(attempts[0]));
    assert.equal(f.runtime.store.read().filter((r) => r.type === 'journal' && r.status === 'gap').length, 1);
    assert.deepEqual(
      f.runtime.store
        .read()
        .filter((e) => e.type === 'turn.ended')
        .map((e) => [e.reason, e.deliveries]),
      [['unconfirmed', ['one']]],
    );
    assert.deepEqual(await f.runtime.deliver(process, { ...input, id: 'next' }), { delivered: true });
    await f.runtime.detach(process);
    assert.equal(
      f.api.requests.filter((r) => r.method === 'agent.events.close').at(-1)?.params.instance,
      attempts[0].params.instance,
    );
  });
test('permanent replacement rejection stops reopening but observes disappearance', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start(f.spec, 'op');
  await f.runtime.deliver(process, input);
  f.state.pause(log, 'file_truncated');
  await f.runtime.collect().catch(() => {});
  f.state.before = (m) => (m === 'agent.events.open' ? { error: { code: 'history_conflict' } } : undefined);
  await assert.rejects(f.runtime.retry(process));
  await assert.rejects(f.runtime.retry(process));
  assert.equal(f.api.requests.filter((r) => r.method === 'agent.events.close').length, 1);
  assert.equal(f.state.agents[0].remote_answers, false);
  assert.equal(f.runtime.store.read().filter((e) => e.type === 'journal' && e.reason === 'history_conflict').length, 1);
  f.state.agents.length = 0;
  await f.runtime.retry(process);
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.type === 'exited')
      .map((e) => e.deliveries),
    [['one']],
  );
});
test('server_unavailable releases the reservation for the same delivery after restart', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start(f.spec, 'op');
  f.state.before = (m) =>
    m === 'agent.prompt' ? { error: { code: 'server_unavailable', message: 'server is shutting down' } } : undefined;
  await assert.rejects(f.runtime.deliver(process, input), { code: 'runtime_unreachable' });
  assert.equal(f.runtime.store.db.prepare('select 1 from deliveries').get(), undefined);
  f.state.before = () => undefined;
  await f.restart();
  assert.deepEqual(await f.runtime.deliver(process, input), { delivered: true });
  assert.deepEqual(f.state.inputs, [input.text]);
});
test('without root turn starts a command settles immediately without taking a later reply', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start(f.spec, 'op');
  const cmd = { id: 'slash', text: '/help' };
  await f.runtime.deliver(process, cmd);
  assert.equal(f.runtime.store.get('process', process)?.pending?.length, 0);
  await f.restart();
  await f.runtime.deliver(process, cmd);
  assert.deepEqual(await f.runtime.deliver(process, input), { delivered: true });
  f.state.pages.set(log, [reply(1), end(2)]);
  await f.runtime.collect();
  const rows = f.runtime.store.read();
  assert.deepEqual(
    rows.filter((r) => r.type === 'turn.ended').map((r) => [r.evidence, r.reason, r.deliveries]),
    [
      ['command', 'unconfirmed', ['slash']],
      ['task_complete', 'completed', ['one']],
    ],
  );
  assert.deepEqual(rows.find((r) => r.type === 'reply')?.deliveries, ['one']);
  assert.deepEqual(f.state.inputs, [cmd.text, input.text]);
});
for (const mode of ['isolated', 'unknown', 'unmatched'])
  test('unmatched reservation eventually settles once after quiet samples ' + mode, async (t) => {
    const f = await setup(t);
    const { process } = await f.runtime.start(f.spec, 'op');
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    if (mode === 'unknown') f.state.after = (m) => (m === 'agent.prompt' ? null : undefined);
    await f.runtime.deliver(process, input).catch(() => {});
    f.state.after = () => undefined;
    if (mode === 'isolated') {
      f.state.pause(log, 'waiting_for_clean_turn');
      f.state.pages.set(log, [
        fact(1, { type: 'turn.ended', reason: 'unconfirmed', evidence: 'isolated', inputs: [] }),
      ]);
    }
    await f.runtime.collect();
    await f.restart();
    now += 29999;
    await f.runtime.collect();
    // An input typed meanwhile goes at once and starts the quiet window again. No turn takes it either, so it settles too.
    const next = { ...input, id: 'next' };
    assert.deepEqual(await f.runtime.deliver(process, next), { delivered: true });
    await f.runtime.collect();
    now += 30000;
    await f.runtime.collect();
    assert.deepEqual(f.runtime.store.get('process', process)?.pending, []);
    await f.restart();
    await f.runtime.deliver(process, input).catch(() => {});
    assert.deepEqual(f.state.inputs, [input.text, input.text]);
    for (const id of ['one', 'next'])
      assert.deepEqual(
        f.runtime.store
          .read()
          .filter((r) => r.type === 'turn.ended' && r.deliveries?.includes(id))
          .map((r) => r.type === 'turn.ended' && r.reason),
        ['unconfirmed'],
      );
  });

// herdr lists per agent kind the journal events a reader can ask for when it opens a journal (agent.events.info).
function advertise(f: Awaited<ReturnType<typeof setup>>, kind: 'claude' | 'agy', features: string[]) {
  Object.assign(f.state.info.integrations[kind], { features });
}
function opens(f: Awaited<ReturnType<typeof setup>>) {
  return f.api.requests.filter((r) => r.method === 'agent.events.open').map((r) => r.params);
}

// Bridge starts its agents in hidden workspaces that nobody looks at. Once such an agent has finished a turn, herdr reports it
// as done (idle, not yet seen) rather than idle. On 2026-12-22 Esc pressed in such a pane ate the Enter of a typed prompt: the
// prompt sat in the composer, no turn started, and its session held every later input for an hour. done counts as idle only
// while the journal reports each root turn as it starts.
async function finishedHiddenPane(t: test.TestContext) {
  const f = await setup(t);
  advertise(f, 'claude', ['turn_started']);
  const { process } = await f.runtime.start({ ...f.spec, kind: 'claude' }, 'op');
  f.state.agents[0].agent_status = 'done';
  const clock = { now: Date.now() };
  t.mock.method(Date, 'now', () => clock.now);
  return { f, process, clock };
}
function turnEnds(f: Awaited<ReturnType<typeof setup>>) {
  return f.runtime.store.read().flatMap((e) => (e.type === 'turn.ended' ? [[e.reason, e.evidence, e.deliveries]] : []));
}
test('a prompt typed into a finished hidden pane that never starts a turn settles once after the quiet window', async (t) => {
  const { f, process, clock } = await finishedHiddenPane(t);
  assert.deepEqual(await f.runtime.deliver(process, input), { delivered: true });
  await f.runtime.collect();
  await f.restart();
  clock.now += 29999;
  await f.runtime.collect();
  // An input typed meanwhile goes at once and starts the quiet window again. No turn takes it either, so both settle together.
  const next = { id: 'next', text: 'another' };
  assert.deepEqual(await f.runtime.deliver(process, next), { delivered: true });
  await f.runtime.collect();
  clock.now += 30000;
  await f.runtime.collect();
  assert.deepEqual(turnEnds(f), [['unconfirmed', 'unmatched', ['one', 'next']]]);
  assert.deepEqual(f.state.inputs, [input.text, next.text]);
});
test('a prompt whose turn starts inside the quiet window settles only with that turn', async (t) => {
  const { f, process, clock } = await finishedHiddenPane(t);
  await f.runtime.deliver(process, input);
  await f.runtime.collect();
  clock.now += 29999;
  f.state.pages.set(log, [statusEnd('claude', 1, 'slow', 'completed', 'status_idle')]);
  await f.runtime.collect();
  clock.now += 60000;
  await f.runtime.collect();
  assert.deepEqual(turnEnds(f), [['completed', 'status_idle', ['one']]]);
});
test('a turn that starts after the quiet window settled its prompt is neither attributed nor typed again', async (t) => {
  const { f, process, clock } = await finishedHiddenPane(t);
  await f.runtime.deliver(process, input);
  await f.runtime.collect();
  clock.now += 30000;
  await f.runtime.collect();
  f.state.pages.set(log, [statusEnd('claude', 1, 'late', 'completed', 'status_idle')]);
  await f.runtime.collect();
  assert.deepEqual(turnEnds(f), [
    ['unconfirmed', 'unmatched', ['one']],
    ['completed', 'status_idle', []],
  ]);
  assert.deepEqual(await f.runtime.deliver(process, input), { delivered: true });
  assert.deepEqual(f.state.inputs, [input.text]);
});
// Lets the sessions take what the runtime committed and act on it.
async function taken(sessions: Sessions) {
  for (let i = 0; i < 10; i++) {
    await delay(5);
    await sessions.settled();
  }
}
for (const draft of [false, true])
  test(
    'a session whose typed prompt never starts a turn tells the consumers once and goes on' +
      (draft ? ' once the draft left in the terminal is gone' : ''),
    async (t) => {
      const f = await setup(t);
      const clock = { now: Date.now() };
      t.mock.method(Date, 'now', () => clock.now);
      const sessions = new Sessions({ database: ':memory:', runtime: () => f.runtime, now: () => clock.now });
      sessions.start();
      t.after(() => sessions.stop());
      advertise(f, 'claude', ['turn_started']);
      const start = { ...f.spec, kind: 'claude' as const };
      const { session } = await sessions.open({ title: 'coordinator', agent: { machine: 'm', start } });
      const told: SessionEvent[] = [];
      sessions.consume('asker', (e) => {
        told.push(e);
      });
      f.state.agents[0].agent_status = 'done';
      const asker = { replyTo: { external: 'asker' } };
      await sessions.send(session, { id: 'a', text: 'first' }, asker);
      await taken(sessions);
      // The Enter of the first prompt never took effect. While its text stays in the composer, herdr refuses the next prompt;
      // otherwise the next prompt goes at once.
      if (draft) f.state.reservation = 'agent_busy';
      await sessions.send(session, { id: 'b', text: 'second' }, asker);
      await taken(sessions);
      assert.deepEqual(f.state.inputs, draft ? ['first'] : ['first', 'second']);
      await f.runtime.collect();
      clock.now += 30000;
      await f.runtime.collect();
      await taken(sessions);
      if (draft) {
        assert.deepEqual(f.state.inputs, ['first']);
        clock.now += 30000;
        await sessions.tick();
        await taken(sessions);
        f.state.reservation = undefined;
        await sessions.tick();
        await taken(sessions);
      }
      assert.deepEqual(f.state.inputs, ['first', 'second']);
      // Without a draft the second prompt went at once, and no turn took it either: the quiet window settles both together. With
      // a draft it went only once the draft was gone, and waits for its own turn.
      const state = await sessions.get(session);
      assert.deepEqual([state.current, state.queued], [draft ? ['b'] : [], []]);
      assert.deepEqual(
        told.map((e) => [e.type, e.type === 'turn.ended' ? e.reason : e.type === 'stuck' && e.journalReason, e.for]),
        draft
          ? [
              ['turn.ended', 'unconfirmed', ['a']],
              ['stuck', 'agent_busy', ['b']],
            ]
          : [['turn.ended', 'unconfirmed', ['a', 'b']]],
      );
    },
  );
// Without root turn.started records, the first journal record of a Claude or agy turn is its first text, which can come long
// after the agent began working: on 2026-12-22 an agy journal showed nothing for 85 s while herdr reported the agent done, and
// the quiet window settled the prompt it was working on as unconfirmed.
test('without native turn starts a done agent keeps its unclaimed prompt past the quiet window, an idle one settles it', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start({ ...f.spec, kind: 'agy' }, 'op');
  f.state.agents[0].agent_status = 'done';
  const clock = { now: Date.now() };
  t.mock.method(Date, 'now', () => clock.now);
  await f.runtime.deliver(process, input);
  await f.runtime.collect();
  clock.now += 30000;
  await f.runtime.collect();
  clock.now += 60000;
  await f.runtime.collect();
  assert.deepEqual(turnEnds(f), []);
  assert.deepEqual(await f.runtime.deliver(process, { id: 'next', text: '/another' }), {
    delivered: false,
    reason: 'busy',
  });
  f.state.agents[0].agent_status = 'idle';
  await f.runtime.collect();
  clock.now += 30000;
  await f.runtime.collect();
  assert.deepEqual(turnEnds(f), [['unconfirmed', 'unmatched', ['one']]]);
});

// Since 2026-12-22 herdr can publish the root turn.started of a Claude or agy turn as soon as the transcript shows its prompt,
// and the tool calls of the turn, when the open asks for them (features turn_started and tool_calls). Before, the first
// journal record of such a turn was its first text: a turn that began with tool calls looked unstarted for minutes, and
// each reply waited for the end of the turn to learn its input.
function rootStart(kind: 'claude' | 'agy', seq: number, turn: string, native: string) {
  return statusFact(kind, seq, turn, { type: 'turn.started', inputs: [native] });
}
function statusReply(kind: 'claude' | 'agy', seq: number, turn: string, native: string) {
  return statusFact(kind, seq, turn, {
    type: 'reply',
    phase: 'progress',
    id: 'message-' + seq,
    text: 'step ' + seq,
    inputs: [native],
  });
}
for (const kind of ['claude', 'agy'] as const)
  test(
    kind + ' root turn.started of an opted-in journal takes its prompt before any reply, across restart',
    async (t) => {
      const f = await setup(t);
      advertise(f, kind, ['tool_calls', 'later', 'turn_started']);
      const { process } = await f.runtime.start({ ...f.spec, kind }, 'op');
      assert.deepEqual(opens(f).at(-1).features, ['turn_started', 'tool_calls']);
      await f.runtime.deliver(process, input);
      const ofTurn = () => f.runtime.store.read().filter((e) => e.turnId === 'turn-x');
      const started = rootStart(kind, 1, 'turn-x', 'native-x');
      f.state.pages.set(log, [started]);
      await f.runtime.collect();
      assert.deepEqual(
        ofTurn().map((e) => [e.type, e.type === 'turn.started' && e.input]),
        [['turn.started', 'one']],
      );
      await f.restart();
      assert.deepEqual(opens(f).at(-1).features, ['turn_started', 'tool_calls']);
      const answer = statusReply(kind, 2, 'turn-x', 'native-x');
      f.state.pages.set(log, [started, answer]);
      await f.runtime.collect();
      const reply = ofTurn().at(-1)!;
      assert.ok(reply.type === 'reply');
      assert.deepEqual(reply.deliveries, ['one']);
      // two is typed after the last reply of the turn, so the turn ends without it and leaves it to the next one.
      const more = { id: 'two', text: 'also this' };
      assert.deepEqual(await f.runtime.deliver(process, more), { delivered: true });
      const ended = statusFact(kind, 3, 'turn-x', {
        type: 'turn.ended',
        reason: 'completed',
        evidence: 'status_idle',
        inputs: ['native-x', 'native-y'],
        background_pending: false,
        final: answer.source_id,
      });
      f.state.pages.set(log, [started, answer, ended]);
      await f.runtime.collect();
      assert.deepEqual(
        ofTurn().map((e) => e.type),
        ['turn.started', 'reply', 'turn.ended'],
      );
      const end = ofTurn().at(-1)!;
      assert.ok(end.type === 'turn.ended');
      assert.deepEqual([end.input, end.joined, end.deliveries], ['one', undefined, ['one']]);
    },
  );
// Claude takes a prompt typed while it works into the running turn as an attachment, which the journal does not read: no record
// names it. It ends with the turn that answers after it was typed, never as unconfirmed, and gets that turn's final reply.
for (const kind of ['claude', 'agy'] as const)
  test(
    kind +
      ' an input typed while the agent works joins the turn that answers after it and ends with it, though no record names it',
    async (t) => {
      const f = await setup(t);
      advertise(f, kind, ['turn_started']);
      const { process } = await f.runtime.start({ ...f.spec, kind }, 'op');
      await f.runtime.deliver(process, input);
      const started = rootStart(kind, 1, 'turn-x', 'native-x');
      const before = statusReply(kind, 2, 'turn-x', 'native-x');
      Object.assign(before.event, { source_at_ms: 1 });
      f.state.pages.set(log, [started]);
      await f.runtime.collect();
      assert.deepEqual(await f.runtime.deliver(process, { id: 'two', text: 'also this' }), { delivered: true });
      const answer = statusReply(kind, 3, 'turn-x', 'native-x');
      const ended = statusFact(kind, 4, 'turn-x', {
        type: 'turn.ended',
        reason: 'completed',
        evidence: 'status_idle',
        inputs: ['native-x'],
        background_pending: false,
        final: answer.source_id,
      });
      f.state.pages.set(log, [started, before, answer, ended]);
      await f.runtime.collect();
      const ofTurn = f.runtime.store.read().filter((e) => e.turnId === 'turn-x');
      assert.deepEqual(
        ofTurn.flatMap((e) => (e.type === 'reply' ? [e.deliveries] : [])),
        [['one'], ['one', 'two']],
      );
      const end = ofTurn.at(-1)!;
      assert.ok(end.type === 'turn.ended');
      assert.deepEqual([end.input, end.joined, end.deliveries], ['one', ['two'], ['one', 'two']]);
    },
  );
// Through the session layer: whoever asks a working Claude agent something gets the final reply of the turn that its input went into, and
// no 「无法确认」, though the record of the agent never names the input.
test('a consumer of an input typed into a working agent gets the final reply of the turn that answers after it', async (t) => {
  const f = await setup(t);
  advertise(f, 'claude', ['turn_started']);
  const sessions = new Sessions({ database: ':memory:', runtime: () => f.runtime });
  sessions.start();
  t.after(() => sessions.stop());
  const { session } = await sessions.open({
    title: 'worker',
    agent: { machine: 'm', start: { ...f.spec, kind: 'claude' } },
  });
  const handed: SessionEvent[] = [];
  sessions.consume('asker', (e) => {
    handed.push(e);
  });
  await sessions.send(session, { id: 'a', text: 'check the build' });
  await taken(sessions);
  const started = rootStart('claude', 1, 'turn-a', 'native-a');
  const before = statusReply('claude', 2, 'turn-a', 'native-a');
  Object.assign(before.event, { source_at_ms: 1 });
  f.state.pages.set(log, [started, before]);
  await f.runtime.collect();
  await taken(sessions);
  await sessions.send(session, { id: 'b', text: 'is it green?' }, { replyTo: { external: 'asker' } });
  await taken(sessions);
  const answer = statusReply('claude', 3, 'turn-a', 'native-a');
  const ended = statusFact('claude', 4, 'turn-a', {
    type: 'turn.ended',
    reason: 'completed',
    evidence: 'status_idle',
    inputs: ['native-a'],
    background_pending: false,
    final: answer.source_id,
  });
  f.state.pages.set(log, [started, before, answer, ended]);
  await f.runtime.collect();
  await taken(sessions);
  assert.deepEqual(
    handed.map((e) => (e.type === 'turn.ended' ? [e.type, e.reason, e.for, sessions.finalReply(e)?.text] : [e.type])),
    [['turn.ended', 'completed', ['b'], 'step 3']],
  );
  assert.deepEqual((await sessions.get(session)).current, []);
});
test('a journal opened where herdr advertises no features for the kind asks for none and still rejects a root turn.started', async (t) => {
  const f = await setup(t);
  advertise(f, 'agy', ['turn_started', 'tool_calls']);
  const { process } = await f.runtime.start({ ...f.spec, kind: 'claude' }, 'op');
  assert.equal('features' in opens(f).at(-1), false);
  await f.runtime.deliver(process, input);
  f.state.pages.set(log, [rootStart('claude', 1, 'turn-x', 'native-x')]);
  await assert.rejects(f.runtime.collect());
  assert.equal(f.state.acks.size, 0);
  assert.equal(f.runtime.store.get('operation', 'op')?.position, 0);
});
// norn is deployed first. A later handoff to a herdr that lists the features reopens each journal, which then asks for them.
test('a journal opened before herdr offered the features asks for them when it reopens after the handoff', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start({ ...f.spec, kind: 'claude' }, 'op');
  assert.equal('features' in opens(f).at(-1), false);
  advertise(f, 'claude', ['turn_started', 'tool_calls']);
  f.state.info.server_instance = 'upgraded';
  await f.runtime.collect();
  assert.deepEqual(opens(f).at(-1).features, ['turn_started', 'tool_calls']);
  // Someone types a prompt in the terminal before norn delivers anything.
  const typed = statusFact('claude', 1, 'turn-t', { type: 'turn.started', inputs: ['turn-t'] });
  const typedEnd = statusEnd('claude', 2, 'turn-t', 'completed', 'status_idle');
  f.state.pages.set(log, [typed, typedEnd]);
  await f.runtime.collect();
  await f.runtime.deliver(process, input);
  f.state.pages.set(log, [typed, typedEnd, rootStart('claude', 3, 'turn-x', 'native-x')]);
  await f.runtime.collect();
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.type === 'turn.started')
      .map((e) => [e.turnId, e.type === 'turn.started' && e.input]),
    [
      ['turn-t', undefined],
      ['turn-x', 'one'],
    ],
  );
});
test('the tool calls of a turn that begins without text reach the session as they happen', async (t) => {
  const f = await setup(t);
  advertise(f, 'claude', ['turn_started', 'tool_calls']);
  const sessions = new Sessions({ database: ':memory:', runtime: () => f.runtime });
  sessions.start();
  t.after(() => sessions.stop());
  const start = { ...f.spec, kind: 'claude' as const };
  const { session } = await sessions.open({ title: 'worker', agent: { machine: 'm', start } });
  await sessions.subscribe(session, { external: 'thread' }, ['turn.started', 'tool', 'reply']);
  const thread: SessionEvent[] = [];
  sessions.consume('thread', (e) => {
    thread.push(e);
  });
  await sessions.send(session, { id: 'a', text: 'check the build' });
  await taken(sessions);
  // The start and the end of one call are two records. The last slot of the source ID tells them apart.
  const call = (seq: number, phase: 'start' | 'end', result?: string) => {
    const record = statusFact('claude', seq, 'turn-a', {
      type: 'tool',
      id: 'toolu_1',
      name: 'Bash',
      title: 'Run tests',
      phase,
      inputs: ['native-a'],
      ...(result && { result }),
    });
    record.source_id[6] = phase;
    return record;
  };
  f.state.pages.set(log, [rootStart('claude', 1, 'turn-a', 'native-a'), call(2, 'start')]);
  await f.runtime.collect();
  await taken(sessions);
  f.state.pages.set(log, [rootStart('claude', 1, 'turn-a', 'native-a'), call(2, 'start'), call(3, 'end', 'success')]);
  await f.runtime.collect();
  await taken(sessions);
  assert.deepEqual(
    thread.map((e) =>
      e.type === 'tool'
        ? [e.type, e.call, e.name, e.title, e.phase, e.result]
        : [e.type, e.type === 'turn.started' && e.inputs],
    ),
    [
      ['turn.started', ['a']],
      ['tool', 'toolu_1', 'Bash', 'Run tests', 'start', 'unknown'],
      ['tool', 'toolu_1', 'Bash', 'Run tests', 'end', 'success'],
    ],
  );
});
test('a root turn.started that comes after other records of its turn does not start the turn again', async (t) => {
  const f = await setup(t);
  advertise(f, 'claude', ['turn_started']);
  const { process } = await f.runtime.start({ ...f.spec, kind: 'claude' }, 'op');
  await f.runtime.deliver(process, input);
  const first = statusReply('claude', 1, 'turn-x', 'native-x');
  f.state.pages.set(log, [first]);
  await f.runtime.collect();
  // An input typed before the start is read, with no time to tell that the turn had started before it: the start takes it.
  await f.runtime.deliver(process, { id: 'two', text: 'also this' });
  const started = rootStart('claude', 2, 'turn-x', 'native-x');
  const ended = statusFact('claude', 3, 'turn-x', {
    type: 'turn.ended',
    reason: 'completed',
    evidence: 'status_idle',
    inputs: ['native-x'],
    background_pending: false,
    final: null,
  });
  f.state.pages.set(log, [first, started, ended]);
  await f.runtime.collect();
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.turnId === 'turn-x')
      .map((e) => [e.type, e.deliveries]),
    [
      ['turn.started', ['one']],
      ['reply', ['one']],
      ['turn.ended', ['one', 'two']],
    ],
  );
});
test('a root turn.started of a turn that already ended changes nothing', async (t) => {
  const f = await setup(t);
  advertise(f, 'claude', ['turn_started']);
  const { process } = await f.runtime.start({ ...f.spec, kind: 'claude' }, 'op');
  await f.runtime.deliver(process, input);
  const ended = statusEnd('claude', 1, 'turn-x', 'completed', 'status_idle');
  f.state.pages.set(log, [ended]);
  await f.runtime.collect();
  f.state.pages.set(log, [ended, rootStart('claude', 2, 'turn-x', 'turn-x')]);
  await f.runtime.collect();
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.type === 'turn.started' || e.type === 'turn.ended')
      .map((e) => e.type),
    ['turn.started', 'turn.ended'],
  );
  assert.equal(f.state.acks.get(log), 2);
  assert.deepEqual(await f.runtime.deliver(process, { id: 'next', text: 'another' }), { delivered: true });
});
// The agent decides whether text that starts with / is a command: Claude reads it as one only when its first word is a
// command name. On 2026-12-22 the owner asked "/api/threads/activity为啥要新增，现有接口不行么" in a topic. Claude worked on
// it as an ordinary prompt and answered a minute later, but the delivery had been settled as unconfirmed the moment herdr
// answered, and the thread said the agent could not confirm the outcome. A journal that reports root turns shows within a
// second whether such a prompt started a turn, so the delivery waits for that turn like any other.
const pathQuestion = { id: 'question', text: '/api/threads/activity为啥要新增，现有接口不行么' };
function questionTurn(kind: 'claude' | 'agy') {
  const started = rootStart(kind, 1, 'turn-q', 'native-q');
  const answer = statusReply(kind, 2, 'turn-q', 'native-q');
  const ended = statusFact(kind, 3, 'turn-q', {
    type: 'turn.ended',
    reason: 'completed',
    evidence: 'status_idle',
    inputs: ['native-q'],
    background_pending: false,
    final: answer.source_id,
  });
  return { started, answer, ended };
}
for (const kind of ['claude', 'agy'] as const)
  test(kind + ' a prompt that starts with / belongs to the root turn it starts', async (t) => {
    const f = await setup(t);
    advertise(f, kind, ['turn_started', 'tool_calls']);
    const { process } = await f.runtime.start({ ...f.spec, kind }, 'op');
    assert.deepEqual(await f.runtime.deliver(process, pathQuestion), { delivered: true });
    assert.deepEqual(f.state.inputs, [pathQuestion.text]);
    await f.runtime.collect();
    await f.restart();
    const { started, answer, ended } = questionTurn(kind);
    f.state.pages.set(log, [started]);
    await f.runtime.collect();
    await f.restart();
    f.state.pages.set(log, [started, answer, ended]);
    await f.runtime.collect();
    assert.deepEqual(
      f.runtime.store
        .read()
        .filter((e) => e.type === 'turn.started' || e.type === 'reply')
        .map((e) => [e.type, e.type === 'turn.started' ? e.input : e.deliveries]),
      [
        ['turn.started', 'question'],
        ['reply', ['question']],
      ],
    );
    assert.deepEqual(turnEnds(f), [['completed', 'status_idle', ['question']]]);
  });
test("a command that starts no turn settles once after the quiet window, and a turn typed later is nobody's", async (t) => {
  const { f, process, clock } = await finishedHiddenPane(t);
  const command = { id: 'command', text: '/cost' };
  assert.deepEqual(await f.runtime.deliver(process, command), { delivered: true });
  await f.runtime.collect();
  await f.restart();
  clock.now += 29999;
  await f.runtime.collect();
  assert.deepEqual(turnEnds(f), []);
  assert.deepEqual(await f.runtime.deliver(process, { id: 'other', text: '/other' }), {
    delivered: false,
    reason: 'busy',
  });
  clock.now++;
  await f.runtime.collect();
  assert.deepEqual(turnEnds(f), [['unconfirmed', 'unmatched', ['command']]]);
  // Someone types in the terminal after the command was settled. Its turn belongs to no delivery.
  f.state.pages.set(log, [rootStart('claude', 1, 'turn-t', 'native-t')]);
  await f.runtime.collect();
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.type === 'turn.started')
      .map((e) => [e.turnId, e.type === 'turn.started' && e.input]),
    [['turn-t', undefined]],
  );
});
// The owner-visible side of the 2026-12-22 case: the consumer of the question hears its answer and a completed turn.
test('a session whose question starts with / hears the answer of the turn it started, not an unconfirmed end', async (t) => {
  const f = await setup(t);
  const sessions = new Sessions({ database: ':memory:', runtime: () => f.runtime });
  sessions.start();
  t.after(() => sessions.stop());
  advertise(f, 'claude', ['turn_started', 'tool_calls']);
  const start = { ...f.spec, kind: 'claude' as const };
  const { session } = await sessions.open({ title: 'topic', agent: { machine: 'm', start } });
  const told: SessionEvent[] = [];
  sessions.consume('thread', (e) => {
    told.push(e);
  });
  await sessions.send(session, pathQuestion, { replyTo: { external: 'thread' } });
  await taken(sessions);
  assert.deepEqual(f.state.inputs, [pathQuestion.text]);
  await f.runtime.collect();
  await taken(sessions);
  const { started, answer, ended } = questionTurn('claude');
  f.state.pages.set(log, [started, answer, ended]);
  await f.runtime.collect();
  await taken(sessions);
  assert.deepEqual(
    told.map((e) => (e.type === 'turn.ended' ? [e.type, e.reason, e.for, sessions.finalReply(e)?.text] : [e.type])),
    [['turn.ended', 'completed', ['question'], 'step 2']],
  );
});
test('queued Claude input survives a busy minute and belongs to the next turn', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start({ ...f.spec, kind: 'claude' }, 'op');
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  await f.runtime.deliver(process, input);
  await f.runtime.deliver(process, { ...input, id: 'two' });
  // The turn that one started was under way before two was typed.
  const old = statusEnd('claude', 1, 'old', 'completed', 'status_idle');
  Object.assign(old.event, { source_at_ms: now - 1 });
  f.state.pages.set(log, [old]);
  await f.runtime.collect();
  f.state.agents[0].agent_status = 'working';
  now += 90000;
  await f.runtime.collect();
  f.state.agents[0].agent_status = 'idle';
  await f.runtime.collect();
  now += 5000;
  f.state.pages.set(log, [old, statusEnd('claude', 2, 'later', 'completed', 'status_idle')]);
  await f.runtime.collect();
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((r) => r.type === 'turn.ended')
      .map((r) => [r.reason, r.deliveries]),
    [
      ['completed', ['one']],
      ['completed', ['two']],
    ],
  );
});

test('journal peer wakes on initial sampling, handoff verification and hook lifecycle', async (t) => {
  const f = await setup(t);
  f.state.holdSamples = true;
  const { process } = await f.runtime.start(f.spec, 'op');
  const sample = () => f.runtime.store.get('process', process)!;
  assert.equal(sample().streamPause, 'not_sampled');
  f.state.pause(log, null);
  await f.runtime.collect();
  f.state.info.server_instance = 'new';
  await f.runtime.collect().catch(() => {});
  assert.equal(sample().streamPause, 'not_sampled');
  f.state.pause(log, null);
  f.state.interrupt(log);
  await f.runtime.collect().catch(() => {});
  assert.equal(sample().unverified, true);
  f.state.verify(log);
  await f.runtime.collect();
  const detail = { kind: 'permission', id: 4, tool_name: 'Run', input_preview: 'hello', decisions: ['allow'] };
  f.state.report(log, detail);
  f.state.report(log, detail);
  await f.runtime.collect();
  assert.equal(f.api.requests.find((r) => r.method === 'agent.requests')?.params.target, f.state.agents[0].pane_id);
  assert.deepEqual(sample().requests, ['4']);
  await f.runtime.answer(process, '4', { decision: 'allow' });
  await f.runtime.collect();
  assert.deepEqual(
    f.state.pages.get(log)?.map((e) => e.event.action),
    ['request_open', 'request_withdraw'],
  );
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.type.startsWith('request.'))
      .map((e) => e.type),
    ['request.opened', 'request.closed'],
  );
});
// A subagent that Claude runs in the background asks for a permission, and the main turn ends while it still waits: herdr ends that turn
// when the notice of other background work starts the next one.
async function askedInBackground(t: test.TestContext) {
  const f = await setup(t);
  const { process } = await f.runtime.start({ ...f.spec, kind: 'claude' }, 'op');
  await f.runtime.deliver(process, input);
  f.state.report(log, {
    kind: 'permission',
    id: 4,
    tool_name: 'Bash',
    input_preview: 'ls',
    decisions: ['allow', 'deny'],
  });
  const asked = f.state.pages.get(log)!;
  f.state.pages.set(log, [...asked, statusEnd('claude', asked.length + 1, 'one', 'completed', 'next_input', true)]);
  await f.runtime.collect();
  const events = () =>
    f.runtime.store
      .read()
      .filter((e) => e.type === 'turn.ended' || e.type === 'request.closed')
      .map((e) => (e.type === 'request.closed' ? [e.request, e.how] : e.type));
  assert.deepEqual(events(), ['turn.ended']);
  return { f, process, events };
}
test('a request that still waits when a turn ends can be answered afterwards, also across a restart', async (t) => {
  const { f, process, events } = await askedInBackground(t);
  await f.restart();
  await f.runtime.answer(process, '4', { decision: 'deny' });
  await f.runtime.collect();
  assert.deepEqual(f.state.requests, []);
  assert.deepEqual(events(), ['turn.ended', ['4', 'answered']]);
  assert.deepEqual(await f.runtime.deliver(process, { id: 'two', text: 'next' }), { delivered: true });
});
test('a request that outlives a turn closes once nothing waits on it any more', async (t) => {
  const { f, process, events } = await askedInBackground(t);
  assert.deepEqual(await f.runtime.deliver(process, { id: 'two', text: 'next' }), {
    delivered: false,
    reason: 'waiting',
  });
  f.state.withdraw(4);
  await f.runtime.collect();
  assert.deepEqual(events(), ['turn.ended', ['4', 'withdrawn']]);
  assert.deepEqual(await f.runtime.deliver(process, { id: 'two', text: 'next' }), { delivered: true });
});
test('journal peer rejects a reservation and settles the open turn at close', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start(f.spec, 'op');
  f.state.reservation = 'server_unavailable';
  await assert.rejects(f.runtime.deliver(process, input), { code: 'runtime_unreachable' });
  f.state.reservation = 'agent_busy';
  assert.equal((await f.runtime.deliver(process, input)).delivered, false);
  assert.deepEqual(f.state.inputs, []);
  f.state.reservation = undefined;
  await f.runtime.deliver(process, input);
  f.state.pages.set(log, [reply(1)]);
  await f.runtime.detach(process);
  const e = f.state.pages.get(log)?.at(-1)?.event;
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.type === 'journal')
      .map((e) => [e.reason, e.status]),
    [
      ['agent_busy', 'paused'],
      ['agent_busy', 'resumed'],
      ['detached', 'gap'],
    ],
  );
  assert.equal(e.turn_id, 'turn');
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((r) => r.type === 'reply' || r.type === 'exited')
      .map((r) => [r.type, r.deliveries]),
    [
      ['reply', ['one']],
      ['exited', ['one']],
    ],
  );
});

test('an input reaches an agent that works on a turn at once, and only a slash command waits for the agent to be free', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start(f.spec, 'op');
  await f.runtime.deliver(process, input);
  assert.deepEqual(await f.runtime.deliver(process, { id: 'two', text: 'more' }), { delivered: true });
  assert.deepEqual(await f.runtime.deliver(process, { id: 'command', text: '/help' }), {
    delivered: false,
    reason: 'busy',
  });
  assert.deepEqual(f.state.inputs, ['example', 'more']);
});

test('a slash command cannot terminate another delivery in a running turn', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start(f.spec, 'op');
  await f.runtime.deliver(process, input);
  const command = { id: 'command', text: '/help' };
  assert.deepEqual(await f.runtime.deliver(process, command), {
    delivered: false,
    reason: 'busy',
  });
  f.state.pages.set(log, [reply(1), end(2)]);
  await f.runtime.collect();
  assert.deepEqual(await f.runtime.deliver(process, command), { delivered: true });
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.type === 'turn.ended')
      .map((e) => e.deliveries),
    [['one'], ['command']],
  );
});

test('permission details from a reused pane cannot be published or acknowledged', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start(f.spec, 'op');
  f.state.report(log, { kind: 'permission', id: 4, tool_name: 'Run', input_preview: 'hello', decisions: ['allow'] });
  f.state.after = (m, r) =>
    m === 'agent.requests'
      ? { result: { ...r.result, agent: { ...f.state.agents[0], terminal_id: 'different' } } }
      : undefined;
  await assert.rejects(f.runtime.collect());
  assert.equal(f.runtime.store.get('process', process)?.position, 0);
  assert.equal(
    f.runtime.store.read().some((e) => e.type === 'request.opened'),
    false,
  );
});

test('a repeated corrupt boundary stops replacing streams and still detects exit', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start(f.spec, 'op');
  const fail = async (id: string) => {
    f.state.pause(id, 'invalid_record');
    f.state.gap(id, 32);
    await f.runtime.collect().catch(() => {});
    assert.equal(f.runtime.store.get('process', process)?.recovery, 'new_binding');
  };
  await fail(log);
  await f.runtime.retry(process);
  const next = f.runtime.store.get('process', process)!.log!;
  assert.notEqual(next, log);
  await fail(next);
  await f.restart();
  await assert.rejects(f.runtime.retry(process), /invalid_record/);
  await assert.rejects(f.runtime.retry(process), /invalid_record/);
  assert.equal(f.runtime.store.get('process', process)?.log, next);
  assert.equal(f.runtime.store.read().filter((e) => e.type === 'journal' && e.status === 'gap').length, 1);
  f.state.agents.length = 0;
  await f.runtime.retry(process);
  assert.equal(f.runtime.store.read().filter((e) => e.type === 'exited').length, 1);
});

// The runtime tells which turn an input belongs to by the order in which inputs went to the agent and the times at which they were
// typed (see docs/machines.md, 「本机记录与恢复」).
type Setup = Awaited<ReturnType<typeof setup>>;
function claudeStart(seq: number, turn: string) {
  return statusFact('claude', seq, turn, { type: 'turn.started', inputs: [turn + '-native'] });
}
function claudeReply(seq: number, turn: string, at?: number) {
  const item = statusFact('claude', seq, turn, {
    type: 'reply',
    phase: 'progress',
    id: 'message-' + seq,
    text: 'step ' + seq,
    inputs: [],
  });
  if (at !== undefined) Object.assign(item.event, { source_at_ms: at });
  return item;
}
function claudeEnd(seq: number, turn: string, final: unknown) {
  return statusFact('claude', seq, turn, {
    type: 'turn.ended',
    reason: 'completed',
    evidence: 'status_idle',
    inputs: [turn + '-native'],
    background_pending: false,
    final,
  });
}
async function claude(t: test.TestContext) {
  const f = await setup(t);
  advertise(f, 'claude', ['turn_started']);
  const { process } = await f.runtime.start({ ...f.spec, kind: 'claude' }, 'op');
  return { f, process };
}
function startsOf(f: Setup) {
  return f.runtime.store.read().flatMap((e) => (e.type === 'turn.started' ? [[e.turnId, e.deliveries ?? []]] : []));
}
test('inputs typed while the agent is free all belong to the turn that starts', async (t) => {
  const { f, process } = await claude(t);
  assert.deepEqual(await f.runtime.deliver(process, input), { delivered: true });
  assert.deepEqual(await f.runtime.deliver(process, { id: 'two', text: 'and this' }), { delivered: true });
  const answer = claudeReply(2, 'turn-x');
  f.state.pages.set(log, [claudeStart(1, 'turn-x'), answer, claudeEnd(3, 'turn-x', answer.source_id)]);
  await f.runtime.collect();
  assert.deepEqual(startsOf(f), [['turn-x', ['one', 'two']]]);
  assert.deepEqual(turnEnds(f), [['completed', 'status_idle', ['one', 'two']]]);
});
test('an input typed after the last reply of a turn ends with the next turn that starts', async (t) => {
  const { f, process } = await claude(t);
  await f.runtime.deliver(process, input);
  const answer = claudeReply(2, 'turn-x', 1);
  f.state.pages.set(log, [claudeStart(1, 'turn-x'), answer]);
  await f.runtime.collect();
  assert.deepEqual(await f.runtime.deliver(process, { id: 'two', text: 'also this' }), { delivered: true });
  const later = claudeReply(5, 'turn-y');
  f.state.pages.set(log, [
    claudeStart(1, 'turn-x'),
    answer,
    claudeEnd(3, 'turn-x', answer.source_id),
    claudeStart(4, 'turn-y'),
    later,
    claudeEnd(6, 'turn-y', later.source_id),
  ]);
  await f.runtime.collect();
  assert.deepEqual(turnEnds(f), [
    ['completed', 'status_idle', ['one']],
    ['completed', 'status_idle', ['two']],
  ]);
});
// Claude took the input into the turn as an attachment after its last reply, or dropped it: no turn ever answers after it.
test('an input typed after the last reply of a turn that no later turn takes settles after the quiet window', async (t) => {
  const { f, process } = await claude(t);
  const clock = { now: Date.now() };
  t.mock.method(Date, 'now', () => clock.now);
  await f.runtime.deliver(process, input);
  const answer = claudeReply(2, 'turn-x', clock.now);
  f.state.pages.set(log, [claudeStart(1, 'turn-x'), answer]);
  await f.runtime.collect();
  clock.now += 1000;
  await f.runtime.deliver(process, { id: 'two', text: 'also this' });
  f.state.pages.set(log, [claudeStart(1, 'turn-x'), answer, claudeEnd(3, 'turn-x', answer.source_id)]);
  f.state.agents[0].agent_status = 'done';
  await f.runtime.collect();
  clock.now += 30000;
  await f.runtime.collect();
  assert.deepEqual(turnEnds(f), [
    ['completed', 'status_idle', ['one']],
    ['unconfirmed', 'unmatched', ['two']],
  ]);
});
// A background task of the agent finished after the input was typed: the report of that continuation does not answer it.
test('a continuation does not take an input typed before it started', async (t) => {
  const { f, process } = await claude(t);
  await f.runtime.deliver(process, input);
  const answer = claudeReply(2, 'turn-x', 1);
  f.state.pages.set(log, [claudeStart(1, 'turn-x'), answer]);
  await f.runtime.collect();
  await f.runtime.deliver(process, { id: 'two', text: 'also this' });
  const [start, report, done] = continuation('claude', 4, 'turn-x', 'turn-c');
  Object.assign(start.event, { source_at_ms: Date.now() + 1000 });
  Object.assign(report.event, { source_at_ms: Date.now() + 2000 });
  const later = claudeReply(8, 'turn-y');
  f.state.pages.set(log, [
    claudeStart(1, 'turn-x'),
    answer,
    claudeEnd(3, 'turn-x', answer.source_id),
    start,
    report,
    done,
    claudeStart(7, 'turn-y'),
    later,
    claudeEnd(9, 'turn-y', later.source_id),
  ]);
  await f.runtime.collect();
  assert.deepEqual(turnEnds(f), [
    ['completed', 'status_idle', ['one']],
    ['completed', 'status_idle', []],
    ['completed', 'status_idle', ['two']],
  ]);
});
test('an input typed while a continuation runs ends with it when it answers after', async (t) => {
  const { f, process } = await claude(t);
  const [start, report, done] = continuation('claude', 1, 'turn-x', 'turn-c');
  Object.assign(start.event, { source_at_ms: Date.now() - 1000 });
  f.state.pages.set(log, [start]);
  await f.runtime.collect();
  assert.deepEqual(await f.runtime.deliver(process, input), { delivered: true });
  Object.assign(report.event, { source_at_ms: Date.now() + 1000 });
  f.state.pages.set(log, [start, report, done]);
  await f.runtime.collect();
  assert.deepEqual(turnEnds(f), [['completed', 'status_idle', ['one']]]);
});
test('a command that starts no turn settles after the quiet window', async (t) => {
  const { f, process } = await claude(t);
  f.state.agents[0].agent_status = 'done';
  const clock = { now: Date.now() };
  t.mock.method(Date, 'now', () => clock.now);
  assert.deepEqual(await f.runtime.deliver(process, { id: 'compact', text: '/compact' }), { delivered: true });
  await f.runtime.collect();
  assert.deepEqual(turnEnds(f), []);
  clock.now += 30000;
  await f.runtime.collect();
  assert.deepEqual(turnEnds(f), [['unconfirmed', 'unmatched', ['compact']]]);
});
// Codex publishes no root turn.started: its turn opens with its first record, which takes the inputs typed before it. A command
// to Codex settles at once, since nothing tells whether it started a turn.
test('a Codex turn takes the inputs typed before its first record, and a command settles at once', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start(f.spec, 'op');
  await f.runtime.deliver(process, input);
  f.state.pages.set(log, [reply(1), end(2)]);
  await f.runtime.collect();
  assert.deepEqual(turnEnds(f), [['completed', 'task_complete', ['one']]]);
  assert.deepEqual(await f.runtime.deliver(process, { id: 'status', text: '/status' }), { delivered: true });
  assert.deepEqual(turnEnds(f), [
    ['completed', 'task_complete', ['one']],
    ['unconfirmed', 'command', ['status']],
  ]);
});

function repliesOf(f: Setup) {
  return f.runtime.store.read().flatMap((e) => (e.type === 'reply' ? [[e.phase, e.text]] : []));
}

// A manual agent whose takeover stream the journal has not sampled yet. attach takes it over; sampleAt samples the stream at the nth look
// at the health of the journal from then on, as its next poll does, and finds it paused for reason.
async function unsampledTakeover(t: test.TestContext) {
  const f = await setup(t);
  const a = { ...agent(1), agent_status: 'working' };
  f.state.agents.push(a);
  f.state.holdSamples = true;
  const attach = async (operation: string) => f.runtime.attach(await select(f.runtime, a.pane_id), operation);
  const sampleAt = (n: number, reason: string | null) => {
    let looks = 0;
    f.state.after = (m) => {
      if (m === 'agent.events.open') looks = 0;
      if (m === 'agent.events.info' && ++looks === n) f.state.sample(log, reason);
    };
  };
  return { f, a, attach, sampleAt };
}
test('an agent whose records the journal cannot read is not taken over, and can be once they are readable', async (t) => {
  const { f, a, attach } = await unsampledTakeover(t);
  let looks = 0;
  f.state.after = (m) => {
    if (m === 'agent.events.info' && f.state.bindings.size && ++looks === 3) f.state.sample(log, 'unverified_thread');
  };
  await assert.rejects(attach('op'), { code: 'start_failed', message: conversationUnreadable });
  assert.equal(a.remote_answers, false);
  assert.deepEqual(f.runtime.store.read(), []);
  // The same operation gives the same answer.
  await f.restart();
  const chosen = f.runtime.store.get('operation', 'op')!.selector!;
  await assert.rejects(f.runtime.attach(chosen, 'op'), { code: 'start_failed', message: conversationUnreadable });
  // A herdr that can read the records finds the stream closed, so it is not in the way of another takeover.
  f.state.after = () => undefined;
  f.state.holdSamples = false;
  f.state.pause(log, null);
  const { process } = await attach('again');
  assert.deepEqual(await f.runtime.caller({}, a.pane_id), { process });
});
for (const point of ['before', 'after'] as const)
  test('a refused takeover closes its stream although the answer is lost ' + point + ' the close', async (t) => {
    const { f, a, attach } = await unsampledTakeover(t);
    f.state.holdSamples = false;
    f.state.after = (m) => {
      if (m === 'agent.events.open') f.state.pause(log, 'unverified_thread');
    };
    const sampled = f.state.after;
    f.state[point] = (m: string, value: unknown) =>
      m === 'agent.events.close' ? null : point === 'after' ? sampled(m, value) : undefined;
    await assert.rejects(attach('op'), { code: 'start_failed', message: conversationUnreadable });
    f.state.before = f.state.after = () => undefined;
    await f.restart();
    f.state.pause(log, null);
    await attach('again');
    assert.equal(a.remote_answers, true);
  });
// The rest of what a first sample can find gets better by itself, or with a new stream.
for (const reason of [
  null,
  'waiting_for_idle',
  'writer_conflict',
  'unknown_phase',
  'source_changed',
  'binding_changed',
])
  test('a takeover goes on when the first sample finds ' + reason, async (t) => {
    const { f, a, attach, sampleAt } = await unsampledTakeover(t);
    sampleAt(2, reason);
    const { process } = await attach('op');
    assert.equal(a.remote_answers, true);
    assert.equal(f.runtime.store.get('process', process)?.state, 'live');
    assert.equal(f.runtime.store.read()[0].type, 'started');
  });
test('a takeover does not wait for a first sample that does not come', async (t) => {
  const { f, a, attach } = await unsampledTakeover(t);
  const clock = { now: Date.now() };
  t.mock.method(Date, 'now', () => clock.now);
  f.state.after = (m) => {
    if (m === 'agent.events.info') clock.now += 1000;
  };
  await attach('op');
  assert.equal(a.remote_answers, true);
  assert.equal(f.runtime.store.read()[0].type, 'started');
});
// An adopted agent whose records become unreadable for good: a new stream over them meets the same fault.
async function unreadable(t: test.TestContext) {
  const f = await setup(t);
  const a = agent(1);
  f.state.agents.push(a);
  const { process } = await f.runtime.attach(await select(f.runtime, a.pane_id), 'op');
  f.state.pause(log, null);
  await f.runtime.collect();
  const look = async () => {
    await f.runtime.collect().catch(() => {});
    await f.runtime.retry(process).catch(() => {});
  };
  const record = () => f.runtime.store.get('process', process)!;
  const breakStreams = async () => {
    f.state.pause(record().log!, 'unverified_thread');
    f.state.after = (m, result) => {
      if (m === 'agent.events.open') f.state.pause(result.result.stream.log_id, 'unverified_thread');
    };
    for (let i = 0; i < 4; i++) await look();
  };
  const told = () => f.runtime.store.read().filter((e) => e.type === 'journal' && e.recovery === 'unreadable').length;
  return { f, a, process, look, record, breakStreams, told };
}
test('records that a new stream cannot read either are reported once, across restarts of the client and of herdr', async (t) => {
  const { f, look, record, breakStreams, told } = await unreadable(t);
  await breakStreams();
  assert.equal(told(), 1);
  await f.restart();
  await look();
  // A herdr that restarted samples the stream again, and finds the same.
  f.state.pause(record().log!, 'not_sampled');
  await look();
  f.state.pause(record().log!, 'unverified_thread');
  await look();
  await look();
  assert.equal(told(), 1);
});
test('the records of another conversation of the agent that cannot be read either are reported too', async (t) => {
  const { f, a, look, record, breakStreams, told } = await unreadable(t);
  await breakStreams();
  assert.equal(told(), 1);
  a.agent_session.value = 'session-2';
  for (let i = 0; i < 6; i++) await look();
  assert.equal(record().session, 'session-2');
  assert.equal(told(), 2);
});
test('a stream that an earlier release left with the same fault is reported too', async (t) => {
  const { f, look, record, breakStreams, told } = await unreadable(t);
  await breakStreams();
  // That release did not keep whether it reported the fault, since it never did.
  const p = record();
  f.runtime.store.tx(() => {
    p.replacedFault = { reason: p.replacedFault!.reason };
    f.runtime.store.save(p);
  });
  await f.restart();
  await look();
  await look();
  assert.equal(told(), 2);
});
for (const how of ['a herdr handoff', 'a restart of both'])
  test('unreadable records give all their replies once a herdr that reads them took over with ' + how, async (t) => {
    const { f, process, look, record, breakStreams, told } = await unreadable(t);
    await breakStreams();
    const { log: stuck } = record();
    await assert.rejects(f.runtime.deliver(process, input), { code: 'runtime_unreachable' });
    f.state.after = () => undefined;
    if (how === 'a restart of both') await f.restart();
    f.state.info.server_instance = 'next';
    // It publishes what the agent said since the CLI started, in the stream that was open all the time.
    f.state.pages.set(stuck!, [reply(1), end(2)]);
    f.state.pause(stuck!, null);
    await look();
    assert.equal(record().log, stuck);
    assert.deepEqual(repliesOf(f), [['progress', 'hello']]);
    assert.deepEqual(await f.runtime.deliver(process, input), { delivered: true });
    // Another fault after that is another one to tell.
    assert.equal(told(), 1);
    await breakStreams();
    assert.equal(told(), 2);
  });
test('a reader that recovers by itself once the records are readable', async (t) => {
  const f = await setup(t, true);
  const a = agent(1);
  f.state.agents.push(a);
  const { process } = await f.runtime.attach(await select(f.runtime, a.pane_id), 'op');
  const record = () => f.runtime.store.get('process', process)!;
  // The state that a repeated fault leaves (see above), without the waits between the looks of the reader.
  await f.runtime.stop();
  const db = new DatabaseSync(f.file);
  const saved = JSON.parse(String(db.prepare('select record from processes').get()!.record));
  Object.assign(saved, {
    recovery: 'new_binding',
    streamPause: 'unverified_thread',
    replacedFault: { reason: 'unverified_thread', told: true },
  });
  db.prepare('update processes set record=?').run(JSON.stringify(saved));
  db.close();
  f.state.pause(log, 'unverified_thread');
  await f.restart();
  await eventually(() => f.state.waits.has(log));
  f.state.pages.set(log, [reply(1), end(2)]);
  f.state.pause(log, null);
  await eventually(() => repliesOf(f).length > 0 && !record().recovery);
  assert.deepEqual(await f.runtime.deliver(process, input), { delivered: true });
});
test('the log of a client gets one line for a fault that goes on, and another for another fault', async (t) => {
  const { f, record, breakStreams } = await unreadable(t);
  await breakStreams();
  const lines = f.logs.length;
  for (let i = 0; i < 5; i++) await f.runtime.collect().catch(() => {});
  assert.equal(f.logs.length, lines);
  f.state.pause(record().log!, 'invalid_record');
  for (let i = 0; i < 5; i++) await f.runtime.collect().catch(() => {});
  assert.equal(f.logs.length, lines + 1);
});

// An agent that works on a turn while norn takes it over. write puts the final reply of the turn into the transcript, stop runs the Stop
// hook, which reports that reply to agent.replies, and end ends the turn. The stream of a takeover publishes what the transcript gets after
// it opened, and the end of the turn names the final reply only when the stream has it. A herdr that does not follow the turn that runs
// at a takeover (follows is false) publishes nothing of it.
async function runningTurn(t: test.TestContext, { follows = true, text = 'the answer' } = {}) {
  const f = await setup(t);
  const a = { ...agent(1), agent_status: 'working' };
  f.state.agents.push(a);
  const turn = { written: false, over: false };
  const opened = new Map<string, typeof turn>();
  const answer = (seq: number) => fact(seq, { type: 'reply', id: 'answer', phase: 'final', text });
  const publish = () => {
    for (const [log, before] of opened) {
      if (f.state.pages.get(log)?.some((e) => e.event.type === 'exited')) continue;
      const page = [];
      if (follows && turn.written && !before.written) page.push(answer(1));
      if (follows && turn.over && !before.over)
        page.push(
          fact(page.length + 1, {
            type: 'turn.ended',
            reason: 'completed',
            evidence: 'task_complete',
            final: page.length ? answer(1).source_id : null,
          }),
        );
      f.state.pages.set(log, page);
      if (turn.over) f.state.pause(log, null);
    }
  };
  const steps = {
    write() {
      turn.written = true;
      publish();
    },
    stop() {
      f.state.replied(a.terminal_id, text);
    },
    end() {
      turn.over = true;
      a.agent_status = 'idle';
      publish();
    },
  };
  const onOpen = (method: string, result: any) => {
    if (method !== 'agent.events.open' || !result.result) return;
    const { log_id: id } = result.result.stream;
    if (!opened.has(id)) opened.set(id, { ...turn });
    publish();
  };
  f.state.after = onOpen;
  const ref = await select(f.runtime, a.pane_id);
  // The replies that the control plane got, and the ends of the turns with the text of the final reply that they name.
  const told = () => {
    const events = f.runtime.store.read();
    const texts = new Map(events.flatMap((e) => (e.type === 'reply' ? [[JSON.stringify(e.sourceId), e.text]] : [])));
    return events.flatMap((e) =>
      e.type === 'reply'
        ? [[e.phase, e.text]]
        : e.type === 'turn.ended'
          ? [['end', e.final ? texts.get(JSON.stringify(e.final)) : null]]
          : [],
    );
  };
  return { f, a, ref, steps, told, onOpen };
}
for (const follows of [true, false])
  test(
    'the final reply of the turn that runs at a takeover comes once, whenever it is written' +
      (follows ? '' : ', from a herdr that does not follow that turn'),
    async (t) => {
      // Each call takes a second, so that nothing of the takeover has to wait for the clock.
      const clock = { now: Date.now() };
      t.mock.method(Date, 'now', () => clock.now);
      // Runs a takeover in which the agent writes its reply before call written of the API of herdr, reports it before call stopped, and
      // ends its turn before call ended. Calls that the takeover does not make come after it. Resolves to the number of the calls that it
      // made.
      const takeover = async (written: number, stopped: number, ended: number) => {
        const { f, ref, steps, told } = await runningTurn(t, { follows });
        let calls = 0;
        const step = (call: number) => {
          if (call === written) steps.write();
          if (call === stopped) steps.stop();
          if (call === ended) steps.end();
        };
        f.state.before = () => {
          clock.now += 1000;
          step(++calls);
        };
        const { process, repliesIncomplete } = await f.runtime.attach(ref, 'op');
        f.state.before = () => undefined;
        const made = calls;
        for (let call = made + 1; call <= ended; call++) step(call);
        await f.runtime.collect();
        const at = `reply written before call ${written}, reported before ${stopped}, turn ended before ${ended} of ${made}`;
        assert.deepEqual(
          told().filter(([kind]) => kind !== 'end'),
          [['final', 'the answer']],
          at,
        );
        assert.equal(repliesIncomplete, undefined, at);
        assert.deepEqual(await f.runtime.deliver(process, input), { delivered: true }, at);
        return made;
      };
      const after = (await takeover(100, 100, 100)) + 1;
      const moments = Array.from({ length: after }, (_, i) => i + 1);
      for (const written of moments)
        await Promise.all(
          moments
            .filter((stopped) => stopped >= written)
            .flatMap((stopped) => [
              takeover(written, stopped, stopped),
              // Another Stop hook keeps the turn open after the one that reported the reply.
              ...(stopped < after ? [takeover(written, stopped, after)] : []),
            ]),
        );
    },
  );
test('a reply that the agent reports a moment before it is in the transcript comes once', async (t) => {
  // The Stop hook of Claude reports a reply some tens of milliseconds before the transcript has it. Each call takes 20 ms here, and each
  // attempt of the takeover begins with a look at the journal some time later.
  const takeover = async (stopped: number, earlier: string[]) => {
    const { f, a, ref, steps, told } = await runningTurn(t);
    for (const text of earlier) f.state.replied(a.terminal_id, text);
    let calls = 0;
    let due = Infinity;
    const step = () => {
      if (++calls === stopped) {
        steps.stop();
        due = clock.now + 70;
      }
      if (clock.now < due) return;
      due = Infinity;
      steps.write();
      steps.end();
    };
    f.state.before = (method) => {
      clock.now += method === 'agent.events.info' ? 1000 : 20;
      step();
    };
    await f.runtime.attach(ref, 'op');
    f.state.before = () => undefined;
    const made = calls;
    while (calls <= stopped || due !== Infinity) {
      clock.now += 20;
      step();
    }
    await f.runtime.collect();
    assert.deepEqual(
      told().filter(([kind]) => kind !== 'end'),
      [...earlier, 'the answer'].map((text) => ['final', text]),
      `reply reported before call ${stopped} of ${made}, after ${earlier.length} others`,
    );
    return made;
  };
  const clock = { now: Date.now() };
  t.mock.method(Date, 'now', () => clock.now);
  // The takeover waits for a reply that came since the picker already when this one comes.
  for (const earlier of [[], ['the answer before']]) {
    const after = (await takeover(100, earlier)) + 1;
    for (let stopped = 1; stopped <= after; stopped++) await takeover(stopped, earlier);
  }
});
test('a reply that comes while a takeover waits for the one before it comes once, with the next turn running already', async (t) => {
  const f = await setup(t);
  const a = { ...agent(1), agent_status: 'working' };
  f.state.agents.push(a);
  const ref = await select(f.runtime, a.pane_id);
  f.state.replied(a.terminal_id, 'the answer');
  // The takeover has seen that reply when the agent claims it. Prompts wait in the agent's own queue, so it works on from turn to turn.
  let looks = 0;
  f.state.before = (method) => {
    if (method === 'agent.events.info' && ++looks === 2) f.state.replied(a.terminal_id, 'the second answer');
  };
  const { process, repliesIncomplete } = await f.runtime.attach(ref, 'op');
  assert.equal(repliesIncomplete, undefined);
  f.state.pages.set(f.runtime.store.get('process', process)!.log!, [
    fact(1, { type: 'reply', id: 'message', phase: 'final', text: 'the third answer' }),
    end(2),
  ]);
  f.state.replied(a.terminal_id, 'the third answer');
  a.agent_status = 'idle';
  await f.runtime.collect();
  assert.deepEqual(
    f.runtime.store.read().flatMap((e) => (e.type === 'reply' ? [e.text] : [])),
    ['the answer', 'the second answer', 'the third answer'],
  );
});
test('an agent that goes on reporting replies does not hold up its takeover', async (t) => {
  const { f, a, ref, told } = await runningTurn(t);
  const began = Date.now();
  const clock = { now: began };
  t.mock.method(Date, 'now', () => clock.now);
  const texts: string[] = [];
  f.state.before = (method) => {
    if (method === 'agent.events.open') f.state.before = () => undefined;
    if (method !== 'agent.events.info') return;
    clock.now += 2000;
    if (texts.length === 6) return;
    texts.push(`answer ${texts.length + 1}`);
    f.state.replied(a.terminal_id, texts.at(-1)!);
  };
  await f.runtime.attach(ref, 'op');
  assert.ok(clock.now - began < 12000, 'the control plane waits 12 seconds for a takeover');
  assert.deepEqual(
    told(),
    texts.map((text) => ['final', text]),
  );
});
for (const written of ['before', 'after'] as const)
  test(`a reply written ${written} a takeover opened its stream comes once when the client restarts before it is done`, async (t) => {
    const { f, ref, steps, told, onOpen } = await runningTurn(t);
    if (written === 'before') steps.write();
    // herdr opened the stream, but its answer is lost.
    f.state.after = (method, result) => {
      onOpen(method, result);
      return method === 'agent.events.open' ? null : undefined;
    };
    await assert.rejects(f.runtime.attach(ref, 'op'), { code: 'runtime_unreachable' });
    f.state.after = onOpen;
    if (written === 'after') steps.write();
    steps.stop();
    steps.end();
    await f.restart();
    await f.runtime.attach(ref, 'op');
    await f.runtime.collect();
    assert.deepEqual(
      told().filter(([kind]) => kind !== 'end'),
      [['final', 'the answer']],
    );
  });
test('a reply that says the same as the one before it comes too', async (t) => {
  const { f, a, ref, steps, told } = await runningTurn(t);
  f.state.replied(a.terminal_id, 'the answer');
  steps.write();
  await f.runtime.attach(ref, 'op');
  steps.stop();
  steps.end();
  await f.runtime.collect();
  assert.deepEqual(told(), [
    ['final', 'the answer'],
    ['final', 'the answer'],
    ['end', 'the answer'],
  ]);
});
test('a turn whose reply herdr lost when its server changed ends without one, and the agent takes the next input', async (t) => {
  const { f, ref, steps, told } = await runningTurn(t);
  steps.write();
  const { process } = await f.runtime.attach(ref, 'op');
  steps.stop();
  f.state.replies = [];
  steps.end();
  await f.runtime.collect();
  assert.deepEqual(told(), [['end', null]]);
  assert.deepEqual(await f.runtime.deliver(process, input), { delivered: true });
});
test('a turn that goes on after a reply in the stream and ends without another one does not repeat it', async (t) => {
  const { f, a, ref, steps, told } = await runningTurn(t);
  await f.runtime.attach(ref, 'op');
  // The Stop hook reports the reply and sends the agent back to work.
  const step = reply(1);
  f.state.pages.set(log, [step]);
  f.state.replied(a.terminal_id, 'hello');
  await f.runtime.collect();
  f.state.after = () => undefined;
  steps.end();
  f.state.pages.set(log, [
    step,
    fact(2, { type: 'turn.ended', reason: 'completed', evidence: 'task_complete', final: null }),
  ]);
  await f.runtime.collect();
  assert.deepEqual(told(), [
    ['progress', 'hello'],
    ['end', null],
  ]);
});
test('the end of the turn waits until herdr gives the reply', async (t) => {
  const { f, ref, steps, told } = await runningTurn(t);
  steps.write();
  await f.runtime.attach(ref, 'op');
  steps.stop();
  steps.end();
  f.state.before = (method) =>
    method === 'agent.replies' ? { error: { code: 'server_unavailable', message: 'busy' } } : undefined;
  await assert.rejects(f.runtime.collect());
  assert.deepEqual(told(), []);
  f.state.before = () => undefined;
  await f.runtime.collect();
  assert.deepEqual(told(), [
    ['final', 'the answer'],
    ['end', 'the answer'],
  ]);
});
for (const reported of [true, false])
  test(
    'a client that was away while the next turn ended too ' +
      (reported
        ? 'gives the reply to its own turn'
        : 'does not take the reply of that turn for a reply never reported'),
    async (t) => {
      const { f, a, ref, steps, told } = await runningTurn(t);
      steps.write();
      await f.runtime.attach(ref, 'op');
      if (reported) steps.stop();
      steps.end();
      const next = fact(2, { type: 'reply', id: 'next', phase: 'final', text: 'the next answer', turn_id: 'turn-2' });
      next.source_id[4] = 'turn-2';
      const nextEnd = fact(3, {
        type: 'turn.ended',
        reason: 'completed',
        evidence: 'task_complete',
        final: next.source_id,
        turn_id: 'turn-2',
      });
      nextEnd.source_id[4] = 'turn-2';
      f.state.replied(a.terminal_id, 'the next answer');
      f.state.pages.set(log, [...f.state.pages.get(log)!, next, nextEnd]);
      await f.runtime.collect();
      assert.deepEqual(told(), [
        ...(reported
          ? [
              ['final', 'the answer'],
              ['end', 'the answer'],
            ]
          : [['end', null]]),
        ['final', 'the next answer'],
        ['end', 'the next answer'],
      ]);
    },
  );
for (const fault of ['invalid_record', 'source_changed'])
  test(`a stream that replaces the one of a takeover after ${fault} repeats no reply`, async (t) => {
    const { f, a, ref, told } = await runningTurn(t);
    const { process } = await f.runtime.attach(ref, 'op');
    // A Stop hook sends the agent back to work twice, so one turn reports three replies.
    const texts = ['first', 'second', 'third'];
    f.state.pages.set(
      log,
      texts.map((text, i) => fact(i + 1, { type: 'reply', id: text, phase: 'final', text })),
    );
    for (const text of texts) f.state.replied(a.terminal_id, text);
    await f.runtime.collect();
    f.state.pause(log, fault);
    a.agent_status = 'idle';
    for (let i = 0; i < 4; i++) {
      await f.runtime.collect().catch(() => {});
      await f.runtime.retry(process).catch(() => {});
    }
    assert.notEqual(f.runtime.store.get('process', process)!.log, log);
    f.state.pause(f.runtime.store.get('process', process)!.log!, null);
    await f.runtime.collect();
    assert.deepEqual(await f.runtime.deliver(process, input), { delivered: true });
    assert.deepEqual(
      told().filter(([kind]) => kind === 'final'),
      texts.map((text) => ['final', text]),
    );
  });
test('a session that takes over a working agent tells its replies as final ones and knows the answer of the turn', async (t) => {
  const { f, a, ref, steps } = await runningTurn(t);
  for (const text of ['first', 'second']) f.state.replied(a.terminal_id, text);
  steps.write();
  const sessions = new Sessions({ database: ':memory:', runtime: () => f.runtime });
  sessions.start();
  t.after(() => sessions.stop());
  const told: SessionEvent[] = [];
  sessions.consume('watch', (e) => {
    told.push(e);
  });
  await sessions.open(
    { title: 'adopted', agent: { machine: 'm', adopt: ref } },
    { consumers: [{ consumer: { external: 'watch' }, types: ['reply', 'turn.ended'] }] },
  );
  await taken(sessions);
  steps.stop();
  steps.end();
  await f.runtime.collect();
  await taken(sessions);
  assert.deepEqual(
    told.map((e) =>
      e.type === 'reply' ? [e.phase, e.text] : e.type === 'turn.ended' ? [e.type, e.replied] : [e.type],
    ),
    [
      ['final', 'first'],
      ['final', 'second'],
      ['final', 'the answer'],
      ['turn.ended', true],
    ],
  );
});

// herdr saves its layout, the hidden panes of the runtime included. When its server starts anew, as after a reboot, it restores the panes
// under their names and resumes the conversation in each by itself, without the launch options of the runtime. On 2026-12-28 a machine was
// power-cycled: the runtime took the restored agents for someone else's, so three topics went on without their context, another
// conversation got two processes, and 13 agents that nobody used stayed.
const kept = '00000000-0000-4000-8000-00000000000a';
type Fixture = Awaited<ReturnType<typeof setup>>;
// This machine has the conversation kept, which is when a launch resumes it.
function haveTranscript(f: Fixture) {
  const dir = path.join(f.spec.cwd, '.codex', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  const meta = { payload: { cwd: f.spec.cwd } };
  fs.writeFileSync(path.join(dir, `rollout-${kept}.jsonl`), JSON.stringify(meta) + '\n');
}
// Starts an agent on the conversation kept, as the session layer does for the next input of a session.
function resume(f: Fixture, operation: string) {
  haveTranscript(f);
  return f.runtime.start({ ...f.spec, resume: kept }, operation);
}
// What each launch request that reached herdr asked for: the conversation to resume, or new. held is what the other agents of the machine
// were on at that moment, by terminal: a launch on one of these conversations makes a second process on it.
function watchLaunches(f: Fixture) {
  const launches: { on: string; held: string[] }[] = [];
  const before = f.state.before;
  f.state.before = (m, params) => {
    const forced = before(m, params);
    if (forced === undefined && m === 'agent.start_in_new_workspace')
      launches.push({
        on: params.args[0] === 'resume' ? params.args.at(-1) : 'new',
        held: f.state.agents.map((a) => a.terminal_id),
      });
    return forced;
  };
  return launches;
}
// The conversation that the process of operation went on with, as its started event tells the session layer.
const wentOnWith = (f: Fixture, process: string) =>
  f.runtime.store.read().flatMap((e) => (e.type === 'started' && e.process === process ? [e.resume] : []));
// herdr's server started anew after it had saved its layout, and the runtime has read the records of the processes that ended with it.
async function restartHerdr(f: Fixture) {
  f.state.saveLayout();
  f.state.restart();
  await f.runtime.collect();
}
const restored = {
  'reports its conversation': () => {},
  'reports no conversation yet': (a: any) => delete a.agent_session,
  'has no agent that herdr recognises yet': (a: any) => {
    delete a.agent_session;
    delete a.agent;
  },
};
for (const [state, arrange] of Object.entries(restored))
  test(`a conversation goes on after herdr restarted while its restored pane ${state}`, async (t) => {
    const f = await setup(t);
    const { process: old } = await resume(f, 'first');
    await restartHerdr(f);
    assert.equal(f.runtime.store.get('process', old)?.state, 'exited');
    arrange(f.state.agents[0]);
    const launches = watchLaunches(f);
    const { process: next } = await resume(f, 'second');
    assert.deepEqual(launches, [{ on: kept, held: [] }]);
    assert.deepEqual(f.state.closed, ['term1-restored']);
    assert.deepEqual(wentOnWith(f, next), [kept]);
    assert.deepEqual(await f.runtime.deliver(next, input), { delivered: true });
  });
test('a conversation that the process began goes on after herdr restarted while its restored pane reports none', async (t) => {
  const f = await setup(t);
  // The agent names its new conversation once it runs, which is before its journal opens.
  f.state.before = (m) => {
    if (m === 'agent.events.open') f.state.agents[0].agent_session.value = kept;
  };
  await f.runtime.start(f.spec, 'first');
  await restartHerdr(f);
  f.state.before = () => undefined;
  delete (f.state.agents[0] as any).agent_session;
  const launches = watchLaunches(f);
  const { process } = await resume(f, 'second');
  assert.deepEqual(launches, [{ on: kept, held: [] }]);
  assert.deepEqual(wentOnWith(f, process), [kept]);
});
test('a conversation that the agent changed to before the runtime heard of it goes on after herdr restarted', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'first');
  f.state.agents[0].agent_session.value = kept;
  await restartHerdr(f);
  const launches = watchLaunches(f);
  const { process } = await resume(f, 'second');
  assert.deepEqual(launches, [{ on: kept, held: [] }]);
  assert.deepEqual(wentOnWith(f, process), [kept]);
});
test('a conversation goes on after herdr restarted before the last records of its process are read', async (t) => {
  const f = await setup(t);
  await resume(f, 'first');
  f.state.saveLayout();
  f.state.restart();
  // The journal has not ended the log yet, and the runtime sees that the terminal is gone.
  f.state.pages.set(log, f.state.pages.get(log)!.slice(0, -1));
  await f.runtime.collect();
  const launches = watchLaunches(f);
  const { process } = await resume(f, 'second');
  assert.deepEqual(launches, [{ on: kept, held: [] }]);
  assert.deepEqual(wentOnWith(f, process), [kept]);
});
// herdr saves its layout 5 seconds after a change, so a pane that was closed right before the power went comes back.
const closedBefore: Record<string, (f: Fixture) => Promise<unknown>> = {
  'process was closed': async (f) => {
    const { process } = await resume(f, 'first');
    f.state.saveLayout();
    await f.runtime.close(process);
  },
  'start was cancelled': async (f) => {
    f.state.after = (m) => (m === 'agent.start_in_new_workspace' ? null : undefined);
    await assert.rejects(resume(f, 'first'), { code: 'runtime_unreachable' });
    f.state.after = () => undefined;
    f.state.saveLayout();
    // The agent that is cancelled has not reported its conversation yet.
    delete (f.state.agents[0] as any).agent_session;
    await f.runtime.cancel('first');
  },
};
for (const [reason, end] of Object.entries(closedBefore))
  test(`a conversation goes on when herdr restores a pane that was closed because its ${reason}`, async (t) => {
    const f = await setup(t);
    await end(f);
    assert.deepEqual(f.state.closed, ['term1']);
    f.state.restart();
    await f.runtime.collect();
    delete (f.state.agents[0] as any).agent_session;
    const launches = watchLaunches(f);
    const { process } = await resume(f, 'second');
    assert.deepEqual(launches, [{ on: kept, held: [] }]);
    assert.deepEqual(wentOnWith(f, process), [kept]);
  });
test('a conversation goes on when someone tried to take over its restored pane in vain', async (t) => {
  const f = await setup(t);
  await resume(f, 'first');
  await restartHerdr(f);
  f.state.before = (m) => (m === 'pane.set_remote_answers' ? { error: { code: 'pane_not_found' } } : undefined);
  await assert.rejects(f.runtime.attach(await select(f.runtime, 'w1:p1'), 'take'), { code: 'start_failed' });
  f.state.before = () => undefined;
  const launches = watchLaunches(f);
  const { process } = await resume(f, 'second');
  assert.deepEqual(launches, [{ on: kept, held: [] }]);
  assert.deepEqual(wentOnWith(f, process), [kept]);
});
test('a session keeps its conversation across a restart of herdr', async (t) => {
  const f = await setup(t);
  const sessions = new Sessions({ database: ':memory:', runtime: () => f.runtime });
  sessions.start();
  t.after(() => sessions.stop());
  haveTranscript(f);
  const start = { ...f.spec, resume: kept };
  const { session } = await sessions.open({ title: 'topic', agent: { machine: 'm', start } });
  const told: string[] = [];
  await sessions.subscribe(session, { external: 'thread' }, ['resume.failed']);
  sessions.consume('thread', (e) => {
    told.push(e.type);
  });
  await sessions.send(session, { id: 'a', text: 'first' });
  await taken(sessions);
  await restartHerdr(f);
  await taken(sessions);
  await sessions.send(session, { id: 'b', text: 'second' });
  await taken(sessions);
  assert.deepEqual(f.state.inputs, ['first', 'second']);
  assert.equal((await sessions.get(session)).conversation, kept);
  assert.deepEqual(told, []);
  assert.equal(f.state.agents.filter((a) => a.agent_session.value === kept).length, 1);
});
test('a start waits while the runtime still takes the process of the restored pane for live', async (t) => {
  const f = await setup(t);
  await resume(f, 'first');
  f.state.saveLayout();
  // The runtime has not read anything since herdr restarted.
  f.state.restart();
  const launches = watchLaunches(f);
  await assert.rejects(resume(f, 'second'), { code: 'runtime_unreachable' });
  assert.deepEqual([launches, f.state.closed], [[], []]);
  await f.runtime.collect();
  const { process } = await resume(f, 'second');
  assert.deepEqual(launches, [{ on: kept, held: [] }]);
  assert.deepEqual(wentOnWith(f, process), [kept]);
});

// herdr goes away right after it answered the first request of method that follows the close of a pane.
function goesAway(f: Fixture, method: string) {
  const { socket } = f.api;
  f.state.after = (m) => {
    if (m === method && f.state.closed.length && fs.existsSync(socket)) fs.renameSync(socket, `${socket}.off`);
    return undefined;
  };
}
// What interrupts the start between the first look at the restored pane and the launch. Every one of them ends the same way: a retry of the
// operation goes on with the conversation, in the only process on it.
const interruptions: Record<string, (f: Fixture) => void> = {
  'herdr goes away before it closes the pane': (f) => {
    f.state.before = (m) => (m === 'agent.control' ? null : undefined);
  },
  'the answer to the close is lost': (f) => {
    f.state.after = (m) => (m === 'pane.close' ? null : undefined);
  },
  'herdr refuses to close the pane': (f) => {
    f.state.before = (m) => (m === 'agent.control' ? { error: { code: 'confirmation_required' } } : undefined);
  },
  'herdr restarts once more as the pane closes': (f) => {
    f.state.before = (m) => {
      if (m === 'agent.control' && !f.state.agents[0].terminal_id.endsWith('-restored2')) f.state.restart();
      return undefined;
    };
  },
  'herdr goes away between the close and the launch': (f) => goesAway(f, 'session.snapshot'),
  'herdr goes away right before the launch': (f) => goesAway(f, 'agent.events.info'),
};
for (const [interruption, arrange] of Object.entries(interruptions))
  test(`a retry of the start resumes the conversation when ${interruption}`, async (t) => {
    const f = await setup(t);
    await resume(f, 'first');
    await restartHerdr(f);
    arrange(f);
    const launches = watchLaunches(f);
    await assert.rejects(resume(f, 'second'), { code: 'runtime_unreachable' });
    assert.deepEqual(launches, []);
    f.state.before = f.state.after = () => undefined;
    if (fs.existsSync(`${f.api.socket}.off`)) fs.renameSync(`${f.api.socket}.off`, f.api.socket);
    const again = watchLaunches(f);
    // The client may have restarted as well before the control plane asks again.
    await f.restart();
    const { process } = await resume(f, 'second');
    assert.deepEqual(again, [{ on: kept, held: [] }]);
    assert.deepEqual(wentOnWith(f, process), [kept]);
    assert.equal(new Set(f.state.closed).size, f.state.closed.length);
  });
test('a start goes on when the restored pane is gone by the time it is closed', async (t) => {
  const f = await setup(t);
  await resume(f, 'first');
  await restartHerdr(f);
  f.state.before = (m) => {
    if (m === 'agent.control' && f.state.agents[0]?.terminal_id === 'term1-restored') f.state.agents = [];
  };
  const launches = watchLaunches(f);
  const { process } = await resume(f, 'second');
  assert.deepEqual(launches, [{ on: kept, held: [] }]);
  assert.deepEqual(wentOnWith(f, process), [kept]);
});
test('a retry of the start resumes the conversation when the client is killed between the close and the launch', async (t) => {
  const f = await setup(t);
  await resume(f, 'first');
  await restartHerdr(f);
  await f.runtime.stop();
  // The runtime runs git as it prepares the launch, which is after it closed the pane. This git kills the client.
  const bin = path.join(f.spec.cwd, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'git'), '#!/bin/sh\nkill -9 $PPID\n', { mode: 0o700 });
  const options = { ...f.options, env: { ...f.options.env, PATH: `${bin}:/usr/bin:/bin` } };
  const spec = { ...f.spec, instructions: 'be brief', resume: kept };
  const program = `
    import { DurableRuntime } from './durable-runtime.ts';
    const runtime = await DurableRuntime.open({ ...${JSON.stringify(options)}, log: () => {} });
    await runtime.start(${JSON.stringify(spec)}, 'second');
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', program], {
    cwd: import.meta.dirname,
    stdio: 'inherit',
  });
  assert.equal(await new Promise((resolve) => child.once('exit', (_, signal) => resolve(signal))), 'SIGKILL');
  assert.deepEqual(f.state.closed, ['term1-restored']);
  const launches = watchLaunches(f);
  await f.restart();
  const { process: next } = await f.runtime.start(spec, 'second');
  assert.deepEqual(launches, [{ on: kept, held: [] }]);
  assert.deepEqual(wentOnWith(f, next), [kept]);
});

test('a start whose preparation does not finish fails for good, so that it does not hold up the machine at every retry', async (t) => {
  const f = await setup(t);
  await f.runtime.stop();
  const bin = path.join(f.spec.cwd, 'bin');
  const runs = path.join(f.spec.cwd, 'runs');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\necho run >> '${runs}'\nexec sleep 600\n`, { mode: 0o700 });
  f.options.env = { ...f.options.env, PATH: `${bin}:/usr/bin:/bin` } as typeof f.options.env;
  await f.restart();
  const spec = { ...f.spec, kind: 'claude' as const };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const start = assert.rejects(f.runtime.start(spec, 'op'), { code: 'start_failed' });
  while (!fs.existsSync(runs)) await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(60000);
  await start;
  t.mock.timers.reset();
  await assert.rejects(f.runtime.start(spec, 'op'), { code: 'start_failed' });
  assert.equal(fs.readFileSync(runs, 'utf8'), 'run\n');
  assert.ok(!f.api.requests.some((r) => r.method === 'agent.start_in_new_workspace'));
});

test('the panes that herdr restored go away without any input, and the agents of others stay', async (t) => {
  const f = await setup(t, true);
  for (const operation of ['one', 'two', 'three']) await f.runtime.start(f.spec, operation);
  // Someone's own agent, and one of another runtime, whose names look like those of this one.
  f.state.agents.push(agent(7), { ...agent(8, 'n' + 'a'.repeat(30)), hidden: true } as ReturnType<typeof agent>);
  await eventually(() => f.state.waits.size === 3);
  f.state.saveLayout();
  f.state.restart();
  // The client notices that herdr is another server only as its reads are tried again, 5 seconds later.
  for (let i = 0; i < 300 && f.state.agents.length > 2; i++) await delay(50);
  assert.deepEqual(f.state.closed.toSorted(), ['term1-restored', 'term2-restored', 'term3-restored']);
  assert.deepEqual(
    f.state.agents.map((a) => a.terminal_id),
    ['term7-restored', 'term8-restored'],
  );
});
test('a client that stopped before it closed a restored pane closes it after its next start', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'op');
  await restartHerdr(f);
  assert.deepEqual(f.state.closed, []);
  f.options.automatic = true;
  await f.restart();
  // The client lists the agents once it is connected.
  await f.runtime.processes();
  await eventually(() => f.state.closed.length > 0);
  assert.deepEqual(f.state.closed, ['term1-restored']);
});
test('a restored pane that herdr does not close holds up neither the others nor its next try', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'one');
  await f.runtime.start(f.spec, 'two');
  await restartHerdr(f);
  let refusals = 0;
  f.state.before = (m, params) =>
    m === 'agent.control' && params.terminal_id === 'term1-restored' && refusals++ === 0
      ? { error: { code: 'confirmation_required' } }
      : undefined;
  f.options.automatic = true;
  await f.restart();
  await f.runtime.processes();
  await eventually(() => f.state.closed.includes('term2-restored'));
  assert.equal(refusals, 1);
  for (let i = 0; i < 300 && f.state.agents.length; i++) await delay(50);
  assert.deepEqual(f.state.closed, ['term2-restored', 'term1-restored']);
});

// What the runtime must leave alone: an agent on terminal. When it is on the conversation that the next start asks for, the start goes on a
// new conversation, as it does with any agent that is not the runtime's to close.
//
// The runtime also closes restored panes on its own. Each test has one that it must close, from the process marker, the first one started.
// It is put behind the agent in question, so that once it is closed, that agent was passed over.
async function leftAlone(f: Fixture, terminal: string) {
  const launches = watchLaunches(f);
  const held = f.state.agents.some((a) => a.agent_session.value === kept);
  const { process } = await resume(f, 'next');
  assert.deepEqual(
    launches.map((launch) => launch.on),
    [held ? 'new' : kept],
  );
  assert.deepEqual(wentOnWith(f, process), [held ? undefined : kept]);
  assert.deepEqual(f.state.closed, []);
  const marker = f.state.agents.findIndex((a) => a.terminal_id.startsWith('term1-restored'));
  f.state.agents.push(...f.state.agents.splice(marker, 1));
  const { terminal_id } = f.state.agents.at(-1)!;
  f.options.automatic = true;
  await f.restart();
  await f.runtime.processes();
  await eventually(() => f.state.closed.includes(terminal_id));
  assert.deepEqual(f.state.closed, [terminal_id]);
  assert.ok(f.state.agents.some((a) => a.terminal_id === terminal));
}
const others = {
  'someone has the conversation open in a terminal of their own': agent(7),
  'another runtime has the conversation open in a hidden pane of its own': {
    ...agent(7, 'n' + 'a'.repeat(30)),
    hidden: true,
  },
};
for (const [case_, other] of Object.entries(others))
  test(`nothing of others is closed when ${case_}`, async (t) => {
    const f = await setup(t);
    await f.runtime.start(f.spec, 'marker');
    f.state.agents.push({ ...other, agent_session: { value: kept } });
    await restartHerdr(f);
    await leftAlone(f, 'term7-restored');
  });
test('an agent of another runtime is never closed when its pane has the ID that one of this runtime had', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'marker');
  const { process } = await resume(f, 'closed');
  await f.runtime.close(process);
  f.state.closed.length = 0;
  const other = { ...agent(7, 'n' + 'a'.repeat(30)), pane_id: 'w2:p1', agent_session: { value: kept } };
  f.state.agents.push(other);
  await restartHerdr(f);
  await leftAlone(f, 'term7-restored');
});
test('an agent that goes on in its terminal is never closed, also when the runtime has given up on it', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'marker');
  await restartHerdr(f);
  const { process } = await resume(f, 'first');
  // Someone turned the remote answers off, so the agent is no longer the runtime's, although it runs on.
  f.state.agents[1].remote_answers = false;
  assert.deepEqual(await f.runtime.deliver(process, input), { delivered: false, reason: 'gone' });
  const now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now + 60000);
  await f.runtime.collect();
  clock.mock.restore();
  assert.equal(f.runtime.store.get('process', process)?.state, 'exited');
  await leftAlone(f, 'term2');
});
test('an agent that a live handoff of herdr carries over goes on', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'marker');
  await restartHerdr(f);
  const { process } = await resume(f, 'carried');
  // The new server imports the running process under its terminal ID (see from_handoff_fd in restore_tab of herdr).
  f.state.info.server_instance = 'successor';
  await f.runtime.collect();
  await leftAlone(f, 'term2');
  assert.deepEqual(await f.runtime.deliver(process, input), { delivered: true });
});
test('an agent that was let go of stays in its terminal, also after herdr restarted', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'marker');
  const { process } = await resume(f, 'released');
  await f.runtime.detach(process);
  await restartHerdr(f);
  await leftAlone(f, 'term2-restored');
});
test('an agent that was being let go of as herdr went down stays in its restored terminal', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'marker');
  const { process } = await resume(f, 'released');
  f.state.after = (m) => (m === 'pane.set_remote_answers' ? null : undefined);
  await assert.rejects(f.runtime.detach(process), { code: 'runtime_unreachable' });
  f.state.after = () => undefined;
  // The runtime has not read the last records of the process when the next start comes.
  f.state.saveLayout();
  f.state.restart();
  await leftAlone(f, 'term2-restored');
});
// herdr gives a pane another ID when it moves to another workspace. The terminal ID stays.
const move = (f: Fixture) => (f.state.agents[1].pane_id = 'w9:p1');
const changeConversation = (f: Fixture) => (f.state.agents[1].agent_session.value = 'another');
const takeovers: Record<string, (f: Fixture, detach: () => Promise<void>) => Promise<unknown>> = {
  'goes on': async () => {},
  'goes on in another place': async (f) => move(f),
  'was let go of': async (_, detach) => detach(),
  'was let go of, and the pane moved': async (f, detach) => detach().then(() => move(f)),
  'was let go of, the pane moved, and herdr restarted': async (f, detach) => {
    await detach();
    move(f);
    await restartHerdr(f);
  },
  'was let go of, all but the name changed, and herdr restarted twice': async (f, detach) => {
    await detach();
    move(f);
    changeConversation(f);
    await restartHerdr(f);
    await restartHerdr(f);
  },
};
for (const [state, arrange] of Object.entries(takeovers))
  test(`a restored pane that someone took over is never closed: the takeover ${state}`, async (t) => {
    const f = await setup(t);
    await f.runtime.start(f.spec, 'marker');
    await resume(f, 'first');
    await restartHerdr(f);
    const { process } = await f.runtime.attach(await select(f.runtime, 'w2:p1'), 'take');
    await arrange(f, () => f.runtime.detach(process));
    await leftAlone(f, f.state.agents[1].terminal_id);
  });

test('a restored pane is closed although an agent of someone else had its pane ID meanwhile', async (t) => {
  const f = await setup(t);
  const { process } = await resume(f, 'first');
  f.state.saveLayout();
  await f.runtime.close(process);
  f.state.endLogs();
  await f.runtime.collect();
  // herdr counts its workspaces anew from the layout on disk after a power cut, so an ID can come twice.
  f.state.agents.push({ ...agent(5), name: undefined, pane_id: 'w1:p1' } as any);
  const taken = await f.runtime.attach(await select(f.runtime, 'w1:p1'), 'take');
  await f.runtime.detach(taken.process);
  f.state.restart();
  await f.runtime.collect();
  const launches = watchLaunches(f);
  await resume(f, 'second');
  assert.deepEqual(launches, [{ on: kept, held: [] }]);
});

// herdr writes the name of an agent to disk only once the agent is ready, but its conversation at once. Nothing proves then that the pane
// is the runtime's.
test('a restored pane that herdr had saved without its name is left alone', async (t) => {
  const f = await setup(t);
  await f.runtime.start(f.spec, 'marker');
  const ready = Promise.withResolvers<void>();
  f.state.ready = ready.promise;
  const start = assert.rejects(resume(f, 'first'), { code: 'runtime_unreachable' });
  await eventually(() => f.state.agents.length === 2);
  f.state.saveLayout();
  f.state.restart();
  await start;
  f.state.ready = undefined;
  await leftAlone(f, 'term2-restored');
});

// Between the input that asks for an agent and the agent that is registered, the client, herdr or the connection can go away at any point.
// Each point is a request of the start: one that herdr does not get any more (before), or whose answer the client does not get (after).
const points: Record<string, ['before' | 'after', method: string, now?: (f: Fixture) => boolean]> = {
  'the launch reaches herdr': ['before', 'agent.start_in_new_workspace'],
  'the launch is answered': ['after', 'agent.start_in_new_workspace'],
  'the launched agent is looked up': ['before', 'session.snapshot', (f) => launchCount(f) > 0],
  'the agent is claimed': ['before', 'agent.control'],
  'the claim is answered': ['after', 'pane.set_remote_answers'],
  'the journal is opened': ['before', 'agent.events.open'],
  'the opened journal is answered': ['after', 'agent.events.open'],
  'the first records are read': ['before', 'agent.events'],
  'the agent is looked up for the last time': [
    'before',
    'session.snapshot',
    (f) => f.api.requests.some((r) => r.method === 'agent.events.open'),
  ],
};
const launchCount = (f: Fixture) => f.api.requests.filter((r) => r.method === 'agent.start_in_new_workspace').length;
// Loses the connection at point, for good. The function that it returns brings it back.
function loseConnection(f: Fixture, point: string) {
  const [side, method, now = () => true] = points[point];
  let gone = false;
  const at = (here: string) => (m: string) => {
    gone ||= side === here && m === method && now(f);
    return gone ? null : undefined;
  };
  [f.state.before, f.state.after] = [at('before'), at('after')];
  return () => {
    f.state.before = f.state.after = () => undefined;
  };
}
const herdrs: Record<string, (f: Fixture) => void> = {
  'herdr goes on': () => {},
  'herdr restarts with the pane': (f) => {
    f.state.saveLayout();
    f.state.restart();
  },
  'herdr restarts without the pane': (f) => f.state.restart(),
  'herdr hands over to another server': (f) => f.state.handoff(),
  'herdr restarts and then hands over': (f) => {
    f.state.saveLayout();
    f.state.restart();
    f.state.handoff();
  },
};
// A session whose agent left when it was idle gets an input. arrange interferes with the start of the next agent; what it returns runs once
// the first try of that start is over. The input must reach the conversation of the session, in one agent.
async function inputArrives(t: test.TestContext, arrange: (f: Fixture) => void | (() => Promise<void> | void)) {
  const f = await setup(t);
  const sessions = new Sessions({ database: ':memory:', runtime: () => f.runtime });
  sessions.start();
  t.after(() => sessions.stop());
  haveTranscript(f);
  const start = { ...f.spec, resume: kept };
  const { session } = await sessions.open({ title: 'topic', agent: { machine: 'm', start } });
  await taken(sessions);
  await f.runtime.close(f.runtime.store.records()[0].process);
  f.state.endLogs();
  await f.runtime.collect();
  await taken(sessions);
  assert.deepEqual(f.state.agents, []);
  f.api.requests.length = 0;
  const failed: string[] = [];
  await sessions.subscribe(session, { external: 'thread' }, ['resume.failed']);
  sessions.consume('thread', (e) => {
    failed.push(e.type);
  });
  const next = arrange(f);
  await sessions.send(session, { id: 'a', text: 'the input' });
  await taken(sessions);
  await next?.();
  for (let i = 0; i < 10 && !f.state.inputs.length; i++) {
    await f.runtime.collect().catch(() => {});
    await sessions.tick();
    await taken(sessions);
  }
  assert.deepEqual(f.state.inputs, ['the input']);
  assert.deepEqual(failed, []);
  assert.equal((await sessions.get(session)).conversation, kept);
  // The agent that has the input is one that the runtime launched, with its own options, and the only one.
  assert.deepEqual(
    (f.state.agents as ReturnType<typeof agent>[]).map((a) => [
      a.agent_session.value,
      a.terminal_id.includes('restored'),
      a.remote_answers,
    ]),
    [[kept, false, true]],
  );
}
for (const point of Object.keys(points))
  for (const [fate, then] of Object.entries(herdrs)) {
    // Whether a launch request that was lost on the way has reached herdr can only be told once herdr is another server. As long as it is
    // the same, the runtime does not launch again (see the test of the uncertain launch).
    if (point !== 'the launch reaches herdr' || fate !== 'herdr goes on')
      for (const client of ['goes on', 'restarts'])
        test(`an input gets its conversation in one agent when the connection is lost before ${point}, ${fate} and the client ${client}`, (t) =>
          inputArrives(t, (f) => {
            const reconnect = loseConnection(f, point);
            return async () => {
              assert.deepEqual(f.state.inputs, []);
              then(f);
              reconnect();
              if (client === 'restarts') await f.restart();
            };
          }));
    // herdr can also change so fast that the client loses no request.
    if (fate !== 'herdr goes on')
      test(`an input gets its conversation in one agent when ${fate} right before ${point}`, (t) =>
        inputArrives(t, (f) => {
          const [side, method, now = () => true] = points[point];
          let done = false;
          f.state[side] = (m: string) => {
            if (done || m !== method || !now(f)) return;
            done = true;
            then(f);
          };
        }));
  }
test('an agent that dies on the same server of herdr before it is registered fails its start for good', async (t) => {
  const f = await setup(t);
  f.state.before = (m) => (m === 'agent.control' ? null : undefined);
  await assert.rejects(resume(f, 'op'), { code: 'runtime_unreachable' });
  f.state.before = () => undefined;
  f.state.agents = [];
  await assert.rejects(resume(f, 'op'), { code: 'start_failed' });
  await assert.rejects(resume(f, 'op'), { code: 'start_failed' });
  assert.equal(launchCount(f), 1);
});
test('a start whose launch answer was lost takes the agent also when the client comes back after the deadline', async (t) => {
  const f = await setup(t);
  f.state.after = (m) => (m === 'agent.start_in_new_workspace' ? null : undefined);
  await assert.rejects(resume(f, 'op'), { code: 'runtime_unreachable' });
  f.state.after = () => undefined;
  await f.runtime.stop();
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 600000);
  await f.restart();
  const { process } = await resume(f, 'op');
  assert.deepEqual(wentOnWith(f, process), [kept]);
  assert.deepEqual(f.state.closed, []);
  assert.equal(launchCount(f), 1);
});
// A client up to 44ee02c saved neither the server that got the launch nor, before the answer, the terminal.
for (const then of ['takes over the agent', 'is cancelled'])
  test(`a start that an older client left waiting for its answer ${then} after the update`, async (t) => {
    const f = await setup(t);
    f.state.after = (m) => (m === 'agent.start_in_new_workspace' ? null : undefined);
    await assert.rejects(resume(f, 'op'), { code: 'runtime_unreachable' });
    f.state.after = () => undefined;
    const { store } = f.runtime;
    const { server, terminal, ref, ...older } = store.get('operation', 'op')!;
    store.tx(() => store.save(older));
    await f.restart();
    if (then === 'is cancelled') {
      await f.runtime.cancel('op');
      assert.deepEqual(f.state.closed, ['term1']);
    } else {
      const { process } = await resume(f, 'op');
      assert.deepEqual(wentOnWith(f, process), [kept]);
      assert.deepEqual(f.state.closed, []);
    }
    assert.equal(launchCount(f), 1);
  });
for (const point of ['the launch is answered', 'the agent is claimed'])
  test(`a start that is cancelled leaves no pane when herdr restarted after the connection was lost before ${point}`, async (t) => {
    const f = await setup(t);
    const reconnect = loseConnection(f, point);
    await assert.rejects(resume(f, 'op'), { code: 'runtime_unreachable' });
    reconnect();
    f.state.saveLayout();
    f.state.restart();
    await f.runtime.cancel('op');
    await assert.rejects(resume(f, 'op'), { code: 'start_failed' });
    f.options.automatic = true;
    await f.restart();
    await f.runtime.processes();
    await eventually(() => !f.state.agents.length);
    assert.equal(launchCount(f), 1);
  });

// herdr answers a launch once the agent is ready for prompts, which takes seconds, up to a minute. The fixture is at that point: herdr
// lists the agent, and the runtime waits for the answer.
async function launching(f: Fixture, launch = () => resume(f, 'op')) {
  const ready = Promise.withResolvers<void>();
  f.state.ready = ready.promise;
  const start = launch().then(
    () => 'started',
    (e) => e.code,
  );
  // The runtime notes which terminal it is as soon as herdr lists it.
  await eventually(() => f.runtime.store.get('operation', 'op')?.terminal === 'term1').catch((e) => {
    ready.resolve();
    throw e;
  });
  return { start, ready };
}
test('a live handoff of herdr while an agent starts loses neither the agent nor its conversation', async (t) => {
  const f = await setup(t);
  const launches = watchLaunches(f);
  const { start, ready } = await launching(f);
  f.state.handoff();
  assert.equal(await start, 'runtime_unreachable');
  assert.equal(f.state.agents[0].name, undefined);
  // The new server does not know that the agent still starts, and would type a prompt into it. The start waits.
  await assert.rejects(resume(f, 'op'), { code: 'runtime_unreachable' });
  ready.resolve();
  await eventually(() => f.state.agents[0].agent_status === 'idle');
  const { process } = await resume(f, 'op');
  assert.deepEqual(launches, [{ on: kept, held: [] }]);
  assert.deepEqual(f.state.closed, []);
  assert.deepEqual(wentOnWith(f, process), [kept]);
  assert.deepEqual(await f.runtime.deliver(process, input), { delivered: true });
});
test('an agent that the new server of herdr does not recognize yet after a live handoff is not launched again', async (t) => {
  const f = await setup(t);
  const { start, ready } = await launching(f, () => f.runtime.start(f.spec, 'op'));
  f.state.handoff();
  assert.equal(await start, 'runtime_unreachable');
  await assert.rejects(f.runtime.start(f.spec, 'op'), { code: 'runtime_unreachable' });
  ready.resolve();
  await eventually(() => f.state.agents[0].agent_status === 'idle');
  await f.runtime.start(f.spec, 'op');
  assert.equal(launchCount(f), 1);
  assert.deepEqual(f.state.closed, []);
});
test('an agent that does not get ready in time after a live handoff of herdr is closed', async (t) => {
  const f = await setup(t);
  const { start } = await launching(f);
  f.state.handoff();
  assert.equal(await start, 'runtime_unreachable');
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 90000);
  await assert.rejects(resume(f, 'op'), { code: 'start_failed', message: 'launch_timeout' });
  assert.deepEqual(f.state.closed, ['term1']);
});
for (const [spec, launch] of Object.entries({
  'that resumes a conversation': resume,
  // The new server does not recognize the agent yet.
  'of a new conversation': (f: Fixture, operation: string) => f.runtime.start(f.spec, operation),
}))
  test(`a start ${spec} leaves no pane when it is cancelled after a live handoff of herdr`, async (t) => {
    const f = await setup(t);
    const { start } = await launching(f, () => launch(f, 'op'));
    f.state.handoff();
    assert.equal(await start, 'runtime_unreachable');
    await f.runtime.cancel('op');
    assert.deepEqual(f.state.closed, ['term1']);
  });

// The launch answer was lost on a server of herdr that goes on, and the runtime knows the terminal of the start. What becomes of the start
// depends on what herdr lists there. herdr keeps its name on the agent until the process ends, another program runs there or the agent was
// not ready in time, and says launch_pending until the agent was idle for the first time. An agent that asks something as it starts is
// pending until someone answers it (see reconcile_managed_agent_at in src/terminal/state.rs of herdr).
type Fate = 'waits' | 'registered' | 'closed' | 'left alone';
const moments = { 'before the deadline': 0, 'after the deadline': 1, 'when it is cancelled': 2 };
const pending = { launch_pending: true };
const nameless = { name: undefined };
const sights: Record<string, [listed: object, ...fates: Fate[]]> = {
  'its name and no kind yet': [{ ...pending, agent: undefined, agent_status: 'unknown' }, 'waits', 'closed', 'closed'],
  'its name, still starting': [{ ...pending, agent_status: 'working' }, 'waits', 'closed', 'closed'],
  'its name, idle but not ready yet': [pending, 'waits', 'closed', 'closed'],
  'its name, blocked as it starts': [{ ...pending, agent_status: 'blocked' }, 'waits', 'closed', 'closed'],
  'its name, ready': [{}, 'registered', 'registered', 'closed'],
  'its name, ready and working': [{ agent_status: 'working' }, 'registered', 'registered', 'closed'],
  'its name, ready and blocked': [{ agent_status: 'blocked' }, 'registered', 'registered', 'closed'],
  'its name, ready, and no kind for a moment': [{ agent: undefined }, 'waits', 'closed', 'closed'],
  'its name and another conversation': [{ agent_session: { value: 'another' } }, 'closed', 'closed', 'closed'],
  'no name, idle': [nameless, 'registered', 'registered', 'closed'],
  'no name, working': [{ ...nameless, agent_status: 'working' }, 'waits', 'closed', 'closed'],
  'no name, blocked': [{ ...nameless, agent_status: 'blocked' }, 'waits', 'closed', 'closed'],
  'no name and another kind': [{ ...nameless, agent: 'claude' }, 'closed', 'closed', 'closed'],
  'no agent, only the pane': [{ ...nameless, unrecognized: true }, 'closed', 'closed', 'closed'],
  'the name of another agent': [{ name: 'another' }, 'left alone', 'left alone', 'left alone'],
  'the name of another agent and no kind': [
    { name: 'another', agent: undefined },
    'left alone',
    'left alone',
    'left alone',
  ],
};
for (const [sight, [listed, ...fates]] of Object.entries(sights))
  for (const [moment, at] of Object.entries(moments))
    for (const client of ['goes on', 'restarts'])
      test(`a start whose answer was lost: herdr lists ${sight}, ${moment}, the client ${client}: ${fates[at]}`, async (t) => {
        const f = await setup(t);
        const { start } = await launching(f);
        f.state.disconnect();
        assert.equal(await start, 'runtime_unreachable');
        const [a] = f.state.agents;
        const { name } = a;
        const ready = { launch_pending: undefined, agent: 'codex', agent_status: 'idle' };
        Object.assign(a, ready, listed);
        const now = Date.now();
        t.mock.method(Date, 'now', () => now + (at === 1 ? 90000 : 0));
        if (client === 'restarts') await f.restart();
        const fate = fates[at];
        if (at === 2) await f.runtime.cancel('op');
        else {
          const outcome = await resume(f, 'op').then(
            () => 'started',
            (e) => e.code,
          );
          const codes: Record<string, string> = { waits: 'runtime_unreachable', registered: 'started' };
          assert.equal(outcome, codes[fate] ?? 'start_failed');
        }
        assert.deepEqual(f.state.closed, fate === 'closed' ? ['term1'] : []);
        if (fate !== 'closed') assert.equal(a.remote_answers, fate === 'registered');
        if (fate === 'waits') {
          Object.assign(a, ready, { name });
          const { process } = await resume(f, 'op');
          assert.deepEqual(await f.runtime.deliver(process, input), { delivered: true });
        }
        assert.equal(launchCount(f), 1);
      });
test('a start that is cancelled before the runtime knows its terminal closes the agent, also when herdr lists no kind yet', async (t) => {
  const f = await setup(t);
  f.state.after = (m) => (m === 'agent.start_in_new_workspace' ? null : undefined);
  await assert.rejects(resume(f, 'op'), { code: 'runtime_unreachable' });
  f.state.after = () => undefined;
  Object.assign(f.state.agents[0], pending, { agent: undefined, agent_status: 'unknown' });
  await f.runtime.cancel('op');
  assert.deepEqual(f.state.closed, ['term1']);
});
test('a cancelled start that nobody saw for a while closes its agent when herdr lists it after all', async (t) => {
  const f = await setup(t);
  f.state.before = (m) => (m === 'agent.start_in_new_workspace' ? null : undefined);
  await assert.rejects(resume(f, 'op'), { code: 'runtime_unreachable' });
  f.state.before = () => undefined;
  await f.runtime.cancel('op');
  f.state.agents.push(agent(1, f.runtime.store.get('operation', 'op')?.name));
  await f.runtime.stop();
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 600000);
  await f.restart();
  assert.deepEqual(f.state.closed, ['term1']);
});
test('an agent whose kind herdr does not list right as it is registered goes on', async (t) => {
  const f = await setup(t);
  f.state.before = (m) => {
    if (m !== 'session.snapshot') return;
    const opened = f.api.requests.some((r) => r.method === 'agent.events.open');
    Object.assign(f.state.agents[0] ?? {}, { agent: opened ? undefined : 'codex' });
  };
  const { process } = await resume(f, 'op');
  f.state.before = () => undefined;
  f.state.agents[0].agent = 'codex';
  assert.deepEqual(await f.runtime.deliver(process, input), { delivered: true });
});
// Moves the pane of the first agent to another workspace right before the first request of operation reaches herdr.
function moveBefore(f: Fixture, operation: string) {
  let moved = false;
  f.state.before = (m, params) => {
    if (m !== 'agent.control' || params.operation !== operation || moved) return;
    moved = true;
    f.state.agents[0].pane_id = 'w9:p1';
  };
}
test('a start whose pane moves right before it is claimed leaves no agent behind when it fails', async (t) => {
  const f = await setup(t);
  moveBefore(f, 'pane.set_remote_answers');
  await assert.rejects(resume(f, 'op'), { code: 'start_failed' });
  assert.deepEqual(f.state.closed, ['term1']);
});
test('a cancelled start whose pane moves right before it is closed is closed at the next try', async (t) => {
  const f = await setup(t);
  const { start } = await launching(f);
  f.state.disconnect();
  assert.equal(await start, 'runtime_unreachable');
  moveBefore(f, 'pane.close');
  await f.runtime.cancel('op');
  assert.deepEqual(f.state.closed, []);
  await f.runtime.collect();
  assert.deepEqual(f.state.closed, ['term1']);
});
test('an agent that does not get ready in time is closed, so that it does not keep the conversation', async (t) => {
  const f = await setup(t);
  const { start, ready } = await launching(f);
  // herdr takes the name back from an agent that is not ready in time and leaves it open (see NotReady in src/api/agent_start.rs).
  delete (f.state.agents[0] as any).name;
  f.state.after = (m) => (m === 'agent.start_in_new_workspace' ? { error: { code: 'timeout' } } : undefined);
  ready.resolve();
  assert.equal(await start, 'start_failed');
  assert.deepEqual(f.state.closed, ['term1']);
});

// Preparing a launch runs git and the CLI, for up to a minute. git waits here until the test has done what happens meanwhile.
async function preparing(f: Fixture, operation: string, meanwhile: () => void) {
  const bin = path.join(f.spec.cwd, 'bin');
  const [runs, goOn] = ['runs', 'go-on'].map((name) => path.join(f.spec.cwd, name));
  fs.mkdirSync(bin);
  const wait = `while [ ! -e '${goOn}' ]; do sleep 0.01; done`;
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\ntouch '${runs}'\n${wait}\nexit 1\n`, { mode: 0o700 });
  const { env } = f.options;
  Object.assign(f.options, { env: { ...env, PATH: `${bin}:/usr/bin:/bin` } });
  haveTranscript(f);
  const start = f.runtime.start({ ...f.spec, instructions: 'be brief', resume: kept }, operation).then(
    () => 'started',
    (e) => e.code,
  );
  await eventually(() => fs.existsSync(runs));
  meanwhile();
  fs.writeFileSync(goOn, '');
  const outcome = await start;
  Object.assign(f.options, { env });
  return outcome;
}
for (const [state, arrange] of Object.entries(restored))
  test(`a conversation gets one agent when herdr restarts while its launch is prepared and the closed pane is back and ${state}`, async (t) => {
    const f = await setup(t);
    await resume(f, 'first');
    await restartHerdr(f);
    const launches = watchLaunches(f);
    // herdr has not saved yet that the pane is closed.
    const start = preparing(f, 'second', () => {
      f.state.restart();
      arrange(f.state.agents[0]);
    });
    assert.equal(await start, 'runtime_unreachable');
    assert.deepEqual(launches, []);
    assert.equal(f.runtime.store.get('operation', 'second'), undefined);
    const { process } = await resume(f, 'second');
    assert.deepEqual(launches, [{ on: kept, held: [] }]);
    assert.deepEqual(f.state.closed, ['term1-restored', 'term1-restored2']);
    assert.deepEqual(wentOnWith(f, process), [kept]);
  });
test('a conversation that someone opens while its launch is prepared gets no second agent', async (t) => {
  const f = await setup(t);
  const launches = watchLaunches(f);
  const other = { ...agent(7), agent_session: { value: kept } };
  const start = preparing(f, 'op', () => f.state.agents.push(other));
  assert.equal(await start, 'runtime_unreachable');
  assert.deepEqual(launches, []);
  const { process } = await resume(f, 'op');
  assert.deepEqual(launches, [{ on: 'new', held: ['term7'] }]);
  assert.deepEqual(wentOnWith(f, process), [undefined]);
  assert.deepEqual(f.state.closed, []);
});
test('an agent goes on alone when herdr restarted right before its launch arrived and restored the closed pane again', async (t) => {
  const f = await setup(t);
  await resume(f, 'first');
  await restartHerdr(f);
  f.state.before = (m) => {
    if (m === 'agent.start_in_new_workspace') f.state.restart();
  };
  const { process } = await resume(f, 'second');
  assert.deepEqual(wentOnWith(f, process), [kept]);
  assert.deepEqual(
    f.state.agents.map((a) => [a.agent_session.value, a.remote_answers]),
    [[kept, true]],
  );
});

// The runtime closes the restored panes on its own, one after the other.
async function closing(f: Fixture, asFirstCloses: () => void) {
  await f.runtime.start(f.spec, 'one');
  await f.runtime.start(f.spec, 'two');
  await restartHerdr(f);
  f.state.before = (m) => {
    if (m === 'agent.control' && !f.state.closed.length) asFirstCloses();
  };
  f.options.automatic = true;
  await f.restart();
  await f.runtime.processes();
}
test('no pane is closed any more once the runtime stops', async (t) => {
  const f = await setup(t);
  let stopped: Promise<void> | undefined;
  await closing(f, () => (stopped = f.runtime.stop()));
  await eventually(() => !!stopped);
  await stopped;
  assert.deepEqual(f.state.closed, ['term1-restored']);
});
test('no pane is closed any more once the runtime has lost its database', async (t) => {
  const f = await setup(t);
  await closing(f, () => fs.renameSync(f.file, `${f.file}.lost`));
  await eventually(() => f.runtime.store.failed);
  assert.deepEqual(f.state.closed, ['term1-restored']);
});
const ends: Record<string, (f: Fixture) => unknown> = {
  'the runtime stops': (f) => f.runtime.stop(),
  'the runtime has lost its database': (f) => fs.renameSync(f.file, `${f.file}.lost`),
};
for (const [end, happens] of Object.entries(ends))
  test(`a start that closes two restored panes leaves the second one alone when ${end} meanwhile`, async (t) => {
    const f = await setup(t);
    // The first agent left the conversation for another one, and a second one went on with it.
    await resume(f, 'first');
    f.state.agents[0].agent_session.value = 'another';
    await resume(f, 'second');
    await restartHerdr(f);
    let ended: unknown;
    f.state.before = (m) => {
      if (m === 'agent.control' && !f.state.closed.length) ended = happens(f);
    };
    await assert.rejects(resume(f, 'third'), { code: 'runtime_unreachable' });
    await ended;
    assert.deepEqual(f.state.closed, ['term1-restored']);
  });
test('what the owner asks for does not wait until all restored panes are closed', async (t) => {
  const f = await setup(t);
  let closedBefore: number | undefined;
  await closing(f, () => {
    void f.runtime.processes();
    void f.runtime.head();
    void f.runtime.detach('nobody').catch(() => (closedBefore = f.state.closed.length));
  });
  await eventually(() => f.state.closed.length === 2);
  assert.equal(closedBefore, 1);
});

// herdr also restores the agents that people started themselves, among them those that the runtime took over: on 2026-12-28 it brought five
// of them back after a reboot, and their topics had ended all the same. The runtime says that such a takeover ended with the restart and
// how to take over the agent that goes on with it (see the exited event in machines/agent-runtime.ts).
async function takenOver(t: test.TestContext, automatic = false) {
  const f = await setup(t, automatic);
  f.state.agents.push(agent(1));
  const { process } = await f.runtime.attach(await select(f.runtime, 'w1:p1'), 'adopt');
  return { f, process };
}
const exitsOf = (f: Fixture, process: string) =>
  f.runtime.store.read().flatMap((e) => (e.type === 'exited' && e.process === process ? [e] : []));
// What takes over the agent that goes on with process, as its exit says.
function successorOf(f: Fixture, process: string) {
  const exits = exitsOf(f, process);
  assert.deepEqual(
    exits.map((e) => e.reason),
    ['restarted'],
  );
  assert.ok(exits[0].restored);
  return exits[0].restored;
}
// Whether herdr says that the agent on terminal is held, and the processes that the runtime holds.
const claimed = (f: Fixture, terminal: string) =>
  f.state.agents.find((a) => a.terminal_id === terminal)?.remote_answers;
const held = async (f: Fixture) =>
  (await f.runtime.processes()).flatMap((row) => (row.attached ? [[row.displayRef, row.process]] : []));

// The takeover process takes the input once herdr says that its agent is free.
async function takesInput(f: Fixture, process: string) {
  f.state.pause(f.runtime.store.get('process', process)!.log!, null);
  assert.deepEqual(await f.runtime.deliver(process, input), { delivered: true });
}

const lastRecords: Record<string, (f: Fixture) => Promise<unknown>> = {
  'are there': () => Promise.resolve(),
  'come once the runtime has seen that the terminal is gone': async (f) => {
    const pages = f.state.pages.get(log)!;
    f.state.pages.set(log, []);
    await f.runtime.collect();
    f.state.pages.set(log, pages);
  },
  'never come': async (f) => {
    f.state.pages.set(log, []);
    await f.runtime.collect();
    const now = Date.now();
    const clock = mock.method(Date, 'now', () => now + 60000);
    await f.runtime.collect();
    clock.mock.restore();
  },
};
for (const [state, arrange] of Object.entries(lastRecords))
  test(`an agent that was taken over is taken over again after herdr restarted when its last records ${state}`, async (t) => {
    const { f, process } = await takenOver(t);
    f.state.saveLayout();
    f.state.restart();
    await arrange(f);
    await f.runtime.collect();
    const next = await f.runtime.attach(successorOf(f, process), 'again');
    assert.notEqual(next.process, process);
    assert.equal(next.repliesIncomplete, undefined);
    assert.deepEqual(await held(f), [['w1:p1', next.process]]);
    assert.ok(
      f.runtime.store.read().some((e) => e.type === 'resume' && e.process === next.process && e.resume === 'session-1'),
    );
    await takesInput(f, next.process);
    assert.deepEqual(f.state.inputs, [input.text]);
  });
for (const [before, happens] of Object.entries<(f: Fixture) => unknown>({
  'herdr restarted and restarted before the runtime saw either': (f) => f.state.restart(),
  'herdr handed its terminals over and restarted before the runtime saw either': (f) => f.state.handoff(),
  'herdr handed its terminals over, which the runtime saw, and restarted': (f) => {
    f.state.handoff();
    return f.runtime.collect();
  },
}))
  test(`an agent that was taken over is taken over again after ${before}`, async (t) => {
    const { f, process } = await takenOver(t);
    f.state.saveLayout();
    await happens(f);
    f.state.restart();
    await f.runtime.collect();
    const next = await f.runtime.attach(successorOf(f, process), 'again');
    assert.deepEqual(await held(f), [['w1:p1', next.process]]);
  });
test('an agent that was taken over is taken over again after herdr restarted while its stream was being replaced', async (t) => {
  const { f, process } = await takenOver(t);
  f.state.pause(log, 'invalid_record');
  await f.runtime.collect().catch(() => {});
  f.state.after = (m) => (m === 'agent.events.open' ? null : undefined);
  await assert.rejects(f.runtime.retry(process));
  f.state.after = () => undefined;
  await restartHerdr(f);
  await f.runtime.attach(successorOf(f, process), 'again');
  assert.equal(claimed(f, 'term1-restored'), true);
});
test('a client that starts after herdr restarted says how its takeovers go on', async (t) => {
  const { f, process } = await takenOver(t);
  await f.runtime.stop();
  f.state.saveLayout();
  f.state.restart();
  await f.restart();
  await f.runtime.attach(successorOf(f, process), 'again');
  assert.equal(claimed(f, 'term1-restored'), true);
});

// How the process of a takeover ends other than by a restart of herdr, and what its exit says then.
const otherEnds: Record<string, [string | undefined, (f: Fixture, process: string) => unknown]> = {
  'the agent exits': [
    undefined,
    (f) => {
      f.state.agents = [];
      f.state.endLogs();
    },
  ],
  'the agent exits and someone starts it again on its conversation in the same terminal': [
    undefined,
    (f) => {
      f.state.agents = [agent(1)];
      f.state.endLogs();
    },
  ],
  'its terminal closes, and its last records never come': [
    'gone',
    async (f, process) => {
      f.state.agents = [];
      assert.deepEqual(await f.runtime.deliver(process, input), { delivered: false, reason: 'gone' });
      const now = Date.now();
      const clock = mock.method(Date, 'now', () => now + 60000);
      await f.runtime.collect();
      clock.mock.restore();
    },
  ],
  'another agent takes its place': ['gone', (f) => replaced(f)],
  'another agent takes its place right before herdr restarts': [
    'gone',
    (f) => {
      replaced(f);
      f.state.saveLayout();
      f.state.restart();
    },
  ],
  'another agent takes its place, and herdr restarts while the runtime deals with that': [
    'gone',
    async (f) => {
      replaced(f);
      await f.runtime.collect();
      f.state.saveLayout();
      f.state.restart();
    },
  ],
  'its terminal closes after a live handoff of herdr': [
    undefined,
    (f) => {
      f.state.handoff();
      f.state.agents = [];
      f.state.endLogs();
    },
  ],
  'it exits after a live handoff of herdr, and its terminal goes on as a shell': [
    undefined,
    (f) => {
      f.state.handoff();
      f.state.agents = [{ ...agent(1), unrecognized: true } as ReturnType<typeof agent>];
      f.state.endLogs();
    },
  ],
  'its terminal closes, and another agent gets its name': [
    undefined,
    (f) => {
      f.state.agents = [agent(2)];
      f.state.endLogs();
    },
  ],
  'its terminal closes, which nobody reads before herdr restarts': [
    undefined,
    (f) => {
      f.state.agents = [];
      f.state.endLogs();
      f.state.saveLayout();
      f.state.restart();
    },
  ],
  'its terminal closes, which nobody reads before herdr restarts, and someone goes on with its conversation elsewhere':
    [
      undefined,
      (f) => {
        f.state.agents = [];
        f.state.endLogs();
        f.state.saveLayout();
        f.state.restart();
        f.state.agents = [{ ...agent(2, 'other'), agent_session: { value: 'session-1' } }];
      },
    ],
  'its terminal closes after a live handoff of herdr, and herdr restarts right after that': [
    undefined,
    (f) => {
      f.state.handoff();
      f.state.agents = [];
      f.state.endLogs();
      f.state.saveLayout();
      f.state.restart();
    },
  ],
  'it exits after a live handoff of herdr that the runtime has seen, and herdr restarts then': [
    undefined,
    async (f) => {
      f.state.handoff();
      await f.runtime.collect();
      f.state.agents = [];
      f.state.endLogs();
      await f.runtime.collect();
      f.state.restart();
    },
  ],
  'its terminal closes after a live handoff of herdr that the runtime has seen, and someone goes on with its conversation in another pane under its name':
    [
      undefined,
      async (f) => {
        f.state.handoff();
        await f.runtime.collect();
        f.state.agents = [{ ...agent(2), agent_session: { value: 'session-1' } }];
        f.state.endLogs();
      },
    ],
  'its terminal closes, which nobody reads before herdr restarts, and someone goes on with its conversation in another pane under its name':
    [
      undefined,
      (f) => {
        f.state.agents = [{ ...agent(2), agent_session: { value: 'session-1' } }];
        f.state.endLogs();
        f.state.saveLayout();
        f.state.restart();
      },
    ],
  // Neither a server nor the ones that it hands over to do that. Without another server there was no restart, whatever the pane says.
  'its pane has another terminal on the server on which the runtime has seen it last': [
    undefined,
    async (f) => {
      f.state.handoff();
      await f.runtime.collect();
      f.state.agents = [{ ...agent(1), terminal_id: 'term9' }];
      f.state.endLogs();
    },
  ],
  'herdr restarts after its pane moved, which the runtime has not seen': [
    undefined,
    (f) => {
      f.state.agents[0].pane_id = 'w9:p1';
      f.state.saveLayout();
      f.state.restart();
    },
  ],
  'its terminal is gone already as herdr restarts': [
    undefined,
    async (f, process) => {
      f.state.saveLayout();
      f.state.agents = [];
      assert.deepEqual(await f.runtime.deliver(process, input), { delivered: false, reason: 'gone' });
      f.state.restart();
    },
  ],
  'it is let go of': ['detached', (f, process) => f.runtime.detach(process)],
  'it is closed': [
    'closed',
    async (f, process) => {
      await f.runtime.close(process);
      f.state.endLogs();
    },
  ],
  'it is being let go of as herdr restarts': [
    'detached',
    async (f, process) => {
      f.state.after = (m) => (m === 'pane.set_remote_answers' ? null : undefined);
      await assert.rejects(f.runtime.detach(process), { code: 'runtime_unreachable' });
      f.state.after = () => undefined;
      f.state.saveLayout();
      f.state.restart();
    },
  ],
};
// Another agent runs in the terminal of the first one, and the stream of the first is over.
function replaced(f: Fixture) {
  const other = { ...agent(1), agent: 'claude', agent_session: { value: 'session-9' } };
  f.state.agents = [other];
  f.state.endLogs();
  f.state.pages.set(log, [
    { ...readerlessExit('session-1'), event: { ...readerlessExit('session-1').event, reason: 'binding_changed' } },
  ]);
}
for (const [end, [reason, happens]] of Object.entries(otherEnds))
  test(`the exit of a takeover names no agent to go on with when ${end}`, async (t) => {
    const { f, process } = await takenOver(t);
    await happens(f, process);
    for (let i = 0; i < 3; i++) await f.runtime.collect().catch(() => {});
    assert.deepEqual(
      exitsOf(f, process).map((e) => [e.reason, e.restored]),
      [[reason, undefined]],
    );
  });
test('the exit of an agent that the runtime started names no agent to go on with after herdr restarted', async (t) => {
  const f = await setup(t);
  const { process } = await f.runtime.start(f.spec, 'op');
  await restartHerdr(f);
  assert.deepEqual(
    exitsOf(f, process).map((e) => [e.reason, e.restored]),
    [[undefined, undefined]],
  );
});

// herdr lists a restored pane before its agent is up. The takeover waits for it: the same operation is tried again until it goes through.
const notYet: Record<string, (f: Fixture) => () => void> = {
  'reports no conversation': (f) => {
    const a: any = f.state.agents[0];
    const { agent_session } = a;
    delete a.agent_session;
    return () => (a.agent_session = agent_session);
  },
  'is not recognised as an agent': (f) => {
    const a: any = f.state.agents[0];
    const { agent, agent_session } = a;
    delete a.agent;
    delete a.agent_session;
    return () => Object.assign(a, { agent, agent_session });
  },
  'has a shell without its agent': (f) => {
    const [a] = f.state.agents.splice(0, 1);
    return () => f.state.agents.push(a);
  },
  // Its process is not the one that writes the transcript yet (see takeover in src/app/transcripts/durable.rs of herdr).
  'has an agent that herdr cannot verify': (f) => {
    f.state.before = (m) =>
      m === 'agent.events.open' ? { error: { code: 'ownership_unverified', message: 'rejected' } } : undefined;
    return () => (f.state.before = () => undefined);
  },
  'has an agent whose integration cannot take it now': (f) => {
    const { codex } = f.state.info.integrations;
    f.state.info.integrations.codex = { ...codex, failures: [{ reason: 'broken' }] } as any;
    return () => (f.state.info.integrations.codex = codex);
  },
};
for (const [state, arrange] of Object.entries(notYet))
  test(`the takeover after a restart of herdr waits while the restored pane ${state}`, async (t) => {
    const { f, process } = await takenOver(t);
    await restartHerdr(f);
    const ref = successorOf(f, process);
    const comesUp = arrange(f);
    for (let i = 0; i < 2; i++)
      await assert.rejects(f.runtime.attach(ref, 'again'), (e: any) =>
        ['runtime_unreachable', 'kind_unavailable'].includes(e.code),
      );
    assert.ok(!f.state.agents.some((a) => a.remote_answers));
    comesUp();
    const next = await f.runtime.attach(ref, 'again');
    assert.deepEqual(await held(f), [['w1:p1', next.process]]);
    await takesInput(f, next.process);
  });
test('the takeover after a restart of herdr waits until its last try has let go of the agent', async (t) => {
  const { f, process } = await takenOver(t);
  await restartHerdr(f);
  const ref = successorOf(f, process);
  // herdr refuses to follow the agent, and is out of reach right after that.
  let refused = false;
  f.state.before = (m) => {
    if (m === 'agent.events.open') refused = true;
    else if (refused) return null;
    return refused ? { error: { code: 'ownership_unverified', message: 'rejected' } } : undefined;
  };
  await assert.rejects(f.runtime.attach(ref, 'again'), { code: 'runtime_unreachable' });
  f.state.before = () => undefined;
  assert.equal(claimed(f, 'term1-restored'), true);
  await assert.rejects(f.runtime.attach(ref, 'again'), { code: 'runtime_unreachable' });
  await f.runtime.collect();
  const next = await f.runtime.attach(ref, 'again');
  assert.deepEqual(await held(f), [['w1:p1', next.process]]);
});
// What does not pass with time ends the takeover for good, and every retry of the operation says the same.
const refusals: Record<string, [refusal: { code: string; message?: string }, arrange: (f: Fixture) => unknown]> = {
  'herdr does not support its kind': [
    { code: 'kind_unsupported' },
    (f) => {
      f.state.before = (m) => {
        if (m === 'agent.events.open') Object.assign(f.state.info.integrations, { codex: progress });
      };
    },
  ],
  'the journal cannot read its records': [
    { code: 'start_failed', message: conversationUnreadable },
    (f) => {
      f.state.after = (m) => {
        if (m === 'agent.events.open') f.state.pause('log-term1-restored', 'unverified_thread');
      };
    },
  ],
  'its records contradict the journal': [
    { code: 'start_failed', message: 'history_conflict' },
    (f) => {
      f.state.after = (m, r) => {
        if (m === 'agent.events') r.result.stream.paused = 'history_conflict';
      };
    },
  ],
};
for (const [state, [refusal, arrange]] of Object.entries(refusals))
  test(`the takeover after a restart of herdr fails for good when ${state}`, async (t) => {
    const { f, process } = await takenOver(t);
    await restartHerdr(f);
    const ref = successorOf(f, process);
    arrange(f);
    for (let i = 0; i < 2; i++) await assert.rejects(f.runtime.attach(ref, 'again'), refusal);
    assert.equal(claimed(f, 'term1-restored'), false);
    assert.deepEqual(await held(f), []);
  });
test('the takeover after a restart of herdr does not take an agent of another kind or on another conversation', async (t) => {
  const { f, process } = await takenOver(t);
  await restartHerdr(f);
  const ref = successorOf(f, process);
  const [a] = f.state.agents;
  a.agent_session.value = 'another';
  await assert.rejects(f.runtime.attach(ref, 'again'), { code: 'runtime_unreachable' });
  Object.assign(a, { agent: 'claude', agent_session: { value: 'session-1' } });
  await assert.rejects(f.runtime.attach(ref, 'again'), { code: 'runtime_unreachable' });
  assert.equal(a.remote_answers, false);
});
test('the takeover after a restart of herdr takes the agent in the pane from before, and none that someone started on the conversation elsewhere', async (t) => {
  const { f, process } = await takenOver(t);
  await restartHerdr(f);
  const ref = successorOf(f, process);
  const [original] = f.state.agents;
  const other = { ...agent(2, 'other'), agent_session: { value: 'session-1' } };
  f.state.agents = [other];
  await assert.rejects(f.runtime.attach(ref, 'again'), { code: 'runtime_unreachable' });
  assert.equal(other.remote_answers, false);
  f.state.agents = [other, original];
  const next = await f.runtime.attach(ref, 'again');
  assert.deepEqual(await held(f), [['w1:p1', next.process]]);
});
test('a takeover whose pane moved before herdr restarted goes on when the runtime has seen the agent there', async (t) => {
  const { f, process } = await takenOver(t);
  f.state.agents[0].pane_id = 'w9:p1';
  await takesInput(f, process);
  await restartHerdr(f);
  const next = await f.runtime.attach(successorOf(f, process), 'again');
  assert.deepEqual(await held(f), [['w9:p1', next.process]]);
});

test('an agent that someone else took over after herdr restarted is not taken from them, also once they let it go', async (t) => {
  const { f, process } = await takenOver(t);
  await restartHerdr(f);
  const ref = successorOf(f, process);
  const other = await f.runtime.attach(await select(f.runtime, 'w1:p1'), 'other');
  await assert.rejects(f.runtime.attach(ref, 'again'), { code: 'start_failed' });
  assert.deepEqual(await held(f), [['w1:p1', other.process]]);
  await f.runtime.detach(other.process);
  await assert.rejects(f.runtime.attach(ref, 'again'), { code: 'start_failed' });
  assert.equal(claimed(f, 'term1-restored'), false);
});
test('a restored agent that something outside the runtime holds is not taken over', async (t) => {
  const { f, process } = await takenOver(t);
  await restartHerdr(f);
  f.state.agents[0].remote_answers = true;
  await assert.rejects(f.runtime.attach(successorOf(f, process), 'again'), { code: 'start_failed' });
  assert.deepEqual(await held(f), []);
});
for (const first of ['the takeover after the restart', 'the one of someone else'])
  test(`of two takeovers of a restored agent at once only one goes through, with ${first} first`, async (t) => {
    const { f, process } = await takenOver(t);
    await restartHerdr(f);
    const ref = successorOf(f, process);
    const picked = await select(f.runtime, 'w1:p1');
    const attach = { again: () => f.runtime.attach(ref, 'again'), other: () => f.runtime.attach(picked, 'other') };
    const order = first === 'the one of someone else' ? (['other', 'again'] as const) : (['again', 'other'] as const);
    const [won, lost] = await Promise.allSettled(order.map((operation) => attach[operation]()));
    assert.equal(won.status, 'fulfilled');
    assert.equal(lost.status === 'rejected' && lost.reason.code, 'start_failed');
    assert.deepEqual(await held(f), [['w1:p1', won.status === 'fulfilled' && won.value.process]]);
  });

test('the takeover after a restart of herdr repeats no reply and brings every one since, once', async (t) => {
  const { f, process } = await takenOver(t);
  const say = (seq: number, id: string, text: string) =>
    fact(seq, { type: 'reply', id, phase: 'final', text }, 'session-1');
  f.state.replied('term1', 'before');
  f.state.pages.set(log, [say(1, 'before', 'before')]);
  await f.runtime.collect();
  f.state.replied('term1', 'read late');
  f.state.pages.set(log, [say(1, 'before', 'before'), say(2, 'late', 'read late')]);
  await restartHerdr(f);
  // Someone went on with the restored agent in its terminal before the takeover.
  f.state.replied('term1-restored', 'after the restart');
  f.state.replied('term1-restored', 'and one more');
  const ref = successorOf(f, process);
  const next = await f.runtime.attach(ref, 'again');
  assert.equal(next.repliesIncomplete, undefined);
  f.state.pages.set('log-term1-restored', [say(1, 'new', 'after the takeover')]);
  f.state.pause('log-term1-restored', null);
  await f.runtime.collect();
  await f.restart();
  await f.runtime.attach(ref, 'again');
  assert.deepEqual(
    f.runtime.store.read().flatMap((e) => (e.type === 'reply' ? [[e.process, e.text]] : [])),
    [
      [process, 'before'],
      [process, 'read late'],
      [next.process, 'after the restart'],
      [next.process, 'and one more'],
      [next.process, 'after the takeover'],
    ],
  );
});

test('the takeover after a restart of herdr says that replies may be missing when herdr restarted again before it', async (t) => {
  const { f, process } = await takenOver(t);
  await restartHerdr(f);
  // herdr keeps the replies in memory only, so this one goes with the second restart.
  f.state.replied('term1-restored', 'between the restarts');
  await restartHerdr(f);
  const next = await f.runtime.attach(successorOf(f, process), 'again');
  assert.equal(next.repliesIncomplete, true);
  // Another restart ends that takeover, and nothing is missing since.
  await restartHerdr(f);
  assert.equal((await f.runtime.attach(successorOf(f, next.process), 'once more')).repliesIncomplete, undefined);
});

// The requests of the takeover after a restart, at each of which the client, herdr or the connection can go away.
const steps: Record<string, ['before' | 'after', method: string]> = {
  'the restored agent is looked up': ['before', 'session.snapshot'],
  'the agent is claimed': ['before', 'agent.control'],
  'the claim is answered': ['after', 'pane.set_remote_answers'],
  'the journal is opened': ['before', 'agent.events.open'],
  'the opened journal is answered': ['after', 'agent.events.open'],
  'the first records are read': ['before', 'agent.events'],
};
for (const [point, [side, method]] of Object.entries(steps))
  for (const [fate, then] of Object.entries({
    'herdr goes on': () => {},
    'herdr restarts again': (f: Fixture) => {
      f.state.saveLayout();
      f.state.restart();
    },
    'the takeover is cancelled': undefined,
  }))
    test(`one process holds the restored agent, or none, when the connection is lost before ${point} and ${fate}`, async (t) => {
      const { f, process } = await takenOver(t);
      await restartHerdr(f);
      let ref = successorOf(f, process);
      let gone = false;
      f.state[side] = (m: string) => {
        gone ||= m === method;
        return gone ? null : undefined;
      };
      await assert.rejects(f.runtime.attach(ref, 'again'), { code: 'runtime_unreachable' });
      f.state.before = f.state.after = () => undefined;
      if (!then) {
        await f.runtime.cancel('again');
        for (let i = 0; i < 3; i++) await f.runtime.collect();
        assert.equal(claimed(f, 'term1-restored'), false);
        assert.deepEqual(await held(f), []);
        return;
      }
      then(f);
      await f.restart();
      let next = await f.runtime.attach(ref, 'again');
      await f.runtime.collect();
      // The takeover may have gone through on the server that is gone. Then it ended with the restart, as any takeover does.
      if (exitsOf(f, next.process).length) {
        ref = successorOf(f, next.process);
        next = await f.runtime.attach(ref, 'and again');
      }
      assert.deepEqual(await held(f), [['w1:p1', next.process]]);
      await takesInput(f, next.process);
    });
// Someone clears the conversation of the agent, which goes on in another one. herdr keeps its remote answers, which belong to the agent
// (see remote_answers_survive_session_changes_of_the_same_agent in src/app/actions.rs of herdr), and ends its stream.
function clearConversation(f: Fixture) {
  const [a] = f.state.agents;
  a.agent_session = { value: 'cleared' };
  const stream = [...f.state.bindings.values()].find((b) => b.process === a);
  if (!stream) return;
  const exit = readerlessExit(stream.binding.session);
  f.state.pages.set(stream.id, [{ ...exit, event: { ...exit.event, reason: 'binding_changed' } }]);
}
const agentsToTake: Record<string, (f: Fixture) => Promise<string>> = {
  'a takeover': async (f) => {
    f.state.agents.push(agent(1));
    return select(f.runtime, 'w1:p1');
  },
  'the takeover after a restart of herdr': async (f) => {
    f.state.agents.push(agent(1));
    const { process } = await f.runtime.attach(await select(f.runtime, 'w1:p1'), 'adopt');
    await restartHerdr(f);
    return successorOf(f, process);
  },
};
for (const [name, prepare] of Object.entries(agentsToTake)) {
  for (const answer of ['pane.set_remote_answers', 'agent.events.open', 'agent.events'])
    for (const reachable of [true, false])
      test(`${name} whose agent goes to another conversation while the answer to ${answer} is lost lets go of the agent${reachable ? '' : ' once herdr can be reached'}`, async (t) => {
        const f = await setup(t);
        const ref = await prepare(f);
        f.state.after = (m) => (m === answer ? null : undefined);
        await assert.rejects(f.runtime.attach(ref, 'op'), { code: 'runtime_unreachable' });
        f.state.after = () => undefined;
        assert.equal(f.state.agents[0].remote_answers, true);
        clearConversation(f);
        if (!reachable) f.state.before = (m) => (m === 'agent.control' ? null : undefined);
        await f.restart();
        await assert.rejects(f.runtime.attach(ref, 'op'));
        if (!reachable) {
          assert.equal(f.state.agents[0].remote_answers, true);
          f.state.before = () => undefined;
          await f.runtime.collect();
        }
        assert.equal(f.state.agents[0].remote_answers, false);
        assert.deepEqual(await held(f), []);
        // The agent can be taken over on its new conversation.
        const next = await f.runtime.attach(await select(f.runtime, 'w1:p1'), 'anew');
        assert.deepEqual(await held(f), [['w1:p1', next.process]]);
      });
  test(`${name} whose agent goes to another conversation right before it goes through lets go of the agent`, async (t) => {
    const f = await setup(t);
    const ref = await prepare(f);
    f.state.after = (m) => {
      if (m === 'agent.events') f.state.agents[0].agent_session = { value: 'cleared' };
    };
    await assert.rejects(f.runtime.attach(ref, 'op'));
    f.state.after = () => undefined;
    assert.equal(f.state.agents[0].remote_answers, false);
    assert.deepEqual(await held(f), []);
  });
}
for (const reachable of [true, false])
  test(`an agent that went to another conversation, which the runtime has not read yet, is let go of${reachable ? '' : ' once herdr can be reached'}`, async (t) => {
    const { f, process } = await takenOver(t);
    clearConversation(f);
    if (!reachable) {
      f.state.before = (m) => (m === 'agent.control' ? null : undefined);
      await assert.rejects(f.runtime.detach(process), { code: 'runtime_unreachable' });
      f.state.before = () => undefined;
      await f.runtime.collect();
    } else await f.runtime.detach(process);
    assert.equal(f.state.agents[0].remote_answers, false);
    assert.deepEqual(await held(f), []);
    assert.deepEqual(
      exitsOf(f, process).map((e) => e.reason),
      ['detached'],
    );
  });
// The agent of a process is gone, and another one runs in its terminal, whose pane has moved meanwhile. The runtime has not read that yet.
function anotherInTerminal(f: Fixture, conversation = 'session-9') {
  const [a] = f.state.agents;
  f.state.agents = [{ ...a, pane_id: 'w9:p1', agent_session: { value: conversation }, remote_answers: false }];
}
const unfinished: Record<string, (f: Fixture) => Promise<unknown>> = {
  'a takeover that is live': (f) => attachFirst(f),
  'a takeover whose claim was not answered': async (f) => {
    f.state.after = (m) => (m === 'pane.set_remote_answers' ? null : undefined);
    await assert.rejects(attachFirst(f), { code: 'runtime_unreachable' });
    f.state.after = () => undefined;
  },
};
const attachFirst = async (f: Fixture) => f.runtime.attach(await select(f.runtime, 'w1:p1'), 'first');
for (const [first, arrange] of Object.entries(unfinished))
  test(`an agent in the terminal of ${first} is taken over once that one is over, and stays so`, async (t) => {
    const f = await setup(t);
    f.state.agents.push(agent(1));
    await arrange(f);
    anotherInTerminal(f);
    const ref = await select(f.runtime, 'w9:p1');
    const hidden = async () => (await f.runtime.processes()).map((row) => row.hidden);
    assert.deepEqual(await hidden(), [true]);
    await assert.rejects(f.runtime.attach(ref, 'next'), { code: 'start_failed', message: 'Agent 已更换或已被接管' });
    assert.equal(f.state.agents[0].remote_answers, false);
    f.state.endLogs();
    await f.runtime.collect().catch(() => {});
    assert.deepEqual(await hidden(), [false]);
    const next = await f.runtime.attach(ref, 'next');
    for (let i = 0; i < 2; i++) await f.runtime.collect();
    await f.runtime.cancel('first');
    assert.equal(f.state.agents[0].remote_answers, true);
    assert.deepEqual(await held(f), [['w9:p1', next.process]]);
  });
test('the takeover after a restart of herdr waits for the end of a takeover on another conversation in the terminal', async (t) => {
  const { f, process } = await takenOver(t);
  await restartHerdr(f);
  const ref = successorOf(f, process);
  const [a] = f.state.agents;
  a.agent_session = { value: 'session-9' };
  await f.runtime.attach(await select(f.runtime, 'w1:p1'), 'other');
  // That agent exits, and someone goes on with the first conversation there.
  f.state.agents = [{ ...a, agent_session: { value: 'session-1' }, remote_answers: false }];
  await assert.rejects(f.runtime.attach(ref, 'again'), { code: 'runtime_unreachable' });
  assert.equal(f.state.agents[0].remote_answers, false);
  f.state.endLogs();
  await f.runtime.collect();
  const next = await f.runtime.attach(ref, 'again');
  assert.deepEqual(await held(f), [['w1:p1', next.process]]);
});

// How the process of an agent ends for the runtime although the agent goes on in its terminal.
const leavesAgent: Record<string, (f: Fixture, process: string) => Promise<unknown>> = {
  'herdr stops following it': async (f) => f.state.pages.set(log, [readerlessExit('session-1')]),
  'it goes to another conversation, which its stream never says': async (f, process) => {
    f.state.agents[0].agent_session = { value: 'cleared' };
    assert.deepEqual(await f.runtime.deliver(process, input), { delivered: false, reason: 'gone' });
    const now = Date.now();
    t0 = mock.method(Date, 'now', () => now + 60000);
  },
  'it is let go of': (f, process) => f.runtime.detach(process),
};
let t0: { mock: { restore(): void } } | undefined;
for (const [end, happens] of Object.entries(leavesAgent))
  for (const kind of ['taken over', 'started'])
    for (const reachable of [true, false])
      test(`an agent that the runtime had ${kind} and that goes on is let go of when ${end}${reachable ? '' : ', once herdr can be reached'}`, async (t) => {
        const f = await setup(t);
        if (kind === 'started') await f.runtime.start(f.spec, 'op');
        else {
          f.state.agents.push(agent(1));
          await attachFirst(f);
        }
        const [{ process }] = f.runtime.store.records();
        if (!reachable) f.state.before = (m) => (m === 'agent.control' ? null : undefined);
        await happens(f, process).catch((e) => assert.equal(e.code, 'runtime_unreachable'));
        await f.runtime.collect().catch(() => {});
        t0?.mock.restore();
        t0 = undefined;
        if (!reachable) {
          assert.equal(f.state.agents[0].remote_answers, true);
          f.state.before = () => undefined;
          await f.runtime.collect();
        }
        assert.equal(f.state.agents[0].remote_answers, false);
        assert.equal(exitsOf(f, process).length, 1);
        const next = await f.runtime.attach(await select(f.runtime, 'w1:p1'), 'next');
        assert.deepEqual(await held(f), [['w1:p1', next.process]]);
      });
test('an agent whose process ends while herdr does not list it in its terminal is let go of', async (t) => {
  const { f } = await takenOver(t);
  // As right after a live handoff, until herdr recognizes the program there.
  Object.assign(f.state.agents[0], { unrecognized: true });
  f.state.pages.set(log, [readerlessExit('session-1')]);
  await f.runtime.collect();
  assert.equal(f.state.agents[0].remote_answers, false);
});
test('an agent whose process ends is let go of at once', async (t) => {
  const { f } = await takenOver(t, true);
  f.state.pages.set(log, [readerlessExit('session-1')]);
  await eventually(() => !f.state.agents[0].remote_answers);
});
// The records of processes that are over, whose agents herdr did not let go of yet.
const overButClaimed: Record<string, Partial<Registration>> = {
  exited: { state: 'exited' },
  failed: { state: 'failed', log: undefined },
  'exited while its stream was replaced': { state: 'exited', retired: true },
  'exited while its records could not be read': { state: 'exited', paused: 'journal_failed' },
};
// Gives the runtime of f the process of a takeover with each of changes, whose agent is claimed, while herdr cannot let go of agents.
async function leftClaimed(f: Fixture, ...changes: Partial<Registration>[]) {
  const { store } = f.runtime;
  f.state.before = (m, p) => (m === 'agent.control' && !p.params.enabled ? null : undefined);
  for (const [i, change] of changes.entries()) {
    f.state.agents.push(agent(i + 1));
    const { process } = await f.runtime.attach(await select(f.runtime, `w${i + 1}:p1`), `take ${i}`);
    store.save({ ...store.get('process', process)!, ...change });
  }
}
const stillClaimed = (f: Fixture) => f.state.agents.filter((a) => a.remote_answers).length;
test('the agents of processes that are over are let go of once herdr can be reached, and nothing else happens to these processes', async (t) => {
  const f = await setup(t);
  await leftClaimed(f, ...Object.values(overButClaimed));
  const records = () => f.runtime.store.db.prepare("select json_remove(record,'$.claim') as r from processes").all();
  const before = [records(), f.runtime.head()];
  await f.runtime.collect().catch(() => {});
  assert.equal(stillClaimed(f), 4);
  f.state.before = () => undefined;
  await f.runtime.collect();
  assert.equal(stillClaimed(f), 0);
  assert.deepEqual([records(), f.runtime.head()], before);
  assert.deepEqual(f.runtime.store.records(), []);
});
test('a herdr that did not let go of an agent does not hold up everyone who wants something of the runtime', async (t) => {
  const f = await setup(t);
  await leftClaimed(f, overButClaimed.exited);
  await f.runtime.processes();
  const tries = () => f.api.requests.filter((r) => r.params.params?.enabled === false).length;
  const tried = tries();
  for (let i = 0; i < 3; i++) await f.runtime.processes();
  assert.equal(tries(), tried);
  assert.equal(stillClaimed(f), 1);
});
test('the runtime tries every few seconds to let go of the agent of a process that is over, however it ended', async (t) => {
  await Promise.all(
    Object.entries(overButClaimed).map(async ([end, change]) => {
      const f = await setup(t);
      await leftClaimed(f, change);
      f.options.automatic = true;
      await f.restart();
      assert.equal(stillClaimed(f), 1, end);
      f.state.before = () => undefined;
      for (let i = 0; i < 100 && stillClaimed(f); i++) await delay(100);
      assert.equal(stillClaimed(f), 0, end);
    }),
  );
});
test('an agent that a client from before took over is let go of when its process ends', async (t) => {
  const { f } = await takenOver(t);
  await f.runtime.stop();
  const db = new DatabaseSync(f.file);
  // What that client saved.
  db.exec("update processes set record=json_remove(record,'$.claim','$.seenOn')");
  db.close();
  f.state.pages.set(log, [readerlessExit('session-1')]);
  await f.restart();
  assert.equal(f.state.agents[0].remote_answers, false);
});
test('what turns on the remote answers of an agent after the runtime let go of it keeps them', async (t) => {
  const { f, process } = await takenOver(t);
  await f.runtime.detach(process);
  // herdr does so by itself for an agent call (see turns_remote_answers_off in src/app/agent_calls.rs of herdr).
  f.state.agents[0].remote_answers = true;
  await f.runtime.collect();
  await f.restart();
  assert.equal(f.state.agents[0].remote_answers, true);
});
// What herdr tells about the agent when the stream is opened again: nothing new, or that the agent left the foreground and came back, which
// turns its remote answers off.
const reopened: Record<string, number> = { 'as it was': 0, 'back in the foreground': 1 };
for (const [how, epochs] of Object.entries(reopened))
  test(`an agent that was let go of stays so when its last records can be read only after a restart of the client, with the agent ${how}`, async (t) => {
    const { f, process } = await takenOver(t);
    f.state.after = (m) => {
      if (m === 'pane.set_remote_answers') f.state.unverified.add(log);
    };
    await assert.rejects(f.runtime.detach(process), /continuity_unverified/);
    assert.equal(claimed(f, 'term1'), false);
    f.state.after = (m, r) => {
      if (m === 'agent.events.open') r.result.stream.binding.epoch += epochs;
    };
    f.options.automatic = true;
    await f.restart();
    f.state.unverified.clear();
    for (let i = 0; i < 120 && !exitsOf(f, process).length; i++) await delay(100);
    assert.deepEqual(
      exitsOf(f, process).map((e) => e.reason),
      ['detached'],
    );
    assert.equal(claimed(f, 'term1'), false);
    const next = await f.runtime.attach(await select(f.runtime, 'w1:p1'), 'again');
    assert.deepEqual(await held(f), [['w1:p1', next.process]]);
  });
test('an agent that was let go of stays so when someone has the runtime try again to read its stream', async (t) => {
  const { f, process } = await takenOver(t);
  f.state.before = (m) =>
    m === 'agent.events' ? { error: { code: 'cursor_expired', message: 'rejected' } } : undefined;
  await assert.rejects(f.runtime.collect());
  f.state.before = (m) => (m === 'agent.events.close' ? null : undefined);
  await assert.rejects(f.runtime.detach(process));
  f.state.before = () => undefined;
  f.state.after = (m, r) => {
    if (m === 'agent.events.open') r.result.stream.binding.epoch++;
  };
  await f.runtime.retry(process);
  await f.runtime.collect();
  assert.deepEqual(
    exitsOf(f, process).map((e) => e.reason),
    ['detached'],
  );
  assert.equal(claimed(f, 'term1'), false);
});
// How the client from before had let go of the agent when it stopped: it saved closePending only after that.
const closingStream: Record<NonNullable<Registration['closePending']>, (f: Fixture) => Promise<unknown>> = {
  drain: () => Promise.resolve(),
  gap: async (f) => {
    f.state.before = (m) =>
      m === 'agent.events' ? { error: { code: 'cursor_expired', message: 'rejected' } } : undefined;
    await assert.rejects(f.runtime.collect());
  },
};
for (const [pending, arrange] of Object.entries(closingStream))
  test(`an agent that a client from before had let go of is left alone when its stream is closed after the update (${pending})`, async (t) => {
    const { f, process } = await takenOver(t);
    await arrange(f);
    f.state.before = (m) => (m === 'agent.events.close' ? null : undefined);
    await assert.rejects(f.runtime.detach(process));
    assert.equal(f.runtime.store.get('process', process)?.closePending, pending);
    await f.runtime.stop();
    const db = new DatabaseSync(f.file);
    db.exec("update processes set record=json_remove(record,'$.claim','$.seenOn')");
    db.close();
    f.state.before = () => undefined;
    // An agent call of herdr.
    f.state.agents[0].remote_answers = true;
    await f.restart();
    assert.deepEqual(
      exitsOf(f, process).map((e) => e.reason),
      ['detached'],
    );
    assert.equal(claimed(f, 'term1'), true);
  });
test('of two processes in one terminal the one that ended does not let go of the agent for the other', async (t) => {
  const { f, process } = await takenOver(t);
  // A client from before could take over the next agent of a terminal while the process of the last one was not over.
  const { store } = f.runtime;
  store.save({ ...store.get('process', process)!, process: 'last', operation: 'last', state: 'exited' });
  for (let i = 0; i < 2; i++) await f.runtime.collect();
  assert.equal(f.state.agents[0].remote_answers, true);
  await f.runtime.detach(process);
  assert.equal(f.state.agents[0].remote_answers, false);
});
test('an agent that goes to another conversation, which the runtime sees before its stream says so, stays taken over', async (t) => {
  const { f, process } = await takenOver(t);
  f.state.agents[0].agent_session = { value: 'cleared' };
  assert.deepEqual(await f.runtime.deliver(process, input), { delivered: false, reason: 'gone' });
  clearConversation(f);
  for (let i = 0; i < 2; i++) await f.runtime.collect();
  const now = Date.now();
  const clock = mock.method(Date, 'now', () => now + 60000);
  await f.runtime.collect();
  clock.mock.restore();
  assert.deepEqual(exitsOf(f, process), []);
  assert.deepEqual(await held(f), [['w1:p1', process]]);
  await takesInput(f, process);
});
test('a takeover goes on through several restarts of herdr', async (t) => {
  const { f, process } = await takenOver(t);
  let last = process;
  // The second restart comes before the takeover after the first one, and the third one after it.
  await restartHerdr(f);
  await restartHerdr(f);
  for (const operation of ['one', 'two']) {
    last = (await f.runtime.attach(successorOf(f, last), operation)).process;
    assert.deepEqual(await held(f), [['w1:p1', last]]);
    await restartHerdr(f);
  }
  // The reference of a process that already goes on in another one takes nothing over.
  await assert.rejects(f.runtime.attach(successorOf(f, process), 'three'), { code: 'start_failed' });
});

const afterTakeover: Record<string, (f: Fixture, process: string) => Promise<unknown>> = {
  'has not been taken over again yet': async () => {},
  'has been taken over again': (f, process) => f.runtime.attach(successorOf(f, process), 'again'),
  // herdr can lose the name of an agent that is not ready yet; the takeover from before still tells whose pane it is.
  'has been taken over again while herdr listed it without its name, and let go of': async (f, process) => {
    const a: any = f.state.agents[1];
    const { name } = a;
    delete a.name;
    const next = await f.runtime.attach(successorOf(f, process), 'again');
    a.name = name;
    await f.runtime.detach(next.process);
  },
  'could not be taken over again': async (f, process) => {
    f.state.before = (m) => (m === 'pane.set_remote_answers' ? { error: { code: 'pane_not_found' } } : undefined);
    await assert.rejects(f.runtime.attach(successorOf(f, process), 'again'), { code: 'runtime_unreachable' });
    f.state.before = () => undefined;
  },
};
for (const [state, arrange] of Object.entries(afterTakeover))
  test(`a hidden pane that someone took over is not closed after another restart of herdr when it ${state}`, async (t) => {
    const f = await setup(t);
    await f.runtime.start(f.spec, 'marker');
    await resume(f, 'first');
    await restartHerdr(f);
    const { process } = await f.runtime.attach(await select(f.runtime, 'w2:p1'), 'take');
    await restartHerdr(f);
    await arrange(f, process);
    await leftAlone(f, 'term2-restored2');
  });
// Through the session layer and the link of the client: the agent and whoever talks to it notice nothing of the restart but the time it took.
test('a session that took over an agent keeps it across restarts of herdr: every input reaches it once, and every reply its consumers once', async (t) => {
  const f = await setup(t);
  const methods = runtimeMethods(herdr({}, f.options), () => f.runtime, new AbortController().signal);
  const remote = machineRuntime(async (_m, method, params) =>
    (methods[method as keyof typeof methods] as Function)(params),
  ).of({ id: 'm', name: 'm', enabled: true });
  const sessions = new Sessions({ database: ':memory:', runtime: () => remote });
  sessions.start();
  t.after(() => sessions.stop());
  sessions.reconnect('m', f.runtime.head(), () => {});
  f.state.agents.push(agent(1));
  const adopt = await select(f.runtime, 'w1:p1');
  const { session } = await sessions.open({ title: 'topic', agent: { machine: 'm', adopt } });
  const told: string[] = [];
  await sessions.subscribe(session, { external: 'thread' }, ['reply', 'failed', 'stuck', 'suspended', 'closed']);
  sessions.consume('thread', (e) => {
    told.push(e.type === 'reply' ? e.text : e.type);
  });
  const say = (seq: number, text: string) => fact(seq, { type: 'reply', id: text, phase: 'final', text });
  // The records of the turn that takes input n.
  const turnOf = (n: number) => {
    const turn_id = `turn-${n}`;
    const inTurn = (record: ReturnType<typeof fact>) => ({
      ...record,
      source_id: record.source_id.with(4, turn_id),
      event: { ...record.event, turn_id },
    });
    const answer = inTurn(say(1, `reply ${n}`));
    return [answer, inTurn(fact(2, { ...end(2).event, final: answer.source_id }))];
  };
  f.state.replied('term1', 'before');
  f.state.pages.set(log, [say(1, 'before')]);
  await f.runtime.collect();
  await taken(sessions);

  const expected = ['before'];
  for (const [n, terminal] of ['term1-restored', 'term1-restored2'].entries()) {
    f.state.saveLayout();
    f.state.restart();
    // herdr lists the pane before its agent is up.
    const a: any = f.state.agents[0];
    const { agent_session } = a;
    delete a.agent_session;
    await f.runtime.collect();
    await taken(sessions);
    assert.equal((await sessions.get(session)).status, 'starting');
    await sessions.send(session, { id: `input ${n}`, text: `input ${n}` });
    await taken(sessions);
    assert.equal(f.state.inputs.length, n);

    // Someone goes on with it in its terminal before the session has it back.
    a.agent_session = agent_session;
    f.state.replied(terminal, `typed ${n}`);
    await sessions.tick();
    await taken(sessions);
    assert.equal(claimed(f, terminal), true);
    f.state.pause('log-' + terminal, null);
    await f.runtime.collect();
    await taken(sessions);
    await sessions.tick();
    await taken(sessions);
    assert.deepEqual(f.state.inputs, ['input 0', 'input 1'].slice(0, n + 1));
    f.state.pages.set('log-' + terminal, turnOf(n));
    await f.runtime.collect();
    await taken(sessions);
    expected.push(`typed ${n}`, `reply ${n}`);
    assert.deepEqual(told, expected);
  }
  assert.deepEqual((await sessions.get(session)).queued, []);

  // Once the agent itself exits, the session ends with it.
  f.state.agents = [];
  f.state.pages.set('log-term1-restored2', [...turnOf(1), { ...readerlessExit('session-1'), seq: 3 }]);
  await f.runtime.collect();
  await taken(sessions);
  assert.equal((await sessions.get(session)).status, 'closed');
});

test('a permission seen at takeover closes after a terminal answer without a journal event', async (t) => {
  const f = await setup(t);
  const a = { ...agent(1), request_ids: [3, 4], agent_status: 'working' };
  f.state.agents.push(a);
  for (const id of a.request_ids)
    f.state.requests.push({ kind: 'permission', id, tool_name: 'Run', input_preview: '', decisions: ['allow'] });
  const { process } = await f.runtime.attach(await select(f.runtime, a.pane_id), 'takeover');
  assert.deepEqual(f.runtime.store.get('process', process)?.requests, ['3', '4']);
  a.request_ids = [4];
  f.state.requests.shift();
  await f.runtime.collect();
  await f.runtime.collect();
  assert.deepEqual(f.runtime.store.get('process', process)?.requests, ['4']);
  assert.deepEqual(
    f.runtime.store
      .read()
      .filter((e) => e.type === 'request.closed')
      .map((e) => [e.request, e.how]),
    [['3', 'withdrawn']],
  );
});

for (const kind of ['codex', 'claude', 'agy'] as const) {
  test(kind + ' carries the journal turn error once across a lost ack and restart', async (t) => {
    const f = await setup(t);
    const p = await f.runtime.start({ ...f.spec, kind }, 'op');
    await f.runtime.deliver(p.process, input);
    const error = { message: 'Network retries exhausted', category: 'network' };
    const ended = kind === 'codex' ? end(1) : statusEnd(kind, 1, 'native', 'completed', 'status_idle');
    Object.assign(ended.event, { final: null, error });
    f.state.pages.set(log, [ended]);
    f.state.before = (m) => (m === 'agent.ack' ? null : undefined);
    await assert.rejects(f.runtime.collect());
    f.state.before = () => undefined;
    await f.restart();
    const ends = f.runtime.store.read().filter((e) => e.type === 'turn.ended');
    assert.deepEqual(
      ends.map((e) => [e.error, e.deliveries]),
      [[error, ['one']]],
    );
  });
}

test('turn errors require a confirmed completion without a final reply', async (t) => {
  for (const mode of ['absent', 'reply', 'cancelled', 'unconfirmed']) {
    const f = await setup(t);
    const p = await f.runtime.start(f.spec, 'op');
    await f.runtime.deliver(p.process, input);
    const ended = end(2);
    const error = { message: 'Network lost', category: 'network' };
    Object.assign(ended.event, {
      final: mode === 'reply' ? reply(1).source_id : null,
      ...(mode !== 'absent' && { error }),
      ...(mode === 'cancelled' && { reason: 'cancelled', evidence: 'turn_aborted' }),
      ...(mode === 'unconfirmed' && { reason: 'unconfirmed', evidence: 'isolated' }),
    });
    f.state.pages.set(log, [reply(1), ended]);
    await f.runtime.collect();
    const ends = f.runtime.store.read().filter((e) => e.type === 'turn.ended');
    assert.deepEqual(
      ends.map((e) => e.error),
      [undefined],
      mode,
    );
  }
});

test('a takeover never turns the Stop text of a confirmed error into a final reply', async (t) => {
  const { f, ref, steps, told } = await runningTurn(t, { text: 'Network lost' });
  await f.runtime.attach(ref, 'op');
  steps.stop();
  steps.end();
  const error = { message: 'Network lost', category: 'network' };
  for (const page of f.state.pages.values()) Object.assign(page[0].event, { error });
  await f.runtime.collect();
  assert.deepEqual(told(), [['end', null]]);
  const ended = f.runtime.store.read().find((event) => event.type === 'turn.ended');
  assert.deepEqual(ended?.error, error);
});
