// The answers for the console's root sessions and the tree under one of them, over the records that the plugins leave (see
// session-graph.ts). The rules of the graph itself are tested on plain data in graph-test.ts.
//
// Only a session created before another can be its upstream, and of two created in the same millisecond the ids, which are random, decide.
// So a test moves the clock on before it makes a session that may hang under another, or a broken rule would show only half the time.
import test from 'node:test';
import {
  agentTasksOf,
  askFixture,
  assert,
  coded,
  daily,
  openerFixture,
  residentOpener,
  scheduleFixture,
  sessionGraphOf,
  webapp,
  withProjects,
} from '../testing/fixtures.ts';
import type { GraphNode, GraphTreeResponse } from './graph-types.ts';

type Fixture = Parameters<typeof sessionGraphOf>[0];

// Each root by its key, with how many sessions are under it.
const rootsOf = async (f: Fixture) => {
  const { roots } = await sessionGraphOf(f).roots();
  return Object.fromEntries(roots.map((root) => [root.node.key, root.descendants]));
};

// The tree of the session whose key is node: its nodes by key, and its edges as [from, kind, to]. rootKeys gives the root of the tree as that
// of each node.
async function treeOf(f: Fixture, node: string) {
  const { status, body } = await sessionGraphOf(f).tree(node);
  assert.equal(status, 200);
  const { nodes, edges, omitted } = body as GraphTreeResponse;
  assert.equal(omitted, 0);
  const roots = sessionGraphOf(f).rootKeys();
  for (const { key } of nodes) assert.equal(roots.get(key), nodes[0].key);
  return { nodes: nodes.map((node) => node.key), edges: edges.map((edge) => [edge.from, edge.kind, edge.to]) };
}

test('what the agent of a topic opened, asked and delegated hangs under the topic, with what a background ask opened under that ask', async () => {
  const f = await openerFixture();
  try {
    const root = `topic:${f.t.id}`;
    f.later(1000);
    const { topicId: ask } = await f.ask({ chat: undefined, agentConfig: '评审用' });
    await f.settle();
    f.later(1000);
    const byAsk = await f.open({ agent: 'a2' });
    const opened = await f.open();
    await f.ask();
    const asked = await f.asked();
    const { topicId: delegated } = await f.api.run(f.m, 'delegate', {
      agent: 'a1',
      title: '修登录',
      text: '修好登录页',
    });
    await f.settle();
    assert.deepEqual(await rootsOf(f), { [root]: 5 });
    const tree = await treeOf(f, root);
    assert.equal(tree.nodes[0], root);
    assert.deepEqual(
      tree.edges.toSorted(),
      [
        [root, 'asked', `ask:${ask}`],
        [`ask:${ask}`, 'opened', `topic:${byAsk.id}`],
        [root, 'opened', `topic:${opened.id}`],
        [root, 'asked', `topic:${asked.id}`],
        [root, 'delegated', `ask:${delegated}`],
      ].toSorted(),
    );
    // A link to any session of the tree finds the same tree.
    for (const key of tree.nodes) assert.deepEqual(await treeOf(f, key), tree);
  } finally {
    f.close();
  }
});

test('the topics that a run of an automation task opened or was handed to hang under the task; the topic that made it or that it runs in does not, nor it under that', async () => {
  const f = scheduleFixture();
  withProjects(f, webapp);
  f.b.defaultProjectId = 'g';
  try {
    await f.send({ messageId: 'om_1', content: '每天 9 点总结昨天的提交' });
    await f.settle();
    const [maker] = f.store.data.topics;
    f.at('2026-11-06T08:30:00+08:00');
    const into = f.schedules.add({ ...daily, mode: 'into', topicId: maker.id, cron: '0 23 * * *' });
    const s = f.schedules.add({ ...daily, createdBy: { topicId: maker.id, openId: 'ou_user' } });
    f.at('2026-11-06T09:00:00+08:00');
    await f.tick();
    let roots = 0;
    const api = agentTasksOf(f, async () => `om_root_${++roots}`, {
      get runs() {
        return f.schedules;
      },
    });
    const agent = f.rt.agents.at(-1)!.ref;
    const inChat = { agent, chat: '个人助手' };
    const opened = await api.run(f.m, 'open', { ...inChat, title: '修复登录告警', prompt: '查一下登录告警' });
    const bound = await api.run(f.m, 'bind', { ...inChat, title: '持续跟进告警' });
    await f.settle();
    const alone = { [`topic:${maker.id}`]: 0, [`schedule:${into.id}`]: 0 };
    assert.deepEqual(await rootsOf(f), { ...alone, [`schedule:${s.id}`]: 2 });
    assert.deepEqual(
      (await treeOf(f, `schedule:${s.id}`)).edges.toSorted(),
      [
        [`schedule:${s.id}`, 'opened', `topic:${opened.topicId}`],
        [`schedule:${s.id}`, 'continued', `topic:${bound.topicId}`],
      ].toSorted(),
    );
    // Once the task is deleted, what its run opened stays, each on its own.
    f.schedules.remove(s.id);
    await f.settle();
    assert.deepEqual(await rootsOf(f), { ...alone, [`topic:${opened.topicId}`]: 0, [`topic:${bound.topicId}`]: 0 });
  } finally {
    f.close();
  }
});

