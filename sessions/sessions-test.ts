import { removeMachine } from '../machines/operations.ts';
import { Store } from '../server/storage.ts';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Sessions } from './sessions.ts';
import { SessionStore } from './session-store.ts';
import { FakeAgentRuntime } from '../testing/fake-agent-runtime.ts';
import { assert, coded } from '../testing/fixtures.ts';
import { DatabaseSync } from 'node:sqlite';
import { body } from '../testing/events.ts';
import type { SessionEvent, SessionEventType, SessionSpec } from './session-types.ts';

// Sessions over the in-memory runtime of machine m (see FakeAgentRuntime), with their records in a database of a temporary directory and
// a clock that the test moves; machine n has a runtime of its own (other), whose processes are q1, q2… restart(between) stops them and
// makes new Sessions over the same database, as a restart of the control plane does, running between while none runs; the runtimes go on
// meanwhile. Its beforeStart gets the new Sessions before they start, as the control plane pauses its machines then. settle() waits until
// the Sessions have taken every event of the runtimes and done what follows from them.
//
// The waits of the Sessions before they read again for an external consumer (see Sessions.consume) are in waits, in milliseconds, and last
// until endWaits() ends those under way. events(consumer) reads what external consumer consumer has now with consume, and returns all that
// it was handed so far in the test, before a restart as well.
function sessionFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'norn-sessions-'));
  const database = path.join(dir, 'tasks.db');
  const runtime = new FakeAgentRuntime();
  const other = new FakeAgentRuntime('q');
  const clock = { now: Date.parse('2026-12-14T09:00:00+08:00') };
  const waits: number[] = [];
  const underWay: (() => void)[] = [];
  // The sessions whose agents may read the full text of an input that has one (see readsFull of Sessions), by id.
  const fullReaders = new Set<string>();
  const sleep = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      waits.push(ms);
      underWay.push(resolve);
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
  const make = (beforeStart?: (made: Sessions) => void) => {
    const made = new Sessions({
      runtime: (machine) => {
        if (machine === 'm') return runtime;
        if (machine === 'n') return other;
        throw Error(`no machine ${machine}`);
      },
      database,
      now: () => clock.now,
      sleep,
      readsFull: ({ session }) => fullReaders.has(session),
    });
    beforeStart?.(made);
    made.start();
    return made;
  };
  let sessions = make();
  const handed = new Map<string, SessionEvent[]>();
  return {
    runtime,
    other,
    clock,
    database,
    waits,
    fullReaders,
    sessions: () => sessions,
    async restart(between?: () => void, beforeStart?: (made: Sessions) => void) {
      await sessions.stop();
      between?.();
      sessions = make(beforeStart);
    },
    settle: () => sessions.settled(),
    fireTimers() {
      for (const end of underWay.splice(0)) end();
    },
    async endWaits() {
      await sessions.settled();
      for (const end of underWay.splice(0)) end();
      await sessions.settled();
    },
    async events(consumer: string) {
      const got = handed.get(consumer) ?? [];
      handed.set(consumer, got);
      const stop = sessions.consume(consumer, (event) => {
        got.push(event);
      });
      await sessions.settled();
      stop();
      return [...got];
    },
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
  'tool',
  'request.opened',
  'request.closed',
  'stuck',
  'turn.ended',
  'failed',
  'ended',
  'suspended',
  'resume.failed',
  'renewed',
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

// Ends the turn under way of process, with reply text when it is given.
function endTurn(f: Fixture, process: string, text?: string) {
  f.runtime.endTurn(process, f.runtime.turnInput(process), text);
}

// Resolves once condition holds, looking again after each round of the event loop, and fails when it never comes true.
async function until(condition: () => boolean) {
  for (let round = 0; round < 1000 && !condition(); round++) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(condition(), 'the condition never came true');
}

async function back(f: Fixture) {
  // Each simulated reconnect consumes at most one queued offline response.
  for (let attempt = 0; attempt < 6; attempt++) {
    f.sessions().reconnect('m', f.runtime.head(), () => {});
    await f.settle();
    if (!f.sessions().paused('m')) break;
  }
  assert.equal(f.sessions().paused('m'), false);
  assert.deepEqual([f.runtime.startFailures, f.runtime.deliverAnswers, f.runtime.closeFailures], [[], [], []]);
}
const offline = () => Object.assign(coded('machine_offline', '机器 machine-b 的客户端不在线'), { notSent: true });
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

test('inputs that wait for the machine of the agent go to it together in one turn, each with its outcome', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    await f.sessions().send(session, { id: 'i1', text: '第一条' });
    await f.settle();
    endTurn(f, 'p1', '一');
    await f.settle();
    // The machine is offline: the inputs wait for it, and go to the agent together when it connects again.
    f.runtime.deliverAnswers.push(offline());
    await f.sessions().send(session, { id: 'i2', text: '第二条' });
    await f.sessions().send(session, { id: 'i3', text: '第三条' });
    await f.settle();
    assert.equal(f.runtime.typed.length, 1);
    assert.deepEqual((await f.sessions().get(session)).queued, ['i2', 'i3']);
    f.sessions().reconnect('m', f.runtime.head(), () => {});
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

    // A start on the conversation that fails is followed by one without it, whose conversation the session follows from then on.
    f.runtime.exit('p2');
    await f.settle();
    f.runtime.startFailures.push(startFailed());
    await f.sessions().send(session, { id: 'i3', text: '第三条' });
    await f.settle();
    f.runtime.emit('p3', { type: 'resume', resume: 'conv-3' });
    endTurn(f, 'p3');
    await f.settle();

    // A machine that is offline keeps the inputs waiting, without a word to their consumers: the machine waits list the session once the
    // inputs waited for 30 seconds, and the inputs go to the agent when a tick finds the machine back.
    f.runtime.exit('p3');
    await f.settle();
    f.runtime.startFailures.push(offline());
    await f.sessions().send(session, { id: 'i4', text: '第四条' });
    await f.settle();
    f.runtime.startFailures.push(offline());
    f.sessions().reconnect('m', f.runtime.head(), () => {});
    await f.settle();
    await f.sessions().send(session, { id: 'i5', text: '第五条' });
    await f.settle();
    f.clock.now += 30000;
    await f.sessions().tick();
    await f.settle();
    assert.equal((await f.sessions().get(session)).status, 'stuck');
    assert.deepEqual(
      f
        .sessions()
        .machineWaits()
        .map((w) => [w.machine, w.reason, w.sessions.map((x) => x.session)]),
      [['m', 'machine_offline', [session]]],
    );
    await back(f);
    await f.sessions().tick();
    await f.settle();
    assert.deepEqual(f.sessions().machineWaits(), []);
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
      [undefined, 'conv-1', 'conv-1', undefined, 'conv-3', 'conv-3', 'conv-3', 'conv-3', undefined],
    );
    const events = await f.events('run');
    assert.deepEqual(events.filter((e) => e.type === 'stuck').map(body), []);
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

test('a session opened to resume a conversation starts a new one when the resume fails, and later starts follow the conversation that the agent reports, never the one it could not resume', async () => {
  const f = sessionFixture();
  try {
    const resuming: SessionSpec = {
      ...spec,
      agent: { machine: 'm', start: { kind: 'claude', cwd: '/w/run', title: '修复登录', resume: 'conv-old' } },
    };
    f.runtime.startFailures.push(startFailed());
    const { session } = await f.sessions().open(resuming);
    await f.sessions().subscribe(session, { external: 'run' }, allTypes);
    f.runtime.emit('p1', { type: 'resume', resume: 'conv-new' });
    await f.sessions().send(session, { id: 'i1', text: '第一条' });
    await f.settle();
    endTurn(f, 'p1', '做完了');
    await f.settle();

    // The agent exits; the next input starts it again on the new conversation, and on none when that fails.
    f.runtime.exit('p1');
    await f.settle();
    f.runtime.startFailures.push(startFailed());
    await f.sessions().send(session, { id: 'i2', text: '第二条' });
    await f.settle();
    endTurn(f, 'p2', '也做完了');
    await f.settle();

    assert.deepEqual(
      f.runtime.starts.map((s) => s.resume),
      ['conv-old', undefined, 'conv-new', undefined],
    );
    assert.deepEqual(outcomes(await f.events('run')), [
      ['i1', 'ended with a reply'],
      ['i2', 'ended with a reply'],
    ]);
  } finally {
    f.close();
  }
});

// A spec whose start resumes conversation.
const resuming = (conversation: string): SessionSpec => ({
  ...spec,
  agent: { machine: 'm', start: { kind: 'claude', cwd: '/w/run', title: '修复登录', resume: conversation } },
});
// What external consumer consumer read of conversations that could not be gone on with.
const resumesFailed = async (f: Fixture, consumer: string) =>
  (await f.events(consumer)).filter((e) => e.type === 'resume.failed').map(body);

test('the consumers that open names get every event of the session from its first one, and a consumer session that is not there or is the session itself starts nothing', async () => {
  const f = sessionFixture();
  try {
    const { session: helper } = await f.sessions().open(consumerSpec);
    f.runtime.startFailures.push(startFailed());
    const { session } = await f.sessions().open(resuming('conv-old'), {
      consumers: [
        { consumer: { external: 'opener' }, types: allTypes },
        { consumer: { session: helper }, types: ['turn.ended'] },
      ],
    });
    assert.deepEqual(
      (await f.sessions().get(session)).consumers.map((c) => c.consumer),
      [{ external: 'opener' }, { session: helper }],
    );
    await f.sessions().send(session, { id: 'i1', text: '看一下' });
    await f.settle();
    endTurn(f, 'p2', '好了');
    await f.settle();
    assert.deepEqual((await f.events('opener')).map(body), [
      { type: 'resume.failed', conversation: 'conv-old' },
      { type: 'turn.started', turnId: 'turn-2', inputs: ['i1'] },
      { type: 'reply', phase: 'final', text: '好了' },
      {
        type: 'turn.ended',
        reason: 'completed',
        turnId: 'turn-2',
        final: '4',
        inputs: ['i1'],
        replied: true,
        interrupted: false,
      },
    ]);
    assert.deepEqual(
      f.runtime.typed.filter(([process]) => process === 'p1').map(([, input]) => input.text),
      [`[Bridge] 会话「修复登录」（ID ${session}）最终回复：\n好了`],
    );

    const starts = f.runtime.starts.length;
    const consumers = (consumer: string) => [{ consumer: { session: consumer }, types: ['turn.ended' as const] }];
    await assert.rejects(f.sessions().open(spec, { consumers: consumers('nobody') }), { code: 'session_not_found' });
    await assert.rejects(f.sessions().open(spec, { id: 'self', consumers: consumers('self') }), {
      code: 'invalid_params',
    });
    assert.equal(f.runtime.starts.length, starts);
  } finally {
    f.close();
  }
});

test('a start that does not go on with the conversation that it was to resume says so once with resume.failed, whether its start fell back to a new conversation or its agent began one, and the session keeps no conversation until the agent reports its own', async () => {
  const f = sessionFixture();
  try {
    // The agent goes on with the conversation: nothing is said, and the session is on it.
    const opener = (name: string) => ({ consumers: [{ consumer: { external: name }, types: allTypes }] });
    const { session: kept } = await f.sessions().open(resuming('conv-a'), opener('kept'));
    await f.settle();
    assert.deepEqual(await resumesFailed(f, 'kept'), []);
    assert.equal((await f.sessions().get(kept)).conversation, 'conv-a');

    // The runtime starts the agent on a new conversation: the session is on none until the agent reports it.
    f.runtime.unresumable.push('conv-b');
    const { session } = await f.sessions().open(resuming('conv-b'), opener('run'));
    await f.settle();
    assert.equal((await f.sessions().get(session)).conversation, undefined);
    f.runtime.emit('p2', { type: 'resume', resume: 'conv-c' });
    await f.settle();
    assert.equal((await f.sessions().get(session)).conversation, 'conv-c');

    // Started again, the agent cannot go on with conv-c, and then a start on it fails and falls back to a new one.
    f.runtime.exit('p2');
    await f.settle();
    f.runtime.unresumable.push('conv-c');
    await f.sessions().send(session, { id: 'i1', text: '第一条' });
    await f.settle();
    assert.equal((await f.sessions().get(session)).conversation, undefined);
    f.runtime.emit('p3', { type: 'resume', resume: 'conv-d' });
    endTurn(f, 'p3', '一');
    f.runtime.exit('p3');
    await f.settle();
    f.runtime.startFailures.push(startFailed());
    await f.sessions().send(session, { id: 'i2', text: '第二条' });
    await f.settle();
    assert.equal((await f.sessions().get(session)).conversation, undefined);
    f.runtime.exit('p4');
    await f.settle();
    await f.sessions().send(session, { id: 'i3', text: '第三条' });
    await f.settle();

    assert.deepEqual(
      f.runtime.starts.map((s) => s.resume),
      ['conv-a', 'conv-b', 'conv-c', 'conv-d', undefined, undefined],
    );
    assert.deepEqual(await resumesFailed(f, 'run'), [
      { type: 'resume.failed', conversation: 'conv-b' },
      { type: 'resume.failed', conversation: 'conv-c' },
      { type: 'resume.failed', conversation: 'conv-d' },
    ]);
  } finally {
    f.close();
  }
});

test('an external consumer gets the events of the types it asked for, from its subscription on', async () => {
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
      {
        type: 'turn.ended',
        reason: 'completed',
        turnId: 'turn-5',
        final: '7',
        inputs: ['i1'],
        replied: true,
        interrupted: false,
      },
      { type: 'closed', reason: 'close' },
    ]);
    assert.deepEqual((await f.events('all')).map(body), [
      { type: 'turn.started', turnId: 'turn-5', inputs: ['i1'] },
      { type: 'reply', phase: 'final', text: '回复一' },
      {
        type: 'turn.ended',
        reason: 'completed',
        turnId: 'turn-5',
        final: '7',
        inputs: ['i1'],
        replied: true,
        interrupted: false,
      },
      { type: 'closed', reason: 'close' },
    ]);
    assert.deepEqual((await f.events('other')).map(body), [{ type: 'turn.started', turnId: 'turn-8', inputs: ['o1'] }]);
    for (const event of ends) assert.equal(event.session, session);
  } finally {
    f.close();
  }
});

test('a reply that the runtime cut reaches a consumer marked as cut, and one that it did not cut carries no mark', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f, 'thread');
    await f.sessions().send(session, { id: 'i1', text: '把日志贴出来' });
    await f.settle();
    f.runtime.emit('p1', { type: 'reply', phase: 'final', text: '日志的开头', truncated: true });
    endTurn(f, 'p1', '短的回复');
    await f.settle();
    const replies = (await f.events('thread')).map(body).filter((event) => event.type === 'reply');
    assert.deepEqual(replies, [
      { type: 'reply', phase: 'final', text: '日志的开头', truncated: true },
      { type: 'reply', phase: 'final', text: '短的回复' },
    ]);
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
    f.runtime.emit('p1', { type: 'reply', phase: 'final', text: '先看了日志' });
    await f.settle();
    await f.restart(() => {
      f.runtime.emit('p1', { type: 'reply', phase: 'final', text: '停着的时候说的' });
      f.runtime.endTurn('p1', f.runtime.lastInput('p1')!.id);
    });
    await f.settle();
    assert.deepEqual((await f.events('run')).map(body), [
      { type: 'turn.started', turnId: 'turn-1', inputs: ['i1'] },
      { type: 'reply', phase: 'final', text: '先看了日志' },
      { type: 'reply', phase: 'final', text: '停着的时候说的' },
      {
        type: 'turn.ended',
        reason: 'completed',
        turnId: 'turn-1',
        final: '4',
        inputs: ['i1'],
        replied: true,
        interrupted: false,
      },
    ]);
  } finally {
    f.close();
  }
});

