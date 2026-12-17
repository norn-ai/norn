import test from 'node:test';
import { ReceivedMessages } from './received-messages.ts';
import { assert } from '../testing/fixtures.ts';

// Feishu pushes an event again after 15 seconds, 5 minutes, 1 hour and 6 hours, one after the other.
const lastRetry = (15 + 5 * 60 + 60 * 60 + 6 * 60 * 60) * 1000;

test("a message is new once per app, and stays known until after Feishu's last retry of it", () => {
  const received = new ReceivedMessages(':memory:');
  const pushed = Date.parse('2026-12-17T14:51:19+08:00');
  assert.equal(received.add('a', 'om_1', pushed), true);
  assert.equal(received.add('a', 'om_1', pushed + 15_000), false);
  assert.equal(received.add('a', 'om_1', pushed + lastRetry), false);
  // A message that mentions two apps reaches each of them.
  assert.equal(received.add('a2', 'om_1', pushed + 15_000), true);
  assert.equal(received.add('a', 'om_2', pushed + lastRetry), true);
});
