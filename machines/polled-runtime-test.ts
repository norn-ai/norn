import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PolledRuntimes } from './polled-runtime.ts';
import { machineRuntime } from './machine-runtime.ts';
import { fakeRuntimes } from '../testing/fake-runtime.ts';
import { assert, coded, runtimeCall } from '../testing/fixtures.ts';
import { available, body } from '../testing/events.ts';
import type { Machine } from '../store/state.ts';
import type { ListedAgent } from './runtime.ts';
import type { StartSpec } from './agent-runtime.ts';

// The polled runtime of machine m over the in-memory runtime rt (see fakeRuntimes), with its records in a database of a temporary
// directory. poll() hands it the list of rt as the control plane's poll does, and pollWith(list) a list that the test gives, which may differ
// from what a fresh list shows. restart() makes a new one over the same database, as after a restart of the control plane. f.launched
// records what prepareLaunch got; it resumes the conversations in launch.resumable, and rejects with launch.fail when that is set.
// f.machineRuntime is the runtime of the machine itself, which starts agents that the polled runtime knows nothing of.
function runtimeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'norn-polled-runtime-'));
  const database = path.join(dir, 'tasks.db');
  const rt = fakeRuntimes();
  const m: Machine = { id: 'm', name: 'machine-b', enabled: true };
  const launched: object[] = [];
  const launch = { fail: undefined as Error | undefined, resumable: [] as string[] };
  const runtime = machineRuntime(runtimeCall(rt));
  const make = () =>
    new PolledRuntimes({
      runtime,
      prepareLaunch: async (_m, params) => {
        launched.push(params);
        await null;
        if (launch.fail) throw launch.fail;
        const resumed = params.resume !== undefined && launch.resumable.includes(params.resume);
        const resuming = resumed ? ['--resume', params.resume!] : [];
        return { args: ['--permission-mode', 'dontAsk', ...resuming], resumed };
      },
      machine: (id) => {
        if (id !== m.id) throw Error('机器连接不存在');
        return m;
      },
      database,
      now: () => 1000,
    });
  let runtimes = make();
  return {
    rt,
    m,
    machineRuntime: runtime,
    launched,
    launch,
    restart() {
      runtimes = make();
    },
    runtime: () => runtimes.of(m.id),
    runtimes: () => runtimes,
    poll: () => runtimes.observe(m, rt.agents),
    pollWith: (agents: ListedAgent[]) => runtimes.observe(m, agents),
    agent: (ref = 'a1') => rt.agents.find((a) => a.ref === ref)!,
    events: (after?: string) => available((signal) => runtimes.of(m.id).events(after, { signal })),
    prompts: () => rt.calls.filter((c) => c[0] === 'prompt').map((c) => c[1].text),
    close: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}
type Fixture = ReturnType<typeof runtimeFixture>;

const spec: StartSpec = {
  kind: 'claude',
  cwd: '/w/run',
  title: '分级',
  group: '接口运行',
  permissionMode: 'dontAsk',
  instructions: '先查知识库',
};

// The bodies of the events after cursor after.
const bodies = async (f: Fixture, after?: string) => (await f.events(after)).map(body);

// The cursor of the latest event so far, after which a test reads what comes next.
async function latest(f: Fixture) {
  const events = await f.events();
  return events.at(-1)?.cursor;
}

// Starts a process of spec and resolves to it, with the cursor after its started event.
async function started(f: Fixture) {
  const { process } = await f.runtime().start(spec);
  return { process, cursor: await latest(f) };
}

// Adds reply text to agent ref as the runtime reports it.
function reply(f: Fixture, text: string, ref = 'a1') {
  const replies = f.rt.replies[ref] ?? [];
  f.rt.replies[ref] = [...replies, { seq: replies.length + 1, text }];
  f.agent(ref).replySeq = replies.length + 1;
}

// Ends the turn of agent ref as the runtime reports it: the agent is done at the next state, with reply text when it is given.
function endTurn(f: Fixture, text?: string, ref = 'a1') {
  if (text !== undefined) reply(f, text, ref);
  const agent = f.agent(ref);
  agent.status = 'done';
  agent.stateSeq += 1;
}

// Sets agent ref working at the next state, as after a prompt.
function work(f: Fixture, ref = 'a1') {
  const agent = f.agent(ref);
  agent.status = 'working';
  agent.stateSeq += 1;
}

const offline = () => coded('client_offline', '机器 machine-b 的客户端不在线');

test('a start prepares the launch of the kind, starts and claims the agent, and reports it started', async () => {
  const f = runtimeFixture();
  try {
    const { process } = await f.runtime().start(spec);
    assert.deepEqual(f.launched, [{ kind: 'claude', permissionMode: 'dontAsk', dir: '/w/run', prompt: '先查知识库' }]);
    assert.deepEqual(
      f.rt.calls.map((c) => c[0]),
      ['start', 'claim'],
    );
    const { cwd, group, title, command } = f.rt.calls[0][1];
    assert.deepEqual(
      { cwd, group, title, command },
      {
        cwd: '/w/run',
        group: '接口运行',
        title: '分级',
        command: ['--permission-mode', 'dontAsk'],
      },
    );
    assert.equal(f.agent().claimed, true);
    const events = await f.events();
    assert.deepEqual(events.map(body), [{ type: 'started', kind: 'claude', cwd: '/w/run' }]);
    assert.equal(events[0].process, process);
  } finally {
    f.close();
  }
});

