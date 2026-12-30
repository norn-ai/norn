// Tests of owner-channel-client.ts (see package.json); run with node --test.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadOwnerChannel, ownerChannelMethods, parseOwnerChannel } from './owner-channel-client.ts';
import type { OwnerChannel } from './owner-channel.ts';

const file = '/etc/bridge/client.json';
const sent = { messageId: 's1', at: 5, owner: '所有者账号' };

// A channel whose methods record what they were asked, and answer fixed things.
function fakeChannel(extra: Partial<OwnerChannel> = {}) {
  const calls: [string, unknown][] = [];
  const channel: OwnerChannel = {
    name: 'fake-chat',
    message: async (p) => {
      calls.push(['message', p]);
      return {
        chatId: 'c1',
        chatName: '群',
        chatType: 'group',
        messageId: p.messageId,
        sender: { id: 'u', name: 'n' },
        at: 1,
        text: 't',
      };
    },
    chat: async (p) => {
      calls.push(['chat', p]);
      return { chatId: p.chatId, chatName: '群', chatType: 'group' };
    },
    reply: async (p) => {
      calls.push(['reply', p]);
      return sent;
    },
    send: async (p) => {
      calls.push(['send', p]);
      return sent;
    },
    image: async (p) => {
      calls.push(['image', p]);
      return { messageId: 'i1' };
    },
    file: async (p) => {
      calls.push(['file', p]);
      return { messageId: null };
    },
    ...extra,
  };
  return { channel, calls };
}

// A module file in a new directory, with source as its text.
function moduleFile(source: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-channel-'));
  const module = path.join(dir, 'channel.mjs');
  fs.writeFileSync(module, source);
  return { dir, module };
}
const goodSource = `export default (settings) => ({
  name: 'fake-chat',
  settings,
  message: async () => ({}),
  chat: async () => ({}),
  reply: async () => ({}),
  send: async () => ({}),
  image: async () => ({}),
  file: async () => ({}),
});\n`;

test('the config entry names a module by an absolute path or one under the home directory, and passes its settings on; settings may be left out', () => {
  assert.deepEqual(parseOwnerChannel(file, { module: '/srv/channel.ts', settings: { token: 'x' } }), {
    module: '/srv/channel.ts',
    settings: { token: 'x' },
  });
  assert.deepEqual(parseOwnerChannel(file, { module: '~/channel.ts' }), { module: '~/channel.ts', settings: {} });
  const shape = `配置文件 ${file} 的 ownerChannel 必须是 {"module": 模块文件的路径, "settings": {…}}`;
  const where = `配置文件 ${file} 的 ownerChannel.module 必须是模块文件的绝对路径或 ~/ 开头的路径`;
  for (const [entry, error] of [
    ['channel.ts', shape],
    [null, shape],
    [[], shape],
    [{ module: 3 }, where],
    [{}, where],
    [{ module: 'channel.ts' }, where],
    [{ module: '/srv/channel.ts', settings: 'x' }, `配置文件 ${file} 的 ownerChannel.settings 必须是对象`],
  ] satisfies [unknown, string][])
    assert.throws(() => parseOwnerChannel(file, entry), { message: error });
});

