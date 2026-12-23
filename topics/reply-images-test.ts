import test from 'node:test';
import { assert, readyTopic, refOf, residentFixture, type Card } from '../testing/fixtures.ts';
import { maxReplyImages } from './reply-images.ts';

const png = Buffer.from('png bytes');
const markdownOf = (card: Card) => card.body.elements[0].content as string;
const lackingPermission = '应用缺少权限 im:resource，请所有者在飞书开发者后台开通并发布新版本';

// The agent of a ready fixture, which works in /work on a machine that holds /work/a.png and /work/b.png, replies text, after setup changed
// what the machine and Feishu do. Resolves to the text of every card that went into the thread, and to what was read and uploaded.
async function relayed(text: string, setup: (f: Awaited<ReturnType<typeof readyTopic>>) => void = () => {}) {
  const f = await readyTopic();
  try {
    f.fake.images['/work/a.png'] = png;
    f.fake.images['/work/b.png'] = Buffer.from('second');
    f.topics.update(f.t, { cwd: '/work' });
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

test(`at most ${maxReplyImages} images of a reply are sent, and each one beyond them is a note that reads no file; one on the web does not count`, async () => {
  const text = Array.from({ length: maxReplyImages + 2 }, () => '![x](/work/a.png)').join('\n');
  const r = await relayed('![w](https://example.com/w.png)\n' + text);
  const over = `[图片未能发送：一条回复最多发 ${maxReplyImages} 张图片]`;
  assert.deepEqual(r.cards[0].split('\n'), [
    '[w](https://example.com/w.png)',
    ...Array.from({ length: maxReplyImages }, (_, i) => `![x](img_${i + 1})`),
    over,
    over,
  ]);
  assert.equal(r.reads.length, maxReplyImages);
});

test('a relative path is read below the directory that the agent works in, also one that leaves it, and is shown like an absolute path', async () => {
  const r = await relayed(
    '结果：\n![合图](.cache/run/combined.png)\n![一](./a.png) ![二](../shared/c.png)\n以上。',
    (f) => {
      f.fake.images['/work/.cache/run/combined.png'] = png;
      f.fake.images['/shared/c.png'] = png;
    },
  );
  assert.deepEqual(r.cards, ['结果：\n![合图](img_1)\n![一](img_2) ![二](img_3)\n以上。']);
  assert.deepEqual(
    r.reads.map((read) => read[1]),
    ['/work/.cache/run/combined.png', '/work/a.png', '/shared/c.png'],
  );
});

test('a relative path whose file is missing becomes a note, and the text around it goes out', async () => {
  const r = await relayed('前\n![x](images/missing.png)\n后');
  assert.deepEqual(r.cards, ['前\n[图片未能发送：文件不存在]\n后']);
});

test('without a known directory a relative path becomes a note that says so, while an absolute path is still shown', async () => {
  const r = await relayed('前 ![x](a.png) ![y](/work/a.png) 后', (f) => f.topics.update(f.t, { cwd: undefined }));
  assert.deepEqual(r.cards, ['前 [图片未能发送：Agent 的工作目录未知，相对路径找不到文件] ![y](img_1) 后']);
  assert.deepEqual(
    r.reads.map((read) => read[1]),
    ['/work/a.png'],
  );
});

test('when the directory cannot be found out, each relative path becomes a note with the reason, and the reply goes out', async () => {
  const r = await relayed('前 ![x](a.png) 后', (f) => {
    f.topics.directoryOf = async () => {
      throw Error('机器 m 的客户端不在线');
    };
  });
  assert.deepEqual(r.cards, ['前 [图片未能发送：机器 m 的客户端不在线] 后']);
});

test('the other ways to write a local path are read as the path they mean: file:, angle brackets, a title, percent escapes, spaces, parentheses and a reference', async () => {
  const written: [string, string][] = [
    ['![a](file:///work/a.png)', '/work/a.png'],
    ['![a](file:///work/my%20chart.png)', '/work/my chart.png'],
    ['![a](</work/my chart.png>)', '/work/my chart.png'],
    ['![a](<my chart.png>)', '/work/my chart.png'],
    ['![a](/work/a.png "标题")', '/work/a.png'],
    ["![a](a.png '标题')", '/work/a.png'],
    ['![a](/work/my%20chart.png)', '/work/my chart.png'],
    ['![a](/work/my chart.png)', '/work/my chart.png'],
    ['![a](/work/my chart (1).png "标题")', '/work/my chart (1).png'],
    ['![a](/work/chart(1).png)', '/work/chart(1).png'],
    ['![a](/work/a\\_b.png)', '/work/a_b.png'],
    ['![a][chart]\n\n[chart]: /work/a.png', '/work/a.png'],
  ];
  for (const [text, file] of written) {
    const r = await relayed(text, (f) => {
      f.fake.images[file] = png;
    });
    assert.deepEqual(r.cards, [text.replace(/^!\[a\](\(.*\)|\[chart\])/, '![a](img_1)')], text);
    assert.equal(r.reads.at(-1)![1], file, text);
  }
});

test('a path is read as it is written before its percent escapes are decoded, since a file name may hold a percent sign', async () => {
  const r = await relayed('![x](/work/a%20b.png) ![y](/work/100%.png)', (f) => {
    f.fake.images['/work/a%20b.png'] = png;
    f.fake.images['/work/100%.png'] = png;
  });
  assert.deepEqual(r.cards, ['![x](img_1) ![y](img_2)']);
  assert.deepEqual(
    r.reads.map((read) => read[1]),
    ['/work/a%20b.png', '/work/100%.png'],
  );
});

test('an image on the web is not downloaded: it becomes a link with its caption, or with its address when it has none', async () => {
  const r = await relayed(
    [
      '![架构图](https://example.com/a.png)',
      '![](http://example.com/b.png)',
      '![c](https://example.com/c(1).png "标题")',
      '[![构建](https://example.com/badge.svg)](https://example.com/builds)',
    ].join('\n'),
  );
  assert.deepEqual(r.cards, [
    [
      '[架构图](https://example.com/a.png)',
      '[http://example.com/b.png](http://example.com/b.png)',
      '[c](https://example.com/c%281%29.png)',
      '[构建](https://example.com/builds)',
    ].join('\n'),
  ]);
  assert.deepEqual(r.reads, []);
});

test('an address that names no file becomes a note: a home directory, another scheme, nothing at all, and an image_key of its own making', async () => {
  const r = await relayed('![a](~/a.png) ![b](data:image/png;base64,AAAA) ![c]() ![d](img_v3_made_up) 完');
  assert.deepEqual(r.cards, [
    [
      '[图片未能发送：不支持 ~/ 开头的路径]',
      '[图片未能发送：不支持 data: 开头的地址]',
      '[图片未能发送：没有写路径]',
      '[图片未能发送：文件不存在]',
      '完',
    ].join(' '),
  ]);
  assert.deepEqual(
    r.reads.map((read) => read[1]),
    ['/work/img_v3_made_up'],
  );
});

test('images of several kinds in one reply are each handled on their own, and links, mentioned paths and code stay as written', async () => {
  const text = [
    '![a](/work/a.png)',
    '- ![b](b.png) 和 ![c](https://example.com/c.png)',
    '> ![d](missing.png)',
    '文件在 /work/a.png 里',
    '[链接](/work/a.png)',
    '`![e](/work/a.png)` 和 `` ![e](a.png) ` ``',
    '```',
    '![f](/work/a.png)',
    '![f](a.png)',
    '```',
    '![g](a.png)',
  ].join('\n');
  const r = await relayed(text);
  assert.deepEqual(r.cards, [
    text
      .replace('![a](/work/a.png)', '![a](img_1)')
      .replace('![b](b.png)', '![b](img_2)')
      .replace('![c]', '[c]')
      .replace('![d](missing.png)', '[图片未能发送：文件不存在]')
      .replace('![g](a.png)', '![g](img_3)'),
  ]);
});

// The thread of f refuses each card whose markdown holds an image, in code or not, as a Feishu that knows none of them does. Resolves to the
// refused cards.
function refuseImages(f: Awaited<ReturnType<typeof readyTopic>>) {
  const refused: string[] = [];
  const reply = f.topics.deps.reply;
  f.topics.deps.reply = async (...args) => {
    const markdown = markdownOf((args[3] as { card: Card }).card);
    if (!/!\[[^\]\n]*\]\(/.test(markdown)) return reply(...args);
    refused.push(markdown);
    const reason = 'Failed to create card content, ext=ErrCode: 200570; ErrMsg: card contains invalid image keys; ';
    throw Object.assign(Error('飞书接口错误 230099：' + reason), { code: 230099 });
  };
  return refused;
}

test('when Feishu refuses the images of a card all the same, the reply goes out without them: the uploaded one as its caption, and those in code broken', async () => {
  let refused: string[] = [];
  const r = await relayed('看图 ![架构图](/work/a.png)\n写法是 `![说明](x.png)`', (f) => {
    refused = refuseImages(f);
  });
  assert.deepEqual(refused, ['看图 ![架构图](img_1)\n写法是 `![说明](x.png)`']);
  assert.deepEqual(r.cards, ['看图 [图片：架构图]\n写法是 `!\\[说明](x.png)`']);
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