test('a start that resumes a conversation reports it with started; one that cannot resume it starts a new conversation', async () => {
  const f = runtimeFixture();
  try {
    f.launch.resumable = ['conv-1'];
    await f.runtime().start({ ...spec, resume: 'conv-1' });
    await f.runtime().start({ ...spec, resume: 'conv-0' });
    assert.deepEqual(await bodies(f), [
      { type: 'started', kind: 'claude', cwd: '/w/run', resume: 'conv-1' },
      { type: 'started', kind: 'claude', cwd: '/w/run' },
    ]);
  } finally {
    f.close();
  }
});

test('a start does not resume a conversation that a live agent of the same kind on the machine is on, since two agents would write over each other: it starts a new conversation', async () => {
  const f = runtimeFixture();
  try {
    f.launch.resumable = ['conv-1', 'conv-2'];
    // Someone went on with conv-1 by hand in a terminal; the agent on conv-2 is of another kind.
    const outside = { cwd: '/w/run', group: 'g', title: '终端里的', command: [] };
    await f.machineRuntime.start(f.m, { ...outside, kind: 'claude', name: 'mine' });
    f.agent('a1').session = 'conv-1';
    await f.machineRuntime.start(f.m, { ...outside, kind: 'codex', name: 'other' });
    f.agent('a2').session = 'conv-2';
    await f.runtime().start({ ...spec, resume: 'conv-1' });
    await f.runtime().start({ ...spec, resume: 'conv-2' });
    assert.deepEqual(
      f.launched.map((params) => (params as { resume?: string }).resume),
      [undefined, 'conv-2'],
    );
    assert.deepEqual(await bodies(f), [
      { type: 'started', kind: 'claude', cwd: '/w/run' },
      { type: 'started', kind: 'claude', cwd: '/w/run', resume: 'conv-2' },
    ]);
  } finally {
    f.close();
  }
});

test('a start resumes a conversation that only an agent on its way out is on: one that this runtime abandoned and that still holds its claim, or one whose close is under way', async () => {
  const f = runtimeFixture();
  try {
    f.launch.resumable = ['conv-1', 'conv-2', 'conv-3'];
    const old = { kind: 'claude' as const, cwd: '/w/old', group: 'g', title: '旧的话题', command: [] };
    // Agents that the previous version of the control plane started on conv-1 and conv-3, which the migration abandoned before any poll.
    // The one on conv-3 lost its claim, so its reference may name someone else's agent by now, which no poll will close.
    await f.machineRuntime.start(f.m, { ...old, name: 'topic-1' });
    Object.assign(f.agent('a1'), { session: 'conv-1', claimed: true });
    await f.machineRuntime.start(f.m, { ...old, name: 'topic-3' });
    Object.assign(f.agent('a2'), { session: 'conv-3', claimed: false });
    f.runtimes().abandon(f.m.id, 'a1');
    f.runtimes().abandon(f.m.id, 'a2');
    await f.runtime().start({ ...spec, resume: 'conv-1' });
    await f.runtime().start({ ...spec, resume: 'conv-3' });

    // An agent of this runtime on conv-2 whose close is under way.
    const { process } = await f.runtime().start(spec);
    f.agent('a5').session = 'conv-2';
    let release = () => {};
    let closing = false;
    f.rt.on.close = async (params, run) => {
      closing = true;
      await new Promise<void>((resolve) => (release = resolve));
      return run(params);
    };
    const closed = f.runtime().close(process);
    while (!closing) await null;
    await f.runtime().start({ ...spec, resume: 'conv-2' });
    release();
    await closed;

    assert.deepEqual(
      f.launched.map((params) => (params as { resume?: string }).resume),
      ['conv-1', undefined, undefined, 'conv-2'],
    );
    const starts = (await bodies(f)).filter((e) => e.type === 'started');
    assert.deepEqual(
      starts.map((e) => (e as { resume?: string }).resume),
      ['conv-1', undefined, undefined, 'conv-2'],
    );
  } finally {
    f.close();
  }
});

test('a start that fails leaves no agent and no process: the launch, the start and the claim failing alike', async () => {
  const f = runtimeFixture();
  try {
    f.launch.fail = Error('目录不存在');
    await assert.rejects(f.runtime().start(spec), { code: 'start_failed' });
    f.launch.fail = undefined;
    f.rt.on.start = () => {
      throw coded('runtime_refused', 'herdr 拒绝了');
    };
    await assert.rejects(f.runtime().start(spec), { code: 'start_failed' });
    f.rt.on.claim = () => {
      throw coded('agent_not_found', '没有这个 Agent');
    };
    await assert.rejects(f.runtime().start(spec), { code: 'start_failed' });
    assert.deepEqual(f.rt.agents, []);
    f.rt.down = offline();
    await assert.rejects(f.runtime().start(spec), { code: 'machine_offline' });
    assert.deepEqual(await f.events(), []);
  } finally {
    f.close();
  }
});

test('a start that a restart cut short has its agent closed by the next poll of its machine', async () => {
  const f = runtimeFixture();
  try {
    // The claim never answers: the control plane stops in the middle of the start.
    let claiming = false;
    f.rt.on.claim = () => {
      claiming = true;
      return new Promise(() => {});
    };
    void f.runtime().start(spec);
    while (!claiming) await null;
    f.restart();
    f.rt.down = offline();
    await f.poll();
    assert.equal(f.rt.agents.length, 1);
    f.rt.down = undefined;
    await f.poll();
    assert.deepEqual(f.rt.agents, []);
    assert.deepEqual(await f.events(), []);
  } finally {
    f.close();
  }
});

