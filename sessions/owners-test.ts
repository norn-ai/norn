import test from 'node:test';
import path from 'node:path';
import { ApiRuns } from '../topics/api-runs.ts';
import { ApiRunRecords } from '../topics/api-run-records.ts';
import { PolledRuntimes } from '../machines/polled-runtime.ts';
import { Sessions } from './sessions.ts';
import { AgentSpecs } from '../capabilities/agent-spec.ts';
import { AgentTasks } from '../tasks/agent-tasks.ts';
import { AgentHistory } from '../tasks/agent-history.ts';
import { AgentSchedules } from '../schedules/agent-schedules.ts';
import { AgentKnowledge } from '../knowledge/agent-knowledge.ts';
import { KnowledgeStore } from '../knowledge/knowledge.ts';
import { ownerLookup } from './owners.ts';
import { assert, fixtureApp, scheduleFixture, waitingOf } from '../testing/fixtures.ts';
import type { Thrown } from '../testing/fixtures.ts';

// Who holds an agent: a topic, a run of an automation task or a run that a service asked for through the interface. The agent commands of
// the fixture are wired as the composition root wires them (see server.ts), over a topic fixture with schedules, and an agent of a run through
// the interface, which the fixture starts as a1. f.refused(promise) is the message and code of the error that a command rejects with, and
// f.roots the chats in which the agent commands had the bot post a root message.
async function commandsFixture() {
  const f = scheduleFixture();
  const database = path.join(f.dir, 'tasks.db');
  const now = () => f.clock.now;
  const runtimes = new PolledRuntimes({
    runtime: f.topics.runtime,
    prepareLaunch: f.topics.prepareLaunch,
    machine: f.topics.machine,
    database,
    now,
  });
  const sessions = new Sessions({ runtime: (machine) => runtimes.of(machine), database, now });
  const agentSpecs = new AgentSpecs({
    prepareWorkspace: f.topics.prepareWorkspace,
    removeWorkspace: f.topics.removeWorkspace,
    placeSkills: f.topics.placeSkills,
    knowledgeForProject: () => [],
    machine: f.topics.machine,
    project: (id) => f.store.data.projects.find((p) => p.id === id),
  });
  const apiRuns = new ApiRuns(f.store, {
    records: new ApiRunRecords(database),
    sessions,
    agentSpecs,
    machine: f.topics.machine,
    online: f.topics.online,
    readTranscript: async () => {
      throw Error('no transcript in this test');
    },
    closeLegacyAgent: (m, ref) => f.topics.runtime.close(m, ref),
    now,
  });
  const ownerOf = ownerLookup([
    (machineId, ref) => f.topics.holding(machineId, ref),
    (machineId, ref) => f.schedules.holding(machineId, ref),
    (machineId, ref) => apiRuns.holding(machineId, ref),
  ]);
  f.topics.ownerOf = ownerOf;
  const history = new AgentHistory(f.store, {
    topics: f.topics,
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
    handovers: f.topics.handovers,
    tasks: f.tasks,
    history,
    waiting: waitingOf(f),
    runs: f.schedules,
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
    liveTopic: (owner) => f.topics.liveTopic(owner),
    activeRun: (owner) => f.schedules.activeRun(owner),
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
    assert.deepEqual(f.topics.ownerOf(f.m.id, 'a1'), { kind: 'api-run', runId: f.runId });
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
    assert.deepEqual(await f.refused(f.topics.caller(f.m, agent, 'norn message')), {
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
    assert.deepEqual(f.topics.ownerOf(f.m.id, 'a1'), { kind: 'api-run', runId: f.runId });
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
