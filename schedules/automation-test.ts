import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { AgentSchedules } from './agent-schedules.ts';
import { ApiSetup } from '../server/api-setup.ts';
import { Store } from '../server/storage.ts';
import { Platforms } from '../feishu/platform.ts';
import { ReceivedMessages } from '../feishu/received-messages.ts';
import { format, usage } from './schedule-command.ts';
import { Schedules } from './schedules.ts';
import { PolledRuntimes } from '../machines/polled-runtime.ts';
import { Sessions } from '../sessions/sessions.ts';
import { AgentSpecs } from '../capabilities/agent-spec.ts';
import { Workspaces } from '../capabilities/workspaces.ts';
import type { ConsoleState } from '../server/console-state.ts';
import type { MachineRuntime } from '../machines/machine-runtime.ts';
import type { AgentReply, ListedAgent } from '../machines/runtime.ts';
import type { App, Binding } from '../feishu/contracts.ts';
import type { Machine } from '../machines/contracts.ts';
import type { TriggerMessage } from './contracts.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'norn-automation-test-'));
// What stops the schedules and the sessions that the tests built, whose reading would keep the process running.
const stops: (() => void)[] = [];
after(() => {
  for (const stop of stops) stop();
  fs.rmSync(root, { recursive: true, force: true });
});

