import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { Store } from '../server/storage.ts';
import type { App, Binding } from './contracts.ts';
import {
  type ApiRequest,
  assert,
  atOnce,
  fakeChannel,
  type Handlers,
  platformFixture,
  registered,
  route,
  startSynced,
} from '../testing/fixtures.ts';
// The names of bindings: a group's name in Feishu, which Bridge keeps current, and 私聊 for a direct chat.
function namesFixture(
  chats: Record<string, string | Error | Promise<string>>,
  commands: object[] | Promise<object[]> = registered,
) {
  const raw: Handlers = {},
    asked: string[] = [],
    requests: ApiRequest[] = [];
  const channel = {
    on() {},
    onRawEvent: (type: string, fn: Handlers[string]) => {
      raw[type] = fn;
    },
    connect: async () => {},
    disconnect: async () => {},
    getConnectionStatus: () => ({ state: 'connected' }),
    getChatInfo: async (id: string) => {
      asked.push(id);
      const c = chats[id];
      if (c instanceof Error) throw c;
      return { chatId: id, name: await c, chatType: 'group' };
    },
    rawClient: {
      request: async (o: ApiRequest) => {
        if (o.url === '/open-apis/bot/v3/info') return { code: 0, bot: { app_name: '机器人', open_id: 'ou_bot' } };
        requests.push(o);
        return { items: await commands };
      },
    },
  };
  const f = platformFixture({ channelFactory: () => fakeChannel(channel) });
  const a = {
    id: 'app-1',
    name: '机器人',
    appId: 'cli_test',
    appSecret: 'secret',
    domain: 'feishu',
    allowedUsers: ['ou_user'],
    enabled: true,
  } as App;
  const chat = (id: string, chatId: string, chatType: Binding['chatType'], name = '飞书群聊'): Binding => ({
    ...route,
    id,
    appId: 'app-1',
    chatId,
    chatType,
    name,
    ...(chatType === 'p2p' && { defaultProjectId: undefined }),
  });
  f.store.data.apps = [a];
  return { ...f, a, raw, asked, requests, chat };
}
const chatEvent = (chatId: string, after: object) => ({
  event_type: 'im.chat.updated_v1',
  chat_id: chatId,
  after_change: after,
  before_change: {},
});
test('connecting takes the name of each group binding of the app from Feishu and calls every direct chat 私聊; a group whose name cannot be read keeps its name and one line says so', async () => {
  const f = namesFixture({
    oc_g1: 'Webapp 项目群',
    oc_g2: Error('Request failed with status code 400'),
    oc_g3: '  ' + '长'.repeat(70) + '  ',
  });
  try {
    f.store.data.bindings = [
      f.chat('b1', 'oc_g1', 'group'),
      f.chat('b2', 'oc_g2', 'group', '旧的群名'),
      f.chat('b3', 'oc_dm', 'p2p'),
      f.chat('b4', 'oc_g3', 'group'),
      { ...f.chat('b5', 'oc_g1', 'group'), appId: 'other' },
    ];
    await startSynced(f.platforms, f.a);
    assert.deepEqual(
      f.store.data.bindings.map((b) => b.name),
      ['Webapp 项目群', '旧的群名', '私聊', '长'.repeat(60), '飞书群聊'],
    );
    assert.deepEqual(f.asked, ['oc_g1', 'oc_g2', 'oc_g3']);
    assert.deepEqual(
      new Store(f.dir).data.bindings.map((b) => b.name),
      f.store.data.bindings.map((b) => b.name),
    );
    assert.deepEqual(
      f.store.data.logs.filter((l) => l.kind === '会话绑定' && l.level === 'info').map((l) => [l.level, l.message]),
      [
        ['info', '飞书群聊 → Webapp 项目群'],
        ['info', '飞书群聊 → 私聊'],
        ['info', '飞书群聊 → ' + '长'.repeat(60)],
      ],
    );
    assert.deepEqual(
      f.store.data.logs.filter((l) => l.level === 'error').map((l) => l.message),
      ['机器人：1 个会话绑定的名称未能读取，Request failed with status code 400'],
    );
    // Names that are the same already are neither saved nor logged again.
    f.store.data.logs = [];
    await f.platforms.stop('app-1');
    await startSynced(f.platforms, f.a);
    assert.deepEqual(
      f.store.data.logs.filter((l) => l.kind === '会话绑定' && l.level === 'info'),
      [],
    );
  } finally {
    f.close();
  }
});
test('a group that is renamed in Feishu is renamed in its binding, from the chat updated event of the app; a change of anything but the name, another chat, a direct chat or an empty name changes nothing', async () => {
  const f = namesFixture({});
  try {
    f.store.data.bindings = [
      f.chat('b1', 'oc_g1', 'group', '旧群名'),
      f.chat('b2', 'oc_g2', 'group', '另一个群'),
      f.chat('b3', 'oc_dm', 'p2p', '私聊'),
    ];
    f.store.save();
    await startSynced(f.platforms, f.a);
    assert.deepEqual(Object.keys(f.raw), ['im.chat.updated_v1']);
    f.store.data.logs = [];
    await f.raw['im.chat.updated_v1'](chatEvent('oc_g1', { name: '新群名' }));
    assert.deepEqual(
      f.store.data.bindings.map((b) => b.name),
      ['新群名', '另一个群', '私聊'],
    );
    assert.deepEqual(
      new Store(f.dir).data.bindings.map((b) => b.name),
      ['新群名', '另一个群', '私聊'],
    );
    assert.deepEqual(
      f.store.data.logs.map((l) => [l.kind, l.message]),
      [['会话绑定', '旧群名 → 新群名']],
    );
    for (const evt of [
      chatEvent('oc_g1', { description: 'x' }),
      chatEvent('oc_g1', { name: ' ' }),
      chatEvent('oc_g1', { name: 7 }),
      chatEvent('oc_other', { name: '别的群' }),
      chatEvent('oc_dm', { name: '私聊改名' }),
      { chat_id: 'oc_g1' },
      {},
    ])
      await f.raw['im.chat.updated_v1'](evt);
    assert.deepEqual(
      f.store.data.bindings.map((b) => b.name),
      ['新群名', '另一个群', '私聊'],
    );
    assert.equal(f.store.data.logs.length, 1);
    await f.platforms.stop('app-1');
    await f.raw['im.chat.updated_v1'](chatEvent('oc_g1', { name: '停用后' }));
    assert.equal(f.store.data.bindings[0].name, '新群名');
  } finally {
    f.close();
  }
});
test('the name of a chat comes from Feishu through the connected channel; without a connection it fails', async () => {
  const f = namesFixture({ oc_g1: 'Webapp 项目群', oc_empty: undefined as unknown as string });
  try {
    await assert.rejects(f.platforms.chatName(f.a, 'oc_g1'), /飞书未连接/);
    await startSynced(f.platforms, f.a);
    f.asked.length = 0;
    assert.equal(await f.platforms.chatName(f.a, 'oc_g1'), 'Webapp 项目群');
    assert.equal(await f.platforms.chatName(f.a, 'oc_empty'), undefined);
    assert.deepEqual(f.asked, ['oc_g1', 'oc_empty']);
  } finally {
    f.close();
  }
});
// The names of the groups take one request each and the slash commands several more, so an app with many groups syncs for minutes when Feishu
// is slow.
for (const change of ['disabled', 'removed']) {
  test(`an app whose groups are still being named is enabled already, and is ${change} at once; a name that comes later changes nothing`, async () => {
    const name = Promise.withResolvers<string>();
    const f = namesFixture({ oc_g1: name.promise, oc_g2: '第二个群' });
    const connected: App[] = [];
    f.platforms.onConnected = (a) => connected.push(a);
    f.a.enabled = false;
    f.store.data.bindings = [f.chat('b1', 'oc_g1', 'group', '旧群名'), f.chat('b2', 'oc_g2', 'group', '旧的群名')];
    f.store.save();
    try {
      await atOnce(f.platforms.setEnabled(f.a, true));
      assert.equal(f.a.enabled, true);
      assert.deepEqual(f.asked, ['oc_g1']);
      if (change === 'disabled') await atOnce(f.platforms.setEnabled(f.a, false));
      else {
        // Only an app without bindings can be removed.
        f.store.data.bindings = [];
        await atOnce(f.platforms.remove(f.a.id));
      }
      const before = structuredClone(f.store.data);
      name.resolve('新群名');
      await setImmediate();
      assert.deepEqual(f.store.data, before);
      assert.deepEqual([f.asked, f.requests, connected], [['oc_g1'], [], []]);
    } finally {
      f.close();
    }
  });
}
test('a binding that was removed while its group is being named is not named', async () => {
  const name = Promise.withResolvers<string>();
  const f = namesFixture({ oc_g1: name.promise });
  f.store.data.bindings = [f.chat('b1', 'oc_g1', 'group', '旧群名')];
  try {
    await atOnce(f.platforms.start(f.a));
    f.platforms.removeBinding('b1');
    name.resolve('新群名');
    await setImmediate();
    assert.deepEqual(
      f.store.data.logs.filter((l) => l.kind === '会话绑定'),
      [],
    );
  } finally {
    await f.platforms.stop(f.a.id);
    f.close();
  }
});
test('an app whose slash commands are still being read is disabled at once, and no command is registered for it later', async () => {
  const commands = Promise.withResolvers<object[]>();
  const f = namesFixture({}, commands.promise);
  try {
    await atOnce(f.platforms.start(f.a));
    await setImmediate();
    assert.equal(f.requests.length, 1);
    await atOnce(f.platforms.setEnabled(f.a, false));
    const before = structuredClone(f.store.data);
    commands.resolve([]);
    await setImmediate();
    assert.equal(f.requests.length, 1);
    assert.deepEqual(f.store.data, before);
  } finally {
    f.close();
  }
});
