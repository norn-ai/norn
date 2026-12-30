// Tests of sending as the owner by Feishu's own API (see package.json); run with node --test.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Messages } from './messages.ts';
import { ownerSink } from './owner-sink.ts';
import { OfficialIds } from './official-ids.ts';
import { OfficialLookup } from './official-lookup.ts';
import { Routes } from './routes.ts';
import { draftsOf } from './context.ts';
import { Judgments } from './draft-judgments.ts';
import { Outbox } from './outbox.ts';
import { OwnerLogins } from '../feishu/owner-login.ts';
import { OwnerMessages } from '../feishu/owner-messages.ts';
import { ownerChannel } from '../capabilities/owner-channel.ts';
import { Commands } from '../capabilities/commands.ts';
import { Store } from '../server/storage.ts';
import { Tasks } from '../tasks/task-core.ts';
import { coded } from '../testing/fixtures.ts';
import { fits } from '../feishu/message-cards.ts';
import { FakeMessageApi, type Fault, type Person } from '../testing/fake-message-api.ts';
import type { Call } from '../machines/operations.ts';
import type { App } from '../feishu/contracts.ts';
import type { OwnerChat } from '../machines/contracts.ts';
import type { OwnerMessage } from '../machines/owner-channel.ts';
import type { MessageOps } from './messages.ts';
import type { Receipt } from '../feishu/outbound-cards.ts';
import type { ButtonValue } from '../feishu/request-cards.ts';
import type { Topic } from '../topics/contracts.ts';

