import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import type { RegisterAppOptions, RegisterAppResult } from '@larksuite/channel';
import { atOnce, fakeChannel, platformFixture, registered } from '../testing/fixtures.ts';
import { Store } from '../server/storage.ts';
import { isRecord } from '../store/core.ts';
import { OwnerLogins } from './owner-login.ts';
import { botScopes } from './permissions.ts';
import { normalizeApp } from './platform.ts';

const owner = [
  'im:message',
  'im:message.send_as_user',
  'im:message.group_msg:get_as_user',
  'im:message.p2p_msg:get_as_user',
  'im:chat.members:read',
  'offline_access',
];
const scopes = (names: string[], scope_type = 'user') =>
  names.map((scope_name) => ({ scope_name, scope_type, grant_status: 1 }));
const tokens = (n: number) => ({
  code: 0,
  access_token: 'private-access-' + n,
  refresh_token: 'private-refresh-' + n,
  expires_in: 7200,
  refresh_token_expires_in: 604800,
  scope: owner.join(' '),
});
const secrets = /private-(access|refresh|device|secret|tenant|rotated)/;
const leaked = 'private-secret private-access-1 private-refresh-1 private-device private-tenant';
const day = 86400000;

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: day });
  const sdk = Promise.withResolvers<RegisterAppResult>();
  // The channels whose connection stands. Several can have the same secret, one after the other or at once.
  const standing = new Set<{ secret: string }>();
  const fake = {
    granted: scopes(owner),
    failCheck: false,
    refuseRevoke: false,
    revoked: [] as string[],
    openId: 'ou_owner',
    name: '示例用户',
    poll: [] as string[],
    confirmUrl: 'https://open.feishu.cn/confirm?user_code=test',
    initial: tokens(1),
    renew: async (): Promise<unknown> => tokens(2),
    requests: [] as Request[],
    options: undefined as RegisterAppOptions | undefined,
    connections: [] as string[],
    refreshes: [] as string[],
    used: new Set<string>(),
    codes: [] as string[],
    checks: [] as string[],
    connect: async () => {},
    // The secrets of the connections that stand.
    get connected() {
      return [...standing].map((channel) => channel.secret);
    },
    info: async () => ({ code: 0, bot: { open_id: 'ou_bot' }, data: { items: registered } }),
  };
  const answer = async (r: Request) => {
    fake.requests.push(r);
    const { pathname } = new URL(r.url);
    if (pathname.endsWith('/tenant_access_token/internal')) {
      fake.checks.push(((await r.json()) as { app_secret: string }).app_secret);
      return Response.json({ code: 0, tenant_access_token: 'private-tenant' });
    }
    if (pathname.endsWith('/application/v6/scopes')) {
      if (fake.failCheck) return Response.json({ code: 123, msg: leaked });
      return Response.json({ code: 0, data: { scopes: fake.granted } });
    }
    if (pathname.endsWith('/oauth/v1/revoke')) {
      fake.revoked.push(String((await r.formData()).get('token')));
      return fake.refuseRevoke
        ? Response.json({ error: leaked }, { status: 400 })
        : new Response(null, { status: 200 });
    }
    if (pathname.endsWith('/device_authorization')) {
      fake.codes.push((await r.formData()).get('scope') as string);
      return Response.json({
        device_code: 'private-device',
        verification_uri_complete: 'https://accounts.feishu.cn/confirm?user_code=test',
        expires_in: 600,
        interval: 5,
      });
    }
    if (pathname.endsWith('/authen/v2/oauth/token')) {
      const data = await r.formData();
      if (data.get('grant_type') === 'refresh_token') {
        const token = String(data.get('refresh_token'));
        fake.refreshes.push(token);
        // Feishu exchanges a refresh token once.
        if (fake.used.has(token)) return Response.json({ code: 20073, error: 'invalid_grant' }, { status: 400 });
        const renewed = await fake.renew();
        if (isRecord(renewed) && renewed.access_token) fake.used.add(token);
        return Response.json(renewed);
      }
      assert.equal(data.get('device_code'), 'private-device');
      assert.equal(data.get('grant_type'), 'urn:ietf:params:oauth:grant-type:device_code');
      const error = fake.poll.shift();
      return error ? Response.json({ error, error_description: leaked }, { status: 400 }) : Response.json(fake.initial);
    }
    if (pathname.endsWith('/authen/v1/user_info'))
      return Response.json({ code: 0, data: { open_id: fake.openId, name: fake.name } });
    throw Error('unexpected request');
  };
  // Like the real fetch, it gives up as soon as its signal aborts.
  const fetch: typeof globalThis.fetch = (url, init) => {
    const r = new Request(url, init);
    const aborted = new Promise<never>((_, reject) =>
      init!.signal!.addEventListener('abort', () => reject(Error('aborted')), { once: true }),
    );
    return Promise.race([answer(r), aborted]);
  };
  const f = platformFixture({
    fetch,
    register: async (o) => {
      fake.options = o;
      o.onQRCodeReady({ url: fake.confirmUrl, expireIn: 3600 });
      return sdk.promise;
    },
    channelFactory: (o) => {
      const secret = o.appSecret!;
      const channel = { secret };
      return fakeChannel({
        on() {},
        onRawEvent() {},
        disconnect: async () => {
          standing.delete(channel);
        },
        connect: async () => {
          fake.connections.push(secret);
          await fake.connect();
          standing.add(channel);
        },
        getConnectionStatus: () => (standing.has(channel) ? { state: 'connected' } : undefined),
        rawClient: { request: async () => fake.info() },
      });
    },
  });
  const a = normalizeApp({
    name: '测试',
    appId: 'cli_example',
    appSecret: 'private-secret',
    allowedUsers: ['ou_owner'],
  });
  f.store.data.apps.push(a);
  f.store.save();
  const { permissions, ownerLogins: logins } = f.platforms;
  const file = path.join(f.dir, 'owner-logins.json');
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await setImmediate();
  };
  const begin = async () => {
    const flow = logins.start(a);
    assert.equal(flow.status, 'starting');
    assert.equal(flow.appId, a.id);
    await setImmediate();
    assert.equal(logins.status()?.status, 'pending');
    return flow;
  };
  const login = async () => {
    await begin();
    await tick(5000);
    await logins.current!.done;
    assert.equal(logins.status()?.status, 'completed');
  };
  // The logins as a control plane finds them that starts after this one crashed.
  const crash = () => {
    const next = new OwnerLogins(new Store(f.dir).feishu, fetch);
    t.after(() => next.stop());
    return next;
  };
  const restart = async () => {
    await logins.stop();
    return crash();
  };
  // Every file of the state directory that holds a login.
  const credentialFiles = () =>
    fs
      .readdirSync(f.dir)
      .filter((name) => name.startsWith('owner-logins'))
      .map((name) => path.join(f.dir, name));
  // Makes replacing a file fail until the returned function is called, as on a full or read-only disk.
  const failReplacing = (broken: string) => {
    const { renameSync } = fs;
    const mocked = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
      // Whatever goes wrong with the credentials file, its error is not passed on.
      if (to === broken) throw Error(broken === file ? leaked : 'EIO: i/o error, rename');
      renameSync(from, to);
    });
    return () => mocked.mock.restore();
  };
  t.after(async () => {
    permissions.stop();
    logins.stop();
    await f.platforms.stop(a.id);
    assert.doesNotMatch(
      JSON.stringify([permissions.status(), logins.status(), f.platforms.status(a), f.store.data.logs]),
      secrets,
    );
    assert.doesNotMatch(fs.readFileSync(f.store.file, 'utf8'), /private-(access|refresh|device|tenant)/);
    f.close();
  });
  return {
    ...f,
    fake,
    sdk,
    a,
    permissions,
    logins,
    file,
    tick,
    begin,
    login,
    crash,
    restart,
    credentialFiles,
    failReplacing,
  };
}