function setup(name: string) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const store = new Store(dir);
  const machine: Machine = { id: 'm1', name: 'worker-a', enabled: true };
  const app: App = {
    id: 'a1',
    name: '协作助手',
    appId: 'cli_bridge_app',
    appSecret: 'sec',
    domain: 'feishu',
    allowedUsers: ['ou_owner1'],
    enabled: true,
    verifiedAt: 1,
    botOpenId: 'ou_bridge_bot',
  };
  const group: Binding = {
    id: 'b1',
    name: '巡检测试群',
    appId: 'a1',
    chatId: 'oc_group1',
    chatType: 'group',
    requireMention: true,
    enabled: true,
    defaultProjectId: 'p1',
  };
  const dm: Binding = {
    id: 'b_dm',
    name: '私聊',
    appId: 'a1',
    chatId: 'oc_dm1',
    chatType: 'p2p',
    requireMention: false,
    enabled: true,
  };
  store.data.machines.push(machine);
  store.data.apps.push(app);
  store.data.projects.push({
    id: 'p1',
    name: 'ops-check',
    description: '巡检项目',
    repos: [],
    skills: [],
    workMode: 'isolated',
  });
  store.data.agentConfigs.push({
    id: 'c1',
    name: 'worker-a · Codex',
    machineId: 'm1',
    kind: 'codex',
  });
  store.data.defaultAgentConfigId = 'c1';
  store.data.bindings.push(group, dm);
  store.save();

  let nowMs = Date.parse('2026-12-07T02:00:00Z');
  let nextAgent = 0;
  const agents = new Map<string, ListedAgent>();
  const replies = new Map<string, AgentReply[]>();
  const prompts: string[] = [];
  const posted: { chatId: string; card: object }[] = [];
  const runtime: MachineRuntime = {
    list: async () => [...agents.values()],
    start: async (_m, params) => {
      const ref = `a${++nextAgent}`;
      const agent: ListedAgent = {
        ref,
        kind: params.kind,
        name: params.name,
        cwd: params.cwd,
        status: 'idle',
        claimed: false,
        stateSeq: 1,
        replySeq: 0,
        requestIds: [],
        labels: [],
      };
      agents.set(ref, agent);
      replies.set(ref, []);
      return ref;
    },
    prompt: async (_m, ref, text) => {
      prompts.push(text);
      const a = agents.get(ref)!;
      a.status = 'working';
      a.stateSeq += 1;
      return { ...a };
    },
    replies: async (_m, ref, afterSeq = 0) => (replies.get(ref) ?? []).filter((r) => r.seq > afterSeq),
    toolCalls: async () => [],
    requests: async () => [],
    answer: async () => {},
    interrupt: async () => {},
    claim: async (_m, ref) => {
      const a = agents.get(ref)!;
      a.claimed = true;
    },
    release: async (_m, ref) => {
      const a = agents.get(ref);
      if (a) a.claimed = false;
    },
    close: async (_m, ref) => {
      agents.delete(ref);
    },
  };
  const finishAgent = (ref: string, text: string) => {
    const a = agents.get(ref)!;
    a.status = 'done';
    a.stateSeq += 1;
    a.replySeq = (a.replySeq ?? 0) + 1;
    replies.get(ref)!.push({ seq: a.replySeq, text, truncated: false });
  };

  // The schedules over store s and their runs on the session layer, as the control plane builds them (see server.ts): the polled runtime over
  // the fake runtime, the sessions on it and the agent specs, with their records in tasks.db of the test's directory, all started; build
  // again over the same files, after stopping the ones before, is a restart of the control plane. poll() hands the list of the fake runtime
  // to the polled runtime, as the control plane's poll does, and waits until the sessions and the schedules have taken what follows.
  const database = path.join(dir, 'tasks.db');
  function build(s: Store) {
    const machineOf = (id: string) => {
      const found = s.data.machines.find((x) => x.id === id);
      if (!found) throw Error('机器连接不存在');
      return found;
    };
    const now = () => nowMs;
    const runtimes = new PolledRuntimes({
      runtime,
      prepareLaunch: async () => ({ args: [], resumed: false }),
      machine: machineOf,
      database,
      now,
    });
    const sessions = new Sessions({ runtime: (id) => runtimes.of(id), database, now });
    const workspaces = new Workspaces(database);
    const agentSpecs = new AgentSpecs({
      workspaces,
      prepareWorkspace: async () => ({ dir: path.join(dir, 'ws') }),
      removeWorkspace: async () => ({ branchKept: false }),
      placeSkills: async () => [],
      knowledgeForProject: () => [],
      machine: machineOf,
      online: () => true,
      project: (id) => s.data.projects.find((p) => p.id === id),
    });
    const schedules = new Schedules(s.schedules, {
      topics: {
        find: () => undefined,
        statusOf: async () => undefined,
        takesInput: () => false,
        promptRun: async () => {},
        notify: async () => {},
        post: async () => 'om_reply_1',
        keepOwnerNotice: () => {},
      },
      sessions,
      agents: agentSpecs,
      workspaces,
      askModel: async () => '',
      machine: machineOf,
      online: () => true,
      app: (id) => {
        const found = s.data.apps.find((x) => x.id === id);
        if (!found) throw Error('应用不存在');
        return found;
      },
      send: async (_a, chatId, content) => {
        posted.push({ chatId, card: content.card });
        return 'om_sent_' + posted.length;
      },
      members: async () => [],
      now,
      // The timer of the schedules never comes in a test, which ticks them itself.
      every: 24 * 3600000,
    });
    sessions.start();
    schedules.start();
    const stop = () => {
      schedules.stop();
      void sessions.stop();
    };
    stops.push(stop);
    return {
      schedules,
      sessions,
      settle: () => schedules.settled(),
      async poll() {
        await runtimes.observe(machine, await runtime.list(machine));
        await schedules.settled();
      },
      stop,
    };
  }

  const built = build(store);
  return {
    dir,
    store,
    machine,
    app,
    group,
    dm,
    runtime,
    finishAgent,
    prompts,
    posted,
    schedules: built.schedules,
    sessions: built.sessions,
    settle: built.settle,
    poll: built.poll,
    stop: built.stop,
    build,
    advance: (ms: number) => {
      nowMs += ms;
    },
    setNow: (iso: string) => {
      nowMs = Date.parse(iso);
    },
  };
}

