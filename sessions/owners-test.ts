import test from 'node:test';
import path from 'node:path';
import { ApiRuns } from '../topics/api-runs.ts';
import { ApiRunRecords } from '../topics/api-run-records.ts';
import { AgentTasks } from '../tasks/agent-tasks.ts';
import { AgentHistory } from '../tasks/agent-history.ts';
import { AgentSchedules } from '../schedules/agent-schedules.ts';
import { AgentKnowledge } from '../knowledge/agent-knowledge.ts';
import { KnowledgeStore } from '../knowledge/knowledge.ts';
import { ownerLookup } from './owners.ts';
import {
  assert,
  coded,
  daily,
  fixtureApp,
  noAsks,
  scheduleFixture,
  topicViewsOf,
  waitingOf,
} from '../testing/fixtures.ts';
import type { Thrown } from '../testing/fixtures.ts';

// Who holds an agent: a topic, a run of an automation task or a run that a service asked for through the interface. The agent commands of
// the fixture are wired as the composition root wires them (see server.ts), over a topic fixture with schedules, and an agent of a run through
// the interface on the same session layer, which the fixture starts as a1. f.refused(promise) is the message and code of the error that a
// command rejects with, and f.roots the chats in which the agent commands had the bot post a root message.
async function commandsFixture() {
  const f = scheduleFixture();
  const now = () => f.clock.now;
  const apiRuns = new ApiRuns(f.store, {
    records: new ApiRunRecords(path.join(f.dir, 'tasks.db')),
    sessions: f.sessions,
    agentSpecs: f.agentSpecs,
    machine: f.deps.machine,
    online: f.deps.online,
    readTranscript: async () => {
      throw Error('no transcript in this test');
    },
    now,
  });
  const ownerOf = ownerLookup([
    (machineId, ref) => f.topics.holding(machineId, ref),
    (machineId, ref) => f.schedules.holding(machineId, ref),
    (machineId, ref) => apiRuns.holding(machineId, ref),
  ]);
  f.topics.deps.ownerOf = ownerOf;
  const history = new AgentHistory(f.store, {
    topics: f.topics,
    asks: { described: async () => undefined, transcriptOf: async () => undefined },
    tasks: f.tasks,
    agentsOf: () => f.rt.agents,
    online: f.deps.online,
    ownerOf,
    readTranscript: async () => {
      throw Error('no transcript in this test');
    },
  });
  const roots: string[] = [];
  const tasks = new AgentTasks(f.store, {
    topics: f.topics,
    lifecycle: f.topics.lifecycle,
    adoption: f.topics.adoption,
    views: topicViewsOf(f),
    tasks: f.tasks,
    history,
    waiting: waitingOf(f),
    runs: f.schedules,
    sessions: f.sessions,
    asks: noAsks,
    ownerOf,
    app: f.deps.app,
    online: f.deps.online,
    send: async (_a, chatId) => {
      roots.push(chatId);
      return 'om_root';
    },
  });
  const schedules = new AgentSchedules(f.store, {
    topics: f.topics,
    ownerOf,
    schedules: f.schedules,
    app: fixtureApp,
    updateCard: async () => {},
  });
  const knowledge = new AgentKnowledge(f.store, new KnowledgeStore(':memory:'), {
    ownerOf,
    topicOf: (owner) => f.topics.topicOf(owner),
    activeRun: (owner) => f.schedules.activeRun(owner),
    askOf: () => undefined,
  });
  const { id } = await apiRuns.submit({ config: f.config.name, prompt: '按要求处理这一段' });
  await apiRuns.started(id);
  await apiRuns.settled();
  return Object.assign(f, {
    apiRuns,
    runId: id,
    roots,
    tasks: Object.assign(f.tasks, { commands: tasks }),
    schedulesApi: schedules,
    knowledge,
    refused: async (answer: Promise<unknown>) => {
      try {
        await answer;
      } catch (e) {
        const { message, code } = e as Thrown;
        return { message, code };
      }
      throw Error('the command was not refused');
    },
  });
}