test('checks the identity, grant status and documented substitutes for each capability', async (t) => {
  const { fake, a, permissions } = fixture(t);
  fake.granted = [
    ...scopes(
      [
        'im:message',
        'im:message.p2p_msg',
        'im:chat',
        'im:resource:upload',
        'im:message.group_msg.include_bot:read',
        'application:bot.basic_info:read',
        'application:app_slash_command:write',
        'application:app_slash_command:read',
      ],
      'tenant',
    ),
    ...scopes([...owner.slice(1), 'im:chat:readonly'].filter((s) => s !== 'im:chat.members:read')),
    { scope_name: 'im:message', scope_type: 'user', grant_status: 0 },
  ];
  const result = await permissions.check(a);
  assert.equal(result.checkedAt, Date.now());
  assert.deepEqual(result.groups, [
    { key: 'bot', name: '收发消息', missing: [], granted: true },
    { key: 'owner', name: '以你的身份发送', missing: [{ scope: 'im:message', identity: 'user' }], granted: false },
  ]);
  assert.equal(fake.requests[1].headers.get('authorization'), 'Bearer private-tenant');
});

test('an app is not reported as ready on the strength of scopes that Feishu does not document for every call it makes', async (t) => {
  const { fake, a, permissions } = fixture(t);
  // What a bot asks for when it is created, except for one permission, which the app has something similar to instead.
  const missingWith = async (without: string, instead: string[]) => {
    fake.granted = scopes([...botScopes().filter((s) => s !== without), ...instead], 'tenant');
    return (await permissions.check(a)).groups[0].missing.map((m) => m.scope);
  };
  for (const [scope, instead] of [
    // These read a chat and who may speak in it, but not the members of a group.
    ['im:chat:readonly', ['im:chat.moderation:read', 'im:chat:read']],
    // This lists messages and downloads files, but does not read a single message.
    ['im:message:readonly', ['im:message.history:readonly']],
    // Nothing says that these older scopes cover the messages that show the progress of a turn.
    ['im:message:send_as_bot', ['im:message:send', 'im:message:update']],
    // The documentation of the event names one scope alone for the messages of other bots.
    ['im:message.group_msg.include_bot:read', ['im:message.group_msg', 'im:message.group_bot_msg:readonly']],
    ['im:message.group_msg.include_bot:read', ['im:message.group_msg:readonly', 'im:message.group_bot_msg:readonly']],
  ] as const)
    assert.deepEqual(await missingWith(scope, [...instead]), [scope], instead.join(' + '));
  for (const [scope, instead] of [
    ['im:chat:readonly', 'im:chat'],
    ['im:message.p2p_msg:readonly', 'im:message.p2p_msg'],
    ['im:message.group_at_msg:readonly', 'im:message.group_msg'],
    ['im:message:readonly', 'im:message'],
    ['im:message:send_as_bot', 'im:message'],
    ['im:message.reactions:write_only', 'im:message'],
    ['im:resource', 'im:resource:upload'],
  ])
    assert.deepEqual(await missingWith(scope, [instead]), [], instead);
});

