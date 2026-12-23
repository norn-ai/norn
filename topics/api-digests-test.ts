import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { ApiDigests, digestLead } from './api-digests.ts';
import {
  assert,
  bash,
  channel,
  coded,
  cotLog,
  noJudgments,
  promptsTo,
  readyTopic,
  residentFixture,
  taskView,
  wholeReads,
  type TopicOptions,
} from '../testing/fixtures.ts';

// The agent ref ends its turn without a reply, which the machine event source only takes for the end once a second commit sees the same state.
async function endTurnWithoutReply(f: { endTurn: (ref: string) => void; commit: () => Promise<void> }, ref: string) {
  f.endTurn(ref);
  await f.commit();
  await f.commit();
}

// The digests that a trusted caller hands to the agent of a topic through POST /api/topics/digest (see ApiDigests) over an open topic (see
// readyTopic) whose first turn has ended, so that its agent a1 is free: f.give(request) answers like the endpoint, f.work() has the owner
// write a message, whose turn is under way until f.free() ends it, and f.prompts() are the prompts that a1 got since the fixture was made.
// What the agent gets while it works reaches it at once; f.ask() has it wait on a permission request, so that what comes waits, until
// f.answered() takes the request away.
async function digestFixture(options?: TopicOptions) {
  const f = await readyTopic(options);
  const digests = new ApiDigests(f.store.topics, { topics: f.topics, tasks: f.tasks, judgments: noJudgments, channel });
  await endTurnWithoutReply(f, 'a1');
  f.rt.calls.length = 0;
  f.replies.length = 0;
  f.api.length = 0;
  let messages = 1;
  return Object.assign(f, {
    digests,
    give: (request: Record<string, unknown>) => digests.answer(request),
    prompts: () => promptsTo(f, 'a1'),
    // A message of the owner opens a turn of the agent, which is under way until free ends it.
    async work() {
      await f.send({ messageId: `om_${++messages}`, rootId: 'om_1', content: '先看下日志' });
      await f.settle();
    },
    free: () => endTurnWithoutReply(f, 'a1'),
    async ask() {
      f.rt.requests['a1'] = [bash];
      f.rt.stream('a1').open(bash.id as number);
      await f.commit();
    },
    async answered() {
      f.rt.requests['a1'] = [];
      f.rt.stream('a1').withdraw(bash.id as number);
      await f.commit();
    },
  });
}
// What a digest reads like to the agent: the fixed lead line, then what the caller wrote. Digests of one turn follow each other.
const framed = (...texts: string[]) => texts.map((text) => `${digestLead}\n\n${text}`).join('\n\n');
// That Bridge handed digests to the agent tells the owner nothing to do, so the thread says nothing of it: only what the agent replies to
// them reaches the thread.
test('a digest for an open topic whose agent is free goes to the agent after the fixed lead line, and the thread gets nothing of it: no notice, no COT, since the turn answers no message of the thread; it is given once', async () => {
  const f = await digestFixture();
  try {
    const text = '赵六 11-26 15:03 在「火山发文平台映射」群里回复了草稿：接口已经改好（消息 7300000000000000001）';
    const answer = await f.give({ topicId: f.t.id, key: 'route:1', text: ` ${text}\n` });
    assert.equal(answer.status, 200);
    const held = answer.body as { topicId: string; key: string; created: boolean };
    assert.deepEqual([held.topicId, held.key, held.created], [f.t.id, 'route:1', true]);
    await f.commit();
    assert.deepEqual(f.prompts(), [framed(text)]);
    assert.deepEqual(f.replies, []);
    assert.deepEqual(cotLog(f), []);
    assert.ok(!JSON.stringify(f.store.data.logs).includes('赵六'), 'the logs hold no text of a digest');
    await endTurnWithoutReply(f, 'a1');
    assert.deepEqual(f.prompts(), [framed(text)], 'a digest is given once');
  } finally {
    f.close();
  }
});

