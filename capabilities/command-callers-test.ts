import { fixtureCommands, feishuLinksOf, noLogins } from '../testing/fixtures.ts';
import { skillFiles } from './machine-files.ts';
import { ownerChannel } from './owner-channel.ts';
import test from 'node:test';
import path from 'node:path';
import { Commands } from './commands.ts';
import { ApiRuns } from '../topics/api-runs.ts';
import { ApiRunRecords } from '../topics/api-run-records.ts';
import { Schedules } from '../schedules/schedules.ts';
import { AgentSchedules } from '../schedules/agent-schedules.ts';
import { AgentTasks } from '../tasks/agent-tasks.ts';
import { AgentHistory } from '../tasks/agent-history.ts';
import { Waiting } from '../tasks/waiting.ts';
import { AgentRefs } from '../tasks/agent-refs.ts';
import { TaskRefs, taskRefsState } from '../tasks/task-refs.ts';
import { TopicViews } from '../topics/topic-views.ts';
import { Messages } from '../messages/messages.ts';
import { Judgments } from '../messages/draft-judgments.ts';
import { Outbox } from '../messages/outbox.ts';
import { AgentKnowledge } from '../knowledge/agent-knowledge.ts';
import { KnowledgeStore } from '../knowledge/knowledge.ts';
import { Skills } from '../skill-platform/skills.ts';
import { AgentSettings } from '../settings/agent-settings.ts';
import { Settings } from '../settings/settings.ts';
import { ServiceCalls } from './service-calls.ts';
import { askFixture, assert, fixtureApp, listed, otherApp, ownerWaitsOf, route } from '../testing/fixtures.ts';
import type { NormalizedMessage } from '@larksuite/channel';
import type { Binding } from '../feishu/contracts.ts';
import type { Machine } from '../machines/contracts.ts';
import type { TranscriptResult } from '../machines/link.ts';

// Every norn command that agents run, from every kind of caller: the agent of a topic of the owner's direct chat, of a topic of a group, of
// the resident, of a run of a schedule, of a run through the interface and of a background ask; an agent that no session holds; a request
// that names no agent, which the runtime could not tell; and the agent of a topic whose machine Bridge disconnected. Each caller gets what
// it got before the commands were registered with one registry, apart from the refusals that the registry words once. The control plane is
// wired as server.ts wires it; the registry is the one way in, as the link hands every request in.

type World = Awaited<ReturnType<typeof world>>;

// A setting for norn setting to change.
const digest = {
  key: 'digest',
  name: '每日小结',
  about: '打开时每天写一份小结，关闭后不写。',
  values: [
    { value: 'on', label: '打开' },
    { value: 'off', label: '关闭' },
  ],
  default: 'on',
};

