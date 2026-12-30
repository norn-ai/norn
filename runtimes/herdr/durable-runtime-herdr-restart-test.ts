// A conversation goes on after herdr restarted, and only the restored panes of the runtime are closed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { agent } from './fake-herdr-events.ts';
import { Sessions } from '../../sessions/sessions.ts';
import {
  setup,
  select,
  shortenBackoff,
  input,
  log,
  eventually,
  taken,
  kept,
  type Fixture,
  haveTranscript,
  resume,
  watchLaunches,
  wentOnWith,
  restartHerdr,
  leftAlone,
} from '../../testing/durable-runtime-fixtures.ts';

// herdr saves its layout, the hidden panes of the runtime included. When its server starts anew, as after a reboot, it restores the panes
// under their names and resumes the conversation in each by itself, without the launch options of the runtime. On 2026-12-28 a machine was
// power-cycled: the runtime took the restored agents for someone else's, so three topics went on without their context, another
// conversation got two processes, and 13 agents that nobody used stayed.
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
  shortenBackoff(t);
  const f = await setup(t, true);
  for (const operation of ['one', 'two', 'three']) await f.runtime.start(f.spec, operation);
  // Someone's own agent, and one of another runtime, whose names look like those of this one.
  f.state.agents.push(agent(7), { ...agent(8, 'n' + 'a'.repeat(30)), hidden: true } as ReturnType<typeof agent>);
  await eventually(() => f.state.waits.size === 3);
  f.state.saveLayout();
  f.state.restart();
  // The client notices that herdr is another server only as its reads are tried again, after the backoff.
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
  shortenBackoff(t);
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