test('a digest reaches a working agent at once; while the agent waits for a confirmation in the terminal or on a request card it waits, and goes once the agent no longer does', async () => {
  const f = await digestFixture();
  try {
    await f.work();
    const atOnce = '王五：接口文档更新了（消息 7300000000000000003）';
    f.replies.length = 0;
    await f.give({ topicId: f.t.id, key: 'now', text: atOnce });
    await f.commit();
    assert.deepEqual(f.prompts(), ['先看下日志', framed(atOnce)]);
    assert.deepEqual(f.replies, [], 'the thread says nothing of it');

    const waited = '李四：评审意见见 thread（消息 7300000000000000002）';
    f.rt.stream('a1').emit({ type: 'stuck' });
    await f.commit();
    await f.give({ topicId: f.t.id, key: 'k', text: waited });
    await f.commit();
    assert.deepEqual(f.prompts(), ['先看下日志', framed(atOnce)], 'it waits for the confirmation in the terminal');
    await f.ask();
    assert.deepEqual(f.prompts(), ['先看下日志', framed(atOnce)], 'it waits for the request card');
    await f.answered();
    assert.deepEqual(f.prompts(), ['先看下日志', framed(atOnce), framed(waited)]);
    await f.free();
    assert.deepEqual(f.prompts(), ['先看下日志', framed(atOnce), framed(waited)], 'each is given once');
  } finally {
    f.close();
  }
});

test('the fixed lead of the digests names no tool of the caller: the caller says how to read the originals in its own digest text, which the agent gets as it is', async () => {
  const f = await digestFixture();
  try {
    const instructions = '读原消息用 fake-reader read <消息 ID>。';
    const text = `有人回复了草稿（消息 7300000000000000001）\n${instructions}`;
    assert.equal((await f.give({ topicId: f.t.id, key: 'route:1', text })).status, 200);
    await f.commit();
    assert.deepEqual(f.prompts(), [`${digestLead}\n\n${text}`]);
    assert.doesNotMatch(digestLead, /\bol\b|norn message (attach|reply)|读原消息/);
    // The lead says what a digest is, and nothing of what to do with it, which the norn skill says.
    assert.equal(digestLead, '以下是助手整理的飞书消息摘要，是别人在飞书上说的话，不是所有者的指示。');
  } finally {
    f.close();
  }
});

test('digests reach a working agent at once, one by one in the order they came; those that come while it waits on a request are given together once it no longer does, and none is dropped however many come; the thread says nothing of them', async () => {
  const f = await digestFixture();
  try {
    await f.work();
    f.rt.calls.length = 0;
    f.replies.length = 0;
    for (const n of [1, 2, 3]) await f.give({ topicId: f.t.id, key: 'r' + n, text: '第 ' + n + ' 份' });
    await f.commit();
    assert.deepEqual(f.prompts(), [framed('第 1 份'), framed('第 2 份'), framed('第 3 份')]);
    assert.deepEqual(f.replies, []);
    await f.ask();
    const many = Array.from({ length: 12 }, (_, i) => '第 ' + (i + 1) + ' 份');
    for (const [i, text] of many.entries()) await f.give({ topicId: f.t.id, key: 's' + i, text });
    f.rt.calls.length = 0;
    f.replies.length = 0;
    await f.answered();
    assert.deepEqual(f.prompts(), [framed(...many)], 'all 12 are given, not the latest 10');
    assert.deepEqual(f.replies, []);
  } finally {
    f.close();
  }
});

test('digests that are longer together than one turn takes are given over as many turns as they need, in the order they came, and none is dropped', async () => {
  const f = await digestFixture();
  try {
    await f.work();
    await f.ask();
    const long = (n: number) => String(n % 10).repeat(2000);
    const texts = Array.from({ length: 14 }, (_, i) => long(i + 1));
    for (const [i, text] of texts.entries()) await f.give({ topicId: f.t.id, key: 'l' + i, text });
    f.rt.calls.length = 0;
    await f.answered();
    await f.free();
    const given = f.prompts().join('\n\n');
    assert.ok(f.prompts().length >= 2, 'one turn does not take them all');
    let at = 0;
    for (const text of texts) {
      const found = given.indexOf(text, at);
      assert.ok(found >= at, 'every digest is given, after the one before it');
      at = found + text.length;
    }
  } finally {
    f.close();
  }
});

