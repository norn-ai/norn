import { ownerChannel } from '../capabilities/owner-channel.ts';
// Tests of messages.ts (see package.json); run with node --test.
import { test } from 'node:test';
import strictAssert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Messages, judgeFrom } from './messages.ts';
import { ownerSink } from './owner-sink.ts';
import { Judgments } from './draft-judgments.ts';
import { ApiDrafts } from './api-drafts.ts';
import { Outbox } from './outbox.ts';
import { notice } from '../feishu/message-cards.ts';
import { Store } from '../server/storage.ts';
import { Tasks } from '../tasks/task-core.ts';
import { coded, noLogins, wholeReads } from '../testing/fixtures.ts';
import { sourceCard, draftCard } from '../feishu/outbound-cards.ts';
import { clip } from '../feishu/request-cards.ts';
import type { Call } from '../machines/operations.ts';
import type { App, Binding } from '../feishu/contracts.ts';
import type { Machine } from '../machines/contracts.ts';
import type { Topic } from '../topics/contracts.ts';
import type { ClientApi } from '../machines/link.ts';
import type { OwnerMessage, Sent } from '../machines/owner-channel.ts';
import type { Click } from '../feishu/request-cards.ts';
import { Commands } from '../capabilities/commands.ts';
import type { MessageOps } from './messages.ts';
import type { Body } from '../feishu/outbound-cards.ts';
import type { Delivery, Policy } from '../tasks/task-types.ts';
// The assertions of node:assert/strict without narrowing what they check: the state of a delivery changes after an assertion.
type Narrowing = 'equal' | 'deepEqual' | 'ok';
type Assert = Omit<typeof strictAssert, Narrowing> & {
  [K in Narrowing]: (...args: Parameters<(typeof strictAssert)[K]>) => void;
};
const assert: Assert = strictAssert;
type Deps = NonNullable<ConstructorParameters<typeof Messages>[1]>;
type Handler = (method: keyof ClientApi, params: Record<string, any>) => unknown;
type CallRecord = { machine: Machine; method: keyof ClientApi; params: Record<string, any> };
type ReplyRecord = { app: App; chatId: string; rootId: string; card: object };
type SendRecord = { app: App; chatId: string; card: object };
type UpdateRecord = { app: App; messageId: string; card: object };
// A fake of Clients.call, whose generic signature a method-name based test handler does not need.
const fakeCall = (call: (m: Machine, method: keyof ClientApi, params: Record<string, any>) => Promise<unknown>) =>
  call as unknown as Call;
const now = Date.parse('2026-11-11T10:00:00Z');
const agentMachine: Machine = { id: 'agent', name: 'machine-a', enabled: true };
const ownerMachine: Machine = { id: 'owner', name: 'machine-b', enabled: true };
// The name of the owner channel, which starts the refs of the messages it reads.
const channelName = 'fake-chat';
const app: App = {
  id: 'a',
  name: '机器人',
  appId: 'cli_test',
  appSecret: 'test',
  domain: 'feishu',
  allowedUsers: ['ou_owner'],
  enabled: true,
  verifiedAt: now,
};
const message: OwnerMessage = {
  chatId: 'chat-1',
  chatName: '示例小组',
  chatType: 'group',
  messageId: 'message-1',
  sender: { id: 'u1', name: '赵六' },
  at: now - 1000,
  text: '原消息',
  link: 'https://example.test/message',
};
const chat = { chatId: 'chat-2', chatName: '产品讨论', chatType: 'group' } as const;
const sent: Sent = { messageId: 'sent-1', at: now + 1000, owner: '所有者' };
// A doc that the owner channel found in a sent message and gave the chat access to.
const doc = { url: 'https://example.feishu.cn/docx/abc', title: '方案', granted: true };
// An image and a file as norn message sends them, and a text that links the doc.
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]),
  pdf = Buffer.from('%PDF-1.7 报告');
const files = [
  { kind: 'image', name: '截图.png', data: png.toString('base64') },
  { kind: 'file', name: '季度报告.pdf', data: pdf.toString('base64') },
];
const linked = '方案见 https://example.feishu.cn/docx/abc';
// The policy of server.ts: what goes out as the owner needs approval, nothing else does.
const policy: Policy = {
  deliver: (_t, _o, target) => ('sink' in target && target.sink === 'as-owner' ? 'approve' : 'allow'),
  end: () => 'allow',
};
// An open topic with only the fields Messages reads; it has no task yet.
function makeTopic(): Topic {
  return {
    id: 't',
    bindingId: 'b',
    appId: 'a',
    chatId: 'oc_topic',
    rootId: 'om_root',
    machineId: 'agent',
    session: 'session-t',
    title: '话题',
    state: 'open',
    error: '',
    messageIds: [],
    reactions: [],
    cards: [],
    createdAt: now,
    task: { messageId: 'om_first', content: '整理一下周报' },
  };
}
// A fixture whose caller, owner channel and Feishu cards are fakes, over a real task core on :memory:. respond replaces the owner channel's answers.
function fixture(
  options: {
    caller?: Deps['topics']['callerId'];
    owner?: Machine | null;
    channel?: string;
    ownerError?: Error;
    prefix?: boolean;
    judge?: boolean;
    forMember?: boolean;
  } = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-messages-')),
    store = new Store(dir),
    topic = makeTopic(),
    calls: CallRecord[] = [],
    replies: ReplyRecord[] = [],
    sends: SendRecord[] = [],
    updates: UpdateRecord[] = [],
    held: { topic: string; key: string; text: string }[] = [],
    // What Feishu answers a post to someone with, by the chat id or open id, such as an owner outside the availability of the app.
    refused: Record<string, Error> = {};
  let clock = now,
    owner = options.owner === undefined ? ownerMachine : options.owner,
    rejectReply: Error | null = null,
    rejectUpdate: Error | null = null,
    // While set, a card send does not return, as a slow Feishu would leave it.
    sendGate: Promise<void> | null = null;
  // The owner as the control plane gives it: the machine, null, or a refusal while two machines offer the channel.
  const ownerOf = () => {
    if (options.ownerError) throw options.ownerError;
    return owner;
  };
  let handler: Handler = (method) => {
    if (method === 'ownerMessage') return message;
    if (method === 'ownerChat') return chat;
    if (method === 'ownerReply' || method === 'ownerSend') return sent;
    if (method === 'ownerImage') return { messageId: 'img-1' };
    if (method === 'ownerFile') return { messageId: 'file-1' };
    if (method === 'ownerDocAccess') return { docs: [doc] };
    throw Error('未预料的调用：' + method);
  };
  const caller = options.caller ?? (() => topic.id);
  const acting = { forMember: options.forMember ?? false, asked: 0 };
  const call = fakeCall(async (machine, method, params) => {
    calls.push({ machine, method, params });
    return handler(method, params);
  });
  // The topic's cards go into its thread, as Topics.post posts those of a work topic.
  const postFor: Deps['topics']['postFor'] = async (id, { card }) => {
    const t = store.data.topics.find((x) => x.id === id)!;
    if (rejectReply) throw rejectReply;
    replies.push({ app, chatId: t.chatId, rootId: t.rootId, card });
    return 'om_card_' + replies.length;
  };
  const send: Deps['send'] = async (a, chatId, { card }) => {
    if (rejectReply) throw rejectReply;
    if (refused[chatId]) throw refused[chatId];
    await sendGate;
    sends.push({ app: a, chatId, card });
    return 'om_dm_' + sends.length;
  };
  const updateCard: Deps['updateCard'] = async (a, messageId, card) => {
    if (rejectUpdate) throw rejectUpdate;
    updates.push({ app: a, messageId, card });
  };
  store.data.topics.push(topic);
  store.save();
  const outbox = new Outbox(path.join(dir, 'outbox'));
  const openTasks = (): Tasks =>
    new Tasks(path.join(dir, 'tasks.db'), {
      sinks: {
        'as-owner': ownerSink({
          outbox,
          agentPrefix: () => f.prefixOn,
          routes: noLogins.routes,
          originOf: (id) => f.messages.originOf(id),
          now: () => clock,
          channel: { owner: () => ownerOf(), channelOps: ownerChannel(call) },
          official: noLogins.official,
        }),
      },
      policy,
      now: () => clock,
    });
  let tasks = openTasks();
  const judgments = new Judgments(path.join(dir, 'tasks.db'));
  // The topic's task is made when something first needs it, as Topics.task does.
  const withTask: Deps['topics']['withTask'] = (id, run) => {
    const t = store.data.topics.find((t) => t.id === id)!;
    return run(store.links.ensureFor(t.id, t.task?.content || t.title, tasks), { title: t.title, opener: t.opener });
  };
  // What the agent of a topic is told waits for it as an input of its session, under the id that the caller gives it (see Topics.tell).
  const tellDraft: Deps['topics']['tellDraft'] = async (topic, { id, text }) => {
    held.push({ topic, key: id, text });
  };
  const deps: Deps = {
    tasks,
    judgments,
    ...(options.judge && { judge: { timeoutMs: 300000 } }),
    topics: {
      callerId: caller,
      withTask,
      postFor,
      tellDraft,
      // The agent acts for the member 赵六 while forMember is on, which a test may change between two calls; asked counts the calls.
      actingMember: async () => {
        acting.asked += 1;
        return acting.forMember ? { id: 'ou_member', name: '赵六', owner: false } : undefined;
      },
    },
    app: () => app,
    owner: ownerOf,
    channel: () => options.channel ?? channelName,
    channelOps: ownerChannel(call),
    send,
    updateCard,
    outbox,
    agentPrefix: () => f.prefixOn,
    routes: noLogins.routes,
    now: () => clock,
  };
  const messages = new Messages(store.messages, deps);
  // The registry of the commands, in which a session holds every agent: what the topic of a caller is, is the fake caller's to say.
  const commandsOf = (m: Messages) => {
    const commands = new Commands({ sessions: { caller: () => ({ session: 'session-1', labels: {} }) } });
    m.register(commands);
    return commands;
  };
  const api = new ApiDrafts(store.messages, { tasks, judgments, messages, now: () => clock });
  // Wait for the observers of the task core and for the asynchronous work that a click deliberately does not make Feishu's callback wait for.
  const flush = async () => {
    for (let i = 0; i < 4; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      await tasks.settled();
    }
  };
  const f = {
    // Whether the owner has the agent prefix switched on, which a test may change.
    prefixOn: options.prefix ?? false,
    dir,
    store,
    topic,
    tasks,
    judgments,
    messages,
    acting,
    commands: commandsOf(messages),
    // Bridge stops, also in the middle of a send, and starts again on the same state.
    async restart() {
      await tasks.close();
      f.tasks = deps.tasks = tasks = openTasks();
      f.messages = new Messages(store.messages, deps);
      f.commands = commandsOf(f.messages);
      await flush();
    },
    api,
    deps,
    held,
    advance(ms: number) {
      clock += ms;
    },
    calls,
    replies,
    sends,
    updates,
    flush,
    outbox,
    // The names in the outbox: the bytes of attachments and the progress of sends.
    kept: () => fs.readdirSync(path.join(dir, 'outbox')).sort(),
    deliveries: (): Delivery[] => store.links.viewFor(topic.id, tasks)?.deliveries ?? [],
    respond(next: Handler) {
      handler = next;
    },
    setOwner(next: Machine | null) {
      owner = next;
    },
    failReply(e: Error | null) {
      rejectReply = e;
    },
    refused,
    // Makes card sends wait until the returned function is called.
    holdSends() {
      let release!: () => void;
      sendGate = new Promise<void>((resolve) => (release = resolve));
      return release;
    },
    failUpdate(e: Error | null) {
      rejectUpdate = e;
    },
    async close() {
      await tasks.close();
      fs.rmSync(dir, { recursive: true });
    },
  };
  return f;
}
// Calls one op with its answer narrowed to that op, just as message-command consumes MessageOps.
async function invoke<K extends keyof MessageOps>(
  f: ReturnType<typeof fixture>,
  op: K,
  request: unknown,
): Promise<MessageOps[K]['answer']> {
  // Every agent names itself by its ref in the runtime, as the client passes it on.
  const named = request && typeof request === 'object' ? { agent: 'agent-1', ...request } : request;
  return (await f.commands.run(agentMachine, 'messages', op, named, { process: 'a1' })) as MessageOps[K]['answer'];
}
// A click of one of a delivery's buttons, with the submitted text when the editing form supplies it.
function click(
  d: Delivery,
  action: 'send' | 'edit' | 'drop' | 'cancel' | 'correct',
  text?: string,
  messageId = 'om_card_early',
): Click {
  return {
    messageId,
    operator: { openId: 'ou_owner' },
    action: {
      value: { draft: action, deliveryId: d.id, render: 1 },
      ...(text !== undefined && { formValue: { text } }),
    },
  };
}
// The delivery d as the task core has it now.
const current = (f: ReturnType<typeof fixture>, d: Delivery) =>
  f.tasks.get(f.store.links.idFor(f.topic.id)!).deliveries.find((x) => x.id === d.id)!;
// The card of the draft d that waits for the owner: its 发送 button names the version of the draft that the card shows. d can be what its agent
// got, which does not say all of its target.
const waitingCard = (
  f: ReturnType<typeof fixture>,
  d: Delivery,
  state: 'pending' | 'editing',
  options: Parameters<typeof draftCard>[2],
) => draftCard(d, state, { ...options, version: f.messages.versionOf({ ...d, target: current(f, d).target }) });
// The version of the draft d that its card and the web page show now.
const versionNow = (f: ReturnType<typeof fixture>, d: Delivery) => f.messages.versionOf(current(f, d));
// evt as a click on a card of the draft d that shows it as it is now.
function onCurrent(f: ReturnType<typeof fixture>, d: Delivery, evt: Click): Click {
  evt.action.value = { ...(evt.action.value as object), version: versionNow(f, d) };
  return evt;
}
// A click of 发送 on the card messageId of the draft d as it is now, with text when the card shows the form, and one of 修改.
const clickSend = (f: ReturnType<typeof fixture>, d: Delivery, text?: string, messageId?: string) =>
  onCurrent(f, d, click(d, 'send', text, messageId));
const clickEdit = (f: ReturnType<typeof fixture>, d: Delivery, messageId?: string) =>
  onCurrent(f, d, click(d, 'edit', undefined, messageId));
const bodyOf = (d: Delivery) => d.body as Body;
const lastLog = (f: ReturnType<typeof fixture>) => f.store.data.logs.at(-1)!;
const toast = (content: string) => ({ toast: { type: 'info', content } });

