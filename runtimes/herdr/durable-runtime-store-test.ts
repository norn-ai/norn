// What runtime.db holds and how the records of the journal get into it: opening the store, replay, order, positions and acknowledgements.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { askHerdr } from './relay.ts';
import { protocol } from '../../machines/link.ts';
import { agent, reply, end, fact } from './fake-herdr-events.ts';
import { DurableRuntime } from './durable-runtime.ts';
import { databasePath } from './runtime-store.ts';
import { setup, select, input, log, hook, turnEnds } from '../../testing/durable-runtime-fixtures.ts';

test('link 23 loads the durable runtime and removes the polling loop', () => {
  assert.equal(protocol, 25);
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
