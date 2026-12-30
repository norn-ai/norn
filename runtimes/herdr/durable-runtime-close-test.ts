// Closing and detaching a process, and how its exit reaches the stream.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { askHerdr } from './relay.ts';
import { readerlessExit, statusExit, continuation, reply, end, fact } from './fake-herdr-events.ts';
import { setup, select, shortenBackoff, input, log, hook, statusEnd } from '../../testing/durable-runtime-fixtures.ts';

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
test('a stalled wait backs off and recovers without user action', async (t) => {
  shortenBackoff(t);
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
