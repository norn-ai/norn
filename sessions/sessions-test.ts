import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Sessions } from './sessions.ts';
import { FakeAgentRuntime } from '../testing/fake-agent-runtime.ts';
import { assert, coded } from '../testing/fixtures.ts';
import { available, body } from '../testing/events.ts';
import type { SessionEvent, SessionEventType, SessionSpec } from './session-types.ts';

// Sessions over the in-memory runtime of machine m (see FakeAgentRuntime), with their records in a database of a temporary directory and
// a clock that the test moves. restart(between) stops them and makes new Sessions over the same database, as a restart of the control plane
// does, running between while none runs; the runtime goes on meanwhile. settle() waits until the Sessions have taken every event of the
// runtime and done what follows from them.
function sessionFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'norn-sessions-'));
  const database = path.join(dir, 'tasks.db');
  const runtime = new FakeAgentRuntime();
  const clock = { now: Date.parse('2026-12-14T09:00:00+08:00') };
  const make = () => {
    const made = new Sessions({
      runtime: (machine) => {
        if (machine !== 'm') throw Error(`no machine ${machine}`);
        return runtime;
      },
      database,
      now: () => clock.now,
    });
    made.start();
    return made;
  };
  let sessions = make();
  return {
    runtime,
    clock,
    sessions: () => sessions,
    async restart(between?: () => void) {
      await sessions.stop();
      between?.();
      sessions = make();
    },
    settle: () => sessions.settled(),
    events: (consumer: string, after?: string) => available((signal) => sessions.events(consumer, after, { signal })),
    close: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}
type Fixture = ReturnType<typeof sessionFixture>;

const spec: SessionSpec = {
  title: '修复登录',
  labels: { plugin: 'api-run', run: 'r-1' },
  agent: { machine: 'm', start: { kind: 'claude', cwd: '/w/run', title: '修复登录' } },
};
const allTypes: SessionEventType[] = [
  'turn.started',
  'reply',
  'request.opened',
  'request.closed',
  'stuck',
  'turn.ended',
  'failed',
  'ended',
  'closed',
];

// Opens a session of spec that consumer gets every event of.
async function opened(f: Fixture, consumer = 'run') {
  const { session } = await f.sessions().open(spec);
  await f.sessions().subscribe(session, { external: consumer }, allTypes);
  return session;
}

// The outcome of every input in events, in order: each input whose turn ended, with whether it had a reply, or that failed, with why.
function outcomes(events: SessionEvent[]) {
  return events.flatMap((e) => {
    if (e.type === 'turn.ended') return e.inputs.map((input) => [input, e.replied ? 'ended with a reply' : 'ended']);
    if (e.type === 'failed') return e.inputs.map((input) => [input, `failed: ${e.reason}`]);
    return [];
  });
}

// Ends the turn of the latest input that reached process, with reply text when it is given.
function endTurn(f: Fixture, process: string, text?: string) {
  f.runtime.endTurn(process, f.runtime.lastInput(process)!.id, text);
}

// Resolves once condition holds, looking again after each round of the event loop.
async function until(condition: () => boolean) {
  while (!condition()) await new Promise((resolve) => setImmediate(resolve));
}

const offline = () => coded('machine_offline', '机器 machine-b 的客户端不在线');
const startFailed = () => coded('start_failed', 'Agent 没能启动');

test('every input gets exactly one outcome: its turn ends, the agent exits in its turn, the session closes, the agent cannot start, or it may have reached the agent unseen', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    await f.sessions().send(session, { id: 'i1', text: '第一条' });
    await f.settle();
    endTurn(f, 'p1', '回复一');
    await f.settle();
    await f.sessions().send(session, { id: 'i2', text: '第二条' });
    await f.settle();
    endTurn(f, 'p1');
    await f.settle();
    await f.sessions().send(session, { id: 'i3', text: '第三条' });
    await f.settle();
    f.runtime.exit('p1');
    await f.settle();
    // The agent starts again for the next input, which the close then cuts short.
    await f.sessions().send(session, { id: 'i4', text: '第四条' });
    await f.settle();
    await f.sessions().close(session);
    await f.settle();

    const second = await opened(f);
    f.runtime.deliverAnswers.push(coded('timed_out', '不确定 Agent 有没有收到'));
    await f.sessions().send(second, { id: 'i5', text: '第五条' });
    await f.settle();

    const third = await opened(f);
    f.runtime.exit('p4');
    await f.settle();
    f.runtime.startFailures.push(startFailed());
    await f.sessions().send(third, { id: 'i6', text: '第六条' });
    await f.settle();

    assert.deepEqual(outcomes(await f.events('run')), [
      ['i1', 'ended with a reply'],
      ['i2', 'ended'],
      ['i3', 'failed: exited'],
      ['i4', 'failed: closed'],
      ['i5', 'failed: not_delivered'],
      ['i6', 'failed: start_failed'],
    ]);
  } finally {
    f.close();
  }
});