test('a module is imported from its file, and creates the channel from the settings; a path under the home directory is expanded', async () => {
  const { dir, module } = moduleFile(goodSource);
  try {
    const channel = (await loadOwnerChannel({ module, settings: { token: 'x' } })) as OwnerChannel & {
      settings: unknown;
    };
    assert.equal(channel.name, 'fake-chat');
    assert.deepEqual(channel.settings, { token: 'x' });
    const home = path.join(dir, 'home');
    fs.mkdirSync(home);
    fs.copyFileSync(module, path.join(home, 'again.mjs'));
    assert.equal((await loadOwnerChannel({ module: '~/again.mjs', settings: {} }, home)).name, 'fake-chat');
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test('a module that is missing, throws, has no function as its default export, or makes a channel that is not whole or is badly named stops the client with a reason', async () => {
  const entries = [
    ['no such file', undefined, /没能加载所有者通道的模块 .*gone\.mjs：/],
    ['throws', `export default () => { throw Error('设置不对'); };`, /没能加载所有者通道的模块 .*：设置不对/],
    ['not a function', `export default 3;`, /的默认导出必须是创建通道的函数/],
    ['no name', `export default () => ({});`, /的通道缺少 name/],
    ['bad name', goodSource.replace('fake-chat', 'Fake Chat'), /的通道名 Fake Chat 不合法/],
    ['no send', goodSource.replace('send:', 'sent:'), /的通道缺少 send 方法/],
  ] as const;
  for (const [label, source, error] of entries) {
    const { dir, module } = moduleFile(source ?? '');
    try {
      const target = source === undefined ? path.join(dir, 'gone.mjs') : module;
      await assert.rejects(loadOwnerChannel({ module: target, settings: {} }), { message: error }, label);
    } finally {
      fs.rmSync(dir, { recursive: true });
    }
  }
});

test('the link methods call the channel with their params and resolve to what it answers', async () => {
  const { channel, calls } = fakeChannel({
    docAccess: async () => ({ docs: [] }),
    docAccessAt: async ({ links }) => ({ docs: links.map((url) => ({ url, title: '方案', granted: true })) }),
  });
  const methods = ownerChannelMethods(channel);
  assert.equal((await methods.ownerMessage({ messageId: 'm1' })).messageId, 'm1');
  assert.deepEqual(await methods.ownerChat({ chatId: 'c1' }), { chatId: 'c1', chatName: '群', chatType: 'group' });
  const text = { clientId: 'k', text: 'hi', mentions: [] };
  assert.deepEqual(await methods.ownerReply({ messageId: 'm1', ...text, thread: true }), sent);
  assert.deepEqual(await methods.ownerSend({ chatId: 'c1', ...text, timeoutMs: 50 }), sent);
  assert.deepEqual(
    await methods.ownerImage({ chatId: 'c1', clientId: 'k', name: 'a.png', mimeType: 'image/png', data: 'AA==' }),
    {
      messageId: 'i1',
    },
  );
  assert.deepEqual(await methods.ownerFile({ chatId: 'c1', clientId: 'k', name: 'a.pdf', data: 'AA==' }), {
    messageId: null,
  });
  assert.deepEqual(await methods.ownerDocAccess({ messageId: 's1', role: 'view' }), { docs: [] });
  assert.deepEqual(
    await methods.ownerDocAccessAt({ chatId: 'c1', at: 1, links: ['https://a.example/d'], role: 'view' }),
    {
      docs: [{ url: 'https://a.example/d', title: '方案', granted: true }],
    },
  );
  assert.deepEqual(
    calls.map(([name]) => name),
    ['message', 'chat', 'reply', 'send', 'image', 'file'],
  );
  assert.deepEqual(calls[3], ['send', { chatId: 'c1', ...text, timeoutMs: 50 }]);
});

test('a channel without docAccess refuses it, and a client without a channel answers every method with channel_unconfigured', async () => {
  const methods = ownerChannelMethods(fakeChannel().channel);
  await assert.rejects(Promise.resolve(methods.ownerDocAccess({ messageId: 's1', role: 'view' })), {
    code: 'channel_refused',
    message: '这个所有者通道不能开放文档权限',
  });
  await assert.rejects(Promise.resolve(methods.ownerDocAccessAt({ chatId: 'c1', at: 1, links: [], role: 'view' })), {
    code: 'channel_refused',
    message: '这个所有者通道不能给不经它发出的消息开放文档权限',
  });
  const none = ownerChannelMethods(undefined);
  const params = {
    chatId: 'c',
    messageId: 'm',
    clientId: 'k',
    text: 't',
    mentions: [],
    name: 'n',
    mimeType: 'image/png',
    data: 'AA==',
    role: 'view',
  } as const;
  for (const name of [
    'ownerMessage',
    'ownerChat',
    'ownerReply',
    'ownerSend',
    'ownerImage',
    'ownerFile',
    'ownerDocAccess',
    'ownerDocAccessAt',
  ] as const)
    await assert.rejects(
      Promise.resolve((none[name] as (p: object) => unknown)(params)),
      { code: 'channel_unconfigured', message: '这台机器的 Bridge 客户端没有配置所有者通道' },
      name,
    );
});