test('the lookup answers with the first holder in the order of its sources, and with nothing when none holds the agent', () => {
  const topic = { kind: 'topic', topicId: 't' } as const,
    run = { kind: 'schedule-run', scheduleId: 's', run: 3 } as const;
  const ownerOf = ownerLookup([
    (machineId, ref) => (machineId === 'm' && ref === 'a1' ? topic : undefined),
    (machineId, ref) => (machineId === 'm' && ['a1', 'a2'].includes(ref) ? run : undefined),
  ]);
  assert.deepEqual(ownerOf('m', 'a1'), topic);
  assert.deepEqual(ownerOf('m', 'a2'), run);
  assert.equal(ownerOf('m', 'a3'), undefined);
  assert.equal(ownerOf('m2', 'a1'), undefined);
});

test('the agent of a run through the interface is held by its run: /adopt does not offer it while the run lasts', async () => {
  const f = await commandsFixture();
  try {
    assert.equal(f.apiRuns.get(f.runId).state, 'running');
    assert.deepEqual(f.topics.deps.ownerOf(f.m.id, 'a1'), { kind: 'api-run', runId: f.runId });
    const [group] = await f.topics.adoption.candidates();
    assert.deepEqual(
      group.agents.map((x) => x.agent.ref),
      [],
    );
  } finally {
    f.close();
  }
});

test('the agent of a run through the interface is refused, in the same words as before, by every command that serves only the agents of topics or of runs of automation tasks', async () => {
  const f = await commandsFixture();
  try {
    const agent = { agent: 'a1' };
    const task = f.tasks.commands;
    assert.deepEqual(await f.refused(task.call(f.m, 'end', { ...agent, outcome: 'achieved', reason: '做完了' })), {
      message:
        '这个 Agent 不属于任何进行中的飞书话题或自动化任务运行：norn task end 只能由飞书话题或自动化任务独立运行里的 Agent 运行',
      code: undefined,
    });
    assert.deepEqual(await f.refused(task.call(f.m, 'list', agent)), {
      message: '这个 Agent 不属于任何进行中的飞书话题，Bridge 只记得话题里的 Agent 开的话题：你没有开过能列出的话题',
      code: undefined,
    });
    assert.deepEqual(await f.refused(task.call(f.m, 'ask', { ...agent, title: '评审', text: '看一下这个改动' })), {
      message: '这个 Agent 还没有飞书话题，对方的回复没有地方交给它：先用 norn task bind 绑定一个话题，再提请求',
      code: undefined,
    });
    await f.send({ messageId: 'om_1', content: '一个话题' });
    const other = f.store.data.topics[0];
    assert.deepEqual(await f.refused(task.call(f.m, 'continue', { ...agent, topic: other.id, text: '补一句' })), {
      message: '这个 Agent 还没有飞书话题，对方的回复没有地方交给它：先用 norn task bind 绑定一个话题，再发消息',
      code: undefined,
    });
    assert.deepEqual(await f.refused(f.schedulesApi.call(f.m, 'send', { ...agent, text: '通知一下' })), {
      message:
        '当前 Agent 不是正在运行的独立定时任务：只有在定时任务独立运行时才能用 norn schedule send 往绑定的聊天发消息',
      code: undefined,
    });
    assert.deepEqual(await f.refused(f.schedulesApi.call(f.m, 'list', agent)), {
      message: '这个 Agent 不属于任何进行中的飞书话题：norn schedule 只能由飞书话题里的 Agent 运行',
      code: 'no_topic',
    });
    // norn message finds its topic the way every command of a topic does.
    assert.deepEqual(await f.refused(Promise.resolve().then(() => f.topics.caller(f.m, agent, 'norn message'))), {
      message: '这个 Agent 不属于任何进行中的飞书话题：norn message 只能由飞书话题里的 Agent 运行',
      code: 'no_topic',
    });
    assert.deepEqual(await f.refused(f.knowledge.call(f.m, 'bases', agent)), {
      message:
        '这个 Agent 不属于任何进行中的飞书话题或自动化任务运行：norn knowledge 只能由飞书话题或自动化任务运行里的 Agent 运行',
      code: 'no_topic',
    });
    assert.equal(f.apiRuns.get(f.runId).state, 'running');
  } finally {
    f.close();
  }
});

