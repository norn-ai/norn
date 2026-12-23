import test from 'node:test';
import assert from 'node:assert/strict';
import { withoutImages } from './markdown-images.ts';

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
  for (const text of ['', '没有图片', '[链接](/work/a.png) 惊叹! [x] arr[0]!', '\uFEFF`!`\r\n\t完'])
    assert.equal(withoutImages(text), text);
});

test('a text that is nested too deep for the grammar still loses its images and nothing else', () => {
  const quotes = '>'.repeat(10000);
  assert.equal(withoutImages(quotes + ' ![a](a.png)'), quotes + ' [图片：a，`a.png`]');
});