test('once the binding of a topic is removed, the topic is gone and what it opened and asked in other chats become roots', async () => {
  const f = await openerFixture();
  try {
    f.later(1000);
    const opened = await f.open();
    const { topicId: ask } = await f.ask({ chat: undefined });
    await f.settle();
    assert.deepEqual(await rootsOf(f), { [`topic:${f.t.id}`]: 2 });
    const left = { [`topic:${opened.id}`]: 0, [`ask:${ask}`]: 0 };
    const removal = f.topics.lifecycle.unbind(f.t.bindingId);
    assert.ok(f.store.data.topics.some((t) => t.going));
    assert.deepEqual(await rootsOf(f), left);
    await removal;
    await f.settle();
    assert.ok(!f.store.data.topics.some((t) => t.id === f.t.id));
    assert.deepEqual(await rootsOf(f), left);
  } finally {
    f.close();
  }
});

test('the topic of the resident agent is a root with nothing under it, and what it opened is a root of its own', async () => {
  const f = residentOpener();
  try {
    await f.send({ messageId: 'om_1', content: '开个话题修登录页' });
    await f.settle();
    f.clock.now += 1000;
    await f.api.run(f.m, 'open', { agent: 'a1', title: '修登录', prompt: '把登录页的报错修掉' });
    await f.settle();
    const [resident, opened] = f.store.data.topics;
    assert.deepEqual(await rootsOf(f), { [`topic:${resident.id}`]: 0, [`topic:${opened.id}`]: 0 });
  } finally {
    f.close();
  }
});

// What the node of the session whose key is key says of where it runs: its chat, its machine and its agent.
async function placeOf(f: Fixture, key: string) {
  const { status, body } = await sessionGraphOf(f).tree(key);
  assert.equal(status, 200);
  const { chat, machine, agent } = (body as GraphTreeResponse).nodes.find((node) => node.key === key)!;
  return { chat, machine, agent };
}

test('a node names the chat of its topic, the machine and the agent configuration that it runs on and as; a background ask has no chat', async () => {
  const f = await askFixture();
  try {
    f.later(1000);
    const { topicId: ask } = await f.ask({ chat: undefined, agentConfig: '评审用' });
    await f.settle();
    const topic = `topic:${f.t.id}`;
    assert.deepEqual(await placeOf(f, topic), { chat: '个人助手', machine: 'machine-b', agent: 'machine-b · Claude' });
    assert.deepEqual(await placeOf(f, `ask:${ask}`), { chat: undefined, machine: 'machine-b', agent: '评审用' });
    const [root] = (await sessionGraphOf(f).roots()).roots;
    assert.deepEqual([root.node.key, root.node.machine, root.node.agent], [topic, 'machine-b', 'machine-b · Claude']);

    // An agent that was taken over from its terminal has no configuration: it goes by its kind.
    Object.assign(f.t, { agentConfigId: undefined, adopted: { kind: 'codex' } });
    assert.equal((await placeOf(f, topic)).agent, 'Codex');
    // Nothing is made up for a topic that no routing gave a machine and a configuration yet, or whose records are gone.
    Object.assign(f.t, { machineId: undefined, adopted: undefined });
    assert.deepEqual(await placeOf(f, topic), { chat: '个人助手', machine: undefined, agent: undefined });
    Object.assign(f.t, { machineId: 'deleted', agentConfigId: 'deleted' });
    assert.deepEqual(await placeOf(f, topic), { chat: '个人助手', machine: undefined, agent: undefined });
  } finally {
    f.close();
  }
});

test('the node of an automation task names its chat, and neither a machine nor an agent, which it has none of between two runs', async () => {
  const f = scheduleFixture();
  try {
    const s = f.schedules.add(daily);
    assert.deepEqual(await placeOf(f, `schedule:${s.id}`), { chat: '个人助手', machine: undefined, agent: undefined });
  } finally {
    f.close();
  }
});

