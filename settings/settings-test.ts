import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Definition } from './definitions.ts';
import { Settings } from './settings.ts';

const choices = [
  { value: 'on', label: '打开' },
  { value: 'off', label: '关闭' },
];
const sending: Definition<'sending'> = {
  key: 'sending',
  name: '发送',
  about: '关闭后不发送。',
  values: choices,
  default: 'on',
};
const marking: Definition<'marking'> = { ...sending, key: 'marking', name: '标记', about: '关闭后不标记。' };
// A setting of a program outside norn, which knows a third value.
const syncing = {
  key: 'syncing',
  name: '同步日历',
  about: '关闭后不同步；试运行只写日志。',
  values: [
    { value: 'off', label: '关闭' },
    { value: 'dry-run', label: '试运行' },
    { value: 'on', label: '打开' },
  ],
  default: 'off',
};

// The settings of a release that declares own, on a state directory that stays from one release to the next.
function fixture(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'norn-settings-'));
  const opened: { close(): void }[] = [];
  const log: string[] = [];
  let clock = 1000;
  t.after(() => {
    for (const settings of opened) settings.close();
    fs.rmSync(dir, { recursive: true });
  });
  return {
    log,
    at: (ms: number) => void (clock = ms),
    start<K extends string>(own: readonly Definition<K>[]) {
      const settings = new Settings(path.join(dir, 'tasks.db'), {
        own,
        now: () => clock,
        log: (line) => void log.push(line),
      });
      opened.push(settings);
      return settings;
    },
  };
}
const valuesOf = (settings: Settings<string>) =>
  Object.fromEntries(settings.list().map(({ key, value }) => [key, value]));

test('a setting has its default until it is changed, the next read sees the change, and a restart keeps it', (t) => {
  const f = fixture(t);
  const settings = f.start([sending, marking]);
  assert.deepEqual(settings.list(), [
    { ...sending, value: 'on', source: 'norn' },
    { ...marking, value: 'on', source: 'norn' },
  ]);
  assert.equal(settings.isOn('sending'), true);
  f.at(2000);
  const { setting, previous } = settings.set('sending', 'off', '管理台');
  assert.equal(previous, 'on');
  assert.deepEqual(setting, { ...sending, value: 'off', source: 'norn', changed: { at: 2000, by: '管理台' } });
  assert.equal(settings.isOn('sending'), false);
  assert.equal(settings.isOn('marking'), true);
  const later = f.start([sending, marking]);
  assert.equal(later.isOn('sending'), false);
  assert.deepEqual(later.list()[0], setting);
});

test('only what was changed is kept: another default of a later release counts for the rest', (t) => {
  const f = fixture(t);
  const before = f.start([sending, marking]);
  before.set('sending', 'off', '管理台');
  before.set('sending', 'on', '管理台');
  // This one is as it was, so nobody changed it.
  before.set('marking', 'on', '管理台');
  const later = f.start([
    { ...sending, default: 'off' },
    { ...marking, default: 'off' },
  ]);
  assert.deepEqual(valuesOf(later), { sending: 'on', marking: 'off' });
  assert.equal(later.list()[1].changed, undefined);
});

test('a kept value has no effect while its setting is not declared or does not allow it, and counts again afterwards', (t) => {
  const f = fixture(t);
  f.start([sending]).set('sending', 'off', '管理台');
  const without = f.start([marking]);
  assert.deepEqual(valuesOf(without), { marking: 'on' });
  assert.throws(() => without.set('sending', 'on', '管理台'), /没有「sending」这项设置.*marking/);
  const other = f.start([{ ...sending, values: [choices[0], { value: 'half', label: '一半' }] }]);
  assert.deepEqual(other.list()[0].value, 'on');
  assert.equal(other.list()[0].changed, undefined);
  assert.equal(f.start([sending]).isOn('sending'), false);
});

test('a change names a declared setting and one of its values, else nothing changes', (t) => {
  const f = fixture(t);
  const settings = f.start([sending]);
  for (const key of ['other', 'constructor', '', undefined, 7, { key: 'sending' }])
    assert.throws(() => settings.set(key, 'off', '管理台'), /这项设置.*sending/);
  for (const value of ['OFF', 'dry-run', '', undefined, false, ['off']])
    assert.throws(() => settings.set('sending', value, '管理台'), /只能是 on（打开）、off（关闭）/);
  assert.deepEqual(settings.list(), [{ ...sending, value: 'on', source: 'norn' }]);
  assert.deepEqual(f.log, []);
});

test('every change is logged once, with what changed from what to what and by whom', (t) => {
  const f = fixture(t);
  const settings = f.start([sending]);
  settings.set('sending', 'off', '管理台');
  settings.set('sending', 'off', '访问密钥');
  assert.equal(f.log.length, 1);
  for (const said of ['发送', 'sending', '打开', '关闭', '管理台']) assert.ok(f.log[0].includes(said), said);
  assert.equal(settings.list()[0].changed!.by, '管理台');
});