test('a failed stream is read again after the client reports its head, from where it was read', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    await f.sessions().send(session, { id: 'i1', text: '第一条' });
    await f.settle();
    f.runtime.breakStream(Error('读事件流出错'));
    await f.settle();
    endTurn(f, 'p1', '好了');
    await back(f);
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
    assert.deepEqual(f.sessions().caller('m', 'p1'), { session, labels: { plugin: 'api-run', run: 'r-1' } });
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
    assert.deepEqual(f.sessions().caller('m', 'p1'), { session, labels: { plugin: 'api-run', run: 'r-1' } });
    await f.sessions().tick();
    await f.settle();
    assert.throws(() => f.sessions().caller('m', 'p1'), /失效/);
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
      { type: 'turn.started', turnId: 'turn-1', inputs: ['i1'] },
      { type: 'ended', achieved: true, summary: '周报写好了' },
      { type: 'ended', achieved: false, summary: '周报目录没有写权限' },
      { type: 'reply', phase: 'final', text: '没能写入周报目录' },
      {
        type: 'turn.ended',
        reason: 'completed',
        turnId: 'turn-1',
        final: '5',
        inputs: ['i1'],
        replied: true,
        interrupted: false,
      },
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
    assert.deepEqual(f.sessions().caller('m', 'p1'), { session, labels: { plugin: 'api-run', run: 'r-1' } });
    await f.sessions().tick();
    await f.settle();
    assert.throws(() => f.sessions().caller('m', 'p1'), /失效/);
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

test('an input that meets an offline machine waits, the machine waits list it once it waited for 30 seconds without a word in the session, and a later tick gives it', async () => {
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
    f.clock.now += 30000;
    await f.sessions().tick();
    assert.deepEqual(
      f
        .sessions()
        .machineWaits()
        .map((w) => [w.reason, w.sessions.map((x) => x.session)]),
      [['machine_offline', [session]]],
    );
    await back(f);
    await f.sessions().tick();
    await f.settle();
    assert.deepEqual((await f.events('run')).map(body), [
      { type: 'turn.started', turnId: 'turn-1', inputs: ['i1', 'i2'] },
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

// The outcomes of an input that names its consumer (see Sessions.send and sessions/handoff.ts).

const consumerSpec: SessionSpec = {
  title: '评审',
  labels: { plugin: 'api-run', run: 'r-2' },
  agent: { machine: 'm', start: { kind: 'claude', cwd: '/w/review', title: '评审' } },
};
const permission = { id: 'q1', kind: 'permission' as const, toolName: 'Bash', inputPreview: 'npm test' };
const question = {
  id: 'q2',
  kind: 'question' as const,
  toolName: 'AskUserQuestion',
  inputPreview: '',
  questions: [{ question: '用哪个分支？', options: [{ label: 'main' }, { label: 'dev' }], multiple: false }],
};

// A source session that consumer run reads every event of, and a consumer session whose agent is p2: what the source hands to the consumer
// reaches that agent. handed() lets the agent of the consumer end every turn that what was handed to it starts, so that each goes on its
// own, and returns the texts that reached it since the start, in order.
async function consumerFixture() {
  const f = sessionFixture();
  const source = await opened(f);
  const { session: consumer } = await f.sessions().open(consumerSpec);
  const handed = async () => {
    for (;;) {
      await f.settle();
      const last = f.runtime.lastInput('p2');
      const ended = f.runtime.log.some((e) => e.process === 'p2' && e.type === 'turn.ended' && e.input === last?.id);
      if (!last || ended) break;
      f.runtime.endTurn('p2', last.id);
    }
    return f.runtime.typed.filter(([process]) => process === 'p2').map(([, input]) => input.text);
  };
  return { ...f, source, consumer, handed };
}
type ConsumerFixture = Awaited<ReturnType<typeof consumerFixture>>;

// What a consumer reads of what happened in the source session (see handoffText).
const fact = (source: string, words: string) => `[Bridge] 会话「修复登录」（ID ${source}）${words}`;
const toConsumer = (f: ConsumerFixture, text: string) =>
  f.sessions().send(f.source, { id: 'i1', text }, { replyTo: { session: f.consumer } });

test('every outcome of an input reaches the session that it names as its consumer, as an input of that session, once', async () => {
  const cases: [string, (f: ConsumerFixture) => Promise<void>, string[]][] = [
    [
      'a reply, then the end of the turn',
      async (f) => {
        await toConsumer(f, '看一下');
        await f.settle();
        endTurn(f, 'p1', '原因是缓存过期');
      },
      ['最终回复：\n原因是缓存过期'],
    ],
    [
      'a turn that ends without a reply',
      async (f) => {
        await toConsumer(f, '看一下');
        await f.settle();
        endTurn(f, 'p1');
      },
      ['这一轮没有最终回复。'],
    ],
    [
      'an agent that exits in the turn',
      async (f) => {
        await toConsumer(f, '看一下');
        await f.settle();
        f.runtime.exit('p1');
      },
      ['没能处理交给它的输入：Agent 在这一轮中途退出了。'],
    ],
    [
      'a close while the input waits',
      async (f) => {
        await f.sessions().send(f.source, { id: 'i0', text: '先做这个' });
        await toConsumer(f, '看一下');
        await f.settle();
        await f.sessions().close(f.source);
      },
      ['没能处理交给它的输入：会话已经结束。'],
    ],
    [
      'a start again that fails on the conversation and without it',
      async (f) => {
        f.runtime.emit('p1', { type: 'resume', resume: 'conv-1' });
        f.runtime.exit('p1');
        await f.settle();
        f.runtime.startFailures.push(startFailed(), startFailed());
        await toConsumer(f, '看一下');
      },
      ['没能处理交给它的输入：Agent 没能启动。'],
    ],
    [
      'a delivery that may have reached the agent unseen',
      async (f) => {
        f.runtime.deliverAnswers.push(coded('timed_out', '不确定 Agent 有没有收到'));
        await toConsumer(f, '看一下');
      },
      ['没能处理交给它的输入：不确定 Agent 有没有收到，没有再交一遍。'],
    ],
    [
      'an agent that stops at a confirmation in its terminal',
      async (f) => {
        await toConsumer(f, '看一下');
        await f.settle();
        f.runtime.emit('p1', { type: 'stuck' });
        await f.settle();
        endTurn(f, 'p1');
      },
      ['停在终端里的确认上，在等人到终端里处理。', '这一轮没有最终回复。'],
    ],
    [
      'requests that the agent waits on',
      async (f) => {
        await toConsumer(f, '看一下');
        await f.settle();
        f.runtime.emit('p1', { type: 'request.opened', request: permission });
        f.runtime.emit('p1', { type: 'request.closed', request: 'q1', how: 'withdrawn' });
        f.runtime.emit('p1', { type: 'request.opened', request: question });
        f.runtime.emit('p1', { type: 'request.closed', request: 'q2', how: 'withdrawn' });
        endTurn(f, 'p1', '好了');
      },
      ['在等一个权限请求的回答：Bash。', '在等一个提问的回答：用哪个分支？。', '最终回复：\n好了'],
    ],
    [
      'a machine that is offline when the input is delivered, which the consumer does not hear of, as the owner does in person',
      async (f) => {
        f.runtime.deliverAnswers.push(offline());
        await toConsumer(f, '看一下');
        await f.settle();
        f.clock.now += 30000;
        await f.sessions().tick();
        await back(f);
        await f.sessions().tick();
        await f.settle();
        endTurn(f, 'p1');
      },
      ['这一轮没有最终回复。'],
    ],
    [
      'a terminal that refuses the input for half a minute, as herdr does while a draft is left in it',
      async (f) => {
        const deliver = f.runtime.deliver.bind(f.runtime);
        const refusedUntil = f.clock.now + 30000;
        f.runtime.deliver = async (process, input) => {
          if (f.clock.now < refusedUntil) {
            f.runtime.emit(process, { type: 'journal', status: 'paused', reason: 'agent_busy', recovery: 'retry' });
            return { delivered: false, reason: 'busy' };
          }
          f.runtime.emit(process, { type: 'journal', status: 'resumed', reason: 'agent_busy' });
          return deliver(process, input);
        };
        await toConsumer(f, '看一下');
        await f.settle();
        f.clock.now += 30000;
        await f.sessions().tick();
        await f.settle();
        endTurn(f, 'p1');
      },
      ['的终端拒绝输入，输入框里可能有一段没发出的草稿，在等人到终端里发出或清空。', '这一轮没有最终回复。'],
    ],
  ];
  for (const [what, happens, words] of cases) {
    const f = await consumerFixture();
    try {
      await happens(f);
      // What reaches the consumer while its agent is busy goes in its next turn together with what else waits, joined.
      assert.equal((await f.handed()).join('\n\n'), words.map((w) => fact(f.source, w)).join('\n\n'), what);
    } finally {
      f.close();
    }
  }
});

test('the inputs of a turn that name different consumers each get its final reply once, and two inputs of one consumer get it once between them', async () => {
  const f = await consumerFixture();
  try {
    const { session: other } = await f.sessions().open({ ...consumerSpec, title: '测试' });
    await f.sessions().send(f.source, { id: 'i0', text: '先做这个' });
    await f.settle();
    endTurn(f, 'p1');
    await f.settle();
    // The first input starts a turn, and the other two go into it.
    await f.sessions().send(f.source, { id: 'i1', text: '评审' }, { replyTo: { session: f.consumer } });
    await f.sessions().send(f.source, { id: 'i2', text: '测试' }, { replyTo: { session: other } });
    await f.sessions().send(f.source, { id: 'i3', text: '也评审' }, { replyTo: { session: f.consumer } });
    await f.settle();
    f.runtime.emit('p1', { type: 'reply', phase: 'progress', text: '评审完了' });
    endTurn(f, 'p1', '测试也过了');
    const final = [fact(f.source, '最终回复：\n测试也过了')];
    assert.deepEqual(await f.handed(), final);
    assert.deepEqual(
      f.runtime.typed.filter(([process]) => process === 'p3').map(([, input]) => input.text),
      final,
    );
  } finally {
    f.close();
  }
});

test('what is handed to a consumer session outlives a restart between the event and its delivery, starts a suspended consumer again on its conversation, and a consumer that closed gets nothing while the source goes on', async () => {
  const f = await consumerFixture();
  try {
    // The control plane stops while the consumer's agent takes what was handed to it.
    await toConsumer(f, '看一下');
    await f.settle();
    f.runtime.deliverAnswers.push('hang');
    endTurn(f, 'p1', '第一次');
    await until(() => f.runtime.typed.some(([process]) => process === 'p2'));
    await f.restart();
    assert.deepEqual(await f.handed(), [fact(f.source, '最终回复：\n第一次')]);

    // A consumer whose agent exited is started again on its conversation to get it.
    f.runtime.emit('p2', { type: 'resume', resume: 'conv-2' });
    f.runtime.exit('p2');
    await f.settle();
    await f.sessions().send(f.source, { id: 'i2', text: '再看一下' }, { replyTo: { session: f.consumer } });
    await f.settle();
    endTurn(f, 'p1', '第二次');
    await f.settle();
    assert.equal(f.runtime.starts.at(-1)!.resume, 'conv-2');
    assert.deepEqual(
      f.runtime.typed.filter(([process]) => process === 'p3').map(([, input]) => input.text),
      [fact(f.source, '最终回复：\n第二次')],
    );

    // A consumer that closed gets nothing, and the source goes on.
    await f.sessions().close(f.consumer);
    await f.sessions().send(f.source, { id: 'i3', text: '最后看一下' }, { replyTo: { session: f.consumer } });
    await f.settle();
    endTurn(f, 'p1', '第三次');
    await f.settle();
    assert.equal(f.runtime.typed.filter(([process]) => process === 'p3').length, 1);
    assert.deepEqual(outcomes(await f.events('run')), [
      ['i1', 'ended with a reply'],
      ['i2', 'ended with a reply'],
      ['i3', 'ended with a reply'],
    ]);
  } finally {
    f.close();
  }
});

test('an external consumer named by inputs reads their outcomes with the inputs that each answers, nothing of the other inputs, and an event it subscribed to as well once', async () => {
  const f = sessionFixture();
  try {
    const { session } = await f.sessions().open(spec);
    await f.sessions().subscribe(session, { external: 'asker' }, ['turn.ended']);
    await f.sessions().send(session, { id: 'i0', text: '先做这个' });
    await f.settle();
    endTurn(f, 'p1');
    await f.settle();
    // Each first input starts a turn, and the one after it goes into that turn.
    await f.sessions().send(session, { id: 'i1', text: '第一条' }, { replyTo: { external: 'asker' } });
    await f.sessions().send(session, { id: 'i2', text: '第二条' }, { replyTo: { external: 'other' } });
    await f.settle();
    endTurn(f, 'p1', '一');
    await f.settle();
    await f.sessions().send(session, { id: 'i3', text: '第三条' }, { replyTo: { external: 'asker' } });
    await f.sessions().send(session, { id: 'i4', text: '第四条' });
    await f.settle();
    f.runtime.emit('p1', { type: 'stuck' });
    endTurn(f, 'p1', '二三四');
    await f.settle();
    const read = await f.events('asker');
    assert.deepEqual(read.map(body), [
      {
        type: 'turn.ended',
        reason: 'completed',
        turnId: 'turn-1',
        inputs: ['i0'],
        replied: false,
        interrupted: false,
      },
      {
        type: 'turn.ended',
        reason: 'completed',
        turnId: 'turn-3',
        final: '7',
        inputs: ['i1', 'i2'],
        replied: true,
        interrupted: false,
        for: ['i1'],
      },
      { type: 'stuck', reason: 'terminal', for: ['i3'] },
      {
        type: 'turn.ended',
        reason: 'completed',
        turnId: 'turn-6',
        final: '13',
        inputs: ['i3', 'i4'],
        replied: true,
        interrupted: false,
        for: ['i3'],
      },
    ]);
    assert.deepEqual((await f.events('other')).map(body), [
      {
        type: 'turn.ended',
        reason: 'completed',
        turnId: 'turn-3',
        final: '7',
        inputs: ['i1', 'i2'],
        replied: true,
        interrupted: false,
        for: ['i2'],
      },
    ]);
  } finally {
    f.close();
  }
});

test('inputs that wait together beyond 24000 characters go to the agent in more than one delivery, in order, each with one outcome; one longer than that still goes', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    await f.sessions().send(session, { id: 'i0', text: '先做这个' });
    await f.settle();
    endTurn(f, 'p1');
    await f.settle();
    // The inputs wait for the machine, and go when it connects again.
    f.runtime.deliverAnswers.push(offline());
    await f.sessions().send(session, { id: 'i1', text: '一'.repeat(15000) });
    await f.sessions().send(session, { id: 'i2', text: '二'.repeat(15000) });
    await f.sessions().send(session, { id: 'i3', text: '三' });
    await f.sessions().send(session, { id: 'i4', text: '四'.repeat(30000) });
    await f.settle();
    f.sessions().reconnect('m', f.runtime.head(), () => {});
    await f.settle();
    assert.deepEqual(
      f.runtime.typed.map(([, input]) => input.text),
      ['先做这个', '一'.repeat(15000), `${'二'.repeat(15000)}\n\n三`, '四'.repeat(30000)],
    );
    endTurn(f, 'p1');
    await f.settle();
    assert.deepEqual(outcomes(await f.events('run')), [
      ['i0', 'ended'],
      ['i1', 'ended'],
      ['i2', 'ended'],
      ['i3', 'ended'],
      ['i4', 'ended'],
    ]);
  } finally {
    f.close();
  }
});

// Opening under a given id, and the idle exit (see Sessions.open and SessionSpec.idleExitAfter).

test('a session opened under a given id has that id; an id in use is refused and changes nothing; the id of a start that failed stays free', async () => {
  const f = sessionFixture();
  try {
    const { session } = await f.sessions().open(spec, { id: 'given-1' });
    assert.equal(session, 'given-1');
    assert.equal((await f.sessions().get('given-1')).spec.title, '修复登录');
    await assert.rejects(f.sessions().open({ ...spec, title: '别的' }, { id: 'given-1' }), { code: 'invalid_params' });
    assert.equal((await f.sessions().get('given-1')).spec.title, '修复登录');
    assert.equal(f.runtime.starts.length, 1);
    f.runtime.startFailures.push(startFailed());
    await assert.rejects(f.sessions().open(spec, { id: 'given-2' }), { code: 'start_failed' });
    await assert.rejects(f.sessions().get('given-2'), { code: 'session_not_found' });
    assert.equal((await f.sessions().open(spec, { id: 'given-2' })).session, 'given-2');
    assert.deepEqual(
      (await f.sessions().list()).map((s) => s.session),
      ['given-1', 'given-2'],
    );
  } finally {
    f.close();
  }
});

test('of two opens under one id that run together, the one that comes second closes the agent that it started, and lets go of the agent that it took over without closing it', async () => {
  const f = sessionFixture();
  try {
    const started = [f.sessions().open(spec, { id: 'given-1' }), f.sessions().open(spec, { id: 'given-1' })];
    const [first, second] = await Promise.allSettled(started);
    assert.equal(first.status, 'fulfilled');
    assert.equal(second.status, 'rejected');
    assert.equal((second as PromiseRejectedResult).reason.code, 'invalid_params');
    assert.deepEqual(f.runtime.closes, ['p2']);

    const adopting = (ref: string): SessionSpec => ({ ...spec, agent: { machine: 'm', adopt: ref } });
    const adopted = [
      f.sessions().open(adopting('pane-a'), { id: 'given-2' }),
      f.sessions().open(adopting('pane-b'), { id: 'given-2' }),
    ];
    const outcomes = await Promise.allSettled(adopted);
    assert.deepEqual(
      outcomes.map((o) => o.status),
      ['fulfilled', 'rejected'],
    );
    assert.deepEqual(f.runtime.closes, ['p2']);
    assert.deepEqual(f.runtime.detaches, ['p4']);
    await f.settle();
  } finally {
    f.close();
  }
});

const hours = (n: number) => n * 3600000;
const idleSpec: SessionSpec = { ...spec, idleExitAfter: hours(2) };

// Opens a session of idleSpec that consumer run gets every event of, its agent on conversation conv-1.
async function openedIdle(f: Fixture) {
  const { session } = await f.sessions().open(idleSpec);
  await f.sessions().subscribe(session, { external: 'run' }, allTypes);
  f.runtime.emit('p1', { type: 'resume', resume: 'conv-1' });
  await f.settle();
  return session;
}

// Lets the Sessions take what the agent did, then lets time pass and runs a tick, as every 10 seconds.
async function later(f: Fixture, ms: number) {
  await f.settle();
  f.clock.now += ms;
  await f.sessions().tick();
  await f.settle();
}

test('an agent that sits idle for idleExitAfter is closed and the session says suspended; the next input starts it again on its conversation and gets its outcome', async () => {
  const f = sessionFixture();
  try {
    const session = await openedIdle(f);
    await f.sessions().send(session, { id: 'i1', text: '第一条' });
    await f.settle();
    endTurn(f, 'p1', '好了');
    await f.settle();
    await later(f, hours(2) - 1);
    assert.deepEqual(f.runtime.closes, []);
    await later(f, 1);
    assert.deepEqual(f.runtime.closes, ['p1']);
    assert.equal((await f.sessions().get(session)).status, 'suspended');
    await f.sessions().send(session, { id: 'i2', text: '第二条' });
    await f.settle();
    assert.equal(f.runtime.starts.at(-1)!.resume, 'conv-1');
    endTurn(f, 'p2', '又好了');
    await f.settle();
    const events = (await f.events('run')).filter((e) => e.type === 'suspended' || e.type === 'turn.ended');
    assert.deepEqual(events.map(body), [
      {
        type: 'turn.ended',
        reason: 'completed',
        turnId: 'turn-2',
        final: '3',
        inputs: ['i1'],
        replied: true,
        interrupted: false,
      },
      { type: 'suspended' },
      {
        type: 'turn.ended',
        reason: 'completed',
        turnId: 'turn-7',
        final: '8',
        inputs: ['i2'],
        replied: true,
        interrupted: false,
      },
    ]);
  } finally {
    f.close();
  }
});

test('an agent is not closed for sitting idle while it works, waits on a request, is stuck, or an input waits for it; a close that meets an offline machine is tried again; an exit that nobody asked for says no suspended', async () => {
  const f = sessionFixture();
  try {
    const session = await openedIdle(f);
    // At work on a turn.
    await f.sessions().send(session, { id: 'i1', text: '第一条' });
    await f.settle();
    await later(f, hours(3));
    // Waiting on a request.
    f.runtime.emit('p1', {
      type: 'request.opened',
      request: { id: 'q1', kind: 'permission', toolName: 'Bash', inputPreview: '' },
    });
    await later(f, hours(3));
    f.runtime.emit('p1', { type: 'request.closed', request: 'q1', how: 'withdrawn' });
    endTurn(f, 'p1');
    await f.settle();
    // Stuck at its terminal.
    f.runtime.emit('p1', { type: 'stuck' });
    await later(f, hours(3));
    f.runtime.emit('p1', { type: 'turn.started' });
    f.runtime.emit('p1', { type: 'turn.ended' });
    await f.settle();
    // An input waits for the machine to come back.
    f.runtime.deliverAnswers.push(offline());
    await f.sessions().send(session, { id: 'i2', text: '第二条' });
    await f.settle();
    f.clock.now += hours(3);
    f.runtime.deliverAnswers.push(offline());
    await f.sessions().tick();
    await f.settle();
    assert.deepEqual(f.runtime.closes, []);
    await back(f);
    await f.sessions().tick();
    await f.settle();
    endTurn(f, 'p1');
    await f.settle();

    // The machine is offline when the agent is to be closed, and the next tick closes it.
    f.runtime.closeFailures.push(offline());
    await later(f, hours(3));
    assert.deepEqual(f.runtime.closes, ['p1']);
    assert.equal((await f.sessions().get(session)).status, 'idle');
    await later(f, 10000);
    assert.deepEqual(f.runtime.closes, ['p1', 'p1']);
    assert.equal((await f.sessions().get(session)).status, 'suspended');

    // The agent started again exits of itself.
    await f.sessions().send(session, { id: 'i3', text: '第三条' });
    await f.settle();
    endTurn(f, 'p2');
    await f.settle();
    f.runtime.exit('p2');
    await f.settle();
    assert.equal((await f.sessions().get(session)).status, 'suspended');
    const told = (await f.events('run')).filter((e) => e.type === 'suspended' || e.type === 'failed');
    assert.deepEqual(told.map(body), [{ type: 'suspended' }]);
  } finally {
    f.close();
  }
});

test('an input that comes while its session is stuck in the terminal or waits on a request tells its consumer of that once, in the same words as the inputs already there, and nobody else hears it again', async () => {
  // What each external consumer read of what keeps the session waiting, with the inputs that it answers.
  const blocks = async (f: Fixture, consumer: string) =>
    (await f.events(consumer))
      .filter((e) => e.type === 'stuck' || e.type === 'request.opened')
      .map((e) => [e.type === 'stuck' ? e.reason : e.request.id, e.for]);
  const cases: [string, (f: ConsumerFixture) => Promise<void>, unknown, string][] = [
    [
      'stuck in the terminal',
      async (f) => {
        f.runtime.emit('p1', { type: 'stuck' });
      },
      'terminal',
      '停在终端里的确认上，在等人到终端里处理。',
    ],
    [
      'a request is open',
      async (f) => {
        f.runtime.emit('p1', { type: 'request.opened', request: permission });
      },
      'q1',
      '在等一个权限请求的回答：Bash。',
    ],
  ];
  for (const [name, block, what, words] of cases) {
    const f = await consumerFixture();
    try {
      await f.sessions().send(f.source, { id: 'i1', text: '看一下' }, { replyTo: { external: 'first' } });
      await f.settle();
      await block(f);
      await f.settle();
      await f.sessions().send(f.source, { id: 'i2', text: '还有这个' }, { replyTo: { external: 'late' } });
      await f.sessions().send(f.source, { id: 'i3', text: '再补一句' }, { replyTo: { external: 'late' } });
      await f.sessions().send(f.source, { id: 'i4', text: '你也看看' }, { replyTo: { session: f.consumer } });
      await f.settle();
      assert.deepEqual(await blocks(f, 'late'), [[what, ['i2']]], name);
      assert.equal((await blocks(f, 'first')).length, 1, name);
      assert.equal((await blocks(f, 'run')).length, 1, name);
      await f.sessions().tick();
      assert.deepEqual(await f.handed(), [fact(f.source, words)], name);
    } finally {
      f.close();
    }
  }
});

test('an input that comes late to a waiting session tells its consumer of the wait after all that the consumer read already, also when the consumer reads other sessions that went on since; a subscriber hears of the wait once', async () => {
  const cases: [string, (f: Fixture) => void, string][] = [
    ['a request is open', (f) => f.runtime.emit('p2', { type: 'request.opened', request: permission }), 'q1'],
    ['stuck in the terminal', (f) => f.runtime.emit('p2', { type: 'stuck' }), 'terminal'],
  ];
  for (const [name, wait, what] of cases) {
    const f = sessionFixture();
    try {
      // Consumer topic reads every event of session t, and what the inputs that name it get from other sessions; run reads session u.
      const { session: t } = await f.sessions().open(spec);
      await f.sessions().subscribe(t, { external: 'topic' }, allTypes);
      const u = await opened(f, 'run');
      wait(f);
      await f.settle();
      // Session t goes on after u began to wait, and topic reads all of it.
      await f.sessions().send(t, { id: 't1', text: '看一下' });
      await f.settle();
      endTurn(f, 'p1', '好的');
      await f.settle();
      assert.ok(
        (await f.events('topic')).some((e) => e.type === 'turn.ended'),
        name,
      );

      await f.sessions().send(u, { id: 'u2', text: '请你看看' }, { replyTo: { external: 'topic' } });
      await f.sessions().send(u, { id: 'u3', text: '再补一句' }, { replyTo: { external: 'topic' } });
      const fromU = (await f.events('topic'))
        .filter((e) => e.session === u)
        .map((e) => [e.type, e.type === 'stuck' ? e.reason : e.type === 'request.opened' ? e.request.id : '', e.for]);
      assert.deepEqual(fromU, [[what === 'terminal' ? 'stuck' : 'request.opened', what, ['u2']]], name);
      const waits = (await f.events('run')).filter((e) => e.type === 'stuck' || e.type === 'request.opened');
      assert.equal(waits.length, 1, name);
    } finally {
      f.close();
    }
  }
});

// The final replies that external consumer consumer read, each with the inputs of the consumer that it answers.
const repliesOf = async (f: Fixture, consumer: string) =>
  (await f.events(consumer)).flatMap((e) =>
    e.type === 'turn.ended' && e.replied ? [[f.sessions().finalReply(e)?.text, e.for]] : [],
  );

// Inputs into the running turn, answers and interrupts, adopted agents and tool calls (see Sessions.send, answer, interrupt and open).

const openRequest = { id: 'q1', kind: 'permission' as const, toolName: 'Bash', inputPreview: 'npm test' };

// 2026-12-22: a Claude agent that kept working through the notices of its background tasks never stopped between turns. Two replies relayed
// to it waited for a turn end that never came, and the owner's message behind them waited too, for over half an hour.
test('an agent that keeps working gets every input at once, into its running turn, and the turn ends them all', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    f.runtime.emit('p1', { type: 'turn.started' });
    await f.settle();
    await f.sessions().send(session, { id: 'relay-1', text: '协调者的回复' });
    await f.settle();
    await f.sessions().send(session, { id: 'msg-1', text: '收到了吗' });
    await f.settle();
    assert.deepEqual(
      f.runtime.typed.map(([, input]) => input.text),
      ['协调者的回复', '收到了吗'],
    );
    const during = await f.sessions().get(session);
    assert.deepEqual([during.current, during.queued], [['relay-1', 'msg-1'], []]);
    endTurn(f, 'p1', '都收到了');
    await f.settle();
    assert.deepEqual(outcomes(await f.events('run')), [
      ['relay-1', 'ended with a reply'],
      ['msg-1', 'ended with a reply'],
    ]);
  } finally {
    f.close();
  }
});

test('inputs that the runtime did not type go back to the queue and go with the next input, in their order', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    f.runtime.emit('p1', { type: 'turn.started' });
    await f.settle();
    f.runtime.deliverAnswers.push({ delivered: false, reason: 'busy' });
    await f.sessions().send(session, { id: 'relay-1', text: '协调者的回复' });
    await f.settle();
    assert.deepEqual(f.runtime.typed, []);
    await f.sessions().send(session, { id: 'msg-1', text: '收到了吗' });
    await f.settle();
    assert.deepEqual(
      f.runtime.typed.map(([, input]) => input.text),
      ['协调者的回复\n\n收到了吗'],
    );
    assert.deepEqual((await f.sessions().get(session)).current, ['relay-1', 'msg-1']);
  } finally {
    f.close();
  }
});

test('a batch whose delivery the machine cannot confirm waits for its events and does not hold back the inputs after it', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    f.runtime.deliverAnswers.push({ delivered: false, reason: 'uncertain' });
    await f.sessions().send(session, { id: 'i1', text: '第一条' });
    await f.settle();
    await f.sessions().send(session, { id: 'i2', text: '第二条' });
    await f.settle();
    assert.deepEqual(
      f.runtime.typed.map(([, input]) => input.text),
      ['第二条'],
    );
    const state = await f.sessions().get(session);
    assert.deepEqual([state.current, state.queued], [['i2'], ['i1']]);
  } finally {
    f.close();
  }
});

test('a slash command goes on its own once the agent is free, and the inputs after it do not wait for it', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    f.runtime.emit('p1', { type: 'turn.started' });
    await f.settle();
    await f.sessions().send(session, { id: 'c1', text: '/compact' });
    await f.sessions().send(session, { id: 'i1', text: '接着做' });
    await f.settle();
    assert.deepEqual(
      f.runtime.typed.map(([, input]) => input.text),
      ['接着做'],
    );
    endTurn(f, 'p1');
    await f.settle();
    assert.deepEqual(
      f.runtime.typed.map(([, input]) => input.text),
      ['接着做', '/compact'],
    );
  } finally {
    f.close();
  }
});

