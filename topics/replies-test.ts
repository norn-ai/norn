import test from 'node:test';
import { Store } from '../store/core.ts';
import type { Topic } from '../store/state.ts';
import {
  assert,
  type Card,
  later,
  listed,
  loose,
  notice,
  plainText,
  readyTopic,
  replyOf,
  topicFixture,
} from '../testing/fixtures.ts';
const markdownIn = (card: object): string => (card as Card).body.elements[0].content;
// What a reply that Herdr cut ends with.
const truncatedNote = plainText('（回复过长，已截断，完整内容请到 Agent 所在的终端查看）');
const forwarded = (f: { store: Store }) =>
  f.store.data.logs.filter((l) => l.kind === '回复转发').map((l) => [l.level, l.message]);
// The bytes of the request that sends card into a thread: the card serialized, as the content string of a serialized body.
const requestBytes = (card: object) =>
  Buffer.byteLength(JSON.stringify({ content: JSON.stringify(card), msg_type: 'interactive', reply_in_thread: true }));
const preUpgradeEndedNotice = notice('该话题所在的 Agent 会话已退出，请发起新话题'),
  adoptedGone = notice('被接管的 Agent 已退出、已被替换或所在的终端已关闭，话题已结束接管');
test('new replies of a topic agent are fetched after the stored seq and sent in order into its thread as cards without a header, whose summary is the beginning of the reply with its whitespace collapsed; a topic without a seq counts from 0', async () => {
  const f = await readyTopic();
  try {
    delete (f.t as Partial<Topic>).replySeq;
    f.rt.replies['a1'] = [
      { seq: 1, text: '**第一条**' },
      { seq: 2, text: '第二条\n\n- 列表' },
    ];
    await f.topics.sync(f.m, f.snapshot(2));
    assert.deepEqual(f.rt.calls, [['replies', { agent: 'a1', after: 0 }]]);
    assert.deepEqual(f.replies, [
      ['a', 'oc_1', 'om_1', replyOf('**第一条**')],
      ['a', 'oc_1', 'om_1', replyOf('第二条\n\n- 列表', '第二条 - 列表')],
    ]);
    assert.equal(new Store(f.dir).data.topics[0].replySeq, 2);
    f.rt.replies['a1'].push({ seq: 5, text: '第三条' });
    f.rt.calls.length = 0;
    f.replies.length = 0;
    await f.topics.sync(f.m, f.snapshot(5));
    assert.deepEqual(f.rt.calls, [['replies', { agent: 'a1', after: 2 }]]);
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [replyOf('第三条')],
    );
    assert.equal(f.t.replySeq, 5);
    assert.deepEqual(forwarded(f), Array(3).fill(['info', `个人助手：已转发 ${f.t.agentName} 的回复`]));
    assert.ok(!JSON.stringify(f.store.data.logs).includes('第一条'));
  } finally {
    f.close();
  }
});
test('an unchanged replySeq, or an agent without one from an older Herdr, calls nothing and sends nothing', async () => {
  const f = await readyTopic();
  try {
    f.rt.replies['a1'] = [{ seq: 3, text: 'x' }];
    f.t.replySeq = 3;
    await f.topics.sync(f.m, f.snapshot(3));
    await f.topics.sync(f.m, f.rt.agents);
    delete (f.t as Partial<Topic>).replySeq;
    await f.topics.sync(f.m, f.rt.agents);
    assert.deepEqual([f.rt.calls, f.replies], [[], []]);
  } finally {
    f.close();
  }
});
test('syncs with the same snapshot fetch the replies once', async () => {
  const f = await readyTopic();
  try {
    f.rt.replies['a1'] = [
      { seq: 1, text: 'a' },
      { seq: 2, text: 'b' },
    ];
    const snapshot = f.snapshot(2);
    await Promise.all([f.topics.sync(f.m, snapshot), f.topics.sync(f.m, snapshot)]);
    await f.topics.sync(f.m, snapshot);
    assert.equal(f.rt.calls.length, 1);
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [replyOf('a'), replyOf('b')],
    );
  } finally {
    f.close();
  }
});
test('each reply seq is on disk before its send; a failed send is logged once, not retried, and the seq still advances', async () => {
  const f = await readyTopic();
  try {
    const seen: [string, number][] = [];
    f.topics.reply = loose<typeof f.topics.reply>(async (a, chatId, rootId, { card }) => {
      seen.push([markdownIn(card), new Store(f.dir).data.topics[0].replySeq]);
      if (markdownIn(card) === '一') throw Error('飞书未连接');
    });
    f.rt.replies['a1'] = [
      { seq: 1, text: '一' },
      { seq: 2, text: '二' },
    ];
    await f.topics.sync(f.m, f.snapshot(2));
    await f.topics.sync(f.m, f.snapshot(2));
    assert.deepEqual(seen, [
      ['一', 1],
      ['二', 2],
    ]);
    assert.equal(f.rt.calls.length, 1);
    assert.equal(f.t.replySeq, 2);
    assert.deepEqual(forwarded(f), [
      ['error', `个人助手：${f.t.agentName} 的回复未发出，飞书未连接`],
      ['info', `个人助手：已转发 ${f.t.agentName} 的回复`],
    ]);
  } finally {
    f.close();
  }
});
test('a replySeq below the stored one, after Herdr restarted and counts from 1 again, fetches all replies and sends those up to the snapshot', async () => {
  const f = await readyTopic();
  try {
    f.t.replySeq = 7;
    f.rt.replies['a1'] = [
      { seq: 1, text: '一' },
      { seq: 2, text: '二' },
      { seq: 3, text: '快照之后' },
    ];
    await f.topics.sync(f.m, f.snapshot(2));
    assert.deepEqual(f.rt.calls, [['replies', { agent: 'a1' }]]);
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [replyOf('一'), replyOf('二')],
    );
    assert.equal(f.t.replySeq, 2);
    f.rt.calls.length = 0;
    await f.topics.sync(f.m, f.snapshot(3));
    assert.deepEqual(f.rt.calls, [['replies', { agent: 'a1', after: 2 }]]);
    assert.deepEqual(f.replies.at(-1)![3], replyOf('快照之后'));
  } finally {
    f.close();
  }
});
test('a truncated reply ends with a note pointing to Herdr, in plain text after its markdown', async () => {
  const f = await readyTopic();
  try {
    f.rt.replies['a1'] = [
      { seq: 1, text: '很长的回复', truncated: true },
      { seq: 2, text: '完整的回复', truncated: false },
    ];
    await f.topics.sync(f.m, f.snapshot(2));
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [replyOf('很长的回复', '很长的回复', truncatedNote), replyOf('完整的回复')],
    );
  } finally {
    f.close();
  }
});
test('a reply too large for one card goes out as several cards in order, each request within 30 KB however much its text grows when serialized twice; a code block split between cards is closed and opened again with its info string, a line too long for a card is cut, and only the last card has the truncation note', async () => {
  const f = await readyTopic();
  try {
    // Serialized twice, a quote or backslash takes 4 bytes and a CJK character 3.
    const code = Array.from({ length: 700 }, (_, i) => `const path${i} = "C:\\\\路径\\\\${i}";`),
      long = '"'.repeat(12000);
    const text = ['开头的说明', '```ts', ...code, '```', '代码之后', long, '结尾'].join('\n');
    assert.ok(Buffer.byteLength(text) <= 64 * 1024);
    f.rt.replies['a1'] = [{ seq: 1, text, truncated: true }];
    await f.topics.sync(f.m, f.snapshot(1));
    const cards = f.replies.map((r) => r[3].card),
      parts = cards.map(markdownIn),
      lines = parts.flatMap((p) => p!.split('\n'));
    assert.ok(cards.length > 2);
    assert.deepEqual([f.t.replySeq, forwarded(f)], [1, [['info', `个人助手：已转发 ${f.t.agentName} 的回复`]]]);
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
    const reply = f.topics.reply;
    let calls = 0;
    f.topics.reply = async (...args) => {
      if (++calls === 2) throw Error('飞书未连接');
      return reply(...args);
    };
    f.rt.replies['a1'] = [
      { seq: 1, text: Array(300).fill('"'.repeat(100)).join('\n') },
      { seq: 2, text: '下一条' },
    ];
    await f.topics.sync(f.m, f.snapshot(2));
    await f.topics.sync(f.m, f.snapshot(2));
    assert.equal(calls, 3);
    assert.equal(f.replies.length, 2);
    assert.ok(markdownIn(f.replies[0][3].card).startsWith('"'.repeat(100) + '\n'));
    assert.deepEqual(f.replies[1][3], replyOf('下一条'));
    assert.equal(f.t.replySeq, 2);
    assert.deepEqual(forwarded(f), [
      ['error', `个人助手：${f.t.agentName} 的回复只发出了前 1 张卡片，飞书未连接`],
      ['info', `个人助手：已转发 ${f.t.agentName} 的回复`],
    ]);
  } finally {
    f.close();
  }
});
test('sync forwards replies only for ready topics of its machine, bridge-opened or adopted, whose agent is there and claimed, whatever its name', async () => {
  const f = topicFixture();
  try {
    const topic = {
      bindingId: 'b',
      appId: 'a',
      chatId: 'oc_1',
      machineId: 'm',
      agent: 'w1:p1',
      agentName: 'feishu-1',
      state: 'ready',
      replySeq: 0,
    };
    f.store.data.topics = [
      { ...topic, id: 'ready', rootId: 'om_ready' } as Topic,
      ...(['closed', 'failed', 'starting', 'choosing'] as const).map(
        (state) => ({ ...topic, id: state, rootId: 'om_' + state, state }) as Topic,
      ),
      { ...topic, id: 'elsewhere', rootId: 'om_elsewhere', machineId: 'm2' } as Topic,
      {
        ...topic,
        id: 'adopted',
        rootId: 'om_adopted',
        agent: 'w1:p4',
        agentName: 'review',
        adopted: { picker: 'om_card', kind: 'claude' },
      } as Topic,
    ];
    f.rt.replies = { 'w1:p1': [{ seq: 1, text: 'hi' }], 'w1:p4': [{ seq: 1, text: 'adopted hi' }] };
    await f.topics.sync(f.m, [
      listed('w1:p1', { name: 'someone-else', replySeq: 1, claimed: true }),
      listed('w1:p4', { replySeq: 1, claimed: true }),
    ]);
    assert.deepEqual(f.rt.calls, [
      ['replies', { agent: 'w1:p1', after: 0 }],
      ['replies', { agent: 'w1:p4', after: 0 }],
    ]);
    assert.deepEqual(f.replies, [
      ['a', 'oc_1', 'om_ready', replyOf('hi')],
      ['a', 'oc_1', 'om_adopted', replyOf('adopted hi')],
    ]);
  } finally {
    f.close();
  }
});
test('a ready topic ends in sync silently when continuable (and with a notice when not routed) once a fresh agent list confirms that its agent is gone or no longer claimed; a stale list ends nothing', async () => {
  const f = await readyTopic();
  try {
    const t = f.t,
      agent = f.rt.agents[0];
    assert.equal(agent.claimed, true);
    // A list taken before the claim: the fresh list has the claim.
    await f.topics.sync(f.m, [{ ...agent, claimed: false }]);
    await f.topics.sync(f.m, []);
    assert.deepEqual(f.rt.calls, [
      ['list', {}],
      ['list', {}],
    ]);
    assert.equal(t.state, 'ready');
    assert.deepEqual(f.replies, []);
    // The runtime drops the claim when the agent exits or another client takes it: a list without it ends the topic silently.
    f.rt.calls.length = 0;
    agent.claimed = false;
    await Promise.all([f.topics.sync(f.m, f.rt.agents), f.topics.sync(f.m, f.rt.agents)]);
    await f.topics.sync(f.m, f.rt.agents);
    assert.equal(t.state, 'closed');
    assert.equal(new Store(f.dir).data.topics[0].state, 'closed');
    assert.deepEqual(f.replies, []);
    assert.deepEqual(f.rt.calls, [['list', {}]]);
    assert.deepEqual(f.unreacted, [['a', 'om_1', 'r_om_1']]);
  } finally {
    f.close();
  }
  // A topic opened before routed topics existed cannot resume, so it still posts the ended notice.
  const g = await readyTopic();
  try {
    delete g.t.routed;
    g.rt.agents.length = 0;
    await g.topics.sync(g.m, []);
    assert.equal(g.t.state, 'closed');
    assert.deepEqual(
      g.replies.map((r) => r.slice(2)),
      [['om_1', preUpgradeEndedNotice]],
    );
  } finally {
    g.close();
  }
});
test('sync runs in the topic queue after a message being prompted', async () => {
  const f = await readyTopic();
  try {
    f.rt.replies['a1'] = [{ seq: 1, text: 'done' }];
    f.rt.on.prompt = async (params, run) => {
      await later(20);
      return run(params);
    };
    await Promise.all([
      f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' }),
      f.topics.sync(f.m, f.snapshot(1)),
    ]);
    assert.deepEqual(
      f.rt.calls.map((c) => c[0]),
      ['list', 'prompt', 'replies'],
    );
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [replyOf('done')],
    );
  } finally {
    f.close();
  }
});
test('a queued reply fetch whose binding was removed meanwhile sends nothing', async () => {
  const f = await readyTopic();
  try {
    f.rt.replies['a1'] = [{ seq: 1, text: 'done' }];
    f.rt.on.prompt = async (params, run) => {
      await later(20);
      return run(params);
    };
    const done = Promise.all([
      f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' }),
      f.topics.sync(f.m, f.snapshot(1)),
    ]);
    f.store.data.bindings = [];
    f.store.data.topics = [];
    await done;
    assert.deepEqual(
      f.rt.calls.map((c) => c[0]),
      ['list', 'prompt'],
    );
    assert.deepEqual(f.replies, []);
  } finally {
    f.close();
  }
});
test('when a snapshot has new replies and ends a turn, the replies are sent before the reaction is removed', async () => {
  const f = await readyTopic({ cot: false });
  try {
    const events: string[] = [];
    f.topics.reply = loose<typeof f.topics.reply>(async (a, chatId, rootId, { card }) => {
      events.push('reply ' + markdownIn(card));
    });
    f.topics.unreact = async (a, messageId) => {
      events.push('unreact ' + messageId);
    };
    f.rt.replies['a1'] = [
      { seq: 1, text: 'a' },
      { seq: 2, text: 'b' },
    ];
    await f.topics.sync(
      f.m,
      f.rt.agents.map((a) => ({ ...a, status: 'done', stateSeq: 3, replySeq: 2 })),
    );
    assert.deepEqual(events, ['reply a', 'reply b', 'unreact om_1']);
  } finally {
    f.close();
  }
});
