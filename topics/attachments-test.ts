import test from 'node:test';
import { Store } from '../store/core.ts';
import { limits } from '../feishu/attachments.ts';
import type { Topic } from '../store/state.ts';
import { assert, coded, cotLog, imageOf, notice, sticker, topicFixture } from '../testing/fixtures.ts';
const unsupportedText = '暂不支持这类消息，目前只能转发文字、图片和文件';
const attachmentLogs = (f: { store: Store }) =>
  f.store.data.logs.filter((l) => l.kind === '附件').map((l) => [l.level, l.message]);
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
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'prompt'),
      [
        [
          'prompt',
          { agent: 'a1', text: `看看这个报错 \n[图片 1：${dir}/om_1-1.png]\n[文件 1：日志 1.log，${dir}/om_1-2.log]` },
        ],
      ],
    );
    assert.deepEqual([t.title, f.rt.calls[0][1].title], ['看看这个报错', '看看这个报错']);
    assert.equal(t.attachmentDir, dir);
    assert.equal(new Store(f.dir).data.topics[0].attachmentDir, dir);
    assert.deepEqual(f.replies, []);
    assert.deepEqual(attachmentLogs(f), []);
    // In the ready topic, an image alone; then text, which downloads nothing.
    f.rt.calls.length = 0;
    capture();
    await f.send({ messageId: 'om_2', rootId: 'om_1', ...imageOf('img_c') });
    assert.deepEqual(f.rt.calls, [
      ['list', {}],
      ['prompt', { agent: 'a1', text: `[图片 1：${dir}/om_2-1.png]` }],
    ]);
    assert.equal(before.length, 3);
    await f.send({ messageId: 'om_3', rootId: 'om_1', content: '谢谢' });
    assert.deepEqual([f.downloads.length, f.stored.length], [3, 3]);
    // A topic that an image alone opens is called 图片.
    await f.send({ messageId: 'om_4', ...imageOf('img_d') });
    assert.equal(f.store.data.topics[1].title, '图片');
    assert.deepEqual(f.stored.at(-1)!.slice(2, 4), [f.store.data.topics[1].id, 'om_4-1.png']);
  } finally {
    f.close();
  }
});
test('an attachment that cannot be downloaded, exceeds its limit or cannot be written is named as failed in the prompt, which still goes out after one notice in the topic; the details are only logged', async () => {
  const f = topicFixture();
  try {
    Object.assign(f.resources, {
      img_big: coded('too_large', '超过上限'),
      img_gone: coded(234003, '飞书接口错误 234003：File not in msg.'),
      file_big: coded('too_large', '超过上限'),
    });
    const store = f.topics.storeFile;
    f.topics.storeFile = async (m, root, dir, name, body) => {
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
    assert.deepEqual(attachmentLogs(f), [
      ['error', `${t.agentName}：图片 2 超过 10 MB，超过上限`],
      ['error', `${t.agentName}：图片 3 下载失败，飞书接口错误 234003：File not in msg.`],
      ['error', `${t.agentName}：文件 1 超过 30 MB，超过上限`],
      ['error', `${t.agentName}：文件 2 写入失败，sh: 1: cannot create w: Permission denied`],
    ]);
    assert.equal(t.attachmentDir, dir);
    assert.equal(t.state, 'ready');
    assert.deepEqual(cotLog(f)[0], ['create', 'om_1']);
    // Nothing written: the topic has no attachment directory.
    await f.send({ messageId: 'om_2', ...imageOf('img_gone') });
    const other = f.store.data.topics[1];
    assert.equal(f.rt.calls.filter((c) => c[0] === 'prompt').at(-1)![1].text, '[图片 1：下载失败]');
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
    assert.deepEqual([f.store.data.topics, f.rt.calls, f.reacted, f.downloads], [[], [], [], []]);
    assert.deepEqual(f.replies, [['a', 'oc_1', 'om_1', notice(unsupportedText)]]);
    await f.send({ messageId: 'om_2', content: 'hi' });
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
    assert.deepEqual(
      [f.replies, f.rt.calls, f.reacted, f.store.data.topics[0].messageIds],
      [[['a', 'oc_1', 'om_2', notice(unsupportedText)]], [], [], ['om_2']],
    );
    f.topics.reply = async () => {
      throw Error('飞书未连接');
    };
    await f.send({ messageId: 'om_4', ...sticker });
    assert.match(f.store.data.logs.at(-1)!.message, /飞书未连接/);
  } finally {
    f.close();
  }
  const g = topicFixture({ binding: { requireMention: true } });
  try {
    await g.send({ messageId: 'om_1', ...sticker });
    assert.deepEqual(g.replies, []);
    await g.send({ messageId: 'om_2', ...sticker, mentionedBot: true });
    assert.deepEqual([g.replies, g.store.data.topics], [[['a', 'oc_1', 'om_2', notice(unsupportedText)]], []]);
  } finally {
    g.close();
  }
});
test('the attachment directory of a topic is removed when the topic ends and when its binding is removed, then also for a topic whose removal failed before; a failure is only logged and a topic without attachments removes nothing', async () => {
  const f = topicFixture();
  try {
    await f.send({ messageId: 'om_1', ...imageOf('img_1') });
    await f.send({ messageId: 'om_2', content: '没有附件' });
    await f.send({ messageId: 'om_3', ...imageOf('img_3') });
    await f.send({ messageId: 'om_4', ...imageOf('img_4') });
    const [one, two, three, four] = f.store.data.topics,
      dirOf = (t: Topic) => `/home/u/work/.herdr-bridge/${t.id}`;
    // The agents of the first two topics exit.
    f.rt.agents = f.rt.agents.filter((a) => !['a1', 'a2'].includes(a.ref));
    await f.topics.sync(f.m, f.rt.agents);
    assert.deepEqual([one.state, two.state], ['closed', 'closed']);
    assert.deepEqual(f.removed, [['m', dirOf(one)]]);
    assert.equal(one.attachmentDir, undefined);
    assert.equal(new Store(f.dir).data.topics[0].attachmentDir, undefined);
    // A removal that fails keeps the record for the next try.
    f.topics.removeDirectory = async () => {
      throw Error('连接超时，请检查机器客户端');
    };
    f.rt.agents = f.rt.agents.filter((a) => a.ref !== 'a3');
    await f.topics.sync(f.m, f.rt.agents);
    assert.deepEqual([three.state, three.attachmentDir], ['closed', dirOf(three)]);
    assert.deepEqual(attachmentLogs(f), [
      ['error', `${three.agentName}：未能删除附件目录，连接超时，请检查机器客户端`],
    ]);
    f.topics.removeDirectory = async (m, dir) => {
      f.removed.push([m.id, dir]);
    };
    f.rt.calls.length = 0;
    await f.topics.lifecycle.unbind('b');
    assert.deepEqual(
      f.removed.slice(1).sort(),
      [
        ['m', dirOf(three)],
        ['m', dirOf(four)],
      ].sort(),
    );
    assert.deepEqual(f.rt.calls, [['release', { agent: 'a4' }]]);
    assert.deepEqual(f.store.data.topics, []);
  } finally {
    f.close();
  }
});
