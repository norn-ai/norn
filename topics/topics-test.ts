import test from 'node:test';
import { Store } from '../server/storage.ts';
import type { Binding } from '../feishu/contracts.ts';
import type { Topic } from './contracts.ts';
import type { NormalizedMessage } from '@larksuite/channel';
import {
  allowed,
  assert,
  coded,
  cotLog,
  otherApp,
  readyTopic,
  route,
  startOf,
  starts,
  topicFixture,
} from '../testing/fixtures.ts';
test('a binding that requires the mention ignores every message without it, a follow-up in a topic thread too: it is not recorded and gets no reaction, prompt, notice or COT', async () => {
  const f = topicFixture({ binding: { requireMention: true } });
  try {
    await f.send({ messageId: 'om_1', content: 'no mention' });
    await f.settle();
    assert.deepEqual([f.store.data.topics.length, f.rt.calls.length], [0, 0]);
    await f.send({ messageId: 'om_2', content: 'with mention', mentionedBot: true });
    await f.settle();
    const t = f.store.data.topics[0];
    // The turn of the first message is over, so that the next message that is let through starts a turn of its own.
    f.endTurn('a1', 'done');
    await f.poll();
    f.rt.calls.length = 0;
    f.reacted.length = 0;
    f.replies.length = 0;
    f.api.length = 0;
    await f.send({ messageId: 'om_3', rootId: 'om_2', content: 'follow-up' });
    await f.settle();
    assert.deepEqual(
      [f.rt.calls, f.reacted, f.replies, f.api, t.messageIds, new Store(f.dir).data.topics[0].messageIds],
      [[], [], [], [], ['om_2'], ['om_2']],
    );
    await f.send({ messageId: 'om_4', rootId: 'om_2', content: 'mentioned follow-up', mentionedBot: true });
    await f.settle();
    assert.deepEqual(f.prompts('a1'), ['mentioned follow-up']);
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
    await f.settle();
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    await f.settle();
    f.agentOf('a1').status = 'working';
    await f.poll();
    await f.send({ messageId: 'om_3', rootId: 'om_1', content: '/stop' });
    await f.settle();
    assert.deepEqual(f.prompts('a1'), ['one', 'two']);
    assert.equal(f.rt.calls.filter((c) => c[0] === 'interrupt').length, 1);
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
    await delivered;
    await f.settle();
    assert.deepEqual([topic.state, topic.title, topic.chatId, topic.machineId], ['open', '每天的报告', 'oc_1', 'm']);
    assert.deepEqual(starts(f), [startOf(topic)]);
    assert.deepEqual(f.prompts('a1'), ['写一份报告']);
    assert.deepEqual([f.reacted, f.replies], [[], []]);
    assert.deepEqual(cotLog(f)[0], ['create', 'om_root']);
    assert.equal(topic.cot!.origin, 'om_root');
    // A topic that fails to start is failed, and its message gets no prompt.
    f.rt.on.start = () => {
      throw coded('runtime_refused', 'no live terminal');
    };
    f.topics.begin(allowed, f.b, 'om_root2', { title: 'x', msg: { messageId: 'om_root2', content: 'x' } });
    await f.settle();
    assert.equal(f.store.data.topics[1].state, 'failed');
    assert.deepEqual(f.prompts('a1'), ['写一份报告']);
  } finally {
    f.close();
  }
});
test('a topic that was still starting when Bridge restarted starts again, and the message that waited for it reaches its agent once; a topic that waited for the choice of an agent to adopt stays as it was', async () => {
  const f = topicFixture();
  try {
    await f.restart(() => {
      const store = new Store(f.dir);
      const base = {
        bindingId: 'b',
        appId: 'a',
        chatId: 'oc_1',
        error: '',
        reactions: [],
        cards: [],
        createdAt: Date.now(),
      };
      store.data.topics = [
        {
          ...base,
          id: 't1',
          rootId: 'om_1',
          title: '整理周报',
          state: 'starting',
          messageIds: ['om_1'],
          pending: [{ messageId: 'om_1', content: '整理周报' }],
        },
        {
          ...base,
          id: 't3',
          rootId: 'om_3',
          title: '接管',
          state: 'choosing',
          messageIds: ['om_3'],
          adopted: { picker: 'om_card' },
        },
      ] as Topic[];
      store.save();
    });
    await f.settle();
    const [starting, choosing] = new Store(f.dir).data.topics;
    assert.deepEqual([starting.state, starting.session, starting.pending], ['open', 't1', undefined]);
    assert.deepEqual(f.prompts('a1'), ['整理周报']);
    assert.deepEqual([choosing.state, choosing.session], ['choosing', undefined]);
    assert.equal(starts(f).length, 1);
  } finally {
    f.close();
  }
});
test('a topic whose start opened its session just before Bridge stopped, which its record does not show yet, takes that session once Bridge started again: the message that waited reaches the agent that runs, with no second agent and nothing in the thread', async () => {
  const f = topicFixture();
  try {
    await f.send({ messageId: 'om_1', content: 'one' });
    await f.settle();
    const [t] = f.store.data.topics;
    f.endTurn('a1', '好的');
    await f.poll();
    f.replies.length = 0;
    // The state file as the stop left it: the session layer recorded the session, the topic did not yet, and a message came meanwhile.
    await f.restart(() => {
      const store = new Store(f.dir);
      const [stored] = store.data.topics;
      stored.state = 'starting';
      delete stored.session;
      stored.messageIds = [...stored.messageIds, 'om_2'];
      stored.pending = [{ messageId: 'om_2', content: 'two' }];
      store.save();
    });
    await f.settle();
    const [after] = new Store(f.dir).data.topics;
    assert.deepEqual([after.state, after.session, after.pending], ['open', t.id, undefined]);
    assert.deepEqual(f.prompts('a1'), ['one', 'two']);
    assert.equal(starts(f).length, 1);
    assert.deepEqual(f.replies, []);
  } finally {
    f.close();
  }
});
test('a topic that opened again on a new session just before Bridge stopped, which its record does not show yet, takes that session once Bridge started again: the message that waited reaches the agent that runs, with no third agent', async () => {
  const f = topicFixture();
  try {
    await f.send({ messageId: 'om_1', content: 'one' });
    await f.settle();
    const [t] = f.store.data.topics;
    f.endTurn('a1', '好的');
    await f.poll();
    await f.sessions.close(t.session!);
    await f.settle();
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    await f.settle();
    f.endTurn('a2', '好的');
    await f.poll();
    // The state file as the stop left it: the session layer recorded the second session, the topic did not yet, and a message came
    // meanwhile.
    await f.restart(() => {
      const store = new Store(f.dir);
      const [stored] = store.data.topics;
      stored.state = 'starting';
      stored.session = t.id;
      stored.messageIds = [...stored.messageIds, 'om_3'];
      stored.pending = [{ messageId: 'om_3', content: 'three' }];
      store.save();
    });
    await f.settle();
    assert.deepEqual(f.prompts('a2'), ['two', 'three']);
    assert.equal(starts(f).length, 2, 'no third agent starts');
  } finally {
    f.close();
  }
});
test('a reply in the direct chat to a draft card goes to the topic of that draft as a message in its thread, and opens no new topic', async () => {
  const f = await readyTopic();
  try {
    const [topic] = f.store.data.topics;
    topic.deliveryCards = { d1: 'om_dm_card' };
    topic.cardsInOwnerChat = ['d1'];
    const direct: Binding = { ...route, id: 'dm', chatId: 'oc_dm', chatType: 'p2p' };
    f.store.data.bindings.push(direct);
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
    await f.settle();
    assert.deepEqual(f.prompts('a1'), ['语气软一点']);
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
  const f = await readyTopic();
  try {
    const [topic] = f.store.data.topics;
    // The card of draft d1 went to two owners by open_id (see Messages.post).
    topic.deliveryCards = { d1: 'om_dm_card' };
    topic.cardCopies = { d1: ['om_dm_copy'] };
    topic.cardsInOwnerChat = ['d1'];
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
    await f.settle();
    assert.deepEqual(f.prompts('a1'), ['语气软一点', '再短一点']);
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
// A project whose topics work in a worktree of their own, which unbinding removes (an adopted or shared directory is left alone).
const isolatedProject = {
  project: { adopted: undefined, repos: ['git@github.com:example/work.git'], workMode: 'isolated' as const },
};
test('unbinding a chat closes the sessions of its topics and lets their agents stay in their terminals, removes their workspaces, and deletes the records only then', async () => {
  const f = await readyTopic(isolatedProject);
  try {
    const [topic] = f.store.data.topics;
    // The machine answers the removal of the workspace only when the test lets it, so that what is done before it can be looked at.
    let finishRemoval!: () => void;
    f.fake.removing = new Promise<void>((resolve) => (finishRemoval = resolve));
    const unbinding = f.topics.lifecycle.unbind('b');
    await f.settle();
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'release' || c[0] === 'close').map((c) => c[0]),
      ['release'],
    );
    assert.deepEqual(
      f.rt.agents.map((a) => [a.ref, a.claimed]),
      [['a1', false]],
    );
    assert.equal(f.dropped.length, 1);
    assert.deepEqual(
      new Store(f.dir).data.topics.map((t) => t.id),
      [topic.id],
    );
    finishRemoval();
    await unbinding;
    assert.deepEqual(f.store.data.topics, []);
    assert.deepEqual(new Store(f.dir).data.topics, []);
  } finally {
    f.close();
  }
});
test('unbinding a chat while a topic of it starts leaves the workspace that the start prepares alone, closes the agent that the start started before it gets any message, and the next cleanup removes the workspace and the record', async () => {
  const f = topicFixture(isolatedProject);
  try {
    // The agent starts only when the test lets it, as a start that takes a while does.
    let reached!: () => void;
    let startNow!: () => void;
    const atStart = new Promise<void>((resolve) => (reached = resolve));
    const gate = new Promise<void>((resolve) => (startNow = resolve));
    f.rt.on.start = async (params, run) => {
      reached();
      await gate;
      return run(params);
    };
    await f.send({ messageId: 'om_1', content: 'one' });
    await atStart;
    const [topic] = f.store.data.topics;
    await f.topics.lifecycle.unbind('b');
    assert.equal(f.topics.find(topic.id), undefined);
    assert.deepEqual(f.dropped, []);
    startNow();
    await f.settle();
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'close' || c[0] === 'release').map((c) => [c[0], c[1].agent]),
      [['close', 'a1']],
    );
    assert.deepEqual(f.prompts('a1'), []);
    await f.tick();
    assert.equal(f.dropped.length, 1);
    assert.deepEqual(new Store(f.dir).data.topics, []);
  } finally {
    f.close();
  }
});
test('the record of a topic of an unbound chat stays while its workspace cannot be removed, and goes with the cleanup that succeeds', async () => {
  const f = await readyTopic(isolatedProject);
  try {
    const [topic] = f.store.data.topics;
    f.fake.fail.remove = Error('machine is busy');
    await f.topics.lifecycle.unbind('b');
    assert.deepEqual(
      new Store(f.dir).data.topics.map((t) => t.id),
      [topic.id],
    );
    assert.equal(f.topics.find(topic.id), undefined);
    delete f.fake.fail.remove;
    await f.tick();
    assert.deepEqual(f.store.data.topics, []);
    assert.deepEqual(new Store(f.dir).data.topics, []);
  } finally {
    f.close();
  }
});
