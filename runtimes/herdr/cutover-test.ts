import assert from 'node:assert/strict';
import test from 'node:test';
import { matchesLegacyPosition } from './cutover.ts';
import { agent } from './fake-herdr-events.ts';
import { agentState } from './mapping.ts';

const position = { lastStateSeq: 4, replySeq: 2, toolCallSeq: 3 };
const restored = { ...agent(1), state_change_seq: 4 };

test('equal event positions do not require a matching state sequence', () => {
  const raw = { ...agent(1), reply_seq: 2, tool_call_seq: 3 };
  assert.ok(matchesLegacyPosition(position, agentState(raw)));
  assert.ok(matchesLegacyPosition(position, agentState({ ...raw, state_change_seq: 5 })));
  const initial = { lastStateSeq: 0, replySeq: 0 };
  assert.ok(matchesLegacyPosition(initial, agentState(agent(1))));
  assert.ok(matchesLegacyPosition(initial, agentState({ ...raw, reply_seq: 0, tool_call_seq: 0 })));
});

test('each omitted event sequence can retain its own last observation', () => {
  assert.ok(matchesLegacyPosition(position, agentState(restored)));
  assert.ok(matchesLegacyPosition(position, agentState({ ...restored, reply_seq: 2 })));
  assert.ok(matchesLegacyPosition(position, agentState({ ...restored, tool_call_seq: 3 })));
  for (const seq of [0, 1, 4]) {
    assert.equal(matchesLegacyPosition(position, agentState({ ...restored, reply_seq: seq })), false);
    assert.equal(matchesLegacyPosition(position, agentState({ ...restored, tool_call_seq: seq })), false);
  }
});

test('retaining a positive observation requires proof of the same restored state', () => {
  for (const state_change_seq of [undefined, 3, 5]) {
    const a = agentState({ ...restored, state_change_seq });
    assert.equal(matchesLegacyPosition(position, a), false);
    assert.equal(matchesLegacyPosition({ ...position, replySeq: 0 }, a), false);
    assert.equal(matchesLegacyPosition({ ...position, toolCallSeq: 0 }, a), false);
  }
  const missing = JSON.parse('{"replySeq":2,"toolCallSeq":3}');
  assert.equal(matchesLegacyPosition(missing, agentState(restored)), false);
  for (const seq of [0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity]) {
    const a = agentState({ ...restored, state_change_seq: seq });
    assert.equal(matchesLegacyPosition({ ...position, lastStateSeq: seq }, a), false);
  }
});

test('invalid event sequences are neither omissions nor valid matches', () => {
  for (const seq of [null, '2', -1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity]) {
    for (const [key, field] of [
      ['replySeq', 'reply_seq'],
      ['toolCallSeq', 'tool_call_seq'],
    ]) {
      const p = { ...position, [key]: seq };
      const a = agentState({ ...restored, [field]: seq });
      assert.equal(matchesLegacyPosition(position, a), false);
      assert.equal(matchesLegacyPosition(p, agentState(restored)), false);
      assert.equal(matchesLegacyPosition(p, a), false);
    }
  }
});