test('call rejects an unknown operation and a non-object request before looking up the topic', async (t) => {
  const f = fixture({ owner: null });
  t.after(f.close);
  await assert.rejects(f.commands.run(agentMachine, 'messages', 'unknown', null), /未知的操作：unknown/);
  await assert.rejects(invoke(f, 'send', null), /请求内容无效/);
});
test('an agent outside a live topic is refused with the caller error unchanged', async (t) => {
  const reason = '这个 Agent 不属于任何进行中的飞书话题：norn message 只能由飞书话题里的 Agent 运行';
  const f = fixture({
    caller: () => {
      throw Error(reason);
    },
  });
  t.after(f.close);
  await assert.rejects(invoke(f, 'attach', { pane: 'pane', messageId: 'message-1' }), (e: any) => e.message === reason);
  assert.equal(f.calls.length, 0);
  assert.equal(f.replies.length, 0);
  assert.equal(f.tasks.list().length, 0);
});
test('every operation needs a machine that offers the owner channel', async (t) => {
  const f = fixture({ owner: null });
  t.after(f.close);
  await assert.rejects(invoke(f, 'attach', { pane: 'pane', messageId: 'message-1' }), /没有在线的机器提供所有者通道/);
});
test('the ref of an attached message starts with the name that the channel announced, and a reply finds it and shows its source card by that name', async (t) => {
  const f = fixture({ channel: 'other-chat' });
  t.after(f.close);
  const { input } = await invoke(f, 'attach', { pane: 'pane', messageId: 'message-1' });
  assert.equal(input.ref, 'other-chat:message-1');
  assert.equal(f.replies.length, 1, 'the source card is posted');
  const { delivery } = await invoke(f, 'reply', { pane: 'pane', messageId: 'message-1', text: '收到', mentions: [] });
  assert.equal((delivery.target as { to: { replyTo: string } }).to.replyTo, 'message-1');
  const g = fixture({ channel: 'other-chat' });
  t.after(g.close);
  await assert.rejects(
    invoke(g, 'reply', { pane: 'pane', messageId: 'message-1', text: '收到', mentions: [] }),
    /不在本话题的来源里/,
  );
});
test('while two machines offer the owner channel, owner() throws and an operation fails with its explanation', async (t) => {
  const explanation = '所有者通道同时由 machine-a、machine-b 提供，配置有误，暂时不能使用：请所有者让一台机器去掉它';
  const f = fixture({ ownerError: Error(explanation) });
  t.after(f.close);
  await assert.rejects(invoke(f, 'attach', { pane: 'pane', messageId: 'message-1' }), { message: explanation });
  assert.equal(f.calls.length, 0);
});
test('the first use makes the topic a task whose goal is the first message, or the title without one, and later uses reuse it', async (t) => {
  const f = fixture();
  t.after(f.close);
  await invoke(f, 'attach', { pane: 'pane', messageId: 'message-1' });
  assert.equal(f.tasks.list().length, 1);
  assert.equal(f.tasks.get(f.store.links.idFor(f.topic.id)!).goal, '整理一下周报');
  assert.equal(new Store(f.dir).links.idFor(f.store.data.topics[0].id), f.store.links.idFor(f.topic.id));
  await invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: '正文', mentions: [] });
  assert.equal(f.tasks.list().length, 1);
  const g = fixture();
  t.after(g.close);
  delete g.topic.task;
  await invoke(g, 'attach', { pane: 'pane', messageId: 'message-1' });
  assert.equal(g.tasks.get(g.store.links.idFor(g.topic.id)!).goal, '话题');
});
test('attach adds the message as read as an input with a ref named for the channel, posts its source card and is idempotent', async (t) => {
  const f = fixture();
  t.after(f.close);
  const first = await invoke(f, 'attach', { pane: 'pane', messageId: 'message-1' });
  assert.equal(first.input.ref, 'fake-chat:message-1');
  assert.deepEqual(first.input.body, message);
  assert.deepEqual(
    f.tasks.get(f.store.links.idFor(f.topic.id)!).inputs.map((i) => i.id),
    [first.input.id],
  );
  assert.deepEqual(f.replies, [{ app, chatId: 'oc_topic', rootId: 'om_root', card: sourceCard(message, now) }]);
  assert.deepEqual(f.calls, [{ machine: ownerMachine, method: 'ownerMessage', params: { messageId: 'message-1' } }]);
  const again = await invoke(f, 'attach', { pane: 'pane', messageId: 'message-1' });
  assert.equal(again.input.id, first.input.id);
  assert.equal(f.tasks.get(f.store.links.idFor(f.topic.id)!).inputs.length, 1);
  assert.equal(f.replies.length, 1);
});
test('attach reports an owner-channel failure in the terms of a send failure', async (t) => {
  const f = fixture();
  t.after(f.close);
  f.respond(() => {
    throw Object.assign(Error('example-channel 没有响应'), { code: 'channel_unreachable' });
  });
  await assert.rejects(invoke(f, 'attach', { pane: 'pane', messageId: 'message-1' }), /所有者通道没有响应/);
  assert.equal(f.tasks.get(f.store.links.idFor(f.topic.id)!).inputs.length, 0);
  assert.equal(f.replies.length, 0);
});
test('a card that does not fit is refused before anything is recorded', async (t) => {
  const f = fixture();
  t.after(f.close);
  await assert.rejects(
    invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: '长'.repeat(60000), mentions: [] }),
    /正文太长，确认卡片放不下，请缩短后重新提交/,
  );
  assert.equal(f.replies.length, 0);
  assert.equal(f.deliveries().length, 0);
  assert.equal(f.tasks.get(f.store.links.idFor(f.topic.id)!).outputs.length, 0);
});
test('a card that Feishu refuses is logged with its reason, reported to the agent and leaves the delivery rejected', async (t) => {
  const f = fixture();
  t.after(f.close);
  f.failReply(Error('invalid card\nsecond line'));
  await assert.rejects(
    invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: '你好' }),
    /确认卡片没有发出去：invalid card，请稍后重试/,
  );
  assert.deepEqual(
    f.deliveries().map((d) => d.state),
    ['rejected'],
  );
  assert.deepEqual(
    f.store.data.logs.find((l) => l.level === 'error'),
    { at: lastLog(f).at, kind: '消息', level: 'error', message: '确认卡片没有发出去：invalid card' },
  );
});
test('reply refuses a message that is not an input of this topic', async (t) => {
  const f = fixture();
  t.after(f.close);
  await assert.rejects(
    invoke(f, 'reply', { pane: 'pane', messageId: 'elsewhere', text: '回复' }),
    /这条消息不在本话题的来源里，先用 attach 放进来/,
  );
  assert.equal(f.replies.length, 0);
  assert.equal(f.deliveries().length, 0);
});
test('send drafts for the chat the owner channel reports rather than the chat the agent names, as an awaiting delivery to as-owner', async (t) => {
  const f = fixture();
  t.after(f.close);
  f.respond((method) =>
    method === 'ownerChat' ? { chatId: 'actual-chat', chatName: '真实群名', chatType: 'group' } : sent,
  );
  const { delivery: d } = await invoke(f, 'send', { pane: 'pane', chatId: 'agent-chat', text: '正文', mentions: [] });
  assert.deepEqual(d.target, {
    sink: 'as-owner',
    to: { chatId: 'actual-chat', chatName: '真实群名', chatType: 'group' },
  });
  assert.deepEqual(d.body, { text: '正文', mentions: [] });
  assert.equal(d.state, 'awaiting');
  assert.deepEqual(
    f.tasks.get(f.store.links.idFor(f.topic.id)!).outputs.map((o) => [o.id, o.body]),
    [[d.output, { text: '正文', mentions: [] }]],
  );
  assert.deepEqual(f.sends[0].card, waitingCard(f, d, 'pending', { topic: '话题', render: 1, now }));
  assert.equal(f.sends[0].chatId, 'ou_owner');
  assert.deepEqual(f.replies, []);
  assert.equal(f.store.messages.cards.primary(f.topic.id, d.id), 'om_dm_1');
  assert.equal(
    f.calls.some((c) => c.method === 'ownerSend'),
    false,
  );
});
test('a draft with a mention missing from its text is refused', async (t) => {
  const f = fixture();
  t.after(f.close);
  await assert.rejects(
    invoke(f, 'send', {
      pane: 'pane',
      chatId: 'chat-2',
      text: '没有提到名字',
      mentions: [{ id: 'u2', name: '孙七' }],
    }),
    /正文里没有 @孙七/,
  );
  assert.equal(f.deliveries().length, 0);
  assert.equal(f.replies.length, 0);
});
test('reply uses the chat of its input and quotes it, then sends through ownerReply with the key as client id', async (t) => {
  const f = fixture();
  t.after(f.close);
  await invoke(f, 'attach', { pane: 'pane', messageId: 'message-1' });
  const { delivery: d } = await invoke(f, 'reply', {
    pane: 'pane',
    messageId: 'message-1',
    text: '引用回复',
    mentions: [],
  });
  assert.deepEqual(d.target, {
    sink: 'as-owner',
    to: { chatId: 'chat-1', chatName: '示例小组', chatType: 'group', replyTo: 'message-1' },
  });
  assert.deepEqual(f.sends[0].card, waitingCard(f, d, 'pending', { topic: '话题', render: 1, now, quoted: message }));
  assert.deepEqual(f.messages.click(app, clickSend(f, d)), toast('正在发送'));
  await f.flush();
  assert.deepEqual(f.calls.at(-1), {
    machine: ownerMachine,
    method: 'ownerReply',
    params: { messageId: 'message-1', clientId: d.key, text: '引用回复', mentions: [] },
  });
  const after = current(f, d);
  assert.equal(after.state, 'delivered');
  assert.deepEqual(after.receipt, sent);
  assert.deepEqual(f.updates.at(-1), {
    app,
    messageId: 'om_dm_1',
    card: draftCard(after, 'sent', { topic: '话题', render: 2, now, quoted: message }),
  });
});
test('a reply to a message inside a thread goes into that thread, and its card says so', async (t) => {
  const f = fixture();
  t.after(f.close);
  const threaded: OwnerMessage = { ...message, inThread: true };
  f.respond((method) => (method === 'ownerMessage' ? threaded : sent));
  const { input } = await invoke(f, 'attach', { pane: 'pane', messageId: 'message-1' });
  assert.equal(input.body.inThread, true);
  const { delivery: d } = await invoke(f, 'reply', {
    pane: 'pane',
    messageId: 'message-1',
    text: '跟进',
    mentions: [],
  });
  assert.deepEqual(d.target, {
    sink: 'as-owner',
    to: { chatId: 'chat-1', chatName: '示例小组', chatType: 'group', replyTo: 'message-1', thread: true },
  });
  assert.deepEqual(f.sends[0].card, waitingCard(f, d, 'pending', { topic: '话题', render: 1, now, quoted: threaded }));
  assert.match(JSON.stringify(f.sends[0].card), /，发在话题里/);
  f.messages.click(app, clickSend(f, d));
  await f.flush();
  assert.deepEqual(f.calls.at(-1), {
    machine: ownerMachine,
    method: 'ownerReply',
    params: { messageId: 'message-1', clientId: d.key, text: '跟进', mentions: [], thread: true },
  });
  assert.equal(current(f, d).state, 'delivered');
});
test('a successful send logs the owner, chat and clipped text and redraws the card as sent', async (t) => {
  const f = fixture();
  t.after(f.close);
  const text = '一'.repeat(50) + '末尾';
  const { delivery: d } = await invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text, mentions: [] });
  assert.deepEqual(f.messages.click(app, clickSend(f, d)), toast('正在发送'));
  await f.flush();
  assert.deepEqual(f.calls.at(-1), {
    machine: ownerMachine,
    method: 'ownerSend',
    params: { chatId: 'chat-2', clientId: d.key, text, mentions: [] },
  });
  assert.deepEqual(f.updates.at(-1), {
    app,
    messageId: 'om_dm_1',
    card: draftCard(current(f, d), 'sent', { topic: '话题', render: 2, now }),
  });
  assert.deepEqual(lastLog(f), {
    at: lastLog(f).at,
    kind: '消息',
    level: 'info',
    message: `以 所有者 的身份发到 产品讨论：${clip(text, 40)}`,
  });
  assert.deepEqual(f.messages.click(app, clickSend(f, d)), toast('这条消息已经发送'));
});
test('submitting edited text sends that text under a new key and drops mentions no longer in it', async (t) => {
  const f = fixture();
  t.after(f.close);
  const mentions = [
    { id: 'u1', name: '赵六' },
    { id: 'u2', name: '孙七' },
  ];
  const { delivery: d } = await invoke(f, 'send', {
    pane: 'pane',
    chatId: 'chat-2',
    text: '@赵六 @孙七 旧正文',
    mentions,
  });
  f.messages.click(app, clickSend(f, d, '@赵六 新正文'));
  await f.flush();
  const after = current(f, d);
  assert.deepEqual(after.body, { text: '@赵六 新正文', mentions: [{ id: 'u1', name: '赵六' }] });
  assert.notEqual(after.key, d.key);
  assert.deepEqual(f.calls.at(-1), {
    machine: ownerMachine,
    method: 'ownerSend',
    params: { chatId: 'chat-2', clientId: after.key, text: '@赵六 新正文', mentions: [{ id: 'u1', name: '赵六' }] },
  });
  assert.equal(after.state, 'delivered');
  assert.deepEqual(f.updates.at(-1)!.card, draftCard(after, 'sent', { topic: '话题', render: 2, now }));
});
test('drop rejects the delivery and a later stale send click does not send it', async (t) => {
  const f = fixture();
  t.after(f.close);
  const { delivery: d } = await invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: '正文', mentions: [] });
  assert.deepEqual(f.messages.click(app, click(d, 'drop')), toast('已取消发送'));
  await f.flush();
  assert.equal(current(f, d).state, 'rejected');
  assert.deepEqual(
    f.updates.at(-1)!.card,
    draftCard(current(f, d), 'dropped', { topic: '话题', render: 2, now, ended: '未发送' }),
  );
  const updates = f.updates.length;
  assert.deepEqual(f.messages.click(app, clickSend(f, d)), toast('这条消息已取消发送'));
  await f.flush();
  assert.equal(
    f.calls.some((c) => c.method === 'ownerSend'),
    false,
  );
  assert.equal(f.updates.length, updates);
});
test('withdraw takes back an awaiting draft of the topic by a unique prefix of its id: the card says the agent withdrew it and a stale click sends nothing', async (t) => {
  const f = fixture();
  t.after(f.close);
  const { delivery: d } = await invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: '正文', mentions: [] });
  const { delivery: w } = await invoke(f, 'withdraw', { pane: 'pane', draftId: ' ' + d.id.slice(0, 8) + ' ' });
  assert.equal(w.id, d.id);
  assert.equal(w.state, 'rejected');
  assert.equal(f.tasks.journal(f.store.links.idFor(f.topic.id)!).at(-1)!.data.decision, 'withdrawn');
  await f.flush();
  assert.deepEqual(f.updates.at(-1), {
    app,
    messageId: 'om_dm_1',
    card: draftCard(current(f, d), 'withdrawn', { topic: '话题', render: 2, now }),
  });
  assert.deepEqual(f.messages.click(app, clickSend(f, d)), toast('这条消息已取消发送'));
  await f.flush();
  assert.equal(
    f.calls.some((c) => c.method === 'ownerSend'),
    false,
  );
  assert.equal(f.updates.length, 1);
});
test('withdraw refuses a missing id, a draft of another task, an ambiguous prefix, and a draft that is sending, sent, failed, not sent or being edited', async (t) => {
  const f = fixture();
  t.after(f.close);
  const draft = async () =>
    (await invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: '正文', mentions: [] })).delivery;
  const withdraw = (draftId: unknown) => invoke(f, 'withdraw', { pane: 'pane', draftId });
  await assert.rejects(withdraw(undefined), /^Error: 缺少草稿 ID$/);
  await assert.rejects(withdraw('  '), /缺少草稿 ID/);
  const other = f.tasks.create('别的话题'),
    elsewhere = await f.tasks.deliver(f.tasks.addOutput(other.id, { text: '别处', mentions: [] }).id, {
      sink: 'as-owner',
      to: chat,
    });
  await assert.rejects(
    withdraw(elsewhere.id),
    (e: Error) =>
      e.message ===
      `本话题没有 ID 以 ${elsewhere.id} 开头的草稿：只能撤回这个话题里起草的草稿，ID 见 reply 或 send 的输出`,
  );
  assert.equal(f.tasks.get(other.id).deliveries[0].state, 'awaiting');
  // Of 17 drafts, two share the first hexadecimal digit of their ids.
  const many = [];
  for (let i = 0; i < 17; i++) many.push(await draft());
  const shared = many.map((d) => d.id[0]).find((c, i, all) => all.indexOf(c) !== i)!;
  await assert.rejects(
    withdraw(shared),
    (e: Error) => e.message === `有多个草稿的 ID 以 ${shared} 开头，请写完整的 ID`,
  );
  // The owner channel answers sends as answer does and reads chats as usual.
  const sends = (answer: () => unknown) =>
    f.respond((method) => (method === 'ownerChat' ? chat : method === 'ownerSend' ? answer() : sent));
  let resolve!: (value: Sent) => void;
  const sending = await draft();
  sends(
    () =>
      new Promise<Sent>((r) => {
        resolve = r;
      }),
  );
  f.messages.click(app, clickSend(f, sending));
  await new Promise<void>((r) => setImmediate(r));
  await assert.rejects(withdraw(sending.id), (e: Error) => e.message === '这份草稿正在发送，不能撤回');
  resolve(sent);
  await f.flush();
  await assert.rejects(withdraw(sending.id), (e: Error) => e.message === '这份草稿已经发出，不能撤回');
  const failed = await draft();
  sends(() => {
    throw Object.assign(Error('x'), { code: 'channel_refused' });
  });
  f.messages.click(app, clickSend(f, failed));
  await f.flush();
  assert.equal(current(f, failed).state, 'failed');
  await assert.rejects(
    withdraw(failed.id),
    (e: Error) => e.message === '所有者点过「发送」但没有发出去，不能撤回：由所有者在卡片上重试或者点「不发」',
  );
  const dropped = await draft();
  f.messages.click(app, click(dropped, 'drop'));
  await f.flush();
  await assert.rejects(withdraw(dropped.id), (e: Error) => e.message === '这份草稿已经不发了，不用撤回');
  const edited = await draft();
  f.messages.click(app, clickEdit(f, edited));
  await f.flush();
  await assert.rejects(
    withdraw(edited.id),
    (e: Error) => e.message === '所有者正在修改这份草稿，不能撤回：等所有者改完发送或者取消修改',
  );
  f.messages.click(app, click(edited, 'cancel'));
  await f.flush();
  assert.equal((await withdraw(edited.id)).delivery.state, 'rejected');
  await assert.rejects(withdraw(edited.id), (e: Error) => e.message === '这份草稿已经不发了，不用撤回');
});
test('edit draws the form and cancel restores the pending card without changing the delivery', async (t) => {
  const f = fixture();
  t.after(f.close);
  const { delivery: d } = await invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: '原正文', mentions: [] });
  const drafted = current(f, d);
  assert.deepEqual(f.messages.click(app, clickEdit(f, d)), toast('请修改正文'));
  await f.flush();
  assert.deepEqual(f.updates.at(-1)!.card, waitingCard(f, d, 'editing', { topic: '话题', render: 2, now }));
  assert.deepEqual(f.messages.click(app, click(d, 'cancel', '没有保存的正文')), toast('已取消修改'));
  await f.flush();
  assert.deepEqual(current(f, d), drafted);
  assert.deepEqual(f.updates.at(-1)!.card, waitingCard(f, d, 'pending', { topic: '话题', render: 3, now }));
  assert.equal(
    f.calls.some((c) => c.method === 'ownerSend'),
    false,
  );
});
// What is said of a send that got no result, and what sending a text again does: the channel sends it once under its key, and a changed
// text has another.
const noResult = '之前那次发送没有结果，可能已经发出';
const again = '原样重发不会重复；改了正文再发，可能会多发一条';
test('send failures name their cause on a pending card, log an error, and a retry click sends with the same key', async (t) => {
  const cases: [string, Error, string, unsure?: true][] = [
    ['client offline', Object.assign(Error('offline'), { code: 'client_offline' }), 'machine-b 的 Bridge 客户端不在线'],
    [
      'channel unconfigured',
      Object.assign(Error('no config'), { code: 'channel_unconfigured' }),
      'machine-b 的 Bridge 客户端没有配置所有者通道',
    ],
    [
      'channel unreachable',
      Object.assign(Error('example-channel 没有响应'), { code: 'channel_unreachable' }),
      '所有者通道没有响应',
      true,
    ],
    [
      'channel does not know, and says why',
      Object.assign(Error('LOGIN_EXPIRED：登录已过期，请重新登录。'), { code: 'channel_unreachable' }),
      '所有者通道出错：LOGIN_EXPIRED：登录已过期，请重新登录',
      true,
    ],
    ['request timeout', Object.assign(Error('timeout'), { timedOut: true }), '所有者通道没有响应', true],
    [
      'client gone while it sent',
      Object.assign(Error('连接已断开'), { code: 'disconnected' }),
      'machine-b 的 Bridge 客户端在回答之前断开了',
      true,
    ],
    [
      'channel refused',
      Object.assign(Error('SENDER_CHANGED：账号已更换'), { code: 'channel_refused' }),
      '所有者通道拒绝了这次发送：SENDER_CHANGED：账号已更换',
    ],
  ];
  for (const [name, error, reason, unsure] of cases)
    await t.test(name, async (t) => {
      const f = fixture();
      t.after(f.close);
      const { delivery: d } = await invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: '正文', mentions: [] });
      f.respond((method) => {
        if (method === 'ownerSend') throw error;
        return sent;
      });
      f.messages.click(app, clickSend(f, d));
      await f.flush();
      const failed = current(f, d);
      assert.equal(failed.state, 'failed');
      const failure = unsure ? `${noResult}：${reason}。${again}` : '发送失败：' + reason;
      assert.deepEqual(
        f.updates.at(-1)!.card,
        waitingCard(f, failed, 'pending', { topic: '话题', render: 2, now, failure }),
      );
      f.respond(() => sent);
      assert.deepEqual(f.messages.click(app, clickSend(f, d)), toast('正在发送'));
      await f.flush();
      const sends = f.calls.filter((c) => c.method === 'ownerSend');
      assert.equal(sends.length, 2);
      assert.deepEqual(
        sends.map((c) => c.params.clientId),
        [d.key, d.key],
      );
      assert.deepEqual([current(f, d).state, current(f, d).error], ['delivered', null]);
      assert.deepEqual(f.updates.at(-1)!.card, draftCard(current(f, d), 'sent', { topic: '话题', render: 4, now }));
    });
});
test('a refused send keeps the full multiline explanation of the owner channel on the card', async (t) => {
  const f = fixture();
  t.after(f.close);
  const { delivery: d } = await invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: '正文', mentions: [] });
  const explanation = '第一行说明\n' + '后'.repeat(250) + '\n最后一行',
    error = Object.assign(Error('REFUSED：' + explanation), { code: 'channel_refused' }),
    reason = '所有者通道拒绝了这次发送：REFUSED：' + explanation;
  f.respond((method) => {
    if (method === 'ownerSend') throw error;
    return sent;
  });
  f.messages.click(app, clickSend(f, d));
  await f.flush();
  assert.deepEqual(
    f.updates.at(-1)!.card,
    waitingCard(f, current(f, d), 'pending', { topic: '话题', render: 2, now, failure: '发送失败：' + reason }),
  );
});
test('a send click without an owner fails on the card and can be retried after configuration', async (t) => {
  const f = fixture();
  t.after(f.close);
  const { delivery: d } = await invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: '正文', mentions: [] });
  f.setOwner(null);
  f.messages.click(app, clickSend(f, d));
  await f.flush();
  assert.equal(current(f, d).state, 'failed');
  assert.ok(linesOf(f.updates.at(-1)!.card).includes('发送失败：没有在线的机器提供所有者通道'));
  f.setOwner(ownerMachine);
  f.messages.click(app, clickSend(f, d));
  await f.flush();
  assert.equal(current(f, d).state, 'delivered');
});
test('an edit form with whitespace-only text is refused on the card and sends nothing', async (t) => {
  const f = fixture();
  t.after(f.close);
  const { delivery: d } = await invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: '正文', mentions: [] });
  f.messages.click(app, clickSend(f, d, '  \n '));
  await f.flush();
  assert.equal(current(f, d).state, 'awaiting');
  assert.deepEqual(
    f.updates.at(-1)!.card,
    waitingCard(f, current(f, d), 'pending', { topic: '话题', render: 2, now, failure: '这次没有发送：正文不能为空' }),
  );
  assert.equal(f.calls.filter((c) => c.method === 'ownerSend').length, 0);
});
test('two clicks of the same card while a send is in flight produce only one send', async (t) => {
  const f = fixture();
  t.after(f.close);
  const { delivery: d } = await invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: '正文', mentions: [] });
  let resolve!: (value: Sent) => void;
  f.respond((method) =>
    method === 'ownerSend'
      ? new Promise<Sent>((r) => {
          resolve = r;
        })
      : sent,
  );
  const first = f.messages.click(app, clickSend(f, d)),
    second = f.messages.click(app, clickSend(f, d));
  assert.deepEqual(first, toast('正在发送'));
  assert.deepEqual(second, toast('正在发送，请稍候'));
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(f.calls.filter((c) => c.method === 'ownerSend').length, 1);
  resolve(sent);
  await f.flush();
  assert.equal(current(f, d).state, 'delivered');
  assert.equal(f.calls.filter((c) => c.method === 'ownerSend').length, 1);
});
test('a click that arrives before the card id was saved records the card id of the event', async (t) => {
  const f = fixture();
  t.after(f.close);
  const { delivery: d } = await invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: '正文', mentions: [] });
  f.store.messages.cards.forgetTopic(f.topic.id);
  f.messages.click(app, clickEdit(f, d, 'om_early'));
  await f.flush();
  assert.equal(f.store.messages.cards.primary(f.topic.id, d.id), 'om_early');
  assert.equal(f.updates.at(-1)!.messageId, 'om_early');
});
test('a click on an old draft card or on an unknown delivery gets only an expired-card toast', async (t) => {
  const f = fixture();
  t.after(f.close);
  await invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: '正文', mentions: [] });
  const old = {
    messageId: 'om_old',
    operator: { openId: 'ou_owner' },
    action: { value: { draft: 'send', draftId: 'old-draft', render: 1 } },
  } as Click;
  assert.deepEqual(f.messages.click(app, old), toast('这张卡片已失效'));
  assert.deepEqual(f.messages.click(app, click({ id: 'missing' } as Delivery, 'send')), toast('这张卡片已失效'));
  await f.flush();
  assert.equal(f.updates.length, 0);
  assert.equal(
    f.calls.some((c) => c.method === 'ownerSend'),
    false,
  );
});
test('a failure while drawing one record is logged and does not stall the records after it', async (t) => {
  const f = fixture();
  t.after(f.close);
  f.failReply(Error('card refused'));
  const first = await invoke(f, 'attach', { pane: 'pane', messageId: 'message-1' });
  assert.equal(f.tasks.get(f.store.links.idFor(f.topic.id)!).inputs.length, 1);
  assert.equal(f.replies.length, 0);
  assert.ok(f.store.data.logs.some((l) => l.level === 'error' && l.message.includes('card refused')));
  f.failReply(null);
  f.respond((method) =>
    method === 'ownerMessage' ? { ...message, messageId: 'message-2' } : method === 'ownerChat' ? chat : sent,
  );
  const second = await invoke(f, 'attach', { pane: 'pane', messageId: 'message-2' });
  assert.notEqual(second.input.id, first.input.id);
  assert.deepEqual(
    f.replies.map((r) => r.card),
    [sourceCard({ ...message, messageId: 'message-2' }, now)],
  );
});
test('a failed card update is only logged and never turns a successful send into a retry', async (t) => {
  const f = fixture();
  t.after(f.close);
  const { delivery: d } = await invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: '正文', mentions: [] });
  f.failUpdate(Error('update refused'));
  f.messages.click(app, clickSend(f, d));
  await f.flush();
  assert.equal(current(f, d).state, 'delivered');
  assert.ok(f.store.data.logs.some((l) => l.level === 'error' && l.message.includes('update refused')));
});