test('an input waits while the agent waits on a request, then goes into the running turn, fails with that turn when the agent exits in it, and an input after that starts a suspended agent again', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    await f.sessions().send(session, { id: 'i1', text: '跑一下测试' });
    await f.settle();
    f.runtime.emit('p1', { type: 'request.opened', request: openRequest });
    await f.settle();
    await f.sessions().send(session, { id: 'i2', text: '跑完告诉我' });
    await f.settle();
    assert.equal(f.runtime.typed.length, 1);
    assert.deepEqual((await f.sessions().get(session)).queued, ['i2']);
    f.runtime.emit('p1', { type: 'request.closed', request: 'q1', how: 'withdrawn' });
    await f.settle();
    assert.equal(f.runtime.lastInput('p1')!.text, '跑完告诉我');
    f.runtime.exit('p1');
    await f.settle();
    await f.sessions().send(session, { id: 'i3', text: '再跑一次' });
    await f.settle();
    endTurn(f, 'p2', '都过了');
    await f.settle();
    assert.equal(f.runtime.starts.length, 2);
    assert.deepEqual(outcomes(await f.events('run')), [
      ['i1', 'failed: exited'],
      ['i2', 'failed: exited'],
      ['i3', 'ended with a reply'],
    ]);
  } finally {
    f.close();
  }
});

test('turn.ended reports an interrupt across a restart and ignores Esc at a stuck prompt between turns', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    await f.sessions().send(session, { id: 'i1', text: '检查代码' });
    await f.settle();
    await f.sessions().interrupt(session);
    await f.restart();
    endTurn(f, 'p1');
    f.runtime.emit('p1', { type: 'stuck' });
    await f.settle();
    await f.sessions().interrupt(session);
    f.runtime.emit('p1', { type: 'turn.started' });
    f.runtime.emit('p1', { type: 'turn.ended' });
    await f.settle();
    assert.deepEqual((await f.events('run')).filter((e) => e.type === 'turn.ended').map(body), [
      {
        type: 'turn.ended',
        reason: 'completed',
        turnId: 'turn-1',
        inputs: ['i1'],
        replied: false,
        interrupted: true,
      },
      { type: 'turn.ended', reason: 'completed', turnId: 'turn-4', inputs: [], replied: false, interrupted: false },
    ]);
  } finally {
    f.close();
  }
});

test('an answer and an interrupt reach the agent of the session; an answer to a request that is gone is refused, and a session without an agent has nothing to interrupt', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    const q1 = { id: 'q1', openedAt: f.clock.now };
    await f.sessions().send(session, { id: 'i1', text: '跑一下测试' });
    await f.settle();
    f.runtime.emit('p1', { type: 'request.opened', request: openRequest });
    await f.settle();
    await f.sessions().answer(session, q1, { decision: 'allow', message: '可以跑' });
    await f.settle();
    assert.deepEqual(f.runtime.answers, [['p1', 'q1', { decision: 'allow', message: '可以跑' }]]);
    assert.deepEqual((await f.events('run')).filter((e) => e.type === 'request.closed').map(body), [
      { type: 'request.closed', request: 'q1', openedAt: q1.openedAt, how: 'answered' },
    ]);
    const answered = await f.sessions().get(session);
    assert.deepEqual([answered.status, answered.requests], ['working', []]);
    await assert.rejects(f.sessions().answer(session, q1, { decision: 'allow' }), { code: 'request_not_found' });
    await f.sessions().interrupt(session);
    assert.deepEqual(f.runtime.interrupts, ['p1']);

    f.runtime.exit('p1');
    await f.settle();
    await assert.rejects(f.sessions().answer(session, q1, { decision: 'allow' }), { code: 'request_not_found' });
    await f.sessions().interrupt(session);
    assert.deepEqual(f.runtime.interrupts, ['p1']);
    await f.sessions().close(session);
    await assert.rejects(f.sessions().interrupt(session), { code: 'closed' });
  } finally {
    f.close();
  }
});

test('a request whose answer the runtime took waits for nobody from then on, also before the runtime says that it closed and across a restart; a request that opens under the same id again waits again', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    const q1 = { id: 'q1', openedAt: f.clock.now };
    await f.sessions().send(session, { id: 'i1', text: '跑一下测试' });
    await f.settle();
    f.runtime.emit('p1', { type: 'request.opened', request: openRequest });
    f.runtime.emit('p1', { type: 'request.opened', request: question });
    await f.settle();
    // The runtime takes the answer, and its event that the request closed is still on its way.
    const took: string[] = [];
    f.runtime.answer = async (_process, request) => void took.push(request);
    await f.sessions().answer(session, q1, { decision: 'allow' });
    const waiting = async () => (await f.sessions().get(session)).requests.map((r) => r.id);
    assert.deepEqual(await waiting(), ['q2']);
    await assert.rejects(f.sessions().answer(session, q1, { decision: 'deny' }), { code: 'request_not_found' });
    await f.restart();
    assert.deepEqual(await waiting(), ['q2']);
    await assert.rejects(f.sessions().answer(session, q1, { decision: 'deny' }), { code: 'request_not_found' });
    assert.deepEqual(took, ['q1']);

    f.runtime.emit('p1', { type: 'request.closed', request: 'q1', how: 'answered' });
    f.runtime.emit('p1', { type: 'request.opened', request: openRequest });
    await f.settle();
    assert.deepEqual(await waiting(), ['q2', 'q1']);
    await assert.rejects(f.sessions().answer(session, q1, { decision: 'deny' }), { code: 'request_not_found' });
    const reopened = (await f.sessions().get(session)).requests.find((request) => request.id === q1.id)!;
    await f.sessions().answer(session, reopened, { decision: 'deny' });
    assert.deepEqual(took, ['q1', 'q1']);
  } finally {
    f.close();
  }
});

test('of two answers to a request only the first reaches the agent: one that comes while it is on its way is refused, the request waits again when the first did not get through, and an answer does not count for a request that took its id meanwhile', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    const q1 = { id: 'q1', openedAt: f.clock.now };
    await f.sessions().send(session, { id: 'i1', text: '跑一下测试' });
    await f.settle();
    f.runtime.emit('p1', { type: 'request.opened', request: openRequest });
    await f.settle();
    const standing = async () => {
      const { requests, answering } = await f.sessions().get(session);
      return { waits: requests.map((r) => r.id), answering: answering?.map((r) => r.id) };
    };
    assert.deepEqual(await standing(), { waits: ['q1'], answering: undefined });
    // The runtime takes its time, and ends each answer as the test says.
    const under: PromiseWithResolvers<void>[] = [];
    f.runtime.answer = () => {
      under.push(Promise.withResolvers<void>());
      return under.at(-1)!.promise;
    };
    let waiting = q1;
    const allow = () => f.sessions().answer(session, waiting, { decision: 'allow' });

    const lost = allow();
    assert.deepEqual(await standing(), { waits: [], answering: ['q1'] });
    await assert.rejects(allow(), { code: 'request_answering' });
    under[0].reject(Object.assign(Error('offline'), { code: 'machine_offline' }));
    await assert.rejects(lost, { code: 'machine_offline' });
    assert.deepEqual(await standing(), { waits: ['q1'], answering: undefined });

    const taken = allow();
    f.clock.now += 1000;
    f.runtime.emit('p1', { type: 'request.closed', request: 'q1', how: 'answered' });
    f.runtime.emit('p1', { type: 'request.opened', request: { ...openRequest, inputPreview: 'rm -rf build' } });
    await f.settle();
    under[1].resolve();
    await taken;
    assert.deepEqual(await standing(), { waits: ['q1'], answering: undefined }, 'nobody answered the new request');
    await assert.rejects(allow(), { code: 'request_not_found' }, 'the answer names the request that closed');

    waiting = { id: 'q1', openedAt: q1.openedAt + 1000 };
    const last = allow();
    under[2].resolve();
    await last;
    assert.deepEqual(await standing(), { waits: [], answering: ['q1'] }, 'until the runtime says that it closed');
    await f.restart();
    assert.deepEqual(await standing(), { waits: [], answering: ['q1'] });
    f.runtime.emit('p1', { type: 'request.closed', request: 'q1', how: 'answered' });
    await f.settle();
    assert.deepEqual(await standing(), { waits: [], answering: undefined });
    assert.equal(under.length, 3);
  } finally {
    f.close();
  }
});

test('a request that somebody answered without getting a result says so until it is over: also after a restart, after a stop of the control plane during the answer and after a later answer that did not get through', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    const q1 = { id: 'q1', openedAt: f.clock.now };
    await f.sessions().send(session, { id: 'i1', text: '跑一下测试' });
    await f.settle();
    f.runtime.emit('p1', { type: 'request.opened', request: openRequest });
    await f.settle();
    const unsure = async () => (await f.sessions().get(session)).requests.map((r) => r.unsure ?? false);
    const answerWith = async (error: Error) => {
      f.runtime.answer = () => Promise.reject(error);
      await assert.rejects(f.sessions().answer(session, q1, { decision: 'allow' }), error);
      return unsure();
    };
    // To a client that is offline nothing is sent.
    const offline = Object.assign(Error('offline'), { code: 'machine_offline' });
    const late = Object.assign(Error('timed out'), { timedOut: true });
    assert.deepEqual(await unsure(), [false]);
    assert.deepEqual(await answerWith(offline), [false]);
    assert.deepEqual(await answerWith(late), [true]);
    assert.deepEqual(await answerWith(offline), [true]);
    await f.restart();
    assert.deepEqual(await unsure(), [true]);

    f.clock.now += 1000;
    f.runtime.emit('p1', { type: 'request.closed', request: 'q1', how: 'withdrawn' });
    f.runtime.emit('p1', { type: 'request.opened', request: openRequest });
    await f.settle();
    assert.deepEqual(await unsure(), [false], 'nobody answered the new request');
    f.runtime.answer = () => new Promise(() => {});
    void f.sessions().answer(session, { ...q1, openedAt: q1.openedAt + 1000 }, { decision: 'allow' });
    await f.restart();
    assert.deepEqual(await unsure(), [true]);
  } finally {
    f.close();
  }
});

test('the state says since when each request waits, and since when the agent waits in its terminal, also after a restart', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    await f.sessions().send(session, { id: 'i1', text: '跑一下测试' });
    await f.settle();
    const since = f.clock.now;
    f.runtime.emit('p1', { type: 'request.opened', request: openRequest });
    await f.settle();
    f.clock.now += 1000;
    f.runtime.emit('p1', { type: 'request.opened', request: question });
    await f.settle();
    f.clock.now += 1000;
    await f.restart();
    assert.deepEqual((await f.sessions().get(session)).requests, [
      { ...openRequest, openedAt: since },
      { ...question, openedAt: since + 1000 },
    ]);
    const told = (await f.events('run')).filter((e) => e.type === 'request.opened').map((e) => e.request);
    assert.deepEqual(
      told,
      (await f.sessions().get(session)).requests,
      'the event names the request as the session does',
    );

    f.runtime.emit('p1', { type: 'request.closed', request: 'q1', how: 'withdrawn' });
    f.runtime.emit('p1', { type: 'request.closed', request: 'q2', how: 'withdrawn' });
    f.runtime.emit('p1', { type: 'stuck' });
    await f.settle();
    const stuckAt = f.clock.now;
    f.clock.now += 1000;
    f.runtime.emit('p1', { type: 'stuck' });
    await f.settle();
    await f.restart();
    const { stuck, terminalSince } = await f.sessions().get(session);
    assert.deepEqual({ stuck, terminalSince }, { stuck: 'terminal', terminalSince: stuckAt });
  } finally {
    f.close();
  }
});

test('waiting names the open sessions whose agent waits on a request or in its terminal, from when it does until it no longer does, also after a restart', async () => {
  const f = sessionFixture();
  try {
    const asking = await opened(f);
    const stuck = await opened(f);
    await opened(f);
    const waiting = async () => [...(await f.sessions().waiting())].sort();
    assert.deepEqual(await waiting(), []);
    f.runtime.emit('p1', { type: 'request.opened', request: openRequest });
    f.runtime.emit('p2', { type: 'stuck' });
    await f.settle();
    assert.deepEqual(await waiting(), [asking, stuck].sort());
    await f.restart();
    assert.deepEqual(await waiting(), [asking, stuck].sort());
    f.runtime.emit('p1', { type: 'request.closed', request: 'q1', how: 'answered' });
    await f.settle();
    assert.deepEqual(await waiting(), [stuck]);
    await f.sessions().close(stuck);
    assert.deepEqual(await waiting(), []);
  } finally {
    f.close();
  }
});

test('a write that rolled back changes nothing of which sessions wait, and a session whose record cannot be read counts as one that does, so that whoever reads it finds out', async () => {
  const f = sessionFixture();
  const store = new SessionStore(f.database);
  try {
    const session = await opened(f);
    const s = store.session(session)!;
    store.saveSession({ ...s, requests: [openRequest] });
    assert.deepEqual([...store.waiting()], [session]);
    const lost = () => {
      store.saveSession({ ...s, requests: [] });
      throw Error('disk full');
    };
    assert.throws(() => store.tx(lost), /disk full/);
    assert.deepEqual([...store.waiting()], [session]);
    store.saveSession({ ...s, requests: [] });
    assert.deepEqual([...store.waiting()], []);
    const db = new DatabaseSync(f.database);
    db.prepare('update sessions set data = ? where id = ?').run('{', session);
    db.close();
    assert.deepEqual([...new SessionStore(f.database).waiting()], [session]);
  } finally {
    f.close();
  }
});

test('the requests that an agent waits on close as withdrawn before anything else when its process goes: it exits, the session closes, or an adopted agent exits', async () => {
  const f = sessionFixture();
  try {
    const openedAt = f.clock.now;
    // From the request on, what the consumer of a session read.
    const fromRequest = async (consumer: string) => {
      const events = (await f.events(consumer)).map(body);
      return events.slice(events.findIndex((e) => e.type === 'request.opened') + 1);
    };
    const exits = await opened(f, 'exits');
    await f.sessions().send(exits, { id: 'i1', text: '跑一下测试' });
    await f.settle();
    f.runtime.emit('p1', { type: 'request.opened', request: openRequest });
    await f.settle();
    f.runtime.exit('p1');
    await f.settle();
    assert.deepEqual(await fromRequest('exits'), [
      { type: 'request.closed', request: 'q1', openedAt, how: 'withdrawn' },
      { type: 'failed', inputs: ['i1'], reason: 'exited' },
    ]);
    assert.deepEqual((await f.sessions().get(exits)).requests, []);

    const closes = await opened(f, 'closes');
    await f.sessions().send(closes, { id: 'i2', text: '再跑一次' });
    await f.settle();
    f.runtime.emit('p2', { type: 'request.opened', request: question });
    await f.settle();
    await f.sessions().close(closes);
    await f.settle();
    assert.deepEqual(await fromRequest('closes'), [
      { type: 'request.closed', request: 'q2', openedAt, how: 'withdrawn' },
      { type: 'failed', inputs: ['i2'], reason: 'closed' },
      { type: 'closed', reason: 'close' },
    ]);

    const { session: adopted } = await f.sessions().open({ ...spec, agent: { machine: 'm', adopt: 'pane-1' } });
    await f.sessions().subscribe(adopted, { external: 'adopted' }, allTypes);
    f.runtime.emit('p3', { type: 'request.opened', request: openRequest });
    await f.settle();
    f.runtime.exit('p3');
    await f.settle();
    assert.deepEqual(await fromRequest('adopted'), [
      { type: 'request.closed', request: 'q1', openedAt, how: 'withdrawn' },
      { type: 'closed', reason: 'exited' },
    ]);
  } finally {
    f.close();
  }
});

test('an adopted session takes over a running agent and closes when the agent exits: the inputs of its turn fail as exited, the others as closed', async () => {
  const f = sessionFixture();
  try {
    const adoptSpec: SessionSpec = {
      title: '接管的 Agent',
      labels: { plugin: 'topic' },
      agent: { machine: 'm', adopt: 'pane-7' },
    };
    const { session } = await f.sessions().open(adoptSpec);
    await f.sessions().subscribe(session, { external: 'run' }, allTypes);
    assert.deepEqual([f.runtime.attaches, f.runtime.starts], [['pane-7'], []]);
    assert.deepEqual(f.sessions().caller('m', 'p1'), { session, labels: { plugin: 'topic' } });
    await f.sessions().send(session, { id: 'i1', text: '接着做' });
    await f.settle();
    // The agent waits on a request, and the next input waits for it.
    f.runtime.emit('p1', { type: 'request.opened', request: openRequest });
    await f.settle();
    await f.sessions().send(session, { id: 'i2', text: '还有这个' });
    await f.settle();
    f.runtime.exit('p1');
    await f.settle();
    assert.equal((await f.sessions().get(session)).status, 'closed');
    assert.deepEqual((await f.events('run')).map(body).slice(-3), [
      { type: 'failed', inputs: ['i1'], reason: 'exited' },
      { type: 'failed', inputs: ['i2'], reason: 'closed' },
      { type: 'closed', reason: 'exited' },
    ]);
    await assert.rejects(f.sessions().send(session, { id: 'i3', text: '在吗' }), { code: 'closed' });
    assert.deepEqual(f.runtime.starts, []);

    // An adopted agent has no start to go on with after an idle exit, and one that cannot be taken over leaves no session.
    await assert.rejects(f.sessions().open({ ...adoptSpec, idleExitAfter: hours(2) }), { code: 'invalid_params' });
    f.runtime.attachFailures.push(startFailed());
    await assert.rejects(f.sessions().open(adoptSpec), { code: 'start_failed' });
    assert.equal((await f.sessions().list()).length, 1);
  } finally {
    f.close();
  }
});

// An adopted session whose runtime restarted under its agent (see AgentRuntime.attach and the exited event).

// Opens a session that takes over an agent of machine m, whose every event consumer run gets.
async function takenOver(f: Fixture) {
  const agent = { machine: 'm', adopt: 'pane-7' };
  const { session } = await f.sessions().open({ title: '接管的 Agent', labels: { plugin: 'topic' }, agent });
  await f.sessions().subscribe(session, { external: 'run' }, allTypes);
  return session;
}
// How the runtime refuses to take over an agent that it has not brought back yet.
const notRestored = () => coded('runtime_unreachable', 'agent_not_restored');
// The runtime does not bring back the agents until the function that this returns is called.
function nothingRestored(f: Fixture) {
  f.runtime.attachFailures = Array.from({ length: 1000 }, notRestored);
  return () => {
    f.runtime.attachFailures = [];
  };
}
async function tick(f: Fixture, passed = 10000) {
  f.clock.now += passed;
  await f.sessions().tick();
  await f.settle();
}
const minutes = (n: number) => n * 60000;

test('an adopted session goes on with its agent when the runtime restarted and brought it back, and nobody hears of it', async () => {
  const f = sessionFixture();
  try {
    const session = await takenOver(f);
    await f.sessions().send(session, { id: 'i1', text: '第一条' });
    await f.settle();
    endTurn(f, 'p1', '回复一');
    await f.settle();
    const before = await f.events('run');
    const restored = f.runtime.restart('p1');
    await f.settle();
    assert.equal((await f.sessions().get(session)).status, 'idle');
    assert.deepEqual(f.runtime.attaches, ['pane-7', restored]);
    assert.deepEqual(f.sessions().caller('m', 'p2'), { session, labels: { plugin: 'topic' } });
    assert.deepEqual(await f.events('run'), before);
    await f.sessions().send(session, { id: 'i2', text: '第二条' });
    await f.settle();
    endTurn(f, 'p2', '回复二');
    await f.settle();
    assert.deepEqual(outcomes(await f.events('run')), [
      ['i1', 'ended with a reply'],
      ['i2', 'ended with a reply'],
    ]);
  } finally {
    f.close();
  }
});

test('an adopted session says that replies may be missing when the runtime could not bring all of them since its restart', async () => {
  const f = sessionFixture();
  try {
    const session = await takenOver(f);
    assert.equal((await f.sessions().get(session)).repliesIncomplete, undefined);
    const attach = f.runtime.attach.bind(f.runtime);
    f.runtime.attach = async (ref, operation) => ({ ...(await attach(ref, operation)), repliesIncomplete: true });
    f.runtime.restart('p1');
    await f.settle();
    assert.equal((await f.sessions().get(session)).repliesIncomplete, true);
  } finally {
    f.close();
  }
});

test('an adopted session waits for the agent that a restart of the runtime ended: the inputs of its turn fail as exited, and those that come meanwhile reach the agent that is back in order, once each', async () => {
  const f = sessionFixture();
  try {
    const session = await takenOver(f);
    await f.sessions().send(session, { id: 'i1', text: '第一条' });
    await f.settle();
    f.runtime.emit('p1', { type: 'request.opened', request: openRequest });
    await f.settle();
    await f.sessions().send(session, { id: 'i2', text: '第二条' });
    await f.settle();
    const bringBack = nothingRestored(f);
    const restored = f.runtime.restart('p1');
    await f.settle();
    await f.sessions().send(session, { id: 'i3', text: '第三条' });
    await f.settle();
    const state = await f.sessions().get(session);
    assert.deepEqual([state.status, state.queued, state.requests], ['starting', ['i2', 'i3'], []]);
    await tick(f);
    assert.deepEqual(
      f.runtime.typed.map(([process, input]) => [process, input.text]),
      [['p1', '第一条']],
    );
    bringBack();
    await tick(f);
    assert.deepEqual(new Set(f.runtime.attaches.slice(1)), new Set([restored]));
    assert.deepEqual(
      f.runtime.typed.map(([process, input]) => [process, input.text]),
      [
        ['p1', '第一条'],
        ['p2', '第二条\n\n第三条'],
      ],
    );
    endTurn(f, 'p2', '回复');
    await f.settle();
    const events = await f.events('run');
    assert.deepEqual(outcomes(events), [
      ['i1', 'failed: exited'],
      ['i2', 'ended with a reply'],
      ['i3', 'ended with a reply'],
    ]);
    assert.deepEqual(
      events.map((e) => e.type),
      ['turn.started', 'request.opened', 'request.closed', 'failed', 'turn.started', 'reply', 'turn.ended'],
    );
    await tick(f);
    assert.equal(f.runtime.typed.length, 2);
  } finally {
    f.close();
  }
});

test('an adopted session whose agent does not come back within 5 minutes after a restart of the runtime closes as when its agent exits', async () => {
  const f = sessionFixture();
  try {
    const session = await takenOver(f);
    nothingRestored(f);
    f.runtime.restart('p1');
    await f.settle();
    await f.sessions().send(session, { id: 'i1', text: '还在吗' });
    await f.settle();
    await tick(f, minutes(5) - 1);
    assert.equal((await f.sessions().get(session)).status, 'starting');
    await tick(f, 1);
    assert.equal((await f.sessions().get(session)).status, 'closed');
    assert.deepEqual((await f.events('run')).map(body), [
      { type: 'failed', inputs: ['i1'], reason: 'closed' },
      { type: 'closed', reason: 'exited' },
    ]);
    const attaches = f.runtime.attaches.length;
    await tick(f);
    assert.equal(f.runtime.attaches.length, attaches);
  } finally {
    f.close();
  }
});

test('the time that the machine or the control plane is away does not count for the wait of an adopted session, which goes on after either', async () => {
  const f = sessionFixture();
  try {
    const session = await takenOver(f);
    const bringBack = nothingRestored(f);
    f.runtime.restart('p1');
    await f.settle();
    await tick(f, minutes(4));
    f.sessions().unavailable('m', 'runtime_unreachable', 'Herdr 没有在运行');
    await tick(f, minutes(90));
    assert.equal((await f.sessions().get(session)).status, 'starting');
    await back(f);
    await tick(f, minutes(4));
    assert.equal((await f.sessions().get(session)).status, 'starting');
    // The control plane pauses its machines before it starts, until their clients connect again.
    await f.restart(
      () => (f.clock.now += minutes(90)),
      (made) => made.unavailable('m', 'machine_offline', '机器的客户端不在线'),
    );
    await f.settle();
    await back(f);
    await tick(f, minutes(4));
    assert.equal((await f.sessions().get(session)).status, 'starting');
    bringBack();
    await tick(f);
    assert.equal((await f.sessions().get(session)).status, 'idle');
    assert.deepEqual(await f.events('run'), []);
  } finally {
    f.close();
  }
});