test('a delivered input gives its turn start, its replies and its turn end, in that order, and polls after the end give nothing more', async () => {
  const f = runtimeFixture();
  try {
    const { process, cursor } = await started(f);
    assert.deepEqual(await f.runtime().deliver(process, { id: 'in-1', text: '看一下原因' }), { delivered: true });
    assert.deepEqual(f.prompts(), ['看一下原因']);
    work(f);
    await f.poll();
    endTurn(f, '原因是 token 为空');
    await f.poll();
    await f.poll();
    await f.poll();
    assert.deepEqual(await bodies(f, cursor), [
      { type: 'turn.started', input: 'in-1' },
      { type: 'reply', text: '原因是 token 为空' },
      { type: 'turn.ended', input: 'in-1' },
    ]);
  } finally {
    f.close();
  }
});

test('a reply that the runtime cut says so, so that a view can tell the reader that the rest is in the terminal', async () => {
  const f = runtimeFixture();
  try {
    const { process, cursor } = await started(f);
    await f.runtime().deliver(process, { id: 'in-1', text: '把日志贴出来' });
    work(f);
    await f.poll();
    f.rt.replies['a1'] = [{ seq: 1, text: '日志的开头', truncated: true }];
    f.agent('a1').replySeq = 1;
    endTurn(f, '短的回复');
    await f.poll();
    assert.deepEqual(await bodies(f, cursor), [
      { type: 'turn.started', input: 'in-1' },
      { type: 'reply', text: '日志的开头', truncated: true },
      { type: 'reply', text: '短的回复' },
      { type: 'turn.ended', input: 'in-1' },
    ]);
  } finally {
    f.close();
  }
});

test('an input id is typed at most once: delivering it again answers as the first time did, also after a restart', async () => {
  const f = runtimeFixture();
  try {
    const { process } = await started(f);
    assert.deepEqual(await f.runtime().deliver(process, { id: 'in-1', text: '第一条' }), { delivered: true });
    assert.deepEqual(await f.runtime().deliver(process, { id: 'in-1', text: '第一条' }), { delivered: true });
    f.restart();
    assert.deepEqual(await f.runtime().deliver(process, { id: 'in-1', text: '第一条' }), { delivered: true });
    assert.deepEqual(f.prompts(), ['第一条']);
  } finally {
    f.close();
  }
});

test('a turn that ends without a reply ends once two polls see it at the same state, and a reply that comes with the second poll comes before its end', async () => {
  const f = runtimeFixture();
  try {
    const { process, cursor } = await started(f);
    await f.runtime().deliver(process, { id: 'in-1', text: '第一条' });
    endTurn(f);
    await f.poll();
    assert.deepEqual(await bodies(f, cursor), [{ type: 'turn.started', input: 'in-1' }]);
    await f.poll();
    assert.deepEqual(await bodies(f, cursor), [
      { type: 'turn.started', input: 'in-1' },
      { type: 'turn.ended', input: 'in-1' },
    ]);

    // The second turn: the idle state shows a poll before the reply that ended it.
    const ended = await latest(f);
    await f.runtime().deliver(process, { id: 'in-2', text: '第二条' });
    endTurn(f);
    await f.poll();
    reply(f, '晚到的回复');
    await f.poll();
    assert.deepEqual(await bodies(f, ended), [
      { type: 'turn.started', input: 'in-2' },
      { type: 'reply', text: '晚到的回复' },
      { type: 'turn.ended', input: 'in-2' },
    ]);
  } finally {
    f.close();
  }
});

test('after a restart between polls, the events after a saved cursor are given again and the positions go on: no reply twice, none lost', async () => {
  const f = runtimeFixture();
  try {
    const { process } = await started(f);
    await f.runtime().deliver(process, { id: 'in-1', text: '第一条' });
    work(f);
    reply(f, '先看了日志');
    await f.poll();
    const before = await f.events();
    assert.deepEqual(before.map(body), [
      { type: 'started', kind: 'claude', cwd: '/w/run' },
      { type: 'turn.started', input: 'in-1' },
      { type: 'reply', text: '先看了日志' },
    ]);
    // The reader saved the cursor of the turn start only, so what came after it is given again after the restart.
    const saved = before[1].cursor;
    f.restart();
    endTurn(f, '修好了');
    await f.poll();
    assert.deepEqual(await bodies(f, saved), [
      { type: 'reply', text: '先看了日志' },
      { type: 'reply', text: '修好了' },
      { type: 'turn.ended', input: 'in-1' },
    ]);
  } finally {
    f.close();
  }
});

test('a process that a fresh list confirms gone exits without ending its turn; one that only a poll misses goes on', async () => {
  const f = runtimeFixture();
  try {
    const { process, cursor } = await started(f);
    await f.runtime().deliver(process, { id: 'in-1', text: '第一条' });
    work(f);
    await f.pollWith([]);
    assert.deepEqual(await bodies(f, cursor), [{ type: 'turn.started', input: 'in-1' }]);
    // A fresh list that cannot be read says nothing either.
    f.rt.down = offline();
    await f.pollWith([]);
    f.rt.down = undefined;
    assert.deepEqual(await bodies(f, cursor), [{ type: 'turn.started', input: 'in-1' }]);
    f.rt.agents = [];
    await f.poll();
    await f.poll();
    assert.deepEqual(await bodies(f, cursor), [
      { type: 'turn.started', input: 'in-1' },
      { type: 'exited', reason: 'gone' },
    ]);
    assert.deepEqual(await f.runtime().deliver(process, { id: 'in-2', text: '第二条' }), {
      delivered: false,
      reason: 'gone',
    });
  } finally {
    f.close();
  }
});