test('the thread shows when the task ended and when it was reopened, with the reason, as notices', async (t) => {
  const f = fixture();
  t.after(f.close);
  await invoke(f, 'attach', { pane: 'pane', messageId: 'message-1' });
  await f.flush();
  f.replies.length = 0;
  f.tasks.end(f.store.links.idFor(f.topic.id)!, 'achieved', '周报已整理并发给了所有者');
  await f.flush();
  f.tasks.reopen(f.store.links.idFor(f.topic.id)!, 'owner wrote');
  await f.flush();
  f.tasks.end(f.store.links.idFor(f.topic.id)!, 'dropped', '所有者说不用了');
  await f.flush();
  assert.deepEqual(
    f.replies.map((r) => r.card),
    [notice('任务已完成：周报已整理并发给了所有者'), notice('任务已重新打开'), notice('任务已放弃：所有者说不用了')],
  );
  assert.deepEqual(
    f.replies.map((r) => [r.chatId, r.rootId]),
    Array(3).fill(['oc_topic', 'om_root']),
  );
});
test('attach brings a message into an ended task without reopening it', async (t) => {
  const f = fixture();
  t.after(f.close);
  await invoke(f, 'attach', { pane: 'pane', messageId: 'message-1' });
  f.tasks.end(f.store.links.idFor(f.topic.id)!, 'achieved', '好了');
  await invoke(f, 'attach', { pane: 'pane', messageId: 'message-2' });
  assert.equal(f.tasks.get(f.store.links.idFor(f.topic.id)!).state, 'achieved');
  assert.equal(f.tasks.get(f.store.links.idFor(f.topic.id)!).inputs.length, 2);
});
test('reply and send on an ended task are refused with a readable message and draft nothing', async (t) => {
  const f = fixture();
  t.after(f.close);
  await invoke(f, 'attach', { pane: 'pane', messageId: 'message-1' });
  f.tasks.end(f.store.links.idFor(f.topic.id)!, 'achieved', '好了');
  f.replies.length = 0;
  const refused = (e: Error & { code?: string }) =>
    e.message === '这个任务已经结束，不能再起草消息：所有者在话题里再写一条消息后任务会重新打开' &&
    e.code === undefined;
  await assert.rejects(invoke(f, 'reply', { pane: 'pane', messageId: 'message-1', text: '好的' }), refused);
  await assert.rejects(invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: '你好' }), refused);
  assert.equal(f.deliveries().length, 0);
  assert.equal(f.tasks.get(f.store.links.idFor(f.topic.id)!).outputs.length, 0);
});
// The fixture's topic and a later one that holds the same task, as a re-adopted agent session does (see Adoption.adopt).
function later(f: ReturnType<typeof fixture>) {
  const t: Topic = {
    ...f.topic,
    id: 't2',
    rootId: 'om_root2',
    chatId: 'oc_topic2',
    createdAt: now + 1,
  };
  f.store.data.topics.push(t);
  f.store.links.link(t.id, f.store.links.idFor(f.topic.id)!);
  f.store.save();
  return t;
}
test('of the topics that hold a task, the notices of its end and reopening and the source cards go to the latest one, whatever the order of the list', async (t) => {
  const f = fixture();
  t.after(f.close);
  await invoke(f, 'attach', { pane: 'pane', messageId: 'message-1' });
  await f.flush();
  const second = later(f);
  f.store.data.topics.reverse();
  f.replies.length = 0;
  f.tasks.end(f.store.links.idFor(f.topic.id)!, 'achieved', '好了');
  await f.flush();
  f.tasks.reopen(f.store.links.idFor(f.topic.id)!, 'owner wrote');
  await f.flush();
  assert.deepEqual(
    f.replies.map((r) => [r.chatId, r.rootId, r.card]),
    [
      ['oc_topic2', 'om_root2', notice('任务已完成：好了')],
      ['oc_topic2', 'om_root2', notice('任务已重新打开')],
    ],
  );
  assert.equal(f.store.links.idFor(second.id), f.store.links.idFor(f.topic.id));
});
test('a click on a draft card that an earlier topic of the task posted redraws that card and sends the delivery', async (t) => {
  const f = fixture();
  t.after(f.close);
  const { delivery: d } = await invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: '正文', mentions: [] });
  later(f);
  f.store.data.topics.reverse();
  assert.deepEqual(f.messages.click(app, clickSend(f, d, undefined, 'om_dm_1')), toast('正在发送'));
  await f.flush();
  assert.equal(current(f, d).state, 'delivered');
  assert.deepEqual(
    f.updates.map((u) => u.messageId),
    ['om_dm_1'],
  );
  assert.equal(f.store.messages.cards.primary('t2', d.id), undefined);
});
test('a draft that is made after the task moved to a later topic is drawn in that topic, and a click before its card id was saved finds that topic', async (t) => {
  const f = fixture();
  t.after(f.close);
  await invoke(f, 'attach', { pane: 'pane', messageId: 'message-1' });
  const second = later(f);
  f.store.messages.cards.forgetTopic(f.topic.id);
  f.replies.length = 0;
  const { delivery: d } = await invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: '正文', mentions: [] });
  assert.deepEqual(f.replies, []);
  assert.equal(f.store.messages.cards.primary(second.id, d.id), 'om_dm_1');
  f.store.messages.cards.forgetTopic(second.id);
  f.messages.click(app, clickEdit(f, d, 'om_early'));
  await f.flush();
  assert.equal(f.store.messages.cards.primary(second.id, d.id), 'om_early');
  assert.equal(f.store.messages.cards.primary(f.topic.id, d.id), undefined);
});

// The attachments of a draft as its body has them, given the ids the outbox gave their bytes.
const metadata = (ids: string[]) => [
  { kind: 'image', name: '截图.png', size: png.length, id: ids[0] },
  { kind: 'file', name: '季度报告.pdf', size: pdf.length, id: ids[1] },
];
const idsOf = (d: Delivery) => (bodyOf(d).attachments ?? []).map((a) => a.id);
test('a draft keeps the bytes of its images and files in the outbox and only their names and sizes in its body, and its card lists them', async (t) => {
  const f = fixture();
  t.after(f.close);
  const { delivery: d } = await invoke(f, 'send', {
    pane: 'pane',
    chatId: 'chat-2',
    text: linked,
    mentions: [],
    attachments: files,
    docAccess: 'edit',
  });
  const ids = idsOf(d);
  assert.equal(ids.length, 2);
  for (const id of ids) assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.deepEqual(d.body, { text: linked, mentions: [], attachments: metadata(ids), docAccess: 'edit' });
  assert.deepEqual(f.kept(), [...ids].sort());
  assert.deepEqual(f.outbox.read(ids[0]), png);
  assert.deepEqual(f.outbox.read(ids[1]), pdf);
  assert.equal(fs.statSync(f.outbox.dir).mode & 0o777, 0o700);
  for (const id of ids) assert.equal(fs.statSync(path.join(f.outbox.dir, id)).mode & 0o777, 0o600);
  assert.deepEqual(f.sends[0].card, waitingCard(f, d, 'pending', { topic: '话题', render: 1, now }));
  assert.equal(
    f.calls.some((c) => c.method === 'ownerImage' || c.method === 'ownerFile'),
    false,
  );
});
test('attachments and doc access that cannot go out are refused before anything is stored or drafted', async (t) => {
  const f = fixture();
  t.after(f.close);
  const image = (name: string, bytes: Buffer) => ({ kind: 'image', name, data: bytes.toString('base64') }),
    file = (name: string, size: number) => ({ kind: 'file', name, data: Buffer.alloc(size, 1).toString('base64') });
  const cases: [object, string][] = [
    [{ attachments: '截图.png' }, '附件无效'],
    [{ attachments: [{ kind: 'video', name: 'a.mp4', data: 'AAAA' }] }, '附件只能是图片（image）或文件（file）'],
    [{ attachments: [{ kind: 'file', name: ' ', data: 'AAAA' }] }, '附件缺少文件名'],
    [{ attachments: [{ kind: 'file', name: '长'.repeat(256), data: 'AAAA' }] }, '文件名不能超过 255 个字'],
    [{ attachments: [{ kind: 'file', name: 'a.pdf', data: '不是 base64' }] }, 'a.pdf 的内容不是 base64'],
    [{ attachments: [{ kind: 'file', name: '空.txt', data: '' }] }, '空.txt 是空的'],
    [{ attachments: [image('假图.png', pdf)] }, '假图.png 不是 PNG、JPEG、GIF、WebP 或 BMP 图片'],
    [
      { attachments: [image('大图.png', Buffer.concat([png, Buffer.alloc(7.5 * 1024 * 1024 - png.length + 1)]))] },
      '图片 大图.png 超过 7.5 MB：所有者通道发不了这么大的图片，改用 --file 发送',
    ],
    [{ attachments: [file('大文件.zip', 20 * 1024 * 1024 + 1)] }, '大文件.zip 超过每个附件 20 MB 的上限'],
    [
      {
        attachments: [
          file('1.bin', 18 * 1024 * 1024),
          file('2.bin', 18 * 1024 * 1024),
          file('3.bin', 18 * 1024 * 1024),
        ],
      },
      '附件加起来超过每份草稿 50 MB 的上限',
    ],
    [{ docAccess: 'read' }, '文档权限只能是 view（查看）或 edit（编辑）'],
    [{ text: '没有链接的正文', docAccess: 'view' }, '正文里没有链接，没有可以开放权限的文档'],
  ];
  for (const [fields, error] of cases) {
    await assert.rejects(
      invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: linked, mentions: [], ...fields }),
      (e: Error) => e.message === error,
      error,
    );
    assert.equal(f.deliveries().length, 0, error);
    assert.deepEqual(f.kept(), [], error);
  }
  assert.equal(f.replies.length, 0);
});
test('after 发送 the text goes first, then each attachment in its order where the text went, then the doc access, and the bytes leave the outbox', async (t) => {
  const f = fixture();
  t.after(f.close);
  const threaded: OwnerMessage = { ...message, inThread: true };
  f.respond((method) =>
    method === 'ownerMessage'
      ? threaded
      : method === 'ownerReply'
        ? { ...sent, threadRoot: 'root-1' }
        : method === 'ownerImage'
          ? { messageId: 'img-1' }
          : method === 'ownerFile'
            ? { messageId: null }
            : { docs: [doc] },
  );
  await invoke(f, 'attach', { pane: 'pane', messageId: 'message-1' });
  const { delivery: d } = await invoke(f, 'reply', {
      pane: 'pane',
      messageId: 'message-1',
      text: linked,
      mentions: [],
      attachments: files,
      docAccess: 'edit',
    }),
    ids = idsOf(d);
  f.calls.length = 0;
  f.messages.click(app, clickSend(f, d));
  await f.flush();
  assert.deepEqual(
    f.calls.map((c) => [c.method, c.params]),
    [
      ['ownerReply', { messageId: 'message-1', clientId: d.key, text: linked, mentions: [], thread: true }],
      [
        'ownerImage',
        {
          chatId: 'chat-1',
          clientId: ids[0],
          name: '截图.png',
          mimeType: 'image/png',
          data: png.toString('base64'),
          replyTo: 'message-1',
          thread: true,
        },
      ],
      [
        'ownerFile',
        {
          chatId: 'chat-1',
          clientId: ids[1],
          name: '季度报告.pdf',
          data: pdf.toString('base64'),
          replyTo: 'message-1',
          threadRoot: 'root-1',
        },
      ],
      ['ownerDocAccess', { messageId: 'sent-1', role: 'edit' }],
    ],
  );
  const after = current(f, d);
  assert.equal(after.state, 'delivered');
  assert.deepEqual(after.receipt, { ...sent, threadRoot: 'root-1', attachments: ['img-1', null], docs: [doc] });
  assert.deepEqual(
    f.updates.at(-1)!.card,
    draftCard(after, 'sent', { topic: '话题', render: 2, now, quoted: threaded }),
  );
  assert.deepEqual(f.kept(), []);
});
test('attachments of a new message go to its chat, and those of a quote reply quote the same message', async (t) => {
  const f = fixture();
  t.after(f.close);
  await invoke(f, 'attach', { pane: 'pane', messageId: 'message-1' });
  const { delivery: s } = await invoke(f, 'send', {
    pane: 'pane',
    chatId: 'chat-2',
    text: '正文',
    mentions: [],
    attachments: files,
  });
  const { delivery: r } = await invoke(f, 'reply', {
    pane: 'pane',
    messageId: 'message-1',
    text: '回复',
    mentions: [],
    attachments: files,
  });
  for (const d of [s, r]) {
    f.calls.length = 0;
    f.messages.click(app, clickSend(f, d));
    await f.flush();
    const where = d === s ? { chatId: 'chat-2' } : { chatId: 'chat-1', replyTo: 'message-1' },
      ids = idsOf(d);
    assert.deepEqual(
      f.calls.slice(1).map((c) => [c.method, c.params]),
      [
        [
          'ownerImage',
          { ...where, clientId: ids[0], name: '截图.png', mimeType: 'image/png', data: png.toString('base64') },
        ],
        ['ownerFile', { ...where, clientId: ids[1], name: '季度报告.pdf', data: pdf.toString('base64') }],
      ],
    );
    assert.deepEqual(current(f, d).receipt, { ...sent, attachments: ['img-1', 'file-1'] });
  }
});
test('an attachment that fails fails the delivery with what already went out; 发送 then sends only the rest, and 修改 is gone meanwhile', async (t) => {
  const f = fixture();
  t.after(f.close);
  let down = true;
  f.respond((method) => {
    if (method === 'ownerChat') return chat;
    if (method === 'ownerImage') return { messageId: 'img-1' };
    if (method === 'ownerFile') {
      if (down) throw Object.assign(Error('example-channel 没有响应'), { code: 'channel_unreachable' });
      return { messageId: 'file-1' };
    }
    if (method === 'ownerDocAccess') return { docs: [doc] };
    return sent;
  });
  const { delivery: d } = await invoke(f, 'send', {
      pane: 'pane',
      chatId: 'chat-2',
      text: linked,
      mentions: [],
      attachments: files,
      docAccess: 'view',
    }),
    ids = idsOf(d);
  f.messages.click(app, clickSend(f, d));
  await f.flush();
  const failed = current(f, d),
    failure = `正文和前 1 个附件已发出，文件 季度报告.pdf ${noResult}：所有者通道没有响应。重发可能会多发一个`;
  assert.equal(failed.state, 'failed');
  assert.deepEqual(
    f.updates.at(-1)!.card,
    waitingCard(f, failed, 'pending', { topic: '话题', render: 2, now, failure, textOut: true, editable: false }),
  );
  assert.deepEqual(f.kept(), [...ids, d.key + '.json'].sort());
  down = false;
  f.calls.length = 0;
  f.messages.click(app, clickSend(f, d));
  await f.flush();
  assert.deepEqual(
    f.calls.map((c) => c.method),
    ['ownerFile', 'ownerDocAccess'],
  );
  assert.equal(current(f, d).state, 'delivered');
  assert.deepEqual(current(f, d).receipt, { ...sent, attachments: ['img-1', 'file-1'], docs: [doc] });
  assert.deepEqual(f.kept(), []);
});
test('不发 after a partial send says on the card what went out and removes the bytes', async (t) => {
  const f = fixture();
  t.after(f.close);
  f.respond((method) => {
    if (method === 'ownerChat') return chat;
    if (method === 'ownerImage') throw Object.assign(Error('图片太大'), { code: 'channel_refused' });
    return sent;
  });
  const { delivery: d } = await invoke(f, 'send', {
    pane: 'pane',
    chatId: 'chat-2',
    text: '正文',
    mentions: [],
    attachments: files,
  });
  f.messages.click(app, clickSend(f, d));
  await f.flush();
  assert.equal(current(f, d).error, '正文已发出，图片 截图.png 没有发出去：所有者通道拒绝了这次发送：图片太大');
  f.messages.click(app, click(d, 'drop'));
  await f.flush();
  assert.deepEqual(
    f.updates.at(-1)!.card,
    draftCard(current(f, d), 'dropped', { topic: '话题', render: 3, now, ended: '已发出正文，其余未发送' }),
  );
  for (const id of idsOf(d)) assert.ok(!f.kept().includes(id));
});
test('doc access that fails does not undo the sent message: the delivery is delivered and the card says why access was not opened', async (t) => {
  const f = fixture();
  t.after(f.close);
  f.respond((method) => {
    if (method === 'ownerChat') return chat;
    if (method === 'ownerDocAccess')
      throw Object.assign(Error('MESSAGE_DOC_PERMISSION_REFUSED：无权限'), { code: 'channel_refused' });
    return sent;
  });
  const { delivery: d } = await invoke(f, 'send', {
    pane: 'pane',
    chatId: 'chat-2',
    text: linked,
    mentions: [],
    docAccess: 'edit',
  });
  f.messages.click(app, clickSend(f, d));
  await f.flush();
  const after = current(f, d);
  assert.equal(after.state, 'delivered');
  assert.deepEqual(after.receipt, {
    ...sent,
    docs: [],
    docsError: '所有者通道拒绝了这次发送：MESSAGE_DOC_PERMISSION_REFUSED：无权限',
  });
  assert.deepEqual(f.updates.at(-1)!.card, draftCard(after, 'sent', { topic: '话题', render: 2, now }));
  const partly = [
    doc,
    { url: 'https://example.feishu.cn/sheets/def', title: '表格', granted: false, reason: '只能开放查看权限' },
  ];
  f.respond((method) => (method === 'ownerChat' ? chat : method === 'ownerDocAccess' ? { docs: partly } : sent));
  const { delivery: e } = await invoke(f, 'send', {
    pane: 'pane',
    chatId: 'chat-2',
    text: linked,
    mentions: [],
    docAccess: 'edit',
  });
  f.messages.click(app, clickSend(f, e));
  await f.flush();
  assert.deepEqual(current(f, e).receipt, { ...sent, docs: partly });
});
test('the bytes of a draft go once it is not sent, withdrawn, its card is refused or its task has ended, and stay while it waits or failed in an open task', async (t) => {
  const f = fixture();
  t.after(f.close);
  const draft = async () =>
    (await invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: '正文', mentions: [], attachments: files }))
      .delivery;
  const dropped = await draft();
  f.messages.click(app, click(dropped, 'drop'));
  await f.flush();
  const withdrawn = await draft();
  await invoke(f, 'withdraw', { pane: 'pane', draftId: withdrawn.id });
  await f.flush();
  assert.deepEqual(f.kept(), []);
  f.failReply(Error('invalid card'));
  await assert.rejects(draft(), /确认卡片没有发出去/);
  await f.flush();
  assert.deepEqual(f.kept(), []);
  f.failReply(null);
  const waiting = await draft(),
    failing = await draft();
  f.respond((method) => {
    if (method === 'ownerChat') return chat;
    throw Object.assign(Error('x'), { code: 'client_offline' });
  });
  f.messages.click(app, clickSend(f, failing));
  await f.flush();
  assert.equal(current(f, failing).state, 'failed');
  // What is left of the one that failed besides its bytes says which way it goes out when it is sent again.
  const way = failing.key + '.json';
  assert.deepEqual(f.kept(), [...idsOf(waiting), ...idsOf(failing), way].sort());
  f.tasks.end(f.store.links.idFor(f.topic.id)!, 'dropped', '不用了');
  await f.flush();
  assert.deepEqual(f.kept(), [way]);
  await assert.rejects(
    invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: '正文', mentions: [], attachments: files }),
    /这个任务已经结束/,
  );
  assert.deepEqual(f.kept(), [way]);
});
test('an edited text keeps the attachments and the doc access of the draft', async (t) => {
  const f = fixture();
  t.after(f.close);
  const { delivery: d } = await invoke(f, 'send', {
    pane: 'pane',
    chatId: 'chat-2',
    text: linked,
    mentions: [],
    attachments: files,
    docAccess: 'view',
  });
  f.messages.click(app, clickSend(f, d, '改过的 https://example.feishu.cn/docx/abc'));
  await f.flush();
  assert.deepEqual(current(f, d).body, {
    text: '改过的 https://example.feishu.cn/docx/abc',
    mentions: [],
    attachments: metadata(idsOf(d)),
    docAccess: 'view',
  });
  assert.equal(current(f, d).state, 'delivered');
});