test('the wait of an adopted session ends 5 minutes after the machine came back, also when the control plane restarts meanwhile', async () => {
  const f = sessionFixture();
  try {
    const session = await takenOver(f);
    nothingRestored(f);
    f.runtime.restart('p1');
    await f.settle();
    f.sessions().unavailable('m', 'machine_offline', '机器的客户端不在线');
    f.clock.now += minutes(90);
    await back(f);
    await tick(f, minutes(3));
    await f.restart();
    await f.settle();
    assert.equal((await f.sessions().get(session)).status, 'starting');
    await tick(f, minutes(2));
    assert.equal((await f.sessions().get(session)).status, 'closed');
  } finally {
    f.close();
  }
});

for (const code of ['start_failed', 'kind_unsupported'])
  test(`an adopted session closes at once when the runtime refuses with ${code} to take the restored agent over, as when another session took it over`, async () => {
    const f = sessionFixture();
    try {
      const session = await takenOver(f);
      f.runtime.attachFailures.push(notRestored(), notRestored(), coded(code, 'Agent 已被接管'));
      f.runtime.restart('p1');
      await f.settle();
      await f.sessions().send(session, { id: 'i1', text: '还在吗' });
      await f.settle();
      await tick(f);
      assert.equal((await f.sessions().get(session)).status, 'closed');
      assert.deepEqual((await f.events('run')).map(body), [
        { type: 'failed', inputs: ['i1'], reason: 'closed' },
        { type: 'closed', reason: 'exited' },
      ]);
      await tick(f);
      assert.equal(f.runtime.attaches.length, 4);
    } finally {
      f.close();
    }
  });

const lostAnswers: Record<string, [error: Error, paused?: string]> = {
  'as timed_out': [coded('timed_out', '没有收到回答')],
  'as machine_offline': [coded('machine_offline', '没有收到回答'), 'machine_offline'],
  // The client dialed again before the control plane noticed that the old connection was gone, so the machine is not away.
  'with a connection that another one replaced': [
    Object.assign(coded('machine_offline', '没有收到回答'), { superseded: true }),
  ],
};
for (const [lost, [error, paused]] of Object.entries(lostAnswers))
  test(`a takeover of a restored agent whose answer was lost ${lost} is confirmed under the same operation, also by a control plane that restarted, and what the agent did meanwhile is not lost`, async () => {
    const f = sessionFixture();
    try {
      const session = await takenOver(f);
      f.runtime.lostAttaches.push(error);
      f.runtime.restart('p1');
      await f.settle();
      assert.equal(f.sessions().pause('m')?.reason, paused);
      f.runtime.emit('p2', { type: 'turn.started' });
      f.runtime.emit('p2', { type: 'reply', text: '重启后的回复' });
      f.runtime.emit('p2', { type: 'turn.ended' });
      await f.restart();
      await f.settle();
      await back(f);
      await tick(f);
      assert.deepEqual(f.sessions().caller('m', 'p2').session, session);
      assert.deepEqual([f.runtime.attaches.length, f.runtime.detaches], [2, []]);
      const events = await f.events('run');
      assert.deepEqual(
        events.map((e) => (e.type === 'reply' ? e.text : e.type)),
        ['turn.started', '重启后的回复', 'turn.ended'],
      );
      await f.sessions().send(session, { id: 'i1', text: '接着做' });
      await f.settle();
      assert.deepEqual(
        f.runtime.typed.map(([process]) => process),
        ['p2'],
      );
    } finally {
      f.close();
    }
  });

for (const how of ['close', 'release'] as const)
  test(`an adopted session that waits for its agent after a restart of the runtime ends at once on ${how}, and leaves the agent alone`, async () => {
    const f = sessionFixture();
    try {
      const session = await takenOver(f);
      const bringBack = nothingRestored(f);
      f.runtime.restart('p1');
      await f.settle();
      await f.sessions().send(session, { id: 'i1', text: '还在吗' });
      await f.settle();
      await f.sessions().close(session, how);
      assert.equal((await f.sessions().get(session)).status, 'closed');
      assert.deepEqual((await f.events('run')).map(body), [
        { type: 'failed', inputs: ['i1'], reason: 'closed' },
        { type: 'closed', reason: how },
      ]);
      bringBack();
      const attaches = f.runtime.attaches.length;
      await tick(f);
      assert.deepEqual([f.runtime.attaches.length, f.runtime.closes, f.runtime.detaches], [attaches, [], []]);
    } finally {
      f.close();
    }
  });

for (const how of ['close', 'release'] as const)
  test(`an adopted session that ends on ${how} while nobody knows whether its restored agent was taken over lets go of the agent, also when the machine and the control plane are away meanwhile`, async () => {
    const f = sessionFixture();
    try {
      const session = await takenOver(f);
      f.runtime.lostAttaches.push(coded('timed_out', '没有收到回答'));
      f.runtime.restart('p1');
      await f.settle();
      await f.sessions().close(session, how);
      await f.settle();
      assert.deepEqual([f.runtime.detaches, f.runtime.closes], [['p2'], []]);

      const second = await takenOver(f);
      f.runtime.lostAttaches.push(coded('timed_out', '没有收到回答'));
      f.runtime.restart('p3');
      await f.settle();
      f.sessions().unavailable('m', 'machine_offline', '机器的客户端不在线');
      await f.sessions().close(second, how);
      assert.equal((await f.sessions().get(second)).status, 'closed');
      await f.restart(undefined, (made) => made.unavailable('m', 'machine_offline', '机器的客户端不在线'));
      await f.settle();
      assert.deepEqual(f.runtime.detaches, ['p2']);
      await back(f);
      await tick(f);
      assert.deepEqual([f.runtime.detaches, f.runtime.closes], [['p2', 'p4'], []]);
    } finally {
      f.close();
    }
  });

// What the runtime answers to method from now on is held back until the function that this returns is called. What it did stands.
function holdAnswers(f: Fixture, method: 'start' | 'attach' | 'deliver') {
  const call = f.runtime[method].bind(f.runtime) as (...params: unknown[]) => Promise<never>;
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  f.runtime[method] = async (...params: unknown[]) => {
    const answer = await call(...params);
    await released;
    return answer;
  };
  return release;
}
for (const how of ['close', 'release'] as const) {
  test(`an adopted session that is to end on ${how} while the answer to its takeover is on its way gives the agent nothing and lets go of it`, async () => {
    const f = sessionFixture();
    try {
      const session = await takenOver(f);
      const answer = holdAnswers(f, 'attach');
      f.runtime.restart('p1');
      await until(() => f.runtime.attaches.length === 2);
      await f.sessions().send(session, { id: 'i1', text: '接着做' });
      const closed = f.sessions().close(session, how);
      await assert.rejects(f.sessions().send(session, { id: 'i2', text: '再看看' }), { code: 'closed' });
      answer();
      await closed;
      await f.settle();
      assert.deepEqual(f.runtime.typed, []);
      assert.deepEqual([f.runtime.detaches, f.runtime.closes], [['p2'], []]);
      assert.deepEqual((await f.events('run')).map(body), [
        { type: 'failed', inputs: ['i1'], reason: 'closed' },
        { type: 'closed', reason: how },
      ]);
    } finally {
      f.close();
    }
  });
  test(`an adopted session that is to end on ${how} ends so although the control plane stops before the answer to its takeover`, async () => {
    const f = sessionFixture();
    try {
      const session = await takenOver(f);
      holdAnswers(f, 'attach');
      f.runtime.restart('p1');
      await until(() => f.runtime.attaches.length === 2);
      await f.sessions().send(session, { id: 'i1', text: '接着做' });
      void f.sessions().close(session, how);
      await f.restart();
      await f.settle();
      assert.deepEqual(f.runtime.typed, []);
      assert.deepEqual([f.runtime.detaches, f.runtime.closes], [['p2'], []]);
      assert.deepEqual((await f.events('run')).map(body), [
        { type: 'failed', inputs: ['i1'], reason: 'closed' },
        { type: 'closed', reason: how },
      ]);
    } finally {
      f.close();
    }
  });
}
test('an adopted session that is to end while its takeover is refused ends as asked, not as when its agent exits', async () => {
  const f = sessionFixture();
  try {
    const session = await takenOver(f);
    let refuse = () => {};
    f.runtime.attach = () =>
      new Promise((_resolve, reject) => (refuse = () => reject(coded('start_failed', 'Agent 已被接管'))));
    f.runtime.restart('p1');
    await new Promise((resolve) => setImmediate(resolve));
    const closed = f.sessions().close(session, 'release');
    refuse();
    await closed;
    await f.settle();
    assert.deepEqual((await f.events('run')).map(body), [{ type: 'closed', reason: 'release' }]);
  } finally {
    f.close();
  }
});
for (const stops of [false, true])
  test(`a session that is to close while its agent starts again gives the agent nothing and closes it${stops ? ', also when the control plane stops before the agent runs' : ''}`, async () => {
    const f = sessionFixture();
    try {
      const session = await opened(f);
      f.runtime.exit('p1');
      await f.settle();
      const answer = holdAnswers(f, 'start');
      await f.sessions().send(session, { id: 'i1', text: '接着做' });
      await until(() => f.runtime.starts.length === 2);
      const closed = f.sessions().close(session);
      if (stops) await f.restart();
      else {
        answer();
        await closed;
      }
      await f.settle();
      assert.deepEqual(f.runtime.typed, []);
      assert.deepEqual(f.runtime.closes, ['p2']);
      assert.deepEqual((await f.events('run')).map(body), [
        { type: 'failed', inputs: ['i1'], reason: 'closed' },
        { type: 'closed', reason: 'close' },
      ]);
    } finally {
      f.close();
    }
  });
test('a session that closes while the reconnection of its machine starts its agent again closes that agent, and gives it nothing', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    f.runtime.exit('p1');
    await f.settle();
    f.runtime.startFailures.push(coded('machine_offline', '没有收到回答'));
    await f.sessions().send(session, { id: 'i1', text: '接着做' });
    await f.settle();
    const answer = holdAnswers(f, 'start');
    f.sessions().reconnect('m', f.runtime.head(), () => {});
    await until(() => f.runtime.starts.length === 3);
    await f.sessions().close(session);
    answer();
    await f.settle();
    await tick(f);
    assert.deepEqual(f.runtime.typed, []);
    assert.deepEqual(f.runtime.closes, ['p2']);
    assert.deepEqual((await f.events('run')).map(body), [
      { type: 'failed', inputs: ['i1'], reason: 'closed' },
      { type: 'closed', reason: 'close' },
    ]);
  } finally {
    f.close();
  }
});
test('a session that is to close gives its agent no more of the inputs that wait behind the one on its way', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    const answer = holdAnswers(f, 'deliver');
    await f.sessions().send(session, { id: 'i1', text: '先做这个' });
    await until(() => f.runtime.typed.length === 1);
    await f.sessions().send(session, { id: 'i2', text: '再做这个' });
    const closed = f.sessions().close(session);
    answer();
    await closed;
    await f.settle();
    assert.deepEqual(
      f.runtime.typed.map(([, input]) => input.text),
      ['先做这个'],
    );
    assert.deepEqual(f.runtime.closes, ['p1']);
  } finally {
    f.close();
  }
});

test('an adopted session that is to be released when its agent exits ends as asked', async () => {
  const f = sessionFixture();
  try {
    const session = await takenOver(f);
    const answer = holdAnswers(f, 'deliver');
    await f.sessions().send(session, { id: 'i1', text: '接着做' });
    await until(() => f.runtime.typed.length === 1);
    const closed = f.sessions().close(session, 'release');
    f.runtime.exit('p1');
    answer();
    await closed;
    await f.settle();
    assert.deepEqual((await f.events('run')).map(body).slice(-2), [
      { type: 'failed', inputs: ['i1'], reason: 'exited' },
      { type: 'closed', reason: 'release' },
    ]);
  } finally {
    f.close();
  }
});
test('the inputs of a session that is to close while its agent cannot be started again fail as closed', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    f.runtime.exit('p1');
    await f.settle();
    let refuse = () => {};
    f.runtime.start = () => new Promise((_resolve, reject) => (refuse = () => reject(startFailed())));
    await f.sessions().send(session, { id: 'i1', text: '接着做' });
    await new Promise((resolve) => setImmediate(resolve));
    const closed = f.sessions().close(session);
    refuse();
    await closed;
    await f.settle();
    assert.deepEqual((await f.events('run')).map(body), [
      { type: 'failed', inputs: ['i1'], reason: 'closed' },
      { type: 'closed', reason: 'close' },
    ]);
  } finally {
    f.close();
  }
});
test('a session that is to close while its agent cannot go on with its conversation starts none on a new one', async () => {
  const f = sessionFixture();
  try {
    const { session } = await f.sessions().open(resuming('conv-a'));
    f.runtime.exit('p1');
    await f.settle();
    let refuse = () => {};
    const operations: string[] = [];
    f.runtime.start = async (_spec, operation) => {
      operations.push(operation);
      if (operations.length > 1) throw startFailed();
      return new Promise((_resolve, reject) => (refuse = () => reject(startFailed())));
    };
    await f.sessions().send(session, { id: 'i1', text: '接着做' });
    await until(() => operations.length === 1);
    const closed = f.sessions().close(session);
    refuse();
    await closed;
    await f.settle();
    assert.equal(operations.length, 1);
  } finally {
    f.close();
  }
});
for (const when of ['before', 'while'] as const)
  test(`a session that is to close ${when} its machine reconnects does not give the agent the inputs that may not have reached it`, async () => {
    const f = sessionFixture();
    try {
      const session = await opened(f);
      const lost = coded('machine_offline', '没有收到回答');
      f.runtime.deliverAnswers.push({ delivered: false, reason: 'uncertain' }, lost);
      await f.sessions().send(session, { id: 'i1', text: '先做这个' });
      await f.settle();
      await f.sessions().send(session, { id: 'i2', text: '再做这个' });
      await f.settle();
      f.runtime.closeFailures.push(offline());
      let closed: Promise<void> | undefined;
      if (when === 'before') closed = f.sessions().close(session);
      const ask = f.runtime.deliver.bind(f.runtime);
      f.runtime.deliver = (process, input) => {
        closed ??= f.sessions().close(session);
        return ask(process, input);
      };
      let ready = false;
      f.sessions().reconnect('m', f.runtime.head(), () => (ready = true));
      await until(() => ready);
      f.fireTimers();
      await closed;
      await tick(f);
      assert.deepEqual(f.runtime.typed, []);
      assert.deepEqual(f.runtime.closes, ['p1', 'p1']);
      assert.deepEqual((await f.events('run')).map(body), [
        { type: 'failed', inputs: ['i1', 'i2'], reason: 'closed' },
        { type: 'closed', reason: 'close' },
      ]);
    } finally {
      f.close();
    }
  });

test('an adopted session gives up the wait for its agent while nobody knows whether it was taken over, and lets go of the agent', async () => {
  const f = sessionFixture();
  try {
    const session = await takenOver(f);
    f.runtime.lostAttaches.push(coded('timed_out', '没有收到回答'));
    f.runtime.restart('p1');
    await f.settle();
    await tick(f, minutes(5));
    assert.equal((await f.sessions().get(session)).status, 'closed');
    await f.settle();
    assert.deepEqual(f.runtime.detaches, ['p2']);
  } finally {
    f.close();
  }
});

test('an adopted session that waits for its agent after a restart of the runtime takes back inputs, takes a report and an interrupt, and refuses what an adopted session refuses', async () => {
  const f = sessionFixture();
  try {
    const session = await takenOver(f);
    const bringBack = nothingRestored(f);
    f.runtime.restart('p1');
    await f.settle();
    await f.sessions().send(session, { id: 'i1', text: '第一条' });
    await f.sessions().send(session, { id: 'i2', text: '第二条' });
    await f.settle();
    assert.deepEqual(await f.sessions().withdraw(session, ['i1']), ['i1']);
    await f.sessions().interrupt(session);
    await f.sessions().end(session, { achieved: true, summary: '做完了' });
    await assert.rejects(f.sessions().answer(session, { id: 'r1' }, { choice: 'allow' } as never), {
      code: 'request_not_found',
    });
    await assert.rejects(f.sessions().renew(session), { code: 'invalid_params' });
    await assert.rejects(f.sessions().configure(session, { idleExitAfter: hours(2) }), { code: 'invalid_params' });
    const started = { machine: 'm', start: { kind: 'claude' as const, cwd: '/w/run', title: '修复登录' } };
    await assert.rejects(f.sessions().configure(session, { agent: started }), { code: 'invalid_params' });
    bringBack();
    await tick(f);
    assert.deepEqual(
      f.runtime.typed.map(([process, input]) => [process, input.text]),
      [['p2', '第二条']],
    );
    assert.deepEqual([f.runtime.interrupts, f.runtime.starts], [[], []]);
  } finally {
    f.close();
  }
});

test('an adopted session follows its agent through several restarts of the runtime, also one that comes before it knows that it has the agent back', async () => {
  const f = sessionFixture();
  try {
    const session = await takenOver(f);
    const first = f.runtime.restart('p1');
    await f.settle();
    f.runtime.lostAttaches.push(coded('timed_out', '没有收到回答'));
    const second = f.runtime.restart('p2');
    await f.settle();
    const third = f.runtime.restart('p3');
    await f.settle();
    assert.equal((await f.sessions().get(session)).status, 'starting');
    await tick(f);
    assert.equal((await f.sessions().get(session)).status, 'idle');
    assert.deepEqual(f.runtime.attaches, ['pane-7', first, second, third]);
    assert.equal(f.sessions().caller('m', 'p4').session, session);
    assert.deepEqual(await f.events('run'), []);
    // It is an adopted session as before: it ends when its agent exits.
    f.runtime.exit('p4');
    await f.settle();
    assert.deepEqual((await f.events('run')).map(body), [{ type: 'closed', reason: 'exited' }]);
  } finally {
    f.close();
  }
});

test('an input that may have reached the agent before the runtime restarted fails as exited and is not typed into the agent that is back', async () => {
  const f = sessionFixture();
  try {
    const session = await takenOver(f);
    const bringBack = nothingRestored(f);
    f.runtime.deliverAnswers.push({ delivered: false, reason: 'uncertain' });
    await f.sessions().send(session, { id: 'i1', text: '第一条' });
    await f.settle();
    f.runtime.restart('p1');
    await f.settle();
    assert.deepEqual(outcomes(await f.events('run')), [['i1', 'failed: exited']]);
    bringBack();
    await f.sessions().send(session, { id: 'i2', text: '第二条' });
    await f.settle();
    await tick(f);
    assert.deepEqual(
      f.runtime.typed.map(([process, input]) => [process, input.text]),
      [['p2', '第二条']],
    );
  } finally {
    f.close();
  }
});

test('the owner hears of the wait of an adopted session for its agent only when an input waited for 30 seconds', async () => {
  const f = sessionFixture();
  try {
    const session = await takenOver(f);
    const bringBack = nothingRestored(f);
    f.runtime.restart('p1');
    await f.settle();
    await tick(f, minutes(2));
    assert.deepEqual(f.sessions().machineWaits(), []);
    await f.sessions().send(session, { id: 'i1', text: '还在吗' });
    await f.settle();
    const since = f.clock.now;
    await tick(f, 29999);
    assert.deepEqual(f.sessions().machineWaits(), []);
    await tick(f, 1);
    assert.deepEqual(
      f
        .sessions()
        .machineWaits()
        .map((wait) => [wait.reason, wait.since, wait.sessions.map((s) => s.session)]),
      [['delivery_failed', since, [session]]],
    );
    assert.deepEqual(await f.events('run'), []);
    bringBack();
    await tick(f);
    assert.deepEqual(f.sessions().machineWaits(), []);
  } finally {
    f.close();
  }
});

test('the tool calls of the agent reach the consumers with their call ids, and the state lists the consumers that the inputs without an outcome name', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    await f.sessions().send(session, { id: 'i1', text: '跑一下测试' }, { replyTo: { external: 'asker' } });
    await f.settle();
    f.runtime.emit('p1', { type: 'tool', call: 'c1', phase: 'start', name: 'Bash', title: 'npm test' });
    f.runtime.emit('p1', { type: 'tool', call: 'c1', phase: 'end', name: 'Bash', failed: true });
    await f.settle();
    // The agent waits on a request: the inputs after it wait too, and have no outcome yet.
    f.runtime.emit('p1', { type: 'request.opened', request: openRequest });
    await f.settle();
    await f.sessions().send(session, { id: 'i2', text: '再看看' }, { replyTo: { external: 'other' } });
    await f.sessions().send(session, { id: 'i3', text: '通知' });
    await f.settle();
    assert.deepEqual((await f.sessions().get(session)).replyTo, {
      i1: { external: 'asker' },
      i2: { external: 'other' },
    });
    assert.deepEqual((await f.events('run')).filter((e) => e.type === 'tool').map(body), [
      {
        type: 'tool',
        turnId: 'turn-1',
        deliveries: [f.runtime.turnInput('p1')],
        call: 'c1',
        phase: 'start',
        name: 'Bash',
        title: 'npm test',
      },
      {
        type: 'tool',
        turnId: 'turn-1',
        deliveries: [f.runtime.turnInput('p1')],
        call: 'c1',
        phase: 'end',
        name: 'Bash',
        failed: true,
      },
    ]);
    // The turn ends before the agent takes the inputs that wait.
    endTurn(f, 'p1', '测试没过');
    await f.settle();
    assert.deepEqual((await f.sessions().get(session)).replyTo, { i2: { external: 'other' } });
  } finally {
    f.close();
  }
});

// Sessions that subscribe to other sessions, and brief consumers (see Sessions.subscribe and handoffText).

test('a session that subscribes to another gets the events of the types it asked for as its inputs, its reports and its end among them, until it unsubscribes or either session closes', async () => {
  const f = await consumerFixture();
  try {
    const { session: other } = await f.sessions().open({ ...consumerSpec, title: '另一个' });
    const types: SessionEventType[] = ['turn.ended', 'ended', 'failed', 'stuck', 'closed'];
    await f.sessions().subscribe(f.source, { session: f.consumer }, types);
    await f.sessions().subscribe(f.source, { session: other }, types);
    assert.deepEqual(
      (await f.sessions().get(f.source)).consumers.map((c) => c.consumer),
      [{ external: 'run' }, { session: f.consumer }, { session: other }],
    );
    await f.sessions().unsubscribe(f.source, { session: other });
    await f.sessions().send(f.source, { id: 'i1', text: '写周报' });
    await f.settle();
    await f.sessions().end(f.source, { achieved: true, summary: '周报写好了' });
    endTurn(f, 'p1', '周报在 docs/weekly.md');
    await f.settle();
    await f.sessions().end(f.source, { achieved: false, summary: '没有写权限' });
    await f.sessions().close(f.source);
    assert.equal(
      (await f.handed()).join('\n\n'),
      [
        fact(f.source, '报告了结果：已完成。周报写好了'),
        fact(f.source, '最终回复：\n周报在 docs/weekly.md'),
        fact(f.source, '报告了结果：已放弃。没有写权限'),
        fact(f.source, '已经结束。'),
      ].join('\n\n'),
    );
    assert.equal(f.runtime.typed.filter(([process]) => process === 'p3').length, 0);

    // A subscription ends when the consumer session closes.
    const { session: later } = await f.sessions().open({ ...spec, title: '后来的' });
    await f.sessions().subscribe(later, { session: f.consumer }, types);
    await f.sessions().close(f.consumer);
    assert.deepEqual((await f.sessions().get(later)).consumers, []);
  } finally {
    f.close();
  }
});

