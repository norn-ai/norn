import test from 'node:test';
import { card, plain } from './request-cards.ts';
import { fits } from './message-cards.ts';
import { openedCard, boundCard, askCard, messageCard } from './topic-cards.ts';
import { assert } from '../testing/fixtures.ts';
// The bytes of the request that sends card into a thread: the card serialized, as the content string of a serialized body.
const requestBytes = (card: object) =>
  Buffer.byteLength(JSON.stringify({ content: JSON.stringify(card), msg_type: 'interactive', reply_in_thread: true }));
test('a card fits a message when its request stays within 30 KB, counting what serializing it twice adds', () => {
  // A quote takes 4 bytes serialized twice: 6900 of them fit, 7100 do not.
  const of = (n: number) => card('标题', 'blue', [plain('"'.repeat(n))]);
  assert.equal(fits(of(6900)), true);
  assert.ok(requestBytes(of(6900)) < 30 * 1000);
  assert.equal(fits(of(7100)), false);
});
test('the most that a request may say is what one bot message carries: 3000 characters of the costliest kind and the longest title still fit one card', () => {
  const name = '\0'.repeat(60),
    text = '\0'.repeat(3000);
  assert.ok(fits(askCard(name, text)));
  assert.ok(fits(messageCard(text)));
});
test('the root cards of an opened and of a bound topic fit one message whatever characters they hold', () => {
  const name = '\0'.repeat(60);
  // A configuration without a name of its own is named after its machine, its kind and its model, which is longer.
  const handover = { from: name, project: name, agentConfig: '\0'.repeat(200), prompt: '\0'.repeat(16000) };
  assert.ok(fits(openedCard(name, handover)));
  assert.ok(fits(boundCard(name)));
});