test('with the prefix on, the sent text starts with the agent prefix and the mentions are unchanged', async (t) => {
  const f = fixture({ prefix: true });
  t.after(f.close);
  const mentions = [{ id: 'user-chen', name: '赵六' }];
  const { delivery: d } = await invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: '@赵六 请看', mentions });
  f.messages.click(app, clickSend(f, d));
  await f.flush();
  assert.deepEqual(f.calls.at(-1)!.params, {
    chatId: 'chat-2',
    clientId: d.key,
    text: '【Agent 消息】@赵六 请看',
    mentions,
  });
  assert.equal((current(f, d).body as Body).text, '@赵六 请看');
});
test('with the prefix off, the sent text is the body', async (t) => {
  const f = fixture({ prefix: false });
  t.after(f.close);
  const { delivery: d } = await invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: '正文', mentions: [] });
  f.messages.click(app, clickSend(f, d));
  await f.flush();
  assert.equal((f.calls.at(-1)!.params as { text: string }).text, '正文');
});
test('an edited body is sent with the prefix once, and the edit form does not hold it', async (t) => {
  const f = fixture({ prefix: true });
  t.after(f.close);
  const { delivery: d } = await invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: '原正文', mentions: [] });
  assert.match(JSON.stringify(f.sends.at(-1)!.card), /【Agent 消息】原正文/);
  f.messages.click(app, clickEdit(f, d));
  await f.flush();
  assert.doesNotMatch(JSON.stringify(f.updates.at(-1)!.card), /【Agent 消息】/);
  f.messages.click(app, clickSend(f, d, '新正文'));
  await f.flush();
  assert.equal((f.calls.at(-1)!.params as { text: string }).text, '【Agent 消息】新正文');
  assert.match(JSON.stringify(f.updates.at(-1)!.card), /【Agent 消息】新正文/);
});
test('the sent card shows what was sent even when the switch has changed since', async (t) => {
  const f = fixture({ prefix: true });
  t.after(f.close);
  const { delivery: d } = await invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: '正文', mentions: [] });
  f.messages.click(app, clickSend(f, d));
  await f.flush();
  f.prefixOn = false;
  await f.messages.drawDecided({ ...f.topic, resident: false }, current(f, d));
  assert.match(JSON.stringify(f.updates.at(-1)!.card), /【Agent 消息】正文/);
});

// A binding of the fixture's app to a chat; the owner's direct chat of the app is the one of chat type p2p.
const binding = (id: string, chatType: 'p2p' | 'group', appId = 'a'): Binding => ({
  id,
  name: id,
  appId,
  chatId: 'oc_' + id,
  chatType,
  requireMention: false,
  enabled: true,
});
const draftOfSend = (f: ReturnType<typeof fixture>) =>
  invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: '正文', mentions: [] }).then((a) => a.delivery);

test('with exactly one direct chat binding for the app, the draft card goes to the top level of that chat and not into the thread', async (t) => {
  const f = fixture();
  t.after(f.close);
  f.store.data.bindings.push(binding('dm', 'p2p'), binding('group', 'group'), binding('other', 'p2p', 'b'));
  const d = await draftOfSend(f);
  assert.deepEqual(f.replies, []);
  assert.equal(f.sends.length, 1);
  assert.equal(f.sends[0].chatId, 'oc_dm');
  assert.deepEqual(f.sends[0].card, waitingCard(f, d, 'pending', { topic: '话题', render: 1, now }));
  assert.equal(f.store.messages.cards.primary(f.topic.id, d.id), 'om_dm_1');
  assert.deepEqual(f.store.messages.cards.ownerChat(f.topic.id), [d.id]);
});
test('without a direct chat binding, the draft card goes to the owner of the app by open_id through the app, and never into the thread', async (t) => {
  const f = fixture();
  t.after(f.close);
  f.store.data.bindings.push(binding('group', 'group'), binding('elsewhere', 'p2p', 'b'));
  const d = await draftOfSend(f);
  assert.deepEqual(f.replies, []);
  assert.deepEqual(
    f.sends.map((x) => [x.app.id, x.chatId]),
    [[app.id, 'ou_owner']],
  );
  assert.deepEqual(f.sends[0].card, waitingCard(f, d, 'pending', { topic: '话题', render: 1, now }));
  assert.equal(f.store.messages.cards.primary(f.topic.id, d.id), 'om_dm_1');
  assert.deepEqual(f.store.messages.cards.ownerChat(f.topic.id), [d.id]);
});
test('with several owners, each gets the draft card, a click on any copy decides the draft once, and every copy is redrawn', async (t) => {
  const f = fixture();
  t.after(f.close);
  const owners = app.allowedUsers;
  app.allowedUsers = ['ou_owner', 'ou_second'];
  t.after(() => {
    app.allowedUsers = owners;
  });
  const d = await draftOfSend(f);
  assert.deepEqual(
    f.sends.map((x) => x.chatId),
    ['ou_owner', 'ou_second'],
  );
  assert.deepEqual(f.messages.click(app, clickEdit(f, d, 'om_dm_2')), toast('请修改正文'));
  await f.flush();
  assert.deepEqual(
    f.updates.map((u) => u.messageId),
    ['om_dm_1', 'om_dm_2'],
  );
  assert.deepEqual(f.messages.click(app, clickSend(f, d, '改过的正文', 'om_dm_2')), toast('正在发送'));
  assert.deepEqual(f.messages.click(app, clickSend(f, d, undefined, 'om_dm_1')), toast('正在发送，请稍候'));
  await f.flush();
  assert.equal(current(f, d).state, 'delivered');
  assert.equal(f.calls.filter((c) => c.method === 'ownerSend').length, 1);
  const sentViews = f.updates.filter((u) => JSON.stringify(u.card).includes('已发送给'));
  assert.deepEqual(
    sentViews.map((u) => u.messageId),
    ['om_dm_1', 'om_dm_2'],
  );
  assert.deepEqual(f.replies, []);
});
test('with several direct chat bindings of the app, each gets the draft card', async (t) => {
  const f = fixture();
  t.after(f.close);
  f.store.data.bindings.push(binding('dm1', 'p2p'), binding('dm2', 'p2p'));
  await draftOfSend(f);
  assert.deepEqual(
    f.sends.map((x) => x.chatId),
    ['oc_dm1', 'oc_dm2'],
  );
  assert.deepEqual(f.replies, []);
});
test('a draft card that Feishu refuses for one owner still reaches the others, and one that reaches nobody rejects the delivery without going into the thread', async (t) => {
  const f = fixture();
  t.after(f.close);
  const owners = app.allowedUsers;
  app.allowedUsers = ['ou_owner', 'ou_outside'];
  t.after(() => {
    app.allowedUsers = owners;
  });
  f.refused.ou_outside = Object.assign(Error('Bot has NO availability to this user.'), { code: 230013 });
  const d = await draftOfSend(f);
  assert.deepEqual(
    f.sends.map((x) => x.chatId),
    ['ou_owner'],
  );
  assert.equal(f.store.messages.cards.primary(f.topic.id, d.id), 'om_dm_1');
  f.refused.ou_owner = Error('没有权限');
  await assert.rejects(draftOfSend(f), /确认卡片没有发出去/);
  assert.deepEqual(f.replies, []);
  assert.deepEqual(f.store.messages.cards.ownerChat(f.topic.id), [d.id]);
});
test('clicks on a card in the direct chat send, edit and drop, and the redraws go to that card', async (t) => {
  const f = fixture();
  t.after(f.close);
  f.store.data.bindings.push(binding('dm', 'p2p'));
  const sendIt = await draftOfSend(f),
    dropIt = await draftOfSend(f);
  assert.deepEqual(f.messages.click(app, clickEdit(f, sendIt, 'om_dm_1')), toast('请修改正文'));
  await f.flush();
  assert.equal(f.updates.at(-1)!.messageId, 'om_dm_1');
  assert.deepEqual(f.messages.click(app, clickSend(f, sendIt, '改过的正文', 'om_dm_1')), toast('正在发送'));
  assert.deepEqual(f.messages.click(app, click(dropIt, 'drop', undefined, 'om_dm_2')), toast('已取消发送'));
  await f.flush();
  assert.equal(current(f, sendIt).state, 'delivered');
  assert.equal(current(f, dropIt).state, 'rejected');
  assert.deepEqual([...new Set(f.updates.map((u) => u.messageId))].sort(), ['om_dm_1', 'om_dm_2']);
  assert.deepEqual(f.replies, []);
});
test('a failed send redraws the card in the direct chat with the reason', async (t) => {
  const f = fixture();
  t.after(f.close);
  f.store.data.bindings.push(binding('dm', 'p2p'));
  const d = await draftOfSend(f);
  f.respond(() => {
    throw Error('所有者通道没有响应');
  });
  f.messages.click(app, clickSend(f, d, undefined, 'om_dm_1'));
  await f.flush();
  assert.equal(current(f, d).state, 'failed');
  assert.equal(f.updates.at(-1)!.messageId, 'om_dm_1');
});
// Makes the card of draft d of the topic of f one that an earlier version posted in the topic's thread, as message id.
const inThread = (f: ReturnType<typeof fixture>, d: Delivery, id: string) => {
  const row = f.store.data.messageCards.find((x) => x.topicId === f.topic.id)!;
  row.deliveries.find((x) => x.deliveryId === d.id)!.primary = id;
  row.ownerChat = row.ownerChat?.filter((x) => x !== d.id);
};
test('at start, a draft still waiting whose card is in the thread gets a card in the direct chat, and the old card says it moved; a second start does nothing', async (t) => {
  const f = fixture();
  t.after(f.close);
  f.store.data.bindings.push(binding('dm', 'p2p'));
  const waiting = await draftOfSend(f),
    sent = await draftOfSend(f);
  f.messages.click(app, clickSend(f, sent, undefined, 'om_dm_2'));
  await f.flush();
  inThread(f, waiting, 'om_card_old1');
  inThread(f, sent, 'om_card_old2');
  const before = f.sends.length;
  f.updates.length = 0;
  await f.messages.moveCards(app);
  const posted = f.sends.slice(before);
  assert.deepEqual(
    posted.map((x) => x.chatId),
    ['oc_dm'],
  );
  const moved = JSON.stringify(posted[0].card);
  assert.match(moved, new RegExp(`"draft":"send","deliveryId":"${waiting.id}"`));
  assert.match(moved, /话题：话题/);
  assert.deepEqual(
    f.updates.map((u) => [u.messageId, JSON.stringify(u.card).includes('已移到私聊')]),
    [['om_card_old1', true]],
  );
  assert.equal(JSON.stringify(f.updates[0].card).includes('"draft"'), false);
  assert.equal(f.store.messages.cards.primary(f.topic.id, waiting.id), 'om_dm_3');
  assert.equal(f.store.messages.cards.primary(f.topic.id, sent.id), 'om_card_old2');
  assert.deepEqual(f.store.messages.cards.ownerChat(f.topic.id), [waiting.id]);
  await f.messages.moveCards(app);
  assert.equal(f.sends.length, before + 1);
  assert.equal(f.updates.length, 1);
});
test('at start, a waiting card in the thread of an app without a direct chat binding moves to its owner by open_id, and a card that cannot be posted stays where it is', async (t) => {
  const f = fixture();
  t.after(f.close);
  const d = await draftOfSend(f);
  inThread(f, d, 'om_card_old');
  const before = f.sends.length;
  f.failReply(Error('没有权限'));
  await f.messages.moveCards(app);
  assert.equal(f.store.messages.cards.primary(f.topic.id, d.id), 'om_card_old');
  assert.equal(f.updates.length, 0);
  f.failReply(null);
  await f.messages.moveCards(app);
  assert.deepEqual(
    f.sends.slice(before).map((x) => [x.app.id, x.chatId]),
    [[app.id, 'ou_owner']],
  );
  assert.deepEqual(
    f.updates.map((u) => u.messageId),
    ['om_card_old'],
  );
  assert.equal(f.store.messages.cards.primary(f.topic.id, d.id), 'om_dm_2');
  assert.deepEqual(f.replies, []);
});

