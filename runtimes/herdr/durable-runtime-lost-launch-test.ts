// A start whose answers are lost, or that herdr is slow to get ready, leaves one agent or none.
import test from 'node:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { agent } from './fake-herdr-events.ts';
import {
  setup,
  input,
  eventually,
  taken,
  kept,
  type Fixture,
  haveTranscript,
  resume,
  watchLaunches,
  wentOnWith,
  points,
  launchCount,
  herdrs,
  inputArrives,
  loseConnection,
} from '../../testing/durable-runtime-fixtures.ts';

for (const point of Object.keys(points))
  for (const [fate, then] of Object.entries(herdrs)) {
    // herdr can also change so fast that the client loses no request (see durable-runtime-lost-connection-test.ts for those that lose it).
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
  await assert.rejects(resume(f, 'op'), { code: 'start_failed', message: /等待 Agent.*超时.*launch_timeout/ });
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

test('a project-owned Codex configuration explains why launch preparation failed, including after a restart', async (t) => {
  const f = await setup(t);
  const dir = f.spec.cwd + '/PRIVATE_VALUE';
  mkdirSync(dir + '/.codex', { recursive: true });
  writeFileSync(dir + '/.codex/config.toml', '# private');
  const start = () => f.runtime.start({ ...f.spec, cwd: dir, instructions: 'PRIVATE_PROMPT' }, 'op');
  for (const attempt of [
    start,
    async () => {
      await f.restart();
      return start();
    },
  ]) {
    await assert.rejects(attempt, (e: Error & { code: string }) => {
      assert.equal(e.code, 'start_failed');
      assert.match(e.message, /准备启动参数.*config\.toml.*已存在/);
      assert.doesNotMatch(e.message, /PRIVATE|[\r\n]/);
      return true;
    });
  }
});
for (const [code, reason] of [
  ['agent_pane_busy', /Herdr.*拒绝.*agent_pane_busy/],
  ['timeout', /等待 Agent.*超时.*timeout/],
  ['PRIVATE_TOKEN=secret', /Herdr.*拒绝/],
] as const) {
  test('a launch failure preserves its stage and safe reason across retries for ' + code, async (t) => {
    const f = await setup(t);
    f.state.before = (method) =>
      method === 'agent.start_in_new_workspace'
        ? { error: { code, message: 'PRIVATE_TOKEN=secret codex --model private\nBearer hidden' } }
        : undefined;
    for (let i = 0; i < 2; i++) {
      await assert.rejects(f.runtime.start(f.spec, 'op'), (e: Error & { code: string }) => {
        assert.equal(e.code, 'start_failed');
        assert.match(e.message, reason);
        assert.doesNotMatch(e.message, /PRIVATE|secret|codex|--model|Bearer|hidden|[\r\n]/i);
        return true;
      });
    }
  });
}
test('a failed cleanup cannot replace the original launch rejection', async (t) => {
  const f = await setup(t);
  f.state.before = (method) => {
    if (method !== 'agent.start_in_new_workspace') return;
    f.state.before = (next) => (next === 'session.snapshot' ? null : undefined);
    return { error: { code: 'agent_pane_busy' } };
  };
  await assert.rejects(f.runtime.start(f.spec, 'op'), { code: 'start_failed', message: /agent_pane_busy/ });
});
test('a preparation error gives the filesystem reason without the path or the prompt', async (t) => {
  const f = await setup(t);
  const cwd = f.spec.cwd + '/PRIVATE_PATH';
  mkdirSync(cwd + '/.codex/config.toml', { recursive: true });
  await assert.rejects(
    f.runtime.start({ ...f.spec, cwd, instructions: 'PRIVATE_PROMPT' }, 'op'),
    (e: Error & { code: string }) => {
      assert.equal(e.code, 'start_failed');
      assert.match(e.message, /准备启动参数.*EISDIR/);
      assert.doesNotMatch(e.message, /PRIVATE|[\r\n]/);
      return true;
    },
  );
});