test('a consumer session gets an event once when it is both the consumer of an input and a subscriber', async () => {
  const f = await consumerFixture();
  try {
    await f.sessions().subscribe(f.source, { session: f.consumer }, ['reply', 'turn.ended', 'failed']);
    await toConsumer(f, '看一下');
    await f.settle();
    endTurn(f, 'p1', '原因是缓存过期');
    await f.settle();
    await f.sessions().send(f.source, { id: 'i2', text: '再看一下' }, { replyTo: { session: f.consumer } });
    await f.settle();
    f.runtime.exit('p1');
    assert.equal(
      (await f.handed()).join('\n\n'),
      [
        fact(f.source, '最终回复：\n原因是缓存过期'),
        fact(f.source, '没能处理交给它的输入：Agent 在这一轮中途退出了。'),
      ].join('\n\n'),
    );
  } finally {
    f.close();
  }
});

test('what a brief consumer is handed names the source session by its id alone and carries none of its content: no title, reply, request, summary or start failure', async () => {
  const f = await consumerFixture();
  try {
    const brief = { session: f.consumer, brief: true };
    await f.sessions().subscribe(f.source, brief, ['reply', 'request.opened', 'ended', 'closed']);
    await f.sessions().send(f.source, { id: 'i1', text: '看一下' }, { replyTo: brief });
    await f.settle();
    f.runtime.emit('p1', { type: 'request.opened', request: question });
    f.runtime.emit('p1', { type: 'request.closed', request: 'q2', how: 'withdrawn' });
    endTurn(f, 'p1', '原因是缓存过期');
    await f.settle();
    await f.sessions().send(f.source, { id: 'i2', text: '再看看' }, { replyTo: brief });
    await f.settle();
    endTurn(f, 'p1');
    await f.settle();
    await f.sessions().end(f.source, { achieved: true, summary: '原因找到了' });
    await f.sessions().close(f.source);
    const said = (words: string) => `[Bridge] 会话（ID ${f.source}）${words}`;
    assert.equal(
      (await f.handed()).join('\n\n'),
      [
        said('在等一个提问的回答。'),
        said('最终回复。'),
        said('这一轮没有最终回复。'),
        said('报告了结果：已完成。'),
        said('已经结束。'),
      ].join('\n\n'),
    );
  } finally {
    f.close();
  }
});

// Up to ad87d5b an input could continue others of its session: its consumer, the inputs that it continued and the turns that background work
// continued were written down. A database of such a release, older still for events that could be told again, or with the column of where
// hand-offs came from that a later one had, opens with its open input as it was, which reaches its consumer when its turn ends.
test('a database that the session layer wrote when an input could continue others of its session goes on as it was', async () => {
  const f = await consumerFixture();
  try {
    await f.sessions().send(f.source, { id: 'i0', text: '先做这个' }, { replyTo: { external: 'T' } });
    await f.settle();
    await f.restart(() => {
      const db = new DatabaseSync(f.database);
      db.exec('alter table session_events drop column retells');
      for (const table of ['session_inputs', 'session_replies', 'session_subscriber_sessions'])
        db.exec(`alter table ${table} add column continues text`);
      db.exec(`update session_inputs set continues = '["x0"]' where id = 'i0'`);
      db.exec(`create table session_turns(
        session text not null, process text not null, turn text not null, inputs text not null,
        primary key(session, process, turn))`);
      db.prepare('insert into session_turns values(?, ?, ?, ?)').run(f.source, 'p1', 't0', '["i0"]');
      db.exec('alter table session_inputs add column handoff text');
      db.close();
    });
    endTurn(f, 'p1', '先做好了');
    await f.settle();
    await toConsumer(f, '看一下');
    await f.sessions().send(f.source, { id: 'i2', text: '也看一下' }, { replyTo: { external: 'T' } });
    await f.settle();
    endTurn(f, 'p1', '好了');
    assert.deepEqual(await f.handed(), [fact(f.source, '最终回复：\n好了')]);
    assert.deepEqual(
      (await f.events('T')).map((e) => [e.type, e.for]),
      [
        ['turn.ended', ['i0']],
        ['turn.ended', ['i2']],
      ],
    );
  } finally {
    f.close();
  }
});

// Up to ad87d5b a consumer could follow every reply of another session: an external consumer marked to have them relayed, and a consumer
// session that subscribed to reply. Each follows the ends of the turns now, which carry the final replies.
test('a database from when a consumer followed every reply of another session has it follow the ends of its turns, which carry the final replies', async () => {
  const f = await consumerFixture();
  try {
    await f.restart(() => {
      const db = new DatabaseSync(f.database);
      db.exec('alter table session_subscriptions add column relay_replies integer not null default 0');
      db.prepare(
        `insert into session_subscriptions(session, consumer, types, from_seq, relay_replies) values(?, 'follower', '["failed"]', 0, 1)`,
      ).run(f.source);
      db.prepare(
        `insert into session_subscriber_sessions(session, consumer, types) values(?, ?, '["reply","failed"]')`,
      ).run(f.source, f.consumer);
      db.close();
    });
    await f.sessions().send(f.source, { id: 'i1', text: '看一下' });
    await f.settle();
    f.runtime.emit('p1', { type: 'reply', phase: 'progress', text: '在看' });
    endTurn(f, 'p1', '好了');
    await f.settle();
    assert.deepEqual(await f.handed(), [fact(f.source, '最终回复：\n好了')]);
    assert.deepEqual(
      (await f.events('follower')).map((e) => e.type),
      ['turn.ended'],
    );
  } finally {
    f.close();
  }
});

test('a database from when only some inputs went into the running turn loses that column, and its waiting inputs reach the working agent', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    f.runtime.emit('p1', { type: 'turn.started' });
    await f.settle();
    await f.restart(() => {
      const db = new DatabaseSync(f.database);
      const columns = db.prepare('pragma table_info(session_inputs)').all();
      if (!columns.some((row) => row.name === 'into_running_turn'))
        db.exec('alter table session_inputs add column into_running_turn integer not null default 0');
      db.prepare(
        "insert into session_inputs(session, id, text, state, into_running_turn, at) values(?, 'old', '排着的', 'queued', 0, 1)",
      ).run(session);
      db.close();
    });
    await f.sessions().tick();
    await f.settle();
    const db = new DatabaseSync(f.database);
    const columns = db.prepare('pragma table_info(session_inputs)').all();
    db.close();
    assert.ok(!columns.some((row) => row.name === 'into_running_turn'));
    assert.deepEqual(
      f.runtime.typed.map(([, input]) => input.text),
      ['排着的'],
    );
  } finally {
    f.close();
  }
});

// A session that gives its agent a new context (see Sessions.renew), and one that another plugin takes over (see label and forget).

// The texts that reached the agents, as [process, text].
const typedTexts = (f: Fixture) => f.runtime.typed.map(([process, input]) => [process, input.text]);

test('a renew without a handoff replaces the agent at the next turn boundary with one on a new conversation: at once when it is idle or suspended, after the turn under way when it works and across a restart, and what came meanwhile goes to the new one; the session, its inbox and its consumers stay', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    f.runtime.emit('p1', { type: 'resume', resume: 'conv-1' });
    await f.settle();

    // Idle: the agent is replaced at once, and the next input starts one on a new conversation.
    await f.sessions().renew(session);
    await f.settle();
    assert.deepEqual(f.runtime.closes, ['p1']);
    await f.sessions().send(session, { id: 'i1', text: '第一条' });
    await f.settle();
    f.runtime.emit('p2', { type: 'resume', resume: 'conv-2' });
    endTurn(f, 'p2', '一');
    await f.settle();

    // Working: the turn ends on the agent it began on; what came meanwhile, also an input meant for the running turn, goes to the new agent.
    await f.sessions().send(session, { id: 'i2', text: '第二条' });
    await f.settle();
    await f.sessions().renew(session);
    await f.sessions().send(session, { id: 'i3', text: '第三条' });
    await f.sessions().send(session, { id: 'i4', text: '第四条' });
    await f.settle();
    await f.restart();
    await f.settle();
    assert.deepEqual(f.runtime.closes, ['p1']);
    endTurn(f, 'p2', '二');
    await f.settle();
    assert.deepEqual(f.runtime.closes, ['p1', 'p2']);
    f.runtime.emit('p3', { type: 'resume', resume: 'conv-3' });
    endTurn(f, 'p3', '三和四');
    await f.settle();

    // Suspended: the next start is on a new conversation as well.
    f.runtime.exit('p3');
    await f.settle();
    await f.sessions().renew(session);
    await f.sessions().send(session, { id: 'i5', text: '第五条' });
    await f.settle();
    endTurn(f, 'p4');
    await f.settle();

    assert.deepEqual(
      f.runtime.starts.map((s) => s.resume),
      [undefined, undefined, undefined, undefined],
    );
    assert.deepEqual(typedTexts(f), [
      ['p2', '第一条'],
      ['p2', '第二条'],
      ['p3', '第三条\n\n第四条'],
      ['p4', '第五条'],
    ]);
    const events = await f.events('run');
    assert.deepEqual(outcomes(events), [
      ['i1', 'ended with a reply'],
      ['i2', 'ended with a reply'],
      ['i3', 'ended with a reply'],
      ['i4', 'ended with a reply'],
      ['i5', 'ended'],
    ]);
    assert.equal(
      events.some((e) => e.type === 'suspended' || e.type === 'closed'),
      false,
    );
    assert.equal((await f.sessions().get(session)).status, 'idle');
  } finally {
    f.close();
  }
});

test('a renew with a handoff gives the handoff to the agent ahead of what waits, in a turn of its own, and carries what the agent replied to it into the new agent as its first input; a suspended agent starts again on its conversation for the handoff', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    f.runtime.emit('p1', { type: 'resume', resume: 'conv-1' });
    await f.sessions().send(session, { id: 'i1', text: '第一条' });
    await f.settle();

    // Asked while the agent works: the input sent before goes into the running turn, the handoff waits for that turn to end and then
    // goes alone, and the input sent after it waits for the new agent.
    await f.sessions().send(session, { id: 'i2', text: '第二条' });
    await f.settle();
    await f.sessions().renew(session, { handoff: { id: 'h1', text: '写交接' } });
    await f.sessions().send(session, { id: 'i3', text: '第三条' });
    await f.settle();
    assert.equal(f.runtime.lastInput('p1')?.text, '第二条');
    endTurn(f, 'p1', '一');
    await f.settle();
    assert.equal(f.runtime.lastInput('p1')?.text, '写交接');
    f.runtime.emit('p1', { type: 'reply', phase: 'final', text: '还没收尾：周报' });
    endTurn(f, 'p1', '答应了所有者明天发布');
    await f.settle();
    assert.deepEqual(f.runtime.closes, ['p1']);
    const carried = `[Bridge] 会话「修复登录」（ID ${session}）换了一个新的上下文。上一个上下文交接时说：\n答应了所有者明天发布`;
    assert.equal(f.runtime.lastInput('p2')?.text, [carried, '第三条'].join('\n\n'));
    f.runtime.emit('p2', { type: 'resume', resume: 'conv-2' });
    endTurn(f, 'p2', '好的');
    await f.settle();

    // Suspended: the agent starts again on its conversation for the handoff; a handoff turn without a reply carries nothing.
    f.runtime.exit('p2');
    await f.settle();
    await f.sessions().renew(session, { handoff: { id: 'h2', text: '再写交接' } });
    await f.settle();
    assert.equal(f.runtime.lastInput('p3')?.text, '再写交接');
    endTurn(f, 'p3');
    await f.settle();
    assert.deepEqual(f.runtime.closes, ['p1', 'p3']);
    await f.sessions().send(session, { id: 'i4', text: '第四条' });
    await f.settle();
    assert.equal(f.runtime.lastInput('p4')?.text, '第四条');

    assert.deepEqual(
      f.runtime.starts.map((s) => s.resume),
      [undefined, undefined, 'conv-2', undefined],
    );
    assert.deepEqual(outcomes(await f.events('run')), [
      ['i1', 'ended with a reply'],
      ['i2', 'ended with a reply'],
      ['h1', 'ended with a reply'],
      ['renewed:h1', 'ended with a reply'],
      ['i3', 'ended with a reply'],
      ['h2', 'ended'],
    ]);
  } finally {
    f.close();
  }
});

// A continuation of the agent can start a moment before the session reads it, so that the handoff goes in while it runs. The report of the
// background work is no answer to the handoff, so a renew whose handoff the continuation settles carries nothing.
test('a renew whose handoff a continuation settles carries nothing into the new agent, and finishes all the same', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    await f.sessions().send(session, { id: 'i1', text: '第一条' });
    await f.settle();
    endTurn(f, 'p1', '一');
    await f.settle();
    const parent = f.runtime.log.findLast((e) => e.type === 'turn.ended')!.turnId!;
    f.runtime.emit('p1', { type: 'turn.started', continuesTurnId: parent });
    await f.sessions().renew(session, { handoff: { id: 'h1', text: '写交接' } });
    await f.settle();
    assert.equal(f.runtime.lastInput('p1')?.text, '写交接');
    endTurn(f, 'p1', '后台任务跑完了');
    await f.settle();
    assert.deepEqual(f.runtime.closes, ['p1']);
    await f.sessions().send(session, { id: 'i2', text: '第二条' });
    await f.settle();
    assert.equal(f.runtime.lastInput('p2')?.text, '第二条');
    const events = await f.events('run');
    assert.deepEqual(
      events.flatMap((e) => (e.type === 'renewed' ? [e.carried] : [])),
      [false],
    );
  } finally {
    f.close();
  }
});

test('a renew without a handoff while one with a handoff waits replaces the agent at once: the handoff fails as exited, under way or still waiting, and nothing is carried', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);

    // The handoff turn is under way.
    await f.sessions().renew(session, { handoff: { id: 'h1', text: '写交接' } });
    await f.settle();
    f.runtime.emit('p1', { type: 'reply', phase: 'final', text: '写了一半' });
    await f.sessions().send(session, { id: 'i1', text: '第一条' });
    await f.sessions().renew(session);
    await f.settle();
    assert.deepEqual(f.runtime.closes, ['p1']);
    assert.equal(f.runtime.lastInput('p2')?.text, '第一条');
    endTurn(f, 'p2');
    await f.settle();

    // The handoff still waits behind a turn.
    await f.sessions().send(session, { id: 'i2', text: '第二条' });
    await f.settle();
    await f.sessions().renew(session, { handoff: { id: 'h2', text: '写交接' } });
    await f.sessions().renew(session);
    await f.settle();
    assert.deepEqual(f.runtime.closes, ['p1', 'p2']);

    assert.deepEqual(
      typedTexts(f).map(([, text]) => text),
      ['写交接', '第一条', '第二条'],
    );
    assert.deepEqual(outcomes(await f.events('run')), [
      ['h1', 'failed: exited'],
      ['i1', 'ended'],
      ['i2', 'failed: exited'],
      ['h2', 'failed: exited'],
    ]);
  } finally {
    f.close();
  }
});

test('a renew always finishes and says so: a handoff that is not delivered, whose start fails, whose agent exits or that is withdrawn replaces the agent at once with nothing carried, and the next renew works', async () => {
  const handoff = { id: 'h1', text: '写交接' };
  const cases: [string, (f: Fixture, session: string) => Promise<void>][] = [
    [
      'not delivered',
      async (f, session) => {
        f.runtime.deliverAnswers.push(coded('timed_out', '不确定 Agent 有没有收到'));
        assert.equal(await f.sessions().renew(session, { handoff }), true);
      },
    ],
    [
      'its start fails',
      async (f, session) => {
        f.runtime.exit('p1');
        await f.settle();
        f.runtime.startFailures.push(startFailed(), startFailed());
        assert.equal(await f.sessions().renew(session, { handoff }), true);
      },
    ],
    [
      'its agent exits',
      async (f, session) => {
        assert.equal(await f.sessions().renew(session, { handoff }), true);
        await f.settle();
        f.runtime.emit('p1', { type: 'reply', phase: 'final', text: '写了一半' });
        f.runtime.exit('p1');
      },
    ],
    [
      'withdrawn',
      async (f, session) => {
        await f.sessions().send(session, { id: 'i0', text: '先做这个' });
        await f.settle();
        assert.equal(await f.sessions().renew(session, { handoff }), true);
        assert.deepEqual(await f.sessions().withdraw(session, ['h1']), ['h1']);
      },
    ],
  ];
  for (const [what, fails] of cases) {
    const f = sessionFixture();
    try {
      const session = await opened(f);
      f.runtime.emit('p1', { type: 'resume', resume: 'conv-1' });
      await f.settle();
      await fails(f, session);
      await f.settle();
      const startsBefore = f.runtime.starts.length;

      // The next day's renew: its handoff goes to an agent on a new conversation, and what it replies goes to the one after.
      assert.equal(await f.sessions().renew(session, { handoff: { id: 'h1', text: '又写交接' } }), false, what);
      assert.equal(await f.sessions().renew(session, { handoff: { id: 'h2', text: '再写交接' } }), true, what);
      await f.settle();
      const [handingOver] = f.runtime.typed.find(([, input]) => input.text === '再写交接')!;
      await f.sessions().send(session, { id: 'i9', text: '第九条' });
      endTurn(f, handingOver, '交接好了');
      await f.settle();
      const [, latest] = f.runtime.typed.at(-1)!;
      const carried = `[Bridge] 会话「修复登录」（ID ${session}）换了一个新的上下文。上一个上下文交接时说：\n交接好了`;
      assert.equal(latest.text, [carried, '第九条'].join('\n\n'), what);
      assert.deepEqual(
        f.runtime.starts.slice(startsBefore).map((s) => s.resume),
        [undefined, undefined],
        what,
      );
      const renewed = (await f.events('run')).filter((e) => e.type === 'renewed').map(body);
      assert.deepEqual(
        renewed,
        [
          { type: 'renewed', carried: false },
          { type: 'renewed', carried: true },
        ],
        what,
      );
    } finally {
      f.close();
    }
  }
});

test('a session with startRetryAfter keeps what waits when its agent cannot be started again, says so once, and starts it again after that long or at the next input: the new agent of a renew gets what was carried and everything that waited, in order', async () => {
  const f = sessionFixture();
  try {
    const minutes = (n: number) => n * 60000;
    const { session } = await f
      .sessions()
      .open(
        { ...spec, startRetryAfter: minutes(10) },
        { consumers: [{ consumer: { external: 'run' }, types: allTypes }] },
      );
    const { session: helper } = await f.sessions().open(consumerSpec);
    await f.sessions().send(session, { id: 'i1', text: '第一条' });
    await f.settle();
    await f.sessions().renew(session, { handoff: { id: 'h1', text: '写交接' } });
    await f.sessions().send(session, { id: 'i2', text: '第二条' });
    endTurn(f, 'p1', '一');
    await f.settle();

    // The agent after the renew cannot start: what was carried and what waits stay, and the session says once that they wait.
    f.runtime.startFailures.push(startFailed());
    endTurn(f, 'p1', '还没收尾：周报');
    await f.settle();
    assert.deepEqual((await f.sessions().get(session)).stuck, 'start_failed');
    // A new input tries again at once, and the consumer that it names hears what it waits on.
    f.runtime.startFailures.push(startFailed());
    await f.sessions().send(session, { id: 'i3', text: '第三条' }, { replyTo: { session: helper } });
    await f.settle();
    const startsSoFar = f.runtime.starts.length;
    f.clock.now += minutes(10) - 1;
    await f.sessions().tick();
    await f.settle();
    assert.equal(f.runtime.starts.length, startsSoFar);
    f.clock.now += 1;
    await f.sessions().tick();
    await f.settle();

    const carried = `[Bridge] 会话「修复登录」（ID ${session}）换了一个新的上下文。上一个上下文交接时说：\n还没收尾：周报`;
    assert.deepEqual(typedTexts(f).slice(-1), [['p3', [carried, '第二条', '第三条'].join('\n\n')]]);
    // The session's start, the helper's, and the two that failed: the one after the renew and the one at the new input.
    assert.equal(startsSoFar, 4);
    const events = await f.events('run');
    assert.deepEqual(events.filter((e) => e.type === 'stuck').map(body), [{ type: 'stuck', reason: 'start_failed' }]);
    assert.deepEqual(outcomes(events), [
      ['i1', 'ended with a reply'],
      ['h1', 'ended with a reply'],
    ]);
    assert.equal((await f.sessions().get(session)).status, 'working');
    assert.deepEqual(
      f.runtime.typed.filter(([process]) => process === 'p2').map(([, input]) => input.text),
      [`[Bridge] 会话「修复登录」（ID ${session}）的 Agent 没能启动，交给它的输入在等它下一次启动。`],
    );
  } finally {
    f.close();
  }
});

test('with startRetryAfter, a renew whose handoff needs a start that fails is not finished until a start succeeds, and a renew without a handoff finishes it at once', async () => {
  const f = sessionFixture();
  try {
    const minutes = (n: number) => n * 60000;
    const { session } = await f
      .sessions()
      .open(
        { ...spec, startRetryAfter: minutes(10) },
        { consumers: [{ consumer: { external: 'run' }, types: allTypes }] },
      );
    f.runtime.emit('p1', { type: 'resume', resume: 'conv-1' });
    f.runtime.exit('p1');
    await f.settle();
    // The handoff goes to the agent on its conversation, which starts neither on it nor on a new one, at the renew and at the next try.
    f.runtime.startFailures.push(startFailed(), startFailed(), startFailed(), startFailed());
    await f.sessions().renew(session, { handoff: { id: 'h1', text: '写交接' } });
    await f.settle();
    f.clock.now += minutes(10);
    await f.sessions().tick();
    await f.settle();
    const renewed = async () => (await f.events('run')).filter((e) => e.type === 'renewed').map(body);
    assert.deepEqual(
      f.runtime.starts.map((start) => start.resume),
      [undefined, 'conv-1', undefined, 'conv-1', undefined],
    );
    assert.deepEqual(await renewed(), []);
    assert.deepEqual((await f.sessions().get(session)).queued, ['h1']);

    await f.sessions().renew(session);
    await f.settle();
    assert.deepEqual(await renewed(), [{ type: 'renewed', carried: false }]);
    assert.deepEqual(outcomes(await f.events('run')), [['h1', 'failed: exited']]);
  } finally {
    f.close();
  }
});

