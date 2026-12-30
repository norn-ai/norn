// Tests of sending as the owner by Feishu's own API (see package.json); run with node --test.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { OfficialIds, type Found } from './official-ids.ts';
import { draftsOf } from './context.ts';
import { coded } from '../testing/fixtures.ts';
import {
  agentPrefix,
  appA,
  appB,
  apps,
  attachBeforeLogin,
  buttonOf,
  chat,
  files,
  fixture,
  inThread,
  login,
  me,
  nothingBy,
  someBot,
  sun,
  unsure,
  zhao,
  type Fixture,
  type Options,
} from '../testing/official-send.ts';
import { fits } from '../feishu/message-cards.ts';
import type { Fault, Person } from '../testing/fake-message-api.ts';
import type { OwnerMessage } from '../machines/owner-channel.ts';
import type { ButtonValue } from '../feishu/request-cards.ts';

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
    official: { app: '机器人 A', messageId: 'om_sent_1', mentioned: [] },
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

test('a reply to a message of a bot goes through Feishu at the first click, without mentioning the bot, and its card says so before', async (t) => {
  for (const thread of [false, true]) {
    const f = fixture(t);
    if (thread) await inThread(f, { sender: someBot });
    else {
      f.message('m1', { sender: someBot });
      await f.attach('m1');
    }
    const mentions = [{ id: 'u-sun', name: '孙七' }];
    // The name of the bot in the text is no mention either, which the draft does not ask for.
    const id = await f.draft('reply', { messageId: 'm1', text: '@小助手 说的对，@孙七 看', mentions });
    const [{ notes }] = (await f.running.messages.waitingDrafts()).items;
    assert.equal(notes!.at(-1), '会 @ 孙七');
    assert.match(f.card(), /引用 小助手 [^，]*的消息，会 @ 孙七/);
    assert.equal(await f.send(id), undefined);
    nothingBy(f, 'channel');
    assert.deepEqual(f.feishu.contents(), ['@小助手 说的对，<ou_a_sun> 看']);
    assert.deepEqual([f.feishu.seen[0].replyTo, f.feishu.seen[0].inThread], ['om_m1', thread || undefined]);
    assert.deepEqual(f.receipt(id).official!.mentioned, ['孙七']);
    // A text that the owner wrote themselves is read the same.
    const changed = await f.draft('reply', { messageId: 'm1' });
    assert.equal(await f.send(changed, '@小助手 改过的'), undefined);
    assert.deepEqual(f.feishu.contents().at(-1), '@小助手 改过的');
  }
});
test('the owner channel mentions the bot that a reply answers, as it always did, and the card says so', async (t) => {
  for (const logins of [[], [login(appA, { invalid: true })]]) {
    const f = fixture(t, { logins });
    f.message('m1', { sender: someBot });
    await f.attach('m1');
    const id = await f.draft('reply', { messageId: 'm1' });
    assert.equal((await f.running.messages.waitingDrafts()).items[0].notes!.at(-1), '回复会 @ 小助手');
    assert.equal(await f.send(id), undefined);
    assert.match(f.card(), /回复 @ 了 小助手/);
  }
});

// ---- a source from before the login

const beforeLogin: Record<string, { given: (f: Fixture) => unknown; notes: string; goes: string; inThread?: true }> = {
  'in the main flow': {
    given: (f) => {
      f.message('m1');
      return attachBeforeLogin(f)('m1');
    },
    notes: '会 @ 赵六',
    goes: '<ou_a_zhao> 正文',
  },
  'inside a thread': {
    given: (f) => inThread(f, {}, attachBeforeLogin(f)),
    notes: '会 @ 赵六',
    goes: '<ou_a_zhao> 正文',
    inThread: true,
  },
  'in a topic group': {
    given: (f) => {
      f.message('m1', { topicGroup: true }, { thread: 'omt_1' });
      return attachBeforeLogin(f)('m1');
    },
    notes: '会 @ 赵六',
    goes: '<ou_a_zhao> 正文',
  },
  'of the owner': {
    given: (f) => {
      f.message('m1', { sender: { id: 'u-me', name: '王芳' }, own: true }, { from: me });
      return attachBeforeLogin(f)('m1');
    },
    notes: '以你的身份',
    goes: '正文',
  },
  'of a bot inside a thread': {
    given: (f) => inThread(f, { sender: someBot }, attachBeforeLogin(f)),
    notes: '以你的身份',
    goes: '正文',
    inThread: true,
  },
};
for (const [name, { given, notes, goes, inThread: placed }] of Object.entries(beforeLogin))
  test(`a reply to a message ${name} from before the login goes through Feishu, as its card says from the start`, async (t) => {
    const f = fixture(t);
    await given(f);
    const [task] = f.running.tasks.list();
    const source = structuredClone(f.running.tasks.get(task.id).inputs);
    // What the topic has of the message stays, whatever the channel says of it by now.
    const { sender } = f.channel.messages.m1;
    f.channel.messages.m1 = { ...f.channel.messages.m1, text: '改过的原文', sender: { ...sender, name: '新名字' } };
    const cards = f.cards.length;
    const { delivery } = await f.ask('reply', { messageId: 'm1', text: '正文' });
    assert.ok(f.cards.slice(cards).every((card) => buttonOf(card, 'send')));
    assert.deepEqual(f.running.tasks.get(task.id).inputs, source);
    // What Bridge found out for itself is not told to the agent.
    const { to } = delivery.target as { to: object };
    assert.ok(!('addition' in to));
    const shown = await listedDraft(f);
    assert.equal(shown.replyTo?.text, '原消息');
    assert.match(shown.notes!.at(-1)!, RegExp(notes));
    assert.doesNotMatch(f.card(), /所有者通道|改过的原文|新名字/);
    // The channel is not there after a restart, and is not needed.
    const card = newest(f);
    f.channel.name = null;
    await f.restart();
    assert.deepEqual(await listedDraft(f), shown);
    assert.equal(await f.clickSend(card), '正在发送');
    assert.equal(f.receipt(delivery.id).notOfficial, undefined);
    nothingBy(f, 'channel');
    assert.deepEqual(f.feishu.contents(), [goes]);
    assert.deepEqual([f.feishu.seen[0].replyTo, f.feishu.seen[0].inThread], ['om_m1', placed]);
  });
const unread: Record<string, (whole: OwnerMessage) => unknown> = {
  'the channel does not answer': () => Promise.reject(coded('channel_unreachable', '')),
  'the channel refuses to read it': () => Promise.reject(coded('channel_refused', '没有权限')),
  'the channel still does not tell': ({ openChatId: _chat, ...bare }) => bare,
  'the answer is none': () => undefined,
  'the answer lacks its sender': ({ sender: _sender, ...rest }) => rest,
  'the answer is another message': (whole) => ({ ...whole, messageId: 'm2' }),
  'the message is in another chat': (whole) => ({ ...whole, chatId: 'chat-2' }),
  'the message was sent at another time': (whole) => ({ ...whole, at: whole.at + 1 }),
  'the message is of somebody else': (whole) => ({ ...whole, sender: { id: 'u-sun', name: '赵六' } }),
  'the message is in a thread': (whole) => ({ ...whole, inThread: true }),
};
for (const [name, read] of Object.entries(unread))
  test(`a reply to a message from before the login is drafted as before when ${name}`, async (t) => {
    const f = fixture(t);
    const whole = f.message('m1');
    await attachBeforeLogin(f)('m1');
    f.channel.reads = () => read(whole);
    const id = await f.draft('reply', { messageId: 'm1' });
    // The agent waits for it, and a source is only read again to send the reply by another way.
    assert.ok(f.channel.readLimits.at(-1)! <= 5000);
    assert.match(f.card(), /发送走所有者通道：所有者通道没有给出这个聊天的官方 ID/);
    assert.match(f.card(), /回复会 @ 赵六/);
    assert.equal(await f.send(id), undefined);
    nothingBy(f, 'official');
    assert.deepEqual(f.channel.seen, [agentPrefix + '正文']);
  });