test('a message-triggered task runs on a bot message with message metadata attached, ignores duplicates, and does not tick on cron', async () => {
  const f = setup('msg-basic');
  const s = (f.schedules as any).add({
    bindingId: 'b1',
    mode: 'run',
    trigger: 'message',
    task: '检查超时卡片并决定是否提醒值班人',
    createdBy: { api: true },
  });
  assert.equal(s.trigger, 'message');
  assert.equal(s.cron, undefined);
  assert.equal(s.timeZone, undefined);

  // Cron tick should not fire message-triggered tasks.
  f.advance(60_000);
  await f.schedules.tick();
  assert.equal(f.prompts.length, 0);

  // Deliver a bot message.
  await (f.schedules as any).receiveMessage('b1', {
    messageId: 'om_bot_1',
    chatId: 'oc_group1',
    senderId: 'cli_alert_bot',
    senderName: '告警助手',
    createTime: Date.parse('2026-12-07T02:01:00Z'),
    contentType: 'interactive',
    content: '',
  });
  await f.settle();
  assert.equal(f.prompts.length, 1);
  assert.match(f.prompts[0], /你在自动化任务的一次独立运行中/);
  assert.match(f.prompts[0], /检查超时卡片并决定是否提醒值班人/);
  assert.match(f.prompts[0], /om_bot_1/);
  assert.match(f.prompts[0], /告警助手/);
  assert.match(f.prompts[0], /cli_alert_bot/);
  assert.match(f.prompts[0], /oc_group1/);

  const runs = f.schedules.runs(s.id);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].outcome, 'running');
  assert.equal((runs[0] as any).messageCount, 1);

  // The agent of the run, a1, reports the job done with norn task end (see Sessions.end), and its turn ends.
  await f.sessions.end(f.store.data.schedules[0].active!.session!, { achieved: true, summary: '已核查，无需通知' });
  f.finishAgent('a1', '已核查，无需通知');
  await f.poll();
  assert.equal(f.schedules.runs(s.id)[0].outcome, 'done');

  // Re-delivering the same messageId must be ignored.
  await (f.schedules as any).receiveMessage('b1', {
    messageId: 'om_bot_1',
    chatId: 'oc_group1',
    senderId: 'cli_alert_bot',
    senderName: '告警助手',
    createTime: Date.parse('2026-12-07T02:01:00Z'),
    contentType: 'interactive',
    content: '',
  });
  await f.settle();
  assert.equal(f.prompts.length, 1);
});

test('messages arriving during an active run are queued, survive a restart, and merge into one run when the active run ends', async () => {
  const f = setup('msg-queue');
  const s = (f.schedules as any).add({
    bindingId: 'b1',
    mode: 'run',
    trigger: 'message',
    task: '巡检超时通知',
    createdBy: { api: true },
  });

  await (f.schedules as any).receiveMessage('b1', {
    messageId: 'om_1',
    chatId: 'oc_group1',
    senderId: 'cli_bot_a',
    createTime: Date.parse('2026-12-07T02:00:00Z'),
    contentType: 'interactive',
    content: '第一张卡片',
  });
  await f.settle();
  assert.equal(f.prompts.length, 1);

  // Two more messages arrive while run 1 is still active.
  await (f.schedules as any).receiveMessage('b1', {
    messageId: 'om_2',
    chatId: 'oc_group1',
    senderId: 'cli_bot_a',
    createTime: Date.parse('2026-12-07T02:01:00Z'),
    contentType: 'interactive',
    content: '第二张卡片',
  });
  await (f.schedules as any).receiveMessage('b1', {
    messageId: 'om_3',
    chatId: 'oc_group1',
    senderId: 'cli_bot_b',
    createTime: Date.parse('2026-12-07T02:02:00Z'),
    contentType: 'text',
    content: '第三条提醒',
  });
  await f.settle();
  assert.equal(f.prompts.length, 1);

  // Bridge restarts: everything is built again over the files.
  f.stop();
  const reloadedStore = new Store(f.dir);
  assert.equal((reloadedStore.data.schedules[0] as any).pendingMessages?.length, 2);
  const restarted = f.build(reloadedStore);
  const reloadedSchedules = restarted.schedules;
  await restarted.settle();

  // Run 1, whose agent is a1, ends on the restarted instance: the messages that wait merge into run 2.
  f.finishAgent('a1', '第一轮完成');
  await restarted.poll();

  assert.equal(f.prompts.length, 2);
  assert.match(f.prompts[1], /om_2/);
  assert.match(f.prompts[1], /om_3/);
  assert.match(f.prompts[1], /第二张卡片/);
  assert.match(f.prompts[1], /第三条提醒/);
  const runs = reloadedSchedules.runs(s.id);
  assert.equal(runs.length, 2);
  assert.equal((runs[1] as any).messageCount, 2);
  assert.equal((reloadedStore.data.schedules[0] as any).pendingMessages, undefined);
});