test('a renew resolves to whether it started or moved on a renew: a handoff whose id the session had before changes nothing, and a renew without a handoff while one with a handoff waits moves it on', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    await f.sessions().send(session, { id: 'i1', text: '第一条' });
    await f.settle();
    assert.equal(await f.sessions().renew(session, { handoff: { id: 'h1', text: '写交接' } }), true);
    assert.equal(await f.sessions().renew(session, { handoff: { id: 'h1', text: '写交接' } }), false);
    assert.equal(await f.sessions().renew(session), true);
    await f.settle();
    assert.equal(await f.sessions().renew(session, { handoff: { id: 'i1', text: '写交接' } }), false);
    assert.equal(await f.sessions().renew(session), true);
    await f.settle();
    assert.deepEqual((await f.events('run')).filter((e) => e.type === 'renewed').map(body), [
      { type: 'renewed', carried: false },
      { type: 'renewed', carried: false },
    ]);
  } finally {
    f.close();
  }
});

test('a renew is refused for an adopted session, a closed one, one that is not there, a handoff without id or text, and a handoff while a renew waits; a handoff asked again changes nothing, and a replacement that meets an offline machine is tried again by a tick', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    await assert.rejects(f.sessions().renew('no-such'), { code: 'session_not_found' });
    await assert.rejects(f.sessions().renew(session, { handoff: { id: '', text: 'x' } }), { code: 'invalid_params' });
    await f.sessions().send(session, { id: 'i1', text: '第一条' });
    await f.settle();
    await f.sessions().renew(session, { handoff: { id: 'h1', text: '写交接' } });
    await f.sessions().renew(session, { handoff: { id: 'h1', text: '写交接' } });
    await assert.rejects(f.sessions().renew(session, { handoff: { id: 'h2', text: '写交接' } }), {
      code: 'invalid_params',
    });
    assert.deepEqual((await f.sessions().get(session)).queued, ['h1']);

    // The close that replaces the agent meets an offline machine; the next tick closes it.
    endTurn(f, 'p1');
    await f.settle();
    f.runtime.closeFailures.push(offline());
    endTurn(f, 'p1', '交接');
    await f.settle();
    assert.deepEqual(f.runtime.closes, ['p1']);
    await back(f);
    await f.sessions().tick();
    await f.settle();
    assert.deepEqual(f.runtime.closes, ['p1', 'p1']);
    assert.equal(f.runtime.starts.length, 2);

    await f.sessions().close(session);
    await assert.rejects(f.sessions().renew(session), { code: 'closed' });
    const { session: adopted } = await f.sessions().open({ ...spec, agent: { machine: 'm', adopt: 'pane-3' } });
    await assert.rejects(f.sessions().renew(adopted), { code: 'invalid_params' });
  } finally {
    f.close();
  }
});

test('inputs that wait for a renew whose replacement meets an offline machine are listed in the machine waits without a word to their consumers, and go to the new agent once it is back', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    f.runtime.closeFailures.push(offline(), offline());
    await f.sessions().renew(session);
    await f.settle();
    await f.sessions().send(session, { id: 'i1', text: '第一条' }, { replyTo: { external: 'asker' } });
    await f.settle();
    f.clock.now += 30000;
    await f.sessions().tick();
    await f.settle();
    const stuck = (await f.events('run')).filter((e) => e.type === 'stuck');
    assert.deepEqual(stuck.map(body), []);
    assert.deepEqual(await f.events('asker'), []);
    assert.equal((await f.sessions().get(session)).status, 'stuck');
    assert.deepEqual(
      f
        .sessions()
        .machineWaits()
        .map((w) => [w.reason, w.sessions.map((x) => x.session)]),
      [['machine_offline', [session]]],
    );

    await back(f);
    await f.sessions().tick();
    await f.settle();
    assert.equal(f.runtime.starts.length, 2);
    assert.equal(f.runtime.lastInput('p2')?.text, '第一条');
    assert.equal((await f.sessions().get(session)).status, 'working');
  } finally {
    f.close();
  }
});

test('a replacement for a renew that a stop of the control plane cut short is done again by a tick after the restart', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    f.runtime.emit('p1', { type: 'resume', resume: 'conv-1' });
    f.runtime.closeFailures.push('hang');
    await f.sessions().renew(session);
    await until(() => f.runtime.closes.length === 1);
    await f.restart();
    await f.sessions().send(session, { id: 'i1', text: '第一条' });
    await f.settle();
    assert.deepEqual(f.runtime.typed, []);
    await f.sessions().tick();
    await f.settle();
    assert.deepEqual(f.runtime.closes, ['p1', 'p1']);
    assert.deepEqual(typedTexts(f), [['p2', '第一条']]);
    assert.equal(f.runtime.starts.at(-1)!.resume, undefined);
  } finally {
    f.close();
  }
});

test('configure replaces the labels that a session is found by; forget ends what an external consumer reads, its subscriptions and the outcomes handed to it, and the session goes on', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    await f.sessions().send(session, { id: 'i1', text: '第一条' }, { replyTo: { external: 'asker' } });
    await f.settle();
    endTurn(f, 'p1', '好了');
    await f.settle();

    await f.sessions().configure(session, { labels: { plugin: 'topic', topic: 't-1' } });
    assert.deepEqual((await f.sessions().get(session)).spec.labels, { plugin: 'topic', topic: 't-1' });
    assert.deepEqual(await f.sessions().list({ labels: { plugin: 'api-run' } }), []);
    assert.deepEqual(
      (await f.sessions().list({ labels: { topic: 't-1' } })).map((s) => s.session),
      [session],
    );
    await assert.rejects(f.sessions().configure(session, { labels: { topic: 1 } as never }), {
      code: 'invalid_params',
    });
    await assert.rejects(f.sessions().configure('no-such', { labels: {} }), { code: 'session_not_found' });

    await f.sessions().forget('run');
    await f.sessions().forget('asker');
    assert.deepEqual(await f.events('run'), []);
    assert.deepEqual(await f.events('asker'), []);
    assert.deepEqual((await f.sessions().get(session)).consumers, []);
    await f.sessions().subscribe(session, { external: 'topic' }, ['reply']);
    await f.sessions().send(session, { id: 'i2', text: '第二条' });
    await f.settle();
    endTurn(f, 'p1', '接着做');
    await f.settle();
    assert.deepEqual((await f.events('topic')).map(body), [{ type: 'reply', phase: 'final', text: '接着做' }]);
  } finally {
    f.close();
  }
});

test('an idleExitAfter that configure gives counts at once: the agent that sat idle that long is closed and the session says suspended', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    await later(f, hours(3));
    assert.deepEqual(f.runtime.closes, []);
    await f.sessions().configure(session, { idleExitAfter: hours(2) });
    await later(f, 0);
    assert.deepEqual(f.runtime.closes, ['p1']);
    assert.equal((await f.sessions().get(session)).status, 'suspended');

    const { session: adopted } = await f.sessions().open({ ...spec, agent: { machine: 'm', adopt: 'pane-1' } });
    await assert.rejects(f.sessions().configure(adopted, { idleExitAfter: hours(2) }), { code: 'invalid_params' });
    await assert.rejects(f.sessions().configure(session, { idleExitAfter: 0 }), { code: 'invalid_params' });
    await f.sessions().close(session);
    await assert.rejects(f.sessions().configure(session, { idleExitAfter: hours(2) }), { code: 'closed' });
  } finally {
    f.close();
  }
});

test('the agent that configure gives is the one that the next start uses, while the process that runs goes on untouched, also across a restart; a change of machine or kind starts it on a new conversation', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    f.runtime.emit('p1', { type: 'resume', resume: 'conv-1' });
    await f.sessions().send(session, { id: 'i1', text: '第一条' });
    await f.settle();

    // Another model on the same machine: the agent at work goes on, and starts again with the new model on its conversation.
    const start = { kind: 'claude' as const, cwd: '/w/run', title: '修复登录' };
    await f.sessions().configure(session, { agent: { machine: 'm', start: { ...start, model: 'opus' } } });
    await f.settle();
    endTurn(f, 'p1', '一');
    f.runtime.exit('p1');
    await f.settle();
    await f.sessions().send(session, { id: 'i2', text: '第二条' });
    await f.settle();
    assert.deepEqual(f.runtime.starts.at(-1), { ...start, model: 'opus', resume: 'conv-1' });

    // Another machine while the agent works: the turn ends on the machine it began on, across a restart, and a renew starts the agent on
    // the other machine, on a new conversation, whose events are read after the next restart.
    await f.sessions().configure(session, { agent: { machine: 'n', start } });
    await f.restart();
    endTurn(f, 'p2', '二');
    await f.settle();
    assert.deepEqual(f.runtime.closes, []);
    await f.sessions().renew(session);
    await f.sessions().send(session, { id: 'i3', text: '第三条' });
    await f.settle();
    await f.restart();
    f.other.emit('q1', { type: 'resume', resume: 'conv-q' });
    f.other.endTurn('q1', f.other.turnInput('q1'), '三');
    await f.settle();

    // Another kind on that machine: the next start is on a new conversation too.
    await f.sessions().configure(session, { agent: { machine: 'n', start: { ...start, kind: 'codex' } } });
    f.other.exit('q1');
    await f.settle();
    await f.sessions().send(session, { id: 'i4', text: '第四条' });
    await f.settle();

    assert.deepEqual(
      f.other.starts.map((s) => [s.kind, s.resume]),
      [
        ['claude', undefined],
        ['codex', undefined],
      ],
    );
    assert.deepEqual(
      f.other.typed.map(([process, input]) => [process, input.text]),
      [
        ['q1', '第三条'],
        ['q2', '第四条'],
      ],
    );
    assert.deepEqual(outcomes(await f.events('run')), [
      ['i1', 'ended with a reply'],
      ['i2', 'ended with a reply'],
      ['i3', 'ended with a reply'],
    ]);

    const { session: adopted } = await f.sessions().open({ ...spec, agent: { machine: 'm', adopt: 'pane-1' } });
    await assert.rejects(f.sessions().configure(adopted, { agent: { machine: 'm', start } }), {
      code: 'invalid_params',
    });
    await assert.rejects(f.sessions().configure(session, { agent: { machine: 'm', adopt: 'pane-2' } as never }), {
      code: 'invalid_params',
    });
  } finally {
    f.close();
  }
});

// What the session layer reads for an external consumer (see Sessions.consume).

// A session that consumer run gets every event of, with one turn of input i1 that ended with the reply 一.
async function oneTurn(f: Fixture) {
  const session = await opened(f);
  await f.sessions().send(session, { id: 'i1', text: '第一条' });
  await f.settle();
  endTurn(f, 'p1', '一');
  await f.settle();
  return session;
}

test('an external consumer is handed its events one at a time, in order, each once it handled the one before; after a restart it goes on after the last one it handled, and one whose handling the stop cut short comes again', async () => {
  const f = sessionFixture();
  try {
    await oneTurn(f);
    const handled: string[] = [];
    let release!: () => void;
    f.sessions().consume('run', async (event) => {
      handled.push(event.type);
      if (event.type === 'reply') await new Promise<void>((resolve) => (release = resolve));
    });
    await until(() => handled.length === 2);
    assert.deepEqual(handled, ['turn.started', 'reply']);
    assert.throws(() => f.sessions().consume('run', () => {}), { code: 'invalid_params' });

    await f.restart();
    release();
    const again: string[] = [];
    const stop = f.sessions().consume('run', (event) => {
      again.push(event.type);
    });
    await f.settle();
    assert.deepEqual(again, ['reply', 'turn.ended']);

    // A consumer that stopped reading reads on when it consumes again.
    stop();
    await f.sessions().close((await f.sessions().list())[0].session);
    assert.deepEqual(
      (await f.events('run')).map((event) => event.type),
      ['closed'],
    );
  } finally {
    f.close();
  }
});

test('a handling that fails gets the same event again after a wait of a second that doubles up to a minute, and the events after it wait for it; a handling that succeeds starts the waits over', async () => {
  const f = sessionFixture();
  try {
    const session = await oneTurn(f);
    const handled: string[] = [];
    let failures = 8;
    f.sessions().consume('run', (event) => {
      handled.push(event.type);
      if (event.type === 'reply' && failures-- > 0) throw Error('交不出去');
    });
    for (let n = 0; n < 8; n++) await f.endWaits();
    assert.deepEqual(f.waits, [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]);
    assert.deepEqual(handled, ['turn.started', ...Array(9).fill('reply'), 'turn.ended']);

    failures = 1;
    await f.sessions().send(session, { id: 'i2', text: '第二条' });
    await f.settle();
    endTurn(f, 'p1', '二');
    await f.endWaits();
    assert.deepEqual(f.waits.slice(8), [1000]);
    assert.deepEqual(handled.slice(11), ['turn.started', 'reply', 'reply', 'turn.ended']);
  } finally {
    f.close();
  }
});

test('a reading of the records that fails is read again from where the consumer got, after the same waits', async () => {
  const f = sessionFixture();
  try {
    await oneTurn(f);
    // A writer no longer blocks reads in WAL mode. Hide the table until the consumer retries.
    const holder = new DatabaseSync(f.database);
    holder.exec('alter table session_events rename to unavailable');
    const handled: string[] = [];
    f.sessions().consume('run', (event) => {
      handled.push(event.type);
    });
    await f.settle();
    assert.deepEqual([handled, f.waits], [[], [1000]]);
    holder.exec('alter table unavailable rename to session_events');
    holder.close();
    await f.endWaits();
    assert.deepEqual(handled, ['turn.started', 'reply', 'turn.ended']);
  } finally {
    f.close();
  }
});

test('forget ends the reading of an external consumer for good, also while it handles an event, and it starts from nothing when it subscribes again', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    await f.sessions().send(session, { id: 'i1', text: '第一条' });
    await f.settle();
    const handled: string[] = [];
    let release!: () => void;
    f.sessions().consume('run', async (event) => {
      handled.push(event.type);
      if (event.type === 'turn.started') await new Promise<void>((resolve) => (release = resolve));
    });
    await until(() => handled.length === 1);
    await f.sessions().forget('run');
    release();
    endTurn(f, 'p1', '一');
    await f.settle();
    assert.deepEqual(handled, ['turn.started']);

    await f.sessions().subscribe(session, { external: 'run' }, ['reply']);
    await f.sessions().send(session, { id: 'i2', text: '第二条' });
    await f.settle();
    endTurn(f, 'p1', '二');
    await f.settle();
    assert.deepEqual((await f.events('run')).map(body), [{ type: 'reply', phase: 'final', text: '二' }]);
  } finally {
    f.close();
  }
});

test('send resolves to whether the input is new: an input whose id the session had before is left as it was, and gets no second outcome', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    assert.equal(await f.sessions().send(session, { id: 'notice:k1', text: '第一次' }), true);
    await f.settle();
    endTurn(f, 'p1', '收到');
    await f.settle();
    assert.equal(await f.sessions().send(session, { id: 'notice:k1', text: '第二次' }), false);
    await f.settle();
    assert.deepEqual(
      f.runtime.typed.map(([, input]) => input.text),
      ['第一次'],
    );
  } finally {
    f.close();
  }
});

test('withdraw takes back the inputs that still wait, which fail as withdrawn and never reach the agent; inputs in a turn, with an outcome or that the session does not have are left as they are', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    await f.sessions().send(session, { id: 'i0', text: '先做这个' });
    await f.settle();
    // The agent waits on a request, and the inputs after it wait too.
    f.runtime.emit('p1', { type: 'request.opened', request: openRequest });
    await f.settle();
    await f.sessions().send(session, { id: 'd1', text: '摘要一' }, { replyTo: { external: 'asker' } });
    await f.sessions().send(session, { id: 'd2', text: '摘要二' });
    await f.sessions().send(session, { id: 'i3', text: '第三条' });
    assert.deepEqual(await f.sessions().withdraw(session, ['d1', 'd2', 'i0', 'nope']), ['d1', 'd2']);
    assert.deepEqual(await f.sessions().withdraw(session, ['d1']), []);
    f.runtime.emit('p1', { type: 'request.closed', request: 'q1', how: 'withdrawn' });
    await f.settle();
    endTurn(f, 'p1', '三');
    await f.settle();
    assert.deepEqual(
      f.runtime.typed.map(([, input]) => input.text),
      ['先做这个', '第三条'],
    );
    assert.deepEqual(outcomes(await f.events('run')), [
      ['d1', 'failed: withdrawn'],
      ['d2', 'failed: withdrawn'],
      ['i0', 'ended with a reply'],
      ['i3', 'ended with a reply'],
    ]);
    assert.deepEqual((await f.events('asker')).filter((e) => e.type === 'failed').map(body), [
      { type: 'failed', inputs: ['d1', 'd2'], reason: 'withdrawn', for: ['d1'] },
    ]);
    await assert.rejects(f.sessions().withdraw(session, [1] as never), { code: 'invalid_params' });
    await assert.rejects(f.sessions().withdraw('nobody', ['d1']), { code: 'session_not_found' });
    await f.sessions().close(session);
    assert.deepEqual(await f.sessions().withdraw(session, ['i3']), []);
  } finally {
    f.close();
  }
});

test('removing a machine does not replay a completed turn to an open session on tick or restart', async () => {
  const f = sessionFixture();
  try {
    const store = new Store(path.dirname(f.database));
    const machine = { id: 'm', name: 'example', enabled: false };
    store.data.machines.push(machine);
    const session = await opened(f);
    await f.sessions().send(session, { id: 'i', text: 'hello' });
    await f.settle();
    endTurn(f, 'p1', 'once');
    await f.settle();
    const events = async () => (await f.events('run')).map((e) => e.type);
    await events();
    removeMachine(store.machines, machine, () => {});
    await f.sessions().tick();
    await f.settle();
    assert.deepEqual(await events(), ['turn.started', 'reply', 'turn.ended']);
    await f.restart();
    assert.deepEqual(await events(), ['turn.started', 'reply', 'turn.ended']);
  } finally {
    await f.sessions().stop();
    f.close();
  }
});

test('the machine fixture starts a turn with the prompt typed into a free agent, and binds reply and exit to exactly the prompts typed so far', async () => {
  const rt = new FakeAgentRuntime();
  await rt.deliver('p', { id: 'first', text: 'A' });
  rt.emit('p', { type: 'reply', text: 'progress', phase: 'progress' });
  await rt.deliver('p', { id: 'second', text: 'B' });
  rt.exit('p');
  assert.deepEqual(
    rt.log.map((e) => [e.type, e.deliveries]),
    [
      ['turn.started', ['first']],
      ['reply', ['first']],
      ['exited', ['first', 'second']],
    ],
  );
  const started = rt.log[0];
  if (started.type !== 'turn.started') throw Error('missing turn.started');
  assert.ok(started.turnId);
  assert.equal(started.input, 'first');
  assert.equal(started.turnId, rt.log[2].turnId);
});

// The runtime counts an input typed while the agent works with the turn that answers after it, so the final reply that the turn names is
// the answer to each of its inputs, also to one that went in after the agent said it.
test('the final reply that a turn names reaches each input of the turn with its end, also one that went in after the reply, across a restart', async (t) => {
  const f = sessionFixture();
  t.after(f.close);
  const id = await opened(f);
  await f.sessions().send(id, { id: 'early', text: 'a' }, { replyTo: { external: 'first' } });
  await f.settle();
  const r = f.runtime;
  const sourceId = ['file', 'claude', 's', 'reply', null, 'a', 0];
  r.emit('p1', { type: 'reply', text: 'answer', sourceId, phase: 'progress' });
  await f.settle();
  await f.restart();
  await f.sessions().send(id, { id: 'late', text: 'b' }, { replyTo: { external: 'second' } });
  await f.settle();
  r.emit('p1', { type: 'reply', phase: 'progress', text: 'checking' });
  r.emit('p1', {
    type: 'turn.ended',
    input: r.turnInput('p1'),
    joined: [r.lastInput('p1')!.id],
    final: sourceId,
    reason: 'completed',
  });
  r.exit('p1');
  await f.settle();
  for (const [consumer, input] of [
    ['first', 'early'],
    ['second', 'late'],
  ] as const) {
    const events = await f.events(consumer);
    assert.deepEqual(
      events.map((e) => [e.type, e.for]),
      [['turn.ended', [input]]],
    );
    const [ended] = events;
    if (ended.type !== 'turn.ended') throw Error('missing turn.ended');
    assert.equal(f.sessions().finalReply(ended)?.text, 'answer');
  }
  assert.deepEqual(
    (await f.events('run')).filter((e) => e.type === 'turn.ended' || e.type === 'failed').map((e) => e.inputs),
    [['early', 'late']],
  );
});

// Background work that a turn left reports in a continuation, which concludes something of its own: its end goes to the consumers of the
// inputs that went into it, and to whoever follows the session, not to the consumers of the turn that it continues.
test('a continuation hands its final reply to the consumers of the inputs that went into it and to those that follow the session, not to those of the turn that it continues, through a restart', async (t) => {
  const f = sessionFixture();
  t.after(f.close);
  const id = await opened(f);
  await f.sessions().subscribe(id, { external: 'watcher' }, ['turn.ended']);
  const send = async (name: string) => {
    await f.sessions().send(id, { id: name, text: name }, { replyTo: { external: name } });
    await f.settle();
  };
  const r = f.runtime;
  await send('one');
  const parent = r.log.at(-1)!.turnId!;
  endTurn(f, 'p1', 'original');
  await f.settle();
  await send('two');
  endTurn(f, 'p1', 'another');
  await f.settle();
  await f.restart();
  r.emit('p1', { type: 'turn.started', continuesTurnId: parent, turnId: 'child', deliveries: [] });
  r.emit('p1', { type: 'reply', phase: 'progress', text: 'background' });
  await f.settle();
  await send('three');
  endTurn(f, 'p1', 'shared');
  r.emit('p1', { type: 'turn.started', continuesTurnId: 'child', turnId: 'grandchild', deliveries: [] });
  endTurn(f, 'p1', 'again');
  r.emit('p1', { type: 'turn.started' });
  endTurn(f, 'p1', 'terminal');
  await f.settle();
  for (const [name, expected] of [
    ['one', ['original']],
    ['two', ['another']],
    ['three', ['shared']],
  ] as const) {
    assert.deepEqual(
      await repliesOf(f, name),
      expected.map((text) => [text, [name]]),
    );
    assert.ok((await f.events(name)).every((e) => e.type === 'turn.ended'));
  }
  assert.deepEqual(
    (await repliesOf(f, 'watcher')).map(([text]) => text),
    ['original', 'another', 'shared', 'again', 'terminal'],
  );
  assert.deepEqual(
    (await f.events('run'))
      .filter((e) => e.type === 'turn.started')
      .filter((e) => e.continuesTurnId)
      .map((e) => [e.turnId, e.continuesTurnId]),
    [
      ['child', parent],
      ['grandchild', 'child'],
    ],
  );
  assert.deepEqual(
    (await f.events('run'))
      .filter((e) => e.type === 'reply')
      .filter((e) => e.continuesTurnId)
      .map((e) => e.text),
    ['background', 'shared', 'again'],
  );
});