// ---- the judgment of drafts (see Messages.hold)

const reason = '这类通知所有者一直原样发出';
const json = (card: object) => JSON.stringify(card);
const judge = (f: ReturnType<typeof fixture>, d: Delivery, over: Record<string, unknown> = {}) =>
  f.api.judge({ id: d.id, send: true, reason, dryRun: false, ...over });
const sendCalls = (f: ReturnType<typeof fixture>) => f.calls.filter((c) => c.method === 'ownerSend');

test('with the judgment off, a draft gets its card at once, nothing is held and no outcome notice is made', async (t) => {
  const f = fixture();
  t.after(f.close);
  f.store.data.bindings.push(binding('dm', 'p2p'));
  const answer = await invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: '正文', mentions: [] });
  const d = answer.delivery;
  assert.equal('judging' in answer, false);
  assert.equal(f.sends.length, 1);
  assert.deepEqual(f.messages.holding(), []);
  assert.equal(f.judgments.get(d.id), undefined);
  f.messages.click(app, clickSend(f, d, undefined, 'om_dm_1'));
  await f.flush();
  assert.equal(current(f, d).state, 'delivered');
  assert.deepEqual(f.held, []);
  assert.deepEqual(f.api.judging(), { drafts: [] });
  assert.equal((await judge(f, d)).status, 409);
});
test('with the judgment on, a draft is held: no card, nothing sent, and the agent is told that the judgment decides', async (t) => {
  const f = fixture({ judge: true });
  t.after(f.close);
  f.store.data.bindings.push(binding('dm', 'p2p'));
  const answer = await invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: '正文', mentions: [] });
  await f.flush();
  assert.equal(answer.judging, true);
  assert.deepEqual([f.sends, f.replies, sendCalls(f)], [[], [], []]);
  assert.equal(current(f, answer.delivery).state, 'awaiting');
  assert.equal(f.judgments.get(answer.delivery.id)?.state, 'judging');
  assert.deepEqual(
    f.messages.holding().map((r) => r.delivery),
    [answer.delivery.id],
  );
});
test("a draft of an agent that works for a member (its topic was opened by one, or its turn took one's message) is never held for the judgment: the owner gets the confirm card at once and the agent is not told that a judgment decides", async (t) => {
  const f = fixture({ judge: true, forMember: true });
  t.after(f.close);
  f.store.data.bindings.push(binding('dm', 'p2p'));
  const answer = await invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: '正文', mentions: [] });
  await f.flush();
  assert.equal('judging' in answer, false);
  assert.equal(f.sends.length, 1);
  assert.deepEqual(sendCalls(f), []);
  assert.equal(current(f, answer.delivery).state, 'awaiting');
  assert.equal(f.judgments.get(answer.delivery.id), undefined);
  assert.deepEqual(f.messages.holding(), []);
  assert.equal((await judge(f, answer.delivery)).status, 409);
});
// Whether a draft is held for the judgment is decided once, as the agent drafts it, so that what the agent is told is where the draft goes,
// even when a member talks to the agent meanwhile, and a record of it that is seen again after a restart goes the same way.
test('whether a draft is held for the judgment is decided once, as the agent drafts it: the agent is told where it goes even when the turn changes before its card would be posted', async (t) => {
  const f = fixture({ judge: true });
  t.after(f.close);
  f.store.data.bindings.push(binding('dm', 'p2p'));
  const release = f.holdSends();
  f.acting.forMember = true;
  const answering = invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: '正文', mentions: [] });
  // The agent acts for the member while it drafts; once its draft is made, the member's turn is over.
  while (f.acting.asked === 0) await new Promise<void>((resolve) => setImmediate(resolve));
  f.acting.forMember = false;
  release();
  const answer = await answering;
  await f.flush();
  assert.equal(f.acting.asked, 1);
  assert.equal('judging' in answer, false);
  assert.equal(f.sends.length, 1);
  assert.equal(f.judgments.get(answer.delivery.id), undefined);
  assert.deepEqual(f.messages.holding(), []);
});
test('a draft whose record is seen again after a restart, before its card was posted, goes where it was decided as the agent drafted it, whatever the turn of the agent is then', async (t) => {
  const f = fixture({ judge: true });
  t.after(f.close);
  f.store.data.bindings.push(binding('dm', 'p2p'));
  const release = f.holdSends();
  f.acting.forMember = true;
  const answering = invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: '正文', mentions: [] });
  // The control plane stops while the confirm card is on its way, and starts again in a turn of the owner: the record is read again.
  while (f.deliveries().length === 0) await new Promise<void>((resolve) => setImmediate(resolve));
  for (let i = 0; i < 4; i++) await new Promise<void>((resolve) => setImmediate(resolve));
  f.acting.forMember = false;
  new Messages(f.store.messages, f.deps);
  release();
  const answer = await answering;
  await f.flush();
  assert.equal('judging' in answer, false);
  assert.equal(f.judgments.get(answer.delivery.id), undefined);
  assert.deepEqual(f.messages.holding(), []);
});
test('a draft that is held can still be withdrawn, and then it is no longer judged', async (t) => {
  const f = fixture({ judge: true });
  t.after(f.close);
  const { delivery: d } = await invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: '正文', mentions: [] });
  await invoke(f, 'withdraw', { pane: 'pane', draftId: d.id });
  assert.equal(current(f, d).state, 'rejected');
  assert.deepEqual(f.messages.holding(), []);
  assert.deepEqual(f.api.judging(), { drafts: [] });
  const answer = await judge(f, d);
  assert.deepEqual([answer.status, answer.body], [409, { error: 'not_judging' }]);
  assert.deepEqual([f.sends, f.replies], [[], []]);
});
test('a judgment to send goes out as the owner at once and leaves its record card in the owner direct chat of the app, never in the thread of the group topic', async (t) => {
  const f = fixture({ judge: true });
  t.after(f.close);
  f.store.data.bindings.push(binding('group', 'group'), binding('dm', 'p2p'));
  const { delivery: d } = await invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: '正文', mentions: [] });
  const answer = await judge(f, d);
  await f.flush();
  assert.equal(answer.status, 200);
  assert.equal(current(f, d).state, 'delivered');
  assert.equal(sendCalls(f).length, 1);
  assert.deepEqual(f.replies, []);
  assert.deepEqual(
    f.sends.map((x) => [x.app.id, x.chatId]),
    [[app.id, 'oc_dm']],
  );
  const record = json(f.sends[0].card);
  for (const line of ['话题：话题', '正文', '已直接发给 产品讨论', `助手：${reason}`, '这条该先问我'])
    assert.ok(record.includes(line), line);
  assert.equal(record.includes('"draft":"send"'), false);
  assert.equal(f.store.messages.cards.primary(f.topic.id, d.id), 'om_dm_1');
  assert.deepEqual(f.store.messages.cards.ownerChat(f.topic.id), [d.id]);
  assert.equal(f.judgments.get(d.id)?.state, 'sent');
});
test('clicking 这条该先问我 on the record card records a correction, redraws the card without the button, and does not change what was sent', async (t) => {
  const f = fixture({ judge: true });
  t.after(f.close);
  const { delivery: d } = await invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: '正文', mentions: [] });
  await judge(f, d);
  await f.flush();
  f.advance(5000);
  assert.deepEqual(f.messages.click(app, click(d, 'correct', undefined, 'om_dm_1')), toast('已记下'));
  await f.flush();
  assert.equal(f.judgments.get(d.id)?.correctedAt, now + 5000);
  const redrawn = json(f.updates.at(-1)!.card);
  assert.ok(redrawn.includes('已记下：这条该先问你'));
  assert.equal(redrawn.includes('这条该先问我'), false);
  assert.equal(current(f, d).state, 'delivered');
  f.advance(5000);
  f.messages.click(app, click(d, 'correct', undefined, 'om_dm_1'));
  assert.equal(f.judgments.get(d.id)?.correctedAt, now + 5000);
});
test('with several owners, each gets the record card, and 这条该先问我 on any copy records the correction once and redraws every copy', async (t) => {
  const f = fixture({ judge: true });
  t.after(f.close);
  const owners = app.allowedUsers;
  app.allowedUsers = ['ou_owner', 'ou_second'];
  t.after(() => {
    app.allowedUsers = owners;
  });
  const { delivery: d } = await invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: '正文', mentions: [] });
  await judge(f, d);
  await f.flush();
  assert.deepEqual(
    f.sends.map((x) => x.chatId),
    ['ou_owner', 'ou_second'],
  );
  assert.deepEqual(f.replies, []);
  f.advance(5000);
  assert.deepEqual(f.messages.click(app, click(d, 'correct', undefined, 'om_dm_2')), toast('已记下'));
  await f.flush();
  assert.equal(f.judgments.get(d.id)?.correctedAt, now + 5000);
  assert.deepEqual(
    f.updates.map((u) => [u.messageId, json(u.card).includes('已记下：这条该先问你')]),
    [
      ['om_dm_1', true],
      ['om_dm_2', true],
    ],
  );
  f.advance(5000);
  f.messages.click(app, click(d, 'correct', undefined, 'om_dm_1'));
  await f.flush();
  assert.equal(f.judgments.get(d.id)?.correctedAt, now + 5000);
  assert.equal(current(f, d).state, 'delivered');
  assert.equal(sendCalls(f).length, 1);
});
test('a record card that reaches no owner goes nowhere else, and the message that went out stays sent, is not sent again and is still told to the agent', async (t) => {
  const f = fixture({ judge: true });
  t.after(f.close);
  f.store.data.bindings.push(binding('dm', 'p2p'));
  const { delivery: d } = await invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: '正文', mentions: [] });
  f.refused.oc_dm = Error('Bot has NO availability to this user.');
  await judge(f, d);
  await f.flush();
  await f.messages.sweep();
  await f.flush();
  assert.equal(current(f, d).state, 'delivered');
  assert.equal(sendCalls(f).length, 1);
  assert.deepEqual([f.sends, f.replies], [[], []]);
  assert.equal(f.store.messages.cards.primary(f.topic.id, d.id), undefined);
  assert.equal(f.judgments.get(d.id)?.state, 'sent');
  assert.deepEqual(
    f.held.map((h) => h.text),
    ['[Bridge] 你起草发到「产品讨论」的消息：助手判断后直接发出了'],
  );
});
test('a judgment to ask puts the confirm card in the direct chat with the reason of the judgment, and nothing is sent', async (t) => {
  const f = fixture({ judge: true });
  t.after(f.close);
  f.store.data.bindings.push(binding('dm', 'p2p'));
  const { delivery: d } = await invoke(f, 'send', { pane: 'pane', chatId: 'chat-2', text: '正文', mentions: [] });
  const answer = await judge(f, d, { send: false, reason: '需求群里所有者常改' });
  assert.deepEqual([answer.status, answer.body], [200, { state: 'awaiting' }]);
  assert.equal(f.sends.length, 1);
  assert.equal(f.sends[0].chatId, 'oc_dm');
  assert.ok(json(f.sends[0].card).includes('助手：需求群里所有者常改'));
  assert.deepEqual([f.replies, sendCalls(f)], [[], []]);
  assert.equal(f.judgments.get(d.id)?.state, 'asked');
  assert.deepEqual(f.messages.click(app, clickSend(f, d, undefined, 'om_dm_1')), toast('正在发送'));
  await f.flush();
  assert.equal(current(f, d).state, 'delivered');
});
test('a dry-run judgment is only recorded: the confirm card shows it either way, and nothing is sent', async (t) => {
  const f = fixture({ judge: true });
  t.after(f.close);
  f.store.data.bindings.push(binding('dm', 'p2p'));
  const first = await draftOfSend(f),
    second = await draftOfSend(f);
  await judge(f, first, { dryRun: true });
  await judge(f, second, { send: false, dryRun: true, reason: '拿不准' });
  assert.ok(json(f.sends[0].card).includes(`助手判断（试运行）：可以直接发 · ${reason}`));
  assert.ok(json(f.sends[1].card).includes('助手判断（试运行）：要问你 · 拿不准'));
  assert.deepEqual([f.replies, sendCalls(f)], [[], []]);
  assert.equal(current(f, first).state, 'awaiting');
  assert.deepEqual(f.judgments.get(first.id)?.judgment, { send: true, reason, dryRun: true, at: now });
  const [entry] = f.api.history().drafts.filter((x: any) => x.id === first.id);
  assert.deepEqual(entry.judgment, { send: true, reason, dryRun: true, at: now });
  assert.equal(entry.decidedBy, null);
});
test('a draft that nobody judged in time goes to the owner without a judgment line, and a late judgment is refused', async (t) => {
  const f = fixture({ judge: true });
  t.after(f.close);
  f.store.data.bindings.push(binding('dm', 'p2p'));
  const d = await draftOfSend(f);
  f.advance(299000);
  await f.messages.sweep();
  assert.deepEqual(f.sends, []);
  f.advance(1000);
  assert.deepEqual(f.api.judging(), { drafts: [] });
  const late = await judge(f, d);
  assert.deepEqual([late.status, late.body], [409, { error: 'not_judging' }]);
  await f.messages.sweep();
  assert.equal(f.sends.length, 1);
  assert.equal(json(f.sends[0].card).includes('助手'), false);
  assert.equal(f.judgments.get(d.id)?.state, 'asked');
  await f.messages.sweep();
  assert.equal(f.sends.length, 1);
});
test('after a restart, drafts past the time go to the owner at once and the others keep waiting for what is left of their time', async (t) => {
  const f = fixture({ judge: true });
  t.after(f.close);
  f.store.data.bindings.push(binding('dm', 'p2p'));
  const old = await draftOfSend(f);
  f.advance(200000);
  const young = await draftOfSend(f);
  f.advance(150000);
  const restarted = new Messages(f.store.messages, f.deps);
  await restarted.sweep();
  assert.equal(f.sends.length, 1);
  assert.equal(f.judgments.get(old.id)?.state, 'asked');
  assert.equal(f.judgments.get(young.id)?.state, 'judging');
  f.advance(150000);
  await restarted.sweep();
  assert.equal(f.sends.length, 2);
});
test('a card that cannot be posted when time ran out is tried again by the next sweep and the draft is not rejected', async (t) => {
  const f = fixture({ judge: true });
  t.after(f.close);
  f.store.data.bindings.push(binding('dm', 'p2p'));
  const d = await draftOfSend(f);
  f.advance(300000);
  f.failReply(Error('没有连接'));
  await f.messages.sweep();
  await f.messages.sweep();
  assert.equal(current(f, d).state, 'awaiting');
  assert.equal(f.store.data.logs.filter((l) => l.message.includes('确认卡片没有发出去')).length, 1);
  f.failReply(null);
  await f.messages.sweep();
  assert.equal(f.sends.length, 1);
});
test('a confirm card is posted once when a sweep runs while the judgment is still posting it', async (t) => {
  const f = fixture({ judge: true });
  t.after(f.close);
  f.store.data.bindings.push(binding('dm', 'p2p'));
  const d = await draftOfSend(f);
  const release = f.holdSends();
  const judging = judge(f, d, { send: false });
  const sweeping = f.messages.sweep();
  release();
  await Promise.all([judging, sweeping]);
  await f.flush();
  assert.equal(f.sends.length, 1);
});
test('a judgment is refused for a draft that was judged, and for one that is not known', async (t) => {
  const f = fixture({ judge: true });
  t.after(f.close);
  const d = await draftOfSend(f);
  assert.equal((await judge(f, d, { send: false })).status, 200);
  const again = await judge(f, d);
  assert.deepEqual([again.status, again.body], [409, { error: 'not_judging' }]);
  const unknown = await f.api.judge({ id: 'nope', send: true, reason, dryRun: false });
  assert.deepEqual([unknown.status, unknown.body], [404, { error: 'unknown_draft' }]);
  for (const bad of [{ send: 'yes' }, { reason: '' }, { dryRun: 1 }, { id: 5 }])
    assert.equal((await judge(f, d, bad)).status, 400);
});
test('when the direct send fails, the owner gets the pending card with the failure in the direct chat, and a retry is not judged again', async (t) => {
  const f = fixture({ judge: true });
  t.after(f.close);
  f.store.data.bindings.push(binding('dm', 'p2p'));
  const d = await draftOfSend(f);
  f.respond((method) => {
    if (method === 'ownerSend') throw Error('boom');
    return sent;
  });
  await judge(f, d);
  await f.flush();
  assert.equal(current(f, d).state, 'failed');
  assert.deepEqual(f.replies, []);
  assert.equal(f.sends.length, 1);
  assert.ok(json(f.sends[0].card).includes('发送失败'));
  assert.ok(json(f.sends[0].card).includes('"draft":"send"'));
  assert.deepEqual(f.messages.holding(), []);
  f.respond(() => sent);
  f.messages.click(app, clickSend(f, d, undefined, 'om_dm_1'));
  await f.flush();
  assert.equal(current(f, d).state, 'delivered');
  assert.equal(f.sends.length, 1);
  assert.equal(f.updates.at(-1)!.messageId, 'om_dm_1');
  const [entry] = f.api.history().drafts;
  assert.equal(entry.decidedBy, 'owner');
});
test('the agent is told how each decided draft ended, but not about its own withdrawal', async (t) => {
  const f = fixture({ judge: true });
  t.after(f.close);
  f.store.data.bindings.push(binding('dm', 'p2p'));
  const direct = await draftOfSend(f),
    confirmed = await draftOfSend(f),
    edited = await draftOfSend(f),
    dropped = await draftOfSend(f),
    withdrawn = await draftOfSend(f);
  await judge(f, direct);
  for (const d of [confirmed, edited, dropped, withdrawn]) await judge(f, d, { send: false });
  f.messages.click(app, clickSend(f, confirmed, undefined, 'om_dm_1'));
  f.messages.click(app, clickSend(f, edited, '改过的正文', 'om_dm_2'));
  f.messages.click(app, click(dropped, 'drop', undefined, 'om_dm_3'));
  await invoke(f, 'withdraw', { pane: 'pane', draftId: withdrawn.id });
  await f.flush();
  const to = '「产品讨论」';
  // The drop is decided at once and the sends take a moment, so what matters is which notices there are.
  assert.deepEqual(
    f.held.map((h) => h.text).sort(),
    [
      `[Bridge] 你起草发到${to}的消息：助手判断后直接发出了`,
      `[Bridge] 你起草发到${to}的消息：所有者确认后发出了`,
      `[Bridge] 你起草发到${to}的消息：所有者改过后发出了`,
      `[Bridge] 你起草发到${to}的消息：所有者没有发`,
    ].sort(),
  );
  assert.deepEqual(new Set(f.held.map((h) => h.topic)), new Set(['t']));
  // Each outcome is an input of its own, under an id that says how the draft ended and which one it was.
  assert.equal(new Set(f.held.map((h) => h.key)).size, 4);
  assert.deepEqual(f.held.map((h) => h.key.split(':')[0]).sort(), [
    'draft-confirmed',
    'draft-dropped',
    'draft-edited',
    'draft-judge',
  ]);
  assert.ok(f.held.every((h) => /^draft-[a-z]+:.+/.test(h.key)));
});
test('a failed send is told to the agent with its reason', async (t) => {
  const f = fixture({ judge: true });
  t.after(f.close);
  const d = await draftOfSend(f);
  await judge(f, d, { send: false });
  f.respond(() => {
    throw Error('boom');
  });
  f.messages.click(app, clickSend(f, d, undefined, 'om_dm_1'));
  await f.flush();
  assert.equal(f.held.length, 1);
  assert.equal(f.held[0].text, '[Bridge] 你起草发到「产品讨论」的消息：发送失败：boom，等所有者处理');
});