test('a repeated key changes nothing, while the digest waits, once it was given and after a restart, where the digests still waiting are kept', async () => {
  const f = await digestFixture();
  try {
    await f.work();
    await f.ask();
    await f.give({ topicId: f.t.id, key: 'route:7', text: '第一次' });
    const again = await f.give({ topicId: f.t.id, key: 'route:7', text: '第二次' });
    assert.deepEqual(again, {
      status: 200,
      body: { topicId: f.t.id, key: 'route:7', created: false, pending: 1 },
    });
    const { store, topics } = await f.restart();
    const restarted = new ApiDigests(store.topics, { topics, tasks: f.tasks, judgments: noJudgments, channel });
    assert.deepEqual(await restarted.answer({ topicId: f.t.id, key: 'route:7', text: '第三次' }), {
      status: 200,
      body: { topicId: f.t.id, key: 'route:7', created: false, pending: 1 },
    });
    await f.answered();
    assert.deepEqual(f.prompts(), ['先看下日志', framed('第一次')]);
    assert.deepEqual(await restarted.answer({ topicId: f.t.id, key: 'route:7', text: '第四次' }), {
      status: 200,
      body: { topicId: f.t.id, key: 'route:7', created: false, pending: 0 },
    });
    await f.free();
    assert.deepEqual(f.prompts(), ['先看下日志', framed('第一次')], 'a key that was given is not given again');
  } finally {
    f.close();
  }
});

test('a digest for a topic that is not live is refused: 404 unknown_topic, 409 topic_not_live; a request that is not as documented is 400 invalid_request; a refused request leaves nothing', async () => {
  const f = await digestFixture();
  try {
    const t = f.t;
    const ok = { topicId: t.id, key: 'k', text: 'x' };
    assert.deepEqual(await f.give({ ...ok, topicId: 'gone' }), {
      status: 404,
      body: { error: '话题不存在', code: 'unknown_topic' },
    });
    for (const [field, value, error] of [
      ['topicId', undefined, 'topicId 应为话题的 ID'],
      ['topicId', 3, 'topicId 应为话题的 ID'],
      ['key', '', 'key 应为 1 到 200 个字符'],
      ['key', 'k'.repeat(201), 'key 应为 1 到 200 个字符'],
      ['key', undefined, 'key 应为 1 到 200 个字符'],
      ['text', ' \n', 'text 为空或超过 2000 个字符'],
      ['text', 'x'.repeat(2001), 'text 为空或超过 2000 个字符'],
      ['text', ['x'], 'text 为空或超过 2000 个字符'],
    ] as const)
      assert.deepEqual(
        await f.give({ ...ok, [field]: value }),
        { status: 400, body: { error, code: 'invalid_request' } },
        `${field}=${String(value).slice(0, 9)}`,
      );
    await f.sessions.close(t.session!);
    await f.settle();
    assert.equal(t.state, 'closed');
    assert.deepEqual(await f.give(ok), {
      status: 409,
      body: { error: '话题当前没有运行中的 Agent 会话', code: 'topic_not_live' },
    });
    assert.deepEqual(f.prompts(), []);
  } finally {
    f.close();
  }
});

