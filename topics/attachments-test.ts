import test from 'node:test';
import { Store } from '../server/storage.ts';
import { limits } from '../feishu/attachments.ts';
import type { Topic } from './contracts.ts';
import { assert, coded, cotLog, imageOf, notice, starts, sticker, topicFixture } from '../testing/fixtures.ts';
const unsupportedText = '暂不支持这类消息，目前只能转发文字、图片和文件';
test('the images and files of a message are downloaded and written into the topic directory under the binding working directory before the prompt, which names them by absolute path where they were; the title leaves them out', async () => {
  const f = topicFixture();
  try {
    let before!: typeof f.stored;
    const capture = () => {
      f.rt.on.prompt = (params, run) => {
        before = [...f.stored];
        return run(params);
      };
    };
    capture();
    f.resources.file_g = { body: Buffer.from('log'), type: 'text/plain' };
    await f.send({
      messageId: 'om_1',
      rawContentType: 'post',
      content: '看看这个报错 \n![image](img_b)\n<file key="file_g" name="日志 1.log"/>',
      resources: [
        { type: 'image', fileKey: 'img_b' },
        { type: 'file', fileKey: 'file_g', fileName: '日志 1.log' },
      ],
    });
    await f.settle();
    const t = f.store.data.topics[0],
      dir = `/home/u/work/.herdr-bridge/${t.id}`;
    assert.deepEqual(f.downloads, [
      ['a', 'om_1', 'image', 'img_b', limits.image],
      ['a', 'om_1', 'file', 'file_g', limits.file],
    ]);
    assert.deepEqual(f.stored, [
      ['m', '~/work/.herdr-bridge', t.id, 'om_1-1.png', 'data:img_b'],
      ['m', '~/work/.herdr-bridge', t.id, 'om_1-2.log', 'log'],
    ]);
    assert.deepEqual(before, f.stored);
    assert.deepEqual(f.prompts('a1'), [
      `看看这个报错 \n[图片 1：${dir}/om_1-1.png]\n[文件 1：日志 1.log，${dir}/om_1-2.log]`,
    ]);
    assert.deepEqual([t.title, starts(f)[0].title], ['看看这个报错', '看看这个报错']);
    assert.equal(t.attachmentDir, dir);
    assert.equal(new Store(f.dir).data.topics[0].attachmentDir, dir);
    assert.deepEqual(f.replies, []);
    // In the open topic, an image alone; then text, which downloads nothing.
    f.rt.calls.length = 0;
    capture();
    await f.send({ messageId: 'om_2', rootId: 'om_1', ...imageOf('img_c') });
    await f.settle();
    assert.equal(f.prompts('a1').at(-1), `[图片 1：${dir}/om_2-1.png]`);
    assert.equal(before.length, 3);
    await f.send({ messageId: 'om_3', rootId: 'om_1', content: '谢谢' });
    await f.settle();
    assert.deepEqual([f.downloads.length, f.stored.length], [3, 3]);
    // A topic that an image alone opens is called 图片.
    await f.send({ messageId: 'om_4', ...imageOf('img_d') });
    await f.settle();
    assert.equal(f.store.data.topics[1].title, '图片');
    assert.deepEqual(f.stored.at(-1)!.slice(2, 4), [f.store.data.topics[1].id, 'om_4-1.png']);
  } finally {
    f.close();
  }
});
test('an attachment that cannot be downloaded, exceeds its limit or cannot be written is named as failed in the prompt, which still goes out after one notice in the topic', async () => {
  const f = topicFixture();
  try {
    Object.assign(f.resources, {
      img_big: coded('too_large', '超过上限'),
      img_gone: coded(234003, '飞书接口错误 234003：File not in msg.'),
      file_big: coded('too_large', '超过上限'),
    });
    const store = f.files.storeFile;
    f.files.storeFile = async (m, root, dir, name, body) => {
      if (name === 'om_1-5.txt') throw Error('sh: 1: cannot create w: Permission denied');
      return store(m, root, dir, name, body);
    };
    let noticed;
    f.rt.on.prompt = (params, run) => {
      noticed = f.replies.length;
      return run(params);
    };
    await f.send({
      messageId: 'om_1',
      rawContentType: 'post',
      content:
        '四个附件\n![image](img_ok)![image](img_big)![image](img_gone)\n<file key="file_big" name="big.zip"/>\n<file key="file_w" name="w.txt"/>',
      resources: [
        { type: 'image', fileKey: 'img_ok' },
        { type: 'image', fileKey: 'img_big' },
        { type: 'image', fileKey: 'img_gone' },
        { type: 'file', fileKey: 'file_big', fileName: 'big.zip' },
        { type: 'file', fileKey: 'file_w', fileName: 'w.txt' },
      ],
    });
    await f.settle();
    const t = f.store.data.topics[0],
      dir = `/home/u/work/.herdr-bridge/${t.id}`;
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'prompt').map((c) => c[1].text),
      [
        `四个附件\n[图片 1：${dir}/om_1-1.png][图片 2：下载失败][图片 3：下载失败]\n[文件 1：下载失败]\n[文件 2：下载失败]`,
      ],
    );
    assert.deepEqual(
      f.replies.map((r) => r.slice(2)),
      [
        [
          'om_1',
          notice('未能把附件交给 Agent：图片 2 超过 10 MB，图片 3 下载失败，文件 1 超过 30 MB，文件 2 写入失败'),
        ],
      ],
    );
    assert.equal(noticed, 1);
    assert.equal(t.attachmentDir, dir);
    assert.equal(t.state, 'open');
    assert.deepEqual(cotLog(f)[0], ['create', 'om_1']);
    // Nothing written: the topic has no attachment directory.
    await f.send({ messageId: 'om_2', ...imageOf('img_gone') });
    await f.settle();
    const other = f.store.data.topics[1];
    assert.equal(f.prompts('a2').at(-1), '[图片 1：下载失败]');
    assert.equal(other.attachmentDir, undefined);
    assert.deepEqual(f.replies.at(-1)!.slice(2), ['om_2', notice('未能把附件交给 Agent：图片 1 下载失败')]);
  } finally {
    f.close();
  }
});
test('a kind of message that Bridge cannot forward gets a notice in its thread and opens no topic; in a binding that requires the mention only when it mentions the bot', async () => {
  const f = topicFixture();
  try {
    await f.send({ messageId: 'om_1', ...sticker });
    await f.settle();
    assert.deepEqual([f.store.data.topics, f.rt.calls, f.reacted, f.downloads], [[], [], [], []]);
    assert.deepEqual(f.replies, [['a', 'oc_1', 'om_1', notice(unsupportedText)]]);
    await f.send({ messageId: 'om_2', content: 'hi' });
    await f.settle();
    f.replies.length = 0;
    f.rt.calls.length = 0;
    f.reacted.length = 0;
    await f.send({
      messageId: 'om_3',
      rootId: 'om_2',
      rawContentType: 'merge_forward',
      content: '<forwarded_messages/>',
      resources: [],
    });
    await f.settle();
    assert.deepEqual(
      [f.replies, f.rt.calls, f.reacted, f.store.data.topics[0].messageIds],
      [[['a', 'oc_1', 'om_2', notice(unsupportedText)]], [], [], ['om_2']],
    );
    // A notice that Feishu refuses is not an error of the message that asked for it.
    f.topics.deps.reply = async () => {
      throw Error('飞书未连接');
    };
    await f.send({ messageId: 'om_4', ...sticker });
    await f.settle();
  } finally {
    f.close();
  }
  const g = topicFixture({ binding: { requireMention: true } });
  try {
    await g.send({ messageId: 'om_1', ...sticker });
    await g.settle();
    assert.deepEqual(g.replies, []);
    await g.send({ messageId: 'om_2', ...sticker, mentionedBot: true });
    await g.settle();
    assert.deepEqual([g.replies, g.store.data.topics], [[['a', 'oc_1', 'om_2', notice(unsupportedText)]], []]);
  } finally {
    g.close();
  }
});