test('an agent that loses the claim has exited, even while the runtime still lists it', async () => {
  const f = runtimeFixture();
  try {
    const { cursor } = await started(f);
    f.agent().claimed = false;
    await f.poll();
    assert.deepEqual(await bodies(f, cursor), [{ type: 'exited', reason: 'gone' }]);
  } finally {
    f.close();
  }
});

test('a request that the agent waits on opens with its details and closes when the agent no longer waits on it', async () => {
  const f = runtimeFixture();
  try {
    const { process, cursor } = await started(f);
    await f.runtime().deliver(process, { id: 'in-1', text: '跑一下测试' });
    work(f);
    f.rt.requests.a1 = [
      { id: 7, kind: 'permission', toolName: 'Bash', inputPreview: 'npm test', decisions: ['allow', 'deny'] },
    ];
    f.agent().requestIds = [7];
    await f.poll();
    await f.poll();
    f.rt.requests.a1 = [];
    f.agent().requestIds = [];
    await f.poll();
    assert.deepEqual(await bodies(f, cursor), [
      { type: 'turn.started', input: 'in-1' },
      {
        type: 'request.opened',
        request: {
          id: '7',
          kind: 'permission',
          toolName: 'Bash',
          inputPreview: 'npm test',
          decisions: ['allow', 'deny'],
        },
      },
      { type: 'request.closed', request: '7', how: 'withdrawn' },
    ]);
  } finally {
    f.close();
  }
});

test('a question that the agent asks opens with its questions, their headers and their options with what each means', async () => {
  const f = runtimeFixture();
  try {
    const { cursor } = await started(f);
    work(f);
    f.rt.requests.a1 = [
      {
        id: 3,
        kind: 'question',
        toolName: 'AskUserQuestion',
        inputPreview: '',
        questions: [
          {
            question: '用哪个分支？',
            header: '分支',
            options: [{ label: 'main' }, { label: 'dev', description: '日常' }],
            multiSelect: false,
          },
        ],
      },
    ];
    f.agent().requestIds = [3];
    await f.poll();
    const opened = (await bodies(f, cursor)).filter((e) => e.type === 'request.opened');
    assert.deepEqual(opened, [
      {
        type: 'request.opened',
        request: {
          id: '3',
          kind: 'question',
          toolName: 'AskUserQuestion',
          inputPreview: '',
          questions: [
            {
              question: '用哪个分支？',
              header: '分支',
              options: [{ label: 'main' }, { label: 'dev', description: '日常' }],
              multiple: false,
            },
          ],
        },
      },
    ]);
  } finally {
    f.close();
  }
});

test('an answer reaches the agent and its request closes as answered; an answer to a request that is gone is refused', async () => {
  const f = runtimeFixture();
  try {
    const { process, cursor } = await started(f);
    await f.runtime().deliver(process, { id: 'in-1', text: '跑一下测试' });
    work(f);
    f.rt.requests.a1 = [
      { id: 7, kind: 'permission', toolName: 'Bash', inputPreview: 'npm test', decisions: ['allow', 'deny'] },
    ];
    f.agent().requestIds = [7];
    await f.poll();
    await f.runtime().answer(process, '7', { decision: 'allow', message: '可以' });
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'answer'),
      [['answer', { agent: 'a1', request: 7, answer: { decision: 'allow', message: '可以' } }]],
    );
    f.agent().requestIds = [];
    await f.poll();
    assert.deepEqual(
      (await bodies(f, cursor)).filter((e) => e.type === 'request.closed'),
      [{ type: 'request.closed', request: '7', how: 'answered' }],
    );
    await assert.rejects(f.runtime().answer(process, '7', { decision: 'allow' }), { code: 'request_not_found' });
  } finally {
    f.close();
  }
});

test('an interrupt reaches the agent of a process, and not that of a process that exited', async () => {
  const f = runtimeFixture();
  try {
    const { process } = await started(f);
    await f.runtime().interrupt(process);
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'interrupt'),
      [['interrupt', { agent: 'a1' }]],
    );
    await f.runtime().close(process);
    await assert.rejects(f.runtime().interrupt(process), { code: 'process_not_found' });
  } finally {
    f.close();
  }
});

