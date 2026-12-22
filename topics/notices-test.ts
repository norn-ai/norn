import test from 'node:test';
import { assert, notice, readyTopic } from '../testing/fixtures.ts';

// A notice of a topic goes into its thread as a reply (see Topics.notify). Feishu deduplicates the replies that carry the same uuid, so a
// notice whose try Feishu did not answer in time is sent again under the same uuid: it is not lost, and it is not posted twice either when
// the try that timed out did reach Feishu.

const timedOut = () => Object.assign(Error('timeout of 10000ms exceeded'), { code: 'ECONNABORTED' });

// The topic of a ready fixture whose replies fail with each of failures in turn and then go through; tries collects the uuid of each try
// and waits how long the notice waited before each try again.
async function noticeFixture(...failures: Error[]) {
  const f = await readyTopic();
  const tries: (string | undefined)[] = [];
  const waits: number[] = [];
  const reply = f.topics.deps.reply;
  f.topics.deps.reply = async (a, chatId, rootId, content, options) => {
    tries.push(options?.uuid);
    const failure = failures.shift();
    if (failure) throw failure;
    return reply(a, chatId, rootId, content);
  };
  f.topics.deps.wait = async (ms) => {
    waits.push(ms);
  };
  const errors = () => f.store.data.logs.filter((l) => l.kind === '话题通知').map((l) => l.message);
  return Object.assign(f, { tries, waits, errors });
}

test('a notice that Feishu did not answer in time goes into the thread on a later try, under the same uuid', async () => {
  const f = await noticeFixture(timedOut(), timedOut());
  try {
    await f.topics.notify(f.t, '这一轮已取消。');
    assert.deepEqual(f.replies, [['a', f.t.chatId, f.t.rootId, notice('这一轮已取消。')]]);
    assert.equal(f.tries.length, 3);
    assert.ok(f.tries[0]);
    assert.equal(new Set(f.tries).size, 1);
    assert.deepEqual(f.waits, [2000, 5000]);
    assert.equal(f.errors().length, 0);
  } finally {
    f.close();
  }
});

test('a notice is tried three times at most, and one that Feishu refused is not tried again; each that did not go out is logged once', async () => {
  const f = await noticeFixture(timedOut(), timedOut(), timedOut());
  try {
    await f.topics.notify(f.t, '这一轮已取消。');
    assert.equal(f.tries.length, 3);
    assert.deepEqual(f.waits, [2000, 5000]);
    assert.equal(f.errors().length, 1);
  } finally {
    f.close();
  }
  const refused = await noticeFixture(Object.assign(Error('飞书接口错误 99991672：Access denied'), { code: 99991672 }));
  try {
    await refused.topics.notify(refused.t, '这一轮已取消。');
    assert.equal(refused.tries.length, 1);
    assert.deepEqual(refused.waits, []);
    assert.equal(refused.errors().length, 1);
  } finally {
    refused.close();
  }
});