test('senderIds restricts which bots trigger the task, and paused tasks ignore incoming messages', async () => {
  const f = setup('msg-filter-pause');
  f.group.seenBots = [{ id: 'cli_bot_a', name: '值班机器人', lastSeenAt: Date.now() }];
  f.store.save();

  const s = (f.schedules as any).add({
    bindingId: 'b1',
    mode: 'run',
    trigger: 'message',
    senderIds: ['cli_bot_a'],
    task: '只看值班机器人',
    createdBy: { api: true },
  });

  // Console list resolves seen bot name in phrase.
  const listed = f.schedules.consoleList();
  assert.equal((listed[0] as any).trigger, 'message');
  assert.equal(listed[0].phrase, '只认 值班机器人');
  assert.equal(listed[0].next, null);

  // Another bot is ignored.
  await (f.schedules as any).receiveMessage('b1', {
    messageId: 'om_other',
    chatId: 'oc_group1',
    senderId: 'cli_bot_other',
    createTime: Date.parse('2026-12-07T02:00:00Z'),
    contentType: 'interactive',
    content: '',
  });
  assert.equal(f.prompts.length, 0);

  // Paused task ignores even the allowed bot.
  f.schedules.pause(s.id);
  await (f.schedules as any).receiveMessage('b1', {
    messageId: 'om_while_paused',
    chatId: 'oc_group1',
    senderId: 'cli_bot_a',
    createTime: Date.parse('2026-12-07T02:01:00Z'),
    contentType: 'interactive',
    content: '',
  });
  assert.equal(f.prompts.length, 0);

  // Resuming does not replay messages from while paused, and accepts new ones.
  f.schedules.resume(s.id);
  assert.equal(f.prompts.length, 0);
  await (f.schedules as any).receiveMessage('b1', {
    messageId: 'om_after_resume',
    chatId: 'oc_group1',
    senderId: 'cli_bot_a',
    createTime: Date.parse('2026-12-07T02:02:00Z'),
    contentType: 'interactive',
    content: '',
  });
  await f.settle();
  assert.equal(f.prompts.length, 1);
});

test('triggerNow runs a message-triggered task without attached messages and rejects while already running', async () => {
  const f = setup('run-now');
  const s = (f.schedules as any).add({
    bindingId: 'b1',
    mode: 'run',
    trigger: 'message',
    task: '检查最近两小时的告警',
    createdBy: { api: true },
  });

  await (f.schedules as any).triggerNow(s.id);
  await f.settle();
  assert.equal(f.prompts.length, 1);
  assert.match(f.prompts[0], /检查最近两小时的告警/);
  assert.match(f.prompts[0], /手动立即运行/);
  assert.doesNotMatch(f.prompts[0], /触发消息/);
  assert.equal((f.schedules.runs(s.id)[0] as any).manual, true);

  // Calling triggerNow while active throws synchronously.
  assert.throws(() => (f.schedules as any).triggerNow(s.id), /正在运行/);
});

test('message-triggered tasks validate group binding, run mode, and reject cron/timeZone edits', () => {
  const f = setup('msg-validate');
  assert.throws(
    () => (f.schedules as any).add({ bindingId: 'b1', mode: 'run', trigger: 'webhook', task: 'hi' }),
    /触发方式无效/,
  );
  assert.throws(
    () => (f.schedules as any).add({ bindingId: 'b_dm', mode: 'run', trigger: 'message', task: 'hi' }),
    /群聊/,
  );
  assert.throws(
    () => (f.schedules as any).add({ bindingId: 'b1', mode: 'into', trigger: 'message', task: 'hi' }),
    /独立运行/,
  );
  const s = (f.schedules as any).add({
    bindingId: 'b1',
    mode: 'run',
    trigger: 'message',
    task: '原任务',
  });
  assert.throws(() => f.schedules.update(s.id, { cron: '0 9 * * *' }), /没有定时时间/);
  const updated = f.schedules.update(s.id, { task: '新任务', senderIds: ['cli_bot_x'] });
  assert.equal(updated.task, '新任务');
  assert.deepEqual((updated as any).senderIds, ['cli_bot_x']);
});

