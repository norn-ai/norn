import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../server/storage.ts';
import { normalizeApp, Platforms } from './platform.ts';
import { ReceivedMessages } from './received-messages.ts';
import { Registrations } from './registration.ts';
import type { App, Binding } from './contracts.ts';
import type { LarkChannel, LarkChannelOptions } from '@larksuite/channel';
import {
  allowed,
  type ApiRequest,
  assert,
  botFixture,
  type DepsOf,
  fakeChannel,
  type Handlers,
  inbound,
  loose,
  platformFixture,
  type RegisterApp,
  registrationFixture,
  route,
  runtimeOf,
  slashPath,
  type Thrown,
} from '../testing/fixtures.ts';
type Connect = NonNullable<DepsOf<typeof Registrations>['connect']>;
const ready = (o: Parameters<RegisterApp>[0]) =>
  o.onQRCodeReady({ url: 'https://open.feishu.cn/page/launcher?user_code=test', expireIn: 600 });
const png = Buffer.from('89504e470d0a1a0a0000', 'hex');
const botInfo =
  (bot = {}) =>
  () => ({
    code: 0,
    bot: { app_name: '飞书机器人', open_id: 'ou_bot', avatar_url: 'https://cdn.example/avatar.png', ...bot },
  });
test('connecting and verifying take the name and open_id from Feishu and store the https avatar', async () => {
  const f = botFixture({
    info: botInfo(),
    avatar: () => new Response(png, { headers: { 'content-type': 'image/png' } }),
  });
  try {
    await f.platforms.start(f.a);
    assert.deepEqual(f.requests, [
      { url: '/open-apis/bot/v3/info', method: 'GET' },
      { method: 'GET', url: slashPath },
    ]);
    assert.deepEqual(f.downloads, ['https://cdn.example/avatar.png']);
    assert.equal(f.a.name, '飞书机器人');
    assert.equal(f.a.botOpenId, 'ou_bot');
    assert.equal('botName' in f.a, false);
    assert.ok(f.a.verifiedAt! > 0);
    assert.deepEqual(fs.readFileSync(f.file), png);
    assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
    assert.equal(f.a.avatar!.type, 'image/png');
    assert.ok(f.a.avatar!.updatedAt > 0);
    assert.deepEqual(new Store(f.dir).data.apps[0].avatar, f.a.avatar);
    assert.equal(f.platforms.status(f.a).connection, 'connected');
    const avatar = await f.platforms.avatar('app-1');
    assert.deepEqual([avatar!.type, avatar!.body], ['image/png', png]);
    f.requests.length = 0;
    const jpeg = Buffer.from('ffd8ffe0', 'hex');
    f.platforms.fetch = async () => new Response(jpeg, { headers: { 'content-type': 'image/jpeg; charset=binary' } });
    f.platforms.channel(f.a).rawClient.request = loose<LarkChannel['rawClient']['request']>(async (o) => {
      f.requests.push(o as ApiRequest);
      return {
        code: 0,
        data: { bot: { app_name: '改名后的机器人', open_id: 'ou_bot', avatar_url: 'https://cdn.example/new.jpg' } },
      };
    });
    assert.deepEqual(await f.platforms.verify(f.a), { verified: true, name: '改名后的机器人' });
    assert.deepEqual(f.requests, [{ url: '/open-apis/bot/v3/info', method: 'GET' }]);
    assert.equal(f.a.name, '改名后的机器人');
    assert.deepEqual(fs.readFileSync(f.file), jpeg);
    assert.equal(f.a.avatar!.type, 'image/jpeg');
  } finally {
    f.close();
  }
});
test('an avatar that is not https, over 1 MB or not an image is not stored; the old avatar and the connection stay', async () => {
  const cases: [string, () => Response, number][] = [
    ['http://cdn.example/a.png', () => new Response(png, { headers: { 'content-type': 'image/png' } }), 0],
    [
      'https://cdn.example/big.png',
      () => new Response(Buffer.alloc(1024 * 1024 + 1), { headers: { 'content-type': 'image/png' } }),
      1,
    ],
    ['https://cdn.example/page', () => new Response('<html>', { headers: { 'content-type': 'text/html' } }), 1],
    [
      'https://cdn.example/missing',
      () => new Response('no', { status: 404, headers: { 'content-type': 'image/png' } }),
      1,
    ],
  ];
  for (const [url, avatar, downloads] of cases) {
    const f = botFixture({ info: botInfo({ avatar_url: url }), avatar });
    try {
      fs.mkdirSync(path.dirname(f.file));
      fs.writeFileSync(f.file, 'old');
      const old = { type: 'image/png', updatedAt: 1 };
      f.a.avatar = old;
      await f.platforms.start(f.a);
      assert.equal(f.platforms.status(f.a).connection, 'connected', url);
      assert.equal(f.downloads.length, downloads, url);
      assert.equal(fs.readFileSync(f.file, 'utf8'), 'old', url);
      assert.deepEqual(f.a.avatar, old, url);
      assert.equal(f.a.name, '飞书机器人');
      assert.equal(f.store.data.logs.at(-1)!.level, 'error', url);
      await f.platforms.verify(f.a);
      assert.equal(fs.readFileSync(f.file, 'utf8'), 'old', url);
    } finally {
      f.close();
    }
  }
});
test('an svg avatar is rejected because it can carry script; the old avatar stays', async () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
  for (const type of ['image/svg+xml', 'image/svg+xml; charset=utf-8', 'IMAGE/SVG+XML']) {
    const f = botFixture({
      info: botInfo({ avatar_url: 'https://cdn.example/avatar.svg' }),
      avatar: () => new Response(svg, { headers: { 'content-type': type } }),
    });
    try {
      fs.mkdirSync(path.dirname(f.file));
      fs.writeFileSync(f.file, 'old');
      const old = { type: 'image/png', updatedAt: 1 };
      f.a.avatar = old;
      await f.platforms.start(f.a);
      assert.equal(f.platforms.status(f.a).connection, 'connected', type);
      assert.equal(f.downloads.length, 1, type);
      assert.equal(fs.readFileSync(f.file, 'utf8'), 'old', type);
      assert.deepEqual(f.a.avatar, old, type);
      assert.equal(f.store.data.logs.at(-1)!.level, 'error', type);
      assert.match(f.store.data.logs.at(-1)!.message, /头像/, type);
      const served = await f.platforms.avatar('app-1');
      assert.deepEqual([served!.type, served!.body.toString()], ['image/png', 'old'], type);
    } finally {
      f.close();
    }
  }
});
test('a failed bot info request is only logged after connecting but fails a credential check', async () => {
  const f = botFixture({ info: () => ({ code: 99991663, msg: 'invalid' }), avatar: () => assert.fail('no download') });
  try {
    await f.platforms.start(f.a);
    assert.equal(f.platforms.status(f.a).connection, 'connected');
    assert.equal(f.a.name, '注册时的名称');
    assert.equal(f.store.data.logs.at(-1)!.level, 'error');
    await assert.rejects(f.platforms.verify(f.a), /应用凭证验证失败/);
    assert.equal(await f.platforms.avatar('app-1'), null);
    assert.equal(await f.platforms.avatar('../state.json'), null);
  } finally {
    f.close();
  }
});
test("an OpenAPI call through the connected channel resolves to the data of a response with code 0, or to a body without that envelope; it rejects with Feishu's code otherwise, also for an HTTP error status", async () => {
  const f = platformFixture(),
    answers: (() => unknown)[] = [],
    seen: unknown[] = [];
  try {
    await assert.rejects(f.platforms.request(allowed, { method: 'GET', url: '/x' }), /飞书未连接/);
    f.platforms.runtime.set(
      'a',
      runtimeOf({
        getConnectionStatus: () => ({ state: 'connected' }),
        rawClient: {
          request: async (o: unknown) => {
            seen.push(o);
            return answers.shift()!();
          },
        },
      }),
    );
    answers.push(
      () => ({ code: 0, msg: 'success', data: { cot_id: '1' } }),
      () => ({ cot_id: '2', message_id: 'om_2' }),
      () => ({ code: 230001, msg: 'bad request' }),
      () => {
        throw Object.assign(Error('Request failed with status code 400'), {
          response: { status: 400, data: { code: 99991672, msg: 'denied' } },
        });
      },
      () => {
        throw Error('timeout of 10000ms exceeded');
      },
    );
    const call = {
      method: 'POST',
      url: '/open-apis/im/v1/message_cot',
      params: { receive_id_type: 'chat_id' },
      data: { receive_id: 'oc_1' },
    };
    assert.deepEqual(await f.platforms.request(allowed, call), { cot_id: '1' });
    assert.deepEqual(seen, [call]);
    assert.deepEqual(await f.platforms.request(allowed, call), { cot_id: '2', message_id: 'om_2' });
    await assert.rejects(
      f.platforms.request(allowed, call),
      (e: Thrown) => e.code === 230001 && e.message === '飞书接口错误 230001：bad request',
    );
    await assert.rejects(
      f.platforms.request(allowed, call),
      (e: Thrown) => e.code === 99991672 && e.message === '飞书接口错误 99991672：denied',
    );
    await assert.rejects(f.platforms.request(allowed, call), /^Error: timeout of 10000ms exceeded$/);
  } finally {
    f.close();
  }
});
test('removing an app deletes its avatar', async () => {
  const f = botFixture({
    info: botInfo(),
    avatar: () => new Response(png, { headers: { 'content-type': 'image/png' } }),
  });
  try {
    await f.platforms.start(f.a);
    assert.ok(fs.existsSync(f.file));
    await f.platforms.remove('app-1');
    assert.equal(fs.existsSync(f.file), false);
    assert.deepEqual(new Store(f.dir).data.apps, []);
    assert.equal(f.platforms.runtime.has('app-1'), false);
    await assert.rejects(f.platforms.remove('../state.json'), /应用不存在/);
    assert.ok(fs.existsSync(path.join(f.dir, 'state.json')));
  } finally {
    f.close();
  }
});
test('official onboarding automatically connects after persisting credentials', async () => {
  let connected = false;
  const f = registrationFixture(
    async (o) => {
      ready(o);
      return { client_id: 'cli_auto', client_secret: 'private', user_info: { open_id: 'ou_owner' } };
    },
    {
      connect: loose<Connect>(async (a) => {
        assert.equal(new Store(f.store.dir).data.apps[0].appId, 'cli_auto');
        assert.equal(f.registrations.status()!.status, 'connecting');
        a.enabled = true;
        f.store.save();
        connected = true;
      }),
    },
  );
  try {
    f.registrations.start({})!;
    await f.registrations.current!.done;
    assert.ok(connected);
    assert.equal(f.registrations.status()!.status, 'completed');
    assert.equal(f.store.data.apps[0].enabled, true);
  } finally {
    f.close();
  }
});
test('existing app selection keeps its identity, bindings and allowlist', async () => {
  const app = normalizeApp({
    name: 'existing',
    appId: 'cli_existing',
    appSecret: 'saved',
    allowedUsers: ['ou_existing'],
  });
  let target;
  const f = registrationFixture(
    async (o) => {
      assert.equal(o.createOnly, false);
      ready(o);
      return { client_id: app.appId, client_secret: 'sdk', user_info: { open_id: 'ou_other' } };
    },
    {
      connect: loose<Connect>(async (a) => {
        target = a;
      }),
    },
  );
  try {
    f.store.data.apps.push(app);
    f.store.data.bindings.push({ appId: app.id } as Binding);
    f.registrations.start({})!;
    await f.registrations.current!.done;
    assert.equal(f.store.data.apps.length, 1);
    assert.equal(target, app);
    assert.deepEqual(app.allowedUsers, ['ou_existing']);
    assert.equal(f.registrations.status()!.appId, app.id);
    assert.equal(f.store.data.bindings[0].appId, app.id);
  } finally {
    f.close();
  }
});
test('connection failure retains the added app for retry without showing false success', async () => {
  const f = registrationFixture(
    async (o) => {
      ready(o);
      return { client_id: 'cli_failed', client_secret: 'private', user_info: { open_id: 'ou_owner' } };
    },
    {
      connect: async () => {
        throw Error('private response');
      },
    },
  );
  try {
    f.registrations.start({})!;
    await f.registrations.current!.done;
    assert.equal(f.registrations.status()!.status, 'connection_error');
    assert.equal(f.store.data.apps.length, 1);
    assert.equal(f.registrations.status()!.appId, f.store.data.apps[0].id);
    assert.ok(!JSON.stringify(f.registrations.status()).includes('private'));
  } finally {
    f.close();
  }
});
test('channel startup and shutdown do not revive a cancelled connection', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-lifecycle-'));
  let resolve!: (value?: unknown) => void, options!: LarkChannelOptions;
  const handlers: Handlers = {};
  let closes = 0;
  const channel = fakeChannel({
    onRawEvent() {},
    on: (name: string, fn: Handlers[string]) => (handlers[name] = fn),
    connect: () => new Promise((r) => (resolve = r)),
    disconnect: async () => {},
    rawWsClient: { close: () => closes++ },
    getConnectionStatus: () => ({ state: 'connected' }),
  });
  const store = new Store(dir),
    messages: unknown[] = [],
    p = new Platforms(store.feishu, {
      onMessage: (...args) => messages.push(args),
      received: new ReceivedMessages(':memory:'),
      channelFactory: (o) => {
        options = o;
        return channel;
      },
    } as DepsOf<typeof Platforms>),
    a = {
      id: 'a',
      name: 'bot',
      appId: 'cli_test',
      appSecret: 'private',
      allowedUsers: ['ou_owner'],
      domain: 'feishu',
      enabled: true,
    } as App;
  try {
    store.data.bindings = [route];
    const pending = p.start(a);
    const rejected = assert.rejects(pending, /连接失败/);
    assert.equal(options.safety!.batch!.text!.delayMs, 0);
    await p.stop(a.id);
    resolve();
    await rejected;
    assert.ok(closes >= 2);
    assert.equal(p.runtime.has(a.id), false);
    handlers.message({ ...inbound, senderId: 'ou_owner' });
    assert.deepEqual(messages, []);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});
