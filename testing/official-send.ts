// What the tests of sending as the owner by Feishu's own API work with (see messages/official-send-test.ts and official-send-model-test.ts).
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Messages } from '../messages/messages.ts';
import { ownerSink } from '../messages/owner-sink.ts';
import { OfficialIds } from '../messages/official-ids.ts';
import { OfficialLookup } from '../messages/official-lookup.ts';
import { Routes } from '../messages/routes.ts';
import { Judgments } from '../messages/draft-judgments.ts';
import { Outbox } from '../messages/outbox.ts';
import { OwnerLogins } from '../feishu/owner-login.ts';
import { OwnerMessages } from '../feishu/owner-messages.ts';
import { ownerChannel } from '../capabilities/owner-channel.ts';
import { linksIn } from '../feishu/outbound-cards.ts';
import { Commands } from '../capabilities/commands.ts';
import { Store } from '../server/storage.ts';
import { Settings } from '../settings/settings.ts';
import { ownSettings, type OwnKey } from '../settings/own-settings.ts';
import { Tasks } from '../tasks/task-core.ts';
import { FakeMessageApi, type Person } from './fake-message-api.ts';
import { coded } from './fixtures.ts';
import type { Call } from '../machines/operations.ts';
import type { App } from '../feishu/contracts.ts';
import type { OwnerChat } from '../machines/contracts.ts';
import type { OwnerMessage } from '../machines/owner-channel.ts';
import type { MessageOps } from '../messages/messages.ts';
import type { Receipt } from '../feishu/outbound-cards.ts';
import type { ButtonValue } from '../feishu/request-cards.ts';
import type { Topic } from '../topics/contracts.ts';

const machine = { id: 'owner', name: 'machine-b', enabled: true };
export const me: Person = { name: '所有者', id: 'owner' };
export const zhao: Person = { name: '赵六', id: 'zhao' };
export const sun: Person = { name: '孙七', id: 'sun' };
export const apps: App[] = ['a', 'b'].map((id) => ({
  id,
  name: '机器人 ' + id.toUpperCase(),
  appId: 'cli_' + id,
  appSecret: 'private-secret-' + id,
  domain: 'feishu',
  // 赵六 is another owner of the app than the one who is logged in.
  allowedUsers: [me, zhao].map((person) => FakeMessageApi.openId({ id }, person)),
  enabled: true,
  verifiedAt: 1,
}));
export const [appA, appB] = apps;
export const chat: OwnerChat = { chatId: 'chat-1', chatName: '示例小组', chatType: 'group', openChatId: 'oc_1' };
export const files = [
  { kind: 'image', name: '截图.png', data: Buffer.from('89504e470d0a1a0a0102', 'hex').toString('base64') },
  { kind: 'file', name: '季度报告.pdf', data: Buffer.from('%PDF-1.7').toString('base64') },
];
export const agentPrefix = '【Agent 消息】';
export const unsure = /可能已经发出/;

// How a request to the owner channel ends instead of well: with error, or never without one, whether or not the message went out.
export type ChannelFault = { error?: Error; received: boolean };
export type LoginOptions = { expired?: boolean; invalid?: boolean; as?: Person };
export const login = (a: App, { expired, invalid, as = me }: LoginOptions = {}) => ({
  id: a.id,
  appId: a.appId,
  domain: a.domain,
  openId: FakeMessageApi.openId(a, as),
  name: as.name,
  authorizedAt: Date.now() - 86400000,
  expiresAt: Date.now() + (expired ? -1000 : 7200000),
  missing: [],
  ...(!invalid && {
    credentials: {
      access: `private-access-${a.id}${as === me ? '' : '-by-' + as.id}`,
      refresh: `private-refresh-${a.id}${as === me ? '' : '-by-' + as.id}`,
      refreshExpiresAt: Date.now() + 86400000,
    },
  }),
});
export type Options = {
  logins?: ReturnType<typeof login>[];
  judge?: boolean;
  // The people who may use the apps, each of whom gets a copy of every card.
  owners?: Person[];
};

