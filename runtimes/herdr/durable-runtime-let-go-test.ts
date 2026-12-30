// The runtime lets go of the agents of processes that are over, and of no others.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { readerlessExit, agent } from './fake-herdr-events.ts';
import type { Registration } from './runtime-store.ts';
import {
  setup,
  select,
  shortenBackoff,
  input,
  log,
  eventually,
  type Fixture,
  takenOver,
  exitsOf,
  claimed,
  held,
  takesInput,
  clearConversation,
  attachFirst,
} from '../../testing/durable-runtime-fixtures.ts';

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
  shortenBackoff(t);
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
    shortenBackoff(t);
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
