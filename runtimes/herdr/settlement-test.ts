import test from 'node:test';
import assert from 'node:assert/strict';
import { assess } from './preflight.ts';
import { capabilities } from './fake-herdr-events.ts';
import { runtimeErrorCodes } from '../../machines/agent-runtime.ts';
test('interactive status settlement and progress-only declarations coexist', () => {
  const report = assess('m', 'default', capabilities());
  assert.deepEqual(report.kinds.claude, []);
  assert.deepEqual(report.progressOnly, ['agy']);
  assert.equal(report.status, 'ready');
});
test('the machine distinguishes an unreachable service from an offline client', () => {
  assert.ok(runtimeErrorCodes.some((code) => String(code) === 'runtime_unreachable'));
});
