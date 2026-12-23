import test from 'node:test';
import { threadSink } from './thread-sink.ts';
import { fits } from '../feishu/message-cards.ts';
import { assert, type Card, noImages, readyTopic } from '../testing/fixtures.ts';
const markdownIn = (card: object): string => (card as Card).body.elements[0].content;
// The bot @s people: an @名字 in a reply that matches one member of the chat becomes a mention in the card.
const chatMembers = [
  { openId: 'ou_fan', name: '赵六' },
  { openId: 'ou_kai', name: '孙小七' },
  { openId: 'ou_a1', name: '李明' },
  { openId: 'ou_a2', name: '李明' },
  { openId: 'ou_amy', name: 'Amy Wu' },
];
async function mentioned(
  text: string,
  members: () => Promise<typeof chatMembers>,
  options: { limit?: number; access?: 'members' | 'replies' } = {},
) {
  const f = await readyTopic({ binding: { access: options.access ?? 'members' }, config: { openToMembers: true } });
  try {
    const sink = threadSink({
      store: f.store.topics,
      app: f.deps.app,
      post: (t, c) => f.topics.post(t, c),
      members,
      ...noImages,
      ...(options.limit && { memberWaitMs: options.limit }),
    });
    await sink.send(f.store.links.idFor(f.t.id), { text }, 'k');
    return f.replies.map((r) => markdownIn(r[3].card));
  } finally {
    f.close();
  }
}
test('an @name in a reply that matches one member of the chat becomes a mention', async () => {
  assert.deepEqual(await mentioned('@赵六 请看一下，@孙小七 也看下', async () => chatMembers), [
    '<at id=ou_fan></at> 请看一下，<at id=ou_kai></at> 也看下',
  ]);
});
test('in a group where only the owner opens topics, whose topics its members talk in, an @name in a reply becomes a mention too', async () => {
  assert.deepEqual(await mentioned('@赵六 请看一下', async () => chatMembers, { access: 'replies' }), [
    '<at id=ou_fan></at> 请看一下',
  ]);
});
test('a name with a space matches whole, and the name ends where the member name ends', async () => {
  assert.deepEqual(await mentioned('cc @Amy Wu, thanks @赵六你看', async () => chatMembers), [
    'cc <at id=ou_amy></at>, thanks <at id=ou_fan></at>你看',
  ]);
});
test('a name that no member has, or that two members share, stays text', async () => {
  const text = '@王五 和 @李明 都看下';
  assert.deepEqual(await mentioned(text, async () => chatMembers), [text]);
});
test('a name inside code stays text', async () => {
  const text = '`@赵六` 和\n```\n@赵六\n```\n@赵六 再 @赵六';
  assert.deepEqual(await mentioned(text, async () => chatMembers), [
    '`@赵六` 和\n```\n@赵六\n```\n<at id=ou_fan></at> 再 <at id=ou_fan></at>',
  ]);
});
test('an @ that follows a letter is not a mention, so an address stays text', async () => {
  const text = '联系 a@赵六.com';
  assert.deepEqual(await mentioned(text, async () => chatMembers), [text]);
});
test('a reply without @ is unchanged and does not look the members up', async () => {
  let lookups = 0;
  const text = '没有提到任何人';
  assert.deepEqual(
    await mentioned(text, async () => {
      lookups++;
      return chatMembers;
    }),
    [text],
  );
  assert.equal(lookups, 0);
});
test('a member lookup that fails or takes too long still posts the reply as plain text', async () => {
  const text = '@赵六 请看一下';
  assert.deepEqual(
    await mentioned(text, async () => {
      throw Error('没有权限');
    }),
    [text],
  );
  assert.deepEqual(await mentioned(text, () => new Promise(() => {}), { limit: 20 }), [text]);
});
test('a long reply with mentions still splits within the size limit', async () => {
  const text = Array(600)
    .fill('@赵六 ' + '字'.repeat(40))
    .join('\n');
  const f = await readyTopic({ binding: { access: 'members' }, config: { openToMembers: true } });
  try {
    const sink = threadSink({
      store: f.store.topics,
      app: f.deps.app,
      post: (t, c) => f.topics.post(t, c),
      members: async () => chatMembers,
      ...noImages,
    });
    await sink.send(f.store.links.idFor(f.t.id), { text }, 'k');
    assert.ok(f.replies.length > 1);
    for (const r of f.replies) assert.ok(fits(r[3].card));
    assert.match(markdownIn(f.replies[0][3].card), /^<at id=ou_fan><\/at> /);
    assert.equal((f.replies[0][3].card as Card).config?.summary?.content.includes('<at'), false);
  } finally {
    f.close();
  }
});
test('in a binding that is only for the owner an @name stays text and the members are not looked up', async () => {
  const f = await readyTopic();
  try {
    let lookups = 0;
    const members = async () => {
      lookups++;
      return chatMembers;
    };
    const sink = threadSink({
      store: f.store.topics,
      app: f.deps.app,
      post: (t, c) => f.topics.post(t, c),
      members,
      ...noImages,
    });
    const text = '草稿里提到了 @赵六 和 @孙小七';
    await sink.send(f.store.links.idFor(f.t.id), { text }, 'k');
    assert.deepEqual(
      f.replies.map((r) => markdownIn(r[3].card)),
      [text],
    );
    assert.equal(lookups, 0);
  } finally {
    f.close();
  }
});
test('in a topic whose binding is gone an @name stays text and the members are not looked up', async () => {
  const f = await readyTopic({ binding: { access: 'members' }, config: { openToMembers: true } });
  try {
    f.store.data.bindings = [];
    let lookups = 0;
    const members = async () => {
      lookups++;
      return chatMembers;
    };
    const sink = threadSink({
      store: f.store.topics,
      app: f.deps.app,
      post: (t, c) => f.topics.post(t, c),
      members,
      ...noImages,
    });
    await sink.send(f.store.links.idFor(f.t.id), { text: '@赵六 请看' }, 'k');
    assert.deepEqual(
      f.replies.map((r) => markdownIn(r[3].card)),
      ['@赵六 请看'],
    );
    assert.equal(lookups, 0);
  } finally {
    f.close();
  }
});