test('AgentSchedules lists, shows runs, pauses, resumes, removes, and updates task text of message-triggered tasks while rejecting time changes', async () => {
  const f = setup('agent-msg');
  f.group.seenBots = [{ id: 'cli_bot_a', name: '告警助手', lastSeenAt: Date.now() }];
  const topic = {
    id: 't1',
    bindingId: 'b1',
    appId: 'a1',
    chatId: 'oc_group1',
    rootId: 'om_root',
    machineId: 'm1',
    title: '群里话题',
    state: 'open' as const,
    error: '',
    messageIds: [],
    reactions: [],
    cards: [],
    createdAt: Date.now(),
  };
  f.store.data.topics.push(topic);
  f.store.save();

  const cards: object[] = [];
  const agentSchedules = new AgentSchedules(f.store.schedules, {
    topics: {
      callerTopic: () => topic,
      post: async (_t, content) => {
        cards.push(content.card);
        return 'om_card_' + cards.length;
      },
    },
    schedules: f.schedules,
    app: () => f.app,
    updateCard: async (_a, _id, card) => {
      cards.push(card);
    },
    now: () => Date.parse('2026-12-07T02:00:00Z'),
  });

  const s = f.schedules.add({
    bindingId: 'b1',
    mode: 'run',
    trigger: 'message',
    senderIds: ['cli_bot_a'],
    task: '原巡检任务',
    createdBy: { api: true },
  });

  // list & format
  const listed = agentSchedules.list(topic);
  assert.equal(listed.schedules.length, 1);
  assert.equal(listed.schedules[0].trigger, 'message');
  const listText = format('list', listed);
  assert.match(listText, /收到消息时 · 只认 告警助手/);
  assert.doesNotMatch(listText, /下次运行/);

  // trigger a run so runs output is non-empty
  await f.schedules.receiveMessage('b1', {
    messageId: 'om_msg_1',
    chatId: 'oc_group1',
    senderId: 'cli_bot_a',
    senderName: '告警助手',
    createTime: Date.parse('2026-12-07T02:01:00Z'),
    contentType: 'interactive',
    content: '',
  });
  const runsAns = agentSchedules.runs(topic, { id: s.id.slice(0, 8) });
  const runsText = format('runs', runsAns);
  assert.match(runsText, /收到消息时 · 只认 告警助手/);
  assert.match(runsText, /由 1 条消息触发/);

  // update rejecting cron / timeZone
  assert.throws(() => agentSchedules.update(topic, { id: s.id, cron: '0 9 * * *' }), /没有定时时间/);
  assert.throws(() => agentSchedules.update(topic, { id: s.id, timeZone: 'Asia/Shanghai' }), /没有定时时间/);

  // update allowing task text with confirm card
  const proposed = await agentSchedules.update(topic, { id: s.id, task: '改后的巡检任务' });
  assert.equal(cards.length, 1);
  assert.match(JSON.stringify(cards[0]), /收到消息时/);
  assert.match(format('update', proposed), /收到消息时/);

  // confirm click applies the task update
  const toast = agentSchedules.click(f.app, {
    messageId: 'om_card_1',
    operator: { openId: 'ou_owner1' },
    action: { value: { schedule: 'confirm', proposal: proposed.proposal.id } },
  } as any);
  assert.equal(toast.toast.type, 'success');
  assert.equal(f.store.data.schedules[0].task, '改后的巡检任务');

  // pause, resume, remove format cleanly
  assert.match(format('pause', agentSchedules.pause(topic, { id: s.id })), /不会触发/);
  assert.doesNotMatch(format('resume', agentSchedules.resume(topic, { id: s.id })), /下次运行/);
  assert.match(format('remove', agentSchedules.remove(topic, { id: s.id })), /已删除/);
  assert.match(usage, /收到消息时/);
});

