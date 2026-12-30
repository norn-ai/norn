// The events that reach the stream about a turn: tool calls, requests, errors, size limits.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { continuation, statusFact, reply, end, fact, progress } from './fake-herdr-events.ts';
import { Sessions } from '../../sessions/sessions.ts';
import type { SessionEvent } from '../../sessions/session-types.ts';
import {
  setup,
  input,
  log,
  statusEnd,
  eventLimit,
  eventually,
  advertise,
  opens,
  turnEnds,
  taken,
  rootStart,
  statusReply,
  runningTurn,
} from '../../testing/durable-runtime-fixtures.ts';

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