test('the attachment directory of a topic is removed when its session ends and when its binding is removed, then also for a topic whose removal failed before; a failure keeps the record for the next try and a topic without attachments removes nothing', async () => {
  const day = 24 * 3600000;
  let now = Date.now();
  const f = topicFixture({ now: () => now });
  try {
    await f.send({ messageId: 'om_1', ...imageOf('img_1') });
    await f.send({ messageId: 'om_2', content: '没有附件' });
    await f.send({ messageId: 'om_3', ...imageOf('img_3') });
    await f.send({ messageId: 'om_4', ...imageOf('img_4') });
    await f.settle();
    const [one, two, three, four] = f.store.data.topics,
      dirOf = (t: Topic) => `/home/u/work/.herdr-bridge/${t.id}`;
    // The first three topics sit idle for more than a week, the fourth is written to meanwhile, so the week's sweep ends the first three.
    now += 7 * day;
    await f.send({ messageId: 'om_5', rootId: 'om_4', content: '还在用' });
    await f.settle();
    now += day;
    const refused = new Set([dirOf(three)]);
    f.files.removeDirectory = async (m, dir) => {
      if (refused.has(dir)) throw Error('连接超时，请检查机器客户端');
      f.removed.push([m.id, dir]);
    };
    await f.topics.lifecycle.sweep();
    assert.deepEqual([one.state, two.state, three.state, four.state], ['closed', 'closed', 'closed', 'open']);
    assert.deepEqual(f.removed, [['m', dirOf(one)]]);
    assert.equal(one.attachmentDir, undefined);
    assert.equal(new Store(f.dir).data.topics[0].attachmentDir, undefined);
    // A removal that failed keeps the record for the next try.
    assert.equal(three.attachmentDir, dirOf(three));
    refused.clear();
    f.rt.calls.length = 0;
    await f.topics.lifecycle.unbind('b');
    assert.deepEqual(
      f.removed.slice(1).sort(),
      [
        ['m', dirOf(three)],
        ['m', dirOf(four)],
      ].sort(),
    );
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'release' || c[0] === 'close'),
      [['release', { agent: 'a4' }]],
    );
    assert.deepEqual(f.store.data.topics, []);
    assert.equal(two.attachmentDir, undefined);
  } finally {
    f.close();
  }
});
