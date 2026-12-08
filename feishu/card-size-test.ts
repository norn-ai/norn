import test from 'node:test';
import { card, plain } from './request-cards.ts';
import { fits, notice as noticeCard } from './message-cards.ts';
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
  assert.ok(fits(noticeCard(`Agent：${'\0'.repeat(60)}\n\n${'\0'.repeat(3000)}`)));
});