test('an input reaches the agent once and has one outcome, however often it is sent and wherever the control plane stops', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    await f.sessions().send(session, { id: 'i1', text: '第一条' });
    await f.sessions().send(session, { id: 'i1', text: '第一条' });
    await f.settle();
    endTurn(f, 'p1', '好');
    await f.settle();
    await f.sessions().send(session, { id: 'i1', text: '第一条' });
    await f.settle();

    // The control plane stops while the runtime takes the input: the input reached the agent, the answer did not come back.
    f.runtime.deliverAnswers.push('hang');
    await f.sessions().send(session, { id: 'i2', text: '第二条' });
    await until(() => f.runtime.typed.length === 2);
    await f.restart();
    await f.settle();
    endTurn(f, 'p1', '也好');
    await f.settle();

    // The control plane stops while the input waits for the machine.
    f.runtime.deliverAnswers.push(offline());
    await f.sessions().send(session, { id: 'i3', text: '第三条' });
    await f.settle();
    await f.restart();
    await f.sessions().tick();
    await f.settle();
    endTurn(f, 'p1');
    await f.settle();

    assert.deepEqual(
      f.runtime.typed.map(([, input]) => input.text),
      ['第一条', '第二条', '第三条'],
    );
    assert.deepEqual(outcomes(await f.events('run')), [
      ['i1', 'ended with a reply'],
      ['i2', 'ended with a reply'],
      ['i3', 'ended'],
    ]);
  } finally {
    f.close();
  }
});

test('inputs sent during a turn wait for it to end and go together in one turn, each with its outcome', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    await f.sessions().send(session, { id: 'i1', text: '第一条' });
    await f.settle();
    await f.sessions().send(session, { id: 'i2', text: '第二条' });
    await f.sessions().send(session, { id: 'i3', text: '第三条' });
    await f.settle();
    assert.equal(f.runtime.typed.length, 1);
    assert.deepEqual((await f.sessions().get(session)).queued, ['i2', 'i3']);
    endTurn(f, 'p1', '一');
    await f.settle();
    assert.equal(f.runtime.lastInput('p1')!.text, '第二条\n\n第三条');
    endTurn(f, 'p1', '二和三');
    await f.settle();
    const events = await f.events('run');
    assert.deepEqual(
      events.filter((e) => e.type === 'turn.started').map((e) => e.type === 'turn.started' && e.inputs),
      [['i1'], ['i2', 'i3']],
    );
    assert.deepEqual(outcomes(events), [
      ['i1', 'ended with a reply'],
      ['i2', 'ended with a reply'],
      ['i3', 'ended with a reply'],
    ]);
  } finally {
    f.close();
  }
});

