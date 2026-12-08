import test from 'node:test';
import { allowed, assert, platformFixture, runtimeOf, type Thrown } from '../testing/fixtures.ts';
// A fake channel whose raw client answers each OpenAPI request with what answer returns for it, and records the requests.
type FeishuRequest = { url: string; method?: string; params?: Record<string, any> };
function threadChannel(answer: (o: FeishuRequest) => unknown) {
  const requests: FeishuRequest[] = [];
  const channel = {
    getConnectionStatus: () => ({ state: 'connected' }),
    rawClient: {
      request: async (o: FeishuRequest) => {
        requests.push(o);
        return answer(o);
      },
    },
  };
  return { channel, requests };
}
const feishuItem = (
  id: string,
  at: number,
  type: string,
  content: object,
  sender = { id: 'ou_zhang', type: 'user' },
) => ({
  message_id: id,
  create_time: String(at),
  msg_type: type,
  sender: { id: sender.id, id_type: sender.type === 'app' ? 'app_id' : 'open_id', sender_type: sender.type },
  body: { content: JSON.stringify(content) },
});
test('the messages of the thread that a message is in are listed newest first, with text, rich text, images, files, cards and the sender of each', async () => {
  const f = platformFixture();
  const thread = [
    {
      ...feishuItem('om_text', 5000, 'text', { text: '@_user_1 看下这个' }),
      mentions: [{ key: '@_user_1', name: '李四' }],
    },
    feishuItem('om_post', 4000, 'post', {
      title: '反馈',
      content: [
        [
          { tag: 'text', text: '截图：' },
          { tag: 'img', image_key: 'img_p' },
        ],
        [
          { tag: 'a', text: '链接', href: 'https://example.com' },
          { tag: 'at', user_id: '@_user_1', user_name: '李四' },
          { tag: 'media', file_key: 'vid_1', image_key: 'cover' },
        ],
      ],
    }),
    feishuItem('om_image', 3000, 'image', { image_key: 'img_1' }),
    feishuItem('om_file', 2000, 'file', { file_key: 'file_1', file_name: '报告.pdf' }),
    feishuItem('om_card', 1500, 'interactive', { elements: [] }, { id: 'cli_bot', type: 'app' }),
    feishuItem('om_other', 1000, 'location', { name: 'x' }),
  ];
  const { channel, requests } = threadChannel((o) =>
    o.url === '/open-apis/im/v1/messages/om_text'
      ? { code: 0, data: { items: [{ ...thread[0], thread_id: 'omt_1' }] } }
      : { code: 0, data: { items: thread, has_more: false } },
  );
  try {
    f.platforms.runtime.set('a', runtimeOf(channel));
    const found = await f.platforms.threadMessages(allowed, 'om_text', { limit: 50 });
    assert.deepEqual(requests, [
      { url: '/open-apis/im/v1/messages/om_text', method: 'GET' },
      {
        url: '/open-apis/im/v1/messages',
        method: 'GET',
        params: { container_id_type: 'thread', container_id: 'omt_1', sort_type: 'ByCreateTimeDesc', page_size: 50 },
      },
    ]);
    assert.equal(found.truncated, false);
    assert.deepEqual(
      found.messages.map((m) => [m.messageId, m.createdAt, m.senderId, m.senderType, m.content, m.resources]),
      [
        ['om_text', 5000, 'ou_zhang', 'user', '@李四 看下这个', []],
        [
          'om_post',
          4000,
          'ou_zhang',
          'user',
          '反馈\n截图：![image](img_p)\n链接@李四<file key="vid_1"/>',
          [
            { type: 'image', fileKey: 'img_p' },
            { type: 'file', fileKey: 'vid_1' },
          ],
        ],
        ['om_image', 3000, 'ou_zhang', 'user', '![image](img_1)', [{ type: 'image', fileKey: 'img_1' }]],
        [
          'om_file',
          2000,
          'ou_zhang',
          'user',
          '<file key="file_1" name="报告.pdf"/>',
          [{ type: 'file', fileKey: 'file_1', fileName: '报告.pdf' }],
        ],
        ['om_card', 1500, 'cli_bot', 'app', '[卡片]', []],
        ['om_other', 1000, 'ou_zhang', 'user', '[暂不支持的消息]', []],
      ],
    );
  } finally {
    f.close();
  }
});
test('a message that is not in a thread has no thread messages and the thread is not asked for', async () => {
  const f = platformFixture();
  const { channel, requests } = threadChannel(() => ({
    code: 0,
    data: { items: [feishuItem('om_root', 1000, 'text', { text: 'hi' })] },
  }));
  try {
    f.platforms.runtime.set('a', runtimeOf(channel));
    assert.deepEqual(await f.platforms.threadMessages(allowed, 'om_root', { limit: 50 }), {
      messages: [],
      truncated: false,
    });
    assert.equal(requests.length, 1);
  } finally {
    f.close();
  }
});
test('one message is read back like a thread message with one call, nothing when Feishu has none, and a refusal rejects with its code', async () => {
  const f = platformFixture();
  try {
    const found = threadChannel(() => ({
      code: 0,
      data: { items: [feishuItem('om_root', 1000, 'text', { text: '登录页白屏了' })] },
    }));
    f.platforms.runtime.set('a', runtimeOf(found.channel));
    assert.deepEqual(await f.platforms.message(allowed, 'om_root'), {
      messageId: 'om_root',
      createdAt: 1000,
      senderId: 'ou_zhang',
      senderType: 'user',
      content: '登录页白屏了',
      resources: [],
    });
    assert.deepEqual(
      found.requests.map((r) => [r.method, r.url]),
      [['GET', '/open-apis/im/v1/messages/om_root']],
    );
    f.platforms.runtime.set('a', runtimeOf(threadChannel(() => ({ code: 0, data: { items: [] } })).channel));
    assert.equal(await f.platforms.message(allowed, 'om_gone'), undefined);
    f.platforms.runtime.set('a', runtimeOf(threadChannel(() => ({ code: 99991672, msg: 'Access denied' })).channel));
    await assert.rejects(f.platforms.message(allowed, 'om_root'), (e: any) => e.code === 99991672);
  } finally {
    f.close();
  }
});
test('the thread is read page by page until a message at or before the given time, or the bound, and a refusal of Feishu rejects with its code', async () => {
  const f = platformFixture();
  const pages: Record<string, object> = {
    '': {
      items: [
        feishuItem('om_5', 5000, 'text', { text: '5' }),
        feishuItem('om_4', 4000, 'text', { text: '4' }),
        feishuItem('om_3', 3000, 'text', { text: '3' }),
      ],
      has_more: true,
      page_token: 'p2',
    },
    p2: {
      items: [feishuItem('om_2', 2000, 'text', { text: '2' }), feishuItem('om_1', 1000, 'text', { text: '1' })],
      has_more: true,
      page_token: 'p3',
    },
  };
  const { channel, requests } = threadChannel((o) =>
    o.url === '/open-apis/im/v1/messages/om_5'
      ? { code: 0, data: { items: [{ ...feishuItem('om_5', 5000, 'text', { text: '5' }), thread_id: 'omt_1' }] } }
      : { code: 0, data: pages[o.params?.page_token ?? ''] },
  );
  try {
    f.platforms.runtime.set('a', runtimeOf(channel));
    // Reading stops at the time that is given: the messages at or before it are not wanted, and the next page is not asked for.
    const since = await f.platforms.threadMessages(allowed, 'om_5', { after: 2500, limit: 50 });
    assert.deepEqual(
      since.messages.map((m) => m.messageId),
      ['om_5', 'om_4', 'om_3'],
    );
    assert.equal(since.truncated, false);
    assert.equal(requests.length, 3);
    // The bound cuts the messages and says that there were more.
    const bounded = await f.platforms.threadMessages(allowed, 'om_5', { limit: 4 });
    assert.deepEqual(
      bounded.messages.map((m) => m.messageId),
      ['om_5', 'om_4', 'om_3', 'om_2'],
    );
    assert.equal(bounded.truncated, true);
    // Feishu refuses: the error keeps its code.
    const refusing = threadChannel(() => ({ code: 99991672, msg: 'Access denied' }));
    f.platforms.runtime.set('a', runtimeOf(refusing.channel));
    await assert.rejects(
      f.platforms.threadMessages(allowed, 'om_5', { limit: 50 }),
      (e: Thrown) => e.code === 99991672,
    );
  } finally {
    f.close();
  }
});
test('the replies of a chain are picked out of the chat by their root, between the time of the root and the end time, newest first, with the root read on its own', async () => {
  const f = platformFixture();
  const inChain = (id: string, at: number, text: string) => ({
    ...feishuItem(id, at, 'text', { text }),
    root_id: 'om_a',
  });
  const items = [
    // Created after the message that is being opened: left out whatever its root.
    inChain('om_late', 9000, '后来的'),
    inChain('om_c', 5000, '看看'),
    // Top-level messages and replies of other chains in between are not part of the chain.
    feishuItem('om_top', 4500, 'text', { text: '顶层的话' }),
    { ...feishuItem('om_other', 4200, 'text', { text: '别的链' }), root_id: 'om_z' },
    inChain('om_answer', 4000, '答案'),
    inChain('om_b', 3000, '你知道吗'),
    feishuItem('om_a', 1000, 'text', { text: '怎么配置' }),
  ];
  const { channel, requests } = threadChannel((o) =>
    o.url === '/open-apis/im/v1/messages/om_a'
      ? { code: 0, data: { items: [items[6]] } }
      : { code: 0, data: { items, has_more: false } },
  );
  try {
    f.platforms.runtime.set('a', runtimeOf(channel));
    const chain = await f.platforms.replyChain(allowed, 'oc_1', 'om_a', { before: 5000, limit: 50 });
    assert.deepEqual(
      [chain.root?.messageId, chain.messages.map((m) => m.messageId), chain.truncated],
      ['om_a', ['om_answer', 'om_b'], false],
    );
    assert.deepEqual(requests, [
      { url: '/open-apis/im/v1/messages/om_a', method: 'GET' },
      {
        url: '/open-apis/im/v1/messages',
        method: 'GET',
        params: {
          container_id_type: 'chat',
          container_id: 'oc_1',
          sort_type: 'ByCreateTimeDesc',
          page_size: 50,
          start_time: '1',
          end_time: '5',
        },
      },
    ]);
  } finally {
    f.close();
  }
});
test('reading a chain stops at the limit of replies and at the number of messages scanned, and says that more were left out; a gone root has no chain', async () => {
  const f = platformFixture();
  const reply = (n: number) => ({ ...feishuItem('om_' + n, n * 10, 'text', { text: String(n) }), root_id: 'om_a' });
  const root = feishuItem('om_a', 1000, 'text', { text: '怎么配置' });
  try {
    const limited = threadChannel((o) =>
      o.url === '/open-apis/im/v1/messages/om_a'
        ? { code: 0, data: { items: [root] } }
        : { code: 0, data: { items: [reply(5), reply(4), reply(3)], has_more: false } },
    );
    f.platforms.runtime.set('a', runtimeOf(limited.channel));
    const two = await f.platforms.replyChain(allowed, 'oc_1', 'om_a', { limit: 2 });
    assert.deepEqual([two.messages.map((m) => m.messageId), two.truncated], [['om_5', 'om_4'], true]);
    // A chat of unrelated messages is read up to a bound, however many pages it has.
    let pages = 0;
    const busy = threadChannel((o) => {
      if (o.url === '/open-apis/im/v1/messages/om_a') return { code: 0, data: { items: [root] } };
      pages++;
      const items = Array.from({ length: 50 }, (_, i) =>
        feishuItem(`om_x${pages}_${i}`, 900 - pages, 'text', { text: 'x' }),
      );
      return { code: 0, data: { items, has_more: true, page_token: 'next' } };
    });
    f.platforms.runtime.set('a', runtimeOf(busy.channel));
    const scanned = await f.platforms.replyChain(allowed, 'oc_1', 'om_a', { limit: 50 });
    assert.deepEqual([scanned.messages, scanned.truncated, pages], [[], true, 10]);
    f.platforms.runtime.set('a', runtimeOf(threadChannel(() => ({ code: 0, data: { items: [] } })).channel));
    assert.deepEqual(await f.platforms.replyChain(allowed, 'oc_1', 'om_a', { limit: 50 }), {
      root: undefined,
      messages: [],
      truncated: false,
    });
    f.platforms.runtime.set('a', runtimeOf(threadChannel(() => ({ code: 99991672, msg: 'Access denied' })).channel));
    await assert.rejects(
      f.platforms.replyChain(allowed, 'oc_1', 'om_a', { limit: 50 }),
      (e: Thrown) => e.code === 99991672,
    );
  } finally {
    f.close();
  }
});