// The default consumer of a session, which the layer above names as it opens the session, gets what comes of the inputs that name no consumer
// and the ends of the turns that take no input, as the consumer that follows what the session concludes: the end of such a turn only with a
// final reply. What answers the inputs that name another consumer goes to that one alone, and the session tells no consumer that it ended:
// what waits when it closes fails, and that goes to the consumer of each input.
test('the default consumer of a session gets what comes of the inputs that name no consumer and the ends of turns that take no input, the end of a turn only with a final reply, nothing of what answers the inputs of another consumer, and no word that the session ended', async (t) => {
  const f = sessionFixture();
  t.after(f.close);
  const { session: id } = await f.sessions().open(spec, { defaultConsumer: { external: 'X' } });
  const r = f.runtime;
  const send = async (input: string, replyTo?: string) => {
    await f.sessions().send(id, { id: input, text: input }, replyTo ? { replyTo: { external: replyTo } } : {});
    await f.settle();
  };
  // What comes back of a helper names no consumer: a turn on it without a final reply tells X nothing, one with a final reply does.
  await send('h1');
  endTurn(f, 'p1');
  await f.settle();
  await send('h2');
  endTurn(f, 'p1', '结论');
  await f.settle();
  // Another consumer asks: its answer goes to it alone.
  await send('y1', 'Y');
  endTurn(f, 'p1', '回答 Y');
  await f.settle();
  // Someone types into the terminal: a turn with a final reply reaches X, one without does not.
  r.emit('p1', { type: 'turn.started' });
  endTurn(f, 'p1', '终端里的');
  r.emit('p1', { type: 'turn.started' });
  endTurn(f, 'p1');
  await f.settle();
  // X asks, and what comes back of a helper goes into the same turn, which ends without a final reply: X hears of its input once.
  await send('x1', 'X');
  await send('h3');
  endTurn(f, 'p1');
  await f.settle();
  // The session closes while an input of each waits.
  await send('h4');
  await send('y2', 'Y');
  await f.sessions().close(id);
  await f.settle();
  const heard = async (consumer: string) =>
    (await f.events(consumer)).map((e) => [
      e.type,
      e.for,
      e.type === 'turn.ended' ? f.sessions().finalReply(e)?.text : e.type === 'failed' ? e.reason : undefined,
    ]);
  assert.deepEqual(await heard('X'), [
    ['turn.ended', undefined, '结论'],
    ['turn.ended', undefined, '终端里的'],
    ['turn.ended', ['x1'], undefined],
    ['failed', undefined, 'closed'],
  ]);
  assert.deepEqual(await heard('Y'), [
    ['turn.ended', ['y1'], '回答 Y'],
    ['failed', ['y2'], 'closed'],
  ]);
});

// A session that only subscribed to the ends of the turns of another acts on what that one concluded: a turn without a final reply, one
// that was cancelled or whose end is unknown gives it nothing to act on, and only the consumer of an input of that turn hears of it.
test('a session that subscribed to the ends of the turns of another gets the final reply of each turn that has one, and nothing of the others', async (t) => {
  const f = await consumerFixture();
  t.after(f.close);
  await f.sessions().subscribe(f.source, { session: f.consumer }, ['turn.ended']);
  for (const [n, reason, text] of [
    [1, 'completed', 'done'],
    [2, 'completed', undefined],
    [3, 'cancelled', undefined],
    [4, 'unconfirmed', undefined],
  ] as const) {
    await f.sessions().send(f.source, { id: 'i' + n, text: 'question' });
    await f.settle();
    if (text) f.runtime.emit('p1', { type: 'reply', phase: 'final', text });
    f.runtime.emit('p1', { type: 'turn.ended', input: f.runtime.turnInput('p1'), reason });
    await f.settle();
  }
  assert.deepEqual(await f.handed(), [fact(f.source, '最终回复：\ndone')]);
});

test('an asker gets one hand-over for each turn: the final reply that the turn names, with a note when the runtime cut it, or why it has none, and never what the agent said on the way', async (t) => {
  const f = await consumerFixture();
  t.after(f.close);
  const turns = [] as string[];
  for (const reason of ['completed', 'cancelled', 'unconfirmed', 'completed'] as const) {
    const n = f.runtime.log.length;
    turns.push('check' + n);
    await f.sessions().send(f.source, { id: String(n), text: 'question' }, { replyTo: { session: f.consumer } });
    await f.settle();
    const id = ['file', 'claude', 's', 'reply', null, String(n), 0];
    f.runtime.emit('p1', { type: 'reply', text: 'check' + n, phase: 'progress', sourceId: id, truncated: true });
    f.runtime.emit('p1', {
      type: 'turn.ended',
      reason,
      final: reason === 'completed' && turns.length === 1 ? id : null,
      input: f.runtime.turnInput('p1'),
    });
    await f.settle();
  }
  assert.equal(
    (await f.handed()).join('\n\n'),
    [
      `最终回复：\n${turns[0]}\n（回复已截断）`,
      '这一轮已取消。',
      '结束了这一轮，无法确认是否完成。',
      '这一轮没有最终回复。',
    ]
      .map((words) => fact(f.source, words))
      .join('\n\n'),
  );
});

// The request to close or release the agent comes back on its own, and the events of the machine come on their own: only the exit says that
// the session read what the agent said to the end. The session stays open until then, and takes no new input.
for (const how of ['release', 'close'] as const) {
  test('a ' + how + ' waits for the exit that follows its request, and takes no input meanwhile', async (t) => {
    const f = await consumerFixture();
    t.after(f.close);
    const r = f.runtime;
    await toConsumer(f, 'ask');
    await f.settle();
    let invoked = false;
    r[how === 'release' ? 'detach' : 'close'] = async (p) => {
      assert.equal(p, 'p1');
      invoked = true;
    };
    const closing = f.sessions().close(f.source, how);
    await until(() => invoked);
    await new Promise((resolve) => setImmediate(resolve));
    assert.notEqual((await f.sessions().get(f.source)).status, 'closed');
    await assert.rejects(f.sessions().send(f.source, { id: 'late', text: 'late' }), { code: 'closed' });
    r.emit('p1', { type: 'reply', phase: 'progress', text: 'tail' });
    r.exit('p1', how === 'release' ? 'detached' : 'closed');
    await closing;
    await f.settle();
    assert.deepEqual(await f.handed(), [fact(f.source, '没能处理交给它的输入：会话已经结束。')]);
    const events = await f.events('run');
    assert.deepEqual(
      events.slice(-3).map((e) => e.type),
      ['reply', 'failed', 'closed'],
    );
    assert.deepEqual(outcomes(events), [['i1', 'failed: closed']]);
    assert.equal((await f.sessions().get(f.source)).status, 'closed');
  });
}

test('a release bounds a detach that hangs, and the asker hears that the session ended', async (t) => {
  const f = await consumerFixture();
  t.after(f.close);
  await toConsumer(f, 'ask');
  await f.settle();
  f.runtime.detach = () => new Promise(() => {});
  const closing = f.sessions().close(f.source, 'release');
  await until(() => f.waits.length === 1);
  f.fireTimers();
  await closing;
  await f.settle();
  assert.deepEqual(await f.handed(), [fact(f.source, '没能处理交给它的输入：会话已经结束。')]);
  assert.equal((await f.sessions().get(f.source)).status, 'closed');
  assert.deepEqual(outcomes(await f.events('run')), [['i1', 'failed: closed']]);
});

test('the intent of a release survives a restart while it waits for the detach', async (t) => {
  const f = sessionFixture();
  t.after(f.close);
  const id = await opened(f);
  const r = f.runtime;
  await f.sessions().send(id, { id: 'q', text: 'q' }, { replyTo: { external: 'asker' } });
  await f.settle();
  let called = false;
  r.detach = async () => {
    called = true;
  };
  const closing = f.sessions().close(id, 'release');
  await until(() => called);
  await f.restart(() => r.exit('p1', 'detached'));
  await closing;
  await f.settle();
  const events = await f.events('asker');
  assert.deepEqual(
    events.map((e) => e.type),
    ['failed'],
  );
  assert.deepEqual(outcomes(events), [['q', 'failed: closed']]);
  assert.equal((await f.sessions().get(id)).status, 'closed');
});

test('a release whose first detach request did not arrive asks again after a restart, within the same deadline', async (t) => {
  const f = sessionFixture();
  t.after(f.close);
  const id = await opened(f);
  const r = f.runtime;
  await f.sessions().send(id, { id: 'q', text: 'q' }, { replyTo: { external: 'asker' } });
  await f.settle();
  let calls = 0;
  r.detach = async (p) => {
    if (++calls === 1) return new Promise(() => {});
    r.exit(p, 'detached');
  };
  const closing = f.sessions().close(id, 'release');
  await until(() => calls === 1);
  f.clock.now += 10000;
  await f.restart();
  await closing;
  await f.settle();
  assert.equal(calls, 2);
  assert.deepEqual(f.waits, [30000, 20000]);
  assert.deepEqual(
    (await f.events('asker')).map((e) => e.type),
    ['failed'],
  );
  assert.equal((await f.sessions().get(id)).status, 'closed');
});

// Reproduces the 2026-12-22 cascade: an implementer that a coordinator asked reports, the coordinator's agent answers whatever it is handed,
// and the topic that asked the coordinator is its default consumer, so what the coordinator says reaches the topic, whose agent answers it in
// turn. Claude and
// Antigravity report what they say as progress and name it the final reply only when the turn ends. A turn of the implementer that says
// one thing must wake the coordinator once, labelled as the final reply, and the coordinator's one answer must reach the topic once.
test('one turn of a helper that says one thing wakes the asking agent once, and its answer reaches the topic that asked it once', async (t) => {
  const f = sessionFixture();
  t.after(f.close);
  const r = f.runtime;
  const say = (process: string, text: string) => {
    r.emit(process, { type: 'reply', phase: 'progress', text });
    const reply = r.log.at(-1)!;
    r.emit(process, {
      type: 'turn.ended',
      input: r.turnInput(process),
      final: reply.type === 'reply' ? reply.sourceId : null,
    });
  };

  // The coordinator: a background session that the agent of a topic asked, whose default consumer the topic is, as an asker is.
  const { session: coordinator } = await f.sessions().open(spec, { defaultConsumer: { external: 'topic' } });
  await f
    .sessions()
    .send(coordinator, { id: 'ask', text: '协调实现者修好问题 21' }, { replyTo: { external: 'topic' } });
  await f.settle();
  say('p1', '已经请实现者去做');
  await f.settle();
  // The implementer, asked by the coordinator while it worked on that request, whose default consumer the coordinator is in turn.
  const { session: implementer } = await f.sessions().open(consumerSpec, { defaultConsumer: { session: coordinator } });
  await f.sessions().send(implementer, { id: 'work', text: '修问题 21' }, { replyTo: { session: coordinator } });
  await f.settle();
  const typedToCoordinator = () => r.typed.filter(([process]) => process === 'p1').map(([, input]) => input.text);
  const repliesToTopic = async () =>
    (await f.events('topic')).flatMap((e) =>
      e.type === 'turn.ended' ? [[f.sessions().finalReply(e)?.text, e.for]] : [],
    );
  const typedBefore = typedToCoordinator().length;
  const topicBefore = (await repliesToTopic()).length;

  // The implementer reports once; the coordinator's agent answers each thing that it is handed with one reply.
  say('p2', '后台测试还在跑');
  for (let round = 0; round < 10; round++) {
    await f.settle();
    if (!r.inTurn('p1')) break;
    say('p1', '实现者还在做，没有需要处理的事');
  }
  await f.settle();

  assert.deepEqual(typedToCoordinator().slice(typedBefore), [
    `[Bridge] 会话「评审」（ID ${implementer}）最终回复：\n后台测试还在跑`,
  ]);
  assert.deepEqual(
    (await repliesToTopic()).slice(topicBefore),
    [['实现者还在做，没有需要处理的事', undefined]],
    'what the topic is handed for one turn of the implementer',
  );
});

// A turn that says three things as progress and names the last its final reply when it ends. The session that one input names and the
// external consumer that another names each get the final reply once, with the end of the turn, and nothing of what the agent said on the
// way. A reader of the session's own replies gets each segment as it comes, and the confirmation that the last one was the final reply.
test('each consumer of the inputs of a turn gets its final reply once with its end, and a reader of the replies of the session gets each segment and the confirmation', async (t) => {
  const f = await consumerFixture();
  t.after(f.close);
  const r = f.runtime;
  await f.sessions().subscribe(f.source, { external: 'thread' }, ['reply', 'reply.confirmed']);
  await toConsumer(f, '看一下');
  await f.settle();
  await f.sessions().send(f.source, { id: 'i2', text: '也看一下' }, { replyTo: { external: 'topic' } });
  await f.settle();
  const joined = r.lastInput('p1')!.id;
  r.emit('p1', { type: 'reply', phase: 'progress', text: 'one' });
  r.emit('p1', { type: 'reply', phase: 'progress', text: 'two' });
  r.emit('p1', { type: 'reply', phase: 'progress', text: 'three' });
  const three = r.log.at(-1)!;
  if (three.type !== 'reply') throw Error('missing reply');
  r.emit('p1', { type: 'turn.ended', input: r.turnInput('p1'), joined: [joined], final: three.sourceId });
  await f.settle();

  assert.deepEqual(await f.handed(), [fact(f.source, '最终回复：\nthree')]);
  const topic = await f.events('topic');
  assert.deepEqual(
    topic.map((e) => [e.type, e.for]),
    [['turn.ended', ['i2']]],
  );
  const [ended] = topic;
  if (ended.type !== 'turn.ended') throw Error('missing turn.ended');
  assert.equal(f.sessions().finalReply(ended)?.text, 'three');
  assert.deepEqual(
    (await f.events('thread')).map((e) =>
      e.type === 'reply'
        ? [e.phase, e.progress, e.text]
        : e.type === 'reply.confirmed'
          ? [e.type, e.progress]
          : [e.type],
    ),
    [
      ['progress', 1, 'one'],
      ['progress', 2, 'two'],
      ['progress', 3, 'three'],
      ['reply.confirmed', 3],
    ],
  );
});

// Whatever ends a turn, its asker gets one hand-over of it: why it has no final reply when the turn is cancelled, the agent exits or the
// session closes, the final reply when the turn names it, also after the machine was offline or the control plane restarted in between,
// and nothing of what the agent said on the way.
test('an asker gets the end of a turn once and nothing of what the agent said on the way, whatever ends the turn, across a restart of the control plane', async () => {
  const say = (f: ConsumerFixture) => {
    f.runtime.emit('p1', { type: 'reply', phase: 'progress', text: 'checking' });
    const reply = f.runtime.log.at(-1)!;
    if (reply.type !== 'reply') throw Error('missing reply');
    return reply.sourceId;
  };
  const endTurnNaming = (f: ConsumerFixture, final: unknown) =>
    f.runtime.emit('p1', { type: 'turn.ended', input: f.runtime.turnInput('p1'), final: final as never });
  const cases: [string, (f: ConsumerFixture) => Promise<void>, string[]][] = [
    [
      'a turn that is cancelled',
      async (f) => {
        say(f);
        await f.settle();
        f.runtime.emit('p1', { type: 'turn.ended', input: f.runtime.turnInput('p1'), reason: 'cancelled' });
      },
      ['这一轮已取消。'],
    ],
    [
      'an agent that exits in the turn',
      async (f) => {
        say(f);
        await f.settle();
        f.runtime.exit('p1');
      },
      ['没能处理交给它的输入：Agent 在这一轮中途退出了。'],
    ],
    [
      'a close of the session',
      async (f) => {
        say(f);
        await f.settle();
        await f.sessions().close(f.source);
      },
      ['没能处理交给它的输入：会话已经结束。'],
    ],
    [
      'a machine that goes offline in the turn, which the asker does not hear of, and the turn then names the segment its final reply',
      async (f) => {
        const final = say(f);
        await f.settle();
        f.sessions().unavailable('m', 'machine_offline', '机器 m 的客户端不在线');
        f.clock.now += 30000;
        await f.sessions().tick();
        await back(f);
        endTurnNaming(f, final);
      },
      ['最终回复：\nchecking'],
    ],
    [
      'a restart, then the turn names the segment its final reply',
      async (f) => {
        const final = say(f);
        await f.settle();
        await f.restart();
        endTurnNaming(f, final);
      },
      ['最终回复：\nchecking'],
    ],
    [
      'a restart, then the next segment, which the turn names its final reply',
      async (f) => {
        say(f);
        await f.settle();
        await f.restart();
        f.runtime.emit('p1', { type: 'reply', phase: 'progress', text: 'done' });
        const done = f.runtime.log.at(-1)!;
        endTurnNaming(f, done.type === 'reply' ? done.sourceId : null);
      },
      ['最终回复：\ndone'],
    ],
    [
      'a restart, then the agent exits',
      async (f) => {
        say(f);
        await f.settle();
        await f.restart();
        f.runtime.exit('p1');
      },
      ['没能处理交给它的输入：Agent 在这一轮中途退出了。'],
    ],
  ];
  for (const [what, happens, words] of cases) {
    const f = await consumerFixture();
    try {
      await toConsumer(f, '看一下');
      await f.settle();
      await happens(f);
      assert.equal((await f.handed()).join('\n\n'), words.map((w) => fact(f.source, w)).join('\n\n'), what);
    } finally {
      await f.sessions().stop();
      f.close();
    }
  }
});

// The owner decided on 2026-12-23 that what the machine or its runtime does is told to the owner in person, never to the sessions or to
// the consumers of their inputs: on that day a disk that a test run saturated made a machine's runtime look unreachable, and every topic of
// it, every asker and the resident heard of it. The inputs wait as before and go to the agents once the machine is back.
test('a machine or runtime that is unavailable tells none of the consumers of a session, and the machine waits list it once work waited on it for 30 seconds, until it is back', async () => {
  const f = sessionFixture();
  try {
    const elsewhere = (title: string): SessionSpec => ({
      title,
      labels: { plugin: 'ask', ask: title },
      agent: { machine: 'n', start: { kind: 'claude', cwd: '/w/' + title, title } },
    });
    const { session: asker } = await f.sessions().open(elsewhere('asker'));
    const { session: delegator } = await f.sessions().open(elsewhere('delegator'));
    const { session: owner } = await f.sessions().open(elsewhere('owner'));
    const { session } = await f.sessions().open(spec, { defaultConsumer: { session: owner } });
    await f.sessions().subscribe(session, { external: 'topic' }, allTypes);
    await f.sessions().subscribe(session, { session: delegator }, ['ended', 'stuck', 'failed', 'closed']);
    const { session: second } = await f.sessions().open({ ...spec, title: '第二个' });
    await f.sessions().send(session, { id: 'i1', text: '看一下' }, { replyTo: { session: asker } });
    await f.sessions().send(session, { id: 'i2', text: '顺便看看这个' });
    await f.sessions().send(session, { id: 'i3', text: '还有这个' }, { replyTo: { external: 'caller' } });
    await f.sessions().send(second, { id: 'j1', text: '另一件事' });
    await f.settle();
    const since = f.clock.now;

    f.sessions().unavailable('m', 'runtime_unreachable', 'norn 客户端与 herdr 断开连接');
    f.clock.now += 29000;
    await f.sessions().tick();
    await f.settle();
    assert.deepEqual(f.sessions().machineWaits(), []);
    f.clock.now += 1000;
    await f.sessions().tick();
    await f.settle();
    const waiting = (id: string, title: string) => ({ session: id, labels: spec.labels, title, kind: 'claude' });
    assert.deepEqual(f.sessions().machineWaits(), [
      {
        machine: 'm',
        reason: 'runtime_unreachable',
        since,
        sessions: [waiting(session, spec.title), waiting(second, '第二个')],
      },
    ]);
    await f.sessions().send(session, { id: 'i4', text: '再补一句' }, { replyTo: { external: 'late' } });
    await f.settle();
    // The console still shows what the session waits on.
    assert.deepEqual(
      [(await f.sessions().get(session)).status, (await f.sessions().get(session)).stuck],
      ['stuck', 'runtime_unreachable'],
    );

    const told = async () =>
      [...(await f.events('topic')), ...(await f.events('caller')), ...(await f.events('late'))].filter(
        (e) => e.type === 'stuck',
      );
    assert.deepEqual(await told(), []);
    const handed = () => f.other.typed.map(([, input]) => input.text).filter((text) => text.startsWith('[Bridge]'));
    assert.deepEqual(handed(), []);

    await back(f);
    assert.deepEqual(f.sessions().machineWaits(), []);
    assert.deepEqual(
      f.runtime.typed.flatMap(([, input]) => input.text.split('\n\n')),
      ['看一下', '顺便看看这个', '还有这个', '另一件事', '再补一句'],
    );
    endTurn(f, 'p1', '看完了');
    await f.settle();
    assert.deepEqual(await told(), []);
    assert.deepEqual(handed(), [
      `[Bridge] 会话「修复登录」（ID ${session}）最终回复：\n看完了`,
      `[Bridge] 会话「修复登录」（ID ${session}）最终回复：\n看完了`,
    ]);
  } finally {
    f.close();
  }
});

test('an outage that ends within 30 seconds never lists a machine wait', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    await f.sessions().send(session, { id: 'i1', text: '看一下' });
    await f.settle();
    f.sessions().unavailable('m', 'machine_offline', '客户端离线或机器已停用');
    f.clock.now += 20000;
    await f.sessions().tick();
    await back(f);
    f.clock.now += 20000;
    await f.sessions().tick();
    await f.settle();
    assert.deepEqual(f.sessions().machineWaits(), []);
    assert.deepEqual(
      (await f.events('run')).filter((e) => e.type === 'stuck'),
      [],
    );
  } finally {
    f.close();
  }
});

test('a session that closes while its machine is offline stays in the machine waits until the machine is back, so that the wait ends when the machine does', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    await f.sessions().send(session, { id: 'i1', text: '看一下' });
    await f.settle();
    f.sessions().unavailable('m', 'machine_offline', '客户端离线或机器已停用');
    f.clock.now += 30000;
    await f.sessions().tick();
    await f.settle();
    const listed = [['m', 'machine_offline', [session]]];
    const waits = () =>
      f
        .sessions()
        .machineWaits()
        .map((w) => [w.machine, w.reason, w.sessions.map((x) => x.session)]);
    assert.deepEqual(waits(), listed);
    // A run of a schedule that times out closes its session; the client cannot close the agent while it is away.
    f.runtime.closeFailures.push(offline());
    await f.sessions().close(session);
    await f.settle();
    await f.sessions().tick();
    assert.deepEqual(waits(), listed);
    await back(f);
    await f.sessions().tick();
    await f.settle();
    assert.deepEqual(waits(), []);
  } finally {
    f.close();
  }
});

// The waits of the sessions of fixture f on their machines, by reason and start.
const listedWaits = (f: Fixture) =>
  f
    .sessions()
    .machineWaits()
    .map((w) => [w.reason, w.since]);

