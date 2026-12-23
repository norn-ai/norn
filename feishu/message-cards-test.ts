// Tests of how cards keep addresses from tripping Feishu's content audit (see card-text.ts, message-cards.ts and reply-cards.ts); run with node --test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hideAddressesInMarkdown, hideAddressesInPlainText } from './card-text.ts';
import { notice, fits } from './message-cards.ts';
import { replyCards } from './reply-cards.ts';
import { plain } from './request-cards.ts';

// The audit rejects text that a typical address detector matches, so every card text is checked against this one.
const looksLikeAddress = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const markdownOf = (card: any): string => card.body.elements[0].content;
const summaryOf = (card: any): string => card.config.summary.content;

test('markdown: an address in text gets a backslash before its @', () => {
  assert.equal(
    hideAddressesInMarkdown('Write to alice.doe+tag@example.com today.'),
    'Write to alice.doe+tag\\@example.com today.',
  );
});

test('markdown: every address in a line is hidden', () => {
  assert.equal(hideAddressesInMarkdown('a@one.org and b@two.net'), 'a\\@one.org and b\\@two.net');
});

test('markdown: an address in an inline code span ends the span around the @', () => {
  assert.equal(hideAddressesInMarkdown('remote `git@example.com` here'), 'remote `git`\\@`example.com` here');
});

test('markdown: an inline code span with a longer backtick run keeps that run around the @', () => {
  assert.equal(hideAddressesInMarkdown('see ``git@example.com``'), 'see ``git``\\@``example.com``');
});

test('markdown: an address in a fenced code block gets a full-width @', () => {
  const text = 'before\n```sh\ngit clone git@example.com:team/repo.git\n```\nafter a@b.org';
  assert.equal(
    hideAddressesInMarkdown(text),
    'before\n```sh\ngit clone git＠example.com:team/repo.git\n```\nafter a\\@b.org',
  );
});

test('markdown: an ssh remote is hidden', () => {
  assert.equal(
    hideAddressesInMarkdown('git remote add origin git@example.com:team/repo.git'),
    'git remote add origin git\\@example.com:team/repo.git',
  );
});

test('markdown: a Co-Authored-By trailer is hidden', () => {
  assert.equal(
    hideAddressesInMarkdown('Co-Authored-By: Some Bot <bot@example.com>'),
    'Co-Authored-By: Some Bot <bot\\@example.com>',
  );
});

test('text that is no address stays as it is', () => {
  const unchanged = [
    'no at sign here',
    'ping <at id=ou_abc></at> please',
    'thanks @alice for this',
    'install pkg@1.2.3 now',
    'import @scope/name from it',
    'user@localhost and name@host',
  ];
  for (const text of unchanged) {
    assert.equal(hideAddressesInMarkdown(text), text);
    assert.equal(hideAddressesInPlainText(text), text);
  }
});

test('plain text: the @ of an address becomes a full-width @', () => {
  assert.equal(hideAddressesInPlainText('git@example.com:team/repo.git'), 'git＠example.com:team/repo.git');
});

test('a plain text element hides addresses', () => {
  assert.equal((plain('mail a@example.com') as any).text.content, 'mail a＠example.com');
});

test('a notice hides addresses in its text and its summary', () => {
  const card: any = notice('Failed for a@example.com');
  assert.equal(card.body.elements[0].text.content, 'Failed for a＠example.com');
  assert.equal(summaryOf(card), 'Failed for a＠example.com');
});

test('a reply card hides an address in its markdown and its summary', () => {
  const [card] = replyCards({ text: 'Contact bob@example.com about it' });
  assert.equal(markdownOf(card), 'Contact bob\\@example.com about it');
  assert.equal(summaryOf(card), 'Contact bob＠example.com about it');
});

test('the summary of a reply with an address in a code span shows no address', () => {
  const [card] = replyCards({ text: 'Run `git@example.com` now' });
  assert.equal(markdownOf(card), 'Run `git`\\@`example.com` now');
  assert.doesNotMatch(summaryOf(card), looksLikeAddress);
});

test('a mention tag and a mention in the summary stay as they were', () => {
  const [card] = replyCards({ text: '<at id=ou_abc></at> see @alice and pkg@1.2.3' });
  assert.equal(markdownOf(card), '<at id=ou_abc></at> see @alice and pkg@1.2.3');
  assert.equal(summaryOf(card), '@ see @alice and pkg@1.2.3');
});

test('a long reply that is split keeps every address hidden and every card within the size limit', () => {
  const line = 'owner x@example.com wrote to y@example.org about it\n';
  const text = line.repeat(1500);
  const cards = replyCards({ text });
  assert.ok(cards.length > 1);
  for (const card of cards) {
    assert.ok(fits(card));
    assert.doesNotMatch(markdownOf(card).replaceAll('\\@', ''), /@/);
    assert.doesNotMatch(summaryOf(card), looksLikeAddress);
  }
  const joined = cards.map(markdownOf).join('');
  assert.equal(joined.replaceAll('\\@', '@').replaceAll('\n', ''), text.replaceAll('\n', ''));
});

test('a split never cuts a backslash from its @', () => {
  // One line that is longer than a card, with an address at every few characters, so that cuts land everywhere.
  const text = 'ab@example.com '.repeat(9000);
  const cards = replyCards({ text });
  assert.ok(cards.length > 1);
  for (const card of cards) {
    const markdown = markdownOf(card);
    assert.ok(fits(card));
    assert.doesNotMatch(markdown, /\\$/);
    assert.doesNotMatch(markdown, /(^|[^\\])@/);
  }
});

test('a split inside a fenced block with addresses keeps the fence and hides the addresses', () => {
  const text = '```\n' + 'git@example.com\n'.repeat(4000) + '```';
  const cards = replyCards({ text });
  assert.ok(cards.length > 1);
  for (const card of cards) {
    assert.ok(fits(card));
    assert.match(markdownOf(card), /^```\n/);
    assert.doesNotMatch(markdownOf(card), /@/);
  }
});