test('an app domain is Feishu, Lark or a custom https address, and anything else is Feishu', () => {
  const domainOf = (domain: unknown) => normalizeApp({ name: 'bot', appId: 'cli_a', appSecret: 's', domain }).domain;
  assert.equal(domainOf('lark'), 'lark');
  assert.equal(domainOf('https://open.example.com'), 'https://open.example.com');
  assert.equal(domainOf('https://open.example.com/'), 'https://open.example.com');
  assert.equal(domainOf('legacy'), 'feishu');
  assert.equal(domainOf(undefined), 'feishu');
  assert.throws(() => domainOf('http://open.example.com'), /https/);
  assert.throws(() => domainOf('https://'), /https/);
  assert.throws(() => domainOf('https://open.example.com/path?x=1'), /https/);
});
test('the channel connects to the open platform of the app domain', () => {
  const urls: (string | undefined)[] = [];
  const f = platformFixture({
    channelFactory: (o) => {
      urls.push(o.domain as string | undefined);
      return fakeChannel({ on() {}, onRawEvent() {} });
    },
  });
  try {
    const open = (id: string, domain: string) =>
      f.platforms.channel({ ...allowed, id, appId: 'cli_test', appSecret: 'x', domain } as App);
    open('a', 'feishu');
    open('b', 'lark');
    open('c', 'https://open.example.com');
    open('d', 'legacy');
    assert.deepEqual(urls, [
      'https://open.feishu.cn',
      'https://open.larksuite.com',
      'https://open.example.com',
      'https://open.feishu.cn',
    ]);
  } finally {
    f.close();
  }
});
test('the channel resolves the names of the senders of a chat', () => {
  let options: Parameters<NonNullable<DepsOf<typeof Platforms>['channelFactory']>>[0] | undefined;
  const f = platformFixture({
    channelFactory: (o) => {
      options = o;
      return fakeChannel({ on() {}, onRawEvent() {} });
    },
  });
  try {
    f.platforms.channel({ ...allowed, appId: 'cli_test', appSecret: 'x', domain: 'feishu' } as App);
    assert.equal(options!.resolveSenderNames, true);
    assert.deepEqual(options!.policy!.dmAllowlist, ['ou_user']);
  } finally {
    f.close();
  }
});