// A control plane with one agent of each kind of caller, as refs[kind] names it, over the fixture of the asks: f.t is a topic of the group
// 个人助手 whose agent is a1, and the owner's direct chat 私聊, 评审群 and the bindings around them are there.
async function world() {
  const f = await askFixture();
  const now = () => Date.now();
  const home: Binding = {
    ...route,
    id: 'home',
    appId: otherApp.id,
    name: '常驻私聊',
    chatId: 'oc_home',
    chatType: 'p2p',
    defaultProjectId: undefined,
    resident: { projectId: 'p', agentConfigId: 'c' },
  };
  f.store.data.bindings.push(home);
  f.store.save();
  const schedules = new Schedules(f.store.schedules, {
    topics: f.topics,
    sessions: f.sessions,
    agents: f.agentSpecs,
    workspaces: f.workspaceRecord,
    askModel: f.deps.askModel,
    machine: f.deps.machine,
    online: f.deps.online,
    app: fixtureApp,
    send: async () => 'om_post',
    members: async () => [],
    now,
    every: 24 * 3600000,
  });
  schedules.start();
  const apiRuns = new ApiRuns(f.store.topics, {
    records: new ApiRunRecords(path.join(f.dir, 'tasks.db')),
    sessions: f.sessions,
    agentSpecs: f.agentSpecs,
    machine: f.deps.machine,
    online: f.deps.online,
    readTranscript: async () => ({ found: false, entries: [], incomplete: false }),
    now,
  });
  const readTranscript = async (): Promise<TranscriptResult> => ({ found: false, entries: [], incomplete: false });
  const topicViews = new TopicViews({
    store: f.store.topics,
    topics: f.topics,
    asks: { find: (id) => f.asks.find(id) },
    connected: () => true,
  });
  const tasks = f.tasks;
  const messages = new Messages(f.store.messages, {
    tasks,
    topics: f.topics,
    app: fixtureApp,
    owner: () => null,
    channel: () => null,
    channelOps: ownerChannel(async () => {
      throw Error('no machine in this test');
    }),
    send: async () => 'om_card',
    updateCard: async () => {},
    outbox: new Outbox(path.join(f.dir, 'outbox')),
    agentPrefix: () => false,
    routes: noLogins.routes,
    judgments: new Judgments(':memory:'),
  });
  const agentHistory = new AgentHistory(f.store.tasks, {
    topics: f.topics,
    runs: schedules,
    asks: f.asks,
    sessions: f.sessions,
    agentsOf: () => f.rt.agents.map(f.rt.info),
    online: f.deps.online,
    links: feishuLinksOf(f),
    readTranscript,
  });
  const agentSchedules = new AgentSchedules(f.store.schedules, {
    topics: f.topics,
    schedules,
    app: fixtureApp,
    updateCard: async () => {},
  });
  const waiting = new Waiting({
    waits: ownerWaitsOf(f, { messages, agentSchedules }),
    topics: f.topics,
    runs: schedules,
    apiRuns,
    asks: f.asks,
  });
  const agentTasks = new AgentTasks(f.store.tasks, {
    topics: f.topics,
    adoption: f.topics.adoption,
    views: topicViews,
    links: feishuLinksOf(f),
    tasks,
    history: agentHistory,
    runs: schedules,
    sessions: f.sessions,
    asks: f.asks,
    app: fixtureApp,
    online: f.deps.online,
    send: async (_a, chatId) => 'om_root_' + chatId,
  });
  const agentRefs = new AgentRefs(new TaskRefs({ dir: f.dir, data: taskRefsState(), save: () => {}, log: () => {} }), {
    topics: f.topics,
    topicTasks: f.store.links,
    tasks,
    asks: f.asks,
    runs: schedules,
    apiRuns,
  });
  const skills = new Skills(
    f.store.skills,
    skillFiles(async () => {
      throw Error('no machine in this test');
    }),
  );
  const serviceCalls = new ServiceCalls({ offers: () => [], call: async () => ({}), log: () => {} });
  const agentKnowledge = new AgentKnowledge(f.store.knowledge, new KnowledgeStore(':memory:'), {
    topics: f.topics,
    runs: schedules,
    asks: f.asks,
  });
  const settings = new Settings(':memory:', { own: [digest], log: () => {} });
  const agentSettings = new AgentSettings(settings, { topics: f.topics, asks: f.asks, runs: schedules });
  // The registry of the commands, as server.ts builds it.
  const commands = fixtureCommands(new Commands({ sessions: f.sessions }), f.sessions, (_, ref) => ref === 'w9:p9');
  for (const module of [
    agentTasks,
    agentHistory,
    waiting,
    agentRefs,
    messages,
    agentSchedules,
    skills,
    agentKnowledge,
    agentSettings,
    serviceCalls,
  ])
    module.register(commands);
  for (const plugin of [f.topics, apiRuns, f.asks]) plugin.register(commands);
  const dispatch = (m: Machine, kind: string, op: string, body: unknown) => commands.run(m, kind, op, body);

  try {
    return Object.assign(f, {
      dispatch,
      refs: await startCallers(),
      target: targetOf(),
      schedules,
      apiRuns,
      messages,
      agentSchedules,
    });
  } catch (e) {
    schedules.stop();
    f.close();
    throw e;
  }

  // The topic in 评审群 that nobody asked, which ask --topic names.
  function targetOf() {
    return f.store.data.topics.find((t) => t.rootId === 'om_review')!;
  }

  // Starts the agent of each kind of caller, and resolves to their references by kind.
  async function startCallers() {
    const newest = () => f.rt.agents.at(-1)!.ref;
    const handle = async (b: Binding, messageId: string, content: string) => {
      await f.topics.handle(fixtureApp(b.appId), b, {
        senderType: 'user',
        senderId: 'ou_user',
        chatId: b.chatId,
        rawContentType: 'text',
        messageId,
        content,
      } as NormalizedMessage);
      await f.settle();
      return newest();
    };
    const dm = f.store.data.bindings.find((b) => b.id === 'dm')!;
    const review = f.store.data.bindings.find((b) => b.id === 'review')!;
    const refs: Record<string, string | undefined> = { group: 'a1' };
    refs.direct = await handle(dm, 'om_dm', '帮我看一下登录页');
    refs.resident = await handle(home, 'om_home', '今天有什么事');
    await handle(review, 'om_review', '评审一下这个改动');
    const s = schedules.add({
      bindingId: 'b',
      mode: 'run',
      cron: '0 9 * * *',
      timeZone: 'Asia/Shanghai',
      task: '总结',
    });
    await schedules.triggerNow(s.id);
    await schedules.settled();
    await f.settle();
    refs.run = newest();
    const { id: runId } = await apiRuns.submit({ config: 'machine-b · Claude', prompt: '按要求处理这一段' });
    await apiRuns.started(runId);
    refs.api = newest();
    await commands.run(f.m, 'tasks', 'ask', { agent: 'a1', title: '后台评审', text: '看一下这个改动' });
    await f.settle();
    refs.ask = newest();
    f.rt.agents.push(listed('w9:p9', { kind: 'claude', name: 'terminal', status: 'idle', session: 's-terminal' }));
    // An agent that has just started has reported no session, so there is no conversation to read (see task history below).
    f.rt.agents.push(listed('w9:p8', { kind: 'claude', name: 'fresh', status: 'idle' }));
    refs.outside = 'w9:p9';
    refs.unknown = undefined;
    refs.disconnected = 'a1';
    return refs;
  }
}

