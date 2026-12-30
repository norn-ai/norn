import test from 'node:test';
import type { TestContext } from 'node:test';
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
  atOnce,
  botFixture,
  type DepsOf,
  fakeChannel,
  type Handlers,
  inbound,
  loose,
  platformFixture,
  type RegisterApp,
  registered,
  registrationFixture,
  route,
  runtimeOf,
  slashPath,
  startSynced,
  type Thrown,
  until,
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
    await startSynced(f.platforms, f.a);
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
test('an app whose avatar is still being downloaded is disabled at once, and the avatar that comes later is not stored', async () => {
  const image = Promise.withResolvers<Response>();
  const f = botFixture({ info: botInfo(), avatar: () => image.promise });
  try {
    const started = assert.rejects(f.platforms.start(f.a), /连接已停止/);
    await until(() => f.downloads.length, 'the avatar is being downloaded');
    await atOnce(f.platforms.setEnabled(f.a, false));
    await atOnce(started);
    const before = structuredClone(f.store.data);
    image.resolve(new Response(png, { headers: { 'content-type': 'image/png' } }));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fs.existsSync(f.file), false);
    assert.deepEqual(f.store.data, before);
  } finally {
    f.close();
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
    const rejected = assert.rejects(pending, /连接已停止/);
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
// An app whose channels connect with the outcomes given, in turn across all of them: an error fails that attempt, undefined connects, and a
// promise holds the attempt until it settles. Every runtime of the app gets a channel of its own. connected lists the apps that connected.
function connectFixture(outcomes: (Error | Promise<void> | undefined)[], { enabled = true } = {}) {
  const channels: { connects: number; up: boolean }[] = [],
    connected: App[] = [];
  const f = platformFixture({
    channelFactory: () => {
      const c = { connects: 0, up: false };
      channels.push(c);
      return fakeChannel({
        on() {},
        onRawEvent() {},
        connect: async () => {
          c.connects++;
          const next = outcomes.shift();
          if (next instanceof Error) throw next;
          await next;
          c.up = true;
        },
        disconnect: async () => {
          c.up = false;
        },
        rawWsClient: { close() {} },
        getConnectionStatus: () => (c.up ? { state: 'connected' } : undefined),
        rawClient: {
          request: async (o: ApiRequest) =>
            o.url === '/open-apis/bot/v3/info'
              ? { code: 0, bot: { app_name: '机器人', open_id: 'ou_bot' } }
              : { code: 0, msg: 'success', data: { items: registered } },
        },
      });
    },
    onConnected: (a) => connected.push(a),
  });
  const a = {
    id: 'app-1',
    name: '机器人',
    appId: 'cli_test',
    appSecret: 'secret',
    domain: 'feishu',
    allowedUsers: ['ou_user'],
    enabled,
  } as App;
  f.store.data.apps = [a];
  f.store.save();
  return {
    ...f,
    a,
    channels,
    connected,
    attempts: () => channels.reduce((n, c) => n + c.connects, 0),
    connection: () => f.platforms.status(a).connection,
    logged: (text: string) => f.store.data.logs.filter((l) => l.message.includes(text)).map((l) => l.message),
  };
}
// Lets ms pass on the mocked timers and what they started run to its end. Only setTimeout is mocked and the fake channels answer at once,
// so an attempt that a timer started has settled by the time the immediates come round.
async function pass(t: TestContext, ms: number) {
  t.mock.timers.tick(ms);
  await new Promise((resolve) => setImmediate(resolve));
}
test('an enabled app that fails to connect, as after a restart while Feishu is slow to answer, connects again on its own 5 seconds later; the console shows the failure and that it retries until then', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = connectFixture([Error('timeout of 10000ms exceeded'), undefined]);
  try {
    await assert.rejects(f.platforms.start(f.a), /飞书连接失败/);
    assert.equal(f.connection(), 'error');
    assert.match(f.platforms.status(f.a).error, /自动重试/);
    await pass(t, 4999);
    assert.equal(f.attempts(), 1);
    await pass(t, 1);
    assert.equal(f.attempts(), 2);
    assert.equal(f.connection(), 'connected');
    assert.equal(f.platforms.status(f.a).error, '');
    assert.deepEqual(f.logged('已连接'), ['机器人 已连接']);
    // What a connection does once it stands, such as moving the cards of drafts to the owner's direct chat, follows a retry too.
    assert.deepEqual(f.connected, [f.a]);
  } finally {
    await f.platforms.stop(f.a.id);
    f.close();
  }
});
test('the wait before each retry doubles from 5 seconds up to 5 minutes; the log has a line when the failures in a row reach 2, 4, 8 and so on, and 已连接 once at the end', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const failures = Array.from({ length: 8 }, () => Error('timeout of 10000ms exceeded'));
  const f = connectFixture([...failures, undefined]);
  try {
    await assert.rejects(f.platforms.start(f.a), /飞书连接失败/);
    let attempts = 1;
    for (const seconds of [5, 10, 20, 40, 80, 160, 300, 300]) {
      await pass(t, seconds * 1000 - 1);
      assert.equal(f.attempts(), attempts, `no attempt before ${seconds} seconds`);
      await pass(t, 1);
      assert.equal(f.attempts(), ++attempts, `an attempt after ${seconds} seconds`);
    }
    assert.equal(f.connection(), 'connected');
    assert.deepEqual(f.logged('连续失败'), [
      '机器人：飞书连接已连续失败 2 次，10 秒后重试',
      '机器人：飞书连接已连续失败 4 次，40 秒后重试',
      '机器人：飞书连接已连续失败 8 次，5 分钟后重试',
    ]);
    assert.deepEqual(f.logged('已连接'), ['机器人 已连接']);
    assert.equal(f.connected.length, 1);
  } finally {
    await f.platforms.stop(f.a.id);
    f.close();
  }
});
test('disabling an app while its retry waits cancels the retry', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = connectFixture([Error('timeout of 10000ms exceeded'), undefined]);
  try {
    await assert.rejects(f.platforms.start(f.a), /飞书连接失败/);
    await f.platforms.setEnabled(f.a, false);
    await pass(t, 3600_000);
    assert.equal(f.attempts(), 1);
    assert.equal(f.connection(), 'disabled');
    assert.equal(f.platforms.runtime.has(f.a.id), false);
  } finally {
    f.close();
  }
});
test('a retry of a connection that was stopped and replaced does nothing, even when its attempt was under way', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const f = connectFixture([Error('timeout of 10000ms exceeded'), held, undefined]);
  try {
    await assert.rejects(f.platforms.start(f.a), /飞书连接失败/);
    await pass(t, 5000);
    assert.equal(f.attempts(), 2);
    // The app is stopped while the retry waits for Feishu, and started again with a new channel, which connects.
    await f.platforms.stop(f.a.id);
    await f.platforms.start(f.a);
    release();
    await pass(t, 3600_000);
    assert.equal(f.attempts(), 3);
    assert.deepEqual(
      f.channels.map((c) => c.up),
      [false, true],
    );
    assert.equal(f.connection(), 'connected');
    assert.deepEqual(f.logged('已连接'), ['机器人 已连接']);
    assert.deepEqual(f.logged('连续失败'), []);
  } finally {
    await f.platforms.stop(f.a.id);
    f.close();
  }
});
test('starting an app while its retry waits connects at once, and the retry that waited does not follow', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = connectFixture([Error('timeout of 10000ms exceeded'), undefined]);
  try {
    await assert.rejects(f.platforms.start(f.a), /飞书连接失败/);
    await f.platforms.start(f.a);
    assert.equal(f.connection(), 'connected');
    await pass(t, 3600_000);
    assert.equal(f.attempts(), 2);
    assert.deepEqual(f.logged('已连接'), ['机器人 已连接']);
  } finally {
    await f.platforms.stop(f.a.id);
    f.close();
  }
});
test('enabling a disabled app in the console reports a failed connect and leaves the app disabled, without retrying', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = connectFixture([Error('timeout of 10000ms exceeded'), undefined], { enabled: false });
  try {
    await assert.rejects(f.platforms.setEnabled(f.a, true), /飞书连接失败，请检查应用配置/);
    assert.equal(f.a.enabled, false);
    await pass(t, 3600_000);
    assert.equal(f.attempts(), 1);
    assert.equal(f.connection(), 'disabled');
  } finally {
    await f.platforms.stop(f.a.id);
    f.close();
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