test('the tool calls of the agent are reported in their turn, the start and the end of a call paired by its id', async () => {
  const f = runtimeFixture();
  try {
    const { process, cursor } = await started(f);
    await f.runtime().deliver(process, { id: 'in-1', text: '跑一下测试' });
    work(f);
    f.rt.toolCalls.a1 = [{ seq: 1, callId: 'c1', phase: 'start', toolName: 'Bash', title: 'npm test' }];
    f.agent().toolCallSeq = 1;
    await f.poll();
    f.rt.toolCalls.a1.push({ seq: 2, callId: 'c1', phase: 'end', toolName: 'Bash', failed: true });
    f.rt.toolCalls.a1.push({ seq: 3, callId: 'c2', phase: 'start', toolName: 'Read' });
    f.rt.toolCalls.a1.push({ seq: 4, callId: 'c2', phase: 'end', toolName: 'Read' });
    f.agent().toolCallSeq = 4;
    endTurn(f, '测试没过');
    await f.poll();
    assert.deepEqual(await bodies(f, cursor), [
      { type: 'turn.started', input: 'in-1' },
      { type: 'tool', call: 'c1', phase: 'start', name: 'Bash', title: 'npm test' },
      { type: 'tool', call: 'c1', phase: 'end', name: 'Bash', failed: true },
      { type: 'tool', call: 'c2', phase: 'start', name: 'Read' },
      { type: 'tool', call: 'c2', phase: 'end', name: 'Read' },
      { type: 'reply', text: '测试没过' },
      { type: 'turn.ended', input: 'in-1' },
    ]);
  } finally {
    f.close();
  }
});

test('tool calls that cannot be read hold up nothing else of the agent: its replies and the end of its turn come, and the calls come once they can be read', async () => {
  const f = runtimeFixture();
  const unreadable = () => {
    f.rt.on.toolCalls = () => {
      throw coded('unsupported', '这种 Agent 读不了工具调用');
    };
  };
  try {
    const { process, cursor } = await started(f);
    await f.runtime().deliver(process, { id: 'in-1', text: '跑一下测试' });
    work(f);
    f.rt.toolCalls.a1 = [
      { seq: 1, callId: 'c1', phase: 'start', toolName: 'Bash', title: 'npm test' },
      { seq: 2, callId: 'c1', phase: 'end', toolName: 'Bash' },
    ];
    f.agent().toolCallSeq = 2;
    unreadable();
    reply(f, '在跑测试');
    await f.poll();
    unreadable();
    endTurn(f, '测试过了');
    await f.poll();
    assert.deepEqual(await bodies(f, cursor), [
      { type: 'turn.started', input: 'in-1' },
      { type: 'reply', text: '在跑测试' },
      { type: 'reply', text: '测试过了' },
      { type: 'turn.ended', input: 'in-1' },
    ]);
    const before = await latest(f);
    await f.poll();
    assert.deepEqual(await bodies(f, before), [
      { type: 'tool', call: 'c1', phase: 'start', name: 'Bash', title: 'npm test' },
      { type: 'tool', call: 'c1', phase: 'end', name: 'Bash' },
    ]);
  } finally {
    f.close();
  }
});
test('an input given into the running turn is typed while the agent works and ends with that turn; it waits like any other while the agent waits on a request or on its terminal', async () => {
  const f = runtimeFixture();
  try {
    const { process, cursor } = await started(f);
    await f.runtime().deliver(process, { id: 'in-1', text: '看一下原因' });
    work(f);
    await f.poll();
    assert.deepEqual(await f.runtime().deliver(process, { id: 'in-2', text: '顺便看看日志' }), {
      delivered: false,
      reason: 'busy',
    });
    const into = { intoRunningTurn: true };
    assert.deepEqual(await f.runtime().deliver(process, { id: 'in-2', text: '顺便看看日志' }, into), {
      delivered: true,
    });
    assert.deepEqual(await f.runtime().deliver(process, { id: 'in-2', text: '顺便看看日志' }, into), {
      delivered: true,
    });
    // The agent took the input into its turn: two polls at the same state end the turn, since the first idle may be the short one
    // between the turn and the input that waits in the terminal.
    endTurn(f, '原因是 token 为空，日志里也是');
    await f.poll();
    await f.poll();
    assert.deepEqual(await bodies(f, cursor), [
      { type: 'turn.started', input: 'in-1' },
      { type: 'reply', text: '原因是 token 为空，日志里也是' },
      { type: 'turn.ended', input: 'in-1', joined: ['in-2'] },
    ]);

    // A request of the next turn keeps the input from the agent, and so does a confirmation in its terminal.
    await f.runtime().deliver(process, { id: 'in-3', text: '修一下' });
    work(f);
    f.rt.requests.a1 = [{ id: 1, kind: 'permission', toolName: 'Bash', inputPreview: 'ls', decisions: ['allow'] }];
    f.agent().requestIds = [1];
    await f.poll();
    assert.deepEqual(await f.runtime().deliver(process, { id: 'in-4', text: '再补一句' }, into), {
      delivered: false,
      reason: 'waiting',
    });
    f.rt.requests.a1 = [];
    f.agent().requestIds = [];
    f.agent().status = 'blocked';
    f.agent().stateSeq += 1;
    await f.poll();
    await f.poll();
    assert.deepEqual(await f.runtime().deliver(process, { id: 'in-4', text: '再补一句' }, into), {
      delivered: false,
      reason: 'waiting',
    });
    // An idle agent gets it as the input of a turn of its own.
    f.agent().status = 'working';
    f.agent().stateSeq += 1;
    endTurn(f, '修好了');
    await f.poll();
    const ended = await latest(f);
    assert.deepEqual(await f.runtime().deliver(process, { id: 'in-4', text: '再补一句' }, into), { delivered: true });
    assert.deepEqual(await bodies(f, ended), [{ type: 'turn.started', input: 'in-4' }]);
    assert.deepEqual(f.prompts(), ['看一下原因', '顺便看看日志', '修一下', '再补一句']);
  } finally {
    f.close();
  }
});