test('an exit of the process does not end the session: the next input starts the agent again on its conversation, a new one when that fails, and waits while the machine is offline', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    f.runtime.emit('p1', { type: 'resume', resume: 'conv-1' });
    await f.sessions().send(session, { id: 'i1', text: '第一条' });
    await f.settle();
    f.runtime.exit('p1');
    await f.settle();
    assert.equal((await f.sessions().get(session)).status, 'suspended');
    assert.equal((await f.sessions().get(session)).conversation, 'conv-1');

    // The next input starts the agent again on the conversation.
    await f.sessions().send(session, { id: 'i2', text: '第二条' });
    await f.settle();
    endTurn(f, 'p2', '接着做完了');
    await f.settle();

    // A start on the conversation that fails is followed by one without it.
    f.runtime.exit('p2');
    await f.settle();
    f.runtime.startFailures.push(startFailed());
    await f.sessions().send(session, { id: 'i3', text: '第三条' });
    await f.settle();
    endTurn(f, 'p3');
    await f.settle();

    // A machine that is offline keeps the inputs waiting, says so once, and gets them when a tick finds it back.
    f.runtime.exit('p3');
    await f.settle();
    f.runtime.startFailures.push(offline());
    await f.sessions().send(session, { id: 'i4', text: '第四条' });
    await f.settle();
    f.runtime.startFailures.push(offline());
    await f.sessions().send(session, { id: 'i5', text: '第五条' });
    await f.settle();
    assert.equal((await f.sessions().get(session)).status, 'stuck');
    await f.sessions().tick();
    await f.settle();
    endTurn(f, 'p4', '四和五');
    await f.settle();

    // Only a start that fails on the conversation and without it fails the inputs.
    f.runtime.exit('p4');
    await f.settle();
    f.runtime.startFailures.push(startFailed(), startFailed());
    await f.sessions().send(session, { id: 'i6', text: '第六条' });
    await f.settle();

    assert.deepEqual(
      f.runtime.starts.map((s) => s.resume),
      [undefined, 'conv-1', 'conv-1', undefined, 'conv-1', 'conv-1', 'conv-1', 'conv-1', undefined],
    );
    const events = await f.events('run');
    assert.deepEqual(events.filter((e) => e.type === 'stuck').map(body), [
      { type: 'stuck', reason: 'machine_offline' },
    ]);
    assert.deepEqual(outcomes(events), [
      ['i1', 'failed: exited'],
      ['i2', 'ended with a reply'],
      ['i3', 'ended'],
      ['i4', 'ended with a reply'],
      ['i5', 'ended with a reply'],
      ['i6', 'failed: start_failed'],
    ]);
    assert.notEqual((await f.sessions().get(session)).status, 'closed');
  } finally {
    f.close();
  }
});

test('an external consumer gets the events of the types it asked for, from its subscription on, and again from the cursor it saved after a restart', async () => {
  const f = sessionFixture();
  try {
    const { session } = await f.sessions().open(spec);
    const other = await opened(f, 'other');
    await f.sessions().send(session, { id: 'i0', text: '订阅之前' });
    await f.settle();
    endTurn(f, 'p1', '订阅之前的回复');
    await f.settle();
    await f.sessions().subscribe(session, { external: 'ends' }, ['turn.ended', 'closed']);
    await f.sessions().subscribe(session, { external: 'all' }, allTypes);
    await f.sessions().send(session, { id: 'i1', text: '第一条' });
    await f.settle();
    endTurn(f, 'p1', '回复一');
    await f.settle();
    await f.sessions().send(other, { id: 'o1', text: '别的会话' });
    await f.sessions().close(session);
    await f.settle();

    const ends = await f.events('ends');
    assert.deepEqual(ends.map(body), [
      { type: 'turn.ended', inputs: ['i1'], replied: true },
      { type: 'closed', reason: 'close' },
    ]);
    assert.deepEqual((await f.events('all')).map(body), [
      { type: 'turn.started', inputs: ['i1'] },
      { type: 'reply', text: '回复一' },
      { type: 'turn.ended', inputs: ['i1'], replied: true },
      { type: 'closed', reason: 'close' },
    ]);
    assert.deepEqual((await f.events('other')).map(body), [{ type: 'turn.started', inputs: ['o1'] }]);
    for (const event of ends) assert.equal(event.session, session);

    // The consumer saved the cursor of the first event only: after a restart it gets the next one again.
    await f.restart();
    assert.deepEqual((await f.events('ends', ends[0].cursor)).map(body), [{ type: 'closed', reason: 'close' }]);
  } finally {
    f.close();
  }
});

test('each event of the runtime counts once across a restart: none is taken twice, and those that came while no Sessions ran are taken after it', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    await f.sessions().send(session, { id: 'i1', text: '第一条' });
    await f.settle();
    f.runtime.emit('p1', { type: 'reply', text: '先看了日志' });
    await f.settle();
    await f.restart(() => {
      f.runtime.emit('p1', { type: 'reply', text: '停着的时候说的' });
      f.runtime.endTurn('p1', f.runtime.lastInput('p1')!.id);
    });
    await f.settle();
    assert.deepEqual((await f.events('run')).map(body), [
      { type: 'turn.started', inputs: ['i1'] },
      { type: 'reply', text: '先看了日志' },
      { type: 'reply', text: '停着的时候说的' },
      { type: 'turn.ended', inputs: ['i1'], replied: true },
    ]);
  } finally {
    f.close();
  }
});