// ---- the history of drafts

test('the history tells each draft: its outcome, who decided, the judgment and the correction, newest first, narrowed by chat and limit', async (t) => {
  const f = fixture({ judge: true });
  t.after(f.close);
  f.store.data.bindings.push(binding('dm', 'p2p'));
  const make = async (text: string, chatId = 'chat-2') => {
    f.advance(1000);
    const d = (await invoke(f, 'send', { pane: 'pane', chatId, text, mentions: [] })).delivery;
    return d;
  };
  f.respond((method, params) =>
    method === 'ownerChat' ? { chatId: params.chatId, chatName: '群 ' + params.chatId, chatType: 'group' } : sent,
  );
  const plain = await make('原样发'),
    edited = await make('草稿', 'chat-9'),
    rejected = await make('不发'),
    withdrawn = await make('撤回'),
    waiting = await make('还在等'),
    direct = await make('直接发'),
    failed = await make('会失败');
  for (const d of [plain, edited, rejected, withdrawn]) await judge(f, d, { send: false });
  await judge(f, waiting, { send: false, dryRun: true });
  await judge(f, direct);
  f.messages.click(app, clickSend(f, plain, undefined, 'om_dm_1'));
  f.messages.click(app, clickSend(f, edited, '改过', 'om_dm_2'));
  f.messages.click(app, click(rejected, 'drop', undefined, 'om_dm_3'));
  await invoke(f, 'withdraw', { pane: 'pane', draftId: withdrawn.id });
  await f.flush();
  f.messages.click(app, click(direct, 'correct', undefined, 'om_dm_6'));
  await judge(f, failed, { send: false });
  f.respond((method) => {
    if (method === 'ownerChat') return { chatId: 'chat-2', chatName: '群 chat-2', chatType: 'group' };
    throw Error('boom');
  });
  f.messages.click(app, clickSend(f, failed, undefined, 'om_dm_7'));
  await f.flush();

  const { drafts } = f.api.history();
  const byText = Object.fromEntries(drafts.map((x: any) => [x.text, x]));
  assert.deepEqual(
    Object.entries(byText).map(([text, x]: [string, any]) => [text, x.outcome, x.decidedBy]),
    [
      ['会失败', 'failed', 'owner'],
      ['直接发', 'sent', 'judge'],
      ['还在等', 'awaiting', null],
      ['撤回', 'withdrawn', 'owner'],
      ['不发', 'rejected', 'owner'],
      ['草稿', 'edited', 'owner'],
      ['原样发', 'sent', 'owner'],
    ],
  );
  assert.equal(byText['草稿'].sentText, '改过');
  assert.equal('sentText' in byText['原样发'], false);
  assert.deepEqual(byText['直接发'].judgment, { send: true, reason, dryRun: false, at: now + 7000 });
  assert.equal(typeof byText['直接发'].correction.at, 'number');
  assert.equal(byText['原样发'].correction, null);
  assert.deepEqual(byText['原样发'].topic, { id: 't', title: '话题' });
  assert.deepEqual(byText['草稿'].chat, { id: 'chat-9', name: '群 chat-9', type: 'group' });
  assert.equal(byText['原样发'].createdAt, now + 1000);
  assert.equal(typeof byText['原样发'].decidedAt, 'number');
  assert.equal(byText['还在等'].decidedAt, null);
  assert.deepEqual(
    f.api.history('chat-9').drafts.map((x: any) => x.text),
    ['草稿'],
  );
  assert.equal(f.api.history(undefined, '2').drafts.length, 2);
  assert.equal(f.api.history(undefined, '9999').drafts.length, 7);
});
test('the history shows a draft of a task that was dropped, and one from before the judgment as decided by the owner', async (t) => {
  const f = fixture();
  t.after(f.close);
  const a = await draftOfSend(f);
  await draftOfSend(f);
  f.messages.click(app, clickSend(f, a, undefined, 'om_dm_1'));
  await f.flush();
  f.tasks.end(f.store.links.idFor(f.topic.id)!, 'dropped', '不做了');
  await f.flush();
  assert.deepEqual(
    f.api.history().drafts.map((x: any) => [x.outcome, x.decidedBy, x.judgment]),
    [
      ['dropped', 'owner', null],
      ['sent', 'owner', null],
    ],
  );
});
test('the waiting list has the oldest draft first with what the judge needs to read, and not a draft that is no longer held', async (t) => {
  const f = fixture({ judge: true });
  t.after(f.close);
  await invoke(f, 'attach', { pane: 'pane', messageId: 'message-1' });
  const reply = (await invoke(f, 'reply', { pane: 'pane', messageId: 'message-1', text: '收到', mentions: [] }))
    .delivery;
  f.advance(1000);
  const other = await draftOfSend(f);
  assert.deepEqual(f.api.judging().drafts, [
    {
      id: reply.id,
      createdAt: now,
      topic: { id: 't', title: '话题' },
      chat: { id: 'chat-1', name: '示例小组', type: 'group' },
      replyTo: { messageId: 'message-1', text: '原消息' },
      thread: false,
      text: '收到',
      mentions: [],
      attachments: [],
    },
    {
      id: other.id,
      createdAt: now + 1000,
      topic: { id: 't', title: '话题' },
      chat: { id: 'chat-2', name: '产品讨论', type: 'group' },
      thread: false,
      text: '正文',
      mentions: [],
      attachments: [],
    },
  ]);
  await judge(f, reply, { send: false });
  assert.deepEqual(
    f.api.judging().drafts.map((x) => x.id),
    [other.id],
  );
});
test('the judgment is read from BRIDGE_DRAFT_JUDGE and BRIDGE_DRAFT_JUDGE_TIMEOUT_S: off unless on, five minutes unless said, anything else refused', () => {
  assert.equal(judgeFrom({}), undefined);
  assert.equal(judgeFrom({ BRIDGE_DRAFT_JUDGE: 'off' }), undefined);
  assert.deepEqual(judgeFrom({ BRIDGE_DRAFT_JUDGE: 'on' }), { timeoutMs: 300000 });
  assert.deepEqual(judgeFrom({ BRIDGE_DRAFT_JUDGE: 'on', BRIDGE_DRAFT_JUDGE_TIMEOUT_S: '90' }), { timeoutMs: 90000 });
  assert.equal(judgeFrom({ BRIDGE_DRAFT_JUDGE_TIMEOUT_S: 'abc' }), undefined);
  assert.throws(() => judgeFrom({ BRIDGE_DRAFT_JUDGE: 'yes' }), /BRIDGE_DRAFT_JUDGE/);
  for (const bad of ['abc', '0', '-5', '1.5'])
    assert.throws(() => judgeFrom({ BRIDGE_DRAFT_JUDGE: 'on', BRIDGE_DRAFT_JUDGE_TIMEOUT_S: bad }), /TIMEOUT_S/);
});

test('card destinations follow the app, replacement and physical removal of one holder', async (t) => {
  const f = fixture();
  t.after(f.close);
  const d = await draftOfSend(f);
  const cards = f.store.messages.cards;
  const { id, appId } = f.topic;
  cards.recordDelivery(id, d.id, ['primary', 'copy']);
  assert.equal(cards.draftTopic('another', ['copy']), undefined);
  assert.equal(cards.draftTopic(appId, ['copy']), id);
  cards.recordDelivery(id, d.id, ['new']);
  assert.equal(cards.draftTopic(appId, ['copy', 'primary']), undefined);
  assert.equal(cards.draftTopic(appId, ['new']), id);
  const other = later(f);
  f.topic.going = true;
  assert.equal(cards.draftTopic(appId, ['new']), undefined);
  f.store.topics.forgetTopic(id);
  f.store.data.topics = [other];
  cards.recordDelivery(id, d.id, ['late']);
  f.store.save();
  assert.deepEqual(new Store(f.dir).data.messageCards, []);
  assert.equal(f.store.links.idFor(other.id), d.task);
});

// ---- what is read of the tasks

test('the drafts that wait for the owner, those that wait for the judgment and an unknown draft are found without reading any task whole, and the history reads only the journal of a task with drafts, once', async (t) => {
  const f = fixture({ judge: true });
  t.after(f.close);
  f.store.data.bindings.push(binding('dm', 'p2p'));
  const waiting = await draftOfSend(f);
  f.advance(1000);
  const dropped = await draftOfSend(f);
  f.advance(1000);
  const judged = await draftOfSend(f);
  for (const d of [waiting, dropped]) await judge(f, d, { send: false });
  f.messages.click(app, click(dropped, 'drop', undefined, 'om_dm_2'));
  await f.flush();
  // The task of another topic, which has replies and no draft.
  const other = f.tasks.create('另一件事');
  f.store.data.topics.push({ ...f.topic, id: 'other' });
  f.store.links.link('other', other.id);

  const read = wholeReads(f.tasks);
  assert.deepEqual(
    (await f.messages.waitingDrafts()).items.map((x) => x.draftId),
    [waiting.id],
  );
  assert.deepEqual(
    f.api.judging().drafts.map((x) => x.id),
    [judged.id],
  );
  assert.equal((await judge(f, { ...waiting, id: 'nope' })).status, 404);
  assert.deepEqual(read, []);
  assert.deepEqual(
    f.api.history().drafts.map((x) => x.outcome),
    ['awaiting', 'rejected', 'awaiting'],
  );
  assert.deepEqual(read, [waiting.task]);
});

test('drafting a reply, showing its card and every click on it read no task whole', async (t) => {
  const f = fixture({ judge: true });
  t.after(f.close);
  f.store.data.bindings.push(binding('dm', 'p2p'));
  const read = wholeReads(f.tasks);
  await invoke(f, 'attach', { pane: 'pane', messageId: 'message-1' });
  const drafted = async () =>
    (await invoke(f, 'reply', { pane: 'pane', messageId: 'message-1', text: '收到', mentions: [] })).delivery;
  const asked = await drafted(),
    dropped = await drafted(),
    direct = await drafted();
  for (const d of [asked, dropped]) await judge(f, d, { send: false });
  await judge(f, direct);
  await f.flush();
  assert.equal(f.sends.length, 3);
  // The card of a draft that the owner decides names the message that it answers; the record of one that went out already does not.
  const quotes = (card: object) => json(card).includes('引用 赵六');
  assert.deepEqual(
    f.sends.map((x) => quotes(x.card)),
    [true, true, false],
  );

  const press = async (...[d, action, text, card]: Parameters<typeof click>) => {
    const evt = click(d, action, text, card);
    // The version comes from the card itself: asking Bridge for it here would read the task.
    const shown = [...f.sends, ...f.updates].map((x) => json(x.card)).filter((x) => x.includes(d.id));
    const version = shown.at(-1)!.match(/"version":"(\w+)"/)?.[1];
    evt.action.value = { ...(evt.action.value as object), version };
    f.messages.click(app, evt);
    await f.flush();
  };
  await press(asked, 'edit', undefined, 'om_dm_1');
  await press(asked, 'cancel', undefined, 'om_dm_1');
  await press(asked, 'edit', undefined, 'om_dm_1');
  await press(asked, 'send', '收到，今天改', 'om_dm_1');
  await press(dropped, 'drop', undefined, 'om_dm_2');
  await press(direct, 'correct', undefined, 'om_dm_3');
  // A card is redrawn for each click, and once more for how a sending ends.
  assert.deepEqual(
    f.updates.map((u) => u.messageId),
    ['om_dm_1', 'om_dm_1', 'om_dm_1', 'om_dm_1', 'om_dm_2', 'om_dm_3'],
  );
  assert.deepEqual(
    f.updates.map((u) => quotes(u.card)),
    [true, true, true, true, true, false],
  );
  assert.deepEqual(
    f.held.map((h) => h.key).sort(),
    [`draft-dropped:${dropped.id}`, `draft-edited:${asked.id}`, `draft-judge:${direct.id}`].sort(),
  );
  assert.deepEqual(read, []);
  assert.deepEqual(
    [asked, dropped, direct].map((d) => current(f, d).state),
    ['delivered', 'rejected', 'delivered'],
  );
});

test('a sweep that hands a draft to the owner once its time for the judgment is up reads no task whole', async (t) => {
  const f = fixture({ judge: true });
  t.after(f.close);
  f.store.data.bindings.push(binding('dm', 'p2p'));
  await invoke(f, 'attach', { pane: 'pane', messageId: 'message-1' });
  await invoke(f, 'reply', { pane: 'pane', messageId: 'message-1', text: '收到', mentions: [] });
  f.advance(300000);
  const read = wholeReads(f.tasks);
  await f.messages.sweep();
  assert.equal(f.sends.length, 1);
  assert.deepEqual(read, []);
});

test('the start reads no task whole when no card has to move', async (t) => {
  const f = fixture();
  t.after(f.close);
  f.store.data.bindings.push(binding('dm', 'p2p'));
  await draftOfSend(f);
  const read = wholeReads(f.tasks);
  await f.messages.moveCards(app);
  assert.equal(f.sends.length, 1);
  assert.deepEqual(read, []);
});

test('a draft that the owner decides while the card before it moves keeps its card where it is', async (t) => {
  const f = fixture();
  t.after(f.close);
  f.store.data.bindings.push(binding('dm', 'p2p'));
  const first = await draftOfSend(f),
    second = await draftOfSend(f);
  inThread(f, first, 'om_card_1');
  inThread(f, second, 'om_card_2');
  const release = f.holdSends();
  const moving = f.messages.moveCards(app);
  f.messages.click(app, click(second, 'drop', undefined, 'om_card_2'));
  await f.flush();
  release();
  await moving;
  assert.equal(f.store.messages.cards.primary(f.topic.id, first.id), 'om_dm_3');
  assert.equal(f.store.messages.cards.primary(f.topic.id, second.id), 'om_card_2');
});

// ---- decided on the web page

// The texts of a card, one line each.
const linesOf = (card: object): string[] => {
  const found: string[] = [];
  const walk = (x: any) => {
    if (!x || typeof x !== 'object') return;
    if (typeof x.content === 'string') found.push(x.content);
    for (const v of Object.values(x)) walk(v);
  };
  walk(card);
  return found;
};
const sendsOf = (f: ReturnType<typeof fixture>) =>
  f.calls.filter((c) => c.method === 'ownerSend' || c.method === 'ownerReply');
const listed = async (f: ReturnType<typeof fixture>) => {
  const { items, unread } = await f.messages.waitingDrafts();
  assert.deepEqual(unread, []);
  return items.map((x) => x.draftId);
};
const settledCode = { code: 'settled' };
// Holds the next send in the owner channel until the returned function lets it end.
function holdSend(f: ReturnType<typeof fixture>) {
  const answer = Promise.withResolvers<Sent>();
  f.respond((method) => (method === 'ownerSend' ? answer.promise : chat));
  return () => answer.resolve(sent);
}

test('a draft that waits for the owner is listed whole: where it goes, its text uncut, the message it answers, its attachments, why it failed and whether its text can still change', async (t) => {
  const f = fixture();
  t.after(f.close);
  await invoke(f, 'attach', { messageId: 'message-1' });
  const text = '正文'.repeat(100);
  const { delivery: d } = await invoke(f, 'reply', { messageId: 'message-1', text, mentions: [], attachments: files });
  const whole = {
    kind: 'draft',
    topic: f.store.messages.routes()[0],
    draftId: d.id,
    version: versionNow(f, d),
    to: { chatId: 'chat-1', name: '示例小组', direct: false },
    text,
    replyTo: { sender: '赵六', text: '原消息', at: message.at },
    notes: ['回复会 @ 赵六'],
    attachments: [
      { kind: 'image', name: '截图.png', size: png.length },
      { kind: 'file', name: '季度报告.pdf', size: pdf.length },
    ],
    editable: true,
    since: now,
  };
  assert.deepEqual((await f.messages.waitingDrafts()).items, [whole]);
  f.respond((method) => {
    if (method === 'ownerReply') return sent;
    throw Object.assign(Error('图片太大'), { code: 'channel_refused' });
  });
  const failure = '发送失败：正文已发出，图片 截图.png 没有发出去：所有者通道拒绝了这次发送：图片太大';
  await assert.rejects(f.messages.decide(d.id, { action: 'send', version: versionNow(f, d) }), {
    code: 'failed',
    message: failure,
  });
  // What is left are the attachments, which mention nobody.
  const { notes: _, ...left } = whole;
  assert.deepEqual((await f.messages.waitingDrafts()).items, [
    { ...left, version: versionNow(f, d), failure, editable: false },
  ]);
});
test('a draft is listed with the rest of what its card tells the owner, in the words of the card: that it goes into a thread, what every message starts with, the role on the docs, and what the judge made of it', async (t) => {
  const f = fixture({ judge: true, prefix: true });
  t.after(f.close);
  f.respond((method) => (method === 'ownerMessage' ? { ...message, inThread: true } : sent));
  await invoke(f, 'attach', { messageId: 'message-1' });
  const { delivery: d } = await invoke(f, 'reply', { messageId: 'message-1', text: linked, docAccess: 'edit' });
  await f.messages.judge(d.id, { send: true, reason: '只是报个进度', dryRun: true });
  const [item] = (await f.messages.waitingDrafts()).items;
  const { thread, prefix, docAccess, judgment } = item;
  assert.deepEqual(
    { thread, prefix, docAccess, judgment },
    {
      thread: true,
      prefix: '【Agent 消息】',
      docAccess: 'edit',
      judgment: '助手判断（试运行）：可以直接发 · 只是报个进度',
    },
  );
  const lines = linesOf(f.sends.at(-1)!.card);
  assert.ok(lines.includes(judgment!) && lines.includes(prefix + linked));
});
test('a draft whose text went out says for good whether it went out behind the prefix, on its card and in the list, also once the switch has changed', async (t) => {
  for (const before of [true, false]) {
    const f = fixture({ prefix: before });
    t.after(f.close);
    const { delivery: d } = await invoke(f, 'send', { chatId: 'chat-2', text: '正文', attachments: files });
    const said = before ? '【Agent 消息】' : undefined;
    const failSend = async () => {
      await assert.rejects(f.messages.decide(d.id, { action: 'send', version: versionNow(f, d) }), { code: 'failed' });
      await f.flush();
      const [{ prefix }] = (await f.messages.waitingDrafts()).items;
      assert.equal(prefix, said);
      assert.equal(json(f.updates.at(-1)!.card).includes('【Agent 消息】'), before);
    };
    f.respond((method) => {
      if (method === 'ownerSend') return sent;
      throw Error('图片太大');
    });
    await failSend();
    f.prefixOn = !before;
    await failSend();
  }
});
// ---- sends without a result

