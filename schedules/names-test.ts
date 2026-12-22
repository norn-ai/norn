import test from 'node:test';
import { checkName, named, scheduleName } from './names.ts';
import { assert } from '../testing/fixtures.ts';

test('a schedule is called by its name; one without a name, as those made before names or through the console, by the first line of its task that is not blank, cut to 20 characters', () => {
  assert.equal(scheduleName({ name: '每日站会提醒', task: '提醒大家 10 点开站会' }), '每日站会提醒');
  assert.equal(scheduleName({ task: '总结昨天的提交\n按仓库分组' }), '总结昨天的提交');
  assert.equal(scheduleName({ task: '\n  \n  看一下告警群  \n第二行' }), '看一下告警群');
  assert.equal(scheduleName({ task: '长'.repeat(20) }), '长'.repeat(20));
  assert.equal(scheduleName({ task: '长'.repeat(21) }), '长'.repeat(19) + '…');
  // An empty name is no name.
  assert.equal(scheduleName({ name: '', task: '总结' }), '总结');
});

test('a name is one line of at most 20 characters once trimmed; an empty, longer or multi-line name is refused with what to change', () => {
  assert.equal(checkName('  每日站会提醒 '), '每日站会提醒');
  assert.equal(checkName('长'.repeat(20)), '长'.repeat(20));
  for (const [name, error] of [
    [undefined, /名称不能为空/],
    ['', /名称不能为空/],
    ['   ', /名称不能为空/],
    [3, /名称不能为空/],
    ['长'.repeat(21), /名称最多 20 个字，现在有 21 个字/],
    ['站会\n提醒', /名称只能写一行/],
  ] satisfies [unknown, RegExp][])
    assert.throws(() => checkName(name), error, String(name));
});

test("an agent's words name a schedule by its name and the first characters of its id, which norn schedule takes", () => {
  const id = 'a1b2c3d4-0000-4000-8000-000000000000';
  assert.equal(named({ id, name: '每日站会提醒', task: '提醒' }), '「每日站会提醒」（a1b2c3d4）');
  assert.equal(named({ id, task: '总结昨天的提交\n第二行' }), '「总结昨天的提交」（a1b2c3d4）');
});
