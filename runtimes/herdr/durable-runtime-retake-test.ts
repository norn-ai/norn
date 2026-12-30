// An agent that was taken over is taken over again after herdr restarted.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { machineRuntime } from '../../machines/machine-runtime.ts';
import { runtimeMethods } from '../../machines/runtime-client.ts';
import { conversationUnreadable } from '../../machines/agent-runtime.ts';
import herdr from './herdr.ts';
import { readerlessExit, agent, end, fact, progress } from './fake-herdr-events.ts';
import { Sessions } from '../../sessions/sessions.ts';
import {
  setup,
  select,
  input,
  log,
  taken,
  type Fixture,
  resume,
  restartHerdr,
  leftAlone,
  takenOver,
  exitsOf,
  claimed,
  held,
  takesInput,
  clearConversation,
  attachFirst,
} from '../../testing/durable-runtime-fixtures.ts';

// herdr also restores the agents that people started themselves, among them those that the runtime took over: on 2026-12-28 it brought five
// of them back after a reboot, and their topics had ended all the same. The runtime says that such a takeover ended with the restart and
// how to take over the agent that goes on with it (see the exited event in machines/agent-runtime.ts).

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