// What a caller reads of a command: ok and the fields of the answer, or the refusal as the agent reads it.
async function outcome(w: World, caller: string, kind: string, op: string, body: Record<string, unknown>) {
  const ref = w.refs[caller];
  const m = caller === 'disconnected' ? { ...w.m, enabled: false } : w.m;
  try {
    const answer = await w.dispatch(m, kind, op, { ...body, ...(ref && { agent: ref }) });
    return (
      'ok:' +
      Object.keys(answer as object)
        .sort()
        .join(',')
    );
  } catch (e) {
    return (e as Error).message;
  }
}

// The commands, in the order in which a caller runs them: those that change who the caller is (end, bind) come last.
const commands = (w: World): [string, string, string, Record<string, unknown>][] => [
  ['task chats', 'tasks', 'chats', {}],
  ['task targets', 'tasks', 'targets', {}],
  ['task list', 'tasks', 'list', {}],
  ['task agents', 'tasks', 'agents', {}],
  ['task history', 'tasks', 'history', { target: 'machine-b/w9:p8' }],
  ['task waiting', 'tasks', 'waiting', {}],
  ['task open', 'tasks', 'open', { title: '修登录', prompt: '把登录页的报错修掉' }],
  ['task open --chat', 'tasks', 'open', { chat: '评审群', title: '修登录', prompt: '把登录页的报错修掉' }],
  ['task ask', 'tasks', 'ask', { title: '评审', text: '看一下这个改动' }],
  ['task ask --chat', 'tasks', 'ask', { chat: '评审群', title: '评审', text: '看一下这个改动' }],
  ['task ask --topic', 'tasks', 'continue', { topic: w.target.id, text: '补一句' }],
  ['task ref', 'tasks', 'ref', { url: 'https://code.example.com/team/app/merge_requests/12', label: '登录修复' }],
  ['task refs', 'tasks', 'refs', {}],
  ['task unref', 'tasks', 'unref', { all: true }],
  ['task nope', 'tasks', 'nope', {}],
  ['message attach', 'messages', 'attach', { messageId: 'om_x' }],
  ['message reply', 'messages', 'reply', { messageId: 'om_x', text: '好的' }],
  ['message send', 'messages', 'send', { chatId: 'oc_x', text: '好的' }],
  ['message withdraw', 'messages', 'withdraw', { draftId: 'd1' }],
  ['message nope', 'messages', 'nope', {}],
  ['schedule list', 'schedules', 'list', {}],
  ['schedule runs', 'schedules', 'runs', { id: 'nope' }],
  ['schedule add', 'schedules', 'add', { mode: 'run', cron: '0 9 * * *', timeZone: 'Asia/Shanghai', task: '总结' }],
  ['schedule pause', 'schedules', 'pause', { id: 'nope' }],
  ['schedule send', 'schedules', 'send', { text: '通知一下' }],
  ['schedule nope', 'schedules', 'nope', {}],
  ['skill list', 'skills', 'list', {}],
  ['skill search', 'skills', 'search', { query: 'x' }],
  ['skill read', 'skills', 'read', { name: 'nope' }],
  ['skill nope', 'skills', 'nope', {}],
  ['knowledge bases', 'knowledge', 'bases', {}],
  ['knowledge search', 'knowledge', 'search', { query: '登录' }],
  ['knowledge read', 'knowledge', 'read', { id: 'nope' }],
  ['knowledge nope', 'knowledge', 'nope', {}],
  ['setting list', 'settings', 'list', {}],
  ['setting set', 'settings', 'set', { key: 'digest', value: 'off' }],
  ['setting nope', 'settings', 'nope', {}],
  ['call --list', 'services', 'list', {}],
  ['call', 'services', 'call', { service: 'nope' }],
  ['call nope', 'services', 'nope', {}],
  ['task end', 'tasks', 'end', { outcome: 'achieved', reason: '做完了' }],
  ['task bind', 'tasks', 'bind', { chat: '评审群', title: '接着做' }],
];