for (const status of ['granted', 'submitted', 'denied', 'expired', 'cancelled', 'error']) {
  test('permission grant: ' + status, async (t) => {
    const { fake, a, permissions, sdk, store, platforms, dir } = fixture(t);
    await platforms.setEnabled(a, true);
    fake.granted = scopes(owner.slice(1));
    const flow = permissions.start(a, 'owner');
    assert.equal(flow.status, 'starting');
    await setImmediate();
    assert.equal(permissions.status()?.status, 'pending');
    assert.equal(permissions.status()?.expiresAt, Date.now() + 3600000);
    assert.equal(fake.options!.appId, a.appId);
    assert.deepEqual(fake.options!.addons, { preset: false, scopes: { user: ['im:message'] } });
    assert.doesNotMatch(JSON.stringify(permissions.status()), secrets);
    assert.throws(() => permissions.cancel('stale'));
    if (status === 'cancelled') permissions.cancel(flow.id);
    if (status === 'granted') fake.granted = scopes(owner);
    if (status === 'denied' || status === 'expired')
      sdk.reject({ code: status === 'denied' ? 'access_denied' : 'expired_token', description: leaked });
    else sdk.resolve({ client_id: status === 'error' ? 'cli_other' : a.appId, client_secret: 'private-rotated' });
    await permissions.current!.done;
    assert.equal(permissions.status()?.status, status);
    assert.equal(permissions.status()?.url, undefined);
    const rotated = ['granted', 'submitted'].includes(status);
    const expected = rotated ? ['private-secret', 'private-rotated'] : ['private-secret'];
    assert.deepEqual(fake.connections, expected);
    assert.deepEqual(fake.checks, expected);
    assert.equal(platforms.status(a).connection, 'connected');
    assert.equal(new Store(dir).data.apps[0].appSecret, expected.at(-1));
    assert.doesNotMatch(JSON.stringify(store.data.logs), secrets);
  });
}
test('a permission link outside the open platform is refused instead of waiting for a confirmation', async (t) => {
  const { a, permissions, fake } = fixture(t);
  // The host of the login pages is only for logins.
  for (const url of ['https://accounts.feishu.cn/confirm?user_code=test', 'https://open.example.com/confirm']) {
    fake.confirmUrl = url;
    permissions.start(a, 'bot');
    await permissions.current!.done;
    assert.equal(permissions.status()?.status, 'error');
    assert.equal(permissions.status()?.url, undefined);
  }
});
test('custom platforms only support checking, and errors cannot echo the request', async (t) => {
  const { a, fake, permissions, logins } = fixture(t);
  a.domain = 'https://open.example.com';
  await permissions.check(a);
  assert.ok(fake.requests.every((r) => new URL(r.url).origin === a.domain));
  assert.throws(() => permissions.start(a, 'bot'), /不支持/);
  assert.throws(() => logins.start(a), /不支持/);
  fake.failCheck = true;
  await assert.rejects(permissions.check(a), (e) => !secrets.test(String(e)));
});
test('Lark uses its own accounts and API hosts for both flows', async (t) => {
  const { a, permissions, logins, fake, sdk } = fixture(t);
  a.domain = 'lark';
  permissions.start(a, 'bot');
  logins.start(a);
  await setImmediate();
  assert.equal(fake.options!.domain, 'accounts.larksuite.com');
  assert.ok(fake.requests.some((r) => r.url === 'https://accounts.larksuite.com/oauth/v1/device_authorization'));
  assert.ok(fake.requests.every((r) => new URL(r.url).hostname.endsWith('.larksuite.com')));
  permissions.stop();
  sdk.resolve({ client_id: a.appId, client_secret: 'private-rotated' });
  await permissions.current!.done;
  assert.equal(a.appSecret, 'private-secret');
});
test('device login honors pending and slow_down, persists privately and survives restart', async (t) => {
  const { a, fake, begin, logins, file, tick, platforms, restart } = fixture(t);
  fake.poll.push('authorization_pending', 'slow_down');
  await assert.rejects(logins.accessToken(a.id), /登录/);
  await begin();
  assert.doesNotMatch(JSON.stringify(logins.status()), secrets);
  assert.deepEqual(fake.codes, [owner.join(' ')]);
  assert.equal(
    fake.requests.find((r) => r.url.endsWith('/device_authorization'))!.headers.get('authorization'),
    'Basic ' + Buffer.from(a.appId + ':' + a.appSecret).toString('base64'),
  );
  await tick(5000);
  await tick(5000);
  await tick(9999);
  assert.equal(logins.status()?.status, 'pending');
  await tick(1);
  await logins.current!.done;
  assert.equal(logins.status()?.status, 'completed');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(platforms.status(a).ownerLogin, {
    name: '示例用户',
    authorizedAt: Date.now(),
    expiresAt: Date.now() + 7200000,
    valid: true,
    missing: [],
  });
  assert.equal(await (await restart()).accessToken(a.id), 'private-access-1');
});
for (const [outcome, status] of Object.entries({
  access_denied: 'denied',
  expired_token: 'expired',
  unexpected: 'error',
  outsider: 'error',
  cancel: 'cancelled',
  stop: 'cancelled',
  timeout: 'expired',
})) {
  test('device login: ' + outcome, async (t) => {
    const { a, fake, begin, logins, file, tick } = fixture(t);
    const r = await begin();
    if (outcome === 'outsider') fake.openId = 'ou_other';
    else if (outcome === 'cancel') logins.cancel(r.id);
    else if (outcome === 'stop') logins.stop();
    else fake.poll.push(outcome);
    await tick(outcome === 'timeout' ? 600000 : 5000);
    await logins.current!.done;
    assert.equal(logins.status()?.status, status);
    if (outcome === 'outsider') assert.match(logins.status()!.message, /允许名单/);
    assert.equal(fs.existsSync(file), false);
    assert.equal(logins.summary(a), undefined);
  });
}
test('missing scopes need fresh consent even when an access token was returned', async (t) => {
  const { a, fake, login, logins } = fixture(t);
  fake.initial.scope = owner.slice(1).join(' ');
  await login();
  assert.deepEqual(logins.summary(a)?.missing, ['im:message']);
  assert.equal(logins.summary(a)?.valid, false);
  await assert.rejects(logins.accessToken(a.id), /im:message/);
});
test('concurrent callers share rotation, keep the old credentials on no answer and persist explicit invalidation', async (t) => {
  const { a, login, fake, logins, tick, file, restart } = fixture(t);
  await login();
  await tick(7200000);
  const old = fs.readFileSync(file, 'utf8');
  fake.renew = async () => {
    throw Error(leaked);
  };
  await assert.rejects(logins.accessToken(a.id), (e) => !secrets.test(String(e)));
  assert.equal(fs.readFileSync(file, 'utf8'), old);
  assert.equal(logins.summary(a)?.valid, true);
  fake.renew = async () => tokens(2);
  const get = () => logins.accessToken(a.id);
  assert.deepEqual(await Promise.all([get(), get(), get()]), Array(3).fill('private-access-2'));
  assert.deepEqual(fake.refreshes, ['private-refresh-1', 'private-refresh-1']);
  assert.match(fs.readFileSync(file, 'utf8'), /private-refresh-2/);
  await tick(7200000);
  fake.renew = async () => ({ code: 20073, error: 'invalid_grant', error_description: leaked });
  await assert.rejects(get(), /重新授权/);
  assert.equal(fake.refreshes.at(-1), 'private-refresh-2');
  assert.equal((await restart()).summary(a)?.valid, false);
});
test('idle logins renew after downtime and periodically until stopped', async (t) => {
  const { a, fake, login, restart, tick } = fixture(t);
  await login();
  await tick(4 * day);
  const next = await restart();
  next.schedule();
  await setImmediate();
  assert.equal(await next.accessToken(a.id), 'private-access-2');
  fake.renew = async () => tokens(3);
  await tick(7200000);
  assert.deepEqual(fake.refreshes, ['private-refresh-1', 'private-refresh-2']);
  next.stop();
  await tick(day);
  assert.equal(fake.refreshes.length, 2);
});
test('restart after refresh expiry asks for authorization without trying the expired token', async (t) => {
  const { a, login, restart, tick, fake } = fixture(t);
  await login();
  await tick(14 * day);
  const next = await restart();
  assert.equal(next.summary(a)?.valid, false);
  await assert.rejects(next.accessToken(a.id), /重新授权/);
  assert.deepEqual(fake.refreshes, []);
});
for (const change of ['appId', 'allowlist', 'delete', 'logout']) {
  test('disabling preserves login and ' + change + ' discards it even during renewal', async (t) => {
    const { a, login, platforms, logins, tick, file, fake } = fixture(t);
    await login();
    await platforms.setEnabled(a, true);
    await platforms.setEnabled(a, false);
    assert.equal(await logins.accessToken(a.id), 'private-access-1');
    await tick(7200000);
    const late = Promise.withResolvers<unknown>();
    fake.renew = () => late.promise;
    const result = assert.rejects(logins.accessToken(a.id));
    await setImmediate();
    let logout;
    if (change === 'delete') await platforms.remove(a.id);
    else if (change === 'logout') logout = logins.remove(a.id);
    else
      await platforms.saveApp({
        ...a,
        ...(change === 'appId' ? { appId: 'cli_changed' } : { allowedUsers: ['ou_other'] }),
      });
    late.resolve(tokens(2));
    await result;
    if (change === 'logout') {
      assert.deepEqual(await logout, { ok: true });
      assert.deepEqual(fake.revoked, ['private-refresh-2']);
    }
    assert.equal(logins.summary(a), undefined);
    if (fs.existsSync(file)) assert.doesNotMatch(fs.readFileSync(file, 'utf8'), secrets);
  });
}