const lostSends: [string, Error, string][] = [
  ['the channel does not answer', coded('channel_unreachable', 'example-channel 没有响应'), '所有者通道没有响应'],
  ['the channel gives no reason', coded('channel_unreachable', ''), '所有者通道没有响应'],
  [
    'the channel says why it does not know',
    coded('channel_unreachable', 'LIMITED：发得太快了'),
    '所有者通道出错：LIMITED：发得太快了',
  ],
  ['the client does not answer in time', Object.assign(Error('x'), { timedOut: true }), '所有者通道没有响应'],
  ['the client goes', coded('disconnected', '连接已断开'), 'machine-b 的 Bridge 客户端在回答之前断开了'],
];
const [[, noAnswer]] = lostSends;
const offline = coded('client_offline', 'offline');
const refusal = coded('channel_refused', '内容不合适');
// What the agent is told of a draft to the chat 产品讨论.
const told = (words: string) => `[Bridge] 你起草发到「产品讨论」的消息：${words}`;
// Lets each send to the owner channel end as the method says: with an answer, or with the error that failing gives it.
const answerSends = (f: ReturnType<typeof fixture>, failing: Record<string, Error> = {}) =>
  f.respond((method) => {
    if (failing[method]) throw failing[method];
    if (method === 'ownerChat') return chat;
    return method === 'ownerImage' || method === 'ownerFile' ? { messageId: method } : sent;
  });
const failureOf = async (f: ReturnType<typeof fixture>, d: Delivery) => {
  const { items } = await f.messages.waitingDrafts();
  return items.find((item) => item.draftId === d.id)!.failure;
};
// Sends d on the web page, which fails, and resolves to why, which its card, the list and the answer of the web page all say.
const failSend = async (f: ReturnType<typeof fixture>, d: Delivery, text?: string) => {
  const version = versionNow(f, d);
  const e = await f.messages.decide(d.id, { action: 'send', version, ...(text !== undefined && { text }) }).then(
    () => assert.fail('the send went through'),
    (e: Error & { code: string }) => e,
  );
  assert.equal(e.code, 'failed');
  await f.flush();
  assert.equal(await failureOf(f, d), e.message);
  assert.ok(linesOf(f.updates.at(-1)!.card).includes(e.message), 'the card says the same');
  return e.message;
};
// Ends d without sending it, and resolves to what its card says of that and to what its agent is told.
const dropIt = async (f: ReturnType<typeof fixture>, d: Delivery, where: 'web' | 'card') => {
  if (where === 'web') await f.messages.decide(d.id, { action: 'drop' });
  else f.messages.click(app, click(d, 'drop'));
  await f.flush();
  return { card: linesOf(f.updates.at(-1)!.card).at(-1), agent: f.held.at(-1)!.text };
};
const withFiles = async (f: ReturnType<typeof fixture>, more: object = {}) =>
  (await invoke(f, 'send', { chatId: 'chat-2', text: '正文', attachments: files, ...more })).delivery;