test('an input given into the running turn ends with the turn in which the agent handles it, also when the agent sits idle for a moment between the turn and that input', async () => {
  const f = runtimeFixture();
  try {
    const { process, cursor } = await started(f);
    await f.runtime().deliver(process, { id: 'in-1', text: '看一下原因' });
    work(f);
    await f.poll();
    await f.runtime().deliver(process, { id: 'in-2', text: '顺便看看日志' }, { intoRunningTurn: true });
    // The agent ends its turn and a poll sees it idle, just before it takes the input that waited in its terminal.
    endTurn(f, '原因是 token 为空');
    await f.poll();
    work(f);
    await f.poll();
    endTurn(f, '日志里也是');
    await f.poll();
    await f.poll();
    assert.deepEqual(await bodies(f, cursor), [
      { type: 'turn.started', input: 'in-1' },
      { type: 'reply', text: '原因是 token 为空' },
      { type: 'reply', text: '日志里也是' },
      { type: 'turn.ended', input: 'in-1', joined: ['in-2'] },
    ]);
  } finally {
    f.close();
  }
});

test('an attach claims an agent that norn did not start and follows it from where it is: its earlier replies and tool calls are not reported, the requests it waits on and its turn under way are', async () => {
  const f = runtimeFixture();
  try {
    await f.machineRuntime.start(f.m, {
      kind: 'codex',
      name: 'mine',
      cwd: '/home/u/notes',
      group: 'g',
      title: '我的 Agent',
      command: [],
    });
    const agent = f.agent();
    agent.cwd = '/home/u/notes';
    reply(f, '以前说的');
    f.rt.toolCalls.a1 = [{ seq: 1, callId: 'c0', phase: 'start', toolName: 'Read' }];
    agent.toolCallSeq = 1;
    f.rt.requests.a1 = [{ id: 2, kind: 'permission', toolName: 'Bash', inputPreview: 'rm x', decisions: ['allow'] }];
    agent.requestIds = [2];
    work(f);
    const { process } = await f.runtime().attach('a1');
    assert.equal(agent.claimed, true);
    assert.equal(f.runtime().processOf('a1'), process);
    f.rt.toolCalls.a1.push({ seq: 2, callId: 'c0', phase: 'end', toolName: 'Read' });
    agent.toolCallSeq = 2;
    await f.poll();
    f.rt.requests.a1 = [];
    agent.requestIds = [];
    endTurn(f, '接管以后说的');
    await f.poll();
    const events = await f.events();
    assert.deepEqual(events.map(body), [
      { type: 'started', kind: 'codex', cwd: '/home/u/notes' },
      { type: 'turn.started' },
      { type: 'tool', call: 'c0', phase: 'end', name: 'Read' },
      {
        type: 'request.opened',
        request: { id: '2', kind: 'permission', toolName: 'Bash', inputPreview: 'rm x', decisions: ['allow'] },
      },
      { type: 'request.closed', request: '2', how: 'withdrawn' },
      { type: 'reply', text: '接管以后说的' },
      { type: 'turn.ended' },
    ]);
    for (const event of events) assert.equal(event.process, process);
    // An agent that a process holds already, and one that is not there, are not taken over.
    await assert.rejects(f.runtime().attach('a1'), { code: 'invalid_params' });
    await assert.rejects(f.runtime().attach('a9'), { code: 'start_failed' });
    assert.equal(f.rt.agents.length, 1);
  } finally {
    f.close();
  }
});

test('an attach that a restart cut short lets the agent go on in its terminal: the next poll of its machine releases the claim and closes nothing', async () => {
  const f = runtimeFixture();
  try {
    await f.machineRuntime.start(f.m, {
      kind: 'claude',
      name: 'mine',
      cwd: '/home/u/notes',
      group: 'g',
      title: '我的 Agent',
      command: [],
    });
    // The list after the claim never answers: the control plane stops in the middle of the attach.
    let listing = false;
    f.rt.on.list = () => {
      listing = true;
      return new Promise(() => {});
    };
    void f.runtime().attach('a1');
    while (!listing) await null;
    assert.equal(f.agent().claimed, true);
    f.restart();
    await f.poll();
    assert.deepEqual(
      f.rt.agents.map((a) => [a.ref, a.claimed]),
      [['a1', false]],
    );
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'close'),
      [],
    );
    assert.equal(f.runtime().processOf('a1'), undefined);
    assert.deepEqual(await f.events(), []);
  } finally {
    f.close();
  }
});

test('an agent blocked in its terminal without a request is stuck once two polls see it at the same state, and only once', async () => {
  const f = runtimeFixture();
  try {
    const { cursor } = await started(f);
    const agent = f.agent();
    agent.status = 'blocked';
    agent.stateSeq += 1;
    await f.poll();
    assert.deepEqual(await bodies(f, cursor), []);
    await f.poll();
    await f.poll();
    assert.deepEqual(await bodies(f, cursor), [{ type: 'stuck' }]);
  } finally {
    f.close();
  }
});

test('a turn that someone types in the terminal has a start and an end without an input', async () => {
  const f = runtimeFixture();
  try {
    const { cursor } = await started(f);
    work(f);
    await f.poll();
    endTurn(f, '好的');
    await f.poll();
    assert.deepEqual(await bodies(f, cursor), [
      { type: 'turn.started' },
      { type: 'reply', text: '好的' },
      { type: 'turn.ended' },
    ]);
  } finally {
    f.close();
  }
});

