import test from 'node:test';
import { assert } from '../testing/fixtures.ts';
import { eventWords } from './opened-topics.ts';
// The notice for a blocked topic in the background names the owner's own tools (see Background), not Herdr, since business agents do not
// run there (see owner's direction in project memory).
test('a blocked topic in the background is told to use bridge-task agents and history, not Herdr', () => {
  const words = eventWords({ kind: 'blocked' }, { topicId: 'tp_1' });
  assert.ok(!words.includes('Herdr'));
  assert.match(words, /bridge-task agents/);
  assert.match(words, /bridge-task history tp_1/);
  assert.match(words, /管理台「会话」/);
});
