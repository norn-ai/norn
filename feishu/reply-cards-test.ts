import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createLarkChannel } from '@larksuite/channel';
import { fakeFeishu } from '../testing/fake-feishu.ts';
import { removeDir } from '../testing/fixtures.ts';
import { Store } from '../server/storage.ts';
import { Platforms } from './platform.ts';
import { ReceivedMessages } from './received-messages.ts';
import type { App } from './contracts.ts';
import { replyCards, sendReply } from './reply-cards.ts';
import { fits } from './message-cards.ts';
import type { Reply } from './reply-cards.ts';

// The markdown of the cards of a reply with text, whose images were uploaded under imageKeys.
const shown = (text: string, ...imageKeys: string[]) =>
  replyCards({ text, imageKeys: new Set(imageKeys) }).map((card: any) => card.body.elements[0].content as string);
// The addresses of what markdown writes as an image, in code or not.
const addresses = (markdown: string) => [...markdown.matchAll(/!\[[^\]\n]*\]\(([^)\n]*)\)/g)].map((m) => m[1]);

test('only an uploaded image stays an image in the card of a reply: any other becomes text with its caption and its path, or a link to the web', () => {
  const text = [
    '![图一](img_1) ![图二](img_2)',
    '![图三](/work/__snapshots__/a.png) ![](a.png) ![图四]()',
    '![图五](https://example.com/a.png)',
    '![图六](/work/my chart.png)',
  ].join('\n');
  assert.deepEqual(shown(text, 'img_1'), [
    [
      '![图一](img_1) [图片：图二，`img_2`]',
      '[图片：图三，`/work/__snapshots__/a.png`] [图片：`a.png`] [图片：图四]',
      '[图五](https://example.com/a.png)',
      '[图片：图六，`/work/my chart.png`]',
    ].join('\n'),
  ]);
  assert.deepEqual(shown('![图二](img_2)'), ['[图片：图二，`img_2`]']);
});

test('the start of an image that is none shows without its backslash in the summary of the card', () => {
  const [card] = replyCards({ text: '![没有写完' }) as any[];
  assert.equal(card.body.elements[0].content, '!\\[没有写完');
  assert.equal(card.config.summary.content, '![没有写完');
});

test('no card of a reply that is split names an image that was not uploaded, also where the split takes images out of their code', () => {
  const image = '![a](a.png)';
  // One line too long for a card, whose code span the cards cut in two; and a block of code in a list item, which only the first card opens.
  const line = '`' + 'x'.repeat(26000) + image + 'x'.repeat(4000) + '`';
  const block = '- ```\n' + ('  ' + 'x'.repeat(70) + '\n').repeat(500) + '  ' + image + '\n  ```\n\n完';
  for (const text of [line, block]) {
    const cards = replyCards({ text }) as any[];
    assert.ok(cards.length > 1);
    assert.ok(cards.every(fits));
    assert.deepEqual(
      cards.flatMap((card) => addresses(card.body.elements[0].content)),
      [],
    );
  }
});

test('every card of a split reply fits a message, also when the split shows the images of a long block of code in a list item outside code', () => {
  const lines = Array.from({ length: 4000 }, (_, i) => `  ![图${i}](a${i}.png)`);
  const cards = replyCards({ text: `- \`\`\`\n${lines.join('\n')}\n  \`\`\`\n\n完` }) as any[];
  assert.deepEqual(
    cards.filter((card) => !fits(card)),
    [],
  );
  const markdown = cards.map((card) => card.body.elements[0].content).join('\n');
  for (const i of [0, 1999, 3999]) assert.ok(markdown.includes(`图${i}](a${i}.png)`) || markdown.includes(`图${i}，`));
  assert.ok(markdown.includes('\n完'));
});

test('a reply without images that is far longer than any card and made to be slow for patterns becomes cards in time', () => {
  for (const unit of ['a_', 'a.b-c@', '`'.repeat(1000) + 'a', '<at id=']) {
    const started = performance.now();
    const cards = replyCards({ text: unit.repeat(200_000 / unit.length) });
    assert.ok(cards.every(fits));
    assert.ok(performance.now() - started < 5000, `${unit.slice(0, 6)}: ${Math.round(performance.now() - started)} ms`);
  }
});