test('a stream of a machine whose reading fails is read again by the next tick, from where it was read', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    await f.sessions().send(session, { id: 'i1', text: '第一条' });
    await f.settle();
    f.runtime.breakStream(Error('读事件流出错'));
    await f.settle();
    endTurn(f, 'p1', '好了');
    await f.sessions().tick();
    await f.settle();
    assert.deepEqual(outcomes(await f.events('run')), [['i1', 'ended with a reply']]);
  } finally {
    f.close();
  }
});

test('a close fails what has no outcome yet and ends the session; the process stays held until the machine lets it be closed', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    assert.deepEqual(f.sessions().holding('m', 'r1'), { session, labels: { plugin: 'api-run', run: 'r-1' } });
    await f.sessions().send(session, { id: 'i1', text: '第一条' });
    await f.settle();
    f.runtime.closeFailures.push(offline());
    await f.sessions().close(session);
    await f.settle();
    assert.equal((await f.sessions().get(session)).status, 'closed');
    assert.deepEqual((await f.events('run')).map(body).slice(-2), [
      { type: 'failed', inputs: ['i1'], reason: 'closed' },
      { type: 'closed', reason: 'close' },
    ]);
    await assert.rejects(f.sessions().send(session, { id: 'i2', text: '第二条' }), { code: 'closed' });
    // Closing it again changes nothing.
    await f.sessions().close(session);
    assert.deepEqual(f.sessions().holding('m', 'r1'), { session, labels: { plugin: 'api-run', run: 'r-1' } });
    await f.sessions().tick();
    await f.settle();
    assert.equal(f.sessions().holding('m', 'r1'), undefined);
    assert.deepEqual(f.runtime.closes, ['p1', 'p1']);
  } finally {
    f.close();
  }
});

test('a report of a session is kept, the latest in get, and each one reaches the consumer in order with what else happens; the session and its turn go on, and a closed session takes none', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    await f.sessions().send(session, { id: 'i1', text: '写周报' });
    await f.settle();
    await f.sessions().end(session, { achieved: true, summary: '周报写好了' });
    await f.sessions().end(session, { achieved: false, summary: '周报目录没有写权限' });
    const reported = await f.sessions().get(session);
    assert.deepEqual(
      [reported.status, reported.current, reported.report],
      ['working', ['i1'], { achieved: false, summary: '周报目录没有写权限' }],
    );
    endTurn(f, 'p1', '没能写入周报目录');
    await f.settle();
    assert.deepEqual((await f.events('run')).map(body), [
      { type: 'turn.started', inputs: ['i1'] },
      { type: 'ended', achieved: true, summary: '周报写好了' },
      { type: 'ended', achieved: false, summary: '周报目录没有写权限' },
      { type: 'reply', text: '没能写入周报目录' },
      { type: 'turn.ended', inputs: ['i1'], replied: true },
    ]);
    assert.deepEqual(f.runtime.closes, []);
    await f.sessions().close(session);
    await assert.rejects(f.sessions().end(session, { achieved: true, summary: '做完了' }), { code: 'closed' });
    await assert.rejects(f.sessions().end('nobody', { achieved: true, summary: '做完了' }), {
      code: 'session_not_found',
    });
  } finally {
    f.close();
  }
});

test('a report of a session outlives a restart of the control plane', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    await f.sessions().end(session, { achieved: true, summary: '检查过了，一切正常' });
    await f.restart();
    assert.deepEqual((await f.sessions().get(session)).report, { achieved: true, summary: '检查过了，一切正常' });
  } finally {
    f.close();
  }
});