// What the nodes of the tree that the session whose key is node is in say of their machine being out of reach, by key; a node without the field
// is 'absent', and the root says the same in the list of the roots.
async function offlineOf(f: Fixture, node: string) {
  const { status, body } = await sessionGraphOf(f).tree(node);
  assert.equal(status, 200);
  const { nodes } = body as GraphTreeResponse;
  const said = (n: GraphNode) => ('offline' in n ? n.offline : 'absent');
  const { roots } = await sessionGraphOf(f).roots();
  assert.equal(said(roots.find((root) => root.node.key === nodes[0].key)!.node), said(nodes[0]));
  return Object.fromEntries(nodes.map((n) => [n.key, said(n)]));
}

test('the node of a topic or a background ask is offline while its machine is disabled or the client of the machine is not connected, and no longer once it is back, each by its own machine; a runtime that is out of reach is no machine offline', async () => {
  const f = await askFixture();
  try {
    f.later(1000);
    const { topicId: ask } = await f.ask({ chat: undefined, agentConfig: '评审用' });
    await f.settle();
    const topic = `topic:${f.t.id}`;
    const reached = { [topic]: 'absent', [`ask:${ask}`]: 'absent' };
    const offline = { [topic]: true, [`ask:${ask}`]: true };
    assert.deepEqual(await offlineOf(f, topic), reached);
    f.rt.down = coded('client_offline', '机器 machine-b 离线：它的 Bridge 客户端没有连上');
    assert.deepEqual(await offlineOf(f, topic), offline);
    f.rt.down = coded('runtime_unreachable', '运行时连不上');
    assert.deepEqual(await offlineOf(f, topic), reached);
    f.rt.down = undefined;
    assert.deepEqual(await offlineOf(f, topic), reached);

    // The client of a disabled machine may stay connected.
    f.m.enabled = false;
    assert.deepEqual(await offlineOf(f, topic), offline);
    // A topic that no routing gave a machine yet, or whose machine was deleted, names none that could be offline.
    for (const machineId of [undefined, 'deleted']) {
      f.t.machineId = machineId;
      assert.deepEqual(await offlineOf(f, topic), { ...offline, [topic]: 'absent' });
    }
    f.t.machineId = f.m.id;
    f.m.enabled = true;
    assert.deepEqual(await offlineOf(f, topic), reached);

    // Each node says it of its own machine: a background ask that ran on another machine and ended is offline with that one, under a topic
    // whose machine is connected.
    const far = f.store.data.machines.find((m) => m.name === 'machine-d')!;
    far.enabled = true;
    f.rt.hosts[far.id] = { agents: [], replies: {}, toolCalls: {}, requests: {} };
    f.later(1000);
    const { topicId: ended } = await f.ask({ chat: undefined, agentConfig: '停用机器上的' });
    await f.settle();
    await f.sessions.close(ended);
    await f.settle();
    assert.equal(f.asks.find(ended)!.state, 'closed');
    assert.equal((await placeOf(f, `ask:${ended}`)).machine, 'machine-d');
    f.rt.hosts[far.id].down = coded('client_offline', '机器 machine-d 离线：它的 Bridge 客户端没有连上');
    assert.deepEqual(await offlineOf(f, topic), { ...reached, [`ask:${ended}`]: true });
  } finally {
    f.close();
  }
});

test('the node of an automation task, which has no machine, is never offline', async () => {
  const f = scheduleFixture();
  try {
    const s = f.schedules.add(daily);
    f.m.enabled = false;
    assert.deepEqual(await offlineOf(f, `schedule:${s.id}`), { [`schedule:${s.id}`]: 'absent' });
  } finally {
    f.close();
  }
});

test('the tree of no key or of one of no kind is refused, and that of a session that is not there is not found', async () => {
  const f = await askFixture();
  try {
    f.later(1000);
    const { topicId: ask } = await f.ask({ chat: undefined });
    await f.settle();
    const statusOf = async (node: string | null) => (await sessionGraphOf(f).tree(node)).status;
    for (const node of [null, '', f.t.id, `run:${f.t.id}`]) assert.equal(await statusOf(node), 400);
    const missing = { status: 404, body: { error: '没有这个会话' } };
    for (const node of ['topic:gone', `ask:${f.t.id}`, `topic:${ask}`]) {
      assert.deepEqual(await sessionGraphOf(f).tree(node), missing);
    }
    assert.equal(await statusOf(`ask:${ask}`), 200);
  } finally {
    f.close();
  }
});