test('the secret that an app already has does not touch its connection', async (t) => {
  const { a, platforms, fake, sdk, permissions } = fixture(t);
  await platforms.setEnabled(a, true);
  const channel = platforms.connected(a);
  permissions.start(a, 'bot');
  await setImmediate();
  sdk.resolve({ client_id: a.appId, client_secret: 'private-secret' });
  await permissions.current!.done;
  assert.equal(permissions.status()?.status, 'submitted');
  assert.equal(platforms.connected(a), channel);
  assert.deepEqual(fake.connections, ['private-secret']);
});
test('a new secret replaces the connection, and a failed attempt with it is retried without showing it', async (t) => {
  const { a, platforms, fake, sdk, permissions, tick } = fixture(t);
  await platforms.setEnabled(a, true);
  fake.connect = async () => {
    throw Error('private-rotated');
  };
  permissions.start(a, 'bot');
  await setImmediate();
  sdk.resolve({ client_id: a.appId, client_secret: 'private-rotated' });
  await permissions.current!.done;
  assert.equal(platforms.status(a).connection, 'error');
  assert.deepEqual(fake.connected, []);
  fake.connect = async () => {};
  fake.info = async () => {
    throw Error('private-rotated');
  };
  await tick(5000);
  assert.equal(platforms.status(a).connection, 'connected');
  assert.deepEqual(fake.connected, ['private-rotated']);
});
test('a disabled app takes a new secret without connecting, and uses it once it is enabled', async (t) => {
  const { a, platforms, fake, sdk, permissions } = fixture(t);
  // Checking the credentials opens a channel with the old secret, which must not be used any more.
  await platforms.verify(a);
  permissions.start(a, 'bot');
  await setImmediate();
  sdk.resolve({ client_id: a.appId, client_secret: 'private-rotated' });
  await permissions.current!.done;
  assert.deepEqual(fake.connections, []);
  await platforms.setEnabled(a, true);
  assert.deepEqual(fake.connections, ['private-rotated']);
});
// Feishu returns a new secret while another change of the app is still going on, so that what is asked for meanwhile waits.
async function secretWhileBusy(t: TestContext) {
  const f = fixture(t);
  const { a, platforms, permissions, fake, sdk } = f;
  permissions.start(a, 'bot');
  await setImmediate();
  const held = Promise.withResolvers<void>();
  const { info } = fake;
  fake.info = async () => {
    await held.promise;
    return info();
  };
  const verified = platforms.verify(a);
  await setImmediate();
  return {
    ...f,
    confirm: async () => {
      sdk.resolve({ client_id: 'cli_example', client_secret: 'private-rotated' });
      await setImmediate();
    },
    release: async () => {
      held.resolve();
      await Promise.allSettled([verified, permissions.current!.done]);
    },
    // The settings that count: those in memory, which have to be the ones on the disk.
    settled: () => {
      const { appId, appSecret, allowedUsers } = new Store(f.dir).data.apps[0];
      assert.deepEqual([a.appId, a.appSecret, a.allowedUsers], [appId, appSecret, allowedUsers]);
      return { appId, appSecret, allowedUsers };
    },
  };
}
test('a new secret is not given to an app that has got another App ID meanwhile', async (t) => {
  const { a, platforms, permissions, confirm, release, settled } = await secretWhileBusy(t);
  const edited = platforms.saveApp({ ...a, appId: 'cli_changed', appSecret: 'private-secret-changed' });
  await confirm();
  await release();
  await edited;
  assert.deepEqual(settled(), {
    appId: 'cli_changed',
    appSecret: 'private-secret-changed',
    allowedUsers: ['ou_owner'],
  });
  assert.equal(permissions.status()?.status, 'cancelled');
});
for (const order of ['before', 'after']) {
  test(`a new secret and an edit that was asked for ${order} it are both kept`, async (t) => {
    const { a, platforms, confirm, release, settled } = await secretWhileBusy(t);
    if (order === 'after') await confirm();
    const edited = platforms.saveApp({ ...a, allowedUsers: ['ou_owner', 'ou_other'] });
    if (order === 'before') await confirm();
    await release();
    await edited;
    assert.deepEqual(settled(), {
      appId: 'cli_example',
      appSecret: 'private-rotated',
      allowedUsers: ['ou_owner', 'ou_other'],
    });
  });
}
test('a new secret is dropped when the owner stops waiting for the permission before it is saved', async (t) => {
  const { permissions, fake, confirm, release, settled } = await secretWhileBusy(t);
  await confirm();
  permissions.cancel(permissions.status()!.id);
  await release();
  assert.equal(settled().appSecret, 'private-secret');
  assert.deepEqual(fake.connections, []);
});
test('a new secret does not bring back an app that was removed before it was saved', async (t) => {
  const { a, platforms, fake, store, confirm, release } = await secretWhileBusy(t);
  const removed = platforms.remove(a.id);
  await confirm();
  await release();
  await removed;
  assert.deepEqual(store.data.apps, []);
  assert.deepEqual(fake.connected, []);
});
// Enabling an app first connects it and then reads its bot. Each test below asks for another change at one of these points.
for (const point of ['connecting', 'reading the bot'] as const) {
  const enabling = (f: ReturnType<typeof fixture>) => {
    const held = Promise.withResolvers<void>();
    const { info } = f.fake;
    if (point === 'connecting') f.fake.connect = () => held.promise;
    else
      f.fake.info = async () => {
        await held.promise;
        return info();
      };
    return { enabled: f.platforms.setEnabled(f.a, true), release: held.resolve };
  };
  test('a new secret while an app is being enabled leaves it enabled and connected: ' + point, async (t) => {
    const f = fixture(t);
    const { a, platforms, fake, sdk, permissions, dir } = f;
    const { enabled, release } = enabling(f);
    permissions.start(a, 'bot');
    await setImmediate();
    sdk.resolve({ client_id: a.appId, client_secret: 'private-rotated' });
    await setImmediate();
    release();
    await Promise.all([enabled, permissions.current!.done]);
    assert.equal(platforms.status(a).connection, 'connected');
    assert.deepEqual(fake.connected, ['private-rotated']);
    const [saved] = new Store(dir).data.apps;
    assert.deepEqual([saved.enabled, saved.appSecret], [true, 'private-rotated']);
  });
  test('editing an app waits until it is enabled, and is refused then: ' + point, async (t) => {
    const f = fixture(t);
    const { a, platforms, fake } = f;
    const { enabled, release } = enabling(f);
    await setImmediate();
    const edited = assert.rejects(platforms.saveApp({ ...a, appId: 'cli_changed' }), /先停用/);
    await setImmediate();
    release();
    await Promise.all([enabled, edited]);
    assert.equal(a.appId, 'cli_example');
    assert.deepEqual(fake.connected, ['private-secret']);
  });
  for (const change of ['disabled', 'removed']) {
    test(
      `an app is ${change} at once although Feishu does not answer while it is being enabled: ` + point,
      async (t) => {
        const f = fixture(t);
        const { a, platforms, fake, store, dir } = f;
        const { enabled, release } = enabling(f);
        const interrupted = assert.rejects(enabled, /连接已停止/);
        await setImmediate();
        // Feishu answers only after both have ended.
        await atOnce(change === 'disabled' ? platforms.setEnabled(a, false) : platforms.remove(a.id));
        await interrupted;
        const before = structuredClone([a, store.data]);
        assert.deepEqual(
          new Store(dir).data.apps.map((x) => x.enabled),
          change === 'disabled' ? [false] : [],
        );
        release();
        await setImmediate();
        assert.deepEqual(fake.connected, []);
        assert.deepEqual([a, store.data], before);
      },
    );
  }
  test('an app that cannot be disabled because that cannot be saved goes on being enabled: ' + point, async (t) => {
    const f = fixture(t);
    const { a, platforms, fake, store } = f;
    const { enabled, release } = enabling(f);
    await setImmediate();
    const repair = f.failReplacing(store.file);
    await assert.rejects(atOnce(platforms.setEnabled(a, false)), /EIO/);
    repair();
    release();
    await enabled;
    assert.equal(platforms.status(a).connection, 'connected');
    assert.deepEqual(fake.connected, ['private-secret']);
  });
}
test('an app that is disabled while enabling it still waits stays disabled', async (t) => {
  const { a, platforms, fake, dir } = fixture(t);
  fake.info = () => new Promise(() => {});
  const verified = assert.rejects(platforms.verify(a), /连接已停止/);
  const enabled = assert.rejects(platforms.setEnabled(a, true), /连接已停止/);
  await setImmediate();
  await atOnce(platforms.setEnabled(a, false));
  await Promise.all([verified, enabled]);
  assert.deepEqual([a.enabled, new Store(dir).data.apps[0].enabled], [false, false]);
  assert.deepEqual(fake.connections, []);
});
test('an app that is disabled while it connects with a new secret keeps the secret and has no connection', async (t) => {
  const f = fixture(t);
  const { a, platforms, fake, sdk, permissions, dir } = f;
  await platforms.setEnabled(a, true);
  fake.connect = () => new Promise(() => {});
  permissions.start(a, 'bot');
  await setImmediate();
  sdk.resolve({ client_id: a.appId, client_secret: 'private-rotated' });
  await setImmediate();
  assert.deepEqual(fake.connections, ['private-secret', 'private-rotated']);
  await atOnce(platforms.setEnabled(a, false));
  await permissions.current!.done;
  assert.equal(new Store(dir).data.apps[0].appSecret, 'private-rotated');
  assert.deepEqual([fake.connected, platforms.status(a).connection], [[], 'disabled']);
});
test('an app that is being removed is not connected again by a change that was asked for later', async (t) => {
  const { a, platforms, fake, store } = fixture(t);
  await platforms.setEnabled(a, true);
  await Promise.all([platforms.remove(a.id), assert.rejects(platforms.setEnabled(a, true), /应用不存在/)]);
  assert.deepEqual(fake.connected, []);
  assert.deepEqual(store.data.apps, []);
});

