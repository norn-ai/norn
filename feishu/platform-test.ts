import test from 'node:test';
import { Store } from '../server/storage.ts';
import { Readable } from 'node:stream';
import {
  normalizeApp,
  routable,
  supported,
  forwardable,
  channelCache,
  isRootWithdrawn,
  transient,
} from './platform.ts';
import { normalize } from '@larksuite/channel';
import type { App } from './contracts.ts';
import type { TriggerMessage } from '../schedules/contracts.ts';
import type { NormalizedMessage, LarkChannelOptions } from '@larksuite/channel';
import {
  allowed,
  type ApiRequest,
  assert,
  fakeChannel,
  type Handlers,
  imageOf,
  inbound,
  platformFixture,
  route,
  routeConfig,
  routeProject,
  runtimeOf,
  sticker,
  type Thrown,
} from '../testing/fixtures.ts';
const imageMessage = { ...inbound, messageId: 'om_image', ...imageOf('img_1') },
  stickerMessage = { ...inbound, messageId: 'om_sticker', ...sticker };
// A response body that counts its reads; chunks are strings or buffers.
function body(chunks: string[]) {
  const s: Readable & { reads: number } = Object.assign(
    new Readable({
      read() {
        s.reads++;
        this.push(chunks.length ? Buffer.from(chunks.shift()!) : null);
      },
    }),
    { reads: 0 },
  );
  return s;
}
test('Bridge takes every message of a person; it can forward text, rich text, images and files with content of at most 16000 characters, and no other kind; mentions are left to topic handling', async () => {
  const raw: Parameters<typeof normalize>[0] = {
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_user' } },
    message: {
      message_id: 'om_message',
      chat_id: 'oc_1',
      chat_type: 'group',
      root_id: 'om_root',
      message_type: 'text',
      content: '{"text":"@_user_1 hi"}',
      mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'bot' }],
    },
  };
  const e = await normalize(raw, { botIdentity: { openId: 'ou_bot', name: 'bot' } }),
    of = (message_type: string, content: object) =>
      normalize(
        { ...raw, message: { ...raw.message, message_type, content: JSON.stringify(content) } },
        { botIdentity: { openId: 'ou_bot', name: 'bot' } },
      );
  assert.equal(e.content.trim(), 'hi');
  assert.equal(e.chatType, 'group');
  assert.equal(e.mentionedBot, true);
  assert.equal(routable(e), true);
  assert.equal(routable({ ...e, senderType: 'bot' }), false);
  assert.equal(routable({ ...e, senderId: '' }), false);
  const other = await normalize(
    {
      ...raw,
      message: { ...raw.message, mentions: [{ key: '@_user_1', id: { open_id: 'ou_other' }, name: 'other' }] },
    },
    { botIdentity: { openId: 'ou_bot', name: 'bot' } },
  );
  assert.equal(other.mentionedBot, false);
  assert.equal(routable(other), true);
  const dm = await normalize(
    { ...raw, message: { ...raw.message, chat_type: 'p2p', root_id: undefined, mentions: [] } },
    { botIdentity: { openId: 'ou_bot', name: 'bot' } },
  );
  assert.equal(dm.chatType, 'p2p');
  assert.equal(routable(dm), true);
  const kinds = (x: NormalizedMessage) => [routable(x), supported(x), forwardable(x)];
  const image = await of('image', { image_key: 'img_1' }),
    file = await of('file', { file_key: 'file_1', file_name: 'a.pdf' }),
    post = await of('post', {
      content: [
        [
          { tag: 'text', text: '看图' },
          { tag: 'img', image_key: 'img_2' },
        ],
      ],
    });
  assert.deepEqual(
    [image.resources, file.resources, post.resources],
    [
      [{ type: 'image', fileKey: 'img_1' }],
      [{ type: 'file', fileKey: 'file_1', fileName: 'a.pdf' }],
      [{ type: 'image', fileKey: 'img_2' }],
    ],
  );
  for (const x of [e, dm, image, file, post]) assert.deepEqual(kinds(x), [true, true, true], x.rawContentType);
  // Stickers, merged forwards, cards and every other kind carry nothing Bridge can hand to an agent, whatever their content.
  for (const [type, content] of [
    ['sticker', { file_key: 'stk_1' }],
    ['merge_forward', {}],
    ['interactive', { elements: [] }],
    ['audio', { file_key: 'file_a' }],
    ['media', { file_key: 'file_v' }],
    ['share_chat', { chat_id: 'oc_x' }],
  ] satisfies [string, object][]) {
    const x = await of(type, content);
    assert.ok(x.content, type);
    assert.deepEqual(kinds(x), [true, false, false], type);
  }
  // Only the mention, blank, or more than 16000 characters: nothing to forward.
  const mention = await of('text', { text: '@_user_1' });
  assert.equal(mention.content, '');
  assert.deepEqual(kinds(mention), [true, true, false]);
  assert.equal(forwardable({ ...e, content: '  ' }), false);
  assert.equal(forwardable({ ...e, content: 'x'.repeat(16000) }), true);
  assert.equal(forwardable({ ...e, content: 'x'.repeat(16001) }), false);
  assert.equal(forwardable({ ...e, senderType: 'bot' } as NormalizedMessage), true);
});
test('secrets are preserved only for the same application and are not part of the app status', () => {
  const old = { id: 'a', appId: 'cli_old', appSecret: 'saved' } as App;
  assert.equal(normalizeApp({ name: 'bot', appId: 'cli_old', allowedUsers: [] }, old).appSecret, 'saved');
  assert.throws(() => normalizeApp({ name: 'bot', appId: 'cli_new', allowedUsers: [] }, old));
  const f = platformFixture();
  try {
    assert.ok(!('appSecret' in JSON.parse(JSON.stringify(f.platforms.status({ ...old, allowedUsers: [] })))));
  } finally {
    f.close();
  }
});
test('a routed message goes to the topic handler with its app and binding, whether or not it mentions the bot', () => {
  const f = platformFixture();
  try {
    f.store.data.bindings = [{ ...route, requireMention: true }];
    f.platforms.receive(allowed, inbound);
    assert.deepEqual(f.messages, [[allowed, f.store.data.bindings[0], inbound]]);
    assert.deepEqual(f.store.data.logs, []);
  } finally {
    f.close();
  }
});
test('messages from outside the allowlist, to a disabled app or from a bot are not passed on; a bound chat gets what can be forwarded and the kinds that cannot, but no empty or overlong message', () => {
  const f = platformFixture();
  try {
    f.store.data.bindings = [route];
    const dm: NormalizedMessage = { ...inbound, chatId: 'oc_2', chatType: 'p2p' };
    const dropped: [App, NormalizedMessage][] = [
      [allowed, { ...inbound, senderId: 'ou_other' }],
      [allowed, { ...dm, senderId: 'ou_other' }],
      [{ ...allowed, enabled: false }, inbound],
      [{ ...allowed, enabled: false }, dm],
      [allowed, { ...dm, senderType: 'bot' }],
      [allowed, { ...imageMessage, senderType: 'bot' }],
      [allowed, { ...inbound, content: '  ' }],
      [allowed, { ...inbound, content: 'x'.repeat(16001) }],
    ];
    // Each is a message of its own, with an id of its own, as Feishu gives it.
    dropped.forEach(([app, msg], i) => f.platforms.receive(app, { ...msg, messageId: `om_dropped_${i}` }));
    assert.deepEqual([f.messages, f.unbound], [[], []]);
    // A sticker goes on whatever its content, so that the topic handler can say that it is not supported.
    for (const msg of [imageMessage, stickerMessage, { ...stickerMessage, messageId: 'om_empty_sticker', content: '' }])
      f.platforms.receive(allowed, msg);
    assert.deepEqual(
      f.messages.map(([a, b, msg]) => [a.id, b.id, msg.messageId]),
      [
        ['a', 'b', 'om_image'],
        ['a', 'b', 'om_sticker'],
        ['a', 'b', 'om_empty_sticker'],
      ],
    );
    assert.deepEqual(f.unbound, []);
  } finally {
    f.close();
  }
});
test('a message that only mentions the bot, whose content the SDK left empty, goes on when it is in a thread, and not at the root of the chat or without the mention', () => {
  const f = platformFixture();
  try {
    f.store.data.bindings = [{ ...route, requireMention: true }];
    const bare = { ...inbound, content: '', mentionedBot: true };
    for (const msg of [
      // Nothing to refer to at the root of the chat, and no request without the mention.
      { ...bare, messageId: 'om_root_level' },
      { ...bare, messageId: 'om_no_mention', rootId: 'om_root', mentionedBot: false },
      // Kinds that Bridge cannot forward are answered as before, whatever the content.
      { ...bare, messageId: 'om_sticker', rootId: 'om_root', rawContentType: 'sticker' },
      { ...bare, messageId: 'om_in_thread', rootId: 'om_root' },
    ])
      f.platforms.receive(allowed, msg);
    assert.deepEqual(
      f.messages.map(([, , msg]) => msg.messageId),
      ['om_sticker', 'om_in_thread'],
    );
  } finally {
    f.close();
  }
});
test('a chat without a binding asks for one on any direct message and on any group message that mentions the bot, whether empty, with an image or of a kind Bridge cannot forward; a disabled binding blocks both', () => {
  const f = platformFixture();
  try {
    f.store.data.bindings = [route, { ...route, id: 'off', chatId: 'oc_off', enabled: false }];
    const dm: NormalizedMessage = { ...inbound, chatId: 'oc_dm', chatType: 'p2p' },
      group: NormalizedMessage = { ...inbound, chatId: 'oc_group', chatType: 'group', mentionedBot: false },
      mentioned = { ...group, messageId: 'om_2', mentionedBot: true };
    for (const [app, msg] of [
      [allowed, dm],
      [allowed, group],
      [allowed, mentioned],
      [allowed, { ...mentioned, chatId: 'oc_off' }],
      [allowed, { ...dm, chatId: 'oc_off' }],
      [
        { ...allowed, id: 'other' },
        { ...inbound, chatType: 'p2p' },
      ],
    ] satisfies [App, NormalizedMessage][])
      f.platforms.receive(app, msg);
    assert.deepEqual(f.unbound, [
      [allowed, dm],
      [allowed, mentioned],
      [
        { ...allowed, id: 'other' },
        { ...inbound, chatType: 'p2p' },
      ],
    ]);
    assert.deepEqual(f.messages, []);
    // Only the mention, an image, a sticker: in a direct chat, or in a group with the mention.
    const variants = (msg: NormalizedMessage) => [
      { ...msg, messageId: msg.messageId + '-empty', content: '' },
      {
        ...imageMessage,
        chatId: msg.chatId,
        chatType: msg.chatType,
        mentionedBot: msg.mentionedBot,
        messageId: msg.messageId + '-image',
      },
      {
        ...stickerMessage,
        chatId: msg.chatId,
        chatType: msg.chatType,
        mentionedBot: msg.mentionedBot,
        messageId: msg.messageId + '-sticker',
      },
    ];
    f.unbound.length = 0;
    for (const msg of [dm, group, mentioned].flatMap(variants)) f.platforms.receive(allowed, msg);
    assert.deepEqual(
      f.unbound.map(([, msg]) => msg.messageId),
      ['om_1-empty', 'om_1-image', 'om_1-sticker', 'om_2-empty', 'om_2-image', 'om_2-sticker'],
    );
    assert.deepEqual(f.messages, []);
  } finally {
    f.close();
  }
});
test('platform channels handle messages, card clicks, group renames and connection events, acknowledge entry into a direct chat, take clicks in their own queue and never retry a send', () => {
  let options!: LarkChannelOptions;
  const handlers: Handlers = {},
    raw: Handlers = {},
    f = platformFixture({
      channelFactory: (o) => {
        options = o;
        return fakeChannel({
          on: (name: string, fn: Handlers[string]) => {
            handlers[name] = fn;
          },
          onRawEvent: (type: string, fn: Handlers[string]) => {
            raw[type] = fn;
          },
        });
      },
    });
  try {
    f.platforms.channel({
      id: 'a',
      name: 'bot',
      appId: 'cli_test',
      appSecret: 'private',
      allowedUsers: ['ou_owner'],
      domain: 'feishu',
    } as App);
    assert.deepEqual(Object.keys(handlers).sort(), ['cardAction', 'error', 'message', 'reconnected', 'reconnecting']);
    const entered = 'im.chat.access_event.bot_p2p_chat_entered_v1';
    assert.deepEqual(Object.keys(raw).sort(), [entered, 'im.chat.updated_v1']);
    const errors = () => f.store.data.logs.filter((l) => l.level === 'error').length;
    const before = errors();
    raw[entered]({ event_type: entered, chat_id: 'oc_1' });
    assert.deepEqual(f.messages, []);
    assert.equal(errors(), before);
    handlers.error(Error('connection lost'));
    assert.equal(errors(), before + 1);
    assert.deepEqual(options.outbound, { retry: { maxAttempts: 1 } });
    // A click must not wait behind the chat's messages.
    assert.deepEqual(options.safety!.chatQueue, { enabled: true, mergeWhileBusy: false, cardActions: 'separate' });
  } finally {
    f.close();
  }
});
test('replies go into the topic thread as a card through the raw reply OpenAPI, resolve to their message id and fail without a connected channel; cards are updated the same way', async () => {
  const f = platformFixture(),
    requests: ApiRequest[] = [],
    updates: unknown[][] = [];
  try {
    await assert.rejects(f.platforms.reply(allowed, 'oc_1', 'om_1', { card: { schema: '2.0' } }), /飞书未连接/);
    await assert.rejects(f.platforms.updateCard(allowed, 'om_card', { schema: '2.0' }), /飞书未连接/);
    f.platforms.runtime.set(
      'a',
      runtimeOf({
        getConnectionStatus: () => ({ state: 'connected' }),
        rawClient: {
          request: async (o: ApiRequest) => {
            requests.push(o);
            return { code: 0, data: { message_id: 'om_r' + requests.length } };
          },
        },
        updateCard: async (...args: unknown[]) => {
          updates.push(args);
        },
      }),
    );
    assert.equal(await f.platforms.reply(allowed, 'oc_1', 'om_1', { card: { schema: '2.0' } }), 'om_r1');
    assert.equal(await f.platforms.reply(allowed, 'oc_1', 'om_1', { card: { schema: '2.0', body: {} } }), 'om_r2');
    assert.deepEqual(requests, [
      {
        method: 'POST',
        url: '/open-apis/im/v1/messages/om_1/reply',
        data: { content: JSON.stringify({ schema: '2.0' }), msg_type: 'interactive', reply_in_thread: true },
      },
      {
        method: 'POST',
        url: '/open-apis/im/v1/messages/om_1/reply',
        data: {
          content: JSON.stringify({ schema: '2.0', body: {} }),
          msg_type: 'interactive',
          reply_in_thread: true,
        },
      },
    ]);
    assert.equal(await f.platforms.updateCard(allowed, 'om_r2', { schema: '2.0', body: {} }), undefined);
    assert.deepEqual(updates, [['om_r2', { schema: '2.0', body: {} }]]);
  } finally {
    f.close();
  }
});
test('a reply whose root message was withdrawn rejects as Feishu answered it, instead of channel.send falling back to a plain top-level message in the chat', async () => {
  const f = platformFixture(),
    requests: ApiRequest[] = [];
  try {
    f.platforms.runtime.set(
      'a',
      runtimeOf({
        getConnectionStatus: () => ({ state: 'connected' }),
        rawClient: {
          request: async (o: ApiRequest) => {
            requests.push(o);
            throw Object.assign(Error('request failed'), {
              response: { status: 400, data: { code: 230011, msg: 'The message was withdrawn.' } },
            });
          },
        },
      }),
    );
    await assert.rejects(
      f.platforms.reply(allowed, 'oc_1', 'om_1', { card: { schema: '2.0' } }),
      (e: unknown) => isRootWithdrawn(e) && e instanceof Error && (e as { code?: unknown }).code === 230011,
    );
    // Only the reply itself was called: no fallback request without replyTo went out to post a plain message.
    assert.equal(requests.length, 1);
  } finally {
    f.close();
  }
});
test('a reply that carries a uuid asks Feishu to post one message for every request with it, so that it can be sent again', async () => {
  const f = platformFixture(),
    requests: ApiRequest[] = [];
  try {
    f.platforms.runtime.set(
      'a',
      runtimeOf({
        getConnectionStatus: () => ({ state: 'connected' }),
        rawClient: {
          request: async (o: ApiRequest) => {
            requests.push(o);
            return { code: 0, data: { message_id: 'om_r' + requests.length } };
          },
        },
      }),
    );
    await f.platforms.reply(allowed, 'oc_1', 'om_1', { card: { schema: '2.0' } }, { uuid: 'n-1' });
    assert.deepEqual(requests[0].data, {
      content: JSON.stringify({ schema: '2.0' }),
      msg_type: 'interactive',
      reply_in_thread: true,
      uuid: 'n-1',
    });
  } finally {
    f.close();
  }
});
test('a message to a chat or to a person that carries a uuid asks Feishu to send one message for every request with it', async () => {
  const f = platformFixture(),
    requests: ApiRequest[] = [];
  try {
    f.platforms.runtime.set(
      'a',
      runtimeOf({
        getConnectionStatus: () => ({ state: 'connected' }),
        rawClient: {
          request: async (o: ApiRequest) => {
            requests.push(o);
            return { code: 0, data: { message_id: 'om_s' + requests.length } };
          },
        },
      }),
    );
    const card = { schema: '2.0' };
    assert.equal(await f.platforms.send(allowed, 'oc_1', { card }, { uuid: 'n-1' }), 'om_s1');
    assert.equal(await f.platforms.send(allowed, 'ou_1', { card }, { uuid: 'n-2' }), 'om_s2');
    const sent = (receiveIdType: string, to: string, uuid: string) => ({
      method: 'POST',
      url: '/open-apis/im/v1/messages',
      params: { receive_id_type: receiveIdType },
      data: { receive_id: to, msg_type: 'interactive', content: JSON.stringify(card), uuid },
    });
    assert.deepEqual(requests, [sent('chat_id', 'oc_1', 'n-1'), sent('open_id', 'ou_1', 'n-2')]);
  } finally {
    f.close();
  }
});
test('a call to Feishu that was not answered in time, could not reach it or found it busy may pass when made again; one that Feishu refused may not', () => {
  const failed = (fields: object) => Object.assign(Error('x'), fields);
  for (const e of [
    failed({ code: 'ECONNABORTED' }),
    failed({ code: 'ETIMEDOUT' }),
    failed({ code: 'ECONNRESET' }),
    failed({ code: 'ECONNREFUSED' }),
    failed({ code: 'EAI_AGAIN' }),
    failed({ code: 'ERR_NETWORK' }),
    failed({ code: 'send_timeout' }),
    failed({ code: 99991400 }),
    failed({ response: { status: 429 } }),
    failed({ response: { status: 502 } }),
  ])
    assert.equal(transient(e), true, JSON.stringify(e));
  for (const e of [
    Error('飞书未连接'),
    failed({ code: 230011 }),
    failed({ code: 99991672 }),
    failed({ response: { status: 400 } }),
  ])
    assert.equal(transient(e), false, JSON.stringify(e));
});
test('isRootWithdrawn recognizes every shape Feishu uses to say a root message was withdrawn, and nothing else', () => {
  assert.equal(isRootWithdrawn(Object.assign(Error('x'), { code: 10011 })), true);
  assert.equal(isRootWithdrawn(Object.assign(Error('x'), { code: 230011 })), true);
  assert.equal(isRootWithdrawn(Object.assign(Error('x'), { code: 230017 })), true);
  assert.equal(isRootWithdrawn(Object.assign(Error('x'), { code: 230020 })), true);
  assert.equal(isRootWithdrawn(Error('飞书接口错误 10011：The message was withdrawn, ext=…')), true);
  assert.equal(isRootWithdrawn({ response: { data: { msg: 'The message was withdrawn.' } } }), true);
  assert.equal(isRootWithdrawn(Object.assign(Error('x'), { code: 99991672 })), false);
  assert.equal(isRootWithdrawn(Error('飞书未连接')), false);
  assert.equal(isRootWithdrawn(null), false);
});
test('a message of the bot outside any thread goes into the chat as a card without replyTo and resolves to its message id, which can root a topic; it fails without a connected channel', async () => {
  const f = platformFixture(),
    sent: unknown[][] = [];
  try {
    await assert.rejects(f.platforms.send(allowed, 'oc_1', { card: { schema: '2.0' } }), /飞书未连接/);
    f.platforms.runtime.set(
      'a',
      runtimeOf({
        getConnectionStatus: () => ({ state: 'connected' }),
        send: async (...args: unknown[]) => {
          sent.push(args);
          return { messageId: 'om_root' };
        },
      }),
    );
    assert.equal(await f.platforms.send(allowed, 'oc_1', { card: { schema: '2.0' } }), 'om_root');
    assert.deepEqual(sent, [['oc_1', { card: { schema: '2.0' } }]]);
  } finally {
    f.close();
  }
});
test('a card click reaches the card handler with its app, whose answer goes back to Feishu; people outside the allowlist and clicks on a disabled app get a toast', () => {
  const handlers: Handlers = {},
    clicks: unknown[][] = [],
    f = platformFixture({
      channelFactory: () =>
        fakeChannel({
          on: (name: string, fn: Handlers[string]) => {
            handlers[name] = fn;
          },
          onRawEvent() {},
        }),
      onCardAction: (...args) => {
        clicks.push(args);
        return { toast: { type: 'info', content: '正在提交' } };
      },
    });
  try {
    const a: App = { ...allowed, appId: 'cli_test', appSecret: 'private', domain: 'feishu' };
    f.platforms.channel(a);
    const click = (openId: string) => ({
      messageId: 'om_card',
      chatId: 'oc_1',
      operator: { openId },
      action: { tag: 'button', value: { request: 1 } },
    });
    assert.deepEqual(handlers.cardAction(click('ou_user')), { toast: { type: 'info', content: '正在提交' } });
    assert.deepEqual(clicks, [[a, click('ou_user')]]);
    const refused = { toast: { type: 'error', content: '只有机器人的所有者可以操作' } };
    assert.deepEqual(handlers.cardAction(click('ou_other')), refused);
    assert.deepEqual(handlers.cardAction({ ...click('ou_user'), operator: undefined }), refused);
    a.enabled = false;
    assert.deepEqual(handlers.cardAction(click('ou_user')), refused);
    assert.equal(clicks.length, 1);
  } finally {
    f.close();
  }
});
test('message reactions are added and removed through the connected channel and fail without one', async () => {
  const f = platformFixture(),
    calls: unknown[][] = [];
  try {
    await assert.rejects(f.platforms.react(allowed, 'om_1', 'OneSecond'), /飞书未连接/);
    await assert.rejects(f.platforms.unreact(allowed, 'om_1', 'r_1'), /飞书未连接/);
    const channel = {
      getConnectionStatus: () => ({ state: 'reconnecting' }),
      addReaction: async (...args: unknown[]) => {
        calls.push(['add', ...args]);
        return 'r_1';
      },
      removeReaction: async (...args: unknown[]) => {
        calls.push(['remove', ...args]);
      },
    };
    f.platforms.runtime.set('a', runtimeOf(channel));
    await assert.rejects(f.platforms.react(allowed, 'om_1', 'OneSecond'), /飞书未连接/);
    await assert.rejects(f.platforms.unreact(allowed, 'om_1', 'r_1'), /飞书未连接/);
    assert.deepEqual(calls, []);
    channel.getConnectionStatus = () => ({ state: 'connected' });
    assert.equal(await f.platforms.react(allowed, 'om_1', 'OneSecond'), 'r_1');
    assert.equal(await f.platforms.unreact(allowed, 'om_1', 'r_1'), undefined);
    assert.deepEqual(calls, [
      ['add', 'om_1', 'OneSecond'],
      ['remove', 'om_1', 'r_1'],
    ]);
  } finally {
    f.close();
  }
});
test('a resource of a received message is downloaded through the connected channel with its content type; one whose length exceeds the limit is refused before its body is read, and a Feishu error keeps its code', async () => {
  const f = platformFixture(),
    calls: unknown[] = [],
    answers: (() => unknown)[] = [];
  try {
    await assert.rejects(f.platforms.download(allowed, 'om_1', { type: 'image', fileKey: 'img_1' }, 10), /飞书未连接/);
    f.platforms.runtime.set(
      'a',
      runtimeOf({
        getConnectionStatus: () => ({ state: 'connected' }),
        rawClient: {
          im: {
            v1: {
              messageResource: {
                get: async (o: unknown) => {
                  calls.push(o);
                  return answers.shift()!();
                },
              },
            },
          },
        },
      }),
    );
    const ok = body(['ab', 'cd']);
    answers.push(() => ({
      headers: { 'content-type': 'image/PNG; charset=binary', 'content-length': '4' },
      getReadableStream: () => ok,
    }));
    assert.deepEqual(await f.platforms.download(allowed, 'om_1', { type: 'image', fileKey: 'img_1' }, 10), {
      body: Buffer.from('abcd'),
      type: 'image/png',
    });
    assert.deepEqual(calls, [{ path: { message_id: 'om_1', file_key: 'img_1' }, params: { type: 'image' } }]);
    // The length says too much: nothing of the body is read.
    const big = body(['x'.repeat(11)]);
    answers.push(() => ({
      headers: { 'content-type': 'application/pdf', 'content-length': '11' },
      getReadableStream: () => big,
    }));
    await assert.rejects(
      f.platforms.download(allowed, 'om_2', { type: 'file', fileKey: 'file_1', fileName: 'a.pdf' }, 10),
      (e: Thrown) => e.code === 'too_large',
    );
    assert.deepEqual(
      [big.reads, big.destroyed, calls[1]],
      [0, true, { path: { message_id: 'om_2', file_key: 'file_1' }, params: { type: 'file' } }],
    );
    // Without a length, or with a wrong one, the body counts as it comes.
    for (const headers of [{}, { 'content-length': '3' }]) {
      const s = body(['123456', '78901']);
      answers.push(() => ({ headers, getReadableStream: () => s }));
      await assert.rejects(
        f.platforms.download(allowed, 'om_3', { type: 'image', fileKey: 'img_3' }, 10),
        (e: Thrown) => e.code === 'too_large',
        JSON.stringify(headers),
      );
      assert.equal(s.destroyed, true);
    }
    const exact = body(['1234567890']);
    answers.push(() => ({ headers: {}, getReadableStream: () => exact }));
    assert.deepEqual(await f.platforms.download(allowed, 'om_4', { type: 'image', fileKey: 'img_4' }, 10), {
      body: Buffer.from('1234567890'),
      type: '',
    });
    // Feishu answers an error with a JSON body, which the stream response carries as a stream.
    answers.push(() => {
      throw Object.assign(Error('Request failed with status code 400'), {
        response: { status: 400, data: Readable.from([JSON.stringify({ code: 234003, msg: 'File not in msg.' })]) },
      });
    });
    await assert.rejects(
      f.platforms.download(allowed, 'om_5', { type: 'image', fileKey: 'img_x' }, 10),
      (e: Thrown) => e.code === 234003 && e.message === '飞书接口错误 234003：File not in msg.',
    );
    answers.push(() => {
      throw Error('timeout of 10000ms exceeded');
    });
    await assert.rejects(
      f.platforms.download(allowed, 'om_6', { type: 'image', fileKey: 'img_6' }, 10),
      /^Error: timeout of 10000ms exceeded$/,
    );
  } finally {
    f.close();
  }
});
test('SDK cache isolates apps and honors namespaces and absolute expiry', async () => {
  const a = channelCache(),
    b = channelCache();
  await a.set('same', 'seen', Date.now() + 60000, { namespace: 'dedup' });
  assert.equal(await a.get('same', { namespace: 'dedup' }), 'seen');
  assert.equal(await b.get('same', { namespace: 'dedup' }), undefined);
  assert.equal(await a.get('same', { namespace: 'token' }), undefined);
  await a.set('expired', 'old', Date.now() - 1);
  assert.equal(await a.get('expired'), undefined);
});
test('Platforms takes a message of a member only in a group binding that is open to members; the owner is always taken', () => {
  let sent = 0;
  const f = platformFixture(),
    members = { ...route, access: 'members' as const },
    // A message of senderId, with an id of its own, as every message that Feishu pushes has.
    from = (senderId: string, msg: object = {}) =>
      ({ ...inbound, messageId: `om_${++sent}`, senderId, ...msg }) as NormalizedMessage;
  try {
    f.store.data.bindings = [route];
    f.platforms.receive(allowed, from('ou_member'));
    assert.deepEqual(f.messages, []);
    f.store.data.bindings = [members];
    f.platforms.receive(allowed, from('ou_member'));
    f.platforms.receive(allowed, from('ou_user'));
    assert.deepEqual(
      f.messages.map(([, , msg]) => msg.senderId),
      ['ou_member', 'ou_user'],
    );
    f.messages.length = 0;
    // A direct chat is the owner's alone, whatever its binding says; an unbound chat asks only the owner to bind.
    f.store.data.bindings = [{ ...members, chatType: 'p2p' }];
    f.platforms.receive(allowed, from('ou_member', { chatType: 'p2p' }));
    f.platforms.receive(allowed, from('ou_member', { chatId: 'oc_unbound', chatType: 'p2p' }));
    f.platforms.receive(allowed, from('ou_member', { chatId: 'oc_unbound', chatType: 'group', mentionedBot: true }));
    assert.deepEqual([f.messages, f.unbound], [[], []]);
    f.platforms.receive(allowed, from('ou_user', { chatId: 'oc_unbound', chatType: 'group', mentionedBot: true }));
    assert.equal(f.unbound.length, 1);
  } finally {
    f.close();
  }
});
test('Platforms passes every message of a member of a group binding whose members talk only in the topics of the owners (replies) on to the topics, which decide whether it opens one', () => {
  const f = platformFixture();
  try {
    f.store.data.bindings = [{ ...route, access: 'replies' }];
    f.platforms.receive(allowed, { ...inbound, messageId: 'om_root', senderId: 'ou_member' } as NormalizedMessage);
    f.platforms.receive(allowed, {
      ...inbound,
      messageId: 'om_thread',
      rootId: 'om_1',
      threadId: 'omt_1',
      senderId: 'ou_member',
    } as NormalizedMessage);
    assert.deepEqual(
      f.messages.map(([, , msg]) => [msg.messageId, msg.senderId]),
      [
        ['om_root', 'ou_member'],
        ['om_thread', 'ou_member'],
      ],
    );
  } finally {
    f.close();
  }
});
// A message of another bot in the group of route, as the SDK makes it: a bot with an open id of its own, which does not mention the bot
// unless msg says so.
const fromBot = (msg: Partial<NormalizedMessage>) =>
  ({ ...inbound, senderType: 'bot', senderId: 'ou_review_bot', chatType: 'group', ...msg }) as NormalizedMessage;
