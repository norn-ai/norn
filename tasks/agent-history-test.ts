// Tests of agent-history.ts: norn task agents and history, which show an agent what other agents on the connected machines are doing.
import test from 'node:test';
import {
  agentHistoryOf,
  assert,
  listed,
  readyTopic,
  refOf,
  residentFixture,
  selfBindFixture,
} from '../testing/fixtures.ts';
import type { ClientApi, TranscriptResult } from '../machines/link.ts';

type ReadParams = ClientApi['readTranscript']['params'];
const found = (...texts: string[]): TranscriptResult => ({
  found: true,
  incomplete: false,
  entries: texts.map((text, i) => ({
    from: i % 2 ? 'agent' : 'owner',
    at: `2026-12-09T10:0${i}:00.000Z`,
    text,
    truncated: false,
  })),
});
// An AgentHistory over the store and the topics of fixture f. The agents that a machine lists are those of the fake runtime of f; reads
// records the machine and params of each transcript read and answers what reading.result says, or throws it when it is an Error.
function historyOf(f: Awaited<ReturnType<typeof readyTopic>> | ReturnType<typeof residentFixture>) {
  const reads: [string, ReadParams][] = [],
    reading = { result: found('第一条', '第二条') as TranscriptResult | Error },
    scheduleAgents = new Set<string>(),
    askAgents = new Set<string>(),
    offline = new Set<string>();
  const history = agentHistoryOf(f, {
    online: (m) => !offline.has(m.id),
    // An agent in scheduleAgents is held by the run of a schedule, and one in askAgents by a background ask, as the lookup of the
    // composition root would find them after the topics.
    ownerOf: (machineId, ref) => {
      const key = `${machineId}/${ref}`;
      if (scheduleAgents.has(key)) return { kind: 'schedule-run', scheduleId: 's', run: 1 };
      if (askAgents.has(key)) return { kind: 'ask', session: 'ask-1' };
      return f.topics.deps.ownerOf(machineId, ref);
    },
    readTranscript: async (m, params) => {
      reads.push([m.id, params]);
      if (reading.result instanceof Error) throw reading.result;
      return reading.result;
    },
  });
  return { history, reads, reading, scheduleAgents, askAgents, offline };
}
// A topic in the direct chat of the owner, whose agent has the conversation s-dm that the transcript can be read from.
async function directTopic() {
  const f = residentFixture({ chatType: 'p2p', defaultProjectId: 'p' });
  await f.send({ messageId: 'om_1', content: 'one', mentionedBot: true });
  await f.settle();
  const t = f.store.data.topics[0];
  const agent = refOf(f, t);
  f.agentOf(agent).session = 's-dm';
  await f.poll();
  return Object.assign(f, { t, agent });
}

test('agents lists a topic agent by the id of its topic with the title, chat and task state, and an agent of no topic by machine name and reference with its name and directory', async () => {
  const f = await directTopic();
  try {
    f.rt.agents.push(listed('w9:p2', { kind: 'codex', name: 'shell helper', cwd: '/srv/tools', status: 'working' }));
    const { history } = historyOf(f);
    const answer = await history.agents(f.m, { agent: 'w9:p2' });
    assert.deepEqual(answer, {
      agents: [
        {
          id: f.t.id,
          machine: 'machine-b',
          kind: 'Claude',
          status: '空闲',
          topic: { title: f.t.title, chat: '个人助手', topicId: f.t.id, task: '进行中' },
        },
        {
          id: 'machine-b/w9:p2',
          machine: 'machine-b',
          kind: 'Codex',
          status: '工作中',
          name: 'shell helper',
          cwd: '/srv/tools',
        },
      ],
    });
  } finally {
    f.close();
  }
});

test('agents leaves out machines whose client is offline', async () => {
  const f = await directTopic();
  try {
    const h = historyOf(f);
    h.offline.add(f.m.id);
    assert.deepEqual(await h.history.agents(f.m, {}), { agents: [] });
  } finally {
    f.close();
  }
});

test('history of a topic id reads the session of the topic on its machine with the limit, and answers the entries oldest first', async () => {
  const f = await directTopic();
  try {
    const h = historyOf(f);
    const answer = await h.history.history(f.m, { agent: 'w9:p2', target: f.t.id, limit: 3 });
    assert.deepEqual(h.reads, [['m', { kind: 'claude', sessionId: 's-dm', cwd: f.t.cwd, limit: 3 }]]);
    assert.deepEqual(answer, {
      id: f.t.id,
      machine: 'machine-b',
      kind: 'Claude',
      entries: found('第一条', '第二条').entries,
      incomplete: false,
    });
  } finally {
    f.close();
  }
});

test('history of an agent id reads the session that the machine lists for the agent, 10 entries by default', async () => {
  const f = await directTopic();
  try {
    f.rt.agents.push(listed('w9:p2', { kind: 'codex', cwd: '/srv/tools', session: 's-codex' }));
    const h = historyOf(f);
    await h.history.history(f.m, { target: 'machine-b/w9:p2' });
    assert.deepEqual(h.reads, [['m', { kind: 'codex', sessionId: 's-codex', cwd: '/srv/tools', limit: 10 }]]);
  } finally {
    f.close();
  }
});

