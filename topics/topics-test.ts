import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../store/core.ts';
import { Topics } from './topics.ts';
import type { Binding, Topic } from '../store/state.ts';
import type { NormalizedMessage } from '@larksuite/channel';
import {
  allowed,
  assert,
  coded,
  cotLog,
  type DepsOf,
  otherApp,
  route,
  startOf,
  topicFixture,
} from '../testing/fixtures.ts';
test('a binding that requires the mention ignores every message without it, a follow-up in a topic thread too: it is not recorded and gets no reaction, prompt, notice or COT', async () => {
  const f = topicFixture({ binding: { requireMention: true } });
  try {
    await f.send({ messageId: 'om_1', content: 'no mention' });
    assert.deepEqual([f.store.data.topics.length, f.rt.calls.length], [0, 0]);
    await f.send({ messageId: 'om_2', content: 'with mention', mentionedBot: true });
    const t = f.store.data.topics[0];
    f.rt.calls.length = 0;
    f.reacted.length = 0;
    f.api.length = 0;
    delete t.cot;
    await f.send({ messageId: 'om_3', rootId: 'om_2', content: 'follow-up' });
    assert.deepEqual(
      [f.rt.calls, f.reacted, f.replies, f.api, t.messageIds, new Store(f.dir).data.topics[0].messageIds],
      [[], [], [], [], ['om_2'], ['om_2']],
    );
    await f.send({ messageId: 'om_4', rootId: 'om_2', content: 'mentioned follow-up', mentionedBot: true });
    assert.deepEqual(f.rt.calls, [
      ['list', {}],
      ['prompt', { agent: 'a1', text: 'mentioned follow-up' }],
    ]);
    assert.deepEqual(t.messageIds, ['om_2', 'om_4']);
    assert.deepEqual(
      f.reacted.map((r) => r[1]),
      ['om_4'],
    );
    assert.deepEqual(cotLog(f)[0], ['create', 'om_4']);
  } finally {
    f.close();
  }
});
test('a binding without the mention requirement, which every direct chat has, handles messages without the mention: a root message, a follow-up in its thread and /stop', async () => {
  const f = topicFixture({ binding: { requireMention: false } });
  try {
    await f.send({ messageId: 'om_1', content: 'one' });
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    f.rt.agents[0].status = 'working';
    await f.send({ messageId: 'om_3', rootId: 'om_1', content: '/stop' });
    assert.deepEqual(
      f.rt.calls.filter((c) => ['prompt', 'interrupt'].includes(c[0])),
      [
        ['prompt', { agent: 'a1', text: 'one' }],
        ['prompt', { agent: 'a1', text: 'two' }],
        ['interrupt', { agent: 'a1' }],
      ],
    );
    assert.deepEqual(f.store.data.topics[0].messageIds, ['om_1', 'om_2', 'om_3']);
  } finally {
    f.close();
  }
});
test('begin opens a topic of the binding under any root message, also one the bot posted, and gives its agent a text: the record is on disk before anything is awaited, nothing gets a reaction, the COT answers the root and the given fields go into the record', async () => {
  const f = topicFixture();
  try {
    const { topic, delivered } = f.topics.begin(allowed, f.b, 'om_root', {
      title: '每天的报告',
      msg: { messageId: 'om_root', content: ' 写一份报告\n' },
      fields: { openKey: 'k1' },
    });
    assert.deepEqual(f.store.data.topics, [topic]);
    assert.deepEqual(
      new Store(f.dir).data.topics.map((t) => [t.rootId, t.state, t.messageIds, t.openKey]),
      [['om_root', 'starting', ['om_root'], 'k1']],
    );
    const agent = await delivered;
    assert.equal(agent!.ref, 'a1');
    assert.deepEqual([topic.state, topic.title, topic.chatId, topic.machineId], ['ready', '每天的报告', 'oc_1', 'm']);
    assert.deepEqual(f.rt.calls, [
      ['start', startOf(topic)],
      ['claim', { agent: 'a1' }],
      ['prompt', { agent: 'a1', text: '写一份报告' }],
    ]);
    assert.deepEqual([f.reacted, f.replies], [[], []]);
    assert.deepEqual(cotLog(f)[0], ['create', 'om_root']);
    assert.equal(topic.cot!.origin, 'om_root');
    // A topic that fails to start resolves to nothing.
    f.rt.on.start = () => {
      throw coded('runtime_refused', 'no live terminal');
    };
    assert.equal(
      await f.topics.begin(allowed, f.b, 'om_root2', { title: 'x', msg: { messageId: 'om_root2', content: 'x' } })
        .delivered,
      undefined,
    );
    assert.equal(f.store.data.topics[1].state, 'failed');
  } finally {
    f.close();
  }
});
test('topics still starting when Bridge restarts are marked failed, and ended at that time so that the sweep removes the workspace they may have', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-topics-'));
  try {
    const store = new Store(dir);
    store.data.topics = [
      { id: 't1', state: 'starting', error: '' },
      { id: 't2', state: 'ready', error: '' },
      { id: 't3', state: 'choosing', error: '', adopted: { picker: 'om_card' } },
    ] as Topic[];
    store.save();
    // Starting reads only the state file; it only starts to observe the task core, which reads nothing yet.
    const before = Date.now();
    const deps = {
      herdr: async () => {},
      machine: () => {},
      reply: async () => {},
      tasks: { observe: () => () => {} },
    };
    new Topics(new Store(dir), deps as unknown as DepsOf<typeof Topics>);
    const topics = new Store(dir).data.topics;
    assert.deepEqual(
      topics.map((t) => [t.state, t.error]),
      [
        ['failed', 'Bridge 重启时 Agent 启动未完成'],
        ['ready', ''],
        ['choosing', ''],
      ],
    );
    assert.ok(topics[0].endedAt! >= before && topics[0].endedAt! <= Date.now());
    assert.deepEqual([topics[1].endedAt, topics[2].endedAt], [undefined, undefined]);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});