test('a source is only read again for a reply when it lacks something and the app of the topic has a login that works', async (t) => {
  const reads = (f: Fixture) => f.channel.asked.filter(({ method }) => method === 'ownerMessage').length;
  for (const logins of [[], [login(appB)], [login(appA, { invalid: true })]]) {
    const f = fixture(t, { logins });
    f.message('m1');
    await attachBeforeLogin(f)('m1');
    await f.draft('reply', { messageId: 'm1' });
    assert.equal(reads(f), 1);
  }
  const f = fixture(t);
  await inThread(f, { own: false, sender: { ...someBot, bot: false } });
  await f.draft('reply', { messageId: 'm1' });
  assert.equal(reads(f), 1);
});

// ---- the docs of a text that went out by Feishu

const doc = 'https://example.com/docx/a?from=chat';
const withDoc = { text: `见 ${doc}。`, docAccess: 'view' };
const granted = { url: doc, title: '方案', granted: true };
const docAsks = (f: Fixture) => f.channel.asked.filter(({ method }) => method.startsWith('ownerDocAccess'));
const docPlaces: Record<string, { given?: (f: Fixture) => unknown; request?: object; place: object }> = {
  'a message': { place: { chatId: 'chat-1' } },
  'a message with attachments': { request: { attachments: files }, place: { chatId: 'chat-1' } },
  'a reply': {
    given: (f) => {
      f.message('m1');
      return f.attach('m1');
    },
    place: { chatId: 'chat-1', replyTo: 'm1' },
  },
  'a reply inside a thread': { given: inThread, place: { chatId: 'chat-1', replyTo: 'm1', thread: true } },
};
for (const [name, { given, request, place }] of Object.entries(docPlaces))
  test(`${name} that opens docs goes out by Feishu, and the channel opens them where it went, as its card said`, async (t) => {
    const f = fixture(t);
    await given?.(f);
    const id = await f.draft(given ? 'reply' : 'send', { ...withDoc, ...request, ...(given && { messageId: 'm1' }) });
    assert.match(f.card(), /飞书会标明由 机器人 A 发送/);
    assert.match(f.card(), /发出后给这个聊天开放文档的查看权限：.*https:\/\/example\.com\/docx\/a/);
    assert.equal(await f.send(id), undefined);
    const { at, docs, docsError, official, notOfficial } = f.receipt(id);
    assert.deepEqual([docs, docsError, notOfficial], [[granted], undefined, undefined]);
    assert.ok(official);
    nothingBy(f, 'channel');
    assert.deepEqual(docAsks(f), [
      { method: 'ownerDocAccessAt', params: { ...place, at, links: [doc], role: 'view' } },
    ]);
    assert.match(f.card(), /已给这个聊天开放 1 个文档的查看权限/);
  });
const docFailures: Record<string, { fails: (f: Fixture) => unknown; says: RegExp }> = {
  'the channel does not find the message': {
    fails: (f) => (f.channel.docsFault = () => Promise.reject(coded('channel_refused', '没有找到刚发出的这条消息'))),
    says: /^没有找到刚发出的这条消息$/,
  },
  'the channel does not answer': {
    fails: (f) => (f.channel.docsFault = () => Promise.reject(coded('channel_unreachable', ''))),
    says: /^所有者通道没有响应$/,
  },
  'the machine of the channel went away meanwhile': {
    fails: (f) => (f.channel.docsFault = () => Promise.reject(coded('client_offline', ''))),
    says: /^machine-b 的 Bridge 客户端不在线$/,
  },
};
for (const [name, { fails, says }] of Object.entries(docFailures))
  test(`a text that went out by Feishu stays sent when ${name}, and the card says why the docs are not open`, async (t) => {
    const f = fixture(t);
    fails(f);
    const id = await f.draft('send', { ...withDoc, attachments: files });
    assert.equal(await f.send(id), undefined);
    assert.match(f.receipt(id).docsError!, says);
    assert.match(f.card(), /文档权限没有开放：/);
    assert.equal(f.feishu.seen.length, 3);
    assert.equal(docAsks(f).length, 1);
    assert.deepEqual(f.channel.opened, []);
  });
test('when Bridge stops while the docs are opened, the card says so, and another send only opens them, whoever is logged in by then', async (t) => {
  for (const later of [[login(appA)], [], [login(appA, { as: zhao })]]) {
    const f = fixture(t);
    const never = (f.channel.docsFault = () => new Promise<never>(() => {}));
    const id = await f.draft('send', withDoc);
    await f.sendStuck(id);
    assert.equal(f.deliveryOf(id).state, 'sending');
    f.saveLogins(later);
    await f.restart();
    assert.equal(await f.failure(id), '正文已发出，开放文档权限时 Bridge 重启了');
    // Nothing of it is lost while the machine of the channel is out.
    f.channel.offline = true;
    assert.match((await f.send(id))!, /没有在线的机器提供所有者通道/);
    assert.match(await f.failure(id), /^正文已发出，这次没有做完：没有在线的机器提供所有者通道$/);
    f.channel.offline = false;
    assert.equal(f.channel.docsFault, never);
    f.channel.docsFault = undefined;
    assert.equal(await f.send(id), undefined);
    assert.deepEqual(f.receipt(id).docs, [granted]);
    assert.equal(f.feishu.seen.length, 1);
    nothingBy(f, 'channel');
  }
  const f = fixture(t);
  f.channel.docsFault = () => new Promise<never>(() => {});
  const id = await f.draft('send', withDoc);
  await f.sendStuck(id);
  await f.restart();
  await f.running.messages.decide(id, { action: 'drop' });
  await f.flush();
  assert.match(f.card(), /不能确定文档权限有没有开放/);
});
test('a draft that opens docs goes through a channel that only opens those of its own messages, and its card says why', async (t) => {
  const f = fixture(t);
  f.channel.opensDocsAt = false;
  const id = await f.draft('send', withDoc);
  const reason = '所有者通道不能给不经它发出的消息开放文档权限';
  assert.match(f.card(), RegExp('发送走所有者通道：' + reason));
  assert.match(f.card(), /【Agent 消息】见/);
  assert.equal(await f.send(id), undefined);
  nothingBy(f, 'official');
  assert.equal(f.receipt(id).notOfficial, reason);
  assert.deepEqual(f.receipt(id).docs, [granted]);
  assert.equal(docAsks(f)[0].method, 'ownerDocAccess');
});
test('nothing of a draft that opens docs goes out by Feishu while nobody could open them, and the owner sees the other way first', async (t) => {
  const causes: [(f: Fixture) => unknown, RegExp][] = [
    [(f) => (f.channel.offline = true), /没有在线的机器提供所有者通道/],
    // After a restart an older channel comes back, which the card does not know until then.
    [(f) => (f.feishu.fault = () => void (f.channel.opensDocsAt = false)), /不能给不经它发出的消息开放文档权限/],
  ];
  for (const [given, reason] of causes) {
    const f = fixture(t);
    const id = await f.draft('send', { ...withDoc, attachments: files });
    given(f);
    assert.match((await f.send(id))!, reason);
    nothingBy(f, 'official');
    nothingBy(f, 'channel');
    assert.match(f.card(), /再次发送走所有者通道：/);
    f.channel.offline = false;
    assert.equal(await f.send(id), undefined);
    assert.equal(f.channel.seen[0], agentPrefix + withDoc.text);
    assert.deepEqual(f.receipt(id).docs, [granted]);
  }
});
test('the docs are those of the text that the owner wrote, and none when it links none', async (t) => {
  const f = fixture(t);
  const other = 'https://example.com/docx/b';
  const id = await f.draft('send', withDoc);
  assert.equal(await f.send(id, `改成 ${other}`), undefined);
  assert.deepEqual(docAsks(f).at(-1)!.params.links, [other]);
  const none = await f.draft('send', withDoc);
  assert.equal(await f.send(none, '不用看文档了'), undefined);
  assert.equal(docAsks(f).length, 1);
  assert.deepEqual(f.receipt(none).docs, []);
  assert.match(f.card(), /没有找到可以开放权限的文档/);
});