// An app and its login are in two files. The app is saved first, and what is left of its login is worth nothing without it.
for (const change of ['removed', 'edited']) {
  const apply = ({ platforms, a }: ReturnType<typeof fixture>) =>
    change === 'removed' ? platforms.remove(a.id) : platforms.saveApp({ ...a, appId: 'cli_changed' });
  const savedApps = (dir: string) => new Store(dir).data.apps.map((x) => x.appId);
  const changed = change === 'removed' ? [] : ['cli_changed'];

  test(`an app that cannot be ${change} because it cannot be saved stays as it was and can be ${change} again`, async (t) => {
    const f = fixture(t);
    const { a, login, logins, platforms, permissions, store, fake, dir, file, crash, credentialFiles } = f;
    await login();
    // Only a disabled app can be edited.
    if (change === 'removed') await platforms.setEnabled(a, true);
    permissions.start(a, 'bot');
    await setImmediate();
    const before = structuredClone(a);
    const connected = [...fake.connected];
    const saved = fs.readFileSync(file, 'utf8');
    const repair = f.failReplacing(store.file);
    await assert.rejects(apply(f));
    assert.deepEqual(store.data.apps, [before]);
    assert.equal(await logins.accessToken(a.id), 'private-access-1');
    assert.equal(fs.readFileSync(file, 'utf8'), saved);
    assert.deepEqual(fake.connected, connected);
    assert.equal(permissions.status()?.status, 'pending');
    repair();
    assert.deepEqual(new Store(dir).data.apps, [before]);
    assert.equal(await crash().accessToken(a.id), 'private-access-1');

    await apply(f);
    assert.deepEqual(savedApps(dir), changed);
    assert.equal(logins.summary(a), undefined);
    assert.deepEqual(fake.connected, []);
    assert.equal(permissions.status()?.status, 'cancelled');
    for (const name of credentialFiles()) assert.doesNotMatch(fs.readFileSync(name, 'utf8'), secrets);
  });
  test(`an app is ${change} although its login cannot be deleted from the disk, which is tried again`, async (t) => {
    const f = fixture(t);
    const { a, login, logins, store, dir, file, tick, credentialFiles } = f;
    await login();
    const repair = f.failReplacing(file);
    await apply(f);
    assert.deepEqual(savedApps(dir), changed);
    assert.equal(logins.summary(a), undefined);
    await assert.rejects(logins.accessToken(a.id), /先授权登录/);
    assert.equal(store.data.logs.filter((l) => l.level === 'error').length, 1);
    logins.schedule();
    repair();
    await tick(60000);
    for (const name of credentialFiles()) assert.doesNotMatch(fs.readFileSync(name, 'utf8'), secrets);
  });
  test(`an app that was ${change} right before the process ended has no login at the next start`, async (t) => {
    const f = fixture(t);
    const { login, dir, file, crash, credentialFiles } = f;
    await login();
    const saved = fs.readFileSync(file, 'utf8');
    await apply(f);
    // The process ended before it came to the login.
    fs.writeFileSync(file, saved);
    const next = crash();
    assert.deepEqual(savedApps(dir), changed);
    for (const app of new Store(dir).data.apps) assert.equal(next.summary(app), undefined);
    for (const name of credentialFiles()) assert.doesNotMatch(fs.readFileSync(name, 'utf8'), secrets);
  });
  test(`an app that was ${change} has no login after a restart while the credentials cannot be written at all`, async (t) => {
    const f = fixture(t);
    const { a, login, dir, file, tick, crash, credentialFiles } = f;
    await login();
    const { writeFileSync } = fs;
    const write = t.mock.method(fs, 'writeFileSync', (name: string, text: string, options: fs.WriteFileOptions) => {
      if (name.startsWith(file)) throw Error(leaked);
      writeFileSync(name, text, options);
    });
    await apply(f);
    for (let i = 0; i < 2; i++) {
      const next = crash();
      next.schedule();
      await tick(60000);
      assert.deepEqual(savedApps(dir), changed);
      for (const app of new Store(dir).data.apps) assert.equal(next.summary(app), undefined);
      await assert.rejects(next.accessToken(a.id), /先授权登录/);
    }
    write.mock.restore();
    crash();
    for (const name of credentialFiles()) assert.doesNotMatch(fs.readFileSync(name, 'utf8'), secrets);
  });
}
test('logging out of an app whose login is still on the disk succeeds only once it is gone from there', async (t) => {
  const { a, login, logins, platforms, file, credentialFiles, failReplacing } = fixture(t);
  await login();
  const repair = failReplacing(file);
  await platforms.saveApp({ ...a, appId: 'cli_changed' });
  await assert.rejects(logins.remove(a.id), /状态目录/);
  repair();
  assert.deepEqual(await logins.remove(a.id), { ok: true });
  for (const name of credentialFiles()) assert.doesNotMatch(fs.readFileSync(name, 'utf8'), secrets);
});
test('an app that cannot be added because it cannot be saved can be added again', async (t) => {
  const { platforms, store, failReplacing } = fixture(t);
  const other = { name: '另一个', appId: 'cli_other', appSecret: 'private-secret', allowedUsers: ['ou_owner'] };
  const repair = failReplacing(store.file);
  await assert.rejects(platforms.saveApp(other));
  assert.equal(store.data.apps.length, 1);
  repair();
  await platforms.saveApp(other);
  assert.equal(store.data.apps.length, 2);
});
test('an app whose new state cannot be saved is neither disabled nor enabled', async (t) => {
  const { a, platforms, store, fake, failReplacing } = fixture(t);
  await platforms.setEnabled(a, true);
  const repair = failReplacing(store.file);
  await assert.rejects(platforms.setEnabled(a, false));
  assert.equal(platforms.status(a).connection, 'connected');
  repair();
  await platforms.setEnabled(a, false);
  assert.deepEqual(fake.connected, []);
  // The disk fails after the connection stands, when only the new state is left to save.
  const { info } = fake;
  let repairAgain = () => {};
  fake.info = async () => {
    repairAgain = failReplacing(store.file);
    return info();
  };
  await assert.rejects(platforms.setEnabled(a, true));
  repairAgain();
  assert.equal(a.enabled, false);
  assert.deepEqual(fake.connected, []);
});

