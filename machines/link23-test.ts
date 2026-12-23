import { spawnSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { handoffText } from '../sessions/handoff.ts';
import { protocol } from './link.ts';
import { Commands } from '../capabilities/commands.ts';
import { FakeAgentRuntime } from '../testing/fake-agent-runtime.ts';
import { Sessions } from '../sessions/sessions.ts';

test('protocol 23 ignores body identity and rejects stale processes', async () => {
  const runtime = new FakeAgentRuntime();
  const sessions = new Sessions({ database: ':memory:', runtime: () => runtime });
  const { session } = await sessions.open(spec);
  assert.equal(sessions.caller('m', 'p1').session, session);
  const commands = new Commands({ sessions });
  commands.register('tasks', 'list', { needs: 'session', words: 'tasks', run: () => true });
  const machine = { id: 'm', name: 'm', enabled: true };
  await assert.rejects(
    commands.run(machine, 'tasks', 'list', { agent: 'forged', process: 'p1', caller: { process: 'p1' } }),
    /缺少/,
  );
  assert.throws(() => sessions.caller('m', 'stale'), /失效/);
  assert.equal(protocol, 23);
  await sessions.stop();
});
test('an outage pauses a running turn immediately and tells it once after thirty seconds', async () => {
  let now = 1;
  const runtime = new FakeAgentRuntime();
  const sessions = new Sessions({ database: ':memory:', runtime: () => runtime, now: () => now });
  const { session } = await sessions.open({
    title: 'test',
    agent: { machine: 'm', start: { kind: 'codex', cwd: '/tmp', title: 'test' } },
  });
  await sessions.send(session, { id: 'i', text: 'a' });
  await sessions.settled();
  sessions.unavailable('m', 'runtime_unreachable', 'service');
  now += 29999;
  await sessions.tick();
  assert.equal((await sessions.get(session)).stuck, undefined);
  now++;
  await sessions.tick();
  assert.equal((await sessions.get(session)).stuck, 'runtime_unreachable');
  await sessions.stop();
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as settle } from 'node:timers/promises';
import { machineRuntime } from './machine-runtime.ts';
import { runtimeMethods } from './runtime-client.ts';
import { locate } from './command-agent.ts';
import { fakeRuntimeConfig } from '../testing/fake-runtime.ts';
import type { Call } from './operations.ts';
import type { Runtime } from './runtime.ts';
import type { LocalRuntime } from './agent-runtime.ts';

const machine = { id: 'm', name: 'test', enabled: true };
// The waits of sessions s on their machines as the owner hears of them (see Sessions.machineWaits and OutageNotices), by reason and start;
// no consumer of a session hears of them.
const waits = (s: Sessions) => s.machineWaits().map((w) => [w.reason, w.since]);
const spec = { title: 'task', agent: { machine: 'm', start: { kind: 'codex' as const, cwd: '/tmp', title: 'task' } } };
function temporary(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'link23-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'tasks.db');
}
function endpoint() {
  const abort = new AbortController();
  const source = new FakeAgentRuntime();
  const calls: string[] = [];
  const api = runtimeMethods({} as Runtime, () => source as unknown as LocalRuntime, abort.signal);
  const call: Call = async (_machine, method, params) => {
    calls.push(method);
    return (api[method as keyof typeof api] as Function)(params);
  };
  return { source, calls, api, abort, runtime: machineRuntime(call).of(machine) };
}
test('one minute idle has zero list calls, one reader and a final confirmation', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { source, calls, api, runtime } = endpoint();
  const controller = new AbortController();
  const stream = runtime.events('p:0', { signal: controller.signal })[Symbol.asyncIterator]();
  const times = { sourceAt: null, observedAt: 0, committedAt: 123 };
  source.emit('x', { type: 'reply', text: 'one', ...times });
  const { cursor, sourceAt, observedAt, committedAt } = (await stream.next()).value;
  assert.equal(cursor, 'p:1');
  assert.deepEqual({ sourceAt, observedAt, committedAt }, times);
  const waiting = stream.next();
  await settle();
  await assert.rejects(runtime.events()[Symbol.asyncIterator]().next(), /already active/);
  await assert.rejects(async () => api.runtimeEvents({ reader: 'late', after: 'p:0' }), /already active/);
  for (const ms of [25000, 25000, 10000]) {
    t.mock.timers.tick(ms);
    await settle();
  }
  assert.equal(calls.filter((x) => x === 'processes' || x === 'agentList' || x === 'networkAgents').length, 0);
  assert.equal(calls.filter((x) => x === 'runtimeEvents').length, 4);
  assert.equal(source.acknowledged, 'p:1');
  controller.abort();
  assert.equal((await waiting).done, true);
  assert.equal(calls.at(-1), 'cancelEvents');
});
test('batch limits count encoded bytes and a cancelled reader cannot confirm another reader’s stream', async () => {
  const { source, api, abort } = endpoint();
  for (let i = 0; i < 101; i++) source.emit('p', { type: 'reply', text: String(i) });
  const first = await api.runtimeEvents({ reader: 'a', after: 'p:0' });
  assert.equal(first.previous, 'p:0');
  assert.deepEqual(
    first.events.map((x) => x.cursor),
    Array.from({ length: 100 }, (_, i) => 'p:' + (i + 1)),
  );
  await api.cancelEvents({ reader: 'a' });
  const next = await api.runtimeEvents({ reader: 'b', after: 'p:100' });
  assert.equal(next.events.length, 1);
  for (let i = 0; i < 3; i++) source.emit('p', { type: 'reply', text: '一'.repeat(1100000) });
  await assert.rejects(async () => api.runtimeEvents({ reader: 'a', after: 'p:101' }), /reader/);
  assert.equal((await api.runtimeEvents({ reader: 'b', after: 'p:101' })).events.length, 2);
  abort.abort();
  await assert.rejects(async () => api.runtimeEvents({ reader: 'b', after: 'p:104' }));
  assert.notEqual(source.acknowledged, 'p:104');
});
test('a transaction ignores duplicates and stops at a gap or a different stream before acknowledgement', async () => {
  for (const cursor of ['p:5', 'other:4']) {
    const source = new FakeAgentRuntime();
    const sessions = new Sessions({ database: ':memory:', runtime: () => source });
    const { session } = await sessions.open(spec);
    await sessions.subscribe(session, { external: 'view' }, ['reply']);
    const seen: string[] = [];
    sessions.consume('view', (e) => {
      if (e.type === 'reply') seen.push(e.text);
    });
    source.emit('p1', { type: 'reply', text: 'first' });
    source.log.push(source.log.at(-1)!);
    source.emit('p1', { type: 'reply', text: 'second' });
    source.log.at(-1)!.cursor = 'p:3';
    source.emit('p1', { type: 'reply', text: 'bad' });
    source.log.at(-1)!.cursor = cursor;
    await sessions.settled();
    assert.deepEqual(seen, ['first', 'second']);
    assert.equal(sessions.cursor('m'), 'p:3');
    assert.ok(sessions.paused('m'));
    await sessions.stop();
  }
});
test('a wrong batch predecessor is never committed', async () => {
  const runtime = machineRuntime((async () => ({
    previous: 'wrong:0',
    events: [{ cursor: 's:1' }],
  })) as unknown as Call).of(machine);
  await assert.rejects(runtime.events('s:0')[Symbol.asyncIterator]().next(), /predecessor/);
});
test('outage clock and the machine wait survive restart without a word to a consumer, recovery drains the offline journal before dispatch', async (t) => {
  const database = temporary(t);
  const source = new FakeAgentRuntime();
  let now = 0;
  const make = () => new Sessions({ database, now: () => now, runtime: () => source });
  let s = make();
  const { session } = await s.open(spec);
  await s.subscribe(session, { external: 'notices' }, ['stuck']);
  await s.send(session, { id: 'one', text: 'one' });
  await s.settled();
  s.unavailable('m', 'machine_offline', 'offline');
  now = 29999;
  s.reconnect('m', source.head(), () => {});
  await s.settled();
  assert.equal((await s.get(session)).stuck, undefined);
  s.unavailable('m', 'machine_offline', 'offline');
  now += 16000;
  await s.stop();
  s = make();
  s.unavailable('m', 'runtime_unreachable', 'service');
  now += 14000;
  await s.tick();
  assert.equal((await s.get(session)).stuck, undefined);
  now += 16000;
  await s.tick();
  assert.equal((await s.get(session)).stuck, 'runtime_unreachable');
  assert.deepEqual(waits(s), [['runtime_unreachable', 0]]);
  await s.stop();
  s = make();
  s.unavailable('m', 'machine_offline', 'offline');
  now += 60000;
  await s.tick();
  assert.deepEqual(waits(s), [['machine_offline', 0]]);
  const notices: string[] = [];
  s.consume('notices', (e) => {
    if (e.type === 'stuck') notices.push(e.reason);
  });
  await s.send(session, { id: 'two', text: 'two' });
  source.endTurn('p1', source.turnInput('p1'), 'done');
  const head = source.head();
  let ready: string | undefined;
  s.reconnect('m', head, () => {
    ready = s.cursor('m');
  });
  assert.equal(source.typed.length, 1);
  await s.settled();
  assert.equal(ready, head);
  assert.deepEqual(notices, []);
  assert.deepEqual(waits(s), []);
  assert.deepEqual(
    source.typed.map((x) => x[1].text),
    ['one', 'two'],
  );
  await s.stop();
});
test('locator includes only declared fields and explicit selectors carry no environment', async () => {
  const env = { BRIDGE_CLIENT_CONFIG: fakeRuntimeConfig(), FAKE_AGENT: 'a', SECRET: 'private' };
  assert.deepEqual(await locate(env), { env: { FAKE_AGENT: 'a' }, optional: false });
  assert.deepEqual(await locate(env, 'b'), { env: {}, ref: 'b', optional: false });
});
test('process operations keep their IDs, result codes and machine scope across link 23', async () => {
  const { source, runtime, calls } = endpoint();
  const started = await runtime.start(spec.agent.start, 'op');
  assert.deepEqual(await runtime.start(spec.agent.start, 'op'), started);
  const adopted = await runtime.attach('ref', 'take');
  assert.deepEqual(await runtime.attach('ref', 'take'), adopted);
  assert.equal(source.starts.length, 1);
  assert.deepEqual(source.attaches, ['ref']);
  const input = { id: 'i', text: 'text' };
  await runtime.deliver(started.process, input);
  await runtime.deliver(started.process, input);
  assert.equal(source.typed.length, 1);
  source.emit(started.process, {
    type: 'request.opened',
    request: { id: '1', kind: 'permission', toolName: 'Bash', inputPreview: 'pwd' },
  });
  await runtime.answer(started.process, '1', { decision: 'allow' });
  await assert.rejects(runtime.answer(started.process, '1', { decision: 'allow' }), { code: 'request_not_found' });
  await runtime.interrupt(started.process);
  await runtime.close(started.process);
  await runtime.detach(adopted.process);
  assert.deepEqual(source.interrupts, ['p1']);
  assert.deepEqual(source.detaches, ['p2']);
  assert.deepEqual(source.closes, ['p1']);
  assert.deepEqual(calls, [
    'start',
    'start',
    'attach',
    'attach',
    'deliver',
    'deliver',
    'answer',
    'answer',
    'interrupt',
    'close',
    'detach',
  ]);
});
test('an abandoned attach is released by its original operation after control plane restart', async (t) => {
  const database = temporary(t);
  const source = new FakeAgentRuntime();
  const attach = source.attach.bind(source);
  source.attach = async (ref, id) => {
    await attach(ref, id);
    throw Object.assign(Error('lost reply'), { code: 'machine_offline' });
  };
  let sessions = new Sessions({ database, runtime: () => source });
  await assert.rejects(sessions.open({ title: 'adopt', agent: { machine: 'm', adopt: 'pane' } }));
  await sessions.settled();
  await sessions.stop();
  sessions = new Sessions({ database, runtime: () => source });
  sessions.unavailable('m', 'machine_offline', 'offline');
  sessions.reconnect('m', source.head(), () => {});
  await sessions.settled();
  assert.deepEqual(source.detaches, ['p1']);
  assert.deepEqual(source.closes, []);
  assert.equal(sessions.paused('m'), false);
  await sessions.stop();
});
test('a lost delivery response is reconciled under its original id before a machine is ready', async () => {
  const source = new FakeAgentRuntime();
  const deliver = source.deliver.bind(source);
  const ids: string[] = [];
  source.deliver = async (process, input) => {
    ids.push(input.id);
    if (ids.length === 1) throw Object.assign(Error('disconnected'), { code: 'machine_offline' });
    return deliver(process, input);
  };
  const s = new Sessions({ database: ':memory:', runtime: () => source });
  const { session } = await s.open(spec);
  await s.send(session, { id: 'one', text: 'one' });
  await s.settled();
  await s.send(session, { id: 'two', text: 'two' });
  await s.settled();
  assert.equal(ids.length, 1);
  let reconciled = false;
  s.reconnect('m', source.head(), () => {
    reconciled = ids.length === 2 && ids[0] === ids[1];
  });
  await s.settled();
  assert.equal(reconciled, true);
  // The input sent meanwhile does not wait for the answer about the first one.
  assert.deepEqual(
    source.typed.map((x) => x[1].text),
    ['one', 'two'],
  );
  await s.stop();
});

import { checked } from './runtime-client.ts';
test('oversized first events never starve later events and cancellation releases the waiter', async () => {
  const { source, api, abort } = endpoint();
  source.emit('p', { type: 'reply', text: 'a'.repeat(9 * 1024 * 1024) });
  source.emit('p', { type: 'reply', text: '', turnId: 'native', deliveries: ['one', 'two'] });
  const edge = source.log.at(-1)!;
  assert.ok(edge.type === 'reply');
  const header = Buffer.byteLength(JSON.stringify({ previous: 'p:1', events: [edge] }));
  edge.text = 'a'.repeat(100 * 1024 * 1024 - header - 1);
  // The event batch fits exactly before the RPC wraps it in an id and result.
  assert.ok(header + edge.text.length + Buffer.byteLength('{"id":1,"result":}') > 100 * 1024 * 1024);
  source.emit('p', { type: 'reply', text: 'last' });
  const batch = (after: string) => api.runtimeEvents({ reader: 'r', after });
  const first = await batch('p:0');
  assert.deepEqual(
    first.events.map((e) => e.cursor),
    ['p:1'],
  );
  assert.equal(first.events[0].type, 'reply');
  const next = await batch('p:1');
  assert.deepEqual(
    next.events.map((e) => [e.cursor, e.type]),
    [
      ['p:2', 'journal'],
      ['p:3', 'reply'],
    ],
  );
  assert.ok(
    next.events[0].type === 'journal' && next.events[0].status === 'gap' && next.events[0].reason === 'event_too_large',
  );
  assert.deepEqual([next.events[0].turnId, next.events[0].deliveries], ['native', ['one', 'two']]);
  let released = false;
  const waiting = Promise.resolve(batch('p:3')).then(() => (released = true));
  await settle();
  await api.cancelEvents({ reader: 'r' });
  await settle();
  abort.abort();
  assert.equal(released, true);
  await waiting;
  assert.equal(source.acknowledged, 'p:3');
});
test('checked names each missing local operation', () => {
  const local = new Proxy({}, { get: (_, k) => (k === 'retry' ? undefined : () => {}) }) as LocalRuntime;
  assert.throws(() => checked(local), /缺少 retry/);
});

test('a blocked kind preserves inputs, of which no consumer hears, while other processes can run', async () => {
  const source = new FakeAgentRuntime();
  const s = new Sessions({ database: ':memory:', runtime: () => source });
  const { session } = await s.open(spec);
  const notices: string[] = [];
  await s.subscribe(session, { external: 'n' }, ['stuck', 'failed']);
  s.consume('n', (e) => {
    notices.push(e.type);
  });
  source.exit('p1');
  await s.settled();
  for (let i = 0; i < 2; i++)
    source.startFailures.push(Object.assign(Error('codex missing'), { code: 'kind_unavailable' }));
  await s.send(session, { id: 'i', text: 'kept' });
  await s.settled();
  await s.tick();
  await s.settled();
  assert.deepEqual((await s.get(session)).queued, ['i']);
  assert.deepEqual(notices, []);
  // The machine waits list it only once it held the inputs for 30 seconds, which this test does not wait for.
  assert.deepEqual(s.machineWaits(), []);
  assert.equal(s.paused('m'), false);
  await s.tick();
  await s.settled();
  assert.equal(source.typed[0][1].text, 'kept');
  assert.deepEqual(s.machineWaits(), []);
  await s.stop();
});
test('an operation timeout never pauses a machine and idle sessions never notify', async () => {
  let now = 0;
  const source = new FakeAgentRuntime(),
    s = new Sessions({ database: ':memory:', runtime: () => source, now: () => now });
  const { session } = await s.open(spec);
  source.startFailures.push(Object.assign(Error('timeout'), { code: 'runtime_unreachable' }));
  await assert.rejects(s.open(spec));
  assert.equal(s.paused('m'), false);
  s.unavailable('m', 'runtime_unreachable', 'down');
  now = 40000;
  await s.tick();
  assert.equal((await s.get(session)).stuck, undefined);
  s.unavailable('other', 'runtime_unreachable', 'exact reason');
  await assert.rejects(s.open({ ...spec, agent: { ...spec.agent, machine: 'other' } }), /exact reason/);
  await s.stop();
});
test('journal waits survive retry failures and resume in order, listed as one machine wait of which no consumer hears', async (t) => {
  const { source, runtime } = endpoint();
  let now = 0;
  const s = new Sessions({ database: ':memory:', runtime: () => runtime, now: () => now });
  t.after(() => s.stop());
  s.reconnect('m', source.head(), () => {});
  await s.settled();
  const { session } = await s.open(spec);
  const notices: string[] = [];
  await s.subscribe(session, { external: 'n' }, ['stuck']);
  s.consume('n', (e) => {
    if (e.type === 'stuck') notices.push(e.reason);
  });
  for (let i = 0; i < 3; i++) source.retryFailures.push(Error('still paused'));
  source.emit('p1', { type: 'journal', status: 'gap', reason: 'lost', gapFromByte: 12 });
  await s.settled();
  await s.send(session, { id: 'a', text: 'one' });
  await s.settled();
  assert.deepEqual(source.retries, ['p1']);
  assert.equal(source.typed.length, 0);
  s.unavailable('m', 'machine_offline', 'down');
  now = 40000;
  await s.tick();
  s.reconnect('m', source.head(), () => {});
  await s.settled();
  await s.send(session, { id: 'b', text: 'two' });
  await s.settled();
  assert.deepEqual(source.retries, ['p1', 'p1', 'p1']);
  assert.deepEqual(notices, []);
  assert.deepEqual(waits(s), [['journal_gap', 0]]);
  source.emit('p1', { type: 'journal', status: 'resumed', reason: 'ok' });
  await s.settled();
  assert.equal(source.typed.length, 1);
  assert.equal((await s.get(session)).stuck, undefined);
  assert.deepEqual(waits(s), []);
});
test('aborted readers cannot report errors on the replacement generation', async () => {
  const source = new FakeAgentRuntime();
  let reject!: (e: Error) => void;
  const pending = new Promise<void>((_, r) => (reject = r));
  const events = source.events.bind(source);
  source.events = async function* () {
    await pending;
    yield* events();
  };
  const s = new Sessions({ database: ':memory:', runtime: () => source });
  await s.open(spec);
  s.unavailable('m', 'machine_offline', 'gone');
  source.events = events;
  s.reconnect('m', source.head(), () => {});
  await s.settled();
  reject(Error('late'));
  await settle();
  assert.equal(s.paused('m'), false);
  await s.stop();
});
test('continuation replies stay with the topic and unconfirmed endings say so', async (t) => {
  const { source, runtime } = endpoint();
  const s = new Sessions({ database: ':memory:', runtime: () => runtime });
  t.after(() => s.stop());
  s.reconnect('m', source.head(), () => {});
  await s.settled();
  const { session } = await s.open(spec);
  const seen: any[] = [];
  await s.subscribe(session, { external: 'n' }, ['turn.ended', 'reply']);
  s.consume('n', (e) => {
    seen.push(e);
  });
  await s.send(session, { id: 'one', text: 'one' });
  await s.settled();
  source.emit('p1', {
    type: 'turn.ended',
    input: source.turnInput('p1'),
    reason: 'unconfirmed',
    final: null,
    backgroundPending: true,
  });
  await s.settled();
  source.emit('p1', { type: 'turn.started', continuesTurnId: 'old' });
  await s.settled();
  await s.send(session, { id: 'next', text: 'next' });
  await s.settled();
  source.emit('p1', { type: 'reply', text: 'continued' });
  source.emit('p1', { type: 'turn.ended', continuesTurnId: 'old' });
  await s.settled();
  assert.ok(seen[0].unconfirmed && seen[0].interrupted);
  assert.match(handoffText({ title: 't', id: session }, seen[0])!, /无法确认是否完成/);
  assert.equal(seen[1].text, 'continued');
  assert.deepEqual(seen[2].inputs, []);
  assert.equal(source.typed.length, 2);
});

test('an exit during a delivery waits for the actual delivery outcome', async () => {
  const source = new FakeAgentRuntime();
  const s = new Sessions({ runtime: () => source, database: ':memory:' });
  const { session } = await s.open(spec);
  const notices: string[] = [];
  await s.subscribe(session, { external: 'x' }, ['failed']);
  s.consume('x', (e) => {
    if (e.type === 'failed') notices.push(e.reason);
  });
  let before: string[] | undefined;
  source.deliver = async (p) => {
    source.exit(p);
    await settle();
    before = [...notices];
    throw Object.assign(Error('unknown'), { code: 'timed_out' });
  };
  await s.send(session, { id: 'i', text: 'x' });
  await s.settled();
  assert.deepEqual(before, []);
  assert.deepEqual(notices, ['exited']);
  await s.stop();
});
test('superseded delivery and stopped recovery cannot pause the current generation or keep cancelling', async () => {
  const source = new FakeAgentRuntime(),
    s = new Sessions({ runtime: () => source, database: ':memory:' });
  const { session } = await s.open(spec);
  source.deliverAnswers.push(Object.assign(Error('gone'), { code: 'machine_offline', superseded: true }));
  await s.send(session, { id: 'i', text: 'x' });
  await s.settled();
  assert.equal(s.paused('m'), false);
  source.startFailures.push(Object.assign(Error('timeout'), { code: 'runtime_unreachable' }));
  source.cancel = async () => {
    throw Error('offline during initial cancellation');
  };
  await assert.rejects(s.open(spec));
  const calls: string[] = [];
  source.cancel = async (op) => {
    calls.push(op);
    await s.stop();
  };
  s.reconnect('m', source.head(), () => assert.fail('stopped'));
  await s.settled();
  assert.equal(calls.length, 1);
});

import { fixtureCommands } from '../testing/fixtures.ts';
test('stale process identities cannot become unowned or anonymous even for reads', async () => {
  const s = new Sessions({ database: ':memory:', runtime: () => new FakeAgentRuntime() });
  const c = new Commands({ sessions: s });
  c.register('tasks', 'agents', { needs: 'machine', words: 'norn task', run: () => true });
  await assert.rejects(c.run(machine, 'tasks', 'agents', {}, { process: 'gone' }), /失效/);
  await assert.rejects(fixtureCommands(c, s).run(machine, 'tasks', 'agents', { agent: 'gone' }), /失效/);
  await s.stop();
});

test('machine proxy distinguishes transport loss from a local uncertain delivery', async () => {
  let calls = 0;
  for (const [method, fields, expected] of [
    ['deliver', { code: 'client_offline' }, { code: 'machine_offline', notSent: true }],
    [
      'deliver',
      { code: 'disconnected', superseded: true },
      { code: 'machine_offline', notSent: false, superseded: true },
    ],
    ['deliver', { timedOut: true }, { code: 'runtime_unreachable' }],
    ['deliver', { timedOut: true, code: 'timed_out' }, { code: 'timed_out' }],
    ['start', { timedOut: true, code: 'timed_out' }, { code: 'runtime_unreachable' }],
    ['start', { code: 'kind_unavailable' }, { code: 'kind_unavailable' }],
  ] as const) {
    const original = Object.freeze(Object.assign(Error('exact'), fields));
    const proxy = machineRuntime(async () => {
      calls++;
      throw original;
    });
    const runtime = proxy.of(machine);
    await assert.rejects(
      method === 'start' ? runtime.start(spec.agent.start, 'id') : runtime.deliver('p', { id: 'i', text: 't' }),
      { ...expected, message: 'exact' },
    );
    await assert.rejects(proxy.of({ ...machine, enabled: false }).retry('p'), { code: 'machine_offline' });
  }
  assert.equal(calls, 6);
});

test('a journal pause arriving during delivery retains the delivery ID through recovery', async (t) => {
  const r = new FakeAgentRuntime();
  const s = new Sessions({ database: ':memory:', runtime: () => r });
  t.after(() => s.stop());
  const { session } = await s.open(spec);
  const send = r.deliver.bind(r),
    ids: string[] = [];
  r.deliver = async (p, input) => {
    ids.push(input.id);
    if (ids.length === 1) {
      r.retryFailures.push(Error('still paused'));
      r.emit(p, { type: 'journal', status: 'paused', reason: 'conflict' });
      await settle();
      throw Object.assign(Error('paused'), { code: 'runtime_unreachable' });
    }
    return send(p, input);
  };
  await s.send(session, { id: 'kept', text: 'kept' });
  await s.settled();
  assert.equal((await s.get(session)).stuck, 'journal_paused');
  r.emit('p1', { type: 'journal', status: 'resumed', reason: 'ok' });
  await s.settled();
  assert.deepEqual(ids, [ids[0], ids[0]]);
  assert.equal(r.typed[0][1].text, 'kept');
});

test('exit settles confirmed inputs exactly once despite a late acknowledgement', async (t) => {
  const { source, runtime } = endpoint();
  const s = new Sessions({ runtime: () => runtime, database: ':memory:' });
  t.after(() => s.stop());
  s.reconnect('m', source.head(), () => {});
  await s.settled();
  const { session } = await s.open(spec);
  const failures: unknown[] = [];
  await s.subscribe(session, { external: 'out' }, ['failed']);
  s.consume('out', (e) => {
    if (e.type === 'failed') failures.push([e.inputs, e.reason]);
  });
  await s.send(session, { id: 'primary', text: 'first' });
  await s.settled();
  const prior = source.turnInput('p1')!;
  const pending = Promise.withResolvers<void>();
  source.deliver = async (p, input) => {
    source.emit(p, { type: 'exited', turnId: 'native', deliveries: [prior, input.id, input.id] });
    await pending.promise;
    throw Object.assign(Error('late'), { code: 'disconnected' });
  };
  await s.send(session, { id: 'joined', text: 'second' });
  await settle();
  await settle();
  const before = structuredClone(failures);
  pending.resolve();
  await s.settled();
  assert.deepEqual(before, [[['primary', 'joined'], 'exited']]);
  assert.deepEqual(failures, before);
  assert.equal(s.paused('m'), false);
  assert.deepEqual((await s.get(session)).queued, []);
  assert.equal(source.typed.length, 1);
});

test('truncated metadata cannot match an input, conversation, request or pending exit delivery', async (t) => {
  const { source, runtime } = endpoint();
  const s = new Sessions({ runtime: () => runtime, database: ':memory:' });
  t.after(() => s.stop());
  s.reconnect('m', source.head(), () => {});
  await s.settled();
  const { session } = await s.open(spec);
  const failures: string[] = [];
  await s.subscribe(session, { external: 'out' }, ['failed']);
  s.consume('out', (e) => {
    if (e.type === 'failed') failures.push(e.reason);
  });
  await s.send(session, { id: 'i', text: 'first' });
  await s.settled();
  source.emit('p1', { type: 'resume', resume: 'original' });
  source.emit('p1', { type: 'resume', resume: 'prefix', metadataTruncated: true });
  source.emit('p1', {
    type: 'request.opened',
    request: { id: 'prefix', kind: 'permission', toolName: 'tool', inputPreview: '' },
    metadataTruncated: true,
  });
  source.retryFailures.push(Error('still paused'));
  source.emit('p1', { type: 'turn.ended', input: source.turnInput('p1'), metadataTruncated: true });
  await s.settled();
  const state = await s.get(session);
  assert.equal(state.conversation, 'original');
  assert.deepEqual(state.requests, []);
  assert.deepEqual(state.current, ['i']);
  assert.equal(state.stuck, 'journal_gap');
  assert.equal(state.journalReason, 'metadata_truncated');
  source.emit('p1', { type: 'journal', status: 'resumed', reason: 'verified' });
  await s.settled();
  let before: string[] | undefined;
  source.deliver = async (p, input) => {
    source.emit(p, { type: 'exited', deliveries: [input.id], metadataTruncated: true });
    await settle();
    before = [...failures];
    throw Object.assign(Error('unknown'), { code: 'timed_out' });
  };
  await s.send(session, { id: 'pending', text: 'second' });
  await s.settled();
  assert.deepEqual(before, ['exited']);
  assert.deepEqual(failures, ['exited', 'exited']);
});

for (const adopted of [false, true])
  for (const list of ['listed', 'unlisted', 'absent', 'truncated'])
    for (const outcome of list === 'listed' ? ['delivered'] : ['delivered', 'timed_out', 'gone'])
      test(
        'exit replay reconciles all unsettled deliveries ' + list + ' ' + outcome + ' adopted=' + adopted,
        async (t) => {
          const source = new FakeAgentRuntime(),
            database = temporary(t);
          const open = () => new Sessions({ database, runtime: () => source });
          let s = open();
          t.after(() => s.stop());
          const { session } = await s.open(adopted ? { ...spec, agent: { machine: 'm', adopt: 'pane' } } : spec);
          await s.subscribe(session, { external: 'out' }, ['failed', 'closed']);
          const attempts: string[][] = [];
          const send = source.deliver.bind(source);
          source.deliver = async (p, input) => {
            attempts.push([p, input.id]);
            if (attempts.length === 1) throw Object.assign(Error('lost'), { code: 'machine_offline' });
            if (p !== 'p1') return send(p, input);
            if (outcome === 'timed_out') throw Object.assign(Error('uncertain'), { code: 'timed_out' });
            if (outcome === 'gone') return { delivered: false, reason: 'gone' };
            return { delivered: true };
          };
          await s.send(session, { id: 'pending', text: 'pending' });
          await s.settled();
          assert.equal(attempts.length, 1);
          await s.stop();
          const id = attempts[0][1];
          source.emit('p1', {
            type: 'exited',
            turnId: 'native',
            deliveries: list === 'absent' ? undefined : list === 'unlisted' ? ['another'] : [id],
            ...(list === 'truncated' && { metadataTruncated: true as const }),
          });
          const results: unknown[] = [];
          for (let replay = 0; replay < 2; replay++) {
            if (replay) await s.stop();
            s = open();
            s.consume('out', (e) => {
              if (e.type === 'failed') results.push([e.inputs, e.reason]);
              if (e.type === 'closed') results.push(['closed', e.reason]);
            });
            s.reconnect('m', source.head(), () => {});
            await s.settled();
            assert.equal(s.cursor('m'), source.head());
            assert.equal(s.paused('m'), false);
            assert.deepEqual(
              attempts.filter(([p]) => p === 'p1'),
              Array(list === 'listed' ? 1 : 2).fill(['p1', id]),
            );
            const replace = !adopted && outcome === 'gone';
            assert.deepEqual(
              attempts.filter(([p]) => p !== 'p1').map(([p]) => p),
              replace ? ['p2'] : [],
            );
            assert.deepEqual(
              source.typed.map(([p, i]) => [p, i.text]),
              replace ? [['p2', 'pending']] : [],
            );
            assert.deepEqual(
              results,
              replace
                ? []
                : [[['pending'], outcome === 'gone' ? 'closed' : 'exited'], ...(adopted ? [['closed', 'exited']] : [])],
            );
          }
        },
      );

for (const restart of [false, true])
  for (const outcome of ['delivered', 'unknown', 'gone'] as const)
    test(
      'lost joined delivery checks the exited process before any replacement ' + restart + ' ' + outcome,
      async (t) => {
        const source = new FakeAgentRuntime(),
          database = temporary(t);
        const open = () => new Sessions({ runtime: () => source, database });
        let s = open();
        t.after(() => s.stop());
        const { session } = await s.open(spec);
        await s.subscribe(session, { external: 'out' }, ['failed']);
        await s.send(session, { id: 'a', text: 'A' });
        await s.settled();
        const attempts: string[][] = [];
        const send = source.deliver.bind(source);
        source.deliver = async (p, i) => {
          attempts.push([p, i.id]);
          if (attempts.length === 1) throw Object.assign(Error('lost'), { code: 'machine_offline' });
          if (p === 'p1') {
            if (attempts.length === 2)
              throw Object.assign(Error('still offline'), { code: 'machine_offline', notSent: true });
            if (outcome === 'gone') return { delivered: false, reason: 'gone' };
            if (outcome === 'unknown') throw Object.assign(Error('unknown'), { code: 'timed_out' });
            return { delivered: true };
          }
          return send(p, i);
        };
        await s.send(session, { id: 'b', text: 'B' });
        await s.settled();
        if (restart) {
          await s.stop();
          s = open();
        }
        source.exit('p1');
        const failures: unknown[] = [];
        s.consume('out', (e) => {
          if (e.type === 'failed') failures.push([e.inputs, e.reason]);
        });
        for (let i = 0; i < 2; i++) {
          s.reconnect('m', source.head(), () => {});
          await s.settled();
        }
        assert.deepEqual(attempts.slice(0, 3), Array(3).fill(attempts[0]));
        assert.deepEqual(
          attempts.slice(3).map(([p]) => p),
          outcome === 'gone' ? ['p2'] : [],
        );
        assert.deepEqual(
          failures,
          outcome === 'gone'
            ? [[['a'], 'exited']]
            : [
                [['a'], 'exited'],
                [['b'], 'exited'],
              ],
        );
      },
    );
test('an unreachable journal keeps the delivery ID, and an input that the agent refused goes again under a new one until it is typed once', async (t) => {
  const source = new FakeAgentRuntime(),
    s = new Sessions({ database: ':memory:', runtime: () => source });
  t.after(() => s.stop());
  const { session } = await s.open({ title: 'take', agent: { machine: 'm', adopt: 'manual' } });
  const ids: string[] = [];
  const send = source.deliver.bind(source);
  source.deliver = async (p, i) => {
    ids.push(i.id);
    if (ids.length === 1) throw Object.assign(Error('journal_busy'), { code: 'runtime_unreachable' });
    if (ids.length === 2) return { delivered: false, reason: 'busy' };
    if (ids.length === 3) return { delivered: false, reason: 'waiting' };
    return send(p, i);
  };
  await s.send(session, { id: 'b', text: 'B' });
  await s.settled();
  for (let i = 0; i < 3; i++) {
    await s.tick();
    await s.settled();
  }
  // The machine may have typed the input when its journal was unreachable, so the retry asks about that delivery. A refusal says nothing
  // was typed: the input waits again, and goes with what comes after it in a new delivery.
  assert.equal(ids[1], ids[0]);
  assert.equal(new Set(ids).size, 3);
  assert.equal(source.typed.length, 1);
});

test('a joined continuation settles and gives its final reply only to the joining input before late acknowledgement', async (t) => {
  const r = new FakeAgentRuntime(),
    s = new Sessions({ database: ':memory:', runtime: () => r });
  t.after(() => s.stop());
  const { session } = await s.open(spec);
  const seen: unknown[] = [];
  s.consume('caller', (e) => {
    seen.push(e.type === 'turn.ended' ? [e.inputs, s.finalReply(e)?.text] : e.type);
  });
  r.deliver = async (p, i) => {
    const turn = { turnId: 'child', continuesTurnId: 'parent', deliveries: [i.id] };
    r.emit(p, { type: 'turn.started', ...turn });
    r.emit(p, { type: 'reply', text: 'final', phase: 'final', deliveries: [i.id] });
    r.emit(p, { type: 'turn.ended', ...turn, joined: [i.id] });
    await settle();
    return { delivered: true };
  };
  await s.send(session, { id: 'joined', text: 'test' }, { replyTo: { external: 'caller' } });
  await s.settled();
  assert.deepEqual(seen, [[['joined'], 'final']]);
  assert.equal((await s.get(session)).status, 'idle');
  assert.deepEqual((await s.get(session)).current, []);
  r.emit('p1', { type: 'reply', text: 'unrelated' });
  r.exit('p1');
  await s.settled();
  assert.deepEqual(seen, [[['joined'], 'final']]);
});
test('terminal cancellation does not imply an interrupt by the session', async (t) => {
  const r = new FakeAgentRuntime(),
    s = new Sessions({ database: ':memory:', runtime: () => r });
  t.after(() => s.stop());
  const { session } = await s.open(spec);
  const ended: boolean[] = [];
  await s.subscribe(session, { external: 'end' }, ['turn.ended']);
  s.consume('end', (e) => {
    if (e.type === 'turn.ended') ended.push(e.interrupted);
  });
  r.emit('p1', { type: 'turn.ended', reason: 'cancelled' });
  await s.settled();
  assert.deepEqual(ended, [false]);
});

test('machine recovery checks a newly paused journal and backs off while work is waiting, with one machine wait of which no consumer hears', async (t) => {
  let now = 0;
  const r = new FakeAgentRuntime(),
    s = new Sessions({ runtime: () => r, database: ':memory:', now: () => now });
  t.after(() => s.stop());
  const { session } = await s.open(spec);
  const notices: string[] = [];
  await s.subscribe(session, { external: 'out' }, ['stuck']);
  s.consume('out', (e) => {
    if (e.type === 'stuck') notices.push(e.reason);
  });
  r.emit('p1', { type: 'journal', status: 'gap', reason: 'idle' });
  await s.settled();
  assert.deepEqual([notices, waits(s)], [[], []]);
  r.emit('p1', { type: 'journal', status: 'resumed', reason: 'ok' });
  await s.settled();
  s.unavailable('m', 'machine_offline', 'offline');
  await s.send(session, { id: 'i', text: 'work' });
  now = 31000;
  await s.tick();
  await s.settled();
  assert.deepEqual(waits(s), [['machine_offline', 0]]);
  for (let i = 0; i < 3; i++) r.retryFailures.push(Error('still paused'));
  r.emit('p1', { type: 'journal', status: 'paused', reason: 'invalid_record' });
  s.reconnect('m', r.head(), () => {});
  await s.settled();
  assert.equal(r.retries.length, 1);
  await s.tick();
  await s.settled();
  assert.equal(r.retries.length, 1);
  now += 10000;
  await s.tick();
  await s.settled();
  assert.equal(r.retries.length, 2);
  // The journal that pauses as the machine comes back is a wait of its own, listed only once it held the inputs for 30 seconds.
  assert.deepEqual([notices, waits(s)], [[], []]);
  r.emit('p1', { type: 'journal', status: 'paused', reason: 'session_mismatch' });
  await s.settled();
  assert.equal(r.retries.length, 3);
  r.emit('p1', { type: 'journal', status: 'resumed', reason: 'ok' });
  await s.settled();
  assert.deepEqual([notices, waits(s)], [[], []]);
  assert.equal(r.typed.length, 1);
});
test('a start or a delivery that finds the runtime unreachable is tried again at each tick, never taken for an outage of the machine, listed as a failed delivery once it failed for 30 seconds, and resumes on success', async (t) => {
  for (const start of [true, false]) {
    let now = 0;
    const r = new FakeAgentRuntime(),
      s = new Sessions({ runtime: () => r, database: ':memory:', now: () => now });
    t.after(() => s.stop());
    const { session } = await s.open(spec);
    const notices: string[] = [];
    await s.subscribe(session, { external: 'out' }, ['stuck', 'failed']);
    s.consume('out', (e) => {
      if (e.type === 'stuck' || e.type === 'failed') notices.push(e.reason);
    });
    if (start) r.exit('p1');
    await s.settled();
    for (let i = 0; i < 4; i++)
      (start ? r.startFailures : r.deliverAnswers).push(Object.assign(Error('busy'), { code: 'runtime_unreachable' }));
    await s.send(session, { id: 'i', text: 'keep' });
    await s.settled();
    for (const ms of [29000, 31000, 60000, 90000]) {
      now = ms;
      await s.tick();
      await s.settled();
      const listed = ms === 31000 || ms === 60000 ? [['delivery_failed', 0]] : [];
      assert.deepEqual([notices, waits(s)], [[], listed], String(ms));
      assert.notEqual((await s.get(session)).stuck, 'runtime_unreachable');
    }
    assert.equal(r.typed.length, 1);
    assert.equal((await s.get(session)).stuck, undefined);
    assert.deepEqual(waits(s), []);
  }
});
test('an ambiguous open is cancelled before another intent can start a second process', async (t) => {
  const r = new FakeAgentRuntime(),
    s = new Sessions({ database: ':memory:', runtime: () => r });
  t.after(() => s.stop());
  const start = r.start.bind(r);
  r.start = async (spec, id) => {
    const p = await start(spec, id);
    if (p.process === 'p1') throw Object.assign(Error('timeout'), { code: 'runtime_unreachable' });
    assert.deepEqual(r.closes, ['p1']);
    return p;
  };
  await assert.rejects(s.open(spec, { id: 'intent' }), /timeout/);
  await s.tick();
  await s.settled();
  assert.deepEqual(r.closes, ['p1']);
  await s.open(spec, { id: 'intent' });
  assert.equal(r.starts.length, 2);
});
test('the backend test watchdog kills a file with a blocked event loop', (t) => {
  const file = temporary(t) + '.mjs';
  fs.writeFileSync(file, "import test from 'node:test';test('loop',()=>{for(;;){}});");
  const result = spawnSync(process.execPath, ['--import', './testing/test-watchdog.mjs', '--test', file], {
    encoding: 'utf8',
    timeout: 5000,
    env: { ...process.env, NODE_TEST_CONTEXT: undefined, NORN_TEST_FILE_TIMEOUT_MS: '400' },
  });
  assert.equal(result.status, 1);
  assert.match(result.stdout + result.stderr, /test file exceeded 400 ms/);
});
import { fakeRuntimes } from '../testing/fake-runtime.ts';
test('fixture operations use the production offline mapping', async () => {
  const f = fakeRuntimes(),
    r = f.of('m');
  f.down = Object.assign(Error('lost'), { code: 'client_offline' });
  for (const call of [
    () => r.start(spec.agent.start, 'op'),
    () => r.attach('a', 'take'),
    () => r.close('a'),
    () => r.detach('a'),
    () => r.interrupt('a'),
    () => r.answer('a', '1', { decision: 'allow' }),
    () => f.processes(machine),
  ]) {
    await assert.rejects(call, { code: 'machine_offline', notSent: true });
  }
});

test('aborting a proxy reader discards a late batch and the rest of a partial batch', async () => {
  for (const partial of [false, true]) {
    const response = Promise.withResolvers<unknown>(),
      abort = new AbortController();
    const r = machineRuntime((async (_, method) => (method === 'cancelEvents' ? {} : response.promise)) as Call).of(
      machine,
    );
    let checks = 0;
    const it = r.events('p:0', { signal: abort.signal, checkpoint: () => checks++ })[Symbol.asyncIterator]();
    const next = it.next();
    if (!partial) abort.abort();
    response.resolve({ previous: 'p:0', events: [1, 2].map((i) => ({ cursor: 'p:' + i })) });
    if (partial) {
      assert.equal((await next).done, false);
      abort.abort();
    }
    assert.equal((await (partial ? it.next() : next)).done, true);
    assert.equal(checks, Number(partial));
  }
});
test('reader ownership survives a completed page and only matching cancellation releases the waiter', async () => {
  const { api, abort, source } = endpoint();
  source.emit('x', { type: 'reply', text: 'test' });
  await api.runtimeEvents({ reader: 'owner', after: 'p:0' });
  await assert.rejects(async () => api.runtimeEvents({ reader: 'wrong', after: 'p:0' }), /already active/);
  let done = false,
    rejected = false;
  const wait = Promise.resolve(api.runtimeEvents({ reader: 'owner', after: 'p:1' })).then(() => (done = true));
  await api.cancelEvents({ reader: 'wrong' });
  await settle();
  const concurrent = Promise.resolve(api.runtimeEvents({ reader: 'owner', after: 'p:1' })).catch(
    () => (rejected = true),
  );
  await settle();
  const before = [done, rejected];
  abort.abort();
  await settle();
  const released = done;
  await api.cancelEvents({ reader: 'owner' });
  assert.deepEqual(before, [false, true]);
  assert.equal(released, true);
  await Promise.all([wait, concurrent]);
});
test('a replaced session reader cannot apply a late event', async () => {
  const r = new FakeAgentRuntime(),
    gate = Promise.withResolvers<void>();
  const events = r.events.bind(r);
  r.events = async function* () {
    await gate.promise;
    yield { process: 'p1', at: 1, cursor: 'p:2', type: 'resume', resume: 'stale' };
  };
  const s = new Sessions({ database: ':memory:', runtime: () => r });
  await s.open(spec);
  s.unavailable('m', 'machine_offline', 'lost');
  r.events = events;
  s.reconnect('m', r.head(), () => {});
  await s.settled();
  const cursor = s.cursor('m');
  gate.resolve();
  await settle();
  assert.equal(s.cursor('m'), cursor);
  await s.stop();
});
test('reconnect rejects another stream or a truncated head', async () => {
  const r = new FakeAgentRuntime(),
    s = new Sessions({ database: ':memory:', runtime: () => r });
  await s.open(spec);
  await s.settled();
  assert.equal(s.cursor('m'), 'p:1');
  for (const head of ['other:1', 'p:0']) assert.throws(() => s.reconnect('m', head, () => {}), /stream changed/);
  await s.stop();
});
test('superseded starts and replacements cannot pause a new connection', async () => {
  for (const start of [true, false]) {
    const r = new FakeAgentRuntime(),
      s = new Sessions({ database: ':memory:', runtime: () => r });
    const { session } = await s.open(spec);
    const error = Object.assign(Error('lost'), { code: 'machine_offline', superseded: true });
    if (start) {
      r.exit('p1');
      await s.settled();
      r.startFailures.push(error);
      await s.send(session, { id: 'next', text: 'next' });
    } else {
      r.closeFailures.push(error);
      await s.renew(session);
    }
    await s.settled();
    assert.equal(r.startFailures.length + r.closeFailures.length, 0);
    assert.equal(s.paused('m'), false);
    await s.stop();
  }
});

test('a paused journal retries for a current input even without a queued successor', async (t) => {
  let now = 0;
  const r = new FakeAgentRuntime(),
    s = new Sessions({ database: ':memory:', runtime: () => r, now: () => now });
  t.after(() => s.stop());
  const { session } = await s.open(spec);
  await s.send(session, { id: 'in', text: 'work' });
  await s.settled();
  for (let i = 0; i < 3; i++) r.retryFailures.push(Error('still paused'));
  r.emit('p1', { type: 'journal', status: 'paused', reason: 'invalid_record' });
  await s.settled();
  assert.equal(r.retries.length, 1);
  now += 10000;
  await s.tick();
  await s.settled();
  assert.equal(r.retries.length, 2);
});
test('only an initial missing process permits requeue', async (t) => {
  const r = new FakeAgentRuntime(),
    s = new Sessions({ database: ':memory:', runtime: () => r });
  t.after(() => s.stop());
  const { session } = await s.open(spec);
  r.deliverAnswers.push(Object.assign(Error('unknown'), { code: 'process_not_found' }));
  await s.send(session, { id: 'one', text: 'one' });
  await s.settled();
  await s.tick();
  await s.settled();
  assert.deepEqual(
    r.typed.map(([p, i]) => [p, i.text]),
    [['p2', 'one']],
  );
});
test('a transport outage under a persistent kind wait lists only the kind wait, once it held the inputs for 30 seconds, and no consumer hears of it', async (t) => {
  let now = 0;
  const r = new FakeAgentRuntime(),
    s = new Sessions({ database: ':memory:', runtime: () => r, now: () => now });
  t.after(() => s.stop());
  const { session } = await s.open(spec);
  const notices: string[] = [];
  await s.subscribe(session, { external: 'out' }, ['stuck']);
  s.consume('out', (e) => {
    if (e.type === 'stuck') notices.push(e.reason);
  });
  r.exit('p1');
  await s.settled();
  for (let i = 0; i < 2; i++) r.startFailures.push(Object.assign(Error('kind'), { code: 'kind_unavailable' }));
  await s.send(session, { id: 'one', text: 'one' });
  await s.settled();
  assert.deepEqual(waits(s), []);
  s.unavailable('m', 'runtime_unreachable', 'down');
  now += 31000;
  await s.tick();
  await s.settled();
  assert.deepEqual(waits(s), [['kind_unavailable', 0]]);
  s.reconnect('m', r.head(), () => {});
  await s.settled();
  assert.deepEqual(waits(s), [['kind_unavailable', 0]]);
  assert.deepEqual(notices, []);
  await s.tick();
  await s.settled();
  assert.equal(r.typed.length, 1);
  assert.deepEqual(waits(s), []);
});

test('a timed out resume cannot launch a fresh process before cancellation', async (t) => {
  const r = new FakeAgentRuntime(),
    s = new Sessions({ database: ':memory:', runtime: () => r });
  t.after(() => s.stop());
  const start = r.start.bind(r);
  r.start = async (params, id) => {
    const result = await start(params, id);
    if (params.resume) throw Object.assign(Error('resume timeout'), { code: 'timed_out' });
    return result;
  };
  await assert.rejects(
    s.open({ ...spec, agent: { ...spec.agent, start: { ...spec.agent.start, resume: 'existing' } } }),
    /resume timeout/,
  );
  assert.equal(r.starts.length, 1);
  assert.deepEqual(r.closes, ['p1']);
});

test('a successful retry waits for the delayed resumed event without telling the owner', async (t) => {
  const r = new FakeAgentRuntime(),
    s = new Sessions({ database: ':memory:', runtime: () => r });
  t.after(() => s.stop());
  const { session } = await s.open(spec);
  const notices: string[] = [];
  await s.subscribe(session, { external: 'watch' }, ['stuck']);
  s.consume('watch', (e) => {
    if (e.type === 'stuck') notices.push(e.reason);
  });
  r.retry = async (p) => {
    r.retries.push(p);
  };
  r.emit('p1', { type: 'journal', status: 'paused', reason: 'journal_changed' });
  await s.settled();
  await s.send(session, { id: 'one', text: 'work' });
  await s.settled();
  assert.deepEqual(r.retries, ['p1']);
  assert.deepEqual(r.typed, []);
  assert.deepEqual(notices, []);
  r.emit('p1', { type: 'journal', status: 'resumed', reason: 'journal_changed' });
  await s.settled();
  assert.deepEqual(notices, []);
  assert.equal(r.typed.length, 1);
});
test('a paused idle stream and a pending retry cannot hide a machine outage from the machine waits, and no consumer hears of it', async (t) => {
  for (const pending of [false, true]) {
    let now = 0;
    const r = new FakeAgentRuntime(),
      s = new Sessions({ database: ':memory:', runtime: () => r, now: () => now });
    t.after(() => s.stop());
    const { session } = await s.open(spec);
    const notices: string[] = [];
    await s.subscribe(session, { external: 'watch' }, ['stuck']);
    s.consume('watch', (e) => {
      if (e.type === 'stuck') notices.push(e.reason);
    });
    r.emit('p1', { type: 'journal', status: 'paused', reason: 'history_conflict' });
    await s.settled();
    assert.equal((await s.get(session)).status, 'stuck');
    assert.equal((await s.get(session)).stuck, 'journal_paused');
    assert.deepEqual(notices, []);
    const gate = Promise.withResolvers<void>();
    const retry = r.retry.bind(r);
    if (pending) {
      r.retry = async () => gate.promise;
      await s.send(session, { id: 'one', text: 'work' });
      await settle();
    }
    s.unavailable('m', 'machine_offline', 'lost');
    if (!pending) await s.send(session, { id: 'one', text: 'work' });

    if (pending) gate.reject(Object.assign(Error('lost'), { code: 'machine_offline' }));
    await s.settled();
    now = 29999;
    await s.tick();
    await s.settled();
    assert.deepEqual(waits(s), []);
    now++;
    await s.tick();
    await s.settled();
    assert.deepEqual(waits(s), [['machine_offline', 0]]);
    assert.equal((await s.get(session)).stuck, 'machine_offline');
    now += 3600000;
    await s.tick();
    await s.settled();
    r.retry = retry;
    s.reconnect('m', r.head(), () => {});
    await s.settled();
    assert.deepEqual([notices, waits(s)], [[], []]);
    assert.equal(r.typed.length, 1);
  }
});
test('brief reconnects preserve the original outage clock and machine wait', async (t) => {
  let now = 0;
  const r = new FakeAgentRuntime(),
    s = new Sessions({ database: ':memory:', runtime: () => r, now: () => now });
  t.after(() => s.stop());
  const { session } = await s.open(spec);
  const notices: string[] = [];
  await s.subscribe(session, { external: 'watch' }, ['stuck']);
  s.consume('watch', (e) => {
    if (e.type === 'stuck') notices.push(e.reason);
  });
  await s.send(session, { id: 'one', text: 'work' });
  await s.settled();
  s.unavailable('m', 'machine_offline', 'lost');
  for (const at of [6000, 11000, 29000, 31000]) {
    now = at;
    s.reconnect('m', r.head(), () => {});
    await s.settled();
    now += 100;
    s.unavailable('m', 'machine_offline', 'lost');
    if (at === 29000) {
      now = 30000;
      await s.tick();
      await s.settled();
      assert.deepEqual(waits(s), [['machine_offline', 0]]);
    }
  }
  now = 70000;
  await s.tick();
  await s.settled();
  assert.deepEqual([notices, waits(s)], [[], [['machine_offline', 0]]]);
});

test('reconnect retries a paused stream immediately even during backoff', async (t) => {
  const r = new FakeAgentRuntime(),
    s = new Sessions({ database: ':memory:', runtime: () => r, now: () => 1 });
  t.after(() => s.stop());
  const { session } = await s.open(spec);
  r.retryFailures.push(Error('still paused'));
  r.emit('p1', { type: 'journal', status: 'paused', reason: 'history_conflict' });
  await s.settled();
  await s.send(session, { id: 'one', text: 'work' });
  await s.settled();
  assert.deepEqual(r.retries, ['p1']);
  s.unavailable('m', 'machine_offline', 'offline');
  s.reconnect('m', r.head(), () => {});
  await s.settled();
  assert.deepEqual(r.retries, ['p1', 'p1']);
  assert.equal(r.typed.length, 1);
});

test('exit reconciliation waits for the old runtime and never transfers uncertain work', async (t) => {
  for (const result of ['delivered', 'process_not_found']) {
    const r = new FakeAgentRuntime(),
      s = new Sessions({ database: ':memory:', runtime: () => r });
    t.after(() => s.stop());
    const { session } = await s.open(spec);
    const failures: string[] = [];
    await s.subscribe(session, { external: 'watch' }, ['failed']);
    s.consume('watch', (e) => {
      if (e.type === 'failed') failures.push(e.reason);
    });
    const attempts: string[][] = [];
    let down = true;
    r.deliver = async (p, i) => {
      attempts.push([p, i.id]);
      if (attempts.length === 1) throw Object.assign(Error('lost'), { code: 'machine_offline' });
      if (p !== 'p1') return { delivered: true };
      if (down) throw Object.assign(Error('down'), { code: 'runtime_unreachable' });
      if (result === 'process_not_found') throw Object.assign(Error('missing'), { code: result });
      return { delivered: true };
    };
    await s.send(session, { id: 'one', text: 'work' });
    await s.settled();
    r.exit('p1');
    s.reconnect('m', r.head(), () => {});
    await s.settled();
    assert.deepEqual((await s.get(session)).queued, ['one']);
    assert.deepEqual(failures, []);
    down = false;
    await s.tick();
    await s.settled();
    assert.deepEqual(attempts, Array(attempts.length).fill(['p1', attempts[0][1]]));
    assert.deepEqual(failures, ['exited']);
  }
});

test('an unsupported integration fails queued work once despite a configured restart delay', async (t) => {
  const r = new FakeAgentRuntime(),
    s = new Sessions({ database: ':memory:', runtime: () => r });
  t.after(() => s.stop());
  const { session } = await s.open({ ...spec, startRetryAfter: 100 });
  const seen: unknown[] = [];
  await s.subscribe(session, { external: 'watch' }, ['failed', 'stuck']);
  s.consume('watch', (e) => {
    if (e.type === 'failed' || e.type === 'stuck') seen.push(e);
  });
  r.emit('p1', { type: 'resume', resume: 'old' });
  r.exit('p1');
  await s.settled();
  const unsupported = Object.assign(Error('unsupported ownership'), { code: 'kind_unsupported' });
  r.startFailures.push(unsupported);
  await s.send(session, { id: 'one', text: 'work' });
  await s.settled();
  await s.tick();
  await s.settled();
  assert.deepEqual(
    seen.map((e: any) => [e.type, e.reason, e.inputs]),
    [['failed', 'kind_unsupported', ['one']]],
  );
  assert.deepEqual(r.typed, []);
  assert.deepEqual((await s.get(session)).queued, []);
  r.startFailures.push(unsupported);
  await assert.rejects(s.open(spec), { code: 'kind_unsupported', message: /ownership/ });
});

for (const renew of [false, true])
  test('an accepted delivery blocks closure before turn.started renew=' + renew, async (t) => {
    let now = 1;
    const r = new FakeAgentRuntime(),
      s = new Sessions({ database: ':memory:', runtime: () => r, now: () => now });
    t.after(() => s.stop());
    const { session } = await s.open({ ...spec, idleExitAfter: 1000 });
    let id = '';
    r.deliver = async (_, input) => {
      id = input.id;
      return { delivered: true };
    };
    await s.send(session, { id: 'queued', text: 'wait' });
    await s.settled();
    if (renew) await s.renew(session);
    now += 2000;
    await s.tick();
    await s.settled();
    assert.deepEqual(r.closes, []);
    assert.equal((await s.get(session)).status, 'working');
    r.emit('p1', { type: 'turn.started', input: id, deliveries: [id] });
    r.emit('p1', { type: 'turn.ended', input: id });
    await s.settled();
    now += 2000;
    await s.tick();
    await s.settled();
    assert.deepEqual(r.closes, ['p1']);
  });
for (const continuation of [false, true])
  test(
    'a reply whose metadata was cut moves no input into the turn, and the input that went into it gets the final reply with its end continuation=' +
      continuation,
    async (t) => {
      const r = new FakeAgentRuntime(),
        s = new Sessions({ database: ':memory:', runtime: () => r });
      t.after(() => s.stop());
      const { session } = await s.open(spec);
      const topic: string[] = [],
        a: string[] = [],
        b: string[] = [];
      await s.subscribe(session, { external: 'topic' }, ['reply']);
      for (const [name, seen] of [
        ['topic', topic],
        ['a', a],
        ['b', b],
      ] as const)
        s.consume(name, (e) => {
          seen.push(e.type === 'reply' ? e.text : e.type === 'turn.ended' ? 'end: ' + s.finalReply(e)?.text : e.type);
        });
      const ids: string[] = [];
      r.deliver = async (_, input) => {
        ids.push(input.id);
        return { delivered: true };
      };
      for (const id of ['a', 'b']) {
        await s.send(session, { id, text: id }, { replyTo: { external: id } });
        await s.settled();
      }
      assert.equal(ids.length, 2);
      const turn = continuation ? { continuesTurnId: 'parent' } : {};
      r.emit('p1', { type: 'turn.started', ...turn, deliveries: [] });
      r.emit('p1', { type: 'reply', deliveries: [ids[0]], text: 'truncated', metadataTruncated: true });
      r.emit('p1', { type: 'reply', deliveries: [], text: 'external' });
      r.emit('p1', { type: 'reply', deliveries: [ids[1]], text: 'joined' });
      r.emit('p1', { type: 'turn.ended', ...turn, joined: [ids[1]] });
      await s.settled();
      assert.deepEqual(topic, ['truncated', 'external', 'joined']);
      assert.deepEqual(a, []);
      assert.deepEqual(b, ['end: joined']);
      assert.deepEqual((await s.get(session)).current, ['a']);
    },
  );

test('deliveries that still find the runtime unreachable once the machine is back are no outage of the machine but failed deliveries, listed once they failed for 30 seconds, and go once the runtime takes them', async (t) => {
  let now = 0;
  const r = new FakeAgentRuntime(),
    s = new Sessions({ database: ':memory:', runtime: () => r, now: () => now });
  t.after(() => s.stop());
  const { session } = await s.open(spec);
  const notices: string[] = [];
  await s.subscribe(session, { external: 'watch' }, ['stuck']);
  s.consume('watch', (e) => {
    if (e.type === 'stuck') notices.push(e.reason);
  });
  s.unavailable('m', 'machine_offline', 'offline');
  await s.send(session, { id: 'one', text: 'work' });
  const send = r.deliver.bind(r);
  r.deliver = async () => {
    throw Object.assign(Error('down'), { code: 'runtime_unreachable' });
  };
  now = 11000;
  s.reconnect('m', r.head(), () => {});
  await s.settled();
  now = 30000;
  await s.tick();
  await s.settled();
  assert.deepEqual(waits(s), []);
  now = 31000;
  s.unavailable('m', 'machine_offline', 'offline');
  s.reconnect('m', r.head(), () => {});
  await s.settled();
  now = 70000;
  await s.tick();
  await s.settled();
  assert.deepEqual([notices, waits(s)], [[], [['delivery_failed', 11000]]]);
  r.deliver = send;
  await s.tick();
  await s.settled();
  assert.equal(r.typed.length, 1);
  assert.deepEqual(waits(s), []);
});

test('journal retry grace is continuous across reason changes and clears on resume, and its machine wait starts with the pause', async (t) => {
  let now = 10;
  const r = new FakeAgentRuntime(),
    s = new Sessions({ database: ':memory:', runtime: () => r, now: () => now });
  t.after(() => s.stop());
  const { session } = await s.open(spec);
  const notices: string[] = [];
  await s.subscribe(session, { external: 'watch' }, ['stuck']);
  s.consume('watch', (e) => {
    if (e.type === 'stuck') notices.push(e.reason);
  });
  await s.send(session, { id: 'a', text: 'a' });
  await s.settled();
  r.retry = async () => {
    throw Error('still waiting');
  };
  const pause = async (reason: string) => {
    r.emit('p1', { type: 'journal', status: 'paused', reason, recovery: 'retry' });
    await s.settled();
  };
  await pause('not_sampled');
  now += 8800;
  r.emit('p1', { type: 'journal', status: 'resumed', reason: 'not_sampled' });
  await s.settled();
  now += 40000;
  await s.tick();
  await s.settled();
  assert.deepEqual(notices, []);
  await pause('writer_conflict');
  now += 29999;
  await pause('checking');
  await s.tick();
  await s.settled();
  assert.deepEqual(notices, []);
  assert.deepEqual(waits(s), []);
  now++;
  await s.tick();
  await s.settled();
  assert.deepEqual(waits(s), [['journal_paused', 48810]]);
  now += 60000;
  await s.tick();
  await s.settled();
  assert.deepEqual([notices, waits(s)], [[], [['journal_paused', 48810]]]);
});
test('herdr outage includes time already spent waiting for a response', async (t) => {
  let now = 1;
  const r = new FakeAgentRuntime(),
    s = new Sessions({ database: ':memory:', runtime: () => r, now: () => now });
  t.after(() => s.stop());
  const { session } = await s.open(spec);
  await s.send(session, { id: 'a', text: 'a' });
  await s.settled();
  now += 30000;
  s.unavailable('m', 'runtime_unreachable', 'herdr', 30000);
  assert.equal((await s.get(session)).stuck, 'runtime_unreachable');
});

test('replaced journal reports one gap without blocking the next prompt', async (t) => {
  const r = new FakeAgentRuntime(),
    s = new Sessions({ database: ':memory:', runtime: () => r });
  t.after(() => s.stop());
  const { session } = await s.open(spec);
  const notices: string[] = [];
  await s.subscribe(session, { external: 'watch' }, ['journal.rebound', 'stuck']);
  s.consume('watch', (e) => {
    if (e.type === 'journal.rebound' || e.type === 'stuck') notices.push(e.reason);
  });
  r.emit('p1', { type: 'journal', status: 'gap', reason: 'binding_changed', recovery: 'new_binding' });
  r.emit('p1', { type: 'journal', status: 'resumed', reason: 'binding_changed' });
  await s.settled();
  assert.deepEqual(notices, ['binding_changed']);
  await s.send(session, { id: 'after', text: 'after' });
  await s.settled();
  assert.equal(r.typed.length, 1);
});

test('a retryable prompt refusal puts the input back to wait, which goes once the terminal takes it, and gives the owner one grace period', async (t) => {
  let now = 0;
  const r = new FakeAgentRuntime(),
    s = new Sessions({ database: ':memory:', runtime: () => r, now: () => now });
  t.after(() => s.stop());
  const { session } = await s.open(spec);
  const notices: string[] = [],
    ids: string[] = [];
  await s.subscribe(session, { external: 'watch' }, ['stuck']);
  s.consume('watch', (e) => {
    if (e.type === 'stuck') notices.push(e.journalReason ?? e.reason);
  });
  const deliver = r.deliver.bind(r);
  r.deliver = async (p, input) => {
    ids.push(input.id);
    if (ids.length === 1) r.emit(p, { type: 'journal', status: 'paused', reason: 'agent_busy', recovery: 'retry' });
    if (now < 60000) return { delivered: false, reason: 'busy' };
    r.emit(p, { type: 'journal', status: 'resumed', reason: 'agent_busy' });
    return deliver(p, input);
  };
  r.retry = async () => {};
  await s.send(session, { id: 'one', text: 'text' });
  await s.settled();
  for (now of [10000, 29999, 30000, 40000, 60000]) {
    await s.tick();
    await s.settled();
    assert.deepEqual(notices, now < 30000 ? [] : ['agent_busy']);
  }
  assert.deepEqual(
    r.typed.map(([, input]) => input.text),
    ['text'],
  );
});

test('a reading of the events of a machine that fails while its client reconnects pauses the machine as a fault of the control plane, never as herdr out of reach, and the next tick that reads it recovers it', async (t) => {
  let now = 0;
  const source = new FakeAgentRuntime();
  const events = source.events.bind(source);
  let failing = false;
  source.events = async function* (...args: Parameters<typeof events>) {
    if (failing) throw Error('runtime predecessor mismatch');
    yield* events(...args);
  };
  const s = new Sessions({ database: ':memory:', runtime: () => source, now: () => now });
  t.after(() => s.stop());
  const { session } = await s.open(spec);
  failing = true;
  s.unavailable('m', 'machine_offline', 'offline');
  s.reconnect('m', source.head(), () => {});
  await s.settled();
  assert.equal(s.paused('m'), true);
  await s.send(session, { id: 'i', text: 'work' });
  now = 31000;
  await s.tick();
  await s.settled();
  assert.deepEqual(
    s.machineWaits().map((w) => w.reason),
    ['sync_failed'],
  );
  failing = false;
  await s.tick();
  await s.settled();
  await new Promise((resolve) => setImmediate(resolve));
  await s.settled();
  assert.deepEqual(waits(s), []);
  assert.equal(source.typed.length, 1);
});

// The control plane that could not read the events of a machine is behind on them; the machine is not at fault, and a read that comes back
// is all that it takes to follow it again, as its client stays connected. Before, only a listing of the agents of the machine ended it,
// which under a slow herdr kept the machine paused and the owner told that the control plane could not sync it.
test('a reading of the events that fails while the machine runs is read again at the next tick, and the machine resumes as soon as a read comes back, without its client reconnecting', async (t) => {
  let now = 0;
  const source = new FakeAgentRuntime();
  const failures: string[] = [];
  const resumed: string[] = [];
  const s = new Sessions({
    database: ':memory:',
    runtime: () => source,
    now: () => now,
    failed: (machine) => failures.push(machine),
    resumed: (machine) => resumed.push(machine),
  });
  t.after(() => s.stop());
  s.reconnect('m', source.head(), () => {});
  await s.settled();
  const { session } = await s.open(spec);
  await s.settled();
  source.breakStream(Error('runtime events timed out'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([s.paused('m'), failures], [true, ['m']]);
  await s.send(session, { id: 'i', text: 'work' });
  now = 31000;
  await s.tick();
  await s.settled();
  await new Promise((resolve) => setImmediate(resolve));
  await s.settled();
  assert.deepEqual([s.paused('m'), resumed, waits(s)], [false, ['m'], []]);
  assert.equal(source.typed.length, 1);
});

test('a fault that the client reports stays the cause of the pause when the control plane then fails to follow the machine, and only a failure of the control plane is its own to retry', async (t) => {
  let now = 0;
  const failures: string[] = [];
  const s = new Sessions({
    database: ':memory:',
    runtime: () => new FakeAgentRuntime(),
    now: () => now,
    failed: (machine) => failures.push(machine),
  });
  t.after(() => s.stop());
  s.unavailable('m', 'runtime_unreachable', 'norn 客户端与 herdr 断开连接', 60000);
  s.unavailable('m', 'sync_failed', 'reader failed');
  s.unavailable('n', 'machine_offline', '客户端离线或机器已停用');
  now = 30000;
  assert.deepEqual(
    [s.pause('m')?.reason, s.pause('n')?.reason, failures],
    ['runtime_unreachable', 'machine_offline', []],
  );
});

// A delivery that the runtime keeps refusing with a failure of its own, as a pane whose herdr answers server_unavailable, is tried again
// at every tick with its ID and never twice: but nobody heard of it, and every try wrote a line to the log and with it the state file.
test('an input whose delivery keeps failing is listed as a wait of its machine with the failure once it failed for 30 seconds, logged as it begins, and no longer once it goes', async (t) => {
  let now = 0;
  const source = new FakeAgentRuntime();
  const logs: string[] = [];
  const s = new Sessions({
    database: ':memory:',
    runtime: () => source,
    now: () => now,
    log: (line) => logs.push(line),
  });
  t.after(() => s.stop());
  s.reconnect('m', source.head(), () => {});
  await s.settled();
  now = 60000;
  const { session } = await s.open(spec);
  for (let i = 0; i < 10; i++)
    source.deliverAnswers.push(Object.assign(Error('server_unavailable'), { code: 'runtime_unreachable' }));
  await s.send(session, { id: 'i', text: 'work' });
  await s.settled();
  const since = now;
  now += 29000;
  await s.tick();
  await s.settled();
  assert.deepEqual(waits(s), []);
  now += 1000;
  await s.tick();
  await s.settled();
  assert.deepEqual(
    s.machineWaits().map((w) => [w.reason, w.since, w.detail, w.sessions.map((x) => x.title)]),
    [['delivery_failed', since, 'server_unavailable', ['task']]],
  );
  assert.equal(logs.filter((line) => line.includes('没能把输入交给 Agent')).length, 1);
  source.deliverAnswers.length = 0;
  now += 10000;
  await s.tick();
  await s.settled();
  assert.deepEqual(waits(s), []);
  assert.equal(source.typed.length, 1);
});

// The first 30 seconds after the control plane starts give the clients the time to connect again, as after an update; what the sessions
// waited on before is listed only once that time is over, also when it began long before.
test('a journal that held the inputs of a session before the control plane started is listed only 30 seconds after the start', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'link23-boot-'));
  const database = path.join(dir, 'tasks.db');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = 0;
  const source = new FakeAgentRuntime();
  let s = new Sessions({ database, runtime: () => source, now: () => now });
  s.reconnect('m', source.head(), () => {});
  await s.settled();
  const { session } = await s.open(spec);
  source.retryFailures.push(Error('still paused'), Error('still paused'), Error('still paused'));
  source.emit('p1', { type: 'journal', status: 'paused', reason: 'invalid_record' });
  await s.settled();
  await s.send(session, { id: 'i', text: 'work' });
  await s.settled();
  now = 60000;
  assert.deepEqual(waits(s), [['journal_paused', 0]]);
  await s.stop();
  now = 600000;
  s = new Sessions({ database, runtime: () => source, now: () => now });
  t.after(() => s.stop());
  now += 29999;
  assert.deepEqual(waits(s), []);
  now += 1;
  assert.deepEqual(waits(s), [['journal_paused', 0]]);
});