test('a reply in the direct chat to a draft card goes to the topic of that draft as a message in its thread, and opens no new topic', async () => {
  const f = topicFixture();
  try {
    await f.send({ messageId: 'om_1', content: '整理周报' });
    const [topic] = f.store.data.topics;
    topic.deliveryCards = { d1: 'om_dm_card' };
    topic.cardsInOwnerChat = ['d1'];
    const direct: Binding = { ...route, id: 'dm', chatId: 'oc_dm', chatType: 'p2p' };
    f.store.data.bindings.push(direct);
    f.rt.calls.length = 0;
    await f.topics.handle(allowed, direct, {
      senderType: 'user',
      senderId: 'ou_user',
      chatId: 'oc_dm',
      rawContentType: 'text',
      messageId: 'om_2',
      rootId: 'om_dm_card',
      replyToMessageId: 'om_dm_card',
      content: '语气软一点',
    } as NormalizedMessage);
    assert.equal(f.store.data.topics.length, 1);
    assert.deepEqual(topic.messageIds, ['om_1', 'om_2']);
    assert.deepEqual(f.rt.calls, [
      ['list', {}],
      ['prompt', { agent: 'a1', text: '语气软一点' }],
    ]);
    // A reply to any other message of the direct chat still opens a topic of its own.
    await f.topics.handle(allowed, direct, {
      senderType: 'user',
      senderId: 'ou_user',
      chatId: 'oc_dm',
      rawContentType: 'text',
      messageId: 'om_3',
      rootId: 'om_other',
      replyToMessageId: 'om_other',
      content: '别的事',
    } as NormalizedMessage);
    assert.equal(f.store.data.topics.length, 2);
  } finally {
    f.close();
  }
});
test('in a direct chat of an owner that has no binding, where the bot writes to an app without one, a reply to any copy of a draft card goes to the topic of that draft and asks for no binding; any other message is left to the binding card', async () => {
  const f = topicFixture();
  try {
    await f.send({ messageId: 'om_1', content: '整理周报' });
    const [topic] = f.store.data.topics;
    // The card of draft d1 went to two owners by open_id (see Messages.post).
    topic.deliveryCards = { d1: 'om_dm_card' };
    topic.cardCopies = { d1: ['om_dm_copy'] };
    topic.cardsInOwnerChat = ['d1'];
    f.rt.calls.length = 0;
    const reply = (messageId: string, card: string, content: string) =>
      ({
        senderType: 'user',
        senderId: 'ou_user',
        chatId: 'oc_owner',
        chatType: 'p2p',
        rawContentType: 'text',
        messageId,
        rootId: card,
        replyToMessageId: card,
        content,
      }) as NormalizedMessage;
    assert.equal(f.topics.handleUnbound(allowed, reply('om_2', 'om_dm_card', '语气软一点')), true);
    await f.topics.queue(topic, () => {});
    assert.equal(f.topics.handleUnbound(allowed, reply('om_3', 'om_dm_copy', '再短一点')), true);
    await f.topics.queue(topic, () => {});
    assert.deepEqual(
      f.store.data.topics.map((t) => t.id),
      [topic.id],
    );
    assert.deepEqual(topic.messageIds, ['om_1', 'om_2', 'om_3']);
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'prompt').map((c) => c[1].text),
      ['语气软一点', '再短一点'],
    );
    // A reply to another message, a reply that came through another app, and a message in a group are not for the topics.
    assert.equal(f.topics.handleUnbound(allowed, reply('om_4', 'om_other', '别的事')), false);
    assert.equal(f.topics.handleUnbound(otherApp, reply('om_5', 'om_dm_card', '语气软一点')), false);
    assert.equal(
      f.topics.handleUnbound(allowed, { ...reply('om_6', 'om_dm_card', '语气软一点'), chatType: 'group' }),
      false,
    );
    assert.deepEqual(topic.messageIds, ['om_1', 'om_2', 'om_3']);
  } finally {
    f.close();
  }
});