test('a renewed login that could not be saved is not used until it is, and its refresh token is not exchanged twice', async (t) => {
  const { login, logins, a, fake, tick, file, failReplacing } = fixture(t);
  await login();
  const saved = fs.readFileSync(file, 'utf8');
  await tick(7200000);
  const repair = failReplacing(file);
  await assert.rejects(logins.accessToken(a.id), (e) => /状态目录/.test(String(e)) && !secrets.test(String(e)));
  assert.equal(fs.readFileSync(file, 'utf8'), saved);
  repair();
  assert.equal(await logins.accessToken(a.id), 'private-access-2');
  assert.deepEqual(fake.refreshes, ['private-refresh-1']);
  assert.match(fs.readFileSync(file, 'utf8'), /private-refresh-2/);
});
test('a renewed login that could not replace the credentials file survives a crash', async (t) => {
  const { login, logins, a, fake, tick, file, crash, credentialFiles, failReplacing } = fixture(t);
  await login();
  await tick(7200000);
  const repair = failReplacing(file);
  await assert.rejects(logins.accessToken(a.id));
  // The timer keeps trying. However often it fails, one file waits for the next start, and only its owner can read it.
  logins.schedule();
  await tick(60000);
  await tick(60000);
  assert.equal(credentialFiles().length, 2);
  for (const name of credentialFiles()) assert.equal(fs.statSync(name).mode & 0o777, 0o600);
  // The directory is still broken at the first start after the crash, which must not keep the control plane down.
  await assert.rejects(crash().accessToken(a.id), /状态目录/);
  repair();
  const next = crash();
  assert.equal(await next.accessToken(a.id), 'private-access-2');
  assert.deepEqual(fake.refreshes, ['private-refresh-1']);
  assert.deepEqual(credentialFiles(), [file]);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});
