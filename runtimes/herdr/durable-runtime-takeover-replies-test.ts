// The replies of a turn that runs while its agent is taken over come once.
import test from 'node:test';
import assert from 'node:assert/strict';
import { agent, reply, end, fact } from './fake-herdr-events.ts';
import { Sessions } from '../../sessions/sessions.ts';
import type { SessionEvent } from '../../sessions/session-types.ts';
import { setup, select, input, log, taken, runningTurn } from '../../testing/durable-runtime-fixtures.ts';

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
