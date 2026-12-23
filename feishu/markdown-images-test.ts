import test from 'node:test';
import assert from 'node:assert/strict';
import { maxParsedLength, withoutImages } from './markdown-images.ts';

test('an image in code stays as written, whatever the block of code is in', () => {
  for (const text of [
    '`![a](a.png)`',
    '``![a](a.png) ` ``',
    '```\n![a](a.png)\n```',
    '~~~md\n![a](a.png)\n~~~',
    '- ```\n  ![a](a.png)\n  ```',
    '> ```\n> ![a](a.png)\n> ```',
    '```\n![a](a.png)',
  ])
    assert.equal(withoutImages(text), text);
});

test('what only looks like code does not keep its images: escaped backticks, a fence that its list item has ended, and an indented line', () => {
  assert.equal(withoutImages('\\`![a](a.png)\\`'), '\\`[图片：a，`a.png`]\\`');
  assert.equal(withoutImages('- ```\n  ![a](a.png)\n\n![b](b.png)'), '- ```\n  ![a](a.png)\n\n[图片：b，`b.png`]');
  assert.equal(withoutImages('说明：\n\n    ![a](a.png)'), '说明：\n\n    [图片：a，`a.png`]');
});

test('an HTML block, which cards do not have, hides no image and moves no block of code: what follows a fence with an empty line in <details> is outside code', () => {
  const details = '<details>\n<summary>日志</summary>\n```\nline 1\n\nline 2 ![a](a.png)\n```\n</details>\n\n';
  assert.equal(withoutImages(details + '![b](b.png)\n\n完'), details + '[图片：b，`b.png`]\n\n完');
  assert.equal(withoutImages('<!--\n![a](a.png)\n-->'), '<!--\n[图片：a，`a.png`]\n-->');
});

test('the start of an image that is none reads as it was written, and no parser can take it for one', () => {
  assert.equal(withoutImages('![没有写完](/work/a.png'), '!\\[没有写完](/work/a.png');
  assert.equal(withoutImages('![a][没有定义]'), '!\\[a][没有定义]');
  assert.equal(withoutImages('\\![a](a.png)'), '\\!\\[a](a.png)');
});

test('a caption keeps its words and cannot change what is around it', () => {
  assert.equal(
    withoutImages('![a \\] b `c` ![d](e)](https://example.com/a.png)'),
    '[a \\] b c d](https://example.com/a.png)',
  );
});

test('the words around an image stay words, though next to a bracket they would make a link, a definition or an image', () => {
  assert.equal(withoutImages('![a](a.png)(左边)'), '[图片：a，`a.png`] (左边)');
  assert.equal(withoutImages('![a](a.png): 左边'), '[图片：a，`a.png`] : 左边');
  assert.equal(withoutImages('好了!![a](https://example.com/a.png)'), '好了! [a](https://example.com/a.png)');
});

test('text without images stays as written', () => {
  for (const text of ['', '没有图片', '[链接](/work/a.png) 惊叹! [x] arr[0]!', '`!`\r\n\t完'])
    assert.equal(withoutImages(text), text);
});

test('a text that starts with a byte order mark keeps its words in place and loses the mark', () => {
  assert.equal(withoutImages('\uFEFF结果 ![a](a.png) 后面 `code` 完'), '结果 [图片：a，`a.png`] 后面 `code` 完');
});

test('a text too long to be parsed keeps every word, and no image in it is one any more, in code or not', () => {
  const words = '一段普通的话。\n'.repeat(13000);
  assert.ok(words.length > maxParsedLength);
  assert.equal(
    withoutImages(words + '![a](a.png) `![b](b.png)`', new Set(['a.png'])),
    words + '!\\[a](a.png) `!\\[b](b.png)`',
  );
});

// Texts of up to maxParsedLength characters that a parser of Markdown, or a pattern with a repeat in a repeat, takes minutes for.
const hostile: Record<string, string> = {
  emphasis: '**a*',
  globs: 'src/**/*.ts ',
  'unclosed images': '![a](',
  quotes: '> ',
  lists: '- ',
  brackets: '[',
  backticks: Array.from({ length: 400 }, (_, i) => '`'.repeat(i + 1)).join('a'),
  spaces: '![a](x' + ' '.repeat(40_000) + 'y z)',
};
for (const [name, unit] of Object.entries(hostile))
  test(`a text made to be slow to parse still comes out in time, with its words and without an image: ${name}`, () => {
    const text = unit.repeat(Math.ceil(maxParsedLength / unit.length)).slice(0, maxParsedLength - 20);
    const started = performance.now();
    const shown = withoutImages(text + '\n\n![z](z.png)');
    // About half a second here; the rest is for a busy machine, and without the limits it takes ten seconds and up.
    assert.ok(performance.now() - started < 5000, `${Math.round(performance.now() - started)} ms`);
    assert.doesNotMatch(shown, /(^|\n)!\[z\]/);
    assert.match(shown, /z\.png/);
  });
