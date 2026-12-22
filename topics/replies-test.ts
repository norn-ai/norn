import test from 'node:test';
import { assert, type Card, later, plainText, readyTopic, replyOf } from '../testing/fixtures.ts';

const markdownIn = (card: object): string => (card as Card).body.elements[0].content;

// What a reply that the runtime cut ends with.
const truncatedNote = plainText('（回复过长，已截断，完整内容请到 Agent 所在的终端查看）');

// The bytes of the request that sends card into a thread: the card serialized, as the content string of a serialized body.
const requestBytes = (card: object) =>
  Buffer.byteLength(JSON.stringify({ content: JSON.stringify(card), msg_type: 'interactive', reply_in_thread: true }));

type ReadyTopic = Awaited<ReturnType<typeof readyTopic>>;

// The agent a1 of the topic says each text in the turn under way, as its runtime then lists it, and Bridge reads what it said.
async function say(f: ReadyTopic, ...texts: string[]) {
  for (const text of texts) f.says('a1', text);
  await f.commit();
}

// The agent a1 says text, which its runtime cut when truncated is set, and Bridge reads it.
async function sayCut(f: ReadyTopic, text: string, truncated: boolean) {
  f.rt.stream('a1').reply(text, truncated);
  await f.commit();
}

const repliesOf = (f: ReadyTopic) => f.replies.map((r) => r[3]);

test('the replies of a topic agent are sent in order into its thread as cards without a header, whose summary is the beginning of the reply with its whitespace collapsed; a later reply is sent once and the earlier ones are not sent again', async () => {
  const f = await readyTopic();
  try {
    await say(f, '**第一条**', '第二条\n\n- 列表');
    assert.deepEqual(f.replies, [
      ['a', 'oc_1', 'om_1', replyOf('**第一条**')],
      ['a', 'oc_1', 'om_1', replyOf('第二条\n\n- 列表', '第二条 - 列表')],
    ]);
    f.replies.length = 0;
    await say(f, '第三条');
    assert.deepEqual(repliesOf(f), [replyOf('第三条')]);
    // Polling again without news sends nothing.
    f.replies.length = 0;
    await f.commit();
    assert.deepEqual(f.replies, []);
  } finally {
    f.close();
  }
});

test('the replies that came before the control plane restarted are in the thread once, and the replies after the restart follow them', async () => {
  const f = await readyTopic();
  try {
    await say(f, '重启前');
    await f.restart();
    await f.commit();
    await say(f, '重启后');
    assert.deepEqual(repliesOf(f), [replyOf('重启前'), replyOf('重启后')]);
  } finally {
    f.close();
  }
});

test('a truncated reply ends with a note pointing to the agent terminal, in plain text after its markdown', async () => {
  const f = await readyTopic();
  try {
    await sayCut(f, '很长的回复', true);
    await sayCut(f, '完整的回复', false);
    assert.deepEqual(repliesOf(f), [replyOf('很长的回复', '很长的回复', truncatedNote), replyOf('完整的回复')]);
  } finally {
    f.close();
  }
});