const callers = ['direct', 'group', 'resident', 'run', 'api', 'ask', 'outside', 'unknown', 'disconnected'];

test('every command answers every kind of caller as the table below says', async () => {
  const seen: Record<string, Record<string, string>> = {};
  for (const caller of callers) {
    const w = await world();
    try {
      seen[caller] = {};
      for (const [name, kind, op, body] of commands(w)) seen[caller][name] = await outcome(w, caller, kind, op, body);
    } finally {
      w.schedules.stop();
      w.close();
    }
  }
  assert.deepEqual(seen, expected);
});

// The agent of a background ask has no thread in Feishu, so the owner would never see the cards of what it drafts or proposes. Refused by
// norn message and norn schedule, it leaves nothing behind: no draft, no proposal, no schedule and no message posted.
test('the agent of a background ask that norn message and norn schedule refuse leaves nothing drafted, proposed, created or posted', async () => {
  const w = await world();
  try {
    const schedulesBefore = structuredClone(w.store.data.schedules);
    const repliesBefore = w.replies.length;
    const refused: [string, string, Record<string, unknown>, string][] = [
      ['messages', 'attach', { messageId: 'om_x' }, inAsk('norn message')],
      ['messages', 'send', { chatId: 'oc_x', text: '好的' }, inAsk('norn message')],
      [
        'schedules',
        'add',
        { mode: 'run', cron: '0 9 * * *', timeZone: 'Asia/Shanghai', task: '总结' },
        inAsk('norn schedule'),
      ],
      ['schedules', 'send', { text: '通知一下' }, inAsk('norn schedule')],
    ];
    for (const [kind, op, body, refusal] of refused)
      assert.equal(await outcome(w, 'ask', kind, op, body), refusal, `${kind} ${op}`);
    assert.deepEqual((await w.messages.waitingDrafts()).items, []);
    assert.deepEqual((await w.agentSchedules.waitingProposals()).items, []);
    assert.deepEqual(w.store.data.schedules, schedulesBefore);
    assert.equal(w.replies.length, repliesBefore);
  } finally {
    w.schedules.stop();
    w.close();
  }
});

