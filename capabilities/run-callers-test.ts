import test from 'node:test';
import path from 'node:path';
import { ApiRuns } from '../topics/api-runs.ts';
import { ApiRunRecords } from '../topics/api-run-records.ts';
import { AgentTasks } from '../tasks/agent-tasks.ts';
import { AgentHistory } from '../tasks/agent-history.ts';
import { AgentSchedules } from '../schedules/agent-schedules.ts';
import { AgentKnowledge } from '../knowledge/agent-knowledge.ts';
import { KnowledgeStore } from '../knowledge/knowledge.ts';
import { Waiting } from '../tasks/waiting.ts';
import { identify } from './commands.ts';
import {
  assert,
  coded,
  commandsOf,
  daily,
  fixtureApp,
  noAsks,
  scheduleFixture,
  ownerWaitsOf,
  topicViewsOf,
  feishuLinksOf,
} from '../testing/fixtures.ts';
import type { Thrown } from '../testing/fixtures.ts';

// The agents of runs as callers of commands: the session of a run of an automation task or of a run that a service asked for through the
// interface holds its agent, as that of a topic does. The agent commands of the fixture are registered as the composition root registers
// them (see server.ts), over a topic fixture with schedules, and an agent of a run through the interface on the same session layer, which
// the fixture starts as a1. f.run(kind, op, body) is a request of a command that the client of the fixture's machine passed on; f.holder(ref)
// is what holds the agent ref, by the plugin whose session it is; f.refused(promise) is the message and code of the error that a command
// rejects with, and f.roots the chats in which the agent commands had the bot post a root message.
async function commandsFixture() {
  const f = scheduleFixture();
  const now = () => f.clock.now;
  const apiRuns = new ApiRuns(f.store.topics, {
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
  const history = new AgentHistory(f.store.tasks, {
    topics: f.topics,
    runs: f.schedules,
    asks: { holds: () => false, described: async () => undefined, transcriptOf: async () => undefined },
    sessions: f.sessions,
    agentsOf: () => f.rt.agents.map(f.rt.info),
    online: f.deps.online,
    links: feishuLinksOf(f),
    readTranscript: async () => {
      throw Error('no transcript in this test');
    },
  });
  const roots: string[] = [];
  const tasks = new AgentTasks(f.store.tasks, {
    topics: f.topics,
    adoption: f.topics.adoption,
    views: topicViewsOf(f),
    links: feishuLinksOf(f),
    tasks: f.tasks,
    history,
    runs: f.schedules,
    sessions: f.sessions,
    asks: noAsks,
    app: f.deps.app,
    online: f.deps.online,
    send: async (_a, chatId) => {
      roots.push(chatId);
      return 'om_root';
    },
  });
  const schedules = new AgentSchedules(f.store.schedules, {
    topics: f.topics,
    schedules: f.schedules,
    app: fixtureApp,
    updateCard: async () => {},
  });
  const knowledge = new AgentKnowledge(f.store.knowledge, new KnowledgeStore(':memory:'), {
    topics: f.topics,
    runs: f.schedules,
    asks: { placeOf: () => undefined },
  });
  const waiting = new Waiting({
    waits: ownerWaitsOf(f),
    topics: f.topics,
    runs: f.schedules,
    apiRuns,
    asks: noAsks,
  });
  const commands = commandsOf(f, [tasks, history, waiting, schedules, knowledge, apiRuns]);
  const { id } = await apiRuns.submit({ config: f.config.name, prompt: '按要求处理这一段' });
  await apiRuns.started(id);
  await apiRuns.settled();
  return Object.assign(f, {
    apiRuns,
    runId: id,
    roots,
    run: (kind: string, op: string, body: object) => commands.run(f.m, kind, op, body) as Promise<any>,
    holder(ref: string) {
      const caller = identify(f.sessions, f.m, { process: ref });
      const run = f.schedules.runOf(caller);
      if (run) return { schedule: run.scheduleId, run: run.run };
      if (apiRuns.holds(caller)) return 'api-run';
      return f.topics.topicOf(caller) && { topic: f.topics.topicOf(caller)!.id };
    },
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

test('the agent of a run through the interface is held by its run: /adopt does not offer it while the run lasts', async () => {
  const f = await commandsFixture();
  try {
    assert.equal(f.apiRuns.get(f.runId).state, 'running');
    assert.equal(f.holder('a1'), 'api-run');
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
    assert.deepEqual(await f.refused(f.run('tasks', 'end', { ...agent, outcome: 'achieved', reason: '做完了' })), {
      message:
        '这个 Agent 不属于任何进行中的飞书话题或自动化任务运行：norn task end 只能由飞书话题或自动化任务独立运行里的 Agent 运行',
      code: undefined,
    });
    assert.deepEqual(await f.refused(f.run('tasks', 'list', agent)), {
      message: '这个 Agent 不属于任何进行中的飞书话题，Bridge 只记得话题里的 Agent 开的话题：你没有开过能列出的话题',
      code: undefined,
    });
    assert.deepEqual(await f.refused(f.run('tasks', 'ask', { ...agent, title: '评审', text: '看一下这个改动' })), {
      message: '这个 Agent 还没有飞书话题，对方的回复没有地方交给它：先用 norn task bind 绑定一个话题，再提请求',
      code: undefined,
    });
    await f.send({ messageId: 'om_1', content: '一个话题' });
    const other = f.store.data.topics[0];
    assert.deepEqual(await f.refused(f.run('tasks', 'continue', { ...agent, topic: other.id, text: '补一句' })), {
      message: '这个 Agent 还没有飞书话题，对方的回复没有地方交给它：先用 norn task bind 绑定一个话题，再发消息',
      code: undefined,
    });
    assert.deepEqual(await f.refused(f.run('schedules', 'send', { ...agent, text: '通知一下' })), {
      message:
        '当前 Agent 不是正在运行的独立定时任务：只有在定时任务独立运行时才能用 norn schedule send 往绑定的聊天发消息',
      code: undefined,
    });
    assert.deepEqual(await f.refused(f.run('schedules', 'list', agent)), {
      message: '这个 Agent 不属于任何进行中的飞书话题：norn schedule 只能由飞书话题里的 Agent 运行',
      code: 'no_topic',
    });
    // norn message finds its topic the way every command of a topic does.
    assert.deepEqual(
      await f.refused(
        Promise.resolve().then(() =>
          f.topics.callerTopic(identify(f.sessions, f.m, { process: 'a1' }), 'norn message'),
        ),
      ),
      {
        message: '这个 Agent 不属于任何进行中的飞书话题：norn message 只能由飞书话题里的 Agent 运行',
        code: 'no_topic',
      },
    );
    assert.deepEqual(await f.refused(f.run('knowledge', 'bases', agent)), {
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
    assert.deepEqual(await f.refused(f.run('tasks', 'bind', { agent: 'a1', chat: '个人助手', title: '接着做' })), {
      message: '这个 Agent 属于服务经接口发起的一次运行，会随这次运行一起结束，不能绑定到话题',
      code: undefined,
    });
    assert.deepEqual(f.store.data.topics, []);
    assert.deepEqual(f.roots, []);
    assert.equal(f.holder('a1'), 'api-run');
    assert.equal(f.apiRuns.get(f.runId).state, 'running');
  } finally {
    f.close();
  }
});

test('the agent of a run through the interface may still list the chats, the targets and the other agents', async () => {
  const f = await commandsFixture();
  try {
    const agent = { agent: 'a1' };
    assert.deepEqual(await f.run('tasks', 'chats', agent), {
      chats: [{ name: '个人助手', chatType: 'group', enabled: true }],
    });
    assert.deepEqual((await f.run('tasks', 'targets', agent)).projects, [{ name: 'work', description: '' }]);
    assert.deepEqual(
      (await f.run('tasks', 'agents', agent)).agents.map((x: { id: string }) => x.id),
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
    assert.deepEqual(f.holder('a2'), { schedule: s.id, run: 1 });
    const bound = await f.run('tasks', 'bind', { agent: 'a2', chat: '个人助手', title: '持续跟进' });
    await f.settle();
    assert.deepEqual(f.holder('a2'), { topic: bound.topicId });
    assert.equal(f.holder('a1'), 'api-run');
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
    const end = (outcome: string, reason: string) => f.run('tasks', 'end', { agent: 'a2', outcome, reason });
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
    assert.deepEqual(f.holder('a2'), { schedule: s.id, run: 1 });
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