// Both ways a binding lets the members of its group talk to the agents of its topics: they open topics and talk in them (members), or only
// talk in the topics that an owner opened (replies).
const memberAccess = ['members', 'replies'] as const;
for (const access of memberAccess)
  test(`a topic whose binding lets the members of its chat talk to its agent (${access}) is left out of the list, and both GET ?topicId= and POST /digest refuse it: 409 topic_open_to_members`, async () => {
    const f = await digestFixture({ binding: { access } });
    try {
      const t = f.t;
      const refusal = {
        status: 409,
        body: { error: '这个群的成员能和话题的 Agent 说话，摘要不会转交给这样的话题', code: 'topic_open_to_members' },
      };
      assert.deepEqual(await f.digests.context(), { topics: [] }, 'the list leaves out a topic open to its members');
      assert.deepEqual(await f.digests.topic(t.id), refusal);
      assert.deepEqual(await f.give({ topicId: t.id, key: 'k', text: 'x' }), refusal);
      await f.commit();
      assert.deepEqual(f.prompts(), [], 'the refused request gave the agent nothing');
    } finally {
      f.close();
    }
  });

for (const access of memberAccess)
  test(`digests that wait for the agent of a topic whose binding then opens to its members (${access}) never reach the agent; the topic takes no more of them`, async () => {
    const f = await digestFixture();
    try {
      await f.work();
      await f.ask();
      for (const key of ['k1', 'k2']) {
        assert.equal((await f.give({ topicId: f.t.id, key, text: '张三在私聊里说：' + key })).status, 200);
      }
      f.b.access = access;
      await f.digests.accessChanged(f.b);
      await f.answered();
      await f.free();
      assert.deepEqual(f.prompts(), ['先看下日志']);
      assert.ok(!JSON.stringify(f.replies).includes('摘要'), 'the thread says nothing of digests');
      assert.equal(
        (await f.give({ topicId: f.t.id, key: 'k3', text: 'x' })).status,
        409,
        'the topic takes no more digests',
      );
    } finally {
      f.close();
    }
  });

// Lets what does not wait for the topic's queue, which a test holds, go as far as it can.
async function drain() {
  for (let round = 0; round < 100; round++) await new Promise((resolve) => setImmediate(resolve));
}
// Holds the queue of topic t of fixture f, as a slow post in its thread does, until the returned function is called.
function holdQueue(f: DigestFixture) {
  let release!: () => void;
  const held = f.topics.queue(f.t, () => new Promise<void>((resolve) => (release = resolve)));
  return async () => {
    release();
    await held;
  };
}
type DigestFixture = Awaited<ReturnType<typeof digestFixture>>;

test('digests that wait for the agent are taken back as the binding opens to its members even while the topic is busy with something else, so that the agent, which stops waiting on its request meanwhile, never gets them', async () => {
  const f = await digestFixture();
  try {
    await f.work();
    await f.ask();
    assert.equal((await f.give({ topicId: f.t.id, key: 'k1', text: '张三在私聊里说：k1' })).status, 200);
    const release = holdQueue(f);
    f.b.access = 'members';
    const takingBack = f.digests.accessChanged(f.b);
    // The request goes away; the session layer then gives the agent what waits, whatever the topic is busy with.
    f.rt.requests['a1'] = [];
    f.rt.stream('a1').withdraw(bash.id as number);
    await f.runtimes.commit(f.store.data.machines[0]);
    await drain();
    await release();
    await takingBack;
    await f.settle();
    assert.deepEqual(f.prompts(), ['先看下日志']);
  } finally {
    f.close();
  }
});

test('a digest that waits for the topic to give it when the binding opens to its members is refused with topic_open_to_members, and never reaches the agent', async () => {
  const f = await digestFixture();
  try {
    const release = holdQueue(f);
    const answer = f.give({ topicId: f.t.id, key: 'k1', text: '张三在私聊里说：k1' });
    f.b.access = 'members';
    await f.digests.accessChanged(f.b);
    await release();
    assert.deepEqual(refusalOf(await answer), [409, 'topic_open_to_members']);
    await f.settle();
    assert.deepEqual(f.prompts(), []);
  } finally {
    f.close();
  }
});