// A reconnection whose recovery fails, as when the cancel of a start that an outage left over times out, pauses the machine for sync_failed
// and keeps its head. The agent goes on meanwhile, so the reader is past that head by the next tick: a recovery that waited for the reader
// to be exactly at it never came, and the machine stayed paused, with its inputs waiting, until the client reconnected.
test('a reconnection whose recovery fails while the agent goes on recovers at a later tick, without the client, and the inputs that waited go', async (t) => {
  let now = 0;
  const source = new FakeAgentRuntime();
  const s = new Sessions({ database: ':memory:', runtime: () => source, now: () => now });
  t.after(() => s.stop());
  const { session } = await s.open(spec);
  await s.settled();
  // A start that the machine did not confirm and whose cancel failed: the recovery of the next reconnection cancels it first.
  source.startFailures.push(Object.assign(Error('timeout'), { code: 'runtime_unreachable' }));
  const cancel = source.cancel.bind(source);
  source.cancel = async () => {
    throw Error('offline during initial cancellation');
  };
  await assert.rejects(s.open(spec));
  s.unavailable('m', 'machine_offline', '客户端离线或机器已停用');
  await s.send(session, { id: 'i', text: '在吗' });
  await s.settled();
  assert.equal(source.typed.length, 0);
  // The client is back. herdr answers the cancel too late, while the agent of the session replies.
  source.cancel = async () => {
    source.emit('p1', { type: 'reply', text: '还在工作' });
    await settle();
    throw Object.assign(Error('agent.close timed out'), { code: 'timed_out' });
  };
  s.reconnect('m', source.head(), () => {});
  await s.settled();
  await settle();
  assert.equal(s.pause('m')?.reason, 'sync_failed');
  source.cancel = cancel;
  for (let tick = 0; tick < 3 && s.paused('m'); tick++) {
    now += 10000;
    await s.tick();
    await s.settled();
    await settle();
    await s.settled();
  }
  assert.equal(s.paused('m'), false);
  assert.deepEqual(
    source.typed.map(([, input]) => input.text),
    ['在吗'],
  );
});