test('history says what is wrong with an id that is unknown, a limit out of range, an agent without a session or a kind, an offline machine, and a transcript that is not found', async () => {
  const f = await directTopic();
  try {
    f.rt.agents.push(listed('w9:p2', { kind: 'codex' }), listed('w9:p3', { name: 'shell', session: 's-x' }));
    const h = historyOf(f);
    const refuses = (request: object, message: RegExp) => assert.rejects(h.history.history(f.m, request), message);
    await refuses({ target: 'nope' }, /没有这个话题或 Agent：nope/);
    await refuses({ target: 'machine-b/w0:p0' }, /没有这个话题或 Agent：machine-b\/w0:p0/);
    await refuses({ target: f.t.id, limit: 0 }, /limit 要在 1 到 100 之间/);
    await refuses({ target: f.t.id, limit: 101 }, /limit 要在 1 到 100 之间/);
    await refuses({ target: 'machine-b/w9:p2' }, /还没有会话/);
    await refuses({ target: 'machine-b/w9:p3' }, /只能读 Claude、Codex 和 Antigravity/);
    h.offline.add(f.m.id);
    await refuses({ target: f.t.id }, /机器 machine-b 的客户端不在线/);
    h.offline.clear();
    h.reading.result = Object.assign(Error('offline'), { code: 'client_offline' });
    await refuses({ target: f.t.id }, /机器 machine-b 的客户端不在线/);
    h.reading.result = { found: false, entries: [], incomplete: false };
    await refuses({ target: f.t.id }, /没有找到这个会话的对话记录/);
    assert.equal(h.reads.length, 2);
  } finally {
    f.close();
  }
});

test('an agent of a topic in a direct chat, one of the resident agent included, an agent that Bridge has no record of, and a caller that the runtime could not identify may use agents and history', async () => {
  const f = await directTopic();
  try {
    f.rt.agents.push(listed('w9:p2', { kind: 'codex', session: 's-codex' }));
    const h = historyOf(f);
    for (const agent of [f.agent, 'w9:p2', undefined]) {
      const request = { ...(agent && { agent }), target: f.t.id };
      assert.equal((await h.history.agents(f.m, request)).agents.length, 2);
      assert.equal((await h.history.history(f.m, request)).id, f.t.id);
    }
  } finally {
    f.close();
  }
});

test('an agent of a topic in a group chat, of a background ask and of an automation run is refused, with the reason', async () => {
  const f = await readyTopic();
  try {
    const h = historyOf(f);
    const request = { agent: refOf(f, f.t), target: f.t.id };
    await assert.rejects(h.history.agents(f.m, request), /群聊的话题里的 Agent 不能用 agents 和 history/);
    await assert.rejects(h.history.history(f.m, request), /群聊的话题里的 Agent 不能用 agents 和 history/);
    f.store.data.bindings[0].chatType = 'p2p';
    await h.history.agents(f.m, request);
    f.rt.agents.push(
      listed('w9:p2', { kind: 'claude', session: 's-run' }),
      listed('w9:p3', { kind: 'claude', session: 's-ask' }),
    );
    h.askAgents.add(`${f.m.id}/w9:p3`);
    await assert.rejects(h.history.agents(f.m, { agent: 'w9:p3' }), /后台会话里的 Agent 不能用 agents 和 history/);
    await assert.rejects(
      h.history.history(f.m, { agent: 'w9:p3', target: f.t.id }),
      /后台会话里的 Agent 不能用 agents 和 history/,
    );
    h.scheduleAgents.add(`${f.m.id}/w9:p2`);
    await assert.rejects(
      h.history.agents(f.m, { agent: 'w9:p2' }),
      /自动化任务运行里的 Agent 不能用 agents 和 history/,
    );
    assert.deepEqual(h.reads, []);
  } finally {
    f.close();
  }
});

test('history of a topic id works for a topic whose agent exited, while its conversation is known', async () => {
  const f = await directTopic();
  try {
    await f.sessions.close(f.t.session!);
    await f.settle();
    assert.equal(f.t.state, 'closed');
    const h = historyOf(f);
    assert.equal((await h.history.history(f.m, { target: f.t.id })).id, f.t.id);
    assert.equal(h.reads[0][1].sessionId, 's-dm');
  } finally {
    f.close();
  }
});

test('history of a topic whose agent never reported a conversation says that there is none to read', async () => {
  const f = residentFixture({ chatType: 'p2p', defaultProjectId: 'p' });
  try {
    await f.send({ messageId: 'om_1', content: 'one', mentionedBot: true });
    await f.settle();
    const h = historyOf(f);
    await assert.rejects(h.history.history(f.m, { target: f.store.data.topics[0].id }), /还没有会话/);
    assert.deepEqual(h.reads, []);
  } finally {
    f.close();
  }
});

test('the agent tasks answer agents and history through AgentHistory, like their other operations', async () => {
  const f = await selfBindFixture();
  try {
    const { agents } = await f.api.call(f.m, 'agents', { agent: 'w2:p1' });
    assert.ok(agents.length > 0);
    await assert.rejects(f.api.call(f.m, 'history', { agent: 'w2:p1', target: 'nope' }), /没有这个话题或 Agent：nope/);
  } finally {
    f.close();
  }
});
