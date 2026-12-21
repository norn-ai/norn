import test from 'node:test';
import { assert, readyTopic, refOf, residentFixture, type Card } from '../testing/fixtures.ts';
import { maxReplyImages } from './reply-images.ts';

const png = Buffer.from('png bytes');
const markdownOf = (card: Card) => card.body.elements[0].content as string;
const lackingPermission = '应用缺少权限 im:resource，请所有者在飞书开发者后台开通并发布新版本';

// The agent of a ready fixture, whose machine holds /work/a.png and /work/b.png, replies text, after setup changed what the machine and
// Feishu do. Resolves to the text of every card that went into the thread, and to what was read and uploaded.
async function relayed(text: string, setup: (f: Awaited<ReturnType<typeof readyTopic>>) => void = () => {}) {
  const f = await readyTopic();
  try {
    f.fake.images['/work/a.png'] = png;
    f.fake.images['/work/b.png'] = Buffer.from('second');
    setup(f);
    f.says('a1', text);
    await f.commit();
    return {
      cards: f.replies.map((r) => markdownOf(r[3].card)),
      reads: f.imageReads.slice(),
      uploads: f.uploads.slice(),
    };
  } finally {
    f.close();
  }
}

test('an image of a reply is read on the machine of the topic, uploaded, and shown in the card in its place, with the text unchanged', async () => {
  const r = await relayed('看这张图：\n![架构图](/work/a.png)\n以上。');
  assert.deepEqual(r.cards, ['看这张图：\n![架构图](img_1)\n以上。']);
  assert.deepEqual(r.reads, [['m', '/work/a.png']]);
  assert.deepEqual(r.uploads, [png]);
});

test('several images keep their order, also two on one line', async () => {
  const r = await relayed('![一](/work/b.png) 和 ![二](/work/a.png)\n![三](/work/b.png)');
  assert.deepEqual(r.cards, ['![一](img_1) 和 ![二](img_2)\n![三](img_3)']);
  assert.deepEqual(
    r.reads.map((read) => read[1]),
    ['/work/b.png', '/work/a.png', '/work/b.png'],
  );
});

test('a file that is missing, of another format or too large becomes a note with the reason, and the rest of the reply goes out', async () => {
  const r = await relayed('前\n![x](/work/missing.png)\n![y](/work/a.png)\n后');
  assert.deepEqual(r.cards, ['前\n[图片未能发送：文件不存在]\n![y](img_1)\n后']);
  const notImage = await relayed('![z](/work/notes.txt)', (f) => {
    f.fake.images['/work/notes.txt'] = Error('不是 PNG、JPEG、GIF 或 WebP 图片');
  });
  assert.deepEqual(notImage.cards, ['[图片未能发送：不是 PNG、JPEG、GIF 或 WebP 图片]']);
  const large = await relayed('![z](/work/big.png)', (f) => {
    f.fake.images['/work/big.png'] = Error('超过 10 MB');
  });
  assert.deepEqual(large.cards, ['[图片未能发送：超过 10 MB]']);
});

test('a failed upload becomes a note, and without the permission the note says which one the app lacks', async () => {
  const failed = await relayed('![a](/work/a.png) ![b](/work/b.png)', (f) => {
    f.fake.uploadFail = Error('飞书接口错误 234001：Invalid request param');
  });
  const note = '[图片未能发送：飞书接口错误 234001：Invalid request param]';
  assert.deepEqual(failed.cards, [`${note} ${note}`]);
  const denied = await relayed('![a](/work/a.png)', (f) => {
    f.fake.uploadFail = Object.assign(Error(lackingPermission), { code: 99991672 });
  });
  assert.deepEqual(denied.cards, [`[图片未能发送：${lackingPermission}]`]);
});

test(`at most ${maxReplyImages} images of a reply are sent, and each one beyond them is a note that reads no file`, async () => {
  const text = Array.from({ length: maxReplyImages + 2 }, () => '![x](/work/a.png)').join('\n');
  const r = await relayed(text);
  const over = `[图片未能发送：一条回复最多发 ${maxReplyImages} 张图片]`;
  assert.deepEqual(r.cards[0].split('\n'), [
    ...Array.from({ length: maxReplyImages }, (_, i) => `![x](img_${i + 1})`),
    over,
    over,
  ]);
  assert.equal(r.reads.length, maxReplyImages);
});

test('only an explicit image with an absolute path counts: relative paths, links, mentioned paths, code and an image with a title stay as written', async () => {
  const text = [
    '![a](images/a.png)',
    '![b](./a.png)',
    '![c](https://example.com/a.png)',
    '![d](http://example.com/a.png)',
    '文件在 /work/a.png 里',
    '[链接](/work/a.png)',
    '`![e](/work/a.png)`',
    '```',
    '![f](/work/a.png)',
    '```',
    '![g](/work/a.png "标题")',
    '![h](/work/a.png)',
  ].join('\n');
  const r = await relayed(text);
  assert.deepEqual(r.cards, [text.replace('![h](/work/a.png)', '![h](img_1)')]);
  assert.deepEqual(r.reads, [['m', '/work/a.png']]);
});

test('a reply without images reads and uploads nothing', async () => {
  const r = await relayed('只有文字');
  assert.deepEqual(r.cards, ['只有文字']);
  assert.deepEqual(r.reads, []);
  assert.deepEqual(r.uploads, []);
});

test('the reply of the resident agent is changed the same way, whether it quotes the owner message or is sent as a plain message', async () => {
  const f = residentFixture();
  try {
    await f.send({ messageId: 'om_1', content: '你好' });
    await f.settle();
    const [t] = f.store.data.topics;
    const ref = refOf(f, t);
    f.fake.images['/work/a.png'] = png;
    // The first turn is the opening of the day; the message of the owner that comes after it starts a turn of its own.
    f.endTurn(ref);
    await f.commit();
    await f.send({ messageId: 'om_2', content: '再问一件事' });
    await f.settle();
    f.says(ref, '![x](/work/a.png)');
    await f.commit();
    assert.deepEqual(
      f.quotes.map((q) => markdownOf(q[3].card)),
      ['![x](img_1)'],
    );
    // A reply that answers no message of the owner goes out as a plain message.
    f.endTurn(ref);
    await f.commit();
    f.store.residents.replace(t.id, { ...f.store.residents.get(t.id)!, replyTo: undefined });
    f.topics.update(t, { cot: undefined });
    f.says(ref, '![y](/work/a.png)');
    await f.commit();
    assert.deepEqual(
      f.posted.map((p) => markdownOf(p[2].card)),
      ['![y](img_2)'],
    );
    assert.equal(f.uploads.length, 2);
  } finally {
    f.close();
  }
});

test('a notice is posted as written', async () => {
  const f = await readyTopic();
  try {
    f.fake.images['/work/a.png'] = png;
    await f.topics.notify(f.t, '![x](/work/a.png)');
    assert.deepEqual(f.imageReads, []);
  } finally {
    f.close();
  }
});
