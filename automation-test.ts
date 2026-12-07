import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { AgentSchedules } from './agent-schedules.ts';
import { Store } from './core.ts';
import { Platforms } from './platform.ts';
import { format, usage } from './schedule-command.ts';
import { Schedules } from './schedules.ts';
import type { MachineRuntime } from './machine-runtime.ts';
import type { AgentReply, ListedAgent } from './runtime.ts';
import type { App, Binding, Machine, TriggerMessage } from './state.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'norn-automation-test-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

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

  function makeSchedules(s: Store) {
    return new Schedules(s, {
      topics: {
        queue: async (_t, fn) => fn(),
        alive: async () => undefined,
        prompt: async () => undefined,
        notify: async () => {},
        topicOfAgent: () => undefined,
      },
      runtime,
      askModel: async () => '',
      prepareWorkspace: async () => ({ dir: path.join(dir, 'ws') }),
      removeWorkspace: async () => ({ branchKept: false }),
      prepareLaunch: async () => ({ args: [], resumed: false }),
      placeSkills: async () => [],
      machine: (id) => {
        const found = s.data.machines.find((x) => x.id === id);
        if (!found) throw Error('机器连接不存在');
        return found;
      },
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
      reply: async () => 'om_reply_1',
      members: async () => [],
      now: () => nowMs,
    });
  }

  const schedules = makeSchedules(store);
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
    schedules,
    makeSchedules,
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
  assert.equal(f.prompts.length, 1);
  assert.match(f.prompts[0], /检查超时卡片并决定是否提醒值班人/);
  assert.match(f.prompts[0], /om_bot_1/);
  assert.match(f.prompts[0], /告警助手/);
  assert.match(f.prompts[0], /cli_alert_bot/);
  assert.match(f.prompts[0], /oc_group1/);

  const runs = f.schedules.runs(s.id);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].outcome, 'running');
  assert.equal((runs[0] as any).messageCount, 1);

  // Finish the run.
  const activeAgent = f.store.data.schedules[0].active!.agent;
  f.finishAgent(activeAgent, '已核查，无需通知');
  await f.schedules.sync(f.machine, await f.runtime.list(f.machine));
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
  assert.equal(f.prompts.length, 1);

  // Reload state from disk to simulate a Bridge restart.
  const reloadedStore = new Store(f.dir);
  assert.equal((reloadedStore.data.schedules[0] as any).pendingMessages?.length, 2);
  const reloadedSchedules = f.makeSchedules(reloadedStore);

  // Finish run 1 on the reloaded instance: pending messages should merge into run 2.
  const activeAgent = reloadedStore.data.schedules[0].active!.agent;
  f.finishAgent(activeAgent, '第一轮完成');
  await reloadedSchedules.sync(f.machine, await f.runtime.list(f.machine));
  // Wait for queued drain to finish starting run 2.
  await reloadedSchedules.tick();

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
    agent: 'a_topic',
    agentName: 'agent-1',
    title: '群里话题',
    state: 'ready' as const,
    error: '',
    messageIds: [],
    replySeq: 0,
    reactions: [],
    cards: [],
    createdAt: Date.now(),
  };
  f.store.data.topics.push(topic);
  f.store.save();

  const cards: object[] = [];
  const agentSchedules = new AgentSchedules(f.store, {
    topics: {
      queue: async (_t, fn) => fn(),
      alive: async () => undefined,
      caller: async () => topic,
      callerAgent: () => topic.agent,
    },
    schedules: f.schedules,
    app: () => f.app,
    reply: async (_a, _c, _r, content) => {
      cards.push(content.card);
      return 'om_card_' + cards.length;
    },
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
  const platforms = new Platforms(f.store, {
    onMessage: (_a, _b, msg) => humanMsgs.push(msg),
    onUnbound: (_a, msg) => unboundMsgs.push(msg),
    onCardAction: () => ({}),
    onBotMessage: (_a, b, msg) => botMsgs.push({ bindingId: b.id, msg }),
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