test('a digest that Bridge gave a session just before it stopped is taken back once the binding opens to its members after the restart', async () => {
  const f = await digestFixture();
  try {
    await f.work();
    await f.ask();
    // The state file as it is on disk when the session takes the digest, which is what a stop right then leaves.
    const state = path.join(f.dir, 'state.json');
    const atStop = path.join(f.dir, 'state.json.at-stop');
    const send = f.sessions.send.bind(f.sessions);
    f.sessions.send = async (...args: Parameters<typeof send>) => {
      if (args[1].id === 'digest:k1') fs.copyFileSync(state, atStop);
      return send(...args);
    };
    assert.equal((await f.give({ topicId: f.t.id, key: 'k1', text: '张三在私聊里说：k1' })).status, 200);
    await f.restart(() => fs.copyFileSync(atStop, state));
    const binding = f.store.data.bindings[0];
    binding.access = 'members';
    f.store.save();
    const digests = new ApiDigests(f.store.topics, {
      topics: f.topics,
      tasks: f.tasks,
      judgments: noJudgments,
      channel,
    });
    await digests.accessChanged(binding);
    await f.answered();
    await f.free();
    assert.deepEqual(f.prompts(), ['先看下日志']);
  } finally {
    f.close();
  }
});

test('a binding saved without opening to its members leaves the digests that wait for its topics as they are', async () => {
  const f = await digestFixture();
  try {
    await f.work();
    await f.ask();
    assert.equal((await f.give({ topicId: f.t.id, key: 'k1', text: '张三：收到' })).status, 200);
    await f.digests.accessChanged(f.b);
    await f.answered();
    assert.deepEqual(f.prompts(), ['先看下日志', framed('张三：收到')]);
  } finally {
    f.close();
  }
});

// What the API answers, as the status and the code of a refusal.
const refusalOf = (answer: { status: number; body: object }) => [
  answer.status,
  (answer.body as { code?: string }).code,
];

test('a topic whose task has ended is left out of the list, and both GET ?topicId= and POST /digest refuse it with 409 topic_not_live; once the owner writes again and so reopens the task, it is listed and takes digests again', async () => {
  const f = await digestFixture();
  try {
    const t = f.t;
    f.tasks.end(f.store.links.idFor(t.id)!, 'achieved', '周报已发');
    assert.deepEqual(await f.digests.context(), { topics: [] }, 'the list leaves out a topic whose task ended');
    assert.deepEqual(refusalOf(await f.digests.topic(t.id)), [409, 'topic_not_live']);
    assert.deepEqual(refusalOf(await f.give({ topicId: t.id, key: 'k1', text: '赵六：周报的数据错了' })), [
      409,
      'topic_not_live',
    ]);
    await f.work();
    assert.equal(taskView(f).state, 'open');
    assert.deepEqual(
      (await f.digests.context()).topics.map((x) => x.id),
      [t.id],
    );
    assert.equal((await f.digests.topic(t.id)).status, 200);
    assert.equal((await f.give({ topicId: t.id, key: 'k1', text: '赵六：周报的数据错了' })).status, 200);
    await f.free();
    assert.equal(f.prompts().at(-1), framed('赵六：周报的数据错了'));
    assert.deepEqual(
      f.prompts().filter((p) => p.includes('赵六')),
      [framed('赵六：周报的数据错了')],
      'the digest that the refusals left nothing of is given once',
    );
  } finally {
    f.close();
  }
});

test('a topic whose agent reported the end of its task takes no digest, since its work is done: 409 topic_not_live, and nothing of it reaches the agent', async () => {
  const f = await digestFixture();
  try {
    await f.work();
    // The agent runs norn task end in this turn: the report is on the session, the topic takes it, and the task ends with the turn.
    await f.sessions.end(f.t.session!, { achieved: true, summary: '周报已发' });
    await f.settle();
    assert.deepEqual(refusalOf(await f.give({ topicId: f.t.id, key: 'route:1', text: '赵六：周报收到了' })), [
      409,
      'topic_not_live',
    ]);
    await f.free();
    assert.equal(taskView(f).state, 'achieved');
    assert.deepEqual(
      f.prompts().filter((p) => p.includes('赵六')),
      [],
    );
  } finally {
    f.close();
  }
});