test('Platforms.receive routes other bots in enabled bound groups to onBotMessage and records seenBots, while ignoring own bot, humans, p2p, unbound, and disabled chats', async () => {
  const f = setup('platform-bots');
  const humanMsgs: unknown[] = [];
  const unboundMsgs: unknown[] = [];
  const botMsgs: { bindingId: string; msg: TriggerMessage }[] = [];
  const messageApiReplies: Record<string, { sender?: { id?: string; sender_type?: string } }> = {
    om_from_other_via_api: { sender: { id: 'cli_other_api_bot', sender_type: 'app' } },
    om_from_self_via_api: { sender: { id: f.app.appId, sender_type: 'app' } },
  };
  let messageHandler: ((msg: any) => void) | undefined;
  const platforms = new Platforms(f.store.feishu, {
    onMessage: (_a, _b, msg) => humanMsgs.push(msg),
    onUnbound: (_a, msg) => unboundMsgs.push(msg),
    onCardAction: () => ({}),
    onBotMessage: (_a, b, msg) => botMsgs.push({ bindingId: b.id, msg }),
    received: new ReceivedMessages(':memory:'),
    channelFactory: () =>
      ({
        on: (event: string, fn: any) => {
          if (event === 'message') messageHandler = fn;
        },
        onRawEvent: () => {},
        getConnectionStatus: () => ({ state: 'connected' }),
        rawClient: {
          request: async ({ url }: { url: string }) => {
            const id = url.split('/').at(-1)!;
            return { code: 0, data: { items: messageApiReplies[id] ? [messageApiReplies[id]] : [] } };
          },
        },
      }) as any,
  });
  platforms.channel(f.app);

  // 1. Other bot card message in enabled bound group triggers onBotMessage and records seenBots.
  messageHandler!({
    messageId: 'om_card_1',
    chatId: 'oc_group1',
    chatType: 'group',
    senderId: 'ou_other_bot',
    senderName: '巡检小助手',
    senderType: 'bot',
    rawContentType: 'interactive',
    content: '',
    createTime: 1700000000000,
    mentions: [],
    mentionAll: false,
    mentionedBot: false,
    resources: [],
  });
  assert.equal(botMsgs.length, 1);
  assert.equal(botMsgs[0].bindingId, 'b1');
  assert.equal(botMsgs[0].msg.senderId, 'ou_other_bot');
  assert.equal(botMsgs[0].msg.senderName, '巡检小助手');
  assert.equal(humanMsgs.length, 0);
  assert.equal(unboundMsgs.length, 0);
  assert.equal(f.group.seenBots?.length, 1);
  assert.equal(f.group.seenBots![0].id, 'ou_other_bot');
  assert.equal(f.group.seenBots![0].name, '巡检小助手');

  // 2. Bot message with empty senderId but raw sender_id.app_id extracts app_id.
  messageHandler!({
    messageId: 'om_raw_1',
    chatId: 'oc_group1',
    chatType: 'group',
    senderId: '',
    senderType: 'app',
    rawContentType: 'interactive',
    content: '',
    createTime: 1700000001000,
    raw: { sender: { sender_id: { app_id: 'cli_alert_app' }, sender_type: 'app' } },
    mentions: [],
    mentionAll: false,
    mentionedBot: false,
    resources: [],
  });
  assert.equal(botMsgs.length, 2);
  assert.equal(botMsgs[1].msg.senderId, 'cli_alert_app');
  assert.equal(f.group.seenBots?.length, 2);

  // 3. Bot message with no senderId in event falls back to getMessage API; other app triggers, own app is dropped.
  messageHandler!({
    messageId: 'om_from_other_via_api',
    chatId: 'oc_group1',
    chatType: 'group',
    senderId: '',
    senderType: 'bot',
    rawContentType: 'interactive',
    content: '',
    createTime: 1700000002000,
    mentions: [],
    mentionAll: false,
    mentionedBot: false,
    resources: [],
  });
  messageHandler!({
    messageId: 'om_from_self_via_api',
    chatId: 'oc_group1',
    chatType: 'group',
    senderId: '',
    senderType: 'bot',
    rawContentType: 'interactive',
    content: '',
    createTime: 1700000003000,
    mentions: [],
    mentionAll: false,
    mentionedBot: false,
    resources: [],
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(botMsgs.length, 3);
  assert.equal(botMsgs[2].msg.senderId, 'cli_other_api_bot');

  // 4. Bridge's own bot (by botOpenId or appId) never triggers.
  for (const ownId of [f.app.botOpenId!, f.app.appId]) {
    messageHandler!({
      messageId: 'om_self_' + ownId,
      chatId: 'oc_group1',
      chatType: 'group',
      senderId: ownId,
      senderType: 'bot',
      rawContentType: 'interactive',
      content: '',
      createTime: 1700000004000,
      mentions: [],
      mentionAll: false,
      mentionedBot: false,
      resources: [],
    });
  }
  assert.equal(botMsgs.length, 3);

  // 5. Human message goes to onMessage only, never onBotMessage.
  messageHandler!({
    messageId: 'om_human_1',
    chatId: 'oc_group1',
    chatType: 'group',
    senderId: 'ou_owner1',
    senderType: 'user',
    rawContentType: 'text',
    content: '你好',
    createTime: 1700000005000,
    mentions: [],
    mentionAll: false,
    mentionedBot: true,
    resources: [],
  });
  assert.equal(humanMsgs.length, 1);
  assert.equal(botMsgs.length, 3);

  // 6. Unbound group, p2p binding, and disabled binding ignore bot messages.
  messageHandler!({
    messageId: 'om_unbound',
    chatId: 'oc_unbound',
    chatType: 'group',
    senderId: 'ou_other_bot',
    senderType: 'bot',
    rawContentType: 'text',
    content: 'hi',
    createTime: 1700000006000,
    mentions: [],
    mentionAll: false,
    mentionedBot: true,
    resources: [],
  });
  messageHandler!({
    messageId: 'om_p2p',
    chatId: 'oc_dm1',
    chatType: 'p2p',
    senderId: 'ou_other_bot',
    senderType: 'bot',
    rawContentType: 'text',
    content: 'hi',
    createTime: 1700000007000,
    mentions: [],
    mentionAll: false,
    mentionedBot: false,
    resources: [],
  });
  f.group.enabled = false;
  messageHandler!({
    messageId: 'om_disabled_binding',
    chatId: 'oc_group1',
    chatType: 'group',
    senderId: 'ou_other_bot',
    senderType: 'bot',
    rawContentType: 'text',
    content: 'hi',
    createTime: 1700000008000,
    mentions: [],
    mentionAll: false,
    mentionedBot: false,
    resources: [],
  });
  assert.equal(botMsgs.length, 3);
  assert.equal(unboundMsgs.length, 0);
});

test('ApiSetup.createSchedule accepts message-triggered tasks and rejects invalid mode or non-group binding', async () => {
  const f = setup('api-setup-msg');
  const apiSetup = new ApiSetup(f.store.feishu, {
    schedules: f.schedules,
    chatName: async () => '巡检测试群',
  });

  const ok = await apiSetup.answerSchedule({
    bindingId: 'b1',
    trigger: 'message',
    senderIds: ['cli_alert_bot'],
    task: '收到告警卡片后核查',
  });
  assert.equal(ok.status, 200);
  const id = (ok.body as { scheduleId: string }).scheduleId;
  const saved = f.store.data.schedules.find((x) => x.id === id)!;
  assert.equal(saved.trigger, 'message');
  assert.equal(saved.mode, 'run');
  assert.deepEqual(saved.senderIds, ['cli_alert_bot']);

  const badMode = await apiSetup.answerSchedule({
    bindingId: 'b1',
    trigger: 'message',
    mode: 'into',
    task: '不支持发进话题',
  });
  assert.equal(badMode.status, 400);
  assert.equal((badMode.body as { code: string }).code, 'invalid_request');

  const badChat = await apiSetup.answerSchedule({
    bindingId: 'b_dm',
    trigger: 'message',
    task: '私聊不能建消息触发',
  });
  assert.equal(badChat.status, 400);
  assert.equal((badChat.body as { code: string }).code, 'invalid_request');
});

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address() as net.AddressInfo;
      s.close(() => resolve(addr.port));
    });
    s.on('error', reject);
  });
}