// What stands in the way of Feishu is on the card before the first send when it is known by then. What only shows as the owner sends the draft
// keeps it back: nothing goes out, the card says that it goes through the channel and why, and the owner sends it again.
async function sendThroughChannel(f: Fixture, id: string, reason: RegExp) {
  const before = f.channel.seen.length;
  if (!/发送走所有者通道/.test(f.card())) {
    const failure = await f.send(id);
    assert.match(failure!, /^发送失败：/);
    assert.match(failure!, reason);
    assert.equal(f.channel.seen.length, before);
    assert.match(f.card(), /再次发送走所有者通道：/);
    assert.match(f.card(), /【Agent 消息】/);
    assert.doesNotMatch(f.card(), /飞书会标明/);
  }
  assert.equal(await f.send(id), undefined);
  assert.match(f.receipt(id).notOfficial!, reason);
}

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
  test(`the cards and the web page tell whom a reply mentions, whichever way it goes: ${name}`, async (t) => {
    // People see in the text whom the channel mentions but for the sender. What Feishu mentions is told whole: it can read a text otherwise.
    const names = [...says.matchAll(/<ou_a_(\w+)>/g)].map(([, id]) => [me, zhao, sun].find((p) => p.id === id)!.name);
    const ways = [
      {
        logins: [login(appA)],
        before: names.length ? `会 @ ${names.join('、')}` : '',
        after: '@ 了 ' + names.join('、'),
      },
      { logins: [], before: tells ? `回复会 @ ${tells}` : '', after: `回复 @ 了 ${tells}` },
    ];
    for (const { logins, before, after } of ways) {
      const f = fixture(t, { logins });
      f.message('m1', message, { from });
      await f.attach('m1');
      const id = await f.draft('reply', { messageId: 'm1', text, mentions });
      const told = () => /[^，"]*(?:会 @|@ 了) [^，"]*/.exec(f.card())?.[0] ?? '';
      assert.equal(told(), before);
      const { notes = [] } = (await f.running.messages.waitingDrafts()).items[0];
      assert.equal(notes.find((x) => x.includes('会 @')) ?? '', before);
      await f.clickEdit(newest(f));
      assert.equal(told(), before, 'also while the text is changed');
      assert.equal(await f.send(id), undefined);
      assert.equal(told(), before && after);
    }
  });
}
test('the cards tell of everybody whom Feishu will notify, also in a message that answers nobody', async (t) => {
  const f = fixture(t);
  const mentions = [
    { id: 'u-zhao', name: '赵六' },
    { id: 'u-sun', name: '孙七' },
  ];
  const id = await f.draft('send', { text: '@孙七 @赵六 @赵六 看', mentions });
  assert.match(f.card(), /，会 @ 赵六、孙七"/);
  await f.send(id);
  assert.match(f.card(), /，@ 了 赵六、孙七"/);
});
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
  assert.doesNotMatch(f.card(), /会 @/);
  assert.equal(await f.send(id), undefined);
  assert.match(f.card(), /，@ 了 赵六/);
});
test('the owner of the channel and the account of the login have to be one person, as far as a reply shows it', async (t) => {
  // The channel says whether the owner wrote the message, and Feishu who did.
  for (const [own, from, reason] of [
    [true, zhao, /不是同一个账号/],
    [false, me, /不是同一个账号/],
    // Nothing told the card that the reply is one to their own message, so it says that the reply mentions its sender.
    [undefined, me, /不能 @ 自己/],
  ] as const) {
    const f = fixture(t);
    f.message('m1', { own }, { from });
    await f.attach('m1');
    const id = await f.draft('reply', { messageId: 'm1' });
    await sendThroughChannel(f, id, reason);
    nothingBy(f, 'official');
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
  // The sender was forgotten since, for another message that contradicted who they are.
  f.running.ids.record({ app: 'cli_a', channel: 'fake-chat' }, [
    { kind: 'message', id: 'm1', official: 'om_m1', foundBy: 'time' },
  ]);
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
  'the channel says that a bot sent the message, and Feishu names a person': {
    reason: /飞书说是某个人发的/,
    op: 'reply',
    given: async (f) => {
      f.message('m1', { sender: someBot }, { from: zhao });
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
    request: mention,
    given: (f) =>
      void f.running.ids.record({ app: 'cli_a', channel: 'fake-chat' }, [
        { kind: 'user', id: 'u-zhao', name: '赵六', official: 'ou_a_zhao', foundBy: 'sender' },
      ]),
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
    await sendThroughChannel(f, id, reason);
    nothingBy(f, 'official');
    assert.equal(f.channel.seen[0], agentPrefix + text);
    assert.equal(f.channel.seen.length, (request && 'attachments' in request ? files.length : 0) + 1);
    const { notOfficial, official, prefixed } = f.receipt(id);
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
  'the id of the message is only what every id of a message starts with': {
    step: 'list chat',
    data: inList(listed({ message_id: 'om_' })),
  },
  'the id of the message has a space': { step: 'list chat', data: inList(listed({ message_id: 'om_m1 ' })) },
  'the id of the sender is only what every id of a person starts with': {
    step: 'list chat',
    data: inList(listed({ sender: { id: 'ou_', id_type: 'open_id', sender_type: 'user' } })),
  },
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
    await sendThroughChannel(f, id, /./);
    nothingBy(f, 'official');
    assert.equal(f.channel.seen.length, 1);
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
  await sendThroughChannel(f, id, /没有给出被引用消息的发送人/);
  assert.deepEqual([f.feishu.contents(), f.channel.seen], [['<ou_a_zhao> 正文'], [agentPrefix + '正文']]);
});
// What Feishu lists of the thread omt_1 of the message om_m1, and the reason not to take any of it.
const threads: Record<string, { data: Answer; reason: RegExp }> = {
  'it has more, and no way to read it': {
    data: inList(listed({ thread_id: 'omt_1' }), { has_more: true }),
    reason: /列表不完整/,
  },
  'it has more than the match and an older message, and no way to read it': {
    data: (at) => ({
      items: [listed({ thread_id: 'omt_1' })(at), listed({ message_id: 'om_x', thread_id: 'omt_1' })(at - 1000)],
      has_more: true,
    }),
    reason: /列表不完整/,
  },
  'the match is in another thread': { data: inList(listed({ thread_id: 'omt_2' })), reason: /不在这个话题里/ },
  'the match is in no thread': { data: inList(listed()), reason: /不在这个话题里/ },
  'a newer message is in another thread': {
    data: (at) => ({
      items: [listed({ message_id: 'om_x', thread_id: 'omt_2' })(at + 1000), listed({ thread_id: 'omt_1' })(at)],
      has_more: false,
    }),
    reason: /不在这个话题里/,
  },
};
for (const [name, { data, reason }] of Object.entries(threads))
  test(`the list of a thread cannot be right, since ${name}: no message of it is taken, though one was sent at that time`, async (t) => {
    const f = fixture(t);
    await inThread(f);
    const { at } = f.channel.messages.m1;
    f.feishu.fault = (step) =>
      step === 'list thread' ? { status: 200, body: { code: 0, data: data(at) } } : undefined;
    await sendThroughChannel(f, await f.draft('reply', { messageId: 'm1' }), reason);
    nothingBy(f, 'official');
    // Nor is anything of it kept.
    f.feishu.fault = () => undefined;
    assert.equal(await f.send(await f.draft('reply', { messageId: 'm1' })), undefined);
    assert.deepEqual([f.feishu.seen[0].replyTo, f.feishu.contents()], ['om_m1', ['<ou_a_zhao> 正文']]);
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
// What the web page shows of the first draft that waits.
const listedDraft = async (f: Fixture) => (await f.running.messages.waitingDrafts()).items[0];
const sunToo = { text: '@孙七 看', mentions: [{ id: 'u-sun', name: '孙七' }] };
test('a draft shows and sends the same whether or not the channel is back after a restart, also without a login', async (t) => {
  for (const logins of [undefined, []])
    for (const back of [true, false]) {
      const f = fixture(t, { logins });
      f.message('m1');
      await f.attach('m1');
      const id = await f.draft('reply', { messageId: 'm1', ...sunToo });
      const shown = await listedDraft(f);
      assert.equal(shown.replyTo?.text, '原消息');
      assert.match(shown.notes!.at(-1)!, logins ? /^回复会 @ 赵六$/ : /^会 @ 赵六、孙七$/);
      const card = newest(f);
      f.channel.name = null;
      await f.restart();
      assert.deepEqual(await listedDraft(f), shown);
      if (back) f.channel.name = 'fake-chat';
      assert.deepEqual(await listedDraft(f), shown);
      if (back) assert.equal(await f.clickSend(card), '正在发送');
      else await f.running.messages.decide(id, { action: 'send', version: shown.version });
      const { params } = f.channel.asked.at(-1)!;
      if (logins) assert.deepEqual([params.messageId, params.text], ['m1', agentPrefix + sunToo.text]);
      else assert.deepEqual([f.feishu.seen[0].replyTo, f.feishu.contents()], ['om_m1', ['<ou_a_zhao> <ou_a_sun> 看']]);
      nothingBy(f, logins ? 'official' : 'channel');
    }
});
test('the ids of a draft are never taken for those of another channel that came since', async (t) => {
  for (const logins of [undefined, []]) {
    const f = fixture(t, { logins });
    const original = f.message('m1');
    await f.attach('m1');
    const id = await f.draft('reply', { messageId: 'm1', ...sunToo });
    const shown = await listedDraft(f);
    // For the other channel the same ids are of another message and of other people, and that message is a source of the topic too.
    f.running.ids.record({ app: 'cli_a', channel: 'other-chat' }, [
      { kind: 'message', id: 'm1', official: 'om_other', foundBy: 'time' },
      { kind: 'user', id: 'u-sun', name: '孙七', official: 'ou_a_zhao', foundBy: 'sender' },
    ]);
    f.channel.name = 'other-chat';
    f.channel.messages.m1 = { ...original, text: '别的消息', sender: { id: 'u-zhao', name: '王芳' } };
    await f.attach('m1');
    const now = await listedDraft(f);
    assert.deepEqual(now.replyTo, shown.replyTo);
    if (logins) {
      // Without a login nothing is new: the channel that is there gets what it always got.
      assert.deepEqual(now, shown);
      assert.equal(await f.send(id), undefined);
      assert.equal(f.receipt(id).notOfficial, undefined);
      continue;
    }
    assert.deepEqual(now.notes, [
      '发送走所有者通道：起草以后换了所有者通道，不能核对消息和人的官方 ID',
      '回复会 @ 赵六',
    ]);
    const stale = f.running.messages.decide(id, { action: 'send', version: shown.version });
    await assert.rejects(stale, { code: 'changed' });
    await sendThroughChannel(f, id, /换了所有者通道/);
    assert.deepEqual([f.feishu.steps, f.channel.seen], [[], [agentPrefix + sunToo.text]]);
    assert.match(f.card(), /回复 @ 了 赵六/);
  }
});
test('the channel that a draft was made with is told to no machine', async (t) => {
  const f = fixture(t, { logins: [] });
  f.message('m1');
  await f.attach('m1');
  const { delivery: reply } = await f.ask('reply', { messageId: 'm1', text: '正文', attachments: files });
  const { delivery: sent } = await f.ask('send', { chatId: 'chat-1', text: '正文' });
  const { delivery: dropped } = await f.ask('withdraw', { draftId: sent.id });
  await f.send(reply.id);
  assert.equal(f.channel.seen.length, 3);
  assert.doesNotMatch(JSON.stringify([reply, sent, dropped, f.channel.asked]), /fake-chat/);
});
// A draft of a release that did not keep the channel.
function withoutChannel(f: Fixture, id: string) {
  const db = new DatabaseSync(path.join(f.dir, 'tasks.db'));
  db.prepare("update deliveries set target=json_remove(target,'$.to.channel') where id=?").run(id);
  db.close();
}
test('a draft that does not say whose ids it holds is not matched right after Bridge started, and its card is good again afterwards', async (t) => {
  const f = fixture(t);
  // The person whom the group calls 孙七 is somebody else for the channel than the one whom the draft mentions.
  f.running.ids.record({ app: 'cli_a', channel: 'fake-chat' }, [
    { kind: 'user', id: 'u-other', name: '孙七', official: 'ou_a_sun', foundBy: 'sender' },
  ]);
  const id = await f.draft('send', sunToo);
  f.message('m1');
  await f.attach('m1');
  const reply = await f.draft('reply', { messageId: 'm1' });
  for (const old of [id, reply]) withoutChannel(f, old);
  assert.equal(await f.clickSend(newest(f)), outdated);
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
test('a match that contradicts what was known sends the draft through the channel and forgets all that it is about, and the next draft finds out again', async (t) => {
  // Each time the draft answers m1 of u-zhao in the thread of root-1, which Feishu has as om_m1 from ou_a_zhao under om_root-1.
  const first: Found = { kind: 'message', id: 'root-1', official: 'om_root-1', foundBy: 'time' };
  const message: Found = { kind: 'message', id: 'm1', official: 'om_m1', foundBy: 'time' };
  const sender: Found = { kind: 'user', id: 'u-zhao', name: '赵六', official: 'ou_a_zhao', foundBy: 'sender' };
  // The wrong one, and what was known besides it, which goes too, since nothing tells what the wrong one led to.
  const known: Record<string, Found[]> = {
    'the sender was somebody else': [{ ...sender, official: 'ou_a_sun' }, first],
    'somebody else was that person': [{ ...sender, id: 'u-other' }, first, message],
    'the message was another one': [{ ...message, official: 'om_other' }, first],
    'another message was that one': [{ ...message, id: 'm0' }, first, sender],
    'the first message of the thread was another one': [{ ...first, official: 'om_other' }, sender],
  };
  for (const [name, rows] of Object.entries(known)) {
    const f = fixture(t);
    await inThread(f);
    const source = { app: 'cli_a', channel: 'fake-chat' };
    const officialOf = ({ kind, id }: Found) => f.running.ids.of({ ...source, kind }, id);
    assert.ok(rows.every((row) => f.running.ids.record(source, [row])));
    const id = await f.draft('reply', { messageId: 'm1' });
    const logs = f.store.data.logs.length;
    await sendThroughChannel(f, id, /和以前查到的不一致/);
    nothingBy(f, 'official');
    assert.ok(![...rows, first, message, sender].some(officialOf), name);
    const said = JSON.stringify(f.store.data.logs.slice(logs).filter((x) => /官方 ID/.test(JSON.stringify(x))));
    assert.match(said, /不一致/);
    assert.doesNotMatch(said, /赵六|孙七|原消息|正文/);
    assert.equal(await f.send(await f.draft('reply', { messageId: 'm1', text: '再说一句' })), undefined);
    assert.deepEqual(f.feishu.contents(), ['<ou_a_zhao> 再说一句']);
    assert.deepEqual([first, message, sender].map(officialOf), ['om_root-1', 'om_m1', 'ou_a_zhao'], name);
  }
});
test('a message that was taken for another one is not answered later on, though the draft names its sender itself', async (t) => {
  const f = fixture(t);
  f.message('m0', { at: f.now() - 90000 });
  await f.attach('m0');
  await f.send(await f.draft('reply', { messageId: 'm0' }));
  await inThread(f);
  // Feishu names a message of somebody else for the time of m1.
  const { at } = f.channel.messages.m1;
  const wrong = listed({
    message_id: 'om_wrong',
    thread_id: 'omt_1',
    sender: { id: 'ou_a_sun', id_type: 'open_id', sender_type: 'user' },
  });
  f.feishu.fault = (step) =>
    step === 'list thread' ? { status: 200, body: { code: 0, data: inList(wrong)(at) } } : undefined;
  await sendThroughChannel(f, await f.draft('reply', { messageId: 'm1' }), /不一致/);
  f.feishu.fault = () => undefined;
  await f.restart();
  const mentions = [{ id: 'u-zhao', name: '赵六' }];
  assert.equal(await f.send(await f.draft('reply', { messageId: 'm1', text: '@赵六 看', mentions })), undefined);
  assert.deepEqual(
    f.feishu.seen.map((x) => x.replyTo),
    ['om_m0', 'om_m1'],
  );
});

// Drafts of which nobody can tell for sure whom they mention, and why. The last ones answer a message of 赵六, who is u-zhao for the channel.
const unclear: Record<
  string,
  { op?: 'reply'; text: string; mentions: { id: string; name: string }[]; reason: RegExp }
> = {
  'the name goes on': { ...mention, text: '@赵六请看', reason: /认不出正文里的 @赵六：名字后面要有空格或标点/ },
  'the name is in a link': { ...mention, text: '看 https://example.org/@赵六', reason: /认不出正文里的 @赵六/ },
  'two people have the name': {
    ...mention,
    mentions: [...mention.mentions, { id: 'u-2', name: '赵六' }],
    reason: /不止一个人叫 赵六/,
  },
  'one person has two names': {
    text: '@赵六 和 @孙七',
    mentions: ['赵六', '孙七'].map((name) => ({ id: 'u-zhao', name })),
    reason: /赵六 和 孙七 的 ID 相同/,
  },
  'the sender of the message has the name': { op: 'reply', ...mention, reason: /不止一个人叫 赵六/ },
  'the sender of the message is named otherwise': {
    op: 'reply',
    text: '@孙七 看',
    mentions: [{ id: 'u-zhao', name: '孙七' }],
    reason: /孙七 和 赵六 的 ID 相同/,
  },
};
for (const [name, { op = 'send', text, mentions, reason }] of Object.entries(unclear))
  test(`${name}: a draft that would go out by Feishu is refused, and one for the channel is taken as ever`, async (t) => {
    const request = { text, mentions, ...(op === 'reply' && { messageId: 'm1' }) };
    const f = fixture(t);
    f.message('m1');
    await f.attach('m1');
    await assert.rejects(f.draft(op, request), reason);
    // This channel only opens the docs of what it sends itself.
    f.channel.opensDocsAt = false;
    const forDocs = { ...request, text: text + ' https://example.org/doc', docAccess: 'view' };
    assert.equal(await f.send(await f.draft(op, forDocs)), undefined);
    nothingBy(f, 'official');

    const g = fixture(t, { logins: [] });
    g.message('m1');
    await g.attach('m1');
    const [now, later] = [await g.draft(op, request), await g.draft(op, request)];
    assert.equal(await g.send(now), undefined);
    assert.equal(g.receipt(now).notOfficial, undefined);
    // Somebody logs in, and nothing is guessed about the one that waits.
    g.running.changeLogins([login(appA)]);
    await g.restart();
    const { notes } = (await g.running.messages.waitingDrafts()).items[0];
    assert.match(notes![0], /^发送走所有者通道：/);
    assert.match(notes![0], reason);
    assert.equal(await g.send(later), undefined);
    const sent = g.channel.asked.slice(-2).map(({ params }) => [params.text, params.mentions]);
    assert.deepEqual(sent, Array(2).fill([agentPrefix + text, mentions]));
    nothingBy(g, 'official');
  });
test('a text that the owner changed mentions only whom it still names, and by Feishu only where that is sure', async (t) => {
  const mentions = [
    { id: 'u-zhao', name: '赵六' },
    { id: 'u-sun', name: '孙七' },
  ];
  // The channel reads the text itself, and gets everybody whose @<name> is there.
  const edits: Record<string, { to: string; says: string; tells: string[]; byChannel: object[] }> = {
    'one is gone': { to: '@赵六 看', says: '<ou_a_zhao> 看', tells: ['赵六'], byChannel: [mentions[0]] },
    'a name goes on': { to: '@赵六看，@孙七', says: '@赵六看，<ou_a_sun>', tells: ['孙七'], byChannel: mentions },
    'both are gone': { to: '看一下', says: '看一下', tells: [], byChannel: [] },
  };
  for (const [name, { to, says, tells, byChannel }] of Object.entries(edits)) {
    const f = fixture(t);
    const id = await f.draft('send', { text: '@赵六 @孙七 看', mentions });
    // Others get a notice than the form said, so the owner sees that first.
    assert.match((await f.send(id, to))!, /^正文已保存，还没有发送：/, name);
    nothingBy(f, 'official');
    assert.equal(/，会 @ ([^，"]*)"/.exec(f.card())?.[1] ?? '', tells.join('、'), name);
    assert.equal(await f.send(id), undefined);
    assert.deepEqual([f.feishu.contents(), f.receipt(id).official!.mentioned], [[says], tells], name);

    const g = fixture(t, { logins: [] });
    assert.equal(await g.send(await g.draft('send', { text: '@赵六 @孙七 看', mentions }), to), undefined);
    assert.deepEqual(g.channel.asked.at(-1)!.params.mentions, byChannel, name);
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
    await f.clickEdit(newest(f));
    assert.ok(f.card().includes(`"${notes![0]}"`), 'also while the text is changed');
    // Nobody sent it, so nothing is said of a way that it took.
    await f.running.messages.decide(id, { action: 'drop' });
    await f.flush();
    assert.doesNotMatch(f.card(), /所有者通道|官方接口/);
  }
});
// A login that cannot send, for the longest reason that a card says.
const longReason = {
  ...login(appA),
  missing: Array.from({ length: 40 }, (_, i) => `im:message.some_permission_with_a_long_name_${i}`) as never[],
};
// Drafts replies as long as they are taken, and resolves to the longest one.
async function longestReply(f: Fixture): Promise<string> {
  f.message('m1');
  await f.attach('m1');
  let [taken, refused] = [1, 30000];
  let longest = '';
  while (refused - taken > 1) {
    const length = Math.floor((taken + refused) / 2);
    const id = await f.draft('reply', { messageId: 'm1', text: '长'.repeat(length) }).catch(() => undefined);
    if (id === undefined) refused = length;
    else [taken, longest] = [length, id];
  }
  assert.ok(longest);
  return longest;
}
test('a text that is taken fits on its card with the longest reason to go through the channel', async (t) => {
  const f = fixture(t, { logins: [longReason] });
  await longestReply(f);
  assert.ok(f.cards.every(fits));
  assert.ok(f.cards.every((card) => /发送走所有者通道：缺少权限/.test(JSON.stringify(card))));
});
test('a text that is taken fits on its card whatever is switched afterwards', async (t) => {
  const values = ['on', 'off'] as const;
  const all = values.flatMap((official) => values.map((prefix) => ({ official, prefix })));
  for (const before of all) {
    const f = fixture(t, { logins: [longReason] });
    const change = ({ official, prefix }: (typeof all)[number]) => {
      f.switch('official-send', official);
      f.switch('agent-prefix', prefix);
    };
    change(before);
    const id = await longestReply(f);
    const topic = { ...f.store.data.topics[0], resident: false };
    for (const after of all) {
      change(after);
      await f.running.messages.draw(topic, f.deliveryOf(id), 'pending');
      assert.equal(/缺少权限/.test(f.card()), after.official === 'on');
      assert.equal(/【Agent 消息】长/.test(f.card()), after.prefix === 'on');
      assert.ok(fits(newest(f)), JSON.stringify({ before, after }));
    }
  }
});
test('what the owner did not confirm goes through the channel, and nothing is said about it', async (t) => {
  const f = fixture(t, { judge: true });
  const judged = await f.draft('send', {});
  await f.running.messages.judge(judged, { send: true, reason: '只是进度', dryRun: false });
  await f.flush();
  assert.equal(f.receipt(judged).notOfficial, undefined);
  assert.doesNotMatch(f.card(), /官方接口|标明/);
  const withDocs = await f.draft('send', { text: '见 https://example.com/doc', docAccess: 'view' });
  await f.running.messages.judge(withDocs, { send: true, reason: '只是进度', dryRun: false });
  await f.flush();
  assert.deepEqual(f.receipt(withDocs).docs, [{ url: 'https://example.com/doc', title: '方案', granted: true }]);
  assert.equal(f.channel.asked.at(-1)!.method, 'ownerDocAccess');
  assert.doesNotMatch(f.card(), /官方接口|标明/);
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
  await sendThroughChannel(g, late, /飞书登录已失效/);
  for (const x of [f, g]) assert.deepEqual([x.feishu.seen.length, x.channel.seen], [0, [agentPrefix + '正文']]);
});
for (const [name, logins] of [
  ['without a login', []],
  ['with official sending off', [login(appA)]],
  ['with official sending off and a login that does not work any more', [login(appA, { invalid: true })]],
] as const)
  test(`${name} nothing is asked of Feishu and nothing is said about it`, async (t) => {
    const f = fixture(t, { logins: [...logins] });
    if (logins.length) f.switch('official-send', 'off');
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
  const cases: [string, Options['logins'], object, 'off'?][] = [
    ['a login that works, with official sending off', [login(appA)], {}, 'off'],
    ['no login', [], {}],
    ['only another app has one', [login(appB)], {}],
    ['a login that does not work any more', [login(appA, { invalid: true })], {}],
    ['a login that works', [login(appA)], { officialIds: true }],
  ];
  for (const [name, logins, more, off] of cases) {
    const f = fixture(t, { logins });
    if (off) f.switch('official-send', off);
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
  // What is so before the draft is made.
  first?: (f: Fixture) => void;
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
  'official sending was switched off': {
    given: (f) => f.switch('official-send', 'off'),
    goes: [agentPrefix + '正文'],
  },
  'official sending was switched on': {
    first: (f) => f.switch('official-send', 'off'),
    given: (f) => f.switch('official-send', 'on'),
    goes: ['正文'],
  },
  'the prefix was switched off': {
    logins: [],
    given: (f) => f.switch('agent-prefix', 'off'),
    goes: ['正文'],
  },
  'the prefix was switched on': {
    logins: [],
    first: (f) => f.switch('agent-prefix', 'off'),
    given: (f) => f.switch('agent-prefix', 'on'),
    goes: [agentPrefix + '正文'],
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
for (const [name, { logins, first, request = {}, given, goes }] of Object.entries(changes))
  for (const where of ['card', 'web page', 'form', 'button to edit'])
    test(`${name}: what the ${where} showed before does not send it, and what it shows then does`, async (t) => {
      const f = fixture(t, { logins });
      first?.(f);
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
      else if (where === 'button to edit') assert.equal(await f.clickEdit(old), outdated);
      else assert.equal(await f.clickSend(old, where === 'form' ? '填在旧表单里的' : undefined), outdated);
      await f.flush();
      assert.doesNotMatch(f.card(), /"tag":"form"/);
      assert.equal(f.feishu.seen.length + f.channel.seen.length, seen);
      assert.ok(f.cards.length > drawn, 'the card is brought up to date');
      if (where === 'web page') assert.equal(await f.send(id), undefined);
      else assert.equal(await f.clickSend(newest(f)), '正在发送');
      assert.equal(f.deliveryOf(id).state, 'delivered');
      assert.deepEqual([...f.feishu.contents(), ...f.channel.seen].slice(-goes.length), goes);
    });
test('a draft of which something went out goes on by the same way whatever is switched, also after a restart', async (t) => {
  const refusal = { status: 400, body: { code: 1 } };
  // Feishu refuses the first attachment once, and everything goes by Feishu.
  const f = fixture(t);
  const official = await f.draft('send', { attachments: files });
  f.feishu.fault = (step) => (step === 'send' && f.feishu.seen.length === 1 ? refusal : undefined);
  await f.send(official);
  f.feishu.fault = () => undefined;
  f.switch('official-send', 'off');
  await f.restart();
  assert.match((await f.running.messages.waitingDrafts()).items[0].notes![0], /飞书会标明由 机器人 A 发送/);
  assert.equal(await f.send(official), undefined);
  assert.deepEqual(f.feishu.contents(), ['正文', 'image_key', 'file_key']);
  nothingBy(f, 'channel');
  // The channel refuses it once, and everything goes through the channel.
  const g = fixture(t);
  g.switch('official-send', 'off');
  const byChannel = await g.draft('send', { attachments: files });
  g.channel.fault = (index) => (index === 1 ? { error: coded('channel_refused', 'no'), received: false } : undefined);
  await g.send(byChannel);
  g.switch('official-send', 'on');
  await g.restart();
  assert.equal(await g.send(byChannel), undefined);
  assert.deepEqual(g.channel.seen, [agentPrefix + '正文', '截图.png', '季度报告.pdf']);
  nothingBy(g, 'official');
});
test('a text that Feishu may have sent is sent again by Feishu under the same id after official sending was switched off', async (t) => {
  const f = fixture(t);
  const id = await f.draft('send', {});
  f.feishu.fault = (step) => (step === 'send' ? 'unanswered' : undefined);
  assert.match((await f.send(id))!, unsure);
  f.feishu.fault = () => undefined;
  f.switch('official-send', 'off');
  await f.restart();
  assert.equal(await f.send(id), undefined);
  // Feishu takes both for one message.
  assert.deepEqual(f.feishu.contents(), ['正文']);
  nothingBy(f, 'channel');
});
test('a text that the channel may have sent is sent again as it was, with or without the prefix, also after a switch and a restart', async (t) => {
  for (const [before, after, text] of [
    ['on', 'off', agentPrefix + '正文'],
    ['off', 'on', '正文'],
  ] as const) {
    const f = fixture(t, { logins: [] });
    f.switch('agent-prefix', before);
    const id = await f.draft('send', {});
    f.channel.fault = () => ({ error: coded('channel_unreachable', ''), received: false });
    assert.match((await f.send(id))!, unsure);
    f.channel.fault = () => undefined;
    f.switch('agent-prefix', after);
    await f.restart();
    const { prefix = '' } = (await f.running.messages.waitingDrafts()).items[0];
    assert.equal(prefix + '正文', text);
    assert.equal(await f.send(id), undefined);
    // The channel tells a repetition by its id, so the same id has to say the same.
    const asked = f.channel.asked.filter((x) => x.method === 'ownerSend').map((x) => x.params);
    assert.deepEqual(
      asked.map((x) => [x.clientId, x.text]),
      Array(2).fill([asked[0].clientId, text]),
    );
    assert.equal(Boolean(f.receipt(id).prefixed), before === 'on');
  }
});
test('a new text in place of one that may have gone out behind the prefix waits until the owner saw it without', async (t) => {
  const f = fixture(t, { logins: [] });
  const id = await f.draft('send', {});
  f.channel.fault = () => ({ error: coded('channel_unreachable', ''), received: false });
  await f.send(id);
  f.channel.fault = () => undefined;
  f.switch('agent-prefix', 'off');
  assert.match((await f.send(id, '改过的'))!, /^正文已保存，还没有发送：.*【Agent 消息】/);
  assert.deepEqual(f.channel.seen, []);
  assert.doesNotMatch(f.card(), /【Agent 消息】改过的/);
  assert.equal(await f.send(id), undefined);
  assert.deepEqual(f.channel.seen, ['改过的']);
});
test('a click counts for the prefix that its card showed, also when the switch changes right after it', async (t) => {
  const f = fixture(t, { logins: [] });
  await f.draft('send', {});
  const clicked = f.clickSend(newest(f));
  f.switch('agent-prefix', 'off');
  assert.equal(await clicked, '正在发送');
  assert.deepEqual(f.channel.seen, [agentPrefix + '正文']);
  assert.match(f.card(), /【Agent 消息】正文/);
});
test('the prefix is nothing to a draft that Feishu sends, whose card stays good', async (t) => {
  const f = fixture(t);
  await f.draft('send', {});
  const card = newest(f);
  f.switch('agent-prefix', 'off');
  assert.equal(await f.clickSend(card), '正在发送');
  assert.deepEqual(f.feishu.contents(), ['正文']);
});
test('a draft that is under way as official sending is switched off goes out as its card said', async (t) => {
  const f = fixture(t);
  const id = await f.draft('send', { attachments: files });
  f.feishu.fault = (step) => {
    if (step.startsWith('upload')) f.switch('official-send', 'off');
    return undefined;
  };
  assert.equal(await f.send(id), undefined);
  assert.deepEqual(f.feishu.contents(), ['正文', 'image_key', 'file_key']);
  nothingBy(f, 'channel');
});
test('a text that is changed and changed back is not what a card showed before, which may have gone out once', async (t) => {
  const f = fixture(t, { logins: [] });
  const id = await f.draft('send', { text: '甲' });
  // The client of the owner's machine took the text, and its answer was lost.
  f.channel.fault = () => ({ error: coded('channel_unreachable', ''), received: true });
  await f.send(id);
  const card = newest(f);
  assert.match(f.card(), /原样重发不会重复/);
  f.channel.fault = () => ({ error: coded('channel_refused', 'no'), received: false });
  for (const text of ['乙', '甲']) await f.send(id, text);
  f.channel.fault = () => undefined;
  assert.equal(await f.clickSend(card), outdated);
  assert.deepEqual(f.channel.seen, [agentPrefix + '甲']);
  assert.match(f.card(), /再发可能会多发一条/);
  assert.equal(await f.clickSend(newest(f)), '正在发送');
  assert.equal(f.deliveryOf(id).state, 'delivered');
});
test('the form in which the owner changes a text says what became of the last send and what the next one does', async (t) => {
  const f = fixture(t, { logins: [] });
  const id = await f.draft('send', {});
  f.channel.fault = () => ({ error: coded('channel_unreachable', ''), received: true });
  await f.send(id);
  await f.clickEdit(newest(f));
  assert.match(f.card(), /"tag":"form"/);
  assert.ok(f.card().includes(JSON.stringify(await f.failure(id)).slice(1, -1)));
  assert.match(f.card(), /可能已经发出：.*改了正文再发，可能会多发一条/);
});
test('a web page that names no version sends a draft only by the channel, as it was drafted', async (t) => {
  const cases: Record<string, { logins?: Options['logins']; given?: (f: Fixture, id: string) => unknown }> = {
    'it goes out by Feishu': {},
    'somebody logged in since': { logins: [], given: (f) => f.running.changeLogins([login(appA)]) },
    'the text may have gone out': {
      logins: [],
      given: async (f, id) => {
        f.channel.fault = () => ({ error: coded('channel_unreachable', ''), received: true });
        await f.send(id);
      },
    },
    'the text was changed, and changed back': {
      logins: [],
      given: async (f, id) => {
        f.channel.fault = () => ({ error: coded('channel_refused', 'no'), received: false });
        await f.send(id, '改过的');
        await f.send(id, '正文');
      },
    },
  };
  for (const [name, { logins, given }] of Object.entries(cases)) {
    const f = fixture(t, { logins });
    const id = await f.draft('send', {});
    await given?.(f, id);
    f.channel.fault = () => undefined;
    const before = f.channel.seen.length;
    for (const text of [undefined, '别的'])
      await assert.rejects(f.running.messages.decide(id, { action: 'send', text }), { code: 'changed' }, name);
    await f.flush();
    assert.deepEqual([f.feishu.steps, f.channel.seen.length], [[], before], name);
  }
  const f = fixture(t, { logins: [] });
  const id = await f.draft('send', {});
  await f.running.messages.decide(id, { action: 'send' });
  assert.deepEqual(f.channel.seen, [agentPrefix + '正文']);
});
test('a send of the web page that is refused as out of date also closes the form of the card, so that the agent can take the draft back', async (t) => {
  const f = fixture(t);
  const id = await f.draft('send', {});
  const { version } = (await f.running.messages.waitingDrafts()).items[0];
  await f.clickEdit(newest(f));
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
    await f.clickEdit(secondCard);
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
  // Such a card says nothing of a version, and shows the way through the channel, behind the agent prefix unless the deployment had it off.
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
    'a draft that goes out without the agent prefix now': (g) => g.switch('agent-prefix', 'off'),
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
test('修改 of a card of a version before this one opens the form of a draft that is as it was drafted, and that surely did not go out', async (t) => {
  const value = (id: string): ButtonValue => ({ draft: 'edit', deliveryId: id, render: 1 });
  // The form tells how the draft goes out, whatever that card said.
  for (const logins of [[], [login(appA)]]) {
    const f = fixture(t, { logins });
    const id = await f.draft('send', {});
    assert.equal(await f.clickEdit({}, value(id)), '请修改正文');
    assert.match(f.card(), logins.length ? /飞书会标明由/ : /"tag":"form"/);
  }
  const f = fixture(t);
  const id = await f.draft('send', {});
  f.feishu.fault = (step) => (step === 'send' ? 'unanswered' : undefined);
  await f.send(id);
  f.advance(3600000);
  assert.equal(await f.clickEdit({}, value(id)), outdated);
  assert.doesNotMatch(f.card(), /"tag":"form"/);
  assert.match(f.card(), /可能已经发出/);
  assert.equal(f.feishu.seen.length, 1);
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
        assert.equal(f.deliveryOf(id).state, 'failed');
        assert.equal(unsure.test(await f.failure(id)), step === 'send');
        nothingBy(f, 'channel');
        // A step before the first message either fails, and the owner reads that all goes through the channel then, or is cut by the stop.
        const byChannel = !stuck && step !== 'send';
        assert.equal(/再次发送走所有者通道/.test(f.card()), byChannel);
        assert.equal(await f.send(id), undefined);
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
  // What is left needs none of the ids of the channel, so another one makes no difference.
  f.channel.name = 'other-chat';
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
  f.saveLogins([]);
  await f.restart();
  assert.match((await f.send(id))!, /可能已经发出；这次没有发出去：.*请先授权登录/);
  f.saveLogins([login(appA)]);
  await f.restart();
  f.feishu.fault = () => undefined;
  assert.equal(await f.send(id), undefined);
  assert.deepEqual(f.feishu.contents(), ['正文']);
  nothingBy(f, 'channel');
});
test('a text that Feishu sent, or may have, cannot be changed any more, and what is left of it can', async (t) => {
  const cases: Record<string, { fault: Fault; at: number; says: RegExp }> = {
    'the text got no answer': { fault: 'unanswered', at: 1, says: /可能已经发出，正文不能再改/ },
    'the text went out, and the next one was refused': {
      fault: { status: 400, body: { code: 1, msg: 'x' } },
      at: 2,
      says: /^正文已经发出，不能再修改$/,
    },
  };
  for (const [name, { fault, at, says }] of Object.entries(cases)) {
    const f = fixture(t);
    const id = await f.draft('send', { attachments: files });
    let sends = 0;
    f.feishu.fault = (step) => (step === 'send' && ++sends === at ? fault : undefined);
    await f.send(id);
    assert.equal(buttonOf(newest(f), 'edit'), undefined, name);
    const [{ editable, version, failure }] = (await f.running.messages.waitingDrafts()).items;
    assert.equal(editable, false);
    assert.doesNotMatch(failure!, /改了正文/);
    const seen = f.feishu.seen.length;
    await assert.rejects(
      f.running.messages.decide(id, { action: 'send', version, text: '改过的' }),
      (e: Error & { code?: string }) => e.code === 'changed' && says.test(e.message),
      name,
    );
    assert.equal(f.feishu.seen.length, seen);
    // What the page shows, sent back as it is, changes nothing.
    assert.equal(await f.send(id, '正文'), undefined);
    assert.deepEqual(f.feishu.contents(), ['正文', 'image_key', 'file_key']);
    nothingBy(f, 'channel');
  }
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
  assert.match(f.card(), /再次发送走所有者通道：.*另一个账号/);
  assert.equal(await f.send(id), undefined);
  assert.deepEqual(f.channel.seen, [agentPrefix + '正文', '截图.png', '季度报告.pdf']);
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
  assert.ok(failure!.includes(`${until} 前重发不会重复，之后再发可能会多发一条`), failure);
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
    const until = /\d+月\d+日 \d\d:\d\d 前重发不会重复/.exec((await f.send(id))!);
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
test('a text that the owner changes goes out as the form said, or not before they saw how', async (t) => {
  type Edit = { given?: (f: Fixture) => void; to?: string; now: RegExp; goes: string };
  const refusal = { status: 400, body: { code: 230028, msg: 'refused' } };
  const cases: Record<string, Edit> = {
    'another account logged in after the form was opened': {
      given: (f) => f.running.changeLogins([other]),
      now: /内容或发送方式已经变了/,
      goes: '正文',
    },
    'the new text does not fit into a message of Feishu': {
      to: '短\n'.repeat(1500),
      now: /这次没有发送：正文已保存，但发送方式、账号或者会 @ 的人变了，请看过再发送/,
      goes: agentPrefix + '短\n'.repeat(1500),
    },
  };
  for (const [name, { given, to = '改过的', now, goes }] of Object.entries(cases)) {
    const f = fixture(t);
    await f.draft('send', {});
    await f.clickEdit(newest(f));
    const form = newest(f);
    given?.(f);
    assert.match((await f.clickSend(form, to)) + f.card(), now, name);
    nothingBy(f, 'official');
    nothingBy(f, 'channel');
    assert.doesNotMatch(f.card(), /"tag":"form"/, name);
    assert.equal(await f.clickSend(newest(f)), '正在发送');
    assert.deepEqual([...f.feishu.contents(), ...f.channel.seen], [goes], name);
  }
  // Refused by Feishu, so the form says that the draft goes through the channel, and so it does, whoever is logged in by then.
  for (const where of ['form', 'web page']) {
    const f = fixture(t);
    const id = await f.draft('send', {});
    f.feishu.fault = (step) => (step === 'send' ? refusal : undefined);
    assert.match((await f.send(id))!, /^发送失败：.*230028/);
    f.feishu.fault = () => undefined;
    await f.clickEdit(newest(f));
    const form = newest(f);
    const { version } = (await f.running.messages.waitingDrafts()).items[0];
    assert.match(f.card(), /再次发送走所有者通道/);
    f.running.changeLogins([other]);
    if (where === 'form') await f.clickSend(form, '改过的');
    else await f.running.messages.decide(id, { action: 'send', version, text: '改过的' });
    assert.deepEqual(f.channel.seen, [agentPrefix + '改过的']);
    nothingBy(f, 'official');
    assert.match(f.receipt(id).notOfficial!, /230028/);
  }
});
test('a text that was saved and not sent stays saved, on every card and through a restart', async (t) => {
  const f = fixture(t);
  const id = await f.draft('send', { ...mention, attachments: files });
  await f.clickEdit(newest(f));
  await f.clickSend(newest(f), '改过的');
  assert.match(f.card(), /这次没有发送：正文已保存，但发送方式、账号或者会 @ 的人变了，请看过再发送/);
  assert.match(f.card(), /"改过的"/);
  await assert.rejects(f.ask('withdraw', { draftId: id }), /所有者改过这份草稿/);
  await f.restart();
  const [{ text, notes }] = (await f.running.messages.waitingDrafts()).items;
  assert.deepEqual([text, notes], ['改过的', ['以你的身份（所有者）发送，飞书会标明由 机器人 A 发送']]);
  assert.equal(await f.clickSend(newest(f)), '正在发送');
  assert.deepEqual(f.feishu.contents(), ['改过的', 'image_key', 'file_key']);
  assert.equal(f.feishu.steps.filter((step) => step === 'members').length, 0);
});

test('a text that was saved and not sent is not said to have gone out because Bridge stopped in the send before', async (t) => {
  const f = fixture(t);
  const id = await f.draft('send', { ...mention, attachments: files });
  f.feishu.fault = (step) => (step.startsWith('upload') ? 'stuck' : undefined);
  await f.sendStuck(id);
  await f.restart();
  f.feishu.fault = () => undefined;
  assert.match((await f.send(id, '改过的'))!, /^正文已保存，还没有发送/);
  await f.restart();
  assert.doesNotMatch(await f.failure(id), unsure);
  assert.equal(await f.send(id), undefined);
  assert.deepEqual(f.feishu.contents(), ['改过的', 'image_key', 'file_key']);
  nothingBy(f, 'channel');
});

test('a changed text that Bridge stopped before it was sent says so, and that the text before may have gone out', async (t) => {
  const f = fixture(t, { logins: [] });
  f.message('m1');
  await f.attach('m1');
  const id = await f.draft('reply', { messageId: 'm1' });
  f.channel.fault = () => ({ error: coded('channel_unreachable', ''), received: true });
  await f.send(id);
  f.channel.fault = () => ({ received: false });
  await f.sendStuck(id, '改过的');
  await f.restart();
  assert.match(await f.failure(id), /可能已经发出：发送时 Bridge 重启了。.*再发可能会多发一条/);
  // Whoever logs in by then: the channel knows what it was asked, and Feishu does not.
  f.running.changeLogins([login(appA)]);
  f.channel.fault = () => undefined;
  assert.equal(await f.send(id), undefined);
  assert.deepEqual(f.channel.seen, [agentPrefix + '正文', agentPrefix + '改过的']);
  nothingBy(f, 'official');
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
  await sendThroughChannel(f, byName, /不止一位 孙七/);
});
test('a draft whose id and name are of two people mentions the one whom its card names, or nobody', async (t) => {
  const f = fixture(t);
  f.message('m1');
  await f.attach('m1');
  await f.send(await f.draft('reply', { messageId: 'm1' }));
  // The channel gave u-zhao as the sender of m1, who is 赵六.
  const mixed = (name: string) => f.draft('send', { text: `@${name} 看`, mentions: [{ id: 'u-zhao', name }] });
  const id = await mixed('孙七');
  assert.equal((await listedDraft(f)).notes!.at(-1), '会 @ 孙七');
  assert.equal(await f.send(id), undefined);
  assert.equal(f.feishu.contents().at(-1), '<ou_a_sun> 看');
  assert.deepEqual(f.receipt(id).official!.mentioned, ['孙七']);
  await sendThroughChannel(f, await mixed('钱八'), /群成员里没有找到 钱八/);
  // Now 孙七 is known too, as another one than the draft says.
  f.message('m2', { sender: { id: 'u-sun', name: '孙七' }, at: f.now() - 1000 }, { from: sun });
  await f.attach('m2');
  await f.send(await f.draft('reply', { messageId: 'm2' }));
  await sendThroughChannel(f, await mixed('孙七'), /群成员里没有找到 孙七/);
  assert.deepEqual(f.feishu.contents(), ['<ou_a_zhao> 正文', '<ou_a_sun> 看', '<ou_a_sun> 正文']);
});
test('a person who is called otherwise by now is still mentioned, and known by the new name once a message of theirs was found', async (t) => {
  const f = fixture(t);
  f.message('m1');
  await f.attach('m1');
  await f.send(await f.draft('reply', { messageId: 'm1' }));
  const renamed = { id: 'u-zhao', name: '赵六六' };
  f.feishu.members.oc_1 = [{ ...zhao, name: renamed.name }, sun];
  const greet = async () => {
    const id = await f.draft('send', { text: '@赵六六 看', mentions: [renamed] });
    const steps = f.feishu.steps.length;
    assert.equal(await f.send(id), undefined);
    assert.equal(f.feishu.contents().at(-1), '<ou_a_zhao> 看');
    assert.deepEqual(f.receipt(id).official!.mentioned, ['赵六六']);
    return f.feishu.steps.slice(steps);
  };
  assert.deepEqual(await greet(), ['members', 'send']);
  f.message('m2', { sender: renamed, at: f.now() - 1000 });
  await f.attach('m2');
  assert.equal(await f.send(await f.draft('reply', { messageId: 'm2' })), undefined);
  await f.restart();
  assert.deepEqual(await greet(), ['send']);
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
  const source = { app: 'cli_a', channel: 'one' };
  const person = (id: string, official: string): Found => ({
    kind: 'user',
    id,
    name: '赵六',
    official,
    foundBy: 'sender',
  });
  const of = (id: string, more = {}) => ids.of({ ...source, kind: 'user', ...more }, id);
  assert.equal(ids.record(source, [person('u-1', 'ou_1')]), true);
  assert.equal(ids.record(source, [person('u-1', 'ou_1')]), true);
  assert.equal(of('u-1'), 'ou_1');
  assert.equal(ids.channelId({ ...source, kind: 'user' }, 'ou_1'), 'u-1');
  for (const other of [{ app: 'cli_b' }, { channel: 'two' }, { kind: 'message' }])
    assert.equal(of('u-1', other), undefined);
  // Both ids of what is found now are known, each to belong to another.
  ids.record(source, [person('u-2', 'ou_2')]);
  assert.equal(ids.record({ ...source, app: 'cli_b' }, [person('u-1', 'ou_2')]), true);
  assert.equal(ids.record(source, [person('u-1', 'ou_2')]), false);
  assert.deepEqual([of('u-1'), of('u-2')], [undefined, undefined]);
  assert.equal(of('u-1', { app: 'cli_b' }), 'ou_2');
  // What is found together is kept together or not at all, also when it contradicts itself.
  ids.record(source, [person('u-1', 'ou_1'), person('u-2', 'ou_2')]);
  assert.equal(ids.record(source, [person('u-3', 'ou_3'), person('u-2', 'ou_other')]), false);
  assert.deepEqual([of('u-1'), of('u-2'), of('u-3')], ['ou_1', undefined, undefined]);
  assert.equal(ids.record(source, [person('u-4', 'ou_4'), person('u-5', 'ou_4')]), false);
  assert.deepEqual([of('u-4'), of('u-5')], [undefined, undefined]);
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