// Two topics, one of each app, over a real task core, outbox and login file in a temporary directory. The owner channel and Feishu are fakes
// that keep what people would see.
export function fixture(
  t: Pick<TestContext, 'after'>,
  { logins = [login(appA)], judge = false, owners = [me, zhao] }: Options = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-official-')),
    file = path.join(dir, 'tasks.db');
  let clock = Date.now();
  const store = new Store(dir);
  store.data.apps.push(
    ...apps.map((a) => ({ ...a, allowedUsers: owners.map((person) => FakeMessageApi.openId(a, person)) })),
  );
  store.data.topics.push(
    ...apps.map((a): Topic => ({
      id: 'topic-' + a.id,
      bindingId: 'b',
      appId: a.id,
      chatId: 'oc_topic',
      rootId: 'om_root',
      machineId: 'agent',
      session: 'session-' + a.id,
      title: '话题',
      state: 'open',
      error: '',
      messageIds: [],
      reactions: [],
      cards: [],
      createdAt: clock,
      task: { messageId: 'om_first', content: '整理一下周报' },
    })),
  );
  store.save();
  const saveLogins = (list: object[]) =>
    fs.writeFileSync(path.join(dir, 'owner-logins.json'), JSON.stringify({ revision: 1, logins: list }));
  if (logins.length) saveLogins(logins);
  const feishu = new FakeMessageApi(() => clock);
  feishu.members.oc_1 = [zhao, sun];
  const channel = {
    // Null until the client of the owner's machine connects, after Bridge started.
    name: 'fake-chat' as string | null,
    // Everything that the client of the owner's machine was asked, and what of it people see.
    asked: [] as { method: string; params: any }[],
    seen: [] as string[],
    fails: undefined as Error | undefined,
    // Asked before each message, by its place among all of them, like the fault of FakeMessageApi.
    fault: ((_index: number) => undefined) as (index: number) => ChannelFault | undefined,
    // What people see of it when a text or an image that is asked for again under its id is sent once, as the channel does.
    received: [] as { method: string; params: any }[],
    messages: {} as Record<string, OwnerMessage>,
    chats: { 'chat-1': chat } as Record<string, OwnerChat>,
    // Whether the machine of the channel is out, and whether the channel opens the docs of messages that it did not send.
    offline: false,
    opensDocsAt: true,
    // The texts whose docs it opened, with the role, and what it does instead when a test has it.
    opened: [] as { text: string; links: string[]; role: string }[],
    docsFault: undefined as (() => Promise<never>) | undefined,
    // What the next reads of a message get instead: an error, or whatever the client answers.
    reads: undefined as (() => unknown) | undefined,
    // How long the reads of messages could take, in ms, as far as they said so.
    readLimits: [] as (number | undefined)[],
  };
  const opened = (text: string, role: string) => {
    const links = linksIn(text).map(({ url }) => url);
    channel.opened.push({ text, links, role });
    return { docs: links.map((url) => ({ url, title: '方案', granted: true })) };
  };
  let sends = 0;
  const failed = ({ error }: ChannelFault) => (error ? Promise.reject(error) : new Promise<never>(() => {}));
  const call = (async (_m: unknown, method: string, params: any, { timeoutMs }: { timeoutMs?: number } = {}) => {
    channel.asked.push({ method, params });
    if (channel.offline) throw coded('client_offline', '');
    if (method === 'ownerMessage') {
      channel.readLimits.push(timeoutMs);
      return channel.reads ? channel.reads() : channel.messages[params.messageId];
    }
    if (method === 'ownerChat') return channel.chats[params.chatId];
    if (channel.fails) throw channel.fails;
    if (method === 'ownerDocAccess') {
      const text = channel.seen[Number(params.messageId.replace('sent-', '')) - 1];
      return channel.docsFault?.() ?? opened(text, params.role);
    }
    // The channel finds the message as people see it: there, from the owner, at that time.
    if (method === 'ownerDocAccessAt') {
      if (!channel.opensDocsAt) throw coded('channel_refused', '不支持');
      const replyTo = params.replyTo && 'om_' + params.replyTo;
      const found = feishu.seen.filter(
        (m) => m.type === 'post' && m.at === params.at && m.replyTo === replyTo && m.inThread === params.thread,
      );
      const text = found.length === 1 ? feishu.contents()[feishu.seen.indexOf(found[0])] : '';
      if (params.chatId !== 'chat-1' || !text) throw coded('channel_refused', '没有找到刚发出的这条消息');
      return channel.docsFault?.() ?? opened(text, params.role);
    }
    const fault = channel.fault(sends++);
    if (fault && !fault.received) return failed(fault);
    channel.seen.push(params.text ?? params.name);
    const again = method !== 'ownerFile' && channel.received.some((x) => x.params.clientId === params.clientId);
    if (!again) channel.received.push({ method, params });
    if (fault) return failed(fault);
    const sent = { messageId: 'sent-' + channel.seen.length, at: clock, owner: '所有者' };
    return params.thread ? { ...sent, threadRoot: 'root-1' } : sent;
  }) as unknown as Call;
  const cards: object[] = [];
  // Whether Feishu takes the updates of cards.
  const updates = { fail: false };
  const told: string[] = [];
  const outbox = new Outbox(path.join(dir, 'outbox'));
  const open = () => {
    let ownerLogins = new OwnerLogins(store.feishu, feishu.fetch);
    // Somebody logs in or out while Bridge runs.
    const changeLogins = (list: object[]) => {
      saveLogins(list);
      ownerLogins = new OwnerLogins(store.feishu, feishu.fetch);
    };
    const official = new OwnerMessages({
      fetch: feishu.fetch,
      token: (a) => ownerLogins.accessToken(a.id),
      uploadImage: () => feishu.upload('image'),
      request: async () => ({ file_key: await feishu.upload('file') }),
    });
    const ids = new OfficialIds(file);
    const settings = new Settings(file, { own: ownSettings, now: () => clock, log: () => {} });
    const agentPrefix = () => settings.isOn('agent-prefix');
    const routes = new Routes({
      officialSend: () => settings.isOn('official-send'),
      account: (a) => ownerLogins.account(a),
      lookup: new OfficialLookup({
        ids,
        channel: () => channel.name,
        messages: official,
        log: (text) => store.log('消息', text, 'error'),
      }),
      messages: official,
      outbox,
      opensDocsAt: () => channel.opensDocsAt,
    });
    const app = (id: string) => store.data.apps.find((a) => a.id === id)!;
    const tasks: Tasks = new Tasks(file, {
      sinks: {
        'as-owner': ownerSink({
          outbox,
          agentPrefix,
          routes,
          originOf: (id) => messages.originOf(id),
          now: () => clock,
          channel: { owner: () => (channel.offline ? null : machine), channelOps: ownerChannel(call) },
          official: { app, account: (a) => ownerLogins.account(a), messages: official },
        }),
      },
      policy: { deliver: () => 'approve', end: () => 'allow' },
      now: () => clock,
    });
    const judgments = new Judgments(file);
    const messages: Messages = new Messages(store.messages, {
      tasks,
      judgments,
      ...(judge && { judge: { timeoutMs: 300000 } }),
      topics: {
        callerId: (caller) => 'topic-' + (caller as { machine?: unknown; labels?: { app: string } }).labels!.app,
        withTask: (id, run) => {
          const topic = store.data.topics.find((x) => x.id === id)!;
          return run(store.links.ensureFor(id, topic.task!.content, tasks), { title: topic.title, opener: undefined });
        },
        postFor: async () => 'om_card',
        tellDraft: async (_id, { text }) => void told.push(text),
        actingMember: async () => undefined,
      },
      app,
      owner: () => machine,
      channel: () => channel.name,
      channelOps: ownerChannel(call),
      send: async (_a, _to, { card }) => 'om_dm_' + cards.push(card),
      updateCard: async (_a, _id, card) => {
        if (updates.fail) throw Error('飞书没有响应');
        cards.push(card);
      },
      outbox,
      agentPrefix,
      routes,
      now: () => clock,
    });
    return { tasks, judgments, messages, ids, settings, changeLogins };
  };
  let running = open();
  // A database that stays open keeps its file, also once that is deleted.
  const close = async () => {
    await running.tasks.close();
    running.judgments.close();
    running.ids.close();
    running.settings.close();
  };
  t.after(async () => {
    await flush();
    await close();
    fs.rmSync(dir, { recursive: true });
  });
  const flush = async () => {
    for (let i = 0; i < 40; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      await running.tasks.settled();
    }
  };
  const ask = async <K extends keyof MessageOps>(op: K, request: object, a = appA) => {
    const commands = new Commands({ sessions: { caller: () => ({ session: 's', labels: { app: a.id } }) } });
    running.messages.register(commands);
    return (await commands.run(machine, 'messages', op, request, { process: 'p' })) as MessageOps[K]['answer'];
  };
  // The owner clicks a button that carries value; resolves to what Feishu says to them at once.
  const clicked = async (value: ButtonValue | undefined, text?: string): Promise<string> => {
    const answer = running.messages.click(appA, {
      messageId: 'om_dm_1',
      operator: { openId: appA.allowedUsers[0] },
      action: { value, ...(text !== undefined && { formValue: { text } }) },
    });
    await flush();
    return (answer as { toast: { content: string } }).toast.content;
  };
  const deliveryOf = (id: string) => running.tasks.delivery(id)!;
  const versionOf = async (id: string) =>
    (await running.messages.waitingDrafts()).items.find((x) => x.draftId === id)?.version;
  return {
    dir,
    store,
    feishu,
    channel,
    cards,
    updates,
    told,
    outbox,
    flush,
    saveLogins,
    get running() {
      return running;
    },
    deliveryOf,
    // The owner turns a setting on or off.
    switch: (key: OwnKey, value: 'on' | 'off') => void running.settings.set(key, value, '管理台'),
    now: () => clock,
    advance: (ms: number) => void (clock += ms),
    // Bridge stops wherever it is, and starts again on the same state.
    async restart() {
      await close();
      running = open();
      await flush();
    },
    // A message that the channel gives the agent, and that Feishu has too: official and thread are its ids there.
    message(messageId: string, more: Partial<OwnerMessage> = {}, official: { from?: Person; thread?: string } = {}) {
      const at = more.at ?? clock - 60000;
      const message = { ...chat, messageId, sender: { id: 'u-zhao', name: '赵六' }, text: '原消息', ...more, at };
      channel.messages[messageId] = message;
      const { from = message.sender.bot ? undefined : zhao, thread } = official;
      feishu.put(message.inThread ? thread! : 'oc_1', { id: 'om_' + messageId, at, from, thread });
      return message;
    },
    ask,
    attach: (messageId: string, a = appA) => ask('attach', { messageId }, a),
    draft: async (op: 'reply' | 'send', request: object, a = appA) =>
      (await ask(op, { ...(op === 'send' && { chatId: 'chat-1' }), text: '正文', ...request }, a)).delivery.id,
    // The owner sends what the web page shows of the draft now; resolves to why it did not go out, or nothing when it did.
    async send(id: string, text?: string): Promise<string | undefined> {
      const version = await versionOf(id);
      const error = await running.messages
        .decide(id, { action: 'send', version, ...(text !== undefined && { text }) })
        .then(
          () => undefined,
          (e: Error) => e.message,
        );
      await flush();
      return error;
    },
    // The same, while something never answers.
    async sendStuck(id: string, text?: string) {
      running.messages.decide(id, { action: 'send', text, version: await versionOf(id) }).catch(() => {});
      await flush();
    },
    // The owner clicks 发送 on card, with text in its form; resolves to what Feishu says to them at once.
    clickSend: (card: object, text?: string, value = buttonOf(card, 'send')) => clicked(value, text),
    clickEdit: (card: object, value = buttonOf(card, 'edit')) => clicked(value),
    receipt: (id: string) => {
      assert.equal(deliveryOf(id).state, 'delivered');
      return deliveryOf(id).receipt as Receipt;
    },
    failure: async (id: string) =>
      (await running.messages.waitingDrafts()).items.find((x) => x.draftId === id)?.failure ?? '',
    card: () => JSON.stringify(cards.at(-1)),
  };
}
export type Fixture = ReturnType<typeof fixture>;
// What a button of a card carries, by what it does.
export function buttonOf(card: unknown, draft: 'send' | 'edit'): ButtonValue | undefined {
  if (typeof card !== 'object' || card === null) return undefined;
  if ((card as ButtonValue).draft === draft) return card as ButtonValue;
  for (const part of Object.values(card)) {
    const found = buttonOf(part, draft);
    if (found) return found;
  }
}
// The message m1, with more of it, in a thread whose root the channel names, as both sides have them.
export async function inThread(f: Fixture, more: Partial<OwnerMessage> = {}, attach = f.attach) {
  const root = { messageId: 'root-1', at: f.now() - 3600000 };
  f.feishu.put('oc_1', { id: 'om_root-1', at: root.at, from: sun, thread: 'omt_1' });
  f.message('m1', { inThread: true, root, ...more }, { thread: 'omt_1' });
  await attach('m1');
}
// Attaches a message as a topic got it before the owner logged in: without what tells which one it is on the open platform. The channel gives
// all of it from then on.
export const attachBeforeLogin = (f: Fixture) => async (messageId: string) => {
  const whole = f.channel.messages[messageId];
  const { openChatId: _chat, topicGroup: _topics, root: _root, own: _own, ...bare } = whole;
  const { bot: _bot, ...sender } = whole.sender;
  f.channel.messages[messageId] = { ...bare, sender };
  const attached = await f.attach(messageId);
  f.channel.messages[messageId] = whole;
  return attached;
};
// The sender of a message that the bot of an app sent, which Feishu lists without a person.
export const someBot = { id: 'u-bot', name: '小助手', bot: true };
export const nothingBy = (f: Fixture, way: 'channel' | 'official') =>
  assert.deepEqual(way === 'channel' ? f.channel.seen : f.feishu.seen, []);