// The refusals that several commands share, as each module or the registry words them.
const noRef = (command: string) => `缺少 Agent 的引用：${command} 要由运行时里的 Agent 运行`;
const disconnected = 'Bridge 已断开机器 machine-b 的桥接';
const unknownOp = '未知的操作：nope';
const noTopic = (command: string) => `这个 Agent 不属于任何进行中的飞书话题：${command} 只能由飞书话题里的 Agent 运行`;
const inAsk = (command: string) =>
  `${command} 不能在后台会话里用：这个会话是另一个 Agent 用 norn task ask 在后台请来的，飞书里没有它的线程，所有者看不到要确认的卡片。` +
  '把要说的写进回复，提请求的 Agent 会收到';
const noKnowledgeCaller =
  '这个 Agent 不属于任何进行中的飞书话题或自动化任务运行：norn knowledge 只能由飞书话题或自动化任务运行里的 Agent 运行';
const noChannel = '没有在线的机器提供所有者通道：请所有者在一台机器的客户端配置里加上 ownerChannel';
// What the registry tells an agent that no session holds, for a command that needs one.
const notInSession = (command: string) => `这个 Agent 不属于 Bridge 的任何会话：${command} 要由会话里的 Agent 运行`;
const bindFirst = (doing: string) =>
  `这个 Agent 还没有飞书话题，对方的回复没有地方交给它：先用 norn task bind 绑定一个话题，再${doing}`;

// What each command answers, by the callers that get the same answer; all is every caller.
const all = callers;
// What norn task ref, refs and unref tell the agent of a run, whose agent closes when the run ends.
const refsInRun =
  '自动化任务的独立运行里的 Agent 不能挂链接：这次运行结束时 Agent 就关掉了，挂上也收不到事件。要跟进一个外部对象，先用 norn task bind 绑定一个话题，再在话题里挂';