// Sends a reply with send and resolves to the ids that it yields.
async function idsOf(reply: Reply, send: (card: object) => Promise<string>) {
  const ids: string[] = [];
  for await (const id of sendReply(reply, send)) ids.push(id);
  return ids;
}

// What Feishu answers to a card whose markdown names an image that it does not know.
const invalidImages = {
  code: 230099,
  msg: 'Failed to create card content, ext=ErrCode: 200570; ErrMsg: card contains invalid image keys; ',
};

test('a card that Feishu refuses for its images goes out again with its uploaded images as their captions and every other start of an image broken, in code too, whichever way it is sent', async (t) => {
  // A Feishu whose Markdown has no code: it takes an image in code for one, and knows img_1 only.
  const taken: string[] = [];
  const feishu = await fakeFeishu({
    message: (content) => {
      const markdown = JSON.parse(content).body.elements[0].content as string;
      if (addresses(markdown).some((address) => address !== 'img_1')) return invalidImages;
      taken.push(markdown);
    },
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-reply-cards-'));
  const app = { id: 'a', name: 'bot', appId: 'cli_0123456789abcdef', appSecret: 'secret', domain: 'feishu' };
  const platforms = new Platforms(new Store(dir).feishu, {
    onMessage: () => {},
    onUnbound: () => {},
    onCardAction: () => ({}),
    received: new ReceivedMessages(path.join(dir, 'tasks.db')),
    channelFactory: (o) => createLarkChannel({ ...o, domain: feishu.url }),
  });
  const a = { ...app, allowedUsers: ['ou_owner'], enabled: true } as App;
  t.after(async () => {
    await platforms.stop('a');
    await feishu.close();
    removeDir(dir);
  });
  await platforms.start(a);
  const ways: Record<string, (card: object) => Promise<string>> = {
    reply: (card) => platforms.reply(a, 'oc_1', 'om_root', { card }),
    quote: (card) => platforms.quote(a, 'oc_1', 'om_asked', { card }),
    send: (card) => platforms.send(a, 'oc_1', { card }),
  };
  for (const [name, send] of Object.entries(ways)) {
    taken.length = 0;
    const ids = await idsOf({ text: '看图 ![图](img_1)\n`![写法](x.png)` 完', imageKeys: new Set(['img_1']) }, send);
    assert.deepEqual(taken, ['看图 [图片：图]\n`!\\[写法](x.png)` 完'], name);
    assert.equal(ids.length, 1, name);
  }
});

test('a card that Feishu refuses for another reason, or that has no image, is not sent again', async () => {
  const refusals: [string, object][] = [
    [
      '`![a](a.png)`',
      { code: 230099, msg: 'Failed to create card content, ext=ErrCode: 11310; ErrMsg: element exceeds the limit; ' },
    ],
    ['`![a](a.png)`', { code: 230020, msg: 'The message was withdrawn.' }],
    ['没有图片', invalidImages],
  ];
  for (const [text, { code, msg }] of refusals as [string, typeof invalidImages][]) {
    const refusal = Object.assign(Error(`飞书接口错误 ${code}：${msg}`), { code });
    let sends = 0;
    const send = async () => {
      sends++;
      throw refusal;
    };
    await assert.rejects(idsOf({ text }, send), refusal);
    assert.equal(sends, 1, msg);
  }
});

test('a card that Feishu refuses for its images twice fails with that refusal, and the ids of the cards before it are known by then', async () => {
  const refusal = Object.assign(Error(`飞书接口错误 ${invalidImages.code}：${invalidImages.msg}`), { code: 230099 });
  const ids: string[] = [];
  let sends = 0;
  const send = async () => {
    if (++sends > 1) throw refusal;
    return 'om_1';
  };
  await assert.rejects(async () => {
    for await (const id of sendReply({ text: '字'.repeat(12000) + '\n`![a](a.png)`' }, send)) ids.push(id);
  }, refusal);
  assert.equal(sends, 3);
  assert.deepEqual(ids, ['om_1']);
});