test('a draft whose send got no result says for good that it may have gone out, and never that it was not sent: on the web page, on its card and to its agent, wherever the owner ends it, also after a restart', async (t) => {
  for (const [name, error, reason] of lostSends)
    for (const where of ['web', 'card'] as const)
      for (const restart of [false, true])
        await t.test(`${name}, ended on the ${where}${restart ? ' after a restart' : ''}`, async (t) => {
          const f = fixture({ judge: true, forMember: true });
          t.after(f.close);
          const d = await draftOfSend(f);
          answerSends(f, { ownerSend: error });
          const failure = `${noResult}：${reason}。${again}`;
          assert.equal(await failSend(f, d), failure);
          assert.equal(f.held.at(-1)!.text, told(`${noResult}：${reason}，等所有者处理`));
          if (restart) await f.restart();
          assert.equal(await failureOf(f, d), failure);
          assert.deepEqual(await dropIt(f, d, where), {
            card: `${where === 'web' ? '已在网页上取消发送' : '已取消发送'}，${noResult}`,
            agent: told(`所有者没有再发，${noResult}`),
          });
        });
});
test('an attachment whose send got no result is said to have gone out perhaps, next to what did go out and what did not, also once the draft is ended and after a restart', async (t) => {
  const f = fixture({ judge: true, forMember: true });
  t.after(f.close);
  const first = await withFiles(f);
  answerSends(f, { ownerImage: noAnswer });
  assert.equal(await failSend(f, first), `正文已发出，图片 截图.png ${noResult}：所有者通道没有响应。重发不会重复`);
  assert.equal(f.held.at(-1)!.text, told(`正文已发出，图片 截图.png ${noResult}：所有者通道没有响应，等所有者处理`));
  await f.restart();
  assert.deepEqual(await dropIt(f, first, 'web'), {
    card: `已发出正文；图片 截图.png ${noResult}；其余已在网页上取消发送`,
    agent: told(`已发出正文；图片 截图.png ${noResult}；其余所有者没有发`),
  });

  answerSends(f);
  const second = await withFiles(f);
  answerSends(f, { ownerFile: noAnswer });
  assert.equal(
    await failSend(f, second),
    `正文和前 1 个附件已发出，文件 季度报告.pdf ${noResult}：所有者通道没有响应。重发可能会多发一个`,
  );
  // Nothing is left that surely did not go out.
  assert.deepEqual(await dropIt(f, second, 'card'), {
    card: `已发出正文和 1 个附件；文件 季度报告.pdf ${noResult}；已取消发送`,
    agent: told(`已发出正文和 1 个附件；文件 季度报告.pdf ${noResult}；所有者没有再发`),
  });
});
test('a later try that does not go out settles no send without a result before it, whatever is sent and whyever it fails: both are said, also once the owner ends the draft', async (t) => {
  // What went out before each of the messages of a draft, and what sending it again does.
  const cases: [string, string, string, string, string][] = [
    ['ownerSend', '', again, '', '所有者没有再发'],
    ['ownerImage', '正文已发出，图片 截图.png ', '重发不会重复', '已发出正文；图片 截图.png ', '其余所有者没有发'],
    [
      'ownerFile',
      '正文和前 1 个附件已发出，文件 季度报告.pdf ',
      '重发可能会多发一个',
      '已发出正文和 1 个附件；文件 季度报告.pdf ',
      '所有者没有再发',
    ],
  ];
  // The channel answers with an error for much that has nothing to do with the message, such as a login that ran out.
  const laterTries: [string, Error | null, string][] = [
    ['the channel refuses it', refusal, '所有者通道拒绝了这次发送：内容不合适'],
    ['the client is offline', offline, 'machine-b 的 Bridge 客户端不在线'],
    ['no machine has the channel', null, '没有在线的机器提供所有者通道'],
  ];
  for (const [method, before, hint, out, rest] of cases)
    for (const [name, error, reason] of laterTries)
      await t.test(`${method}: ${name}`, async (t) => {
        const f = fixture({ judge: true, forMember: true });
        t.after(f.close);
        const d = await withFiles(f);
        answerSends(f, { [method]: noAnswer });
        await failSend(f, d);
        if (error) answerSends(f, { [method]: error });
        else f.setOwner(null);
        // Trying once more changes nothing about it either.
        for (let i = 0; i < 2; i++)
          assert.equal(await failSend(f, d), `${before}${noResult}；这次没有发出去：${reason}。${hint}`);
        await f.restart();
        const { card, agent } = await dropIt(f, d, 'web');
        assert.ok(card!.includes(noResult), card);
        const ended = before ? `${out}${noResult}；${rest}` : `${rest}，${noResult}`;
        assert.equal(agent, told(ended));
      });
});
test('a send without a result is settled once the message goes out after all, and what fails after it is told as it ended', async (t) => {
  const f = fixture({ judge: true, forMember: true });
  t.after(f.close);
  const d = await withFiles(f);
  answerSends(f, { ownerSend: noAnswer });
  await failSend(f, d);
  answerSends(f, { ownerImage: refusal });
  const refused = '图片 截图.png 没有发出去：所有者通道拒绝了这次发送：内容不合适';
  assert.equal(await failSend(f, d), `发送失败：正文已发出，${refused}`);
  answerSends(f);
  await f.messages.decide(d.id, { action: 'send', version: versionNow(f, d) });
  assert.equal(current(f, d).state, 'delivered');
});
test('an attachment whose send the channel could not tell the end of is said with the reason that it gave, also after a restart', async (t) => {
  const f = fixture({ judge: true, forMember: true });
  t.after(f.close);
  const d = await withFiles(f);
  answerSends(f, { ownerImage: coded('channel_unreachable', 'LOGIN_EXPIRED：登录已过期') });
  const failure = `正文已发出，图片 截图.png ${noResult}：所有者通道出错：LOGIN_EXPIRED：登录已过期`;
  assert.equal(await failSend(f, d), `${failure}。重发不会重复`);
  assert.equal(f.held.at(-1)!.text, told(`${failure}，等所有者处理`));
  await f.restart();
  assert.equal(await failureOf(f, d), `${failure}。重发不会重复`);
});
test('what the channel says of a send that failed is shown without credentials and only so long that the rest is still read, whether it refused the send or does not know', async (t) => {
  for (const code of ['channel_refused', 'channel_unreachable']) {
    const f = fixture();
    t.after(f.close);
    const d = await draftOfSend(f);
    const said = `UPSTREAM：https://ana:geheim1@example.com token=geheim2 ana@example.com ${'长'.repeat(20000)}`;
    answerSends(f, { ownerSend: coded(code, said) });
    await assert.rejects(f.messages.decide(d.id, { action: 'send', version: versionNow(f, d) }), { code: 'failed' });
    await f.flush();
    const failure = (await failureOf(f, d))!;
    for (const text of [failure, json(f.updates.at(-1)!.card)]) {
      assert.match(text, /UPSTREAM：/, code);
      assert.doesNotMatch(text, /geheim/, code);
    }
    assert.ok(failure.length < 700, `${code}：${failure.length}`);
    if (code === 'channel_unreachable') assert.ok(failure.startsWith(noResult) && failure.endsWith(again));
    // Feishu refuses a card of a bot that holds an address.
    assert.doesNotMatch(json(f.updates.at(-1)!.card), /ana@example\.com/, code);
  }
});
test('a refusal is still one after a restart, whatever its explanation ends with', async (t) => {
  const f = fixture();
  t.after(f.close);
  for (const [method, before] of [
    ['ownerSend', ''],
    ['ownerImage', '正文已发出，图片 截图.png 没有发出去：'],
  ])
    for (const words of ['所有者通道没有响应', '连接已断开']) {
      answerSends(f);
      const d = await withFiles(f);
      answerSends(f, { [method]: coded('channel_refused', `REFUSED：${words}`) });
      const failure = `发送失败：${before}所有者通道拒绝了这次发送：REFUSED：${words}`;
      assert.equal(await failSend(f, d), failure);
      await f.restart();
      assert.equal(await failureOf(f, d), failure);
    }
});
test('the agent hears of a send without a result also after one that surely failed', async (t) => {
  const f = fixture({ judge: true, forMember: true });
  t.after(f.close);
  const d = await draftOfSend(f);
  const said = [];
  for (const error of [offline, noAnswer]) {
    answerSends(f, { ownerSend: error });
    await failSend(f, d);
    said.push(f.held.at(-1));
  }
  assert.deepEqual(
    said.map((h) => h!.text),
    [
      told('发送失败：machine-b 的 Bridge 客户端不在线，等所有者处理'),
      told(`${noResult}：所有者通道没有响应，等所有者处理`),
    ],
  );
  // A session takes one input under an id.
  assert.notEqual(said[0]!.key, said[1]!.key);
});
test('a draft of which a part went out says so also when the next try finds no machine for the rest', async (t) => {
  const f = fixture();
  t.after(f.close);
  const d = await withFiles(f, { text: linked, docAccess: 'view' });
  answerSends(f, { ownerFile: refusal });
  await failSend(f, d);
  f.setOwner(null);
  const noMachine = '没有在线的机器提供所有者通道';
  assert.equal(await failSend(f, d), `发送失败：正文和前 1 个附件已发出，其余没有发出去：${noMachine}`);
  // Only the access to the docs is left.
  f.setOwner(ownerMachine);
  f.respond((method) => (method === 'ownerDocAccess' ? new Promise(() => {}) : { messageId: 'x' }));
  void f.messages.decide(d.id, { action: 'send', version: versionNow(f, d) });
  await f.flush();
  await f.restart();
  f.setOwner(null);
  assert.equal(await failSend(f, d), `正文和附件已发出，这次没有做完：${noMachine}`);
});
test('a changed text does not settle the send of the one before it: when it is refused, the earlier one may still have gone out', async (t) => {
  const f = fixture({ judge: true, forMember: true });
  t.after(f.close);
  const d = await draftOfSend(f);
  answerSends(f, { ownerSend: noAnswer });
  await failSend(f, d);
  answerSends(f, { ownerSend: refusal });
  assert.equal(
    await failSend(f, d, '改过的正文'),
    `${noResult}；这次没有发出去：所有者通道拒绝了这次发送：内容不合适。再发可能会多发一条`,
  );
  answerSends(f, { ownerSend: noAnswer });
  assert.equal(await failSend(f, d), `${noResult}：所有者通道没有响应。再发可能会多发一条`);
  await f.restart();
  assert.deepEqual(await dropIt(f, d, 'web'), {
    card: '已在网页上取消发送，' + noResult,
    agent: told('所有者没有再发，' + noResult),
  });
});
test('a send that a stop of Bridge cut says that it may have gone out, wherever it was cut, and what went out before it', async (t) => {
  const f = fixture({ judge: true, forMember: true });
  t.after(f.close);
  // What the draft says after a stop while the owner channel works on method.
  const cutAt = async (d: Delivery, method: string) => {
    f.respond((called) => (called === method ? new Promise(() => {}) : sent));
    void f.messages.decide(d.id, { action: 'send', version: versionNow(f, d) });
    await f.flush();
    await f.restart();
    assert.ok(linesOf(f.updates.at(-1)!.card).includes((await failureOf(f, d))!));
    return failureOf(f, d);
  };
  const cut = '发送时 Bridge 重启了';
  answerSends(f);
  const d = await withFiles(f, { text: linked, docAccess: 'view' });
  assert.equal(await cutAt(d, 'ownerSend'), `${noResult}：${cut}。${again}`);
  answerSends(f, { ownerSend: offline });
  assert.equal(await failSend(f, d), `${noResult}；这次没有发出去：machine-b 的 Bridge 客户端不在线。${again}`);
  assert.equal(await cutAt(d, 'ownerImage'), `正文已发出，图片 截图.png ${noResult}：${cut}。重发不会重复`);
  assert.equal(
    await cutAt(d, 'ownerFile'),
    `正文和前 1 个附件已发出，文件 季度报告.pdf ${noResult}：${cut}。重发可能会多发一个`,
  );
  assert.equal(await cutAt(d, 'ownerDocAccess'), '正文和附件已发出，开放文档权限时 Bridge 重启了');
  assert.deepEqual(await dropIt(f, d, 'web'), {
    card: '已发出正文和 2 个附件，不能确定文档权限有没有开放',
    agent: told('已发出正文和 2 个附件，不能确定文档权限有没有开放'),
  });
});
test('a send without a result of the release before, which wrote it down as one that failed, may have gone out too', async (t) => {
  const f = fixture({ judge: true, forMember: true });
  t.after(f.close);
  // That release wrote down the reason alone.
  for (const [reason, method] of [
    ['所有者通道没有响应', 'ownerSend'],
    ['连接已断开', 'ownerSend'],
    ['所有者通道没有响应', 'ownerImage'],
  ]) {
    answerSends(f);
    const d = await withFiles(f);
    answerSends(f, { [method]: Error(reason) });
    await failSend(f, d);
    // Nor did it know more than one way.
    const { route, ...record } = f.outbox.progress(d.key);
    if (record.text) f.outbox.record(d.key, record);
    else f.outbox.remove([], [d.key]);
    await f.restart();
    const before = method === 'ownerImage' ? '正文已发出，图片 截图.png ' : '';
    const failure = `${before}${noResult}：${reason}。${before ? '重发不会重复' : again}`;
    assert.equal(await failureOf(f, d), failure);
    await f.restart();
    assert.equal(await failureOf(f, d), failure);
    assert.match((await dropIt(f, d, 'web')).agent, new RegExp(noResult));
  }
});
test('an agent cannot take back a draft that may have gone out, and is told so, also when Bridge stopped as the owner sent it again', async (t) => {
  const f = fixture();
  t.after(f.close);
  const d = await draftOfSend(f);
  answerSends(f, { ownerSend: noAnswer });
  await failSend(f, d);
  const refused = new RegExp('可能已经发出，不能撤回');
  await assert.rejects(invoke(f, 'withdraw', { draftId: d.id }), refused);
  // Put back to waiting, and not sent yet.
  await f.tasks.retry(d.id);
  assert.equal(current(f, d).state, 'awaiting');
  assert.match((await failureOf(f, d))!, new RegExp(noResult));
  await assert.rejects(invoke(f, 'withdraw', { draftId: d.id }), refused);
});
test('a text of the form that cannot go out does not hide on the card that an earlier send may have gone out', async (t) => {
  const f = fixture();
  t.after(f.close);
  const d = await draftOfSend(f);
  answerSends(f, { ownerSend: noAnswer });
  const failure = await failSend(f, d);
  f.messages.click(app, clickSend(f, d, '  '));
  await f.flush();
  const lines = linesOf(f.updates.at(-1)!.card);
  assert.ok(lines.includes(`${failure}\n这次没有发送：正文不能为空`));
});
test('a card that reaches Feishu only after its draft was ended on the web page says too that the send before may have gone out', async (t) => {
  const f = fixture({ judge: true });
  t.after(f.close);
  const d = await draftOfSend(f);
  f.refused.oc_dm = f.refused.ou_owner = Error('飞书拒收');
  answerSends(f, { ownerSend: noAnswer });
  await judge(f, d);
  await f.flush();
  assert.equal(current(f, d).state, 'failed');
  delete f.refused.oc_dm;
  delete f.refused.ou_owner;
  const release = f.holdSends();
  const sweeping = f.messages.sweep();
  await new Promise<void>((r) => setImmediate(r));
  await f.messages.decide(d.id, { action: 'drop' });
  await f.flush();
  release();
  await sweeping;
  await f.flush();
  assert.equal(linesOf(f.updates.at(-1)!.card).at(-1), '已在网页上取消发送，' + noResult);
});
test('a text changed by the owner that does not fit the card is refused as a draft that does not fit, on the web page and from the form of the card, and changes nothing: a draft that failed still waits to be sent again under its key', async (t) => {
  const f = fixture();
  t.after(f.close);
  const d = await draftOfSend(f);
  const drafted = current(f, d);
  const text = '长'.repeat(60000);
  const tooLong = { code: 'invalid_request', message: '正文太长，确认卡片放不下，请缩短' };
  await assert.rejects(f.messages.decide(d.id, { action: 'send', version: versionNow(f, d), text }), tooLong);
  assert.deepEqual(current(f, d), drafted);
  f.respond(() => {
    throw Error('坏了');
  });
  await assert.rejects(f.messages.decide(d.id, { action: 'send', version: versionNow(f, d) }), { code: 'failed' });
  const failed = current(f, d);
  await assert.rejects(f.messages.decide(d.id, { action: 'send', version: versionNow(f, d), text }), tooLong);
  f.messages.click(app, clickSend(f, d, text));
  await f.flush();
  assert.deepEqual(current(f, d), failed);
  assert.equal(sendsOf(f).length, 1);
  assert.ok(linesOf(f.updates.at(-1)!.card).includes('发送失败：坏了\n这次没有发送：' + tooLong.message));
});
test('a draft whose record of what went out cannot be read is missing alone, and is still the owner’s to end', async (t) => {
  const f = fixture();
  t.after(f.close);
  const { delivery: broken } = await invoke(f, 'send', { chatId: 'chat-2', text: '坏的', attachments: files });
  const whole = await draftOfSend(f);
  const evt = clickSend(f, broken, '新的');
  const version = versionNow(f, broken);
  fs.writeFileSync(path.join(f.dir, 'outbox', broken.key + '.json'), '{"text":');
  const { items, unread } = await f.messages.waitingDrafts();
  assert.deepEqual(
    items.map((x) => x.draftId),
    [whole.id],
  );
  assert.equal(unread.length, 1);
  assert.ok(unread[0].includes(broken.id));
  assert.match(json(f.messages.click(app, click(broken, 'edit'))), /"error".*发送记录读不出来/);
  await assert.rejects(f.messages.decide(broken.id, { action: 'send', version, text: '新的' }), /发送记录读不出来/);
  f.messages.click(app, evt);
  await f.flush();
  assert.equal(current(f, broken).state, 'awaiting');
  assert.deepEqual(sendsOf(f), []);
  await f.messages.decide(broken.id, { action: 'drop' });
  await f.flush();
  assert.equal(current(f, broken).state, 'rejected');
  assert.deepEqual((await f.messages.waitingDrafts()).unread, []);
});
test('发送 on the web page resolves once the message went out, and the card says that it was sent on the web page; a draft without a judgment is told to the agent as a click tells it', async (t) => {
  const f = fixture({ judge: true, forMember: true });
  t.after(f.close);
  const d = await draftOfSend(f);
  const end = holdSend(f);
  let done = false;
  const deciding = f.messages.decide(d.id, { action: 'send', version: versionNow(f, d) }).then(() => (done = true));
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(done, false);
  assert.deepEqual(await listed(f), []);
  end();
  await deciding;
  assert.equal(current(f, d).state, 'delivered');
  await f.flush();
  assert.ok(linesOf(f.updates.at(-1)!.card).some((line) => line.startsWith('已在网页上发送给 产品讨论 · ')));
  assert.deepEqual(
    f.held.map((h) => h.text),
    ['[Bridge] 你起草发到「产品讨论」的消息：所有者确认后发出了'],
  );
});
test('a text changed on the web page goes out as one changed on the card: under a new key, without the mentions whose name is gone, and never empty', async (t) => {
  const f = fixture();
  t.after(f.close);
  const mentions = [
    { id: 'u1', name: '赵六' },
    { id: 'u2', name: '孙七' },
  ];
  const text = '@赵六 @孙七 看一下';
  const { delivery: d } = await invoke(f, 'send', { chatId: 'chat-2', text, mentions });
  for (const bad of ['', ' \n ', 7, null, ['x']])
    await assert.rejects(f.messages.decide(d.id, { action: 'send', version: versionNow(f, d), text: bad }), {
      code: 'invalid_request',
    });
  for (const action of ['edit', 'constructor', undefined])
    await assert.rejects(f.messages.decide(d.id, { action }), { code: 'invalid_request' });
  assert.deepEqual([await listed(f), sendsOf(f), f.updates], [[d.id], [], []]);
  await f.messages.decide(d.id, { action: 'send', version: versionNow(f, d), text: '@孙七 看一下新的' });
  const { params } = sendsOf(f)[0];
  assert.deepEqual([params.text, params.mentions], ['@孙七 看一下新的', [mentions[1]]]);
  assert.notEqual(params.clientId, d.key);
});
test('不发 on the web page ends the draft, and its card says that it was cancelled on the web page, with what already went out', async (t) => {
  const f = fixture();
  t.after(f.close);
  const d = await draftOfSend(f);
  await f.messages.decide(d.id, { action: 'drop' });
  await f.flush();
  assert.equal(current(f, d).state, 'rejected');
  assert.ok(linesOf(f.updates.at(-1)!.card).includes('已在网页上取消发送'));
  await assert.rejects(f.messages.decide(d.id, { action: 'send', version: versionNow(f, d) }), settledCode);
  assert.deepEqual(sendsOf(f), []);

  const { delivery: partly } = await invoke(f, 'send', { chatId: 'chat-2', text: '正文', attachments: files });
  f.respond((method) => {
    if (method === 'ownerSend') return sent;
    throw Error('坏了');
  });
  await assert.rejects(f.messages.decide(partly.id, { action: 'send', version: versionNow(f, partly) }), {
    code: 'failed',
  });
  await f.messages.decide(partly.id, { action: 'drop' });
  await f.flush();
  assert.ok(linesOf(f.updates.at(-1)!.card).includes('已发出正文，其余已在网页上取消发送'));
});
test('a send on the web page that fails leaves the draft listed with the reason and its card ready to be sent again, and the next one goes out under the same key', async (t) => {
  const f = fixture();
  t.after(f.close);
  const d = await draftOfSend(f);
  f.respond(() => {
    throw Object.assign(Error('x'), { code: 'client_offline' });
  });
  const failure = '发送失败：machine-b 的 Bridge 客户端不在线';
  await assert.rejects(f.messages.decide(d.id, { action: 'send', version: versionNow(f, d) }), {
    code: 'failed',
    message: failure,
  });
  await f.flush();
  assert.deepEqual(
    (await f.messages.waitingDrafts()).items.map((x) => [x.draftId, x.failure]),
    [[d.id, failure]],
  );
  assert.deepEqual(
    f.updates.at(-1)!.card,
    waitingCard(f, current(f, d), 'pending', { topic: '话题', render: 2, now, failure }),
  );
  f.respond(() => sent);
  await f.messages.decide(d.id, { action: 'send', version: versionNow(f, d) });
  assert.deepEqual(
    sendsOf(f).map((c) => c.params.clientId),
    [d.key, d.key],
  );
  assert.deepEqual(await listed(f), []);
});
test('of a click and a decision on the web page about the same draft, whichever comes first is the one that counts, also when the draft failed before: it is sent once', async (t) => {
  const f = fixture();
  t.after(f.close);
  const clicked = await draftOfSend(f);
  let end = holdSend(f);
  f.messages.click(app, clickSend(f, clicked));
  await assert.rejects(
    f.messages.decide(clicked.id, { action: 'send', version: versionNow(f, clicked), text: '别的' }),
    settledCode,
  );
  await assert.rejects(f.messages.decide(clicked.id, { action: 'drop' }), settledCode);
  end();
  await f.flush();
  await assert.rejects(f.messages.decide(clicked.id, { action: 'send', version: versionNow(f, clicked) }), settledCode);

  f.respond(() => chat);
  const decided = await draftOfSend(f);
  end = holdSend(f);
  const deciding = f.messages.decide(decided.id, { action: 'send', version: versionNow(f, decided) });
  assert.deepEqual(f.messages.click(app, clickSend(f, decided)), toast('正在发送，请稍候'));
  end();
  await deciding;
  assert.deepEqual(f.messages.click(app, click(decided, 'drop')), toast('这条消息已经发送'));
  assert.equal(sendsOf(f).length, 2);

  f.respond((method) => {
    if (method === 'ownerChat') return chat;
    throw Error('坏了');
  });
  const failed = await draftOfSend(f);
  await assert.rejects(f.messages.decide(failed.id, { action: 'send', version: versionNow(f, failed) }), {
    code: 'failed',
  });
  f.respond(() => sent);
  f.calls.length = 0;
  // Both are asked for before either is under way, and a failed draft is put back to waiting before it is decided.
  const both = [
    f.messages.decide(failed.id, { action: 'send', version: versionNow(f, failed) }),
    f.messages.decide(failed.id, { action: 'send', version: versionNow(f, failed) }),
  ];
  f.messages.click(app, clickSend(f, failed));
  const ended = await Promise.allSettled(both);
  await f.flush();
  assert.equal(sendsOf(f).length, 1);
  assert.equal(current(f, failed).state, 'delivered');
  for (const r of ended) if (r.status === 'rejected') assert.equal(r.reason.code, 'settled');
  assert.ok(linesOf(f.updates.at(-1)!.card).some((line) => line.includes('发送给 产品讨论')));
});
// The draft of a text and two attachments, of which the text went out and the first attachment did not; from here on everything goes out.
async function textOut(f: ReturnType<typeof fixture>) {
  let down = true;
  f.respond((method) => {
    if (method === 'ownerChat') return chat;
    if (method === 'ownerImage' && down) throw Error('坏了');
    return method === 'ownerImage' || method === 'ownerFile' ? { messageId: 'x-1' } : sent;
  });
  const { delivery: d } = await invoke(f, 'send', { chatId: 'chat-2', text: '正文', attachments: files });
  await assert.rejects(f.messages.decide(d.id, { action: 'send', version: versionNow(f, d) }), { code: 'failed' });
  down = false;
  f.calls.length = 0;
  return d;
}
test('a text cannot change once it went out and only an attachment is left, neither on the web page nor from a form that the card still shows', async (t) => {
  const f = fixture();
  t.after(f.close);
  const d = await textOut(f);
  await assert.rejects(f.messages.decide(d.id, { action: 'send', version: versionNow(f, d), text: '改过的正文' }), {
    code: 'invalid_request',
    message: '正文已经发出，不能再修改',
  });
  f.messages.click(app, clickSend(f, d, '改过的正文'));
  await f.flush();
  assert.deepEqual([current(f, d).state, f.calls], ['failed', []]);
});
test('发送 sends the rest once the text went out, without a text and with the one that went out, from the web page and from the form', async (t) => {
  const ways: Record<string, (f: ReturnType<typeof fixture>, d: Delivery) => unknown> = {
    'web, no text': (f, d) => f.messages.decide(d.id, { action: 'send', version: versionNow(f, d) }),
    'web, the same text': (f, d) =>
      f.messages.decide(d.id, { action: 'send', version: versionNow(f, d), text: '正文' }),
    'form, the same text': (f, d) => f.messages.click(app, clickSend(f, d, '正文')),
  };
  for (const [name, send] of Object.entries(ways)) {
    const f = fixture();
    t.after(f.close);
    const d = await textOut(f);
    await send(f, d);
    await f.flush();
    const methods = f.calls.map((c) => c.method);
    assert.deepEqual([current(f, d).state, methods], ['delivered', ['ownerImage', 'ownerFile']], name);
  }
});
test('a draft that the judgment still holds is neither listed nor decided on the web page, also before its record was seen; once its time is up it is both', async (t) => {
  const f = fixture({ judge: true });
  t.after(f.close);
  const d = await draftOfSend(f);
  assert.deepEqual(await listed(f), []);
  for (const action of ['send', 'drop'])
    await assert.rejects(f.messages.decide(d.id, { action }), { code: 'settled', message: /助手还在判断/ });
  // A draft whose record the observer has not seen has no row of the judgment yet, only the mark that it was made with.
  const unseen = f.tasks.create('另一件事');
  f.store.data.topics.push({ ...f.topic, id: 'other' });
  f.store.links.link('other', unseen.id);
  const output = f.tasks.addOutput(unseen.id, { text: '正文', mentions: [] });
  const to = { chatId: 'chat-2', chatName: '产品讨论', chatType: 'group', judging: true };
  const delivering = f.tasks.deliver(output.id, { sink: 'as-owner', to });
  const [early] = f.tasks.deliveriesTo('as-owner', ['awaiting']).filter((x) => x.task === unseen.id);
  assert.deepEqual(await listed(f), []);
  await assert.rejects(f.messages.decide(early.id, { action: 'send' }), settledCode);
  await delivering;
  await f.flush();
  assert.equal(sendsOf(f).length, 0);

  f.advance(300000);
  assert.deepEqual((await listed(f)).sort(), [d.id, early.id].sort());
  await f.messages.decide(d.id, { action: 'send', version: versionNow(f, d) });
  await f.messages.sweep();
  await f.flush();
  assert.equal(sendsOf(f).length, 1);
  // Only the other one is left to ask the owner about.
  assert.equal(f.sends.length, 1);
});
test('a draft of a task that ended, or of a topic whose binding was removed, is not listed, and the web page is told that there is nothing left to decide', async (t) => {
  const f = fixture();
  t.after(f.close);
  const d = await draftOfSend(f);
  f.respond(() => {
    throw Error('坏了');
  });
  await assert.rejects(f.messages.decide(d.id, { action: 'send', version: versionNow(f, d) }), { code: 'failed' });
  f.topic.going = true;
  assert.deepEqual(await listed(f), []);
  await assert.rejects(f.messages.decide(d.id, { action: 'drop' }), settledCode);
  delete f.topic.going;
  assert.deepEqual(await listed(f), [d.id]);
  f.tasks.end(d.task, 'dropped', '不做了');
  assert.deepEqual(await listed(f), []);
  for (const action of ['send', 'drop']) await assert.rejects(f.messages.decide(d.id, { action }), settledCode);
  await assert.rejects(f.messages.decide('00000000-0000-4000-8000-000000000000', { action: 'send' }), settledCode);
});
test('a draft sent on the web page while its card is on its way to Feishu: a card that arrives shows that it was sent, and one that Feishu refuses neither ends the draft nor tells the agent to draft it again', async (t) => {
  const f = fixture();
  t.after(f.close);
  const release = f.holdSends();
  const drafting = draftOfSend(f);
  await new Promise<void>((r) => setImmediate(r));
  const [arriving] = f.deliveries();
  await f.messages.decide(arriving.id, { action: 'send', version: versionNow(f, arriving) });
  release();
  await drafting;
  await f.flush();
  assert.ok(linesOf(f.updates.at(-1)!.card).some((line) => line.startsWith('已在网页上发送给')));

  let refuse!: () => void;
  f.deps.send = () => new Promise((_, reject) => (refuse = () => reject(Error('飞书未连接'))));
  Object.assign(f.messages.deps, { send: f.deps.send });
  const refused = draftOfSend(f);
  await new Promise<void>((r) => setImmediate(r));
  const second = f.deliveries().at(-1)!;
  await f.messages.decide(second.id, { action: 'send', version: versionNow(f, second) });
  refuse();
  assert.equal((await refused).state, 'delivered');
  assert.equal(sendsOf(f).length, 2);
});
test('a draft without a card whose send on the web page failed is still the owner’s to decide there, while Feishu goes on refusing cards', async (t) => {
  const f = fixture();
  t.after(f.close);
  let refuse!: () => void;
  Object.assign(f.messages.deps, {
    send: () => new Promise((_, reject) => (refuse = () => reject(Error('飞书未连接')))),
  });
  const drafting = draftOfSend(f);
  await new Promise<void>((r) => setImmediate(r));
  const [d] = f.deliveries();
  const { id } = d;
  f.respond(() => {
    throw Error('坏了');
  });
  await assert.rejects(f.messages.decide(id, { action: 'send', version: versionNow(f, d) }), { code: 'failed' });
  refuse();
  await drafting;
  assert.deepEqual(await listed(f), [id]);
  Object.assign(f.messages.deps, { send: () => Promise.reject(Error('飞书未连接')) });
  f.respond(() => sent);
  await f.messages.decide(id, { action: 'send', version: versionNow(f, d) });
  await f.flush();
  assert.equal(f.tasks.delivery(id)!.state, 'delivered');
});
test('a draft decided on the web page while a sweep posts its card gets that card drawn as decided', async (t) => {
  const f = fixture({ judge: true });
  t.after(f.close);
  const d = await draftOfSend(f);
  f.advance(300000);
  const release = f.holdSends();
  const sweeping = f.messages.sweep();
  await new Promise<void>((r) => setImmediate(r));
  await f.messages.decide(d.id, { action: 'drop' });
  await f.flush();
  release();
  await sweeping;
  await f.flush();
  assert.equal(f.sends.length, 1);
  assert.ok(linesOf(f.updates.at(-1)!.card).includes('已在网页上取消发送'));
});

test('a held draft of an unbound topic cannot be judged while cleanup is pending', async (t) => {
  const f = fixture({ judge: true });
  t.after(f.close);
  const d = await draftOfSend(f);
  assert.equal(f.messages.holding().length, 1);
  f.topic.going = true;
  assert.deepEqual(f.api.judging(), { drafts: [] });
  assert.equal((await judge(f, d)).status, 409);
  assert.deepEqual(sendCalls(f), []);
});