test('a program outside norn defines its settings, reads them and keeps their values when it defines them again', (t) => {
  const f = fixture(t);
  const settings = f.start([sending]);
  const defined = settings.define({ source: 'calendar', settings: [syncing] });
  assert.deepEqual(defined, [{ ...syncing, value: 'off', source: 'calendar' }]);
  assert.deepEqual(
    settings.list().map(({ key }) => key),
    ['sending', 'syncing'],
  );
  settings.set('syncing', 'on', '访问密钥');
  const renamed = { ...syncing, name: '同步日程' };
  const [again] = f.start([sending]).define({ source: 'calendar', settings: [renamed] });
  assert.deepEqual(again, { ...renamed, value: 'on', source: 'calendar', changed: { at: 1000, by: '访问密钥' } });
});

test('a definition replaces the one before: values that it does not allow or whose key is gone do not come back', (t) => {
  const f = fixture(t);
  const settings = f.start([sending]);
  const reminding = { ...syncing, key: 'reminding', name: '提醒' };
  settings.define({ source: 'calendar', settings: [syncing, reminding] });
  settings.set('syncing', 'dry-run', '访问密钥');
  settings.set('reminding', 'on', '访问密钥');
  f.log.length = 0;
  const [narrowed] = settings.define({
    source: 'calendar',
    settings: [{ ...syncing, values: syncing.values.filter(({ value }) => value !== 'dry-run') }],
  });
  assert.equal(narrowed.value, 'off');
  assert.equal(narrowed.changed, undefined);
  assert.ok(f.log.some((line) => /同步日历.*试运行.*关闭.*calendar/.test(line)));
  settings.define({ source: 'calendar', settings: [syncing, reminding] });
  assert.deepEqual(valuesOf(settings), { sending: 'on', reminding: 'off', syncing: 'off' });
  assert.deepEqual(settings.define({ source: 'calendar', settings: [] }), []);
  assert.deepEqual(valuesOf(settings), { sending: 'on' });
});

test('a definition takes effect as a whole or not at all', (t) => {
  const f = fixture(t);
  const settings = f.start([sending]);
  settings.define({ source: 'calendar', settings: [syncing] });
  settings.define({ source: 'mail', settings: [{ ...syncing, key: 'fetching' }] });
  settings.set('syncing', 'on', '访问密钥');
  const before = settings.list();
  const good = { ...syncing, key: 'good' };
  const { default: _default, ...withoutDefault } = syncing;
  const bad: Record<string, unknown> = {
    'a key of norn': [good, { ...syncing, key: 'sending' }],
    'a key of another source': [good, { ...syncing, key: 'fetching' }],
    'the same key twice': [good, good],
    'a key in capitals': [good, { ...syncing, key: 'Syncing' }],
    'a key with a space': [good, { ...syncing, key: 'sync ing' }],
    'a key like an option of a command': [good, { ...syncing, key: '--json' }],
    'one value': [good, { ...syncing, values: [syncing.values[0]] }],
    'the same value twice': [good, { ...syncing, values: [syncing.values[0], syncing.values[0]] }],
    'a value with a space': [good, { ...syncing, values: [...syncing.values, { value: 'a b', label: '甲' }] }],
    'a value without a label': [good, { ...syncing, values: [...syncing.values, { value: 'a' }] }],
    'a default that is no value': [good, { ...syncing, default: 'half' }],
    'no default': [good, withoutDefault],
    'no name': [good, { ...syncing, name: ' ' }],
    'no description': [good, { ...syncing, about: undefined }],
    'something that is no setting': [good, 'syncing'],
    'no list': { syncing },
  };
  for (const [name, list] of Object.entries(bad)) {
    assert.throws(() => settings.define({ source: 'calendar', settings: list }), Error, name);
    assert.deepEqual(settings.list(), before, name);
  }
  for (const source of ['norn', 'Norn', ' norn', '', undefined, 7])
    assert.throws(() => settings.define({ source, settings: [good] }), Error, String(source));
  assert.deepEqual(settings.list(), before);
});

test('a setting that a later release declares wins over the one of a program, whose value does not count for it', (t) => {
  const f = fixture(t);
  const before = f.start([sending]);
  const theirs = { ...syncing, key: 'marking' };
  before.define({ source: 'calendar', settings: [theirs, syncing] });
  before.set('marking', 'off', '访问密钥');
  before.set('marking', 'on', '访问密钥');
  const later = f.start([sending, { ...marking, default: 'off' }]);
  assert.equal(later.isOn('marking'), false);
  assert.deepEqual(
    later.list().map(({ key, source }) => [key, source]),
    [
      ['sending', 'norn'],
      ['marking', 'norn'],
      ['syncing', 'calendar'],
    ],
  );
  later.set('marking', 'on', '管理台');
  assert.equal(later.isOn('marking'), true);
  assert.throws(() => later.define({ source: 'calendar', settings: [theirs] }), /marking/);
});