async function startServer(stateDir: string, port: number) {
  const child = spawn(process.execPath, ['server/server.ts'], {
    cwd: process.cwd(),
    env: { ...process.env, BRIDGE_STATE: stateDir, PORT: String(port), BIND: '127.0.0.1', BRIDGE_URL: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise<void>((resolve, reject) => {
    let out = '';
    const onData = (buf: Buffer) => {
      out += buf.toString();
      if (out.includes('herdr-bridge listening')) {
        child.stdout.off('data', onData);
        resolve();
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', (b) => {
      out += b.toString();
    });
    child.on('exit', (code) => reject(Error(`server exited early (${code}): ${out}`)));
  });
  return {
    stop: () =>
      new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
        child.kill('SIGTERM');
      }),
  };
}

test('console schedule management HTTP endpoints accept console sessions and bearer keys, validate inputs, and update state', async () => {
  const dir = fs.mkdtempSync(path.join(root, 'http-'));
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, 'state.json'),
    JSON.stringify({
      machines: [{ id: 'm1', name: 'worker-a', enabled: true }],
      apps: [{ id: 'a1', name: '协作助手', appId: 'cli_bridge', allowedUsers: ['ou_owner'], enabled: false }],
      projects: [{ id: 'p1', name: 'ops', description: '', repos: [], skills: [], workMode: 'isolated' }],
      agentConfigs: [{ id: 'c1', name: 'worker-a · Codex', machineId: 'm1', kind: 'codex' }],
      defaultAgentConfigId: 'c1',
      bindings: [
        {
          id: 'b1',
          name: '巡检测试群',
          appId: 'a1',
          chatId: 'oc_group1',
          chatType: 'group',
          requireMention: true,
          enabled: true,
          defaultProjectId: 'p1',
          seenBots: [{ id: 'cli_bot_a', name: '告警助手', lastSeenAt: 1700000000000 }],
        },
        {
          id: 'b_off',
          name: '停用群',
          appId: 'a1',
          chatId: 'oc_off',
          chatType: 'group',
          requireMention: true,
          enabled: false,
          defaultProjectId: 'p1',
        },
      ],
    }),
  );

  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const server = await startServer(stateDir, port);
  try {
    const key = fs.readFileSync(path.join(stateDir, 'access-key'), 'utf8').trim();
    const bearer = { authorization: 'Bearer ' + key };
    const login = await fetch(`${origin}/api/login`, {
      method: 'POST',
      headers: { origin },
      body: JSON.stringify({ key }),
    });
    const session = { cookie: login.headers.get('set-cookie')!.split(';')[0], origin };
    const post = async (p: string, headers: Record<string, string>, body: object) => {
      const r = await fetch(`${origin}/api/${p}`, { method: 'POST', headers, body: JSON.stringify(body) });
      return { status: r.status, body: (await r.json()) as Record<string, any> };
    };

    // Unauthenticated request is rejected.
    assert.equal((await post('schedules/save', { origin }, {})).status, 401);

    // Create message-triggered task via console session.
    const createdMsg = await post('schedules/save', session, {
      bindingId: 'b1',
      trigger: 'message',
      senderIds: ['cli_bot_a'],
      task: '检查告警卡片',
    });
    assert.equal(createdMsg.status, 200);
    assert.ok(createdMsg.body.id);

    // Create cron task via bearer key.
    const createdCron = await post('schedules/save', bearer, {
      bindingId: 'b1',
      trigger: 'cron',
      cron: '0 9 * * *',
      timeZone: 'Asia/Shanghai',
      task: '每日汇总',
    });
    assert.equal(createdCron.status, 200);

    // Reject mode: 'into' on console create, and disabled binding.
    assert.equal(
      (
        await post('schedules/save', session, {
          bindingId: 'b1',
          mode: 'into',
          cron: '0 9 * * *',
          timeZone: 'Asia/Shanghai',
          task: 'x',
        })
      ).status,
      400,
    );
    assert.equal(
      (await post('schedules/save', session, { bindingId: 'b_off', trigger: 'message', task: 'x' })).status,
      400,
    );

    // Edit message task: task + clear senderIds succeeds; changing trigger or bindingId or adding cron fails.
    const edited = await post('schedules/save', session, {
      id: createdMsg.body.id,
      task: '检查告警卡片（更新）',
      senderIds: [],
    });
    assert.equal(edited.status, 200);
    assert.equal(
      (await post('schedules/save', session, { id: createdMsg.body.id, trigger: 'cron', task: 'x' })).status,
      400,
    );
    assert.equal(
      (await post('schedules/save', session, { id: createdMsg.body.id, bindingId: 'b_off', task: 'x' })).status,
      400,
    );
    assert.equal((await post('schedules/save', session, { id: createdMsg.body.id, cron: '0 9 * * *' })).status, 400);

    // Pause and resume.
    assert.equal((await post('schedules/pause', session, { id: createdMsg.body.id })).status, 200);
    assert.equal((await post('schedules/pause', session, { id: 'missing' })).status, 400);
    assert.equal((await post('schedules/resume', session, { id: createdMsg.body.id })).status, 200);
    assert.equal((await post('schedules/resume', session, { id: 'missing' })).status, 400);

    // Run now (machine offline so run will record failure asynchronously, but endpoint accepts immediately; unknown id fails).
    assert.equal((await post('schedules/run', session, { id: createdMsg.body.id })).status, 200);
    assert.equal((await post('schedules/run', session, { id: 'missing' })).status, 400);

    // State reflects trigger, phrase, seenBots.
    const stateRes = (await (await fetch(`${origin}/api/state`, { headers: session })).json()) as ConsoleState;
    assert.equal(stateRes.bindings.find((b) => b.id === 'b1')?.seenBots?.[0]?.name, '告警助手');
    const msgEntry = stateRes.schedules.find((s) => s.id === createdMsg.body.id)!;
    assert.equal(msgEntry.trigger, 'message');
    assert.equal(msgEntry.phrase, '群里其他机器人');
    assert.equal(msgEntry.task, '检查告警卡片（更新）');

    // Remove.
    assert.equal((await post('schedules/remove', session, { id: createdMsg.body.id })).status, 200);
    assert.equal((await post('schedules/remove', session, { id: createdMsg.body.id })).status, 400);
  } finally {
    await server.stop();
  }
});
