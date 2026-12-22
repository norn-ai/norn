import test from 'node:test';
import assert from 'node:assert/strict';
import { assess } from './admission.ts';
import { capabilities, progress } from './fake-herdr-events.ts';
import { runtimeErrorCodes } from '../../machines/agent-runtime.ts';
test('interactive status settlement and progress-only declarations coexist', () => {
  const data = capabilities();
  Object.assign(data.integrations.agy, progress);
  const report = assess(data);
  assert.deepEqual(report.kinds, { claude: [], codex: [], agy: [] });
  assert.deepEqual(report.progressOnly, ['agy']);
  assert.deepEqual(report.missing, []);
});
test('the machine distinguishes an unreachable service from an offline client', () => {
  assert.ok(runtimeErrorCodes.some((code) => String(code) === 'runtime_unreachable'));
});

test('generation two distinguishes status settlement from Codex completion records', () => {
  const data = capabilities();
  const report = assess(data);
  assert.deepEqual([report.missing, report.kinds], [[], { claude: [], codex: [], agy: [] }]);
  assert.deepEqual(report.progressOnly, []);
  for (const kind of ['claude', 'agy'] as const) {
    const other = kind === 'claude' ? 'agy' : 'claude';
    for (const [field, value] of [
      ['cancel', data.integrations[other].cancel],
      ['cancel', false],
      ['complete', 'task_complete'],
      ['final', 'source_id'],
      ['complete_paused', 'pending'],
    ] as const) {
      const changed = capabilities();
      Object.assign(changed.integrations[kind], { [field]: value });
      assert.notDeepEqual(assess(changed).kinds[kind], [], kind + ' ' + field);
    }
  }
  data.integrations.codex.complete = 'status';
  assert.deepEqual(assess(data).kinds.codex, ['complete']);
});
test('a legacy progress declaration without a readiness field still identifies progress mode', () => {
  const data = capabilities();
  Object.assign(data.integrations.agy, progress);
  Reflect.deleteProperty(data.integrations.agy, 'ready');
  const report = assess(data);
  assert.deepEqual(report.progressOnly, ['agy']);
  assert.deepEqual(report.kinds.agy, []);
});
test('the declarations of continuation reach the runtime without gating admission', () => {
  const data = capabilities();
  const report = assess(data);
  const info = report.info as typeof data;
  for (const kind of ['claude', 'agy'] as const) {
    const item = info.integrations[kind];
    assert.equal(item.continuation, 'turn.started.continues_turn_id');
    assert.equal(item.background, 'turn.ended.background_pending');
    assert.deepEqual(item.end_reasons, ['completed', 'cancelled', 'unconfirmed']);
    for (const key of ['continuation', 'background', 'end_reasons']) Reflect.deleteProperty(item, key);
  }
  assert.ok(!('continuation' in info.integrations.codex));
  const without = assess(data);
  assert.deepEqual([without.missing, without.kinds], [[], { claude: [], codex: [], agy: [] }]);
});