test('a journal or an integration that holds inputs is listed in the machine waits only once it held them for 30 seconds', async () => {
  for (const reason of ['journal_paused', 'kind_unavailable'] as const) {
    const f = sessionFixture();
    try {
      const session = await opened(f);
      const start = f.clock.now;
      if (reason === 'journal_paused') {
        // A pause that does not heal by itself holds the inputs once a retry failed.
        f.runtime.retryFailures.push(Error('still paused'), Error('still paused'), Error('still paused'));
        f.runtime.emit('p1', { type: 'journal', status: 'paused', reason: 'invalid_record' });
        await f.settle();
      } else {
        f.runtime.exit('p1');
        await f.settle();
        for (let i = 0; i < 3; i++) f.runtime.startFailures.push(coded('kind_unavailable', 'claude missing'));
      }
      await f.sessions().send(session, { id: 'i1', text: '看一下' });
      await f.settle();
      assert.equal((await f.sessions().get(session)).stuck, reason, reason);
      f.clock.now += 29000;
      await f.sessions().tick();
      await f.settle();
      assert.deepEqual(listedWaits(f), [], reason);
      f.clock.now += 1000;
      await f.sessions().tick();
      await f.settle();
      assert.deepEqual(listedWaits(f), [[reason, start]], reason);
    } finally {
      f.close();
    }
  }
});

test('a journal or an integration that holds inputs after an outage that was told recovered is a wait of its own, listed again', async () => {
  for (const reason of ['journal_paused', 'kind_unavailable'] as const) {
    const f = sessionFixture();
    try {
      const session = await opened(f);
      await f.sessions().send(session, { id: 'i1', text: '看一下' });
      await f.settle();
      f.sessions().unavailable('m', 'machine_offline', '客户端离线或机器已停用');
      f.clock.now += 30000;
      await f.sessions().tick();
      await f.settle();
      assert.deepEqual(
        listedWaits(f).map(([r]) => r),
        ['machine_offline'],
        reason,
      );
      await back(f);
      endTurn(f, 'p1', '好了');
      await f.settle();
      assert.deepEqual(listedWaits(f), [], reason);

      f.clock.now += 60000;
      const start = f.clock.now;
      if (reason === 'journal_paused') {
        f.runtime.retryFailures.push(Error('still paused'), Error('still paused'), Error('still paused'));
        f.runtime.emit('p1', {
          type: 'journal',
          status: 'paused',
          reason: 'continuity_unverified',
          recovery: 'review',
        });
        await f.settle();
      } else {
        f.runtime.exit('p1');
        await f.settle();
        for (let i = 0; i < 3; i++) f.runtime.startFailures.push(coded('kind_unavailable', 'claude missing'));
      }
      await f.sessions().send(session, { id: 'i2', text: '再看一下' });
      await f.settle();
      f.clock.now += 30000;
      await f.sessions().tick();
      await f.settle();
      assert.deepEqual(listedWaits(f), [[reason, start]], reason);
    } finally {
      f.close();
    }
  }
});

test('an outage of one session that an older release recorded when a delivery found the runtime out of reach is read as none, and the session goes on', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    const since = f.clock.now;
    await f.restart(() => {
      const db = new DatabaseSync(f.database);
      const row = db.prepare('select data from sessions where id = ?').get(session) as { data: string };
      const data = JSON.parse(row.data);
      data.outage = {
        local: true,
        since,
        reason: 'runtime_unreachable',
        message: 'norn 客户端与 herdr 断开连接',
        notified: 'runtime_unreachable',
      };
      db.prepare('update sessions set data = ? where id = ?').run(JSON.stringify(data), session);
      db.close();
    });
    f.clock.now += 60000;
    await f.sessions().tick();
    await f.settle();
    assert.deepEqual(listedWaits(f), []);
    assert.equal((await f.sessions().get(session)).stuck, undefined);
  } finally {
    await f.sessions().stop();
    f.close();
  }
});

test('a paused machine is given with its reason and its start, and no longer once it is back', async () => {
  const f = sessionFixture();
  try {
    const boot = f.clock.now;
    // A client that says as the control plane starts that herdr was out of reach for a minute already.
    f.sessions().unavailable('m', 'runtime_unreachable', 'norn 客户端与 herdr 断开连接', 60000);
    assert.deepEqual(f.sessions().pause('m'), { reason: 'runtime_unreachable', since: boot - 30000 });
    f.clock.now += 30000;
    // Another cause of the same pause keeps its start.
    f.sessions().unavailable('m', 'machine_offline', '客户端离线或机器已停用');
    assert.deepEqual(f.sessions().pause('m'), { reason: 'machine_offline', since: boot - 30000 });
    f.sessions().reconnect('m', f.runtime.head(), () => {});
    await f.settle();
    assert.equal(f.sessions().pause('m'), undefined);
    const again = f.clock.now;
    f.sessions().unavailable('m', 'machine_offline', '客户端离线或机器已停用');
    assert.deepEqual(f.sessions().pause('m'), { reason: 'machine_offline', since: again });
  } finally {
    await f.sessions().stop();
    f.close();
  }
});

// The inputs that a session took, as the console reads them (see Sessions.events): the id and the full text of each input event.
const takenIn = (events: SessionEvent[]) => events.flatMap((e) => (e.type === 'input' ? [[e.input, e.text]] : []));

test('each input that a session takes has an input event with its full text, whichever way it came: sent, handed over by another session, the handoff of a renew, or the reply carried into the new context; the same input sent again adds none, and the text stays in the event once the agent has it', async () => {
  const f = await consumerFixture();
  try {
    await toConsumer(f, '看一下');
    await f.settle();
    assert.equal(await f.sessions().send(f.source, { id: 'i1', text: '又看一下' }), false);
    endTurn(f, 'p1', '原因是缓存过期');
    await f.settle();
    await f.sessions().renew(f.source, { handoff: { id: 'h1', text: '写交接' } });
    await f.settle();
    endTurn(f, 'p1', '答应了所有者明天发布');
    await f.settle();

    // The agent has the inputs, and the session keeps their text in its events all the same.
    const typed = f.runtime.typed.filter(([process]) => process === 'p1').map(([, input]) => input.text);
    assert.deepEqual(typed, ['看一下', '写交接']);
    const read = async (session: string) =>
      takenIn((await f.sessions().events([session], { types: ['input'], limit: 10 })).events);
    assert.deepEqual(await read(f.source), [
      ['i1', '看一下'],
      ['h1', '写交接'],
      [
        'renewed:h1',
        `[Bridge] 会话「修复登录」（ID ${f.source}）换了一个新的上下文。上一个上下文交接时说：\n答应了所有者明天发布`,
      ],
    ]);
    // The ids of what another session hands over say nothing to the layers above; the text is what its agent reads.
    assert.deepEqual(
      (await read(f.consumer)).map(([, text]) => text),
      [fact(f.source, '最终回复：\n原因是缓存过期')],
    );
  } finally {
    f.close();
  }
});

test('an input event goes to nobody: an external consumer of the other types and a consumer session that subscribed to every type get nothing more for it', async () => {
  const f = await consumerFixture();
  try {
    const everyType: SessionEventType[] = [...allTypes, 'reply.confirmed', 'journal.rebound', 'input'];
    await f.sessions().subscribe(f.source, { session: f.consumer }, everyType);
    await f.sessions().send(f.source, { id: 'i1', text: '写周报' });
    await f.sessions().send(f.source, { id: 'i2', text: '顺便看看日报' }, { replyTo: { external: 'asker' } });
    await f.settle();
    endTurn(f, 'p1', '周报在 docs/weekly.md');
    await f.settle();
    assert.deepEqual(await f.handed(), [fact(f.source, '最终回复：\n周报在 docs/weekly.md')]);
    assert.deepEqual(
      (await f.events('run')).filter((e) => e.type === 'input'),
      [],
    );
    assert.deepEqual(
      (await f.events('asker')).map((e) => e.type),
      ['turn.ended'],
    );
  } finally {
    f.close();
  }
});

test('the events of sessions are read a page at a time, oldest first and merged across the sessions by their seqs: the latest page, the pages before and after a cursor, each saying whether that way has more, of the types asked for and without retellings', async () => {
  const f = sessionFixture();
  try {
    const a = await opened(f);
    const b = await opened(f);
    for (const [session, text] of [
      [a, 'a1'],
      [b, 'b1'],
      [a, 'a2'],
      [b, 'b2'],
      [a, 'a3'],
    ]) {
      await f.sessions().send(session, { id: text, text });
      await f.settle();
    }
    const read = async (sessions: string[], options: Omit<Parameters<Sessions['events']>[1], 'types'>) => {
      const { events, more } = await f.sessions().events(sessions, { types: ['input'], ...options });
      return { texts: takenIn(events).map(([, text]) => text), more };
    };
    const inputs = (await f.sessions().events([a, b], { types: ['input'], limit: 5 })).events;
    const cursor = (text: string) => inputs.find((e) => e.type === 'input' && e.text === text)!.cursor;

    assert.deepEqual(await read([a, b], { limit: 5 }), { texts: ['a1', 'b1', 'a2', 'b2', 'a3'], more: false });
    assert.deepEqual(await read([a, b], { limit: 2 }), { texts: ['b2', 'a3'], more: true });
    assert.deepEqual(await read([a, b], { before: cursor('b2'), limit: 2 }), { texts: ['b1', 'a2'], more: true });
    assert.deepEqual(await read([a, b], { before: cursor('b1'), limit: 2 }), { texts: ['a1'], more: false });
    assert.deepEqual(await read([a, b], { after: cursor('a1'), limit: 3 }), { texts: ['b1', 'a2', 'b2'], more: true });
    assert.deepEqual(await read([a, b], { after: cursor('b2'), limit: 3 }), { texts: ['a3'], more: false });
    assert.deepEqual(await read([a], { limit: 10 }), { texts: ['a1', 'a2', 'a3'], more: false });

    // Without types, every type; each event as the session layer has it, without the inputs of a consumer that it answers.
    const { events } = await f.sessions().events([b], { limit: 10 });
    assert.deepEqual(
      events.map((e) => e.type),
      ['input', 'turn.started', 'input'],
    );
    assert.deepEqual(events[0], {
      session: b,
      at: f.clock.now,
      cursor: cursor('b1'),
      type: 'input',
      input: 'b1',
      text: 'b1',
    });

    // An input that comes while the session is stuck in the terminal tells its consumer of the wait in a retelling, which is the consumer's
    // copy of the event: a read of the session has the event once.
    const c = await opened(f);
    await f.sessions().send(c, { id: 'c1', text: 'c1' });
    await f.settle();
    f.runtime.emit('p3', { type: 'stuck' });
    await f.settle();
    await f.sessions().send(c, { id: 'c2', text: 'c2' }, { replyTo: { external: 'late' } });
    await f.settle();
    assert.equal((await f.events('late')).filter((e) => e.type === 'stuck').length, 1);
    assert.deepEqual(
      (await f.sessions().events([c], { types: ['stuck'], limit: 10 })).events.map((e) => e.type),
      ['stuck'],
    );

    // Sessions that are gone are left out, as the session layer deletes them 7 days after they ended; when none is there, there is nothing to
    // read.
    assert.deepEqual(await read(['no-such-session', a], { limit: 10 }), { texts: ['a1', 'a2', 'a3'], more: false });
    await assert.rejects(f.sessions().events(['no-such-session'], { limit: 10 }), { code: 'session_not_found' });
    const invalid = [
      { sessions: [], options: { limit: 10 } },
      { sessions: [a], options: { types: ['nothing' as SessionEventType], limit: 10 } },
      { sessions: [a], options: { before: cursor('b2'), after: cursor('a1'), limit: 10 } },
      { sessions: [a], options: { before: 'x', limit: 10 } },
      { sessions: [a], options: { after: '1.5', limit: 10 } },
      { sessions: [a], options: { limit: 0 } },
    ];
    for (const { sessions, options } of invalid)
      await assert.rejects(f.sessions().events(sessions, options), { code: 'invalid_params' }, JSON.stringify(options));
  } finally {
    f.close();
  }
});

test('how many sessions stand, read at once, is what the state of each says of its status, its report and its last activity, and a session that is gone or whose record cannot be read is left out', async () => {
  const f = sessionFixture();
  try {
    const open = async (title: string) => (await f.sessions().open({ ...spec, title })).session;
    const give = async (session: string) => {
      await f.sessions().send(session, { id: 'i-' + session, text: '看一下' });
      await f.settle();
    };
    const suspended = await open('suspended');
    const closed = await open('closed');
    const waiting = await open('waiting');
    const stuck = await open('stuck');
    const working = await open('working');
    const idle = await open('idle');
    // The agent has an input whose turn did not begin yet: it works on it all the same.
    const delivered = await open('delivered');
    f.runtime.deliverAnswers.push({ delivered: true });
    await give(delivered);
    f.clock.now += 60000;
    f.runtime.exit('p1');
    await f.sessions().end(closed, { achieved: true, summary: '查完了' });
    await f.sessions().close(closed);
    for (const session of [waiting, stuck, working, idle]) await give(session);
    endTurn(f, 'p6', '看完了');
    f.runtime.emit('p3', { type: 'request.opened', request: openRequest });
    f.runtime.emit('p4', { type: 'stuck' });
    await f.settle();

    const all = { suspended, closed, waiting, stuck, working, idle, delivered };
    const ids = [...Object.values(all), 'no-such-session'];
    const compare = async () => {
      const standings = await f.sessions().standings(ids);
      assert.equal(standings.size, Object.keys(all).length);
      for (const [name, id] of Object.entries(all)) {
        const { status, report, lastActiveAt } = await f.sessions().get(id);
        assert.deepEqual(standings.get(id), { status, ...(report && { report }), lastActiveAt }, name);
      }
      return Object.fromEntries(Object.entries(all).map(([name, id]) => [name, standings.get(id)!.status]));
    };
    assert.deepEqual(await compare(), {
      suspended: 'suspended',
      closed: 'closed',
      waiting: 'waiting',
      stuck: 'stuck',
      working: 'working',
      idle: 'idle',
      delivered: 'working',
    });
    assert.deepEqual((await f.sessions().standings([closed])).get(closed)!.report, {
      achieved: true,
      summary: '查完了',
    });
    assert.equal((await f.sessions().standings([])).size, 0);

    // The machine is away for longer than the grace: the sessions with work on it are stuck.
    f.sessions().unavailable('m', 'machine_offline', '机器 m 的客户端不在线');
    f.clock.now += 31000;
    await f.sessions().tick();
    await f.settle();
    const { working: away, idle: still } = await compare();
    assert.deepEqual([away, still], ['stuck', 'idle']);

    // A record that cannot be read costs the others nothing.
    const db = new DatabaseSync(f.database);
    try {
      db.prepare("update sessions set data = '{' where id = ?").run(idle);
    } finally {
      db.close();
    }
    const left = await f.sessions().standings([idle, working]);
    assert.deepEqual([...left.keys()], [working]);
  } finally {
    f.close();
  }
});

test('an input with a full text gives the agent the one that the layer above allows as the input goes to it, not as it came: after waiting on a request, over a restart and at a delivery that is tried again, once each', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    const typed = () => f.runtime.typed.map(([, input]) => input.text);
    const event = (id: string) => ({ id, text: '有变化', full: '评审人说：改一下' });
    // The agent waits on a request, so that the inputs wait in the session.
    const hold = async (id: string) => {
      f.runtime.emit('p1', { type: 'request.opened', request: { ...openRequest, id } });
      await f.settle();
    };
    const answer = async (id: string) => {
      const [request] = (await f.sessions().get(session)).requests;
      assert.equal(request.id, id);
      await f.sessions().answer(session, request, { decision: 'allow' });
      await f.settle();
    };
    await f.sessions().send(session, event('i1'));
    await f.settle();
    assert.deepEqual(typed(), ['有变化'], 'nobody reads the full text unless the layer above says so');

    f.fullReaders.add(session);
    await f.sessions().send(session, event('i2'));
    await f.settle();
    assert.deepEqual(typed().slice(1), ['评审人说：改一下']);

    // The agent may no longer read it by the time that the input goes, also after a restart meanwhile; the same input again adds nothing.
    await hold('q1');
    await f.sessions().send(session, event('i3'));
    await f.settle();
    f.fullReaders.delete(session);
    await f.restart();
    assert.equal(await f.sessions().send(session, event('i3')), false);
    await answer('q1');
    assert.deepEqual(typed().slice(2), ['有变化']);

    await hold('q2');
    await f.sessions().send(session, event('i4'));
    f.fullReaders.add(session);
    await answer('q2');
    assert.deepEqual(typed().slice(3), ['评审人说：改一下']);

    // A delivery that did not reach the machine goes again under its id, with the text that the agent may read by then.
    f.runtime.deliverAnswers.push(coded('runtime_unreachable', '运行时不可用'));
    await f.sessions().send(session, event('i5'));
    await f.settle();
    assert.equal(typed().length, 4);
    f.fullReaders.delete(session);
    await f.sessions().tick();
    await f.settle();
    assert.deepEqual(typed().slice(4), ['有变化']);
  } finally {
    f.close();
  }
});

test('the session keeps the full text of an input only while the input waits, and its input event holds what the agent could read as the input came', async () => {
  const f = sessionFixture();
  try {
    const session = await opened(f);
    await f.sessions().send(session, { id: 'i1', text: '有变化', full: '评审人说：改一下' });
    await f.settle();
    f.fullReaders.add(session);
    await f.sessions().send(session, { id: 'i2', text: '又有变化', full: '评审人说：可以了' });
    await f.settle();
    const { events } = await f.sessions().events([session], { types: ['input'], limit: 10 });
    assert.deepEqual(
      events.map((e) => e.type === 'input' && e.text),
      ['有变化', '评审人说：可以了'],
    );
    const db = new DatabaseSync(f.database);
    const rows = db.prepare('select * from session_inputs').all();
    db.close();
    assert.equal(rows.length, 2);
    assert.ok(!JSON.stringify(rows).includes('评审人说'));
  } finally {
    f.close();
  }
});

test('a reused request number after a runtime restart rejects the old answer even in the same millisecond', async (t) => {
  const f = sessionFixture();
  t.after(f.close);
  const session = await takenOver(f);
  const waiting = async () => (await f.sessions().get(session)).requests[0];
  f.runtime.emit('p1', { type: 'request.opened', request: openRequest });
  await f.settle();
  const first = await waiting();
  f.runtime.restart('p1');
  await f.settle();
  await f.restart();
  f.runtime.emit('p2', { type: 'request.opened', request: openRequest });
  await f.settle();
  const second = await waiting();
  await assert.rejects(f.sessions().answer(session, first, { decision: 'allow' }), { code: 'request_not_found' });
  assert.deepEqual(f.runtime.answers, []);
  assert.notEqual(second.openedAt, first.openedAt);
  await f.sessions().answer(session, second, { decision: 'deny' });
  assert.deepEqual(f.runtime.answers, [['p2', 'q1', { decision: 'deny' }]]);
});

function holdInterrupt(f: Fixture) {
  const ack = Promise.withResolvers<void>();
  const interrupt = f.runtime.interrupt.bind(f.runtime);
  f.runtime.interrupt = async (process) => {
    await interrupt(process);
    return ack.promise;
  };
  return ack;
}

for (const result of ['success', 'failure', 'timeout', 'restart', 'exit']) {
  test('a late interrupt is confined to the first turn on ' + result, async (t) => {
    const f = sessionFixture();
    t.after(() => f.close());
    const session = await opened(f);
    const send = async (id: string) => {
      await f.sessions().send(session, { id, text: id }, { replyTo: { external: 'initiator' } });
      await f.settle();
    };
    const fail = (message: string) =>
      f.runtime.endTurn('p1', f.runtime.turnInput('p1'), undefined, { error: { message, category: 'service' } });
    const errors = async () =>
      (await f.events('initiator')).flatMap((e) =>
        e.type === 'turn.ended' && e.error ? [[e.inputs[0], e.error.message]] : [],
      );
    await send('first');
    const ack = holdInterrupt(f);
    const pending = f.sessions().interrupt(session);
    await until(() => f.runtime.interrupts.length === 1);
    fail('quota');
    await f.settle();
    assert.deepEqual(await errors(), []);
    if (result === 'exit') {
      f.runtime.exit('p1');
      await f.settle();
    }
    if (result === 'restart') await f.restart();
    await send('second');
    const process = result === 'exit' ? 'p2' : 'p1';
    if (result === 'failure' || result === 'timeout') {
      if (result === 'failure') ack.reject(Error('rejected'));
      else {
        assert.ok(f.waits.length);
        f.fireTimers();
      }
      await assert.rejects(pending);
      ack.resolve();
    } else {
      ack.resolve();
      await pending;
    }
    f.runtime.endTurn(process, f.runtime.turnInput(process), undefined, {
      error: { message: 'network', category: 'network' },
    });
    await f.settle();
    const expected = result === 'success' || result === 'exit' ? [] : [['first', 'quota']];
    assert.deepEqual(await errors(), [...expected, ['second', 'network']]);
    await f.restart();
    assert.deepEqual(await errors(), [...expected, ['second', 'network']]);
  });
}
test('a pending interrupt lets subsequent errors and final replies through before failure', async (t) => {
  const f = sessionFixture();
  t.after(() => f.close());
  const session = await opened(f);
  const { session: consumer } = await f.sessions().open(spec);
  const send = async (id: string) => {
    await f.sessions().send(session, { id, text: id }, { replyTo: { session: consumer } });
    await f.settle();
  };
  const fail = (message: string) =>
    f.runtime.endTurn('p1', f.runtime.turnInput('p1'), undefined, { error: { message, category: message } });
  const typed = () => f.runtime.typed.filter(([p]) => p === 'p2').map(([, input]) => input.text);
  await send('first');
  const ack = holdInterrupt(f);
  const pending = f.sessions().interrupt(session);
  await until(() => f.runtime.interrupts.length === 1);
  fail('quota');
  await f.settle();
  await send('second');
  fail('network');
  await f.settle();
  await send('third');
  endTurn(f, 'p1', 'Recovered');
  await f.settle();
  assert.equal(typed().length, 2);
  assert.match(typed()[0], /网络错误/);
  assert.match(typed()[1], /Recovered/);
  ack.reject(Error('rejected'));
  await assert.rejects(pending, /rejected/);
  await f.settle();
  assert.equal(typed().length, 3);
  assert.match(typed()[2], /额度用完/);
});

for (const adopted of [true, false])
  test(
    'an interrupt still owns its pending error while ' + (adopted ? 'an adopted agent exits' : 'the session closes'),
    async (t) => {
      const f = sessionFixture();
      t.after(() => f.close());
      const { session } = await f
        .sessions()
        .open(adopted ? { ...spec, agent: { machine: 'm', adopt: 'pane-1' } } : spec);
      await f.sessions().subscribe(session, { external: 'run' }, allTypes);
      await f.sessions().send(session, { id: 'i1', text: 'start' });
      await f.settle();
      const ack = holdInterrupt(f);
      const pending = f.sessions().interrupt(session);
      await until(() => f.runtime.interrupts.length === 1);
      f.runtime.endTurn('p1', f.runtime.turnInput('p1'), undefined, { error: { message: 'quota', category: 'quota' } });
      await f.settle();
      const close = adopted ? f.runtime.exit('p1') : f.sessions().close(session);
      if (!adopted) await until(() => f.runtime.closes.length > 0);
      await new Promise((resolve) => setImmediate(resolve));
      ack.resolve();
      await pending;
      await close;
      await f.settle();
      const events = await f.events('run');
      const ends = events.filter((e) => e.type === 'turn.ended');
      assert.equal(ends.length, 1);
      assert.equal(ends[0].interrupted, true);
      assert.equal(ends[0].error, undefined);
      assert.equal(events.at(-1)?.type, 'closed');
    },
  );