// A fixture whose automations record every message of another bot that they are given.
function botFixture() {
  const automations: TriggerMessage[] = [];
  const f = platformFixture({ onBotMessage: (_a, _b, msg) => automations.push(msg) });
  return { ...f, automations };
}
test('another bot that @-mentions the bot in a group binding open to members goes to the topics like a member, in a thread and at the root; without the @ it only reaches the automations, which get every message of it', async () => {
  const f = botFixture();
  try {
    f.store.data.bindings = [{ ...route, access: 'members' }];
    await f.platforms.receive(
      allowed,
      fromBot({ messageId: 'om_thread', rootId: 'om_root', threadId: 'omt_1', mentionedBot: true, content: '已修复' }),
    );
    await f.platforms.receive(
      allowed,
      fromBot({ messageId: 'om_root_level', mentionedBot: true, content: '请 review' }),
    );
    await f.platforms.receive(allowed, fromBot({ messageId: 'om_no_mention', rootId: 'om_root', content: '构建完成' }));
    assert.deepEqual(
      f.messages.map(([a, b, msg]) => [a.id, b.id, msg.messageId, msg.senderType, msg.senderId]),
      [
        ['a', 'b', 'om_thread', 'bot', 'ou_review_bot'],
        ['a', 'b', 'om_root_level', 'bot', 'ou_review_bot'],
      ],
    );
    assert.deepEqual(
      f.automations.map((m) => m.messageId),
      ['om_thread', 'om_root_level', 'om_no_mention'],
    );
    assert.ok(f.store.data.bindings[0].seenBots?.some((x) => x.id === 'ou_review_bot'));
  } finally {
    f.close();
  }
});
test("another bot's @ in a group binding for the owner only is ignored like a member's, even when its id is on the allowlist, and still reaches the automations", async () => {
  const f = botFixture();
  try {
    f.store.data.bindings = [route];
    await f.platforms.receive(
      allowed,
      fromBot({ messageId: 'om_root_level', mentionedBot: true, content: '请 review' }),
    );
    await f.platforms.receive(
      allowed,
      fromBot({ messageId: 'om_thread', rootId: 'om_root', threadId: 'omt_1', mentionedBot: true, content: '已修复' }),
    );
    // A bot is never an owner, so an id on the allowlist does not let it in.
    await f.platforms.receive(allowed, fromBot({ messageId: 'om_listed', senderId: 'ou_user', mentionedBot: true }));
    assert.deepEqual(f.messages, []);
    assert.deepEqual(
      f.automations.map((m) => m.messageId),
      ['om_root_level', 'om_thread', 'om_listed'],
    );
  } finally {
    f.close();
  }
});
test("the bot's own messages are ignored, @ or not; another bot's @ goes to the topics with the sender id read from the raw event, and not at all when Bridge cannot tell who sent it", async () => {
  const f = botFixture();
  try {
    f.store.data.bindings = [{ ...route, access: 'members' }];
    const own = { ...allowed, botOpenId: 'ou_own_bot' };
    for (const senderId of ['ou_own_bot', 'cli_a'])
      await f.platforms.receive(own, fromBot({ messageId: 'om_' + senderId, senderId, mentionedBot: true }));
    assert.deepEqual([f.messages, f.automations], [[], []]);
    const raw = { sender: { sender_id: { app_id: 'cli_review_app' }, sender_type: 'app' } };
    await f.platforms.receive(
      own,
      fromBot({ messageId: 'om_raw', senderType: 'app', senderId: '', raw, mentionedBot: true }),
    );
    // Neither the event nor the message API, which this fixture cannot reach, names the sender: the automations get the message as
    // before, and the topics do not, since a message without a sender would count as the owner's.
    await f.platforms.receive(own, fromBot({ messageId: 'om_nameless', senderId: '', mentionedBot: true }));
    assert.deepEqual(
      f.messages.map(([, , msg]) => [msg.messageId, msg.senderType, msg.senderId]),
      [['om_raw', 'app', 'cli_review_app']],
    );
    assert.deepEqual(
      f.automations.map((m) => [m.messageId, m.senderId]),
      [
        ['om_raw', 'cli_review_app'],
        ['om_nameless', ''],
      ],
    );
  } finally {
    f.close();
  }
});
test("another bot's @ goes to the topics under the same filter as a person's: what can be forwarded, a bare mention in a thread and the kinds Bridge cannot forward, but no empty message at the root or overlong one; the automations get them all", async () => {
  const f = botFixture();
  try {
    f.store.data.bindings = [{ ...route, access: 'members' }];
    for (const msg of [
      { messageId: 'om_text', content: '请 review' },
      { messageId: 'om_bare', rootId: 'om_root', content: '' },
      { messageId: 'om_card', rawContentType: 'interactive', content: '' },
      { messageId: 'om_bare_root', content: '' },
      { messageId: 'om_long', content: 'x'.repeat(16001) },
    ])
      await f.platforms.receive(allowed, fromBot({ ...msg, mentionedBot: true }));
    assert.deepEqual(
      f.messages.map(([, , msg]) => msg.messageId),
      ['om_text', 'om_bare', 'om_card'],
    );
    assert.deepEqual(
      f.automations.map((m) => m.messageId),
      ['om_text', 'om_bare', 'om_card', 'om_bare_root', 'om_long'],
    );
  } finally {
    f.close();
  }
});
test('a member who clicks any card gets a toast that only the owner decides, and nothing reaches the card handlers', () => {
  const handlers: Handlers = {},
    clicks: unknown[][] = [],
    f = platformFixture({
      channelFactory: () =>
        fakeChannel({
          on: (name: string, fn: Handlers[string]) => {
            handlers[name] = fn;
          },
          onRawEvent() {},
        }),
      onCardAction: (...args) => {
        clicks.push(args);
        return {};
      },
    });
  try {
    f.store.data.bindings = [{ ...route, access: 'members' }];
    f.platforms.channel({ ...allowed, appId: 'cli_test', appSecret: 'x', domain: 'feishu' } as App);
    const click = (openId: string, value: object) => ({
      messageId: 'om_card',
      chatId: 'oc_1',
      operator: { openId },
      action: { tag: 'button', value },
    });
    const refused = { toast: { type: 'error', content: '只有机器人的所有者可以操作' } };
    // A request, an adoption, a binding, a schedule and a draft.
    for (const value of [{ request: 1 }, { adopt: true }, { bind: true }, { schedule: true }, { draft: 'send' }]) {
      assert.deepEqual(handlers.cardAction(click('ou_member', value)), refused);
      assert.deepEqual(handlers.cardAction(click('ou_user', value)), {});
    }
    assert.equal(clicks.length, 5);
  } finally {
    f.close();
  }
});
test("an app's unboundGroups default binds an unbound group the moment someone it allows mentions the bot, and the message that triggered it starts right away; without the default, or for someone it does not allow, the chat is unaffected, and a direct chat never gets the automatic default", async () => {
  const f = platformFixture(),
    app: App = { ...allowed, unboundGroups: { projectId: routeProject.id } };
  f.store.data.projects = [routeProject];
  f.platforms.runtime.set(
    'a',
    runtimeOf({
      getConnectionStatus: () => ({ state: 'connected' }),
      getChatInfo: async () => ({ name: '产品群' }),
    }),
  );
  try {
    const mentioned: NormalizedMessage = {
      ...inbound,
      chatId: 'oc_new',
      chatType: 'group',
      mentionedBot: true,
      senderId: 'ou_user',
    };
    await f.platforms.receive(app, mentioned);
    assert.equal(f.store.data.bindings.length, 1);
    const binding = f.store.data.bindings[0];
    assert.deepEqual(
      [
        binding.name,
        binding.chatType,
        binding.requireMention,
        binding.enabled,
        binding.defaultProjectId,
        binding.access,
      ],
      ['产品群', 'group', true, true, routeProject.id, undefined],
    );
    assert.deepEqual(f.messages, [[app, binding, mentioned]]);
    assert.deepEqual(
      f.store.data.logs.map((l) => l.message),
      ['产品群 → work', 'bot：群「产品群」被 @，按默认配置绑定（项目 work）'],
    );
    // Someone outside the app's allowlist cannot trigger it when the default stays with the owner alone (access omitted): the chat is
    // left exactly as it was, not even a binding card, since the default replaces the card entirely.
    const memberMentioned: NormalizedMessage = {
      ...mentioned,
      chatId: 'oc_member',
      senderId: 'ou_other',
      messageId: 'om_2',
    };
    await f.platforms.receive(app, memberMentioned);
    assert.equal(f.store.data.bindings.length, 1);
    assert.equal(f.messages.length, 1);
    assert.deepEqual(f.unbound, []);
    // A direct chat is never bound automatically, even when the app has the default: only a group has a project for it to use.
    const dm: NormalizedMessage = {
      ...inbound,
      chatId: 'oc_dm',
      chatType: 'p2p',
      senderId: 'ou_user',
      messageId: 'om_dm',
    };
    await f.platforms.receive(app, dm);
    assert.deepEqual(f.unbound, [[app, dm]]);
    // Without the default at all, a group mention goes back to asking the owner to bind through the card, as before this feature.
    f.unbound.length = 0;
    const noDefault: NormalizedMessage = { ...mentioned, chatId: 'oc_other', messageId: 'om_3' };
    await f.platforms.receive(allowed, noDefault);
    assert.deepEqual(f.unbound, [[allowed, noDefault]]);
    assert.equal(f.store.data.bindings.length, 1);
  } finally {
    f.close();
  }
});
test("an app's unboundGroups default that is open to the members of a group lets any member trigger it too, and the binding it makes carries the default's access and fixed agent configuration", async () => {
  const f = platformFixture(),
    config = { ...routeConfig, openToMembers: true as const },
    app: App = {
      ...allowed,
      unboundGroups: { projectId: routeProject.id, agentConfigId: config.id, access: 'members' },
    };
  f.store.data.projects = [routeProject];
  f.store.data.agentConfigs = [config];
  f.store.data.apps = [app];
  f.platforms.runtime.set(
    'a',
    runtimeOf({
      getConnectionStatus: () => ({ state: 'connected' }),
      getChatInfo: async () => ({ name: '同事群' }),
    }),
  );
  try {
    const memberMentioned: NormalizedMessage = {
      ...inbound,
      chatId: 'oc_colleague',
      chatType: 'group',
      mentionedBot: true,
      senderId: 'ou_other',
    };
    await f.platforms.receive(app, memberMentioned);
    assert.equal(f.store.data.bindings.length, 1);
    const binding = f.store.data.bindings[0];
    assert.deepEqual([binding.access, binding.agentConfigId], ['members', config.id]);
    assert.deepEqual(f.messages, [[app, binding, memberMentioned]]);
  } finally {
    f.close();
  }
});
test("an app's unboundGroups default whose members talk only in the topics of the owners (replies) is triggered by an owner alone, since the message that triggers it opens a topic, and the binding it makes carries that access", async () => {
  const f = platformFixture(),
    config = { ...routeConfig, openToMembers: true as const },
    app: App = {
      ...allowed,
      unboundGroups: { projectId: routeProject.id, agentConfigId: config.id, access: 'replies' },
    };
  f.store.data.projects = [routeProject];
  f.store.data.agentConfigs = [config];
  f.store.data.apps = [app];
  f.platforms.runtime.set(
    'a',
    runtimeOf({
      getConnectionStatus: () => ({ state: 'connected' }),
      getChatInfo: async () => ({ name: '需求群' }),
    }),
  );
  try {
    const memberMentioned: NormalizedMessage = {
      ...inbound,
      chatId: 'oc_colleague',
      chatType: 'group',
      mentionedBot: true,
      senderId: 'ou_other',
    };
    await f.platforms.receive(app, memberMentioned);
    assert.deepEqual([f.store.data.bindings, f.messages, f.unbound], [[], [], []]);
    const ownerMentioned: NormalizedMessage = { ...memberMentioned, messageId: 'om_2', senderId: 'ou_user' };
    await f.platforms.receive(app, ownerMentioned);
    assert.equal(f.store.data.bindings.length, 1);
    const binding = f.store.data.bindings[0];
    assert.deepEqual([binding.access, binding.agentConfigId], ['replies', config.id]);
    assert.deepEqual(f.messages, [[app, binding, ownerMentioned]]);
  } finally {
    f.close();
  }
});
test("an app's unboundGroups without a project only says who may @ the bot: an owner's mention still asks for the binding card, a member's does nothing, the setting is kept across a restart, and clearing it leaves no empty object", async () => {
  const f = platformFixture(),
    app: App = { ...allowed };
  f.store.data.apps = [app];
  try {
    f.platforms.setUnboundGroups(app.id, { access: 'members' });
    assert.deepEqual(new Store(f.dir).data.apps[0].unboundGroups, { access: 'members' });
    const memberMentioned: NormalizedMessage = {
      ...inbound,
      chatId: 'oc_new',
      chatType: 'group',
      mentionedBot: true,
      senderId: 'ou_other',
    };
    await f.platforms.receive(app, memberMentioned);
    assert.deepEqual([f.store.data.bindings, f.messages, f.unbound], [[], [], []]);
    const ownerMentioned: NormalizedMessage = { ...memberMentioned, messageId: 'om_2', senderId: 'ou_user' };
    await f.platforms.receive(app, ownerMentioned);
    assert.deepEqual(f.unbound, [[app, ownerMentioned]]);
    assert.deepEqual(f.store.data.bindings, []);
    f.platforms.setUnboundGroups(app.id, {});
    assert.equal('unboundGroups' in app, false);
  } finally {
    f.close();
  }
});
test("two @-mentions of the same unbound group that arrive before its name is read back from Feishu both land in the one binding the app's default makes for it, not two", async () => {
  const f = platformFixture(),
    app: App = { ...allowed, unboundGroups: { projectId: routeProject.id } };
  f.store.data.projects = [routeProject];
  let resolveChat!: (v: { name?: string }) => void;
  const chatInfo = new Promise<{ name?: string }>((r) => (resolveChat = r));
  f.platforms.runtime.set(
    'a',
    runtimeOf({ getConnectionStatus: () => ({ state: 'connected' }), getChatInfo: () => chatInfo }),
  );
  try {
    const first: NormalizedMessage = {
      ...inbound,
      chatId: 'oc_race',
      chatType: 'group',
      mentionedBot: true,
      messageId: 'om_1',
    };
    const second: NormalizedMessage = { ...first, messageId: 'om_2' };
    const p1 = f.platforms.receive(app, first),
      p2 = f.platforms.receive(app, second);
    resolveChat({ name: '产品群' });
    await Promise.all([p1, p2]);
    assert.equal(f.store.data.bindings.length, 1);
    assert.deepEqual(
      f.messages.map(([, , msg]) => msg.messageId),
      ['om_1', 'om_2'],
    );
    assert.equal(f.store.data.logs.filter((l) => l.message.includes('被 @，按默认配置绑定')).length, 1);
  } finally {
    f.close();
  }
});
test("an automatic binding is made wholly from the settings in force when the mention arrived: a change while the group's name is being read does not mix into it, whether it opens the group or closes it", async () => {
  const config = { ...routeConfig, openToMembers: true as const },
    other = { ...routeProject, id: 'p-other', name: 'other' };
  for (const [before, after, senderId] of [
    [undefined, 'members', 'ou_user'],
    ['members', undefined, 'ou_other'],
  ] as const) {
    const f = platformFixture(),
      app: App = { ...allowed };
    f.store.data.apps = [app];
    f.store.data.projects = [routeProject, other];
    f.store.data.agentConfigs = [config];
    let resolveChat!: (v: { name?: string }) => void;
    const chatInfo = new Promise<{ name?: string }>((r) => (resolveChat = r));
    f.platforms.runtime.set(
      'a',
      runtimeOf({ getConnectionStatus: () => ({ state: 'connected' }), getChatInfo: () => chatInfo }),
    );
    try {
      f.platforms.setUnboundGroups(app.id, { projectId: routeProject.id, access: before });
      const received = f.platforms.receive(app, {
        ...inbound,
        chatId: 'oc_new',
        chatType: 'group',
        mentionedBot: true,
        senderId,
      });
      f.platforms.setUnboundGroups(app.id, { projectId: other.id, agentConfigId: config.id, access: after });
      resolveChat({ name: '产品群' });
      await received;
      const binding = f.store.data.bindings[0];
      assert.deepEqual(
        [binding.defaultProjectId, binding.agentConfigId, binding.access],
        [routeProject.id, undefined, before],
        String(before),
      );
      assert.equal(f.messages.length, 1, String(before));
    } finally {
      f.close();
    }
  }
});
test('an image is uploaded for messages through the connected channel and resolves to its key; a missing permission and other Feishu errors are named', async () => {
  const f = platformFixture(),
    calls: unknown[] = [],
    answers: (() => unknown)[] = [];
  try {
    await assert.rejects(f.platforms.uploadImage(allowed, Buffer.from('x')), /飞书未连接/);
    f.platforms.runtime.set(
      'a',
      runtimeOf({
        getConnectionStatus: () => ({ state: 'connected' }),
        rawClient: {
          im: {
            v1: {
              image: {
                create: async (o: unknown) => {
                  calls.push(o);
                  return answers.shift()!();
                },
              },
            },
          },
        },
      }),
    );
    answers.push(() => ({ image_key: 'img_v3_1' }));
    assert.equal(await f.platforms.uploadImage(allowed, Buffer.from('png')), 'img_v3_1');
    assert.deepEqual(calls, [{ data: { image_type: 'message', image: Buffer.from('png') } }]);
    const refused = (code: number, msg: string) => () => {
      throw Object.assign(Error('Request failed with status code 400'), { response: { data: { code, msg } } });
    };
    answers.push(refused(99991672, 'Access denied. One of the following scopes is required: [im:resource]'));
    await assert.rejects(
      f.platforms.uploadImage(allowed, Buffer.from('png')),
      (e: Error & { code?: number }) => e.code === 99991672 && /应用缺少权限 im:resource/.test(e.message),
    );
    answers.push(refused(234001, 'Invalid request param'));
    await assert.rejects(
      f.platforms.uploadImage(allowed, Buffer.from('png')),
      /飞书接口错误 234001：Invalid request param/,
    );
    answers.push(() => null);
    await assert.rejects(f.platforms.uploadImage(allowed, Buffer.from('png')), /没有返回 image_key/);
  } finally {
    f.close();
  }
});