test('a renewed login waiting to be saved outlives the refresh token it replaced', async (t) => {
  const { login, logins, a, fake, tick, file, crash, failReplacing } = fixture(t);
  await login();
  await tick(7 * day - 60000);
  const repair = failReplacing(file);
  await assert.rejects(logins.accessToken(a.id), /状态目录/);
  // The old refresh token has expired by now, so only the login that waits is worth anything.
  await tick(120000);
  assert.equal(logins.summary(a)?.valid, true);
  repair();
  logins.schedule();
  assert.equal(await crash().accessToken(a.id), 'private-access-2');
  assert.equal(await logins.accessToken(a.id), 'private-access-2');
  assert.deepEqual(fake.refreshes, ['private-refresh-1']);
});
test('saving the login of another app also saves one that waits', async (t) => {
  const { login, logins, a, store, tick, file, crash, failReplacing } = fixture(t);
  await login();
  await tick(7200000);
  const repair = failReplacing(file);
  await assert.rejects(logins.accessToken(a.id));
  repair();
  const other = normalizeApp({ ...a, appId: 'cli_other' });
  store.data.apps.push(other);
  store.save();
  logins.start(other);
  await setImmediate();
  await tick(5000);
  await logins.current!.done;
  assert.equal(logins.status()?.status, 'completed');
  const next = crash();
  assert.equal(await next.accessToken(a.id), 'private-access-2');
  assert.equal(await next.accessToken(other.id), 'private-access-1');
});
test('a file whose write was cut short is ignored at the next start and deleted', async (t) => {
  const { login, logins, a, tick, crash, file, credentialFiles } = fixture(t);
  await login();
  await tick(7200000);
  // The process ends in the middle of the write, so nothing cleans up after it.
  const { writeFileSync } = fs;
  const write = t.mock.method(fs, 'writeFileSync', (name: string, text: string, options: fs.WriteFileOptions) => {
    writeFileSync(name, text.slice(0, 20), options);
    throw Error(leaked);
  });
  const remove = t.mock.method(fs, 'rmSync', () => {
    throw Error(leaked);
  });
  await assert.rejects(logins.accessToken(a.id));
  write.mock.restore();
  remove.mock.restore();
  assert.equal(credentialFiles().length, 2);
  const next = crash();
  assert.deepEqual(credentialFiles(), [file]);
  assert.equal(next.summary(a)?.name, '示例用户');
  // The answer never reached the disk, and Feishu does not take the old token again. Only a new login helps, and the owner is told so.
  await assert.rejects(next.accessToken(a.id), /重新授权/);
});
test('a file left behind without the fields of a complete one is deleted at the next start', async (t) => {
  const { login, a, dir, crash, file, credentialFiles } = fixture(t);
  await login();
  for (const [i, content] of ['', '{"revision":', '{"revision":99999999999999}', '{"logins":[]}', 'null'].entries())
    fs.writeFileSync(path.join(dir, 'owner-logins.json.renewed-' + i), content);
  assert.equal(await crash().accessToken(a.id), 'private-access-1');
  assert.deepEqual(credentialFiles(), [file]);
});
test('a renewed login whose file reports an error after its content was written survives a crash', async (t) => {
  const { login, logins, a, fake, tick, crash, file, credentialFiles } = fixture(t);
  await login();
  await tick(7200000);
  // As when the disk refuses to flush what was written.
  const { writeFileSync } = fs;
  const write = t.mock.method(fs, 'writeFileSync', (name: string, text: string, options: fs.WriteFileOptions) => {
    writeFileSync(name, text, options);
    if (name.startsWith(file)) throw Error(leaked);
  });
  await assert.rejects(logins.accessToken(a.id), /状态目录/);
  // The timer keeps trying, which must not fill the directory.
  logins.schedule();
  for (let i = 0; i < 5; i++) await tick(60000);
  assert.equal(credentialFiles().length, 2);
  write.mock.restore();
  const next = crash();
  assert.equal(await next.accessToken(a.id), 'private-access-2');
  assert.deepEqual(fake.refreshes, ['private-refresh-1']);
  assert.deepEqual(credentialFiles(), [file]);
});
// The first start after a crash cannot read the file that holds the renewed login.
async function unreadableAtStart(t: TestContext) {
  const f = fixture(t);
  await f.login();
  await f.tick(7200000);
  const repair = f.failReplacing(f.file);
  await assert.rejects(f.logins.accessToken(f.a.id));
  repair();
  const { readFileSync } = fs;
  const read = t.mock.method(fs, 'readFileSync', (name: string, options: BufferEncoding) => {
    if (name.includes('.renewed-')) throw Error(leaked);
    return readFileSync(name, options);
  });
  const next = f.crash();
  return { ...f, next, readable: () => read.mock.restore() };
}
test('a renewed login whose file cannot be read at one start is recovered at a later one', async (t) => {
  const { a, dir, tick, next, crash, readable, file, credentialFiles } = await unreadableAtStart(t);
  const logged = new Store(dir).data.logs.filter((l) => l.level === 'error');
  assert.equal(logged.length, 1);
  assert.doesNotMatch(JSON.stringify(logged), secrets);
  // Feishu refuses the old refresh token, which says nothing about the one in the file.
  next.schedule();
  await tick(60000);
  await assert.rejects(next.accessToken(a.id), /重新授权/);
  assert.equal(credentialFiles().length, 2);
  readable();
  assert.equal(await crash().accessToken(a.id), 'private-access-2');
  assert.deepEqual(credentialFiles(), [file]);
});
test('a file that could not be read does not bring back a login that the owner ended meanwhile', async (t) => {
  const { a, tick, next, crash, readable, credentialFiles } = await unreadableAtStart(t);
  await tick(1000);
  const remove = t.mock.method(fs, 'rmSync', () => {
    throw Error(leaked);
  });
  await next.remove(a.id);
  remove.mock.restore();
  assert.equal(credentialFiles().length, 2);
  readable();
  assert.equal(crash().summary(a), undefined);
  for (const name of credentialFiles()) assert.doesNotMatch(fs.readFileSync(name, 'utf8'), secrets);
});
test('logging out deletes a renewed login that could not be saved, and revokes it', async (t) => {
  const { login, logins, a, fake, tick, file, crash, credentialFiles, failReplacing } = fixture(t);
  await login();
  await tick(7200000);
  const repair = failReplacing(file);
  await assert.rejects(logins.accessToken(a.id));
  assert.equal(credentialFiles().length, 2);
  repair();
  assert.deepEqual(await logins.remove(a.id), { ok: true });
  assert.deepEqual(fake.revoked, ['private-refresh-2']);
  for (const name of credentialFiles()) assert.doesNotMatch(fs.readFileSync(name, 'utf8'), secrets);
  assert.equal(crash().summary(a), undefined);
});
test('a logout that cannot be saved leaves the login as it was, also after a crash', async (t) => {
  const { login, logins, a, fake, file, crash, failReplacing } = fixture(t);
  await login();
  const repair = failReplacing(file);
  await assert.rejects(logins.remove(a.id), (e) => /状态目录/.test(String(e)) && !secrets.test(String(e)));
  assert.equal(await logins.accessToken(a.id), 'private-access-1');
  assert.deepEqual(fake.revoked, []);
  repair();
  assert.equal(await crash().accessToken(a.id), 'private-access-1');
  assert.deepEqual(await logins.remove(a.id), { ok: true });
  assert.equal(logins.summary(a), undefined);
});
test('a new login that cannot be saved says why and keeps the login before it', async (t) => {
  const { login, logins, a, fake, file, tick, begin, failReplacing } = fixture(t);
  await login();
  failReplacing(file);
  fake.initial = tokens(3);
  await begin();
  await tick(5000);
  await logins.current!.done;
  assert.equal(logins.status()?.status, 'error');
  assert.match(logins.status()!.message, /状态目录/);
  assert.equal(await logins.accessToken(a.id), 'private-access-1');
});
test('stopping waits for a renewal that Feishu may already have carried out, and starts no other', async (t) => {
  const { login, logins, a, fake, tick, crash } = fixture(t);
  await login();
  await tick(7200000);
  const answer = Promise.withResolvers<unknown>();
  fake.renew = () => answer.promise;
  const waiting = assert.rejects(logins.accessToken(a.id));
  await setImmediate();
  const stopped = logins.stop();
  answer.resolve(tokens(2));
  await Promise.all([stopped, waiting]);
  assert.equal(await crash().accessToken(a.id), 'private-access-2');
  await tick(7200000);
  await assert.rejects(logins.accessToken(a.id));
  assert.deepEqual(fake.refreshes, ['private-refresh-1']);
});
test('stopping gives up on an answer that does not come before the launcher would kill the process', async (t) => {
  const { login, logins, a, fake, tick, crash } = fixture(t);
  await login();
  await tick(7200000);
  fake.renew = () => new Promise(() => {});
  const waiting = assert.rejects(logins.accessToken(a.id));
  await setImmediate();
  const stopped = logins.stop();
  // releases/launcher.mts kills after 5 seconds.
  await tick(4500);
  await Promise.all([stopped, waiting]);
  // Feishu may not have taken the token, so the next start tries it again.
  fake.renew = async () => tokens(2);
  assert.equal(await crash().accessToken(a.id), 'private-access-2');
});