test('deliver keeps an input from an agent that works, waits or has exited, and never types an input twice whose prompt may have reached it', async () => {
  const f = runtimeFixture();
  try {
    const { process } = await started(f);
    await f.runtime().deliver(process, { id: 'in-1', text: '第一条' });
    assert.deepEqual(await f.runtime().deliver(process, { id: 'in-2', text: '第二条' }), {
      delivered: false,
      reason: 'busy',
    });
    // The turn ends, and a request opens before the next input.
    endTurn(f, '完成');
    await f.poll();
    f.rt.requests.a1 = [{ id: 1, kind: 'permission', toolName: 'Bash', inputPreview: 'ls', decisions: ['allow'] }];
    f.agent().requestIds = [1];
    await f.poll();
    assert.deepEqual(await f.runtime().deliver(process, { id: 'in-2', text: '第二条' }), {
      delivered: false,
      reason: 'waiting',
    });
    f.rt.requests.a1 = [];
    f.agent().requestIds = [];
    await f.poll();
    // A client that is offline keeps nothing either, and the same input goes once it is back. (The fake runtime records the call of the
    // offline client too, which never reached an agent.)
    f.rt.down = offline();
    await assert.rejects(f.runtime().deliver(process, { id: 'in-2', text: '第二条' }), { code: 'machine_offline' });
    f.rt.down = undefined;
    assert.deepEqual(await f.runtime().deliver(process, { id: 'in-2', text: '第二条' }), { delivered: true });
    endTurn(f, '也完成了');
    await f.poll();
    // The agent never shows that it started on the prompt: the text may be in its terminal, so it is not typed again.
    f.rt.stalled = ['a1'];
    await assert.rejects(f.runtime().deliver(process, { id: 'in-3', text: '第三条' }), { code: 'timed_out' });
    f.rt.stalled = [];
    await assert.rejects(f.runtime().deliver(process, { id: 'in-3', text: '第三条' }), { code: 'timed_out' });
    assert.deepEqual(f.prompts(), ['第一条', '第二条', '第二条', '第三条']);
  } finally {
    f.close();
  }
});

test('an agent blocked on a confirmation when it gets a prompt keeps the input, and so does one that is not ready', async () => {
  const f = runtimeFixture();
  try {
    const { process } = await started(f);
    f.rt.on.prompt = () => {
      throw coded('agent_blocked', 'Agent 在等确认');
    };
    assert.deepEqual(await f.runtime().deliver(process, { id: 'in-1', text: '第一条' }), {
      delivered: false,
      reason: 'waiting',
    });
    f.rt.on.prompt = () => {
      throw coded('agent_not_ready', 'Agent 还没就绪');
    };
    assert.deepEqual(await f.runtime().deliver(process, { id: 'in-1', text: '第一条' }), {
      delivered: false,
      reason: 'busy',
    });
    assert.deepEqual(await f.runtime().deliver(process, { id: 'in-1', text: '第一条' }), { delivered: true });
  } finally {
    f.close();
  }
});

test('close ends the agent and the process exits; a client that is offline leaves both as they are', async () => {
  const f = runtimeFixture();
  try {
    const { process, cursor } = await started(f);
    f.rt.down = offline();
    await assert.rejects(f.runtime().close(process), { code: 'machine_offline' });
    f.rt.down = undefined;
    assert.equal(f.rt.agents.length, 1);
    await f.runtime().close(process);
    assert.deepEqual(f.rt.agents, []);
    // Closing it again, or one whose agent is already gone, does nothing more.
    await f.runtime().close(process);
    assert.deepEqual(await bodies(f, cursor), [{ type: 'exited', reason: 'closed' }]);
    await assert.rejects(f.runtime().close('no-such-process'), { code: 'process_not_found' });
  } finally {
    f.close();
  }
});

test('detach lets the process go: its claim is released, so that its requests pop up in its terminal again, the agent goes on, and the runtime no longer follows it', async () => {
  const f = runtimeFixture();
  try {
    const { process, cursor } = await started(f);
    await f.runtime().deliver(process, { id: 'in-1', text: '看一下原因' });
    work(f);
    await f.poll();
    await f.runtime().detach(process);
    assert.deepEqual(
      f.rt.agents.map((a) => [a.ref, a.claimed]),
      [['a1', false]],
    );
    assert.equal(f.runtime().processOf('a1'), undefined);
    // What the agent does from now on is nobody's on this runtime, and detaching it again changes nothing.
    endTurn(f, '原因是 token 为空');
    await f.poll();
    await f.poll();
    await f.runtime().detach(process);
    assert.deepEqual(await bodies(f, cursor), [
      { type: 'turn.started', input: 'in-1' },
      { type: 'exited', reason: 'detached' },
    ]);
    await assert.rejects(f.runtime().detach('no-such-process'), { code: 'process_not_found' });
  } finally {
    f.close();
  }
});

test('a detach while the machine is offline rejects with machine_offline and keeps following the process, and an agent that is gone already is let go of all the same', async () => {
  const f = runtimeFixture();
  try {
    const first = await started(f);
    f.rt.down = offline();
    await assert.rejects(f.runtime().detach(first.process), { code: 'machine_offline' });
    assert.equal(f.runtime().processOf('a1'), first.process);
    f.rt.down = undefined;
    await f.runtime().detach(first.process);
    assert.deepEqual(await bodies(f, first.cursor), [{ type: 'exited', reason: 'detached' }]);
    const second = await started(f);
    f.rt.agents = f.rt.agents.filter((a) => a.ref !== 'a2');
    await f.runtime().detach(second.process);
    assert.equal(f.runtime().processOf('a2'), undefined);
  } finally {
    f.close();
  }
});

