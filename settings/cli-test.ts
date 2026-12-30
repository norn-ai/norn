import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '../machines/client.ts';
import type { ControlApi, Peer } from '../machines/link.ts';
import { fakeCaller } from '../testing/fake-runtime.ts';
import { main } from './command.ts';

const syncing = {
  key: 'syncing',
  name: '同步日历',
  about: '关闭后不同步。',
  values: [
    { value: 'on', label: '打开' },
    { value: 'off', label: '关闭' },
  ],
  default: 'off',
  value: 'on',
  source: 'calendar',
  changed: { at: Date.parse('2026-11-06T08:00:00Z'), by: '管理台' },
};

// norn setting on a machine whose client answers with answer.
async function fixture(t: test.TestContext, answer: object) {
  const dir = mkdtempSync(join(tmpdir(), 'setting-cli-')),
    socket = join(dir, 'client.sock');
  const calls: { method: string; params: unknown }[] = [];
  const peer = {
    call: async (method: string, params: unknown) => {
      calls.push({ method, params });
      return answer;
    },
  } as unknown as Peer<ControlApi>;
  const client = await serve(socket, () => peer, fakeCaller);
  t.after(() => {
    client.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const run = async (...args: string[]) => {
    let out = '',
      err = '';
    const code = await main([...args, '--agent', 'a1'], {
      env: { BRIDGE_CLIENT_SOCKET: socket },
      stdout: { write: (s) => (out += s) },
      stderr: { write: (s) => (err += s) },
    });
    return { code, out, err };
  };
  return { calls, run };
}

test('the list shows each setting with its value, what it does, the values to choose from and who changed it', async (t) => {
  const { calls, run } = await fixture(t, { settings: [syncing] });
  const { code, out } = await run('list');
  assert.equal(code, 0);
  assert.deepEqual(calls, [{ method: 'settings', params: { op: 'list', body: {}, caller: { agent: 'a1' } } }]);
  for (const part of ['syncing', '同步日历', '关闭后不同步。', 'on（打开）', 'off（关闭）', '管理台'])
    assert.ok(out.includes(part), part);
  assert.deepEqual(JSON.parse((await run('list', '--json')).out), { settings: [syncing] });
});

test('a change says the old and the new value, and says so when nothing changed', async (t) => {
  const { calls, run } = await fixture(t, { setting: syncing, previous: 'off' });
  const { code, out } = await run('set', 'syncing', 'on');
  assert.equal(code, 0);
  assert.deepEqual(calls[0].params, { op: 'set', body: { key: 'syncing', value: 'on' }, caller: { agent: 'a1' } });
  assert.match(out, /同步日历.*关闭.*打开/);
  const same = await fixture(t, { setting: syncing, previous: 'on' });
  assert.match((await same.run('set', 'syncing', 'on')).out, /没有改动/);
});

test('a wrong command line shows the usage and asks nothing', async (t) => {
  const { calls, run } = await fixture(t, {});
  for (const args of [
    [],
    ['set'],
    ['set', 'syncing'],
    ['set', 'syncing', 'on', 'off'],
    ['list', 'syncing'],
    ['change', 'syncing', 'on'],
    ['set', 'syncing', '--to', 'on'],
  ]) {
    const { code, err } = await run(...args);
    assert.equal(code, 2, args.join(' '));
    assert.match(err, /norn setting set/);
  }
  assert.deepEqual(calls, []);
  assert.match((await run('--help')).out, /norn setting list/);
});