const machine = { id: 'owner', name: 'machine-b', enabled: true };
const me: Person = { name: '所有者', id: 'owner' };
const zhao: Person = { name: '赵六', id: 'zhao' };
const sun: Person = { name: '孙七', id: 'sun' };
const apps: App[] = ['a', 'b'].map((id) => ({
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
const [appA, appB] = apps;
const chat: OwnerChat = { chatId: 'chat-1', chatName: '示例小组', chatType: 'group', openChatId: 'oc_1' };
const files = [
  { kind: 'image', name: '截图.png', data: Buffer.from('89504e470d0a1a0a0102', 'hex').toString('base64') },
  { kind: 'file', name: '季度报告.pdf', data: Buffer.from('%PDF-1.7').toString('base64') },
];
const agentPrefix = '【Agent 消息】';
const unsure = /可能已经发出/;

type LoginOptions = { expired?: boolean; invalid?: boolean };
const login = (a: App, { expired, invalid }: LoginOptions = {}) => ({
  id: a.id,
  appId: a.appId,
  domain: a.domain,
  openId: a.allowedUsers[0],
  name: '所有者',
  authorizedAt: Date.now() - 86400000,
  expiresAt: Date.now() + (expired ? -1000 : 7200000),
  missing: [],
  ...(!invalid && {
    credentials: {
      access: 'private-access-' + a.id,
      refresh: 'private-refresh-' + a.id,
      refreshExpiresAt: Date.now() + 86400000,
    },
  }),
});
type Options = { logins?: ReturnType<typeof login>[]; judge?: boolean; prefix?: boolean };

// Two topics, one of each app, over a real task core, outbox and login file in a temporary directory. The owner channel and Feishu are fakes
// that keep what people would see.
function fixture(t: TestContext, { logins = [login(appA)], judge = false, prefix = true }: Options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-official-')),
    file = path.join(dir, 'tasks.db');
  let clock = Date.now();
  const store = new Store(dir);
  store.data.apps.push(...apps);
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
    messages: {} as Record<string, OwnerMessage>,
    chats: { 'chat-1': chat } as Record<string, OwnerChat>,
  };
  const call = (async (_m: unknown, method: string, params: any) => {
    channel.asked.push({ method, params });
    if (method === 'ownerMessage') return channel.messages[params.messageId];
    if (method === 'ownerChat') return channel.chats[params.chatId];
    if (channel.fails) throw channel.fails;
    if (method === 'ownerDocAccess') return { docs: [] };
    channel.seen.push(params.text ?? params.name);
    const sent = { messageId: 'sent-' + channel.seen.length, at: clock, owner: '所有者' };
    return params.thread ? { ...sent, threadRoot: 'root-1' } : sent;
  }) as unknown as Call;
  const cards: object[] = [];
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
    const routes = new Routes({
      account: (a) => ownerLogins.account(a),
      lookup: new OfficialLookup({
        ids,
        channel: () => channel.name,
        messages: official,
        log: (text) => store.log('消息', text, 'error'),
      }),
      messages: official,
      outbox,
    });
    const app = (id: string) => store.data.apps.find((a) => a.id === id)!;
    const tasks: Tasks = new Tasks(file, {
      sinks: {
        'as-owner': ownerSink({
          outbox,
          prefix,
          routes,
          originOf: (id) => messages.originOf(id),
          now: () => clock,
          channel: { owner: () => machine, channelOps: ownerChannel(call) },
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
      updateCard: async (_a, _id, card) => void cards.push(card),
      outbox,
      prefix,
      routes,
      now: () => clock,
    });
    return { tasks, judgments, messages, ids, changeLogins };
  };
  let running = open();
  t.after(async () => {
    // What still hangs belongs to a Bridge that stopped, which writes nothing any more.
    outbox.record = () => {
      throw Error('stopped');
    };
    feishu.release();
    await flush();
    await running.tasks.close();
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
  const deliveryOf = (id: string) => running.tasks.delivery(id)!;
  const versionOf = async (id: string) =>
    (await running.messages.waitingDrafts()).items.find((x) => x.draftId === id)?.version;
  return {
    dir,
    store,
    feishu,
    channel,
    cards,
    told,
    outbox,
    flush,
    saveLogins,
    get running() {
      return running;
    },
    deliveryOf,
    now: () => clock,
    advance: (ms: number) => void (clock += ms),
    // Bridge stops wherever it is, and starts again on the same state.
    async restart() {
      await running.tasks.close();
      running = open();
      await flush();
    },
    // A message that the channel gives the agent, and that Feishu has too: official and thread are its ids there.
    message(messageId: string, more: Partial<OwnerMessage> = {}, official: { from?: Person; thread?: string } = {}) {
      const at = more.at ?? clock - 60000;
      const message = { ...chat, messageId, sender: { id: 'u-zhao', name: '赵六' }, text: '原消息', ...more, at };
      channel.messages[messageId] = message;
      const { from = zhao, thread } = official;
      feishu.put(message.inThread ? thread! : 'oc_1', { id: 'om_' + messageId, at, from, thread });
      return message;
    },
    ask,
    attach: (messageId: string, a = appA) => ask('attach', { messageId }, a),
    draft: async (op: 'reply' | 'send', request: object, a = appA) =>
      (await ask(op, { ...(op === 'send' && { chatId: 'chat-1' }), text: '正文', ...request }, a)).delivery.id,
    // A draft to the chat as a version before this one took it, which may say what is refused by now.
    async oldDraft(body: object, to: object = chat) {
      const { tasks } = running;
      const task = store.links.ensureFor('topic-a', '整理一下周报', tasks);
      const { id } = await tasks.deliver(tasks.addOutput(task, body).id, { sink: 'as-owner', to });
      await flush();
      return id;
    },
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
    async clickSend(card: object, text?: string, value = sendButton(card)): Promise<string> {
      const answer = running.messages.click(appA, {
        messageId: 'om_dm_1',
        operator: { openId: appA.allowedUsers[0] },
        action: { value, ...(text !== undefined && { formValue: { text } }) },
      });
      await flush();
      return (answer as { toast: { content: string } }).toast.content;
    },
    receipt: (id: string) => {
      assert.equal(deliveryOf(id).state, 'delivered');
      return deliveryOf(id).receipt as Receipt;
    },
    failure: async (id: string) =>
      (await running.messages.waitingDrafts()).items.find((x) => x.draftId === id)?.failure ?? '',
    card: () => JSON.stringify(cards.at(-1)),
  };
}
type Fixture = ReturnType<typeof fixture>;
// What the button 发送 of a card carries.
function sendButton(card: unknown): ButtonValue | undefined {
  if (typeof card !== 'object' || card === null) return undefined;
  if ((card as ButtonValue).draft === 'send') return card as ButtonValue;
  for (const part of Object.values(card)) {
    const found = sendButton(part);
    if (found) return found;
  }
}
// The message m1 in a thread whose root the channel names, as both sides have them.
async function inThread(f: Fixture, a = appA) {
  const root = { messageId: 'root-1', at: f.now() - 3600000 };
  f.feishu.put('oc_1', { id: 'om_root-1', at: root.at, from: sun, thread: 'omt_1' });
  f.message('m1', { inThread: true, root }, { thread: 'omt_1' });
  await f.attach('m1', a);
}
const nothingBy = (f: Fixture, way: 'channel' | 'official') =>
  assert.deepEqual(way === 'channel' ? f.channel.seen : f.feishu.seen, []);

// ---- the way out

test('a draft that the owner confirms goes out through Feishu as written, without the agent prefix, and its cards say so', async (t) => {
  const f = fixture(t);
  const id = await f.draft('send', { text: '第一行\n\n见 https://example.com/a?b=1。谢谢' });
  const waiting = (await f.running.messages.waitingDrafts()).items[0];
  assert.equal(waiting.prefix, undefined);
  assert.match(f.card(), /以你的身份（所有者）发送，飞书会标明由 机器人 A 发送/);
  assert.deepEqual(waiting.notes, ['以你的身份（所有者）发送，飞书会标明由 机器人 A 发送']);
  assert.doesNotMatch(f.card(), /【Agent 消息】/);
  assert.equal(await f.send(id), undefined);
  assert.deepEqual(f.feishu.contents(), ['第一行\n \n见 https://example.com/a?b=1。谢谢']);
  assert.equal(f.feishu.seen[0].chat, 'oc_1');
  nothingBy(f, 'channel');
  assert.match(f.card(), /以你的身份（所有者）发送，飞书会标明由 机器人 A 发送/);
  assert.match(f.card(), /已在网页上发送给 示例小组/);
  assert.doesNotMatch(f.card(), /【Agent 消息】|没有走飞书官方接口/);
  assert.deepEqual(f.receipt(id), {
    at: f.now(),
    owner: '所有者',
    official: { app: '机器人 A', messageId: 'om_sent_1' },
  });
});
test('a reply quotes the message that both sides sent at the same millisecond, and its attachments go where the text went', async (t) => {
  const f = fixture(t);
  f.message('m0', { at: f.now() - 60001 });
  f.message('m1');
  await f.attach('m1');
  const id = await f.draft('reply', { messageId: 'm1', attachments: files });
  assert.equal(await f.send(id), undefined);
  assert.deepEqual(f.feishu.contents(), ['<ou_a_zhao> 正文', 'image_key', 'file_key']);
  assert.deepEqual(
    f.feishu.seen.map((x) => [x.replyTo, x.inThread]),
    Array(3).fill(['om_m1', undefined]),
  );
  nothingBy(f, 'channel');
});
test('a reply to a message inside a thread goes into the thread, which is found by its root', async (t) => {
  const f = fixture(t);
  // More replies than fit on one page came after the message.
  for (let i = 0; i < 120; i++) f.feishu.put('omt_1', { id: 'om_later_' + i, at: f.now() - 1000 + i, from: sun });
  await inThread(f);
  const id = await f.draft('reply', { messageId: 'm1', attachments: files });
  assert.equal(await f.send(id), undefined);
  assert.deepEqual(
    f.feishu.seen.map((x) => [x.replyTo, x.inThread]),
    Array(3).fill(['om_m1', true]),
  );
  assert.deepEqual(f.feishu.contents(), ['<ou_a_zhao> 正文', 'image_key', 'file_key']);
  nothingBy(f, 'channel');
});
test('only the people whom the draft mentions are mentioned; everything else that looks like markup stays text', async (t) => {
  const f = fixture(t);
  f.feishu.members.oc_1 = [zhao, { name: '赵六六', id: 'other' }];
  const text = '@赵六六 @赵六 <at user_id="all"></at> @所有人 @孙七 **粗** <b>x</b> [文](https://example.com) &lt;';
  const mentions = [
    { id: 'u-zhao', name: '赵六' },
    { id: 'u-other', name: '赵六六' },
  ];
  const id = await f.draft('send', { text, mentions });
  assert.equal(await f.send(id), undefined);
  assert.deepEqual(f.feishu.contents(), [
    '<ou_a_other> <ou_a_zhao> <at user_id="all"></at> @所有人 @孙七 **粗** <b>x</b> [文](https://example.com) &lt;',
  ]);
  const nodes = f.feishu.seen[0].content.zh_cn.content.flat();
  assert.deepEqual(new Set(nodes.map((n: any) => n.tag)), new Set(['text', 'at', 'a']));
  assert.ok(nodes.every((n: any) => !n.un_escape));
});
test('a topic group answers inside the topic either way, so a reply to its first message goes through Feishu', async (t) => {
  const f = fixture(t);
  f.message('m1', { topicGroup: true }, { thread: 'omt_1' });
  await f.attach('m1');
  assert.equal(await f.send(await f.draft('reply', { messageId: 'm1' })), undefined);
  assert.equal(f.feishu.seen[0].replyTo, 'om_m1');
  assert.deepEqual(f.feishu.contents(), ['<ou_a_zhao> 正文']);
});

// ---- whom a reply notifies, which is the same as through the owner channel

type Reply = {
  text?: string;
  mentions?: object[];
  from?: Person;
  message?: Partial<OwnerMessage>;
  // What people read.
  says: string;
  // Whom the cards say that the reply mentions, besides the text itself.
  tells?: string;
};
const fromSun = { from: sun, message: { sender: { id: 'u-sun', name: '孙七' } } };
const replies: Record<string, Reply> = {
  'the sender of the message is mentioned first': { says: '<ou_a_zhao> 正文', tells: '赵六' },
  'a sender who is no owner of the app is mentioned too': { ...fromSun, says: '<ou_a_sun> 正文', tells: '孙七' },
  'whom the draft mentions is not mentioned twice': {
    text: '请 @赵六 看',
    mentions: [{ id: 'u-zhao', name: '赵六' }],
    says: '请 <ou_a_zhao> 看',
  },
  'the name of the sender after an @ in the text mentions them there': {
    text: '收到，@赵六 请看',
    says: '收到，<ou_a_zhao> 请看',
    tells: '赵六',
  },
  'a longer name that starts with that of the sender is somebody else': {
    text: '@赵六六 请看',
    says: '<ou_a_zhao> @赵六六 请看',
    tells: '赵六',
  },
  'a longer name that starts with that of somebody mentioned is somebody else too': {
    text: '@赵六 和 @赵六六 请看',
    mentions: [{ id: 'u-zhao', name: '赵六' }],
    says: '<ou_a_zhao> 和 @赵六六 请看',
  },
  'only a place of its own mentions them, not a link or an address that has their name': {
    text: '@赵六 看 https://example.org/@赵六，a@赵六.com',
    says: '<ou_a_zhao> 看 https://example.org/@赵六，a@赵六.com',
    tells: '赵六',
  },
  'the mention does not break a list': { text: '1. 甲\n2. 乙', says: '<ou_a_zhao>\n1. 甲\n2. 乙', tells: '赵六' },
  'the owner is not mentioned in a reply to a message of their own': {
    from: me,
    message: { sender: { id: 'u-me', name: '所有者' }, own: true },
    says: '正文',
  },
  'nobody is mentioned in a direct chat': { message: { chatType: 'p2p', chatName: '赵六' }, says: '正文' },
};
for (const [name, { text = '正文', mentions = [], from, message, says, tells }] of Object.entries(replies)) {
  test(`a reply through Feishu: ${name}, and the cards show the text as the agent wrote it`, async (t) => {
    const f = fixture(t);
    f.message('m1', message, { from });
    await f.attach('m1');
    const id = await f.draft('reply', { messageId: 'm1', text, mentions });
    const shown = JSON.stringify(text).slice(1, -1);
    assert.ok(f.card().includes(`"${shown}"`));
    assert.equal(await f.send(id), undefined);
    assert.deepEqual(f.feishu.contents(), [says]);
    assert.ok(f.card().includes(`"${shown}"`));
    nothingBy(f, 'channel');
  });
  test(`the cards tell whom a reply mentions, whichever way it goes: ${name}`, async (t) => {
    for (const logins of [[login(appA)], []]) {
      const f = fixture(t, { logins });
      f.message('m1', message, { from });
      await f.attach('m1');
      const id = await f.draft('reply', { messageId: 'm1', text, mentions });
      const before = tells ? [`回复会 @ ${tells}`] : [];
      assert.deepEqual(f.card().match(/回复[^，"]*@[^，"]*/g) ?? [], before);
      const { notes = [] } = (await f.running.messages.waitingDrafts()).items[0];
      assert.deepEqual(
        notes.filter((x) => x.startsWith('回复')),
        before,
      );
      await f.send(id);
      assert.deepEqual(f.card().match(/回复[^，"]*@[^，"]*/g) ?? [], tells ? [`回复 @ 了 ${tells}`] : []);
    }
  });
}
test('a draft that the judgment sent says whom the reply mentioned', async (t) => {
  const f = fixture(t, { judge: true });
  f.message('m1');
  await f.attach('m1');
  const id = await f.draft('reply', { messageId: 'm1' });
  await f.running.messages.judge(id, { send: true, reason: '只是进度', dryRun: false });
  await f.flush();
  assert.match(f.card(), /回复 @ 了 赵六/);
});
test('once the text of a reply went out, what is left of it mentions nobody', async (t) => {
  const f = fixture(t);
  f.message('m1');
  await f.attach('m1');
  const id = await f.draft('reply', { messageId: 'm1', attachments: files });
  let sends = 0;
  f.feishu.fault = (step) => (step === 'send' && ++sends === 2 ? 'lost' : undefined);
  await f.send(id);
  assert.doesNotMatch(f.card(), /回复会 @/);
  assert.equal(await f.send(id), undefined);
  assert.match(f.card(), /回复 @ 了 赵六/);
});
test('the owner of the channel and the account of the login have to be one person, as far as a reply shows it', async (t) => {
  // The channel says whether the owner wrote the message, and Feishu who did.
  for (const [own, from] of [
    [true, zhao],
    [false, me],
  ] as const) {
    const f = fixture(t);
    f.message('m1', { own }, { from });
    await f.attach('m1');
    const id = await f.draft('reply', { messageId: 'm1' });
    assert.equal(await f.send(id), undefined);
    nothingBy(f, 'official');
    assert.match(f.receipt(id).notOfficial!, /不是同一个账号/);
  }
});
test('a second reply in a thread mentions the sender without looking for the message again', async (t) => {
  const f = fixture(t);
  await inThread(f);
  await f.send(await f.draft('reply', { messageId: 'm1' }));
  const steps = f.feishu.steps.length;
  assert.equal(await f.send(await f.draft('reply', { messageId: 'm1', text: '补充' })), undefined);
  assert.equal(f.feishu.contents().at(-1), '<ou_a_zhao> 补充');
  assert.ok(!f.feishu.steps.slice(steps).some((step) => step.startsWith('list')));
});

test('a message in a thread that is known without its sender is looked for again, to mention them', async (t) => {
  const f = fixture(t);
  await inThread(f);
  // Bridge stopped after it had recorded the message, and before its sender.
  f.running.ids.record({ app: 'cli_a', channel: 'fake-chat', kind: 'message' }, 'm1', 'om_m1', 'time');
  assert.equal(await f.send(await f.draft('reply', { messageId: 'm1' })), undefined);
  assert.deepEqual(f.feishu.contents(), ['<ou_a_zhao> 正文']);
});

// ---- what cannot be matched is not guessed

const mention = { text: '@赵六 请看', mentions: [{ id: 'u-1', name: '赵六' }] };
type Case = { reason: RegExp; op?: 'reply' | 'send'; request?: object; given: (f: Fixture) => void | Promise<void> };
const unmatched: Record<string, Case> = {
  'the channel does not name the chat': {
    reason: /所有者通道没有给出这个聊天的官方 ID/,
    given: (f) => void (f.channel.chats['chat-1'] = { ...chat, openChatId: undefined }),
  },
  'no message was sent at that time': {
    reason: /没有找到被引用的消息/,
    op: 'reply',
    given: async (f) => {
      f.message('m1');
      f.channel.messages.m1.at += 1;
      await f.attach('m1');
    },
  },
  'two messages were sent at that time': {
    reason: /不止一条/,
    op: 'reply',
    given: async (f) => {
      const { at } = f.message('m1');
      f.message('m2', { at });
      await f.attach('m1');
    },
  },
  'the message was withdrawn': {
    reason: /已经撤回/,
    op: 'reply',
    given: async (f) => {
      const at = f.now() - 60000;
      f.channel.messages.m1 = { ...chat, messageId: 'm1', sender: { id: 'u', name: '赵六' }, at, text: '原消息' };
      f.feishu.put('oc_1', { id: 'om_m1', at, deleted: true });
      await f.attach('m1');
    },
  },
  'the message is one of a bot, whom the channel would mention': {
    reason: /没有给出被引用消息的发送人/,
    op: 'reply',
    given: async (f) => {
      const at = f.now() - 60000;
      f.channel.messages.m1 = { ...chat, messageId: 'm1', sender: { id: 'u-bot', name: '小助手' }, at, text: '原消息' };
      f.feishu.put('oc_1', { id: 'om_m1', at });
      await f.attach('m1');
    },
  },
  'a thread hangs under the message, into which Feishu would put the reply': {
    reason: /只能回复到话题里/,
    op: 'reply',
    given: async (f) => {
      f.message('m1', {}, { thread: 'omt_1' });
      await f.attach('m1');
    },
  },
  'the channel does not name the root of the thread': {
    reason: /话题的第一条消息/,
    op: 'reply',
    given: async (f) => {
      f.message('m1', { inThread: true }, { thread: 'omt_1' });
      await f.attach('m1');
    },
  },
  'the root of the thread is not there': {
    reason: /没有找到话题的第一条消息/,
    op: 'reply',
    given: async (f) => {
      f.message('m1', { inThread: true, root: { messageId: 'root-1', at: f.now() - 90000 } }, { thread: 'omt_1' });
      await f.attach('m1');
    },
  },
  'two messages of the thread were sent at that time': {
    reason: /不止一条/,
    op: 'reply',
    given: async (f) => {
      await inThread(f);
      f.feishu.put('omt_1', { id: 'om_twin', at: f.channel.messages.m1.at, from: sun });
    },
  },
  'nobody in the chat has the name': {
    reason: /群成员里没有找到 赵六/,
    request: mention,
    given: (f) => void (f.feishu.members.oc_1 = [sun]),
  },
  'two people in the chat have the name': {
    reason: /群成员里有不止一位 赵六/,
    request: mention,
    // The other one is not on the first page of the members.
    given: (f) =>
      void (f.feishu.members.oc_1 = [
        zhao,
        ...Array.from({ length: 150 }, (_, i) => ({ name: `同事 ${i}`, id: `n${i}` })),
        { ...zhao, id: 'namesake' },
      ]),
  },
  'the one who has the name is known as somebody else': {
    reason: /群成员里没有找到 赵六/,
    op: 'reply',
    request: mention,
    given: async (f) => {
      f.message('m1');
      await f.attach('m1');
    },
  },
  'the text does not fit into one message of Feishu': {
    reason: /正文太长/,
    request: { text: '短\n'.repeat(1500) },
    given: () => {},
  },
  'Feishu does not let the owner read the chat': {
    reason: /230002/,
    op: 'reply',
    given: async (f) => {
      f.message('m1');
      await f.attach('m1');
      f.feishu.fault = (step) =>
        step.startsWith('list') ? { status: 400, body: { code: 230002, msg: 'out of the chat' } } : undefined;
    },
  },
  'Feishu does not take a file': {
    reason: /文件 季度报告.pdf.*234006/,
    request: { attachments: files },
    given: (f) =>
      void (f.feishu.fault = (step) =>
        step === 'upload file' ? { status: 400, body: { code: 234006, msg: 'too large' } } : undefined),
  },
};
for (const [name, { reason, op = 'send', request, given }] of Object.entries(unmatched))
  test(`${name}: the whole draft goes through the channel behind the prefix, and the card says why`, async (t) => {
    const f = fixture(t);
    await given(f);
    const id = await f.draft(op, { ...(op === 'reply' && { messageId: 'm1' }), ...request });
    const { text } = f.deliveryOf(id).body as { text: string };
    assert.equal(await f.send(id), undefined);
    nothingBy(f, 'official');
    assert.equal(f.channel.seen[0], agentPrefix + text);
    assert.equal(f.channel.seen.length, (request && 'attachments' in request ? files.length : 0) + 1);
    const { notOfficial, official, prefixed } = f.receipt(id);
    assert.match(notOfficial!, reason);
    assert.deepEqual([official, prefixed], [undefined, true]);
    assert.ok(f.card().includes('没有走飞书官方接口：' + notOfficial));
    assert.ok(f.card().includes(JSON.stringify(agentPrefix + text).slice(1, -1)));
    assert.doesNotMatch(f.card(), /飞书会标明/);
  });

// What Feishu and the channel say when something of their answer is missing or is not what it should be. om_m1 is the message that the draft
// quotes, sent by 赵六.
const listed =
  (more: object = {}) =>
  (at: number) => ({
    message_id: 'om_m1',
    create_time: String(at),
    sender: { id: 'ou_a_zhao', id_type: 'open_id', sender_type: 'user' },
    ...more,
  });
type Answer = (at: number) => object;
const inList =
  (item: Answer, rest: object = { has_more: false }): Answer =>
  (at) => ({ items: [item(at)], ...rest });
const incomplete: Record<string, { step: string; data: Answer; mentions?: true }> = {
  'the history has more, and no way to read it': { step: 'list chat', data: inList(listed(), { has_more: true }) },
  'the history never ends': { step: 'list chat', data: inList(listed(), { has_more: true, page_token: 'same' }) },
  'the history does not say whether there is more': { step: 'list chat', data: inList(listed(), {}) },
  'the history has no messages at all': { step: 'list chat', data: () => ({ has_more: false }) },
  'the message has no id': { step: 'list chat', data: inList(listed({ message_id: undefined })) },
  'the id of the message is no string': { step: 'list chat', data: inList(listed({ message_id: 1 })) },
  'another message of the history has no time': {
    step: 'list chat',
    data: (at) => ({
      items: [listed()(at), listed({ message_id: 'om_x', create_time: undefined })(at)],
      has_more: false,
    }),
  },
  'the message has no sender': { step: 'list chat', data: inList(listed({ sender: undefined })) },
  'the sender is named by another kind of id': {
    step: 'list chat',
    data: inList(listed({ sender: { id: 'on_zhao', id_type: 'union_id', sender_type: 'user' } })),
  },
  'the members have more, and no way to read it': {
    step: 'members',
    data: () => ({ items: [{ member_id: 'ou_a_sun', name: '孙七' }], has_more: true }),
    mentions: true,
  },
  'a member has no name': {
    step: 'members',
    data: () => ({ items: [{ member_id: 'ou_a_sun', name: '孙七' }, { member_id: 'ou_a_x' }], has_more: false }),
    mentions: true,
  },
  'the member has another kind of id': {
    step: 'members',
    data: () => ({ items: [{ member_id: 'on_sun', name: '孙七' }], has_more: false }),
    mentions: true,
  },
};
for (const [name, { step, data, mentions }] of Object.entries(incomplete))
  test(`${name}: nothing is matched, and the draft goes through the channel`, async (t) => {
    const f = fixture(t);
    const { at } = f.message('m1');
    await f.attach('m1');
    f.feishu.fault = (now) => (now === step ? { status: 200, body: { code: 0, data: data(at) } } : undefined);
    const sun = { text: '@孙七 看', mentions: [{ id: 'u-sun', name: '孙七' }] };
    const id = await f.draft('reply', { messageId: 'm1', ...(mentions && sun) });
    assert.equal(await f.send(id), undefined);
    nothingBy(f, 'official');
    assert.equal(f.channel.seen.length, 1);
    assert.ok(f.receipt(id).notOfficial);
  });
test('a message of which Feishu does not say that a known person sent it is not taken for theirs', async (t) => {
  const f = fixture(t);
  f.message('m1');
  await f.attach('m1');
  assert.equal(await f.send(await f.draft('reply', { messageId: 'm1' })), undefined);
  const { at } = f.message('m2', { at: f.now() - 30000 });
  await f.attach('m2');
  f.feishu.fault = (step) =>
    step === 'list chat'
      ? { status: 200, body: { code: 0, data: inList(listed({ message_id: 'om_m2', sender: undefined }))(at) } }
      : undefined;
  const id = await f.draft('reply', { messageId: 'm2' });
  assert.equal(await f.send(id), undefined);
  assert.deepEqual([f.feishu.contents(), f.channel.seen], [['<ou_a_zhao> 正文'], [agentPrefix + '正文']]);
});
test('a thread whose messages cannot be read to the end has no match, though one was sent at that time', async (t) => {
  const f = fixture(t);
  await inThread(f);
  const { at } = f.channel.messages.m1;
  f.feishu.fault = (step) =>
    step === 'list thread'
      ? { status: 200, body: { code: 0, data: inList(listed(), { has_more: true })(at) } }
      : undefined;
  const id = await f.draft('reply', { messageId: 'm1' });
  assert.equal(await f.send(id), undefined);
  nothingBy(f, 'official');
  assert.ok(f.receipt(id).notOfficial);
});
test('the id of a chat is the one that the channel gives with the draft, and none from before stands in for it', async (t) => {
  const f = fixture(t);
  f.feishu.members.oc_2 = [zhao];
  for (const openChatId of ['oc_1', 'oc_2', undefined, 7, 'chat-1']) {
    f.channel.chats['chat-1'] = { ...chat, openChatId: openChatId as string | undefined };
    assert.equal(await f.send(await f.draft('send', {})), undefined);
  }
  assert.deepEqual(
    f.feishu.seen.map((x) => x.chat),
    ['oc_1', 'oc_2'],
  );
  assert.equal(f.channel.seen.length, 3);
});
test('while nobody knows whose ids a draft holds, right after Bridge started, nothing is matched, and a card from before is good again afterwards', async (t) => {
  const f = fixture(t);
  // The person whom the group calls 孙七 is somebody else for the channel than the one whom the draft mentions.
  f.running.ids.record({ app: 'cli_a', channel: 'fake-chat', kind: 'user' }, 'u-other', 'ou_a_sun', 'sender');
  const id = await f.draft('send', { text: '@孙七 看', mentions: [{ id: 'u-sun', name: '孙七' }] });
  f.message('m1');
  await f.attach('m1');
  const reply = await f.draft('reply', { messageId: 'm1' });
  const card = newest(f);
  f.channel.name = null;
  await f.restart();
  assert.equal(await f.send(id), undefined);
  assert.deepEqual([f.feishu.steps, f.channel.seen], [[], [agentPrefix + '@孙七 看']]);
  assert.match(f.receipt(id).notOfficial!, /所有者通道还没有连上/);
  assert.equal(await f.clickSend(card), outdated);
  f.channel.name = 'fake-chat';
  assert.equal(await f.clickSend(card), '正在发送');
  assert.ok(f.receipt(reply).official);
});
test('a match that contradicts what was known sends the draft through the channel and forgets both, and the next draft finds out again', async (t) => {
  // Each time the draft answers m1, of u-zhao, which Feishu has as om_m1 from ou_a_zhao.
  const known: Record<string, { kind: 'message' | 'user'; id: string; official: string }> = {
    'the sender was somebody else': { kind: 'user', id: 'u-zhao', official: 'ou_a_sun' },
    'somebody else was that person': { kind: 'user', id: 'u-other', official: 'ou_a_zhao' },
    'the message was another one': { kind: 'message', id: 'm1', official: 'om_other' },
    'another message was that one': { kind: 'message', id: 'm0', official: 'om_m1' },
  };
  for (const [name, { kind, id: other, official }] of Object.entries(known)) {
    const f = fixture(t);
    f.message('m1', { text: '保密的原文' });
    await f.attach('m1');
    const realm = { app: 'cli_a', channel: 'fake-chat', kind };
    f.running.ids.record(realm, other, official, 'time');
    const id = await f.draft('reply', { messageId: 'm1' });
    const logs = f.store.data.logs.length;
    assert.equal(await f.send(id), undefined);
    nothingBy(f, 'official');
    assert.match(f.receipt(id).notOfficial!, /和以前查到的不一致/, name);
    const right = kind === 'user' ? ['u-zhao', 'ou_a_zhao'] : ['m1', 'om_m1'];
    assert.deepEqual([f.running.ids.of(realm, other), f.running.ids.of(realm, right[0])], [undefined, undefined], name);
    const said = JSON.stringify(f.store.data.logs.slice(logs).filter((x) => /官方 ID/.test(JSON.stringify(x))));
    assert.match(said, /不一致/);
    assert.doesNotMatch(said, /赵六|孙七|保密|正文/);
    assert.equal(await f.send(await f.draft('reply', { messageId: 'm1', text: '再说一句' })), undefined);
    assert.deepEqual(f.feishu.contents(), ['<ou_a_zhao> 再说一句']);
    assert.equal(f.running.ids.of(realm, right[0]), right[1]);
  }
});

test('a draft names each person in a place of its own; one from before that does not is not guessed at', async (t) => {
  const f = fixture(t);
  const namesake = [...mention.mentions, { id: 'u-2', name: '赵六' }];
  const refusals: [object, RegExp][] = [
    [{ ...mention, text: '@赵六看一下' }, /正文里的 @赵六/],
    [{ ...mention, text: '看 https://example.org/@赵六' }, /正文里的 @赵六/],
    [{ ...mention, mentions: namesake }, /不止一个人叫 赵六/],
  ];
  for (const [request, reason] of refusals) await assert.rejects(f.draft('send', request), reason);
  for (const body of [
    { ...mention, text: '@赵六六 看一下' },
    { ...mention, mentions: namesake },
  ]) {
    const id = await f.oldDraft(body);
    assert.equal(await f.send(id), undefined);
    assert.match(f.receipt(id).notOfficial!, /正文里的 @赵六 对不上唯一的人/);
  }
  nothingBy(f, 'official');
});
test('a text that the owner changed mentions only whom it still names in full', async (t) => {
  const both = [
    { id: 'u-zhao', name: '赵六' },
    { id: 'u-other', name: '赵六六' },
  ];
  const edits = [
    { from: '@赵六 请确认', mentions: [both[0]], to: '@赵六六 请确认', says: '@赵六六 请确认', left: [] },
    {
      from: '@赵六 @赵六六 请确认',
      mentions: both,
      to: '@赵六六 看一下，也请@赵六六确认',
      says: '<ou_a_other> 看一下，也请@赵六六确认',
      left: [both[1]],
    },
  ];
  for (const { from, mentions, to, says, left } of edits)
    for (const logins of [undefined, []]) {
      const f = fixture(t, { logins });
      f.feishu.members.oc_1 = [zhao, { name: '赵六六', id: 'other' }];
      const id = await f.draft('send', { text: from, mentions });
      assert.equal(await f.send(id, to), undefined);
      if (logins) assert.deepEqual(f.channel.asked.at(-1)!.params.mentions, left);
      else assert.deepEqual(f.feishu.contents(), [says]);
    }
});

test('a reason to go through the channel that is known beforehand is on the card before the first send', async (t) => {
  const reasons: [RegExp, (f: Fixture) => void, object?][] = [
    [
      /^发送走所有者通道：所有者通道没有给出这个聊天的官方 ID$/,
      (f) => void (f.channel.chats['chat-1'] = { ...chat, openChatId: undefined }),
    ],
    [/^发送走所有者通道：飞书登录已失效/, (f) => f.running.changeLogins([login(appA, { invalid: true })])],
    [/^发送走所有者通道：正文太长/, () => {}, { text: '短\n'.repeat(1500) }],
  ];
  for (const [reason, given, request = {}] of reasons) {
    const f = fixture(t);
    given(f);
    const id = await f.draft('send', request);
    const { notes, prefix } = (await f.running.messages.waitingDrafts()).items[0];
    assert.match(notes![0], reason);
    assert.equal(prefix, agentPrefix);
    assert.ok(f.card().includes(`"${notes![0]}"`));
    f.running.messages.click(appA, {
      messageId: 'om_dm_1',
      operator: { openId: appA.allowedUsers[0] },
      action: { value: { draft: 'edit', deliveryId: id } },
    });
    await f.flush();
    assert.ok(f.card().includes(`"${notes![0]}"`), 'also while the text is changed');
    // Nobody sent it, so nothing is said of a way that it took.
    await f.running.messages.decide(id, { action: 'drop' });
    await f.flush();
    assert.doesNotMatch(f.card(), /所有者通道|官方接口/);
  }
});
test('a text that is taken fits on its card with the longest reason to go through the channel', async (t) => {
  const missing = Array.from({ length: 40 }, (_, i) => `im:message.some_permission_with_a_long_name_${i}`);
  const f = fixture(t, { logins: [{ ...login(appA), missing: missing as never[] }] });
  f.message('m1');
  await f.attach('m1');
  let [taken, refused] = [1, 30000];
  while (refused - taken > 1) {
    const length = Math.floor((taken + refused) / 2);
    const isTaken = await f.draft('reply', { messageId: 'm1', text: '长'.repeat(length) }).then(
      () => true,
      () => false,
    );
    if (isTaken) taken = length;
    else refused = length;
  }
  await f.draft('reply', { messageId: 'm1', text: '长'.repeat(taken) });
  assert.match(f.card(), /发送走所有者通道：缺少权限/);
  assert.ok(fits(f.cards.at(-1)!));
});
test('what the owner did not confirm, and what needs the message id of the channel, goes through the channel, and nothing is said about it', async (t) => {
  const f = fixture(t, { judge: true });
  const judged = await f.draft('send', {});
  await f.running.messages.judge(judged, { send: true, reason: '只是进度', dryRun: false });
  await f.flush();
  assert.equal(f.receipt(judged).notOfficial, undefined);
  assert.doesNotMatch(f.card(), /官方接口|标明/);
  const asked = await f.draft('send', { text: '见 https://example.com/doc', docAccess: 'view' });
  await f.running.messages.judge(asked, { send: false, reason: '要问', dryRun: false });
  assert.match(f.card(), /【Agent 消息】见/);
  assert.doesNotMatch(f.card(), /官方接口|标明/);
  await f.send(asked);
  assert.equal(f.receipt(asked).notOfficial, undefined);
  assert.doesNotMatch(f.card(), /官方接口|标明/);
  assert.equal(f.channel.asked.at(-1)!.method, 'ownerDocAccess');
  nothingBy(f, 'official');
  assert.deepEqual(f.feishu.steps, []);
});
test('a login that does not work any more sends through the channel and says so', async (t) => {
  const f = fixture(t, { logins: [login(appA, { invalid: true })] });
  const id = await f.draft('send', {});
  assert.equal(await f.send(id), undefined);
  assert.match(f.receipt(id).notOfficial!, /飞书登录已失效/);
  // The login looks valid until Feishu refuses to renew it.
  const g = fixture(t, { logins: [login(appA, { expired: true })] });
  g.feishu.fault = (step) =>
    step === 'renew' ? { status: 400, body: { code: 20064, error: 'invalid_grant' } } : undefined;
  const late = await g.draft('send', {});
  assert.equal(await g.send(late), undefined);
  assert.match(g.receipt(late).notOfficial!, /飞书登录已失效/);
  for (const x of [f, g]) assert.deepEqual([x.feishu.seen.length, x.channel.seen], [0, [agentPrefix + '正文']]);
});
test('without a login nothing is asked of Feishu and nothing is said about it', async (t) => {
  const f = fixture(t, { logins: [] });
  await inThread(f);
  const id = await f.draft('reply', { messageId: 'm1', ...mention, attachments: files });
  assert.doesNotMatch(f.card(), /官方|标明/);
  assert.equal(await f.send(id), undefined);
  assert.deepEqual(f.feishu.steps, []);
  assert.doesNotMatch(f.card(), /官方|标明/);
  assert.deepEqual(f.receipt(id), {
    messageId: 'sent-1',
    at: f.now(),
    owner: '所有者',
    threadRoot: 'root-1',
    prefixed: true,
    attachments: ['sent-2', 'sent-3'],
  });
  assert.deepEqual(
    f.channel.asked.map((x) => x.method),
    ['ownerMessage', 'ownerReply', 'ownerImage', 'ownerFile'],
  );
});

test('the channel is asked for the ids of the open platform only when the app of the topic has a login that works', async (t) => {
  const cases: [string, Options['logins'], object][] = [
    ['no login', [], {}],
    ['only another app has one', [login(appB)], {}],
    ['a login that does not work any more', [login(appA, { invalid: true })], {}],
    ['a login that works', [login(appA)], { officialIds: true }],
  ];
  for (const [name, logins, more] of cases) {
    const f = fixture(t, { logins });
    f.message('m1');
    await f.attach('m1');
    await f.draft('send', {});
    assert.deepEqual(
      f.channel.asked,
      [
        { method: 'ownerMessage', params: { messageId: 'm1', ...more } },
        { method: 'ownerChat', params: { chatId: 'chat-1', ...more } },
      ],
      name,
    );
  }
});

// ---- what goes out is what the owner saw

const outdated = '内容或发送方式已经变了，请看最新的卡片';
const newest = (f: Fixture) => f.cards.at(-1)!;
type Change = {
  logins?: Options['logins'];
  request?: object;
  given: (f: Fixture, id: string) => unknown;
  goes: string[];
};
const other = { ...login(appA), openId: appA.allowedUsers[1] };
const lost: Fault = 'lost';
// What changed after a card, or the list of the web page, showed the draft 正文, and what goes out once the owner saw the new state.
const changes: Record<string, Change> = {
  'the owner changed the text, which was refused': {
    given: async (f, id) => {
      f.feishu.fault = (step) => (step === 'send' ? { status: 400, body: { code: 230020, msg: 'no' } } : undefined);
      await f.send(id, '改过的');
    },
    goes: [agentPrefix + '改过的'],
  },
  'the text may have gone out': {
    given: async (f, id) => {
      f.feishu.fault = (step) => (step === 'send' ? lost : undefined);
      await f.send(id);
    },
    goes: ['正文'],
  },
  'the text went out, and its attachments did not': {
    request: { attachments: files },
    given: async (f, id) => {
      let sends = 0;
      f.feishu.fault = (step) => (step === 'send' && ++sends === 2 ? { status: 400, body: { code: 1 } } : undefined);
      await f.send(id);
    },
    goes: ['正文', 'image_key', 'file_key'],
  },
  'Feishu refused it, so that it goes through the channel': {
    given: async (f, id) => {
      f.feishu.fault = (step) => (step === 'send' ? { status: 400, body: { code: 230020, msg: 'no' } } : undefined);
      await f.send(id);
    },
    goes: [agentPrefix + '正文'],
  },
  'another account of the same name logged in': { given: (f) => f.running.changeLogins([other]), goes: ['正文'] },
  'the login is gone': { given: (f) => f.running.changeLogins([]), goes: [agentPrefix + '正文'] },
  'the login does not work any more': {
    given: (f) => f.running.changeLogins([login(appA, { invalid: true })]),
    goes: [agentPrefix + '正文'],
  },
  'somebody logged in': {
    logins: [],
    given: (f) => f.running.changeLogins([login(appA)]),
    goes: ['正文'],
  },
  'the owner changed the text, which the channel refused': {
    logins: [],
    given: async (f, id) => {
      f.channel.fails = coded('channel_refused', 'no');
      await f.send(id, '改过的');
    },
    goes: [agentPrefix + '改过的'],
  },
  'the text may have gone out through the channel': {
    logins: [],
    given: async (f, id) => {
      f.channel.fails = coded('channel_unreachable', '');
      await f.send(id);
    },
    goes: [agentPrefix + '正文'],
  },
};
for (const [name, { logins, request = {}, given, goes }] of Object.entries(changes))
  for (const where of ['card', 'web page', 'form'])
    test(`${name}: what the ${where} showed before does not send it, and what it shows then does`, async (t) => {
      const f = fixture(t, { logins });
      const id = await f.draft('send', request);
      const { version } = (await f.running.messages.waitingDrafts()).items[0];
      const old = newest(f);
      await given(f, id);
      f.feishu.fault = () => undefined;
      f.channel.fails = undefined;
      // The update of the card did not get through, and the owner comes back to it after the hour for which Feishu knows a uuid.
      f.advance(2 * 3600000);
      const [drawn, seen] = [f.cards.length, f.feishu.seen.length + f.channel.seen.length];
      if (where === 'web page')
        await assert.rejects(f.running.messages.decide(id, { action: 'send', version }), {
          code: 'changed',
          message: outdated,
        });
      else assert.equal(await f.clickSend(old, where === 'form' ? '填在旧表单里的' : undefined), outdated);
      await f.flush();
      assert.equal(f.feishu.seen.length + f.channel.seen.length, seen);
      assert.ok(f.cards.length > drawn, 'the card is brought up to date');
      if (where === 'web page') assert.equal(await f.send(id), undefined);
      else assert.equal(await f.clickSend(newest(f)), '正在发送');
      assert.equal(f.deliveryOf(id).state, 'delivered');
      assert.deepEqual([...f.feishu.contents(), ...f.channel.seen].slice(-goes.length), goes);
    });
test('a send of the web page that is refused as out of date also closes the form of the card, so that the agent can take the draft back', async (t) => {
  const f = fixture(t);
  const id = await f.draft('send', {});
  const { version } = (await f.running.messages.waitingDrafts()).items[0];
  const value: ButtonValue = { ...sendButton(newest(f))!, draft: 'edit' };
  await f.clickSend({}, undefined, value);
  f.running.changeLogins([]);
  await assert.rejects(f.running.messages.decide(id, { action: 'send', version }), { code: 'changed' });
  await f.flush();
  assert.doesNotMatch(f.card(), /"tag":"form"/);
  await f.ask('withdraw', { draftId: id });
  assert.equal(f.deliveryOf(id).state, 'rejected');
});
test('a card stays good while nothing changes, whatever Bridge draws again and through a restart, and its form sends what the owner writes', async (t) => {
  for (const logins of [undefined, []]) {
    const f = fixture(t, { logins });
    const first = await f.draft('send', {});
    const firstCard = newest(f);
    const second = await f.draft('send', { text: '另一条' });
    const secondCard = newest(f);
    await f.restart();
    // The same account renewed its login meanwhile.
    if (!logins) f.running.changeLogins([login(appA, { expired: true })]);
    assert.equal(await f.clickSend(firstCard), '正在发送');
    f.running.messages.click(appA, {
      messageId: 'om_dm_2',
      operator: { openId: appA.allowedUsers[0] },
      action: { value: { ...sendButton(secondCard)!, draft: 'edit' } },
    });
    await f.flush();
    assert.equal(await f.clickSend(newest(f), '改过的'), '正在发送');
    assert.deepEqual(
      [first, second].map((id) => f.deliveryOf(id).state),
      ['delivered', 'delivered'],
    );
    assert.deepEqual(
      logins ? f.channel.seen : f.feishu.contents(),
      logins ? [agentPrefix + '正文', agentPrefix + '改过的'] : ['正文', '改过的'],
    );
  }
});
test('a card of a version before this one sends a draft that is as it was drafted, by the way that such a card knows', async (t) => {
  // Such a card says nothing of a version, and always shows the way through the channel.
  const old = (id: string): ButtonValue => ({ draft: 'send', deliveryId: id, render: 1 });
  const f = fixture(t, { logins: [] });
  const id = await f.draft('send', {});
  assert.equal(await f.clickSend({}, undefined, old(id)), '正在发送');
  assert.deepEqual(f.channel.seen, [agentPrefix + '正文']);

  const cases: Record<string, (g: Fixture, id: string) => unknown> = {
    'a text that may have gone out': async (g, id) => {
      g.channel.fails = coded('channel_unreachable', '');
      await g.send(id);
    },
    'a text that the owner changed': async (g, id) => {
      g.channel.fails = coded('client_offline', '');
      await g.send(id, '改过的');
    },
    'a draft that goes out by Feishu now': (g) => g.running.changeLogins([login(appA)]),
  };
  for (const [name, given] of Object.entries(cases)) {
    const g = fixture(t, { logins: [] });
    const id = await g.draft('send', {});
    await given(g, id);
    g.channel.fails = undefined;
    assert.equal(await g.clickSend({}, undefined, old(id)), outdated, name);
    assert.deepEqual([g.channel.seen, g.feishu.seen], [[], []], name);
    assert.equal(await g.clickSend(newest(g)), '正在发送', name);
    assert.equal(g.deliveryOf(id).state, 'delivered');
  }
});

// ---- never twice, never by two ways

// A draft that takes every step: the login is renewed, the message is in a thread, a person is found by the name, and there are attachments.
async function everything(t: TestContext) {
  const f = fixture(t, { logins: [login(appA, { expired: true })] });
  await inThread(f);
  const text = '@孙七 请看';
  const id = await f.draft('reply', {
    messageId: 'm1',
    text,
    mentions: [{ id: 'u-sun', name: '孙七' }],
    attachments: files,
  });
  return { f, id };
}
test('wherever a send is cut, sending again sends only the rest and by the same way, and only a message that Feishu was asked to send is said to have gone out perhaps', async (t) => {
  const whole = await everything(t);
  assert.equal(await whole.f.send(whole.id), undefined);
  const { steps } = whole.f.feishu;
  assert.deepEqual(
    new Set(steps),
    new Set(['renew', 'list chat', 'list thread', 'members', 'upload image', 'upload file', 'send']),
  );
  assert.equal(steps.indexOf('send'), steps.length - 3, 'everything is found and uploaded before the first message');
  const faults: Fault[] = ['lost', 'unanswered', 'stuck', 'stuckAfter', { status: 500, body: { code: 1, msg: 'x' } }];
  for (const [at, step] of steps.entries())
    for (const fault of faults)
      await t.test(`${step} (${at}): ${typeof fault === 'string' ? fault : 'an error of the server'}`, async (t) => {
        const { f, id } = await everything(t);
        f.feishu.fault = (_step, i) => (i === at ? fault : undefined);
        const stuck = fault === 'stuck' || fault === 'stuckAfter';
        if (stuck) {
          await f.sendStuck(id);
          await f.restart();
        } else await f.send(id);
        // A step before the first message either fails the official way, and all goes through the channel, or is cut by the stop.
        const waits = f.deliveryOf(id).state === 'failed';
        assert.equal(waits, stuck || step === 'send');
        if (waits) assert.equal(unsure.test(await f.failure(id)), step === 'send');
        if (waits) assert.equal(await f.send(id), undefined);
        assert.equal(f.deliveryOf(id).state, 'delivered');
        const byChannel = f.channel.seen.length > 0;
        assert.equal(byChannel, !stuck && step !== 'send');
        if (byChannel) {
          assert.deepEqual(f.channel.seen, [agentPrefix + '@孙七 请看', '截图.png', '季度报告.pdf']);
          nothingBy(f, 'official');
        } else assert.deepEqual(f.feishu.contents(), ['<ou_a_zhao> <ou_a_sun> 请看', 'image_key', 'file_key']);
      });
});
test('a stop between any two writes of what went out sends nothing twice', async (t) => {
  // The record as it is after each write, from which a later start goes on.
  const { f, id } = await everything(t);
  const { key } = f.deliveryOf(id);
  const record = f.outbox.record.bind(f.outbox);
  let writes = 0;
  f.outbox.record = (k, p) => {
    record(k, p);
    writes += 1;
  };
  assert.equal(await f.send(id), undefined);
  for (let stop = 1; stop <= writes; stop++) {
    const g = await everything(t);
    const write = g.f.outbox.record.bind(g.f.outbox);
    let n = 0;
    // From then on the process is gone: nothing it does is written, or reaches Feishu.
    g.f.outbox.record = (k, p) => {
      if (n === stop) return;
      write(k, p);
      if (++n === stop) g.f.feishu.fault = () => 'stuck';
    };
    await g.f.sendStuck(g.id);
    g.f.outbox.record = write;
    g.f.feishu.fault = () => undefined;
    await g.f.restart();
    if (g.f.deliveryOf(g.id).state !== 'delivered')
      assert.equal(await g.f.send(g.id), undefined, `after write ${stop}`);
    assert.deepEqual(
      g.f.feishu.contents(),
      ['<ou_a_zhao> <ou_a_sun> 请看', 'image_key', 'file_key'],
      `after write ${stop}`,
    );
    nothingBy(g.f, 'channel');
  }
  assert.equal(f.outbox.progress(key).route, undefined, 'the record goes once the draft went out');
});
test('a version that knows only the channel cannot read what went out by Feishu, and so sends none of it again', async (t) => {
  const f = fixture(t);
  // Such a version stops when the record of a draft is no JSON (see progress in outbox.ts).
  const readable = (id: string) => {
    const record = fs.readFileSync(path.join(f.dir, 'outbox', f.deliveryOf(id).key + '.json'), 'utf8');
    try {
      return Boolean(JSON.parse(record));
    } catch {
      return false;
    }
  };
  let sends = 0;
  f.feishu.fault = (step) => (step === 'send' && ++sends === 2 ? 'lost' : undefined);
  const begun = await f.draft('send', { attachments: files });
  await f.send(begun);
  const open = await f.draft('send', { text: '没有回答' });
  f.feishu.fault = (step) => (step === 'send' ? 'unanswered' : undefined);
  await f.send(open);
  assert.deepEqual([begun, open].map(readable), [false, false]);
  // Nothing of these went out, and the channel can send them.
  const refused = await f.draft('send', { text: '被拒绝' });
  f.feishu.fault = (step) => (step === 'send' ? { status: 400, body: { code: 230027, msg: 'no' } } : undefined);
  await f.send(refused);
  const stopped = await f.draft('send', { text: '没有开始', attachments: files });
  f.feishu.fault = (step) => (step === 'upload file' ? 'stuck' : undefined);
  await f.sendStuck(stopped);
  assert.deepEqual([refused, stopped].map(readable), [true, true]);
  // This version reads them all.
  f.feishu.fault = () => undefined;
  await f.restart();
  for (const id of [begun, open, refused, stopped]) assert.equal(await f.send(id), undefined);
  assert.deepEqual(f.feishu.contents(), [
    '正文',
    '没有回答',
    'image_key',
    'file_key',
    '没有开始',
    'image_key',
    'file_key',
  ]);
  assert.deepEqual(f.channel.seen, [agentPrefix + '被拒绝']);
});
test('what a version that knows only the channel went on with stays with the channel when this version is back', async (t) => {
  // Bridge stops while the way is chosen, or right after it was, and the older version sends the text through the channel.
  for (const step of ['upload file', 'send'])
    for (const answered of [true, false]) {
      const f = fixture(t);
      const id = await f.draft('send', { attachments: files });
      const { key } = f.deliveryOf(id);
      const file = path.join(f.dir, 'outbox', key + '.json');
      // The last record that such a version can read.
      let record = '';
      const write = f.outbox.record.bind(f.outbox);
      f.outbox.record = (k, p) => {
        write(k, p);
        const written = fs.readFileSync(file, 'utf8');
        if (written.startsWith('{')) record = written;
      };
      f.feishu.fault = (now) => (now === step ? 'stuck' : undefined);
      await f.sendStuck(id);
      f.outbox.record = write;
      await f.restart();
      const text = { messageId: 'sent-1', at: f.now(), owner: '所有者' };
      const more = answered ? { text, prefixed: true } : { unanswered: { id: key, reason: '所有者通道没有响应' } };
      fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(record), ...more }));
      f.feishu.fault = () => undefined;
      await f.restart();
      const before = f.feishu.seen.length;
      assert.equal(await f.send(id), undefined);
      assert.equal(f.feishu.seen.length, before);
      const rest = ['截图.png', '季度报告.pdf'];
      assert.deepEqual(f.channel.seen, answered ? rest : [agentPrefix + '正文', ...rest]);
    }
});
test('a draft stays on the way that it began, whatever changes before it is sent again', async (t) => {
  // Refused by Feishu, and the login is gone when the owner tries again.
  const f = fixture(t);
  const id = await f.draft('send', { attachments: files });
  let sends = 0;
  f.feishu.fault = (step) =>
    step === 'send' && ++sends === 2 ? { status: 400, body: { code: 230020, msg: 'rate' } } : undefined;
  assert.match((await f.send(id))!, /^发送失败：正文已发出，图片 截图.png 没有发出去：.*230020/);
  f.saveLogins([]);
  await f.restart();
  assert.match((await f.send(id))!, /^发送失败：正文已发出，其余没有发出去：.*请先授权登录/);
  assert.doesNotMatch(f.card(), /【Agent 消息】/);
  nothingBy(f, 'channel');
  f.saveLogins([login(appA)]);
  await f.restart();
  assert.equal(await f.send(id), undefined);
  assert.deepEqual(f.feishu.contents(), ['正文', 'image_key', 'file_key']);
  nothingBy(f, 'channel');

  // Begun through the channel without a login, which there is when the owner tries again.
  const g = fixture(t, { logins: [] });
  const other = await g.draft('send', {});
  g.channel.fails = coded('client_offline', 'offline');
  await g.send(other);
  g.saveLogins([login(appA)]);
  g.channel.fails = undefined;
  await g.restart();
  assert.equal(await g.send(other), undefined);
  assert.deepEqual(g.channel.seen, [agentPrefix + '正文']);
  nothingBy(g, 'official');
});
test('when Feishu refuses the first message, the next send goes through the channel, and the cards say so before and after', async (t) => {
  const f = fixture(t);
  const id = await f.draft('send', { attachments: files });
  f.feishu.fault = (step) =>
    step === 'send' ? { status: 400, body: { code: 230027, msg: 'no permission' } } : undefined;
  assert.match((await f.send(id))!, /^发送失败：飞书接口错误 230027：no permission$/);
  assert.match(f.card(), /再次发送走所有者通道：上一次发送被拒绝，飞书接口错误 230027：no permission/);
  assert.match(f.card(), /【Agent 消息】正文/);
  assert.equal((await f.running.messages.waitingDrafts()).items[0].prefix, agentPrefix);
  await f.restart();
  assert.equal(await f.send(id), undefined);
  assert.deepEqual(f.channel.seen, [agentPrefix + '正文', '截图.png', '季度报告.pdf']);
  nothingBy(f, 'official');
  assert.equal(f.receipt(id).notOfficial, '上一次发送被拒绝，飞书接口错误 230027：no permission');
  assert.match(f.card(), /没有走飞书官方接口：上一次发送被拒绝/);
});
test('while nothing of a draft was asked of Feishu, the way is chosen again', async (t) => {
  const f = fixture(t);
  const id = await f.draft('send', {});
  // Bridge stops right after it chose Feishu, and the login is gone when it is back.
  const write = f.outbox.record.bind(f.outbox);
  let stopped = false;
  f.outbox.record = (key, progress) => {
    if (stopped) return;
    write(key, progress);
    if (typeof progress.route === 'object') {
      stopped = true;
      f.feishu.fault = () => 'stuck';
    }
  };
  await f.sendStuck(id);
  f.outbox.record = write;
  f.saveLogins([]);
  await f.restart();
  assert.match(await f.failure(id), /^发送失败：/);
  assert.equal(await f.send(id), undefined);
  assert.deepEqual(f.channel.seen, [agentPrefix + '正文']);
  nothingBy(f, 'official');
  assert.equal(f.receipt(id).notOfficial, undefined);
});
test('a refusal does not move a draft to the channel when a text of it may have gone out before', async (t) => {
  const f = fixture(t);
  const id = await f.draft('send', {});
  f.feishu.fault = (step) => (step === 'send' ? 'unanswered' : undefined);
  await f.send(id);
  f.feishu.fault = (step) => (step === 'send' ? { status: 400, body: { code: 230020, msg: 'rate' } } : undefined);
  assert.match((await f.send(id))!, /可能已经发出；这次没有发出去：.*230020/);
  assert.match((await f.send(id, '改过的'))!, /可能已经发出；这次没有发出去：.*230020/);
  f.saveLogins([]);
  await f.restart();
  assert.match((await f.send(id))!, /可能已经发出；这次没有发出去：.*请先授权登录/);
  f.saveLogins([login(appA)]);
  await f.restart();
  f.feishu.fault = () => undefined;
  assert.equal(await f.send(id), undefined);
  assert.deepEqual(f.feishu.contents(), ['正文', '改过的']);
  nothingBy(f, 'channel');
});
test('the rest of a draft goes out as the account that sent its text, whatever the accounts are called', async (t) => {
  for (const cut of ['refused', 'unanswered']) {
    const f = fixture(t);
    const id = await f.draft('send', { attachments: files });
    let sends = 0;
    f.feishu.fault = (step) =>
      step !== 'send' || ++sends !== (cut === 'refused' ? 2 : 1)
        ? undefined
        : cut === 'refused'
          ? { status: 400, body: { code: 1, msg: 'x' } }
          : 'unanswered';
    await f.send(id);
    for (const name of ['另一位所有者', '所有者']) {
      f.saveLogins([{ ...login(appA), name, openId: appA.allowedUsers[1] }]);
      await f.restart();
      const failure = await f.send(id);
      assert.ok(failure!.includes(`要以 所有者 的身份发送，现在登录的是另一个账号 ${name}`), failure);
      assert.equal(f.feishu.seen.length, 1);
    }
    // The same account under another name, which logged in again and whose token has to be renewed.
    f.saveLogins([{ ...login(appA, { expired: true }), name: '改过的名字', authorizedAt: Date.now() }]);
    await f.restart();
    assert.equal(await f.send(id), undefined);
    assert.deepEqual(f.feishu.contents(), ['正文', 'image_key', 'file_key']);
    nothingBy(f, 'channel');
  }
});
test('a draft whose people were found for one account does not go out as another that logged in meanwhile', async (t) => {
  const f = fixture(t);
  const id = await f.draft('send', { attachments: files });
  f.feishu.fault = (step) => {
    if (step === 'upload file') f.running.changeLogins([{ ...login(appA), openId: appA.allowedUsers[1] }]);
    return undefined;
  };
  assert.match((await f.send(id))!, /另一个账号/);
  nothingBy(f, 'official');
  nothingBy(f, 'channel');
});
test('a send that Bridge began by the channel before it knew another way goes on by the channel', async (t) => {
  const f = fixture(t);
  const id = await f.draft('send', { attachments: files });
  const text = { messageId: 'sent-0', at: f.now(), owner: '所有者' };
  f.outbox.record(f.deliveryOf(id).key, { text, prefixed: true, attachments: {} });
  assert.equal(await f.send(id), undefined);
  assert.deepEqual(f.channel.seen, ['截图.png', '季度报告.pdf']);
  nothingBy(f, 'official');
  assert.equal(f.receipt(id).notOfficial, undefined);
});
test('a send without an answer is never repeated on its own, and the owner reads until when sending again adds nothing', async (t) => {
  const f = fixture(t);
  const id = await f.draft('send', {});
  f.feishu.fault = () => 'unanswered';
  const asked = new Date(f.now() + 55 * 60000);
  const until = `${asked.getMonth() + 1}月${asked.getDate()}日 ${[asked.getHours(), asked.getMinutes()]
    .map((n) => String(n).padStart(2, '0'))
    .join(':')}`;
  const failure = await f.send(id);
  assert.match(failure!, unsure);
  assert.ok(failure!.includes(`${until} 前原样重发不会重复，之后再发可能会多发一条`), failure);
  assert.equal(f.feishu.seen.length, 1);
  f.advance(2 * 3600000);
  await f.restart();
  await f.running.messages.sweep();
  await f.flush();
  assert.equal(f.feishu.seen.length, 1);
  assert.equal(await f.failure(id), failure);
  // An answer that says no to a later try says nothing about the first one, whose time stays.
  f.feishu.fault = () => ({ status: 400, body: { code: 230027, msg: 'no permission' } });
  const later = await f.send(id);
  assert.match(later!, /可能已经发出；这次没有发出去：.*230027/);
  assert.ok(later!.includes(until), later);
  f.feishu.fault = () => 'lost';
  assert.ok((await f.send(id))!.includes(until));
  nothingBy(f, 'channel');
});
test('an answer of Feishu that does not tell whether the message went out leaves it open', async (t) => {
  for (const fault of [
    { status: 400, body: { code: 230049, msg: 'The message is being sent.' } },
    { status: 502, body: {} },
    { status: 408, body: { code: 1, msg: 'timeout' } },
  ]) {
    const f = fixture(t);
    const id = await f.draft('send', {});
    f.feishu.fault = () => fault;
    assert.match((await f.send(id))!, unsure);
  }
});
test('an answer that says yes without naming the message leaves it open, and nothing goes out after it', async (t) => {
  for (const data of [{}, { message_id: '' }, { message_id: 7 }, undefined]) {
    const f = fixture(t);
    const id = await f.draft('send', { attachments: files });
    f.feishu.fault = (step) => (step === 'send' ? { status: 200, body: { code: 0, data } } : undefined);
    const until = /\d+月\d+日 \d\d:\d\d 前原样重发不会重复/.exec((await f.send(id))!);
    assert.ok(until);
    assert.equal(f.feishu.steps.filter((step) => step === 'send').length, 1);
    f.advance(600000);
    await f.restart();
    assert.ok((await f.send(id))!.includes(until[0]));
    // The same message, which Feishu sends once.
    f.feishu.fault = () => undefined;
    assert.equal(await f.send(id), undefined);
    assert.deepEqual(f.feishu.contents(), ['正文', 'image_key', 'file_key']);
    nothingBy(f, 'channel');
  }
});
test('a text that the owner changes is another message, whose way is chosen anew', async (t) => {
  const f = fixture(t);
  const id = await f.draft('send', {});
  f.feishu.fault = () => ({ status: 400, body: { code: 230028, msg: 'refused' } });
  assert.match((await f.send(id))!, /^发送失败：.*230028/);
  f.feishu.fault = () => undefined;
  assert.equal(await f.send(id, '改过的'), undefined);
  assert.deepEqual(f.feishu.contents(), ['改过的']);
  assert.equal(f.receipt(id).notOfficial, undefined);
  nothingBy(f, 'channel');
});

test('a changed text that Bridge stopped before it was sent says so, and that the text before may have gone out', async (t) => {
  const f = fixture(t);
  f.message('m1');
  await f.attach('m1');
  const id = await f.draft('reply', { messageId: 'm1' });
  f.feishu.fault = (step) => (step === 'send' ? 'unanswered' : undefined);
  await f.send(id);
  f.feishu.fault = () => 'stuck';
  await f.sendStuck(id, '改过的');
  await f.restart();
  assert.match(await f.failure(id), /可能已经发出；这次没有发出去：发送时 Bridge 重启了/);
});

// ---- the ids of both sides

test('the sender of a matched message is known from then on, and a person found by the name is not', async (t) => {
  const f = fixture(t);
  f.message('m1');
  await f.attach('m1');
  await f.send(
    await f.draft('reply', { messageId: 'm1', text: '@孙七 看', mentions: [{ id: 'u-sun', name: '孙七' }] }),
  );
  const known = (kind: 'message' | 'user', id: string, app = 'cli_a') =>
    f.running.ids.of({ app, channel: 'fake-chat', kind }, id);
  assert.equal(known('message', 'm1'), 'om_m1');
  assert.equal(known('user', 'u-zhao'), 'ou_a_zhao');
  assert.equal(known('user', 'u-sun'), undefined);
  assert.equal(known('user', 'u-zhao', 'cli_b'), undefined);
  // Somebody of the same name came: the one who is known is still mentioned, and the other name is asked for again.
  f.feishu.members.oc_1 = [zhao, { ...zhao, id: 'namesake' }, sun, { ...sun, id: 'namesake' }];
  await f.restart();
  const steps = f.feishu.steps.length;
  const mentions = [{ id: 'u-zhao', name: '赵六' }];
  assert.equal(await f.send(await f.draft('send', { text: '@赵六 看', mentions })), undefined);
  assert.equal(f.feishu.contents().at(-1), '<ou_a_zhao> 看');
  assert.deepEqual(f.feishu.steps.slice(steps), ['send']);
  const byName = await f.draft('send', { text: '@孙七 看', mentions: [{ id: 'u-sun', name: '孙七' }] });
  await f.send(byName);
  assert.match(f.receipt(byName).notOfficial!, /不止一位 孙七/);
});
test('each app sends by its own login and its own ids, and never by those of another', async (t) => {
  const f = fixture(t);
  const other = await f.draft('send', {}, appB);
  assert.equal(await f.send(other), undefined);
  assert.equal(f.receipt(other).notOfficial, undefined);
  assert.deepEqual([f.channel.seen.length, f.feishu.steps], [1, []]);

  const g = fixture(t, { logins: apps.map((a) => login(a)) });
  g.message('m1');
  for (const a of apps) {
    await g.attach('m1', a);
    const mentions = [{ id: 'u-zhao', name: '赵六' }];
    assert.equal(await g.send(await g.draft('reply', { messageId: 'm1', text: '@赵六 看', mentions }, a)), undefined);
  }
  assert.deepEqual(
    g.feishu.seen.map((x) => x.app),
    ['a', 'b'],
  );
  assert.deepEqual(g.feishu.contents(), ['<ou_a_zhao> 看', '<ou_b_zhao> 看']);
});
test('the id that Feishu gave a sent message is never handed on as one of the channel', async (t) => {
  const f = fixture(t);
  const id = await f.draft('send', { attachments: files });
  await f.send(id);
  const task = f.running.tasks.get(f.deliveryOf(id).task);
  const [draft] = draftsOf(task, { touched: 5, touchedChars: 100 }, f.running.judgments);
  assert.deepEqual([draft.state, draft.sentBy, draft.sent], ['delivered', 'owner', undefined]);
  assert.doesNotMatch(JSON.stringify(draft), /om_/);
  assert.equal(f.receipt(id).messageId, undefined);
});

test('the sender of a message that an app sent is no person to mention', async (t) => {
  const f = fixture(t);
  const at = f.now() - 60000;
  f.channel.messages.m1 = { ...chat, messageId: 'm1', sender: { id: 'u-bot', name: '小助手' }, at, text: '原消息' };
  f.feishu.put('oc_1', { id: 'om_m1', at });
  await f.attach('m1');
  await f.send(await f.draft('reply', { messageId: 'm1' }));
  assert.equal(f.running.ids.of({ app: 'cli_a', channel: 'fake-chat', kind: 'user' }, 'u-bot'), undefined);
});
test('what was found belongs to one app and one channel, and goes when something else is found', () => {
  const ids = new OfficialIds(':memory:');
  const realm = { app: 'cli_a', channel: 'one', kind: 'user' } as const;
  assert.equal(ids.record(realm, 'u-1', 'ou_1', 'sender'), true);
  assert.equal(ids.record(realm, 'u-1', 'ou_1', 'sender'), true);
  assert.equal(ids.of(realm, 'u-1'), 'ou_1');
  assert.equal(ids.channelId(realm, 'ou_1'), 'u-1');
  for (const other of [{ app: 'cli_b' }, { channel: 'two' }, { kind: 'message' } as const])
    assert.equal(ids.of({ ...realm, ...other }, 'u-1'), undefined);
  // Both ids of what is found now are known, each to belong to another.
  ids.record(realm, 'u-2', 'ou_2', 'sender');
  assert.equal(ids.record({ ...realm, app: 'cli_b' }, 'u-1', 'ou_2', 'sender'), true);
  assert.equal(ids.record(realm, 'u-1', 'ou_2', 'sender'), false);
  assert.deepEqual([ids.of(realm, 'u-1'), ids.of(realm, 'u-2')], [undefined, undefined]);
  assert.equal(ids.of({ ...realm, app: 'cli_b' }, 'u-1'), 'ou_2');
});

// ---- credentials

test('no credential reaches the log, a card, the agent, a machine or any record but that of the login', async (t) => {
  const secret = /private-(access|refresh|secret)|u-7f1bcd/;
  const leak = 'refused {request} and private-secret-a, not u-7f1bcd13fc57d46bac21793a18e560cafe';
  for (const step of ['list chat', 'members', 'upload image', 'upload file', 'send', 'renew'])
    for (const status of [400, 500]) {
      const { f, id } = await everything(t);
      f.feishu.fault = (name) => (name === step ? { status, body: { code: 99, msg: leak, error: leak } } : undefined);
      await f.send(id);
      const kept = fs
        .readdirSync(f.dir, { recursive: true, withFileTypes: true })
        .filter((x) => x.isFile() && x.name !== 'owner-logins.json' && x.name !== 'state.json')
        .map((x) => fs.readFileSync(path.join(x.parentPath, x.name), 'latin1'));
      const said = [f.store.data.logs, f.cards, f.told, f.channel.asked, await f.running.messages.waitingDrafts()];
      assert.ok(!secret.test(JSON.stringify([said, kept])), `${step} ${status}`);
    }
});