test('an abandoned agent is closed by the next poll of its machine, also after a restart, and once while its machine was offline; abandoning it twice closes it once', async () => {
  const f = runtimeFixture();
  try {
    // Two agents that the previous version of the control plane started and claimed, which no start of this one knows.
    await f.machineRuntime.start(f.m, {
      kind: 'claude',
      name: 'schedule-1',
      cwd: '/w/1',
      group: 'g',
      title: '旧的运行',
      command: [],
    });
    await f.machineRuntime.start(f.m, {
      kind: 'codex',
      name: 'schedule-2',
      cwd: '/w/2',
      group: 'g',
      title: '旧的运行',
      command: [],
    });
    for (const agent of f.rt.agents) agent.claimed = true;
    f.runtimes().abandon(f.m.id, 'a1');
    f.runtimes().abandon(f.m.id, 'a1');
    f.rt.down = offline();
    await f.poll();
    assert.equal(f.rt.agents.length, 2);
    f.rt.down = undefined;
    f.restart();
    f.runtimes().abandon(f.m.id, 'a2');
    const calls = f.rt.calls.length;
    await f.poll();
    await f.poll();
    assert.deepEqual(f.rt.agents, []);
    assert.deepEqual(
      f.rt.calls.slice(calls).filter((c) => c[0] === 'close'),
      [
        ['close', { agent: 'a1' }],
        ['close', { agent: 'a2' }],
      ],
    );
    assert.deepEqual(await f.events(), []);
  } finally {
    f.close();
  }
});

test('an abandoned agent that no longer holds its claim is let go without a close, and so is its reference once another agent has it', async () => {
  const f = runtimeFixture();
  try {
    // An agent that the previous version of the control plane started, whose claim is gone: the reference may name another agent by now.
    await f.machineRuntime.start(f.m, {
      kind: 'claude',
      name: 'someone-else',
      cwd: '/w/1',
      group: 'g',
      title: '别人的 Agent',
      command: [],
    });
    f.runtimes().abandon(f.m.id, 'a1');
    const calls = f.rt.calls.length;
    await f.poll();
    // Whoever has the agent now claims it; the abandoned reference is no longer the runtime's to close.
    f.agent('a1').claimed = true;
    await f.poll();
    assert.deepEqual(
      f.rt.calls.slice(calls).filter((c) => c[0] === 'close'),
      [],
    );
    assert.deepEqual(
      f.rt.agents.map((a) => a.ref),
      ['a1'],
    );
  } finally {
    f.close();
  }
});

test('an abandoned agent that only a poll misses is closed once a poll shows it', async () => {
  const f = runtimeFixture();
  try {
    await f.machineRuntime.start(f.m, {
      kind: 'claude',
      name: 'schedule-1',
      cwd: '/w/1',
      group: 'g',
      title: '旧的运行',
      command: [],
    });
    f.agent('a1').claimed = true;
    f.runtimes().abandon(f.m.id, 'a1');
    await f.pollWith([]);
    assert.equal(f.rt.agents.length, 1);
    await f.poll();
    assert.deepEqual(f.rt.agents, []);
  } finally {
    f.close();
  }
});

test('the process of an agent reference is known while the process runs, and not once it exited', async () => {
  const f = runtimeFixture();
  try {
    const { process } = await started(f);
    assert.equal(f.runtime().processOf('a1'), process);
    assert.equal(f.runtime().processOf('a2'), undefined);
    await f.runtime().close(process);
    assert.equal(f.runtime().processOf('a1'), undefined);
  } finally {
    f.close();
  }
});

test('the conversation of the agent is reported when the runtime first shows it and when it changes', async () => {
  const f = runtimeFixture();
  try {
    const { cursor } = await started(f);
    f.agent().session = 'conv-1';
    await f.poll();
    await f.poll();
    f.agent().session = 'conv-2';
    await f.poll();
    assert.deepEqual(await bodies(f, cursor), [
      { type: 'resume', resume: 'conv-1' },
      { type: 'resume', resume: 'conv-2' },
    ]);
  } finally {
    f.close();
  }
});

test('the stream of a machine waits for the next event and goes on with it', async () => {
  const f = runtimeFixture();
  try {
    const controller = new AbortController();
    const reading = (async () => {
      for await (const event of f.runtime().events(undefined, { signal: controller.signal })) {
        controller.abort();
        return event.type;
      }
    })();
    await f.runtime().start(spec);
    assert.equal(await reading, 'started');
  } finally {
    f.close();
  }
});

test('pruning drops the events from before a time and the processes that exited before it, and keeps the processes that run', async () => {
  const f = runtimeFixture();
  try {
    const first = await started(f);
    const second = await f.runtime().start(spec);
    await f.runtime().close(first.process);
    f.runtimes().prune(2000);
    assert.deepEqual(await bodies(f), []);
    await assert.rejects(f.runtime().deliver(first.process, { id: 'in-1', text: '第一条' }), {
      code: 'process_not_found',
    });
    assert.equal(f.runtime().processOf('a2'), second.process);
    assert.deepEqual(await f.runtime().deliver(second.process, { id: 'in-1', text: '第一条' }), { delivered: true });
  } finally {
    f.close();
  }
});