test('the agent of a run through the interface cannot bind itself a topic, since it ends with its run; nothing is posted and the run goes on', async () => {
  const f = await commandsFixture();
  try {
    assert.deepEqual(
      await f.refused(f.tasks.commands.call(f.m, 'bind', { agent: 'a1', chat: '个人助手', title: '接着做' })),
      {
        message: '这个 Agent 属于服务经接口发起的一次运行，会随这次运行一起结束，不能绑定到话题',
        code: undefined,
      },
    );
    assert.deepEqual(f.store.data.topics, []);
    assert.deepEqual(f.roots, []);
    assert.deepEqual(f.topics.deps.ownerOf(f.m.id, 'a1'), { kind: 'api-run', runId: f.runId });
    assert.equal(f.apiRuns.get(f.runId).state, 'running');
  } finally {
    f.close();
  }
});

test('the agent of a run through the interface may still list the chats, the targets and the other agents', async () => {
  const f = await commandsFixture();
  try {
    const agent = { agent: 'a1' };
    const task = f.tasks.commands;
    assert.deepEqual(await task.call(f.m, 'chats', agent), {
      chats: [{ name: '个人助手', chatType: 'group', enabled: true }],
    });
    assert.deepEqual((await task.call(f.m, 'targets', agent)).projects, [{ name: 'work', description: '' }]);
    assert.deepEqual(
      (await task.call(f.m, 'agents', agent)).agents.map((x) => x.id),
      ['machine-b/a1'],
    );
  } finally {
    f.close();
  }
});

test('the agent of a run of an automation task is held by that run, by the labels of the session of the run; once the agent bound itself to a topic and the run let it go, the topic holds it', async () => {
  const f = await commandsFixture();
  try {
    f.at('2026-11-06T09:00:00+08:00');
    const s = f.schedules.add({ ...daily, cron: '*/5 * * * *' });
    f.at('2026-11-06T09:05:00+08:00');
    await f.tick();
    // The agent of the run through the interface is a1, and that of the run of the schedule a2.
    assert.deepEqual(f.topics.deps.ownerOf(f.m.id, 'a2'), { kind: 'schedule-run', scheduleId: s.id, run: 1 });
    const bound = await f.tasks.commands.call(f.m, 'bind', { agent: 'a2', chat: '个人助手', title: '持续跟进' });
    await f.settle();
    assert.equal(f.schedules.holding(f.m.id, 'a2'), undefined);
    assert.deepEqual(f.topics.deps.ownerOf(f.m.id, 'a2'), { kind: 'topic', topicId: bound.topicId });
    assert.deepEqual(f.topics.deps.ownerOf(f.m.id, 'a1'), { kind: 'api-run', runId: f.runId });
  } finally {
    f.close();
  }
});

test('norn task end from the agent of a run of an automation task reports on the session of the run, which keeps the latest report, and answers with the schedule and the run; once that session is closed, also while its agent is not closed yet, end is refused in the same words as before', async () => {
  const f = await commandsFixture();
  try {
    f.at('2026-11-06T09:00:00+08:00');
    const s = f.schedules.add({ ...daily, cron: '*/5 * * * *' });
    f.at('2026-11-06T09:05:00+08:00');
    await f.tick();
    const { session } = f.store.data.schedules[0].active!;
    const end = (outcome: string, reason: string) =>
      f.tasks.commands.call(f.m, 'end', { agent: 'a2', outcome, reason });
    await end('achieved', '周报写好了');
    assert.deepEqual(await end('dropped', '周报目录没有写权限'), {
      schedule: s.id,
      run: 1,
      outcome: 'dropped',
      reason: '周报目录没有写权限',
    });
    assert.deepEqual((await f.sessions.get(session!)).report, { achieved: false, summary: '周报目录没有写权限' });
    // The run times out while its machine does not let the agent be closed: the session closes, and holds the agent until it is closed.
    f.rt.on.close = () => {
      throw coded('client_offline', '机器 machine-b 离线：它的 Bridge 客户端没有连上');
    };
    f.at('2026-11-06T09:35:00+08:00');
    await f.tick();
    assert.equal(f.schedules.runs(s.id)[0].outcome, 'failed');
    assert.deepEqual(f.topics.deps.ownerOf(f.m.id, 'a2'), { kind: 'schedule-run', scheduleId: s.id, run: 1 });
    assert.deepEqual(await f.refused(end('achieved', '做完了')), {
      message:
        '这个 Agent 不属于任何进行中的飞书话题或自动化任务运行：norn task end 只能由飞书话题或自动化任务独立运行里的 Agent 运行',
      code: undefined,
    });
    assert.deepEqual((await f.sessions.get(session!)).report, { achieved: false, summary: '周报目录没有写权限' });
  } finally {
    f.close();
  }
});