test('a release fails what has no outcome yet and ends the session, and lets its agent go on without closing it; the agent is no longer held once the runtime let it go', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    await f.sessions().send(session, { id: 'i1', text: '第一条' });
    await f.settle();
    await f.sessions().send(session, { id: 'i2', text: '第二条' });
    f.runtime.detachFailures.push(coded('timed_out', '运行时没有回答'));
    await f.sessions().close(session, 'release');
    await f.settle();
    assert.deepEqual((await f.events('run')).map(body).slice(-2), [
      { type: 'failed', inputs: ['i1', 'i2'], reason: 'closed' },
      { type: 'closed', reason: 'release' },
    ]);
    await assert.rejects(f.sessions().send(session, { id: 'i3', text: '第三条' }), { code: 'closed' });
    // The runtime did not let the process go: the session still holds it, and a tick lets it go, again without closing it.
    assert.deepEqual(f.sessions().holding('m', 'r1'), { session, labels: { plugin: 'api-run', run: 'r-1' } });
    await f.sessions().tick();
    await f.settle();
    assert.equal(f.sessions().holding('m', 'r1'), undefined);
    assert.deepEqual([f.runtime.detaches, f.runtime.closes], [['p1', 'p1'], []]);
    assert.equal((await f.sessions().get(session)).status, 'closed');
  } finally {
    f.close();
  }
});

test('a session whose agent cannot start is not opened', async () => {
  const f = sessionFixture();
  try {
    f.runtime.startFailures.push(startFailed());
    await assert.rejects(f.sessions().open(spec), { code: 'start_failed' });
    f.runtime.startFailures.push(offline());
    await assert.rejects(f.sessions().open(spec), { code: 'machine_offline' });
    assert.deepEqual(await f.sessions().list(), []);
  } finally {
    f.close();
  }
});

test('the sessions are found by their labels and by whether they are open', async () => {
  const f = sessionFixture();
  try {
    const first = await opened(f);
    const { session: second } = await f.sessions().open({ ...spec, labels: { plugin: 'api-run', run: 'r-2' } });
    await f.sessions().close(first);
    const ids = async (filter: Parameters<Sessions['list']>[0]) =>
      (await f.sessions().list(filter)).map((s) => s.session);
    assert.deepEqual(await ids({ labels: { run: 'r-2' } }), [second]);
    assert.deepEqual(await ids({ labels: { plugin: 'api-run' } }), [first, second]);
    assert.deepEqual(await ids({ open: true }), [second]);
    assert.deepEqual(await ids({ labels: { run: 'r-1' }, open: false }), [first]);
    await assert.rejects(f.sessions().get('no-such-session'), { code: 'session_not_found' });
    await assert.rejects(f.sessions().send('no-such-session', { id: 'i', text: 't' }), { code: 'session_not_found' });
  } finally {
    f.close();
  }
});

test('an input that meets an offline machine waits, the session says so once, and a later tick gives it', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    f.runtime.deliverAnswers.push(offline(), offline());
    await f.sessions().send(session, { id: 'i1', text: '第一条' });
    await f.settle();
    await f.sessions().send(session, { id: 'i2', text: '第二条' });
    await f.settle();
    assert.equal(f.runtime.typed.length, 0);
    assert.deepEqual((await f.sessions().get(session)).queued, ['i1', 'i2']);
    await f.sessions().tick();
    await f.settle();
    assert.deepEqual((await f.events('run')).map(body), [
      { type: 'stuck', reason: 'machine_offline' },
      { type: 'turn.started', inputs: ['i1', 'i2'] },
    ]);
  } finally {
    f.close();
  }
});

test('sessions closed more than 7 days ago go with their events; open ones and those whose process is still to be closed stay', async () => {
  const f = sessionFixture();
  try {
    const old = await opened(f, 'old');
    await f.sessions().close(old);
    const open = await opened(f);
    const closing = await opened(f, 'closing');
    f.runtime.closeFailures.push(offline(), offline());
    await f.sessions().close(closing);
    await f.settle();
    f.clock.now += 7 * 24 * 3600000 + 1;
    await f.sessions().tick();
    await f.settle();
    await assert.rejects(f.sessions().get(old), { code: 'session_not_found' });
    assert.deepEqual(await f.events('old'), []);
    assert.equal((await f.sessions().get(open)).status, 'idle');
    assert.equal((await f.sessions().get(closing)).status, 'closed');
  } finally {
    f.close();
  }
});
