// Tests of draft-mentions.ts (see package.json); run with node --test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mentionsIn } from './draft-mentions.ts';

const zhao = { id: 'zhao', name: '赵六' };
const longer = { id: 'longer', name: '赵六六' };
const wang = { id: 'wang', name: 'Li Wang' };
const li = { id: 'li', name: 'Li' };
const answered = { id: 'answered', name: '孙七' };
const everybody = [zhao, longer, wang, li];

// The text as people would read it, with the id of whom each place mentions.
function read(text: string, people = everybody) {
  let said = '',
    from = 0;
  for (const { at, end, person } of mentionsIn(text, people, answered)) {
    said += text.slice(from, at) + `<${person.id}>`;
    from = end;
  }
  return said + text.slice(from);
}

const texts: Record<string, string> = {
  // An @ mentions whoever has the name that ends there, wherever it is.
  '@赵六': '<zhao>',
  '@赵六，看一下': '<zhao>，看一下',
  '请@赵六 看': '请<zhao> 看',
  '（@赵六）': '（<zhao>）',
  '你好,@赵六.': '你好,<zhao>.',
  '@赵六\n@赵六六': '<zhao>\n<longer>',
  '@赵六@赵六': '<zhao><zhao>',
  // The longest name wins at each place.
  '@赵六六 看一下，也请@赵六六确认': '<longer> 看一下，也请@赵六六确认',
  '@Li Wang @Li': '<wang> <li>',
  // It also decides where it goes on: nobody is meant by the shorter one there.
  '@Li Wang2 请看，@Li': '@Li Wang2 请看，<li>',
  '@Li Wan 请看': '<li> Wan 请看',
  // A name that goes on is another name.
  '@赵六看下': '@赵六看下',
  '@赵六_1 @Lisa': '@赵六_1 @Lisa',
  // The person whom the reply answers is one of them.
  '@孙七 @赵六': '<answered> <zhao>',
  // Links, addresses and code are no places.
  '看 https://example.org/@赵六，@赵六 a@赵六.com': '看 https://example.org/@赵六，<zhao> a@赵六.com',
  '看 https://example.org/a-@赵六 和 example.org/@赵六': '看 https://example.org/a-@赵六 和 example.org/@赵六',
  '看 https://example.org/foo(hi)-@赵六 @赵六': '看 https://example.org/foo(hi)-@赵六 <zhao>',
  '（见 https://example.org/a）@赵六': '（见 https://example.org/a）<zhao>',
  '看 ftp://example.org/-@赵六 和 www.example.org/-@赵六': '看 ftp://example.org/-@赵六 和 www.example.org/-@赵六',
  '发给 张三@赵六.com 或 a.b@赵六': '发给 张三@赵六.com 或 a.b@赵六',
  '请发给@Li Wang.com': '请发给@Li Wang.com',
  '`@赵六` @赵六 `a`': '`@赵六` <zhao> `a`',
  '```\n@赵六\n```\n@赵六': '```\n@赵六\n```\n<zhao>',
  '```js\n@赵六': '```js\n@赵六',
  '```ts title="test"\n@赵六\n```\n@赵六': '```ts title="test"\n@赵六\n```\n<zhao>',
  '~~~ `a`\n@赵六\n```\n@赵六\n~~~\n@赵六': '~~~ `a`\n@赵六\n```\n@赵六\n~~~\n<zhao>',
  '````\n@赵六\n```\n@赵六\n````\n@赵六': '````\n@赵六\n```\n@赵六\n````\n<zhao>',
  '1. ```js\n   @赵六\n   ```\n> ```\n> @赵六\n> ```\n@赵六':
    '1. ```js\n   @赵六\n   ```\n> ```\n> @赵六\n> ```\n<zhao>',
  '``a ` @赵六`` @赵六': '``a ` @赵六`` <zhao>',
  '``` @赵六 ``` @赵六': '``` @赵六 ``` <zhao>',
  '`a\r\n@赵六` @赵六': '`a\r\n@赵六` <zhao>',
  '按 ` 键\n\n@赵六 按 ` 键': '按 ` 键\n\n<zhao> 按 ` 键',
};
for (const [text, says] of Object.entries(texts))
  test(`whom a text mentions: ${JSON.stringify(text)}`, () => assert.equal(read(text), says));

test('a name that two people have mentions nobody, and one person who is named twice is one', () => {
  assert.equal(read('@赵六 看', [zhao, { ...zhao, id: 'namesake' }]), '@赵六 看');
  assert.equal(read('@赵六 看', [zhao, { ...zhao }]), '<zhao> 看');
  // The people of the draft come before the one whom it answers.
  assert.equal(read('@孙七 看', [{ id: 'other', name: '孙七' }]), '<other> 看');
});
