// Tests of outbound-cards.ts (see package.json); run with node --test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sourceLine, sourceCard, draftCard, reasonLimit } from './outbound-cards.ts';
import type { Address, Body } from './outbound-cards.ts';
import type { OwnerMessage } from '../messages/owner-channel.ts';
import type { Delivery } from '../tasks/task-types.ts';

// Local wall times keep the same-day cases independent of the machine's time zone.
const local = (year: number, month: number, day: number, hour: number, minute: number) =>
  new Date(year, month - 1, day, hour, minute).getTime();
const now = local(2026, 11, 11, 15, 30),
  today = local(2026, 11, 11, 12, 45),
  old = local(2026, 1, 2, 10, 49);
const privateSource: OwnerMessage = {
  chatId: 'feed-private',
  chatName: '孙栎倩',
  chatType: 'p2p',
  messageId: 'message-private',
  sender: { id: 'user-sun', name: '孙栎倩' },
  at: today,
  text: '私聊原文',
};
const groupSource: OwnerMessage = {
  chatId: 'feed-group',
  chatName: '示例小组',
  chatType: 'group',
  messageId: 'message-group',
  sender: { id: 'user-chen', name: '赵六' },
  at: old,
  text: '群里的原文',
};
// A delivery of a message to the owner's channel in the state of the test, with its address and body.
const delivery = (id: string, to: Address, body: Body, over: Partial<Delivery> = {}): Delivery => ({
  id,
  task: 'task-1',
  output: 'output-1',
  target: { sink: 'as-owner', to },
  body,
  key: 'key-1',
  state: 'awaiting',
  receipt: null,
  error: null,
  createdAt: today,
  ...over,
});
const privateDraft = delivery(
  'draft-private',
  { chatId: privateSource.chatId, chatName: privateSource.chatName, chatType: 'p2p' },
  { text: '@孙栎倩 **不要加粗**\n[不要变成链接](https://invalid.example)', mentions: [] },
);
const groupDraft = delivery(
  'draft-group',
  { chatId: groupSource.chatId, chatName: groupSource.chatName, chatType: 'group', replyTo: groupSource.messageId },
  { text: '@赵六 请看一下', mentions: [{ id: 'user-chen', name: '赵六' }] },
  { state: 'failed', error: '所有者通道没有响应' },
);
const textOf = (d: Delivery) => (d.body as Body).text;

