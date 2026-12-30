import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bridgeServer, freePort, until } from '../testing/fixtures.ts';
import { Store } from './storage.ts';
import { OwnerLogins } from '../feishu/owner-login.ts';
import { normalizeApp } from '../feishu/platform.ts';
import type { ConsoleState } from './console-state.ts';

test('only the console or access key can check permissions and manage flows, and HTTP never exposes credentials', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'app-authorization-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = new Store(path.join(home, 'state'));
  const app = normalizeApp({
    name: '测试',
    appId: 'cli_example',
    appSecret: 'private-secret',
    allowedUsers: ['ou_owner'],
  });
  store.data.apps.push(app);
  store.save();
  const preload = path.join(home, 'fake.mjs');
  fs.writeFileSync(
    preload,
    `
    let attempts = 0;
    globalThis.fetch = async (url) => {
      if (url.endsWith('/tenant_access_token/internal'))
        return Response.json({ code: 0, tenant_access_token: 'private-tenant' });
      if (url.endsWith('/scopes')) return Response.json({ code: 0, data: { scopes: [] } });
      if (url.endsWith('/device_authorization'))
        return Response.json({
          device_code: 'private-device',
          verification_uri_complete: 'https://accounts.feishu.cn/confirm?user_code=test',
          expires_in: 600,
          interval: ++attempts === 1 ? 60 : 0.01,
        });
      if (url.endsWith('/oauth/token'))
        return Response.json({
          code: 0,
          access_token: 'private-access',
          refresh_token: 'private-refresh',
          scope: 'offline_access',
          expires_in: 7200,
          refresh_token_expires_in: 604800,
        });
      if (url.endsWith('/user_info'))
        return Response.json({ code: 0, data: { name: '示例用户', open_id: 'ou_owner' } });
      if (url.endsWith('/revoke')) return new Response(null);
      throw Error('private-secret private-access private-refresh');
    };
  `,
  );
  const port = await freePort();
  const server = await bridgeServer(store.dir, port, { HOME: home, NODE_OPTIONS: '--import=' + preload });
  t.after(() => server.stop());
  const key = fs.readFileSync(path.join(store.dir, 'access-key'), 'utf8').trim();
  const base = 'http://localhost:' + port + '/api/';
  const response = await fetch(base + 'login', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + key },
    body: JSON.stringify({ key }),
  });
  const cookie = response.headers.get('set-cookie')!.split(';')[0];
  const request = async (route: string, body?: object, status = 200) => {
    const res = await fetch(base + route, {
      method: body ? 'POST' : 'GET',
      headers: {
        'content-type': 'application/json',
        ...(route === 'state' ? { cookie } : { authorization: 'Bearer ' + (status === 401 ? 'invalid' : key) }),
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    assert.doesNotMatch(text, /private-(secret|device|access|refresh|tenant)/);
    assert.equal(res.status, status, text);
    return JSON.parse(text);
  };
  const id = app.id;
  for (const route of [
    'permissions',
    'permissions/add',
    'permissions/cancel',
    'owner-login/start',
    'owner-login/cancel',
    'owner-login/remove',
  ])
    await request('apps/' + route, { id }, 401);
  assert.equal((await request('apps/permissions', { id })).groups.length, 2);
  await request('apps/permissions/add', { id, key: 'wrong' }, 400);
  await request('apps/permissions/cancel', { id }, 400);
  const flow = await request('apps/owner-login/start', { id });
  const state = await until(async () => {
    const state: ConsoleState = await request('state');
    return state.ownerLoginFlow?.status === 'pending' && state;
  }, 'device link');
  assert.ok(state);
  assert.equal(state.ownerLoginFlow!.id, flow.id);
  assert.equal((await request('apps/owner-login/cancel', { id: flow.id })).status, 'cancelled');
  await request('apps/owner-login/start', { id });
  const login = await until(async () => {
    const state: ConsoleState = await request('state');
    return state.apps[0].ownerLogin;
  }, 'authorization summary');
  assert.equal(login!.name, '示例用户');
  assert.equal(login!.valid, false);
  assert.deepEqual(await request('apps/owner-login/remove', { id }), { ok: true });
  assert.equal((await request('state')).apps[0].ownerLogin, undefined);
});

test('a renewal that is on its way when the control plane is told to stop is saved for the next start', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'app-authorization-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = new Store(path.join(home, 'state'));
  const app = normalizeApp({
    name: '测试',
    appId: 'cli_example',
    appSecret: 'private-secret',
    allowedUsers: ['ou_owner'],
  });
  store.data.apps.push(app);
  store.save();
  // The fake answers a renewal only once the control plane was told to stop, and gives up when the request is aborted, as fetch does.
  const renewing = path.join(home, 'renewing');
  const preload = path.join(home, 'fake.mjs');
  fs.writeFileSync(
    preload,
    `
    import fs from 'node:fs';
    const tokens = (n, seconds) =>
      Response.json({
        code: 0,
        access_token: 'private-access-' + n,
        refresh_token: 'private-refresh-' + n,
        scope:
          'im:message im:message.send_as_user im:message.group_msg:get_as_user im:message.p2p_msg:get_as_user ' +
          'im:chat.members:read offline_access',
        expires_in: seconds,
        refresh_token_expires_in: 604800,
      });
    globalThis.fetch = async (url, init) => {
      if (url.endsWith('/tenant_access_token/internal'))
        return Response.json({ code: 0, tenant_access_token: 'private-tenant' });
      if (url.endsWith('/scopes')) return Response.json({ code: 0, data: { scopes: [] } });
      if (url.endsWith('/device_authorization'))
        return Response.json({
          device_code: 'private-device',
          verification_uri_complete: 'https://accounts.feishu.cn/confirm?user_code=test',
          expires_in: 600,
          interval: 0.01,
        });
      if (url.endsWith('/user_info'))
        return Response.json({ code: 0, data: { name: '示例用户', open_id: 'ou_owner' } });
      if (!url.endsWith('/oauth/token')) throw Error('unexpected request');
      if (init.body.get('grant_type') !== 'refresh_token') return tokens(1, 60);
      return new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(Error('aborted')));
        process.once('SIGTERM', () => setImmediate(() => resolve(tokens(2, 7200))));
        fs.writeFileSync(${JSON.stringify(renewing)}, '');
      });
    };
  `,
  );
  const env = { HOME: home, NODE_OPTIONS: '--import=' + preload };
  const port = await freePort();
  const first = await bridgeServer(store.dir, port, env);
  t.after(() => first.stop());
  const key = fs.readFileSync(path.join(store.dir, 'access-key'), 'utf8').trim();
  const request = async (route: string, body?: object) => {
    const res = await fetch('http://localhost:' + port + '/api/' + route, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 200);
    return res.json();
  };
  await request('apps/owner-login/start', { id: app.id });
  const logins = () =>
    new OwnerLogins(new Store(store.dir).feishu, async () => {
      throw Error('no network');
    });
  await until(() => fs.existsSync(path.join(store.dir, 'owner-logins.json')), 'the login');
  await first.stop();
  // The access token is about to expire, so the control plane renews it as soon as it starts.
  const second = await bridgeServer(store.dir, port, env);
  t.after(() => second.stop());
  await until(() => fs.existsSync(renewing), 'the renewal');
  await second.stop();
  assert.equal(await logins().accessToken(app.id), 'private-access-2');
});