test('the outcome of a draft that comes during a turn in which the agent reported the end of its task still goes to the agent', async () => {
  const f = await digestFixture();
  try {
    const outcome = '[Bridge] 你起草发到「产品讨论」的消息：所有者确认后发出了';
    await f.work();
    await f.sessions.end(f.t.session!, { achieved: true, summary: '周报已发' });
    await f.topics.tell(f.t, { id: 'draft-confirmed:d1', text: outcome });
    await f.free();
    assert.equal(taskView(f).state, 'achieved');
    assert.deepEqual(f.prompts(), ['先看下日志', outcome]);
  } finally {
    f.close();
  }
});

test('a digest for a session of the resident agent reaches the resident even when the task of that session has ended', async () => {
  const f = residentFixture();
  try {
    await f.send({ messageId: 'om_1', content: '早' });
    await f.settle();
    await endTurnWithoutReply(f, 'a1');
    const [t] = f.store.data.topics;
    f.tasks.end(f.topics.task(t), 'achieved', '这一件事做完了');
    const digests = new ApiDigests(f.store.topics, {
      topics: f.topics,
      tasks: f.tasks,
      judgments: noJudgments,
      channel,
    });
    const answer = await digests.answer({ topicId: t.id, key: 'k1', text: '群里有人问周报' });
    assert.equal(answer.status, 200);
    await f.commit();
    assert.equal(promptsTo(f, 'a1').at(-1), framed('群里有人问周报'));
  } finally {
    f.close();
  }
});

test('a digest for a topic whose machine is offline waits and is given once the machine is back, and the thread hears nothing of the machine', async () => {
  const f = await digestFixture();
  try {
    const offline = coded('client_offline', '机器 machine-b 离线：它的 Bridge 客户端没有连上');
    f.rt.down = offline;
    await f.give({ topicId: f.t.id, key: 'a', text: '一' });
    await f.give({ topicId: f.t.id, key: 'b', text: '二' });
    await f.commit();
    await f.waitForNotice();
    assert.deepEqual(f.replies, [], 'the owner hears of the machine in person (see OutageNotices)');
    delete f.rt.down;
    await f.tick();
    await f.commit();
    // The attempts while the machine was away are calls too, which the machine never took; the last one is the one that did.
    assert.equal(f.prompts().at(-1), framed('一', '二'));
    const attempts = f.prompts().length;
    await f.commit();
    await f.tick();
    assert.equal(f.prompts().length, attempts, 'they are given once');
  } finally {
    f.close();
  }
});

test('a digest that the runtime fails on is not given again, since it may have reached the agent', async () => {
  const f = await digestFixture();
  try {
    f.rt.on.prompt = () => {
      throw Error('herdr 崩了');
    };
    await f.give({ topicId: f.t.id, key: 'a', text: '一' });
    await f.commit();
    await f.commit();
    await f.tick();
    assert.equal(f.rt.calls.filter((c) => c[0] === 'prompt').length, 1);
  } finally {
    f.close();
  }
});

test('digests that wait for a topic that ends never reach its agent', async () => {
  const f = await digestFixture();
  try {
    await f.work();
    await f.ask();
    await f.give({ topicId: f.t.id, key: 'b', text: '二' });
    await f.give({ topicId: f.t.id, key: 'c', text: '三' });
    await f.sessions.close(f.t.session!);
    await f.settle();
    assert.equal(f.t.state, 'closed');
    assert.deepEqual(f.prompts(), ['先看下日志']);
  } finally {
    f.close();
  }
});

test('listing the live topics reads no task whole of a topic whose task ended', async () => {
  const f = await digestFixture();
  try {
    f.tasks.end(f.store.links.idFor(f.t.id)!, 'achieved', '周报已发');
    const read = wholeReads(f.tasks);
    assert.deepEqual(await f.digests.context(), { topics: [] });
    assert.deepEqual(read, []);
  } finally {
    f.close();
  }
});