test('a reply too large for one card goes out as several cards in order, each request within 30 KB however much its text grows when serialized twice; a code block split between cards is closed and opened again with its info string, a line too long for a card is cut, and only the last card has the truncation note', async () => {
  const f = await readyTopic();
  try {
    // Serialized twice, a quote or backslash takes 4 bytes and a CJK character 3.
    const code = Array.from({ length: 700 }, (_, i) => `const path${i} = "C:\\\\路径\\\\${i}";`);
    const long = '"'.repeat(12000);
    const text = ['开头的说明', '```ts', ...code, '```', '代码之后', long, '结尾'].join('\n');
    assert.ok(Buffer.byteLength(text) <= 64 * 1024);
    await sayCut(f, text, true);
    const cards = f.replies.map((r) => r[3].card);
    const parts = cards.map(markdownIn);
    const lines = parts.flatMap((p) => p!.split('\n'));
    assert.ok(cards.length > 2);
    for (const [i, card] of cards.entries()) {
      assert.ok(requestBytes(card) <= 30000, `card ${i}: ${requestBytes(card)} bytes`);
      assert.equal(card.header, undefined);
      assert.equal(card.config!.width_mode, 'fill');
      const summary = card.config!.summary.content;
      assert.ok(
        [...summary].length <= 100 && parts[i].replace(/\s+/g, ' ').trim().startsWith(summary.replace(/…$/, '')),
        `card ${i}: ${summary}`,
      );
      // Every card opens and closes its code blocks.
      assert.equal(parts[i].split('\n').filter((l) => l.startsWith('```')).length % 2, 0, `card ${i}`);
      assert.deepEqual(card.body.elements.slice(1), i === cards.length - 1 ? [truncatedNote] : [], `card ${i}`);
    }
    // Splitting does not waste the room of a card.
    assert.ok(requestBytes(cards[0]) > 20000);
    assert.ok(parts[0].startsWith('开头的说明\n```ts\nconst path0 ') && parts[0].endsWith('\n```'));
    assert.ok(parts[1].startsWith('```ts\nconst '));
    assert.ok(parts.at(-1)!.endsWith('\n结尾'));
    // No code line is lost or cut; the long line is cut into pieces that start cards and add up to it.
    assert.deepEqual(
      lines.filter((l) => l.startsWith('const ')),
      code,
    );
    const pieces = lines.filter((l) => /^"+$/.test(l));
    assert.ok(pieces.length > 1);
    assert.equal(pieces.join(''), long);
    for (const piece of pieces) assert.ok(parts.some((p) => p!.startsWith(piece)));
    assert.deepEqual(
      lines.filter((l) => !l.startsWith('const ') && !/^"+$/.test(l) && !l.startsWith('```')),
      ['开头的说明', '代码之后', '结尾'],
    );
  } finally {
    f.close();
  }
});

test('a card that fails ends its reply: the cards after it are dropped, nothing is sent again and the next reply still goes out', async () => {
  const f = await readyTopic();
  try {
    const { deps } = f.topics;
    const reply = deps.reply;
    let calls = 0;
    deps.reply = async (...args) => {
      if (++calls === 2) throw Error('飞书未连接');
      return reply(...args);
    };
    await say(f, Array(300).fill('"'.repeat(100)).join('\n'), '下一条');
    await f.commit();
    assert.equal(calls, 3);
    assert.equal(f.replies.length, 2);
    assert.ok(markdownIn(f.replies[0][3].card).startsWith('"'.repeat(100) + '\n'));
    assert.deepEqual(f.replies[1][3], replyOf('下一条'));
  } finally {
    f.close();
  }
});

test('a reply that Feishu refuses does not stop the topic: the next reply goes out', async () => {
  const f = await readyTopic();
  try {
    const { deps } = f.topics;
    const reply = deps.reply;
    deps.reply = async (...args) => {
      if (markdownIn((args[3] as { card: object }).card) === '一') throw Error('飞书未连接');
      return reply(...args);
    };
    await say(f, '一');
    await say(f, '二');
    assert.deepEqual(repliesOf(f), [replyOf('二')]);
  } finally {
    f.close();
  }
});

test('replies reach the thread while another message of the thread is being handed to the agent', async () => {
  const f = await readyTopic();
  try {
    f.rt.on.prompt = async (params, run) => {
      await later(20);
      return run(params);
    };
    f.says('a1', 'done');
    await Promise.all([f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' }), f.commit()]);
    await f.settle();
    assert.deepEqual(repliesOf(f), [replyOf('done')]);
    assert.deepEqual(f.prompts('a1'), ['two']);
  } finally {
    f.close();
  }
});

test('when an agent says its last replies and ends its turn, the replies are sent before the reaction of its message is removed', async () => {
  // Without a COT, which would take the place of the reaction, the message keeps its reaction until its turn ends.
  const f = await readyTopic({ cot: false });
  try {
    const events: string[] = [];
    const { deps } = f.topics;
    const reply = deps.reply;
    const unreact = deps.unreact;
    deps.reply = async (...args) => {
      events.push('reply ' + markdownIn((args[3] as { card: object }).card));
      return reply(...args);
    };
    deps.unreact = async (...args) => {
      events.push('unreact ' + args[1]);
      return unreact(...args);
    };
    f.says('a1', 'a');
    f.endTurn('a1', 'b');
    await f.commit();
    assert.deepEqual(events, ['reply a', 'reply b', 'unreact om_1']);
  } finally {
    f.close();
  }
});

test('progress leaves reactions and COT open until the machine confirms its final pointer; the thread shows the progress only once the turn names it the final reply, as its text alone, once', async (t) => {
  const f = await readyTopic();
  t.after(f.close);
  const log = f.rt.log(f.m.id);
  await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'more' });
  await f.settle();
  const sourceId = ['file', 'claude', 's', 'reply', null, 'one', 0];
  log.emit('a1', { type: 'reply', text: 'pending', phase: 'progress', sourceId, displayTruncated: true });
  await f.settle();
  assert.deepEqual(f.unreacted, [['a', 'om_1', 'r_om_1']]);
  assert.ok(f.t.cot);
  assert.deepEqual(f.replies, []);
  log.emit('a1', {
    type: 'turn.ended',
    reason: 'completed',
    input: log.turnInput('a1'),
    joined: [log.lastInput('a1')!.id],
    final: sourceId,
  });
  await f.settle();
  assert.equal(f.t.cot, undefined);
  assert.deepEqual(f.unreacted, [
    ['a', 'om_1', 'r_om_1'],
    ['a', 'om_2', 'r_om_2'],
  ]);
  assert.equal(f.replies.length, 1);
  assert.deepEqual(f.replies[0][3].card.body.elements, [{ tag: 'markdown', content: 'pending' }, truncatedNote]);
});

// The report of background work that the agent finished after its turn ended shows as its text alone, like any other reply: a line that
// says what it is gives the owner nothing to do.
test('a report of background work after the turn ended shows as its text alone, and the confirmation of its final segment posts nothing', async (t) => {
  const f = await readyTopic();
  t.after(f.close);
  const log = f.rt.log(f.m.id);
  const parent = log.log.find((e) => e.process === 'a1' && e.type === 'turn.started')!.turnId!;
  f.endTurn('a1', '先做到这里，测试在后台跑');
  await f.commit();
  const stream = f.rt.stream('a1');
  stream.emit({ type: 'turn.started', continuesTurnId: parent, deliveries: [] });
  stream.emit({ type: 'reply', text: '后台测试通过了', phase: 'progress' });
  await f.commit();
  const reply = log.log.findLast((e) => e.type === 'reply');
  if (reply?.type !== 'reply') throw Error('missing reply');
  stream.emit({ type: 'turn.ended', final: reply.sourceId });
  await f.commit();
  assert.deepEqual(repliesOf(f), [replyOf('先做到这里，测试在后台跑'), replyOf('后台测试通过了')]);
});
