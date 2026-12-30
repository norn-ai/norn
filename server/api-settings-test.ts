import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bridgeServer, freePort, removeDir } from '../testing/fixtures.ts';

// The settings of a program outside norn, which reads and defines them over HTTP.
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

// A real control plane on a state directory that stays over a restart, asked with the access key or as the console.
async function fixture(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'norn-api-settings-'));
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  let server = await bridgeServer(dir, port);
  t.after(async () => {
    await server.stop();
    removeDir(dir);
  });
  const key = fs.readFileSync(path.join(dir, 'access-key'), 'utf8').trim();
  const login = await fetch(`${origin}/api/login`, {
    method: 'POST',
    headers: { origin },
    body: JSON.stringify({ key }),
  });
  const headers = {
    key: { authorization: `Bearer ${key}` },
    console: { origin, cookie: login.headers.get('set-cookie')!.split(';')[0] },
    nobody: { origin },
  };
  return {
    async ask(as: keyof typeof headers, where: string, body?: object) {
      const answer = await fetch(`${origin}/api/settings${where}`, {
        method: body ? 'POST' : 'GET',
        headers: headers[as],
        ...(body && { body: JSON.stringify(body) }),
      });
      return { status: answer.status, body: (await answer.json()) as any };
    },
    async restart() {
      await server.stop();
      server = await bridgeServer(dir, port);
    },
  };
}

test('settings are read and changed with the access key and in the console, defined with the access key only, and stay over a restart', async (t) => {
  const f = await fixture(t);
  const theirs = async () => {
    const { body } = await f.ask('key', '');
    return body.settings.filter((x: { source: string }) => x.source === 'calendar');
  };
  const request = { source: 'calendar', settings: [syncing] };
  assert.equal((await f.ask('nobody', '')).status, 401);
  assert.equal((await f.ask('nobody', '/set', { key: 'syncing', value: 'on' })).status, 401);
  assert.equal((await f.ask('nobody', '/define', request)).status, 401);
  assert.equal((await f.ask('console', '/define', request)).status, 401);
  assert.deepEqual(await theirs(), []);

  const listed = { ...syncing, value: 'off', source: 'calendar' };
  assert.deepEqual(await f.ask('key', '/define', request), { status: 200, body: { settings: [listed] } });
  assert.deepEqual(await theirs(), [listed]);
  assert.deepEqual((await f.ask('console', '')).body, (await f.ask('key', '')).body);

  const byKey = (await f.ask('key', '/set', { key: 'syncing', value: 'dry-run' })).body.setting;
  assert.deepEqual([byKey.value, byKey.changed.by], ['dry-run', '访问密钥']);
  const byConsole = await f.ask('console', '/set', { key: 'syncing', value: 'on' });
  assert.equal(byConsole.status, 200);
  const { changed, ...rest } = byConsole.body.setting;
  assert.deepEqual(rest, { ...listed, value: 'on' });
  assert.equal(changed.by, '管理台');
  assert.ok(Math.abs(Date.now() - changed.at) < 60000);

  const refused = await f.ask('key', '/set', { key: 'syncing', value: 'half' });
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /off（关闭）、dry-run（试运行）、on（打开）/);
  assert.equal((await f.ask('key', '/set', { key: 'other', value: 'on' })).status, 400);
  assert.equal((await f.ask('key', '/define', { source: 'norn', settings: [syncing] })).status, 400);
  assert.equal((await f.ask('key', '/define', { source: 'mail', settings: [syncing] })).status, 400);
  assert.equal((await f.ask('key', '/other', {})).status, 404);

  await f.restart();
  assert.deepEqual(await theirs(), [byConsole.body.setting]);
});