// Expected card building blocks, kept independent of the implementation's helpers.
const plain = (content: string, style: object = {}) => ({ tag: 'div', text: { tag: 'plain_text', content, ...style } });
const grey = (content: string) => plain(content, { text_size: 'notation', text_color: 'grey' });
// Bold titles use the card's markdown, with every dynamic character kept literal.
const escapeMarkdown = (content: string) => content.replace(/[\\`*_{}\[\]()#+\-.!|<>~]/g, '\\$&');
const heading = (content: string) => ({ tag: 'markdown', content: `**${escapeMarkdown(content)}**` });
// A draft body is a grey column_set holding one weighted column.
const quote = (content: string) => ({
  tag: 'column_set',
  background_style: 'grey',
  columns: [{ tag: 'column', width: 'weighted', weight: 1, elements: [plain(content)] }],
});
const untitled = (summary: string, elements: object[], updateMulti = false) => ({
  schema: '2.0',
  config: { ...(updateMulti && { update_multi: true }), summary: { content: summary } },
  body: { elements },
});
const callbackButton = (content: string, type: string, value: object) => ({
  tag: 'column',
  width: 'auto',
  elements: [{ tag: 'button', text: { tag: 'plain_text', content }, type, behaviors: [{ type: 'callback', value }] }],
});
const actions = (d: Delivery, render: number) => ({
  tag: 'column_set',
  horizontal_spacing: '8px',
  columns: [
    callbackButton('发送', 'primary', { draft: 'send', deliveryId: d.id, render }),
    callbackButton('修改', 'default', { draft: 'edit', deliveryId: d.id, render }),
    callbackButton('不发', 'default', { draft: 'drop', deliveryId: d.id, render }),
  ],
});

test('sourceLine names the sender, a direct chat as 私聊 or the group, and a local time with the date outside today', () => {
  assert.equal(sourceLine(privateSource, now), '孙栎倩 · 私聊 · 12:45');
  assert.equal(sourceLine(groupSource, now), '赵六 · 示例小组 · 1月2日 10:49');
  assert.equal(sourceLine({ ...privateSource, at: local(2026, 11, 11, 9, 5) }, now), '孙栎倩 · 私聊 · 09:05');
  assert.equal(
    sourceLine({ ...privateSource, at: local(2025, 11, 11, 12, 45) }, now),
    '孙栎倩 · 私聊 · 11月11日 12:45',
  );
});

test('a source card is an untitled grey source line and the untouched plain message text, with an optional link component', () => {
  const message: OwnerMessage = {
    ...privateSource,
    text: '**原文**\n[图片]\n[文件] 方案.pdf',
    link: 'https://feishu.example/original',
  };
  const line = '孙栎倩 · 私聊 · 12:45';
  assert.deepEqual(
    sourceCard(message, now),
    untitled(
      line,
      [
        grey(line),
        plain(message.text),
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '查看原消息' },
          type: 'default',
          behaviors: [{ type: 'open_url', default_url: message.link }],
        },
      ],
      true,
    ),
  );
  const groupMessage: OwnerMessage = groupSource;
  const groupLine = '赵六 · 示例小组 · 1月2日 10:49';
  assert.deepEqual(sourceCard(groupMessage, now), untitled(groupLine, [grey(groupLine), plain(groupMessage.text)]));
});

test('a pending private draft has its destination, identity, quoted plain text and three callbacks with the render number', () => {
  const title = '回复 孙栎倩',
    about = '发到你和 孙栎倩 的私聊，以你的身份发送';
  assert.deepEqual(
    draftCard(privateDraft, 'pending', { topic: '整理周报', render: 7, now }),
    untitled(
      title,
      [heading(title), grey('话题：整理周报'), grey(about), quote(textOf(privateDraft)), actions(privateDraft, 7)],
      true,
    ),
  );
});

test('a bold draft title escapes markdown punctuation in the chat name', () => {
  const d = delivery(
    'd',
    { chatId: 'c', chatType: 'group', chatName: '*重点* [入口](x)' },
    { text: '正文', mentions: [] },
  );
  const card = draftCard(d, 'pending', { topic: '整理周报', render: 8, now }) as any;
  assert.deepEqual(card.body.elements[0], { tag: 'markdown', content: String.raw`**发到 \*重点\* \[入口\]\(x\)**` });
});

test('a pending draft of a failed delivery shows the delivery error unless a failure is given, and a draft without one shows none', () => {
  const shown = (failure?: string) =>
    JSON.stringify(
      draftCard(groupDraft, 'pending', { topic: '整理周报', render: 1, now, ...(failure && { failure }) }),
    );
  assert.match(shown(), /发送失败：所有者通道没有响应/);
  assert.match(shown('正文不能为空'), /发送失败：正文不能为空/);
  assert.doesNotMatch(shown('正文不能为空'), /所有者通道没有响应/);
  assert.doesNotMatch(
    JSON.stringify(draftCard(privateDraft, 'pending', { topic: '整理周报', render: 1, now })),
    /发送失败/,
  );
});

test('a pending group draft adds a failure above its text and describes the quoted source with a non-today time', () => {
  const title = '发到 示例小组',
    about = '以你的身份发送，引用 赵六 1月2日 10:49 的消息';
  assert.deepEqual(
    draftCard(groupDraft, 'pending', { topic: '整理周报', render: 8, now, quoted: groupSource }),
    untitled(
      title,
      [
        heading(title),
        grey('话题：整理周报'),
        grey(about),
        plain('发送失败：所有者通道没有响应'),
        quote(textOf(groupDraft)),
        actions(groupDraft, 8),
      ],
      true,
    ),
  );
});

test('a reply that goes into the thread of its source says so after the quoted source, also while it is edited', () => {
  const d = delivery(
    'draft-thread',
    {
      chatId: groupSource.chatId,
      chatName: groupSource.chatName,
      chatType: 'group',
      replyTo: groupSource.messageId,
      thread: true,
    },
    { text: '跟进一下', mentions: [] },
  );
  const title = '发到 示例小组',
    about = '以你的身份发送，引用 赵六 1月2日 10:49 的消息，发在话题里';
  assert.deepEqual(
    draftCard(d, 'pending', { topic: '整理周报', render: 4, now, quoted: groupSource }),
    untitled(title, [heading(title), grey('话题：整理周报'), grey(about), quote('跟进一下'), actions(d, 4)], true),
  );
  assert.deepEqual(
    (draftCard(d, 'editing', { topic: '整理周报', render: 5, now, quoted: groupSource }) as any).body.elements[2],
    grey(about),
  );
});

test('an editing draft is a form with a multiline text input prefilled verbatim and submit and cancel callbacks', () => {
  const title = '回复 孙栎倩',
    about = '发到你和 孙栎倩 的私聊，以你的身份发送';
  const card = draftCard(privateDraft, 'editing', { topic: '整理周报', render: 9, now }) as ReturnType<
    typeof untitled
  > & {
    body: { elements: any[] };
  };
  assert.equal(card.config.summary.content, title);
  assert.equal(card.config.update_multi, true);
  assert.deepEqual(card.body.elements.slice(0, 3), [heading(title), grey('话题：整理周报'), grey(about)]);
  assert.equal(card.body.elements.length, 4);
  const form = card.body.elements[3];
  assert.equal(form.tag, 'form');
  assert.equal(form.name, 'draft');
  assert.equal(form.elements.length, 3);
  assert.deepEqual(form.elements[0], {
    tag: 'input',
    name: 'text',
    input_type: 'multiline_text',
    width: 'fill',
    default_value: textOf(privateDraft),
  });
  assert.deepEqual(form.elements[1], {
    tag: 'button',
    text: { tag: 'plain_text', content: '发送' },
    type: 'primary',
    form_action_type: 'submit',
    name: 'submit',
    behaviors: [{ type: 'callback', value: { draft: 'send', deliveryId: privateDraft.id, render: 9 } }],
  });
  assert.deepEqual(form.elements[2], {
    tag: 'button',
    text: { tag: 'plain_text', content: '取消' },
    type: 'default',
    behaviors: [{ type: 'callback', value: { draft: 'cancel', deliveryId: privateDraft.id, render: 9 } }],
  });
});

test('sent, dropped and withdrawn drafts retain their destination and text, show their outcome and have no buttons', () => {
  const sent = delivery(
    'draft-group',
    { chatId: groupSource.chatId, chatName: groupSource.chatName, chatType: 'group' },
    groupDraft.body as Body,
    { state: 'delivered', receipt: { messageId: 'sent-message', at: old, owner: '所有者' } },
  );
  const sentTitle = '发到 示例小组';
  assert.deepEqual(
    draftCard(sent, 'sent', { topic: '整理周报', render: 10, now }),
    untitled(
      sentTitle,
      [
        heading(sentTitle),
        grey('话题：整理周报'),
        grey('以你的身份发送'),
        quote(textOf(sent)),
        plain('已发送给 示例小组 · 1月2日 10:49'),
      ],
      true,
    ),
  );
  const dropped: Delivery = { ...privateDraft, state: 'rejected' };
  const droppedTitle = '回复 孙栎倩';
  assert.deepEqual(
    draftCard(dropped, 'dropped', { topic: '整理周报', render: 11, now }),
    untitled(
      droppedTitle,
      [
        heading(droppedTitle),
        grey('话题：整理周报'),
        grey('发到你和 孙栎倩 的私聊，以你的身份发送'),
        quote(textOf(dropped)),
        plain('未发送'),
      ],
      true,
    ),
  );
  assert.deepEqual(
    draftCard(dropped, 'withdrawn', { topic: '整理周报', render: 12, now }),
    untitled(
      droppedTitle,
      [
        heading(droppedTitle),
        grey('话题：整理周报'),
        grey('发到你和 孙栎倩 的私聊，以你的身份发送'),
        quote(textOf(dropped)),
        plain('Agent 已撤回'),
      ],
      true,
    ),
  );
});

test('all fixed wording avoids 他 and 她, and message and draft bodies stay in plain_text rather than markdown', () => {
  const message: OwnerMessage = { ...privateSource, text: '**不解析** [图片] [链接](https://invalid.example)' };
  const cards = [
    sourceCard(message, now),
    draftCard(privateDraft, 'pending', { topic: '整理周报', render: 1, now }),
    draftCard(privateDraft, 'editing', { topic: '整理周报', render: 2, now }),
    draftCard(groupDraft, 'pending', { topic: '整理周报', render: 3, now, quoted: groupSource }),
  ];
  const texts: string[] = [];
  const visit = (value: unknown) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!value || typeof value !== 'object') return;
    const item = value as Record<string, unknown>;
    if (item.tag === 'markdown') assert.match(String(item.content), /^\*\*(?:回复|发到) /);
    if (item.tag === 'plain_text') {
      const content = String(item.content);
      assert.doesNotMatch(content, /[他她]/);
      texts.push(content);
    }
    for (const nested of Object.values(item)) visit(nested);
  };
  for (const card of cards) visit(card);
  assert.ok(texts.includes(message.text));
  assert.ok(texts.includes(textOf(privateDraft)));
});

// A group draft with an image and a file after its text and edit access for the docs it links, before and after it went out.
const ids = ['00000000-0000-4000-8000-00000000000a', '00000000-0000-4000-8000-00000000000b'];
const attached = delivery(
  'draft-files',
  { chatId: groupSource.chatId, chatName: groupSource.chatName, chatType: 'group' },
  {
    text: '方案见 https://example.feishu.cn/docx/abc 和 https://example.feishu.cn/sheets/def。',
    mentions: [],
    attachments: [
      { kind: 'image', name: '截图.png', size: 900, id: ids[0] },
      { kind: 'file', name: '季度报告.pdf', size: 3.25 * 1024 * 1024, id: ids[1] },
    ],
    docAccess: 'edit',
  },
);
const files = plain('正文之后发送：\n图片 截图.png · 900 B\n文件 季度报告.pdf · 3.3 MB');
const access = plain(
  '发出后给这个聊天开放文档的编辑权限：\nhttps://example.feishu.cn/docx/abc\nhttps://example.feishu.cn/sheets/def',
);
const attachedSent = (docs: object) => ({
  ...attached,
  state: 'delivered' as const,
  receipt: { messageId: 's1', at: old, owner: '所有者', attachments: ['s2', null], ...docs },
});

test('a draft with attachments and doc access lists every attachment with its size and the links whose access opens, while pending and while edited', () => {
  const title = '发到 示例小组';
  assert.deepEqual(
    draftCard(attached, 'pending', { topic: '整理周报', render: 3, now }),
    untitled(
      title,
      [
        heading(title),
        grey('话题：整理周报'),
        grey('以你的身份发送'),
        quote(textOf(attached)),
        files,
        access,
        actions(attached, 3),
      ],
      true,
    ),
  );
  const editing = (draftCard(attached, 'editing', { topic: '整理周报', render: 4, now }) as any).body.elements;
  assert.deepEqual(editing.slice(0, 5), [
    heading(title),
    grey('话题：整理周报'),
    grey('以你的身份发送'),
    files,
    access,
  ]);
  assert.equal(editing[5].tag, 'form');
  const unlinked = delivery(
    'd',
    { chatId: 'c', chatName: '群', chatType: 'group' },
    { text: '链接被改掉了', mentions: [], docAccess: 'view' },
  );
  assert.deepEqual(
    (draftCard(unlinked, 'pending', { topic: '整理周报', render: 5, now }) as any).body.elements[4],
    plain('发出后给这个聊天开放文档的查看权限：\n正文里没有链接'),
  );
  assert.equal(
    JSON.stringify(draftCard(privateDraft, 'pending', { topic: '整理周报', render: 6, now })).includes('正文之后发送'),
    false,
  );
});

test('a sent draft with doc access says how many docs got access and which did not and why, or that none were found or the request failed', () => {
  const title = '发到 示例小组',
    top = [
      heading(title),
      grey('话题：整理周报'),
      grey('以你的身份发送'),
      quote(textOf(attached)),
      files,
      access,
      plain('已发送给 示例小组 · 1月2日 10:49'),
    ];
  const shown = (docs: object) => draftCard(attachedSent(docs), 'sent', { topic: '整理周报', render: 7, now });
  const doc = (title: string, granted: boolean, reason?: string) => ({
    url: 'https://example.feishu.cn/' + title,
    title,
    granted,
    ...(reason && { reason }),
  });
  assert.deepEqual(
    shown({ docs: [doc('方案', true), doc('表格', true)] }),
    untitled(title, [...top, plain('已给这个聊天开放 2 个文档的编辑权限')], true),
  );
  assert.deepEqual(
    shown({ docs: [doc('方案', true), doc('表格', false, '只能开放查看权限')] }),
    untitled(title, [...top, plain('已给这个聊天开放 1 个文档的编辑权限\n没有开放：表格：只能开放查看权限')], true),
  );
  assert.deepEqual(
    shown({ docs: [doc('', false, '不能开放编辑权限')] }),
    untitled(title, [...top, plain('没有开放：https://example.feishu.cn/：不能开放编辑权限')], true),
  );
  assert.deepEqual(shown({ docs: [] }), untitled(title, [...top, plain('没有找到可以开放权限的文档')], true));
  assert.deepEqual(
    shown({ docs: [], docsError: '所有者通道没有响应' }),
    untitled(title, [...top, plain('文档权限没有开放：所有者通道没有响应')], true),
  );
});

test('once the text of a draft went out, its pending card has no 修改 and its dropped card says what went out', () => {
  const failed: Delivery = {
    ...attached,
    state: 'failed',
    error: '正文和前 1 个附件已发出，文件 季度报告.pdf 没有发出去：所有者通道没有响应',
  };
  const progress = { text: { messageId: 's1', at: old, owner: '所有者' }, attachments: { [ids[0]]: 's2' } },
    title = '发到 示例小组';
  assert.deepEqual(
    draftCard(failed, 'pending', { topic: '整理周报', render: 8, now, progress }),
    untitled(
      title,
      [
        heading(title),
        grey('话题：整理周报'),
        grey('以你的身份发送'),
        plain('发送失败：' + failed.error),
        quote(textOf(attached)),
        files,
        access,
        {
          tag: 'column_set',
          horizontal_spacing: '8px',
          columns: [
            callbackButton('发送', 'primary', { draft: 'send', deliveryId: failed.id, render: 8 }),
            callbackButton('不发', 'default', { draft: 'drop', deliveryId: failed.id, render: 8 }),
          ],
        },
      ],
      true,
    ),
  );
  assert.deepEqual(
    (
      draftCard({ ...failed, state: 'rejected' }, 'dropped', { topic: '整理周报', render: 9, now, progress }) as any
    ).body.elements.at(-1),
    plain('已发出正文和 1 个附件，其余未发送'),
  );
  assert.deepEqual(
    (
      draftCard({ ...failed, state: 'rejected' }, 'dropped', {
        topic: '整理周报',
        render: 9,
        now,
        progress: { ...progress, attachments: {} },
      }) as any
    ).body.elements.at(-1),
    plain('已发出正文，其余未发送'),
  );
  assert.deepEqual(
    (
      draftCard({ ...failed, state: 'rejected' }, 'dropped', {
        topic: '整理周报',
        render: 9,
        now,
        progress: { attachments: {} },
      }) as any
    ).body.elements.at(-1),
    plain('未发送'),
  );
});

// The tags of the cards that Bridge already posts elsewhere (message-cards.ts, request-cards.ts, schedule-cards.ts), which Feishu has accepted.
const knownTags = new Set([
  'button',
  'column',
  'column_set',
  'div',
  'form',
  'input',
  'markdown',
  'multi_select_static',
  'plain_text',
  'select_static',
]);
test('no outbound card uses a tag that the other Bridge cards do not use', () => {
  const tags = new Set<string>();
  const visit = (value: unknown) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!value || typeof value !== 'object') return;
    const item = value as Record<string, unknown>;
    if (typeof item.tag === 'string') tags.add(item.tag);
    for (const nested of Object.values(item)) visit(nested);
  };
  const message: OwnerMessage = { ...privateSource, text: '原消息' };
  const sent: Delivery = { ...privateDraft, state: 'delivered', receipt: { messageId: 's', at: now, owner: '所有者' } };
  const dropped: Delivery = { ...privateDraft, state: 'rejected' };
  const cards = [
    sourceCard(message, now),
    ...(['pending', 'editing'] as const).flatMap((view) => [
      draftCard(privateDraft, view, { topic: '整理周报', render: 1, now }),
      draftCard(groupDraft, view, { topic: '整理周报', render: 2, now, quoted: groupSource }),
      draftCard({ ...privateDraft, state: 'failed', error: '失败' }, view, { topic: '整理周报', render: 3, now }),
    ]),
    draftCard(sent, 'sent', { topic: '整理周报', render: 4, now }),
    draftCard(dropped, 'dropped', { topic: '整理周报', render: 5, now }),
    draftCard(dropped, 'withdrawn', { topic: '整理周报', render: 6, now }),
    draftCard(attached, 'pending', { topic: '整理周报', render: 7, now }),
    draftCard(attachedSent({ docs: [] }), 'sent', { topic: '整理周报', render: 8, now }),
  ];
  for (const card of cards) visit(card);
  assert.deepEqual(
    [...tags].filter((tag) => !knownTags.has(tag)),
    [],
  );
});

test('a draft card shows the prefix when on, a sent card shows what was sent, and the edit form holds only the body', () => {
  const shown = (card: object) => JSON.stringify(card);
  assert.match(
    shown(draftCard(privateDraft, 'pending', { topic: '整理周报', render: 1, now, prefix: true })),
    /【Agent 消息】@孙栎倩/,
  );
  assert.doesNotMatch(
    shown(draftCard(privateDraft, 'pending', { topic: '整理周报', render: 1, now, prefix: false })),
    /【Agent 消息】/,
  );
  assert.doesNotMatch(
    shown(draftCard(privateDraft, 'editing', { topic: '整理周报', render: 1, now, prefix: true })),
    /【Agent 消息】/,
  );
  const sent = (prefixed: boolean) =>
    delivery(
      'd',
      { chatId: 'c', chatName: '群', chatType: 'group' },
      { text: '正文', mentions: [] },
      {
        state: 'delivered',
        receipt: { messageId: 'm', at: old, owner: '所有者', ...(prefixed && { prefixed }) },
      },
    );
  assert.match(
    shown(draftCard(sent(true), 'sent', { topic: '整理周报', render: 1, now, prefix: false })),
    /【Agent 消息】正文/,
  );
  assert.doesNotMatch(
    shown(draftCard(sent(false), 'sent', { topic: '整理周报', render: 1, now, prefix: true })),
    /【Agent 消息】/,
  );
});

test('every view of a draft card names the topic of the draft', () => {
  for (const view of ['pending', 'editing', 'dropped', 'withdrawn'] as const)
    assert.match(
      JSON.stringify(draftCard(privateDraft, view, { topic: '整理周报', render: 1, now })),
      /话题：整理周报/,
    );
  const sent = delivery(
    'draft-sent',
    { chatId: 'c', chatName: '群', chatType: 'group' },
    { text: '好', mentions: [] },
    {
      state: 'delivered',
      receipt: { messageId: 'm', at: today, owner: '所有者' },
    },
  );
  assert.match(JSON.stringify(draftCard(sent, 'sent', { topic: '整理周报', render: 1, now })), /话题：整理周报/);
});
test('the card of a draft that moved to the private chat says so and has no buttons', () => {
  const json = JSON.stringify(draftCard(privateDraft, 'moved', { topic: '整理周报', render: 1, now }));
  assert.match(json, /已移到私聊/);
  assert.match(json, /话题：整理周报/);
  assert.doesNotMatch(json, /"draft"|"tag":"button"/);
});
test('the card that a moved draft leaves in the thread shows nothing of what the owner is asked to send: no text, no attachments or docs, no judgment and no failure', () => {
  const card = draftCard(attached, 'moved', {
    topic: '整理周报',
    render: 1,
    now,
    failure: '所有者通道没有响应',
    judgment: { send: false, reason: '要发给外部群', dryRun: true, at: now },
  });
  assert.deepEqual((card as any).body.elements, [
    heading('发到 示例小组'),
    grey('话题：整理周报'),
    plain('已移到私聊'),
  ]);
  const json = JSON.stringify(card);
  for (const shown of ['方案见', '截图.png', '季度报告.pdf', 'docx/abc', '要发给外部群', '所有者通道没有响应'])
    assert.equal(json.includes(shown), false, shown);
});

// ---- the cards of the judgment

const judgedText = '这类通知所有者一直原样发出';
const sentDraft = delivery(
  'draft-direct',
  { chatId: 'c', chatName: 'Review 群', chatType: 'group' },
  { text: '请看一下', mentions: [] },
  { state: 'delivered', receipt: { messageId: 'm', at: today, owner: '所有者' } },
);
const direct = { send: true, reason: judgedText, dryRun: false, at: today };
const lines = (card: object) => JSON.stringify(card);

test('the record card of a draft that the judgment sent shows what went out, to whom, why, and offers the correction', () => {
  const card = lines(draftCard(sentDraft, 'direct', { topic: '整理周报', render: 3, now, judgment: direct }));
  for (const line of [
    '话题：整理周报',
    '请看一下',
    '已直接发给 Review 群 · 12:45',
    `助手：${judgedText}`,
    '这条该先问我',
  ])
    assert.ok(card.includes(line), line);
  assert.match(card, /"draft":"correct","deliveryId":"draft-direct","render":3/);
  assert.doesNotMatch(card, /"draft":"send"|"draft":"drop"/);
});
test('the record card after the correction keeps its text, says it was noted and has no button', () => {
  const card = lines(draftCard(sentDraft, 'corrected', { topic: '整理周报', render: 4, now, judgment: direct }));
  assert.ok(card.includes('已记下：这条该先问你'));
  assert.ok(card.includes('请看一下'));
  assert.doesNotMatch(card, /这条该先问我|"draft"|"tag":"button"/);
});
test('a confirm card says what the judgment was: the reason when it said to ask, both words for a dry run, nothing for a send or a timeout', () => {
  const show = (judgment?: { send: boolean; reason: string; dryRun: boolean; at: number }) =>
    lines(draftCard(privateDraft, 'pending', { topic: '整理周报', render: 1, now, ...(judgment && { judgment }) }));
  assert.ok(show({ send: false, reason: '所有者常改', dryRun: false, at: today }).includes('助手：所有者常改'));
  assert.ok(
    show({ send: true, reason: '通知', dryRun: true, at: today }).includes('助手判断（试运行）：可以直接发 · 通知'),
  );
  assert.ok(
    show({ send: false, reason: '没先例', dryRun: true, at: today }).includes('助手判断（试运行）：要问你 · 没先例'),
  );
  assert.equal(show(direct).includes('助手'), false);
  assert.equal(show().includes('助手'), false);
});
test('a long reason is cut so that the card still fits, and the worst case that Messages measures is that long', () => {
  const long = '理由'.repeat(500);
  const card = lines(
    draftCard(privateDraft, 'pending', {
      topic: '整理周报',
      render: 1,
      now,
      judgment: { ...direct, send: false, reason: long },
    }),
  );
  assert.ok(card.length < long.length * 2);
  assert.ok(card.includes('…'));
  assert.equal(reasonLimit < 500, true);
});
