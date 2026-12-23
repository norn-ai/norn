import test from 'node:test';
import assert from 'node:assert/strict';
import { replyCards } from './reply-cards.ts';
import { fits } from './message-cards.ts';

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