// A delivery that kept failing ended only once the machine answered one: inputs that then failed without going, as when their agent was
// gone, or a session that closed, left the session listed as one whose deliveries fail, and the owner kept hearing that the control plane
// retried, or heard that the inputs went while they had failed.
for (const end of ['its agent is gone', 'its session closed'])
  test(`an input whose delivery kept failing is no longer a failed delivery once no input waits, as when ${end}`, async (t) => {
    let now = 0;
    const source = new FakeAgentRuntime();
    const s = new Sessions({ database: ':memory:', runtime: () => source, now: () => now });
    t.after(() => s.stop());
    s.reconnect('m', source.head(), () => {});
    await s.settled();
    now = 60000;
    const { session } = await s.open(spec);
    for (let i = 0; i < 20; i++)
      source.deliverAnswers.push(Object.assign(Error('server_unavailable'), { code: 'runtime_unreachable' }));
    await s.send(session, { id: 'i', text: 'work' });
    await s.settled();
    now += 30000;
    await s.tick();
    await s.settled();
    assert.deepEqual(
      waits(s).map(([reason]) => reason),
      ['delivery_failed'],
    );
    if (end === 'its agent is gone') {
      // The machine answers again, that the agent is gone: the input that it did not take fails.
      source.deliverAnswers.length = 0;
      source.deliverAnswers.push(Object.assign(Error('gone'), { code: 'process_not_found' }));
    } else await s.close(session);
    await s.settled();
    now += 10000;
    await s.tick();
    await s.settled();
    assert.deepEqual(s.machineWaits(), []);
    assert.equal(source.typed.length, 0);
  });