const refsInApiRun = '接口运行里的 Agent 不能挂链接：这次运行结束时 Agent 就关掉了，挂上也收不到事件';
const answers: Record<string, [string[], string][]> = {
  'task chats': [
    [['direct', 'group', 'resident', 'run', 'api', 'ask', 'outside'], 'ok:chats'],
    [['unknown'], noRef('norn task')],
    [['disconnected'], disconnected],
  ],
  'task targets': [
    [['direct', 'group', 'resident', 'run', 'api', 'ask', 'outside'], 'ok:configs,projects'],
    [['unknown'], noRef('norn task')],
    [['disconnected'], disconnected],
  ],
  'task list': [
    [['direct', 'group', 'resident', 'ask'], 'ok:earlier,topics'],
    [
      ['run', 'api'],
      '这个 Agent 不属于任何进行中的飞书话题，Bridge 只记得话题里的 Agent 开的话题：你没有开过能列出的话题',
    ],
    [['unknown'], noRef('norn task')],
    [['disconnected'], disconnected],
    [['outside'], notInSession('norn task')],
  ],
  'task agents': [
    [['direct', 'resident', 'api', 'outside', 'unknown'], 'ok:agents'],
    [['group'], '群聊的话题里的 Agent 不能用 agents 和 history：读到的内容可能被发到群里'],
    [['run'], '自动化任务运行里的 Agent 不能用 agents 和 history：读到的内容可能被发到自动化任务的聊天里'],
    [['ask'], '后台会话里的 Agent 不能用 agents 和 history：读到的内容可能被交给提请求的 Agent'],
    [['disconnected'], disconnected],
  ],
  'task history': [
    [['direct', 'resident', 'api', 'outside', 'unknown'], 'machine-b/w9:p8 还没有会话，没有对话可读'],
    [['group'], '群聊的话题里的 Agent 不能用 agents 和 history：读到的内容可能被发到群里'],
    [['run'], '自动化任务运行里的 Agent 不能用 agents 和 history：读到的内容可能被发到自动化任务的聊天里'],
    [['ask'], '后台会话里的 Agent 不能用 agents 和 history：读到的内容可能被交给提请求的 Agent'],
    [['disconnected'], disconnected],
  ],
  'task waiting': [
    [['direct', 'group', 'resident'], 'ok:onOwner,ownerOn'],
    [
      ['run'],
      '自动化任务运行里的 Agent 不能用 norn task waiting：里面有以所有者身份起草的消息和同事的名字，可能被发到自动化任务的聊天里',
    ],
    [
      ['api'],
      '接口运行里的 Agent 不能用 norn task waiting：里面有以所有者身份起草的消息和同事的名字，可能被交给发起运行的服务',
    ],
    [
      ['ask'],
      '后台会话里的 Agent 不能用 norn task waiting：里面有以所有者身份起草的消息和同事的名字，可能被交给提请求的 Agent',
    ],
    [['unknown'], noRef('norn task')],
    [['disconnected'], disconnected],
    [['outside'], notInSession('norn task')],
  ],
  'task ref': [
    [['direct', 'group', 'ask'], 'ok:refs,shared,url'],
    [
      ['resident'],
      '常驻 Agent 不能挂链接：常驻 Agent 的任务不会结束，挂上的链接永远不会过期。要跟进一个外部对象，用 norn task open 另开话题，在那个话题里挂',
    ],
    [['run'], refsInRun],
    [['api'], refsInApiRun],
    [['unknown'], noRef('norn task')],
    [['disconnected'], disconnected],
    [['outside'], notInSession('norn task')],
  ],
  'task refs': [
    [['direct', 'group', 'resident', 'ask'], 'ok:refs'],
    [['run'], refsInRun],
    [['api'], refsInApiRun],
    [['unknown'], noRef('norn task')],
    [['disconnected'], disconnected],
    [['outside'], notInSession('norn task')],
  ],
  'task unref': [
    [['direct', 'group', 'resident', 'ask'], 'ok:refs,removed'],
    [['run'], refsInRun],
    [['api'], refsInApiRun],
    [['unknown'], noRef('norn task')],
    [['disconnected'], disconnected],
    [['outside'], notInSession('norn task')],
  ],
  'task open': [
    [['direct', 'group', 'resident', 'ask'], 'ok:chat,notifies,rootMessageId,title,topicId'],
    [
      ['run', 'api', 'outside'],
      '这个 Agent 没有飞书话题，不写 --chat 时不知道开在哪个机器人的单聊里：用 --chat 指定聊天。现有的聊天：「个人助手」、「评审群」、「外部群」、「停用群」（已停用）、「同名群」、「同名群」、「私聊」、「常驻私聊」',
    ],
    [['unknown'], noRef('norn task')],
    [['disconnected'], disconnected],
  ],
  'task open --chat': [
    [['direct', 'group', 'resident', 'run', 'api', 'ask', 'outside'], 'ok:chat,notifies,rootMessageId,title,topicId'],
    [['unknown'], noRef('norn task')],
    [['disconnected'], disconnected],
  ],
  'task ask': [
    [['direct', 'group', 'resident', 'ask'], 'ok:background,title,topicId'],
    [['run', 'api'], bindFirst('提请求')],
    [['unknown'], noRef('norn task')],
    [['disconnected'], disconnected],
    [['outside'], notInSession('norn task')],
  ],
  'task ask --chat': [
    [['direct', 'group', 'resident', 'ask'], 'ok:chat,rootMessageId,title,topicId'],
    [['run', 'api'], bindFirst('提请求')],
    [['unknown'], noRef('norn task')],
    [['disconnected'], disconnected],
    [['outside'], notInSession('norn task')],
  ],
  'task ask --topic': [
    [['direct', 'resident'], 'ok:chat,messageId,title,topicId'],
    [
      ['group'],
      '群聊的话题里的 Agent 不能用 ask --topic 向没问过的话题发消息：群里的人都能看到发出的消息，也看得到对方的回复',
    ],
    [
      ['run'],
      '自动化任务运行里的 Agent 不能用 ask --topic 向没问过的话题发消息：它的输出该发到任务的聊天里，不该转去向别的话题发消息',
    ],
    [['api'], bindFirst('发消息')],
    [
      ['ask'],
      '后台会话里的 Agent 不能用 ask --topic 向没问过的话题发消息：它自己的回复另有地方去，不该再向别的话题发消息',
    ],
    [['unknown'], noRef('norn task')],
    [['disconnected'], disconnected],
    [['outside'], notInSession('norn task')],
  ],
  'task nope': [[all, unknownOp]],
  'message attach': [
    [['direct', 'group', 'resident'], noChannel],
    [['run', 'api'], noTopic('norn message')],
    [['ask'], inAsk('norn message')],
    [['unknown'], noRef('norn message')],
    [['disconnected'], disconnected],
    [['outside'], notInSession('norn message')],
  ],
  'message reply': [
    [['direct', 'group', 'resident'], noChannel],
    [['run', 'api'], noTopic('norn message')],
    [['ask'], inAsk('norn message')],
    [['unknown'], noRef('norn message')],
    [['disconnected'], disconnected],
    [['outside'], notInSession('norn message')],
  ],
  'message send': [
    [['direct', 'group', 'resident'], noChannel],
    [['run', 'api'], noTopic('norn message')],
    [['ask'], inAsk('norn message')],
    [['unknown'], noRef('norn message')],
    [['disconnected'], disconnected],
    [['outside'], notInSession('norn message')],
  ],
  'message withdraw': [
    [['direct', 'group', 'resident'], noChannel],
    [['run', 'api'], noTopic('norn message')],
    [['ask'], inAsk('norn message')],
    [['unknown'], noRef('norn message')],
    [['disconnected'], disconnected],
    [['outside'], notInSession('norn message')],
  ],
  'message nope': [[all, unknownOp]],
  'schedule list': [
    [['direct', 'group', 'resident'], 'ok:binding,schedules,topicId'],
    [['run', 'api'], noTopic('norn schedule')],
    [['ask'], inAsk('norn schedule')],
    [['unknown'], noRef('norn schedule')],
    [['disconnected'], disconnected],
    [['outside'], notInSession('norn schedule')],
  ],
  'schedule runs': [
    [['direct', 'group', 'resident'], '定时任务不存在'],
    [['run', 'api'], noTopic('norn schedule')],
    [['ask'], inAsk('norn schedule')],
    [['unknown'], noRef('norn schedule')],
    [['disconnected'], disconnected],
    [['outside'], notInSession('norn schedule')],
  ],
  'schedule add': [
    [['direct', 'group', 'resident'], 'ok:proposal'],
    [['run', 'api'], noTopic('norn schedule')],
    [['ask'], inAsk('norn schedule')],
    [['unknown'], noRef('norn schedule')],
    [['disconnected'], disconnected],
    [['outside'], notInSession('norn schedule')],
  ],
  'schedule pause': [
    [['direct', 'group', 'resident'], '定时任务不存在'],
    [['run', 'api'], noTopic('norn schedule')],
    [['ask'], inAsk('norn schedule')],
    [['unknown'], noRef('norn schedule')],
    [['disconnected'], disconnected],
    [['outside'], notInSession('norn schedule')],
  ],
  'schedule send': [
    [
      ['direct', 'group', 'resident', 'api'],
      '当前 Agent 不是正在运行的独立定时任务：只有在定时任务独立运行时才能用 norn schedule send 往绑定的聊天发消息',
    ],
    [['run'], 'ok:chat,messageIds'],
    [['ask'], inAsk('norn schedule')],
    [['unknown'], noRef('norn schedule')],
    [['disconnected'], disconnected],
    [['outside'], notInSession('norn schedule')],
  ],
  'schedule nope': [[all, unknownOp]],
  'skill list': [
    [['direct', 'group', 'resident', 'run', 'api', 'ask', 'outside', 'unknown'], 'ok:skills'],
    [['disconnected'], disconnected],
  ],
  'skill search': [
    [['direct', 'group', 'resident', 'run', 'api', 'ask', 'outside', 'unknown'], 'ok:skills'],
    [['disconnected'], disconnected],
  ],
  'skill read': [
    [['direct', 'group', 'resident', 'run', 'api', 'ask', 'outside', 'unknown'], 'skill 不存在：nope'],
    [['disconnected'], disconnected],
  ],
  'skill nope': [[all, unknownOp]],
  'knowledge bases': [
    [['direct', 'group', 'resident', 'run', 'ask'], 'ok:bases,preloadLimit'],
    [['api'], noKnowledgeCaller],
    [['unknown'], noRef('norn knowledge')],
    [['disconnected'], disconnected],
    [['outside'], notInSession('norn knowledge')],
  ],
  'knowledge search': [
    [['direct', 'group', 'resident', 'run', 'ask'], 'ok:entries'],
    [['api'], noKnowledgeCaller],
    [['unknown'], noRef('norn knowledge')],
    [['disconnected'], disconnected],
    [['outside'], notInSession('norn knowledge')],
  ],
  'knowledge read': [
    [['direct', 'group', 'resident', 'run', 'ask'], '条目不存在：nope'],
    [['api'], noKnowledgeCaller],
    [['unknown'], noRef('norn knowledge')],
    [['disconnected'], disconnected],
    [['outside'], notInSession('norn knowledge')],
  ],
  'knowledge nope': [[all, unknownOp]],
  'setting list': [
    [['direct', 'resident'], 'ok:settings'],
    [
      ['group', 'run', 'api', 'ask'],
      '设置只能在回复不会到群里的会话里看：所有者单聊里的话题、它的后台会话和挂在这个单聊上的自动化任务。',
    ],
    [['unknown'], noRef('norn setting')],
    [['disconnected'], disconnected],
    [['outside'], notInSession('norn setting')],
  ],
  'setting set': [
    [['direct'], 'ok:previous,setting'],
    // The owner's message joined the turn in which the resident agent reads its instructions, and the agent has not shown yet that it has it.
    [['resident'], '所有者的消息还没确认归入本轮，请稍后再试。'],
    [
      ['group', 'run', 'api', 'ask'],
      '只有所有者单聊里的话题能改设置，而且它的回复不能还转给群里的话题。群里的话题、后台会话和自动化任务的运行都不能改，请所有者在单聊里提出。',
    ],
    [['unknown'], noRef('norn setting')],
    [['disconnected'], disconnected],
    [['outside'], notInSession('norn setting')],
  ],
  'setting nope': [[all, unknownOp]],
  'call --list': [[all, 'ok:services']],
  call: [[all, '没有机器提供服务「nope」；现在没有任何服务']],
  'call nope': [[all, unknownOp]],
  'task end': [
    [['direct', 'group'], 'ok:outcome,reason,task'],
    [['resident'], '常驻 Agent 的会话不用结束任务：每天 04:00 会自动换新会话。这一件事做完了，直接回复所有者就行。'],
    [['run'], 'ok:outcome,reason,run,schedule'],
    [
      ['api'],
      '这个 Agent 不属于任何进行中的飞书话题或自动化任务运行：norn task end 只能由飞书话题或自动化任务独立运行里的 Agent 运行',
    ],
    [['ask'], 'ok:ask,outcome,reason'],
    [['unknown'], noRef('norn task')],
    [['disconnected'], disconnected],
    [['outside'], notInSession('norn task')],
  ],
  'task bind': [
    [['direct', 'group', 'resident'], '这个 Agent 已经属于一个飞书话题，不用再绑定'],
    [['run', 'outside'], 'ok:chat,rootMessageId,title,topicId'],
    [['api'], '这个 Agent 属于服务经接口发起的一次运行，会随这次运行一起结束，不能绑定到话题'],
    [['ask'], '这个 Agent 是另一个 Agent 在后台请来的，会随这个后台会话结束，不能绑定到话题'],
    [['unknown'], noRef('norn task')],
    [['disconnected'], disconnected],
  ],
};
const expected = Object.fromEntries(
  callers.map((caller) => [
    caller,
    Object.fromEntries(
      Object.entries(answers).map(([command, rows]) => [command, rows.find(([who]) => who.includes(caller))![1]]),
    ),
  ]),
);