test('equivalent member permission is used for authorization and missing offline access requires new consent', async (t) => {
  const { a, login, logins, fake } = fixture(t);
  const alternate = owner.map((s) => (s === 'im:chat.members:read' ? 'im:chat' : s));
  fake.granted = scopes(alternate);
  fake.initial.scope = alternate.slice(0, -1).join(' ');
  await login();
  assert.deepEqual(fake.codes, [alternate.join(' ')]);
  assert.deepEqual(logins.summary(a)?.missing, ['offline_access']);
  await assert.rejects(logins.accessToken(a.id), /offline_access/);
});

test('the user profile cannot echo private request data to the console', async (t) => {
  const { a, begin, logins, fake, tick } = fixture(t);
  fake.name = leaked;
  await begin();
  await tick(5000);
  await logins.current!.done;
  assert.equal(logins.status()?.status, 'error');
  assert.equal(logins.summary(a), undefined);
});
test('logout reports unconfirmed revocation without retaining credentials', async (t) => {
  const { a, login, fake, logins, file } = fixture(t);
  await login();
  fake.refuseRevoke = true;
  const result = await logins.remove(a.id);
  assert.ok(result.warning);
  assert.doesNotMatch(JSON.stringify(result), secrets);
  assert.deepEqual(fake.revoked, ['private-refresh-1']);
  assert.equal(logins.summary(a), undefined);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), secrets);
});

test('an already granted group needs no registration and repeated starts share the same check', async (t) => {
  const { a, permissions, fake } = fixture(t);
  const started = permissions.start(a, 'owner');
  assert.equal(permissions.start(a, 'owner').id, started.id);
  assert.throws(() => permissions.start(a, 'bot'));
  await permissions.current!.done;
  assert.equal(permissions.status()?.status, 'granted');
  assert.equal(fake.options, undefined);
  assert.equal(fake.checks.length, 1);
});

test('removing an application while waiting prevents a late registration from changing credentials', async (t) => {
  const { a, permissions, sdk, platforms, begin, logins } = fixture(t);
  permissions.start(a, 'bot');
  await begin();
  await platforms.remove(a.id);
  sdk.resolve({ client_id: a.appId, client_secret: 'private-rotated' });
  await Promise.all([permissions.current!.done, logins.current!.done]);
  assert.equal(permissions.status()?.status, 'cancelled');
  assert.equal(logins.status()?.status, 'cancelled');
  assert.equal(a.appSecret, 'private-secret');
});

test('a transient renewal failure before expiry still permits the existing access token', async (t) => {
  const { login, logins, tick, fake, a } = fixture(t);
  await login();
  fake.renew = async () => ({ code: 20050, error: 'server_error', error_description: leaked });
  await tick(7200000 - 60000);
  assert.equal(await logins.accessToken(a.id), 'private-access-1');
  assert.equal(logins.summary(a)?.valid, true);
  assert.equal(fake.refreshes.length, 1);
});
