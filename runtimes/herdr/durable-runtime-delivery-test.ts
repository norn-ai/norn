// Delivering inputs, and which turn or settlement ends each of them.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { machineRuntime } from '../../machines/machine-runtime.ts';
import { runtimeMethods } from '../../machines/runtime-client.ts';
import herdr from './herdr.ts';
import { statusExit, continuation, statusFact, agent, reply, end, fact } from './fake-herdr-events.ts';
import { Sessions } from '../../sessions/sessions.ts';
import type { SessionEvent } from '../../sessions/session-types.ts';
import {
  setup,
  select,
  input,
  log,
  hook,
  statusEnd,
  eventLimit,
  advertise,
  opens,
  turnEnds,
  taken,
  rootStart,
  statusReply,
  type Setup,
} from '../../testing/durable-runtime-fixtures.ts';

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
// The runtime tells which turn an input belongs to by the order in which inputs went to the agent and the times at which they were
// typed (see docs/machines.md, 「本机记录与恢复」).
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
