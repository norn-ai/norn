import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../server/storage.ts';
import { ChatBindings } from './chat-bindings.ts';
import { card } from './request-cards.ts';
import type { App, Binding } from './contracts.ts';
import type { Machine } from '../machines/contracts.ts';
import type { AgentConfig, Project } from '../capabilities/contracts.ts';
import type { Click } from './request-cards.ts';
import type { NormalizedMessage, CardActionEvent } from '@larksuite/channel';
import {
  allowed,
  assert,
  type DepsOf,
  fakeChannel,
  type Handlers,
  inbound,
  loose,
  notice,
  plainText,
  platformFixture,
  route,
  startCommands,
  topicFixture,
  untitledOf,
} from '../testing/fixtures.ts';
// A click as the SDK reports it (see Platforms.cardAction) and Bridge reads it.
type Clicked = Click & CardActionEvent;
const minutes = (n: number) => n * 60000;
// The binding card: a chat without a binding gets it where it wrote, and the click on its 绑定 button creates the binding and starts the message.
const settle = () => new Promise((r) => setImmediate(r));
const bindText = '这个聊天还没有绑定 Bridge。';
const bindProjects: Project[] = [
  { id: 'p1', name: 'webapp', description: '示例应用的代码', repos: [], skills: [], workMode: 'isolated' },
  { id: 'p2', name: 'portal', description: '门户平台', repos: [], skills: [], workMode: 'isolated' },
];
const bindConfigs: AgentConfig[] = [
  { id: 'c1', name: 'machine-a · Claude', machineId: 'm1', kind: 'claude', permissionMode: 'default' },
  { id: 'c2', name: 'machine-b · Claude', machineId: 'm2', kind: 'claude', permissionMode: 'default' },
];
const bindApp = { id: 'a', name: 'bot', enabled: true, allowedUsers: ['ou_user'] } as App;
const groupMessage = {
  ...inbound,
  chatId: 'oc_group',
  chatType: 'group',
  messageId: 'om_task',
  mentionedBot: true,
  content: '帮我看看登录页的验证码',
} as NormalizedMessage;
const directMessage = {
  ...inbound,
  chatId: 'oc_dm',
  chatType: 'p2p',
  messageId: 'om_dm',
  content: '整理一下今天的待办',
} as NormalizedMessage;
// The card as Bridge draws it: no title; the project's dropdown in a group, its chosen option marked by its value, and the button.
const dropdown = (name: string, placeholder: string, options: [string, string][], initial?: string) => ({
  tag: 'select_static',
  name,
  width: 'fill',
  placeholder: { tag: 'plain_text', content: placeholder },
  options: options.map(([text, value]) => ({ text: { tag: 'plain_text', content: text }, value })),
  ...(initial != null && { initial_option: initial }),
});
const projectDropdown = (initial?: string) =>
  dropdown(
    'project',
    '项目',
    [
      ['webapp', 'p1'],
      ['portal', 'p2'],
    ],
    initial,
  );
const bindCardOf = (render: number, ...dropdowns: object[]) =>
  untitledOf(bindText, [
    plainText(bindText),
    {
      tag: 'form',
      name: 'bind',
      elements: [
        ...dropdowns,
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '绑定' },
          type: 'primary',
          form_action_type: 'submit',
          name: 'submit',
          behaviors: [{ type: 'callback', value: { bind: true, render } }],
        },
      ],
    },
  ]);
type BindOptions = {
  names?: Record<string, string | Error | undefined>;
  answer?: (prompt: string) => string | Promise<string>;
};
function bindFixture({ names = { oc_group: 'Webapp 项目群' }, answer = () => 'portal\n' }: BindOptions = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-bind-')),
    store = new Store(dir),
    clock = { now: 1000 };
  const replies: [string, string, unknown][] = [],
    updates: [string, unknown][] = [],
    handled: [App, Binding, NormalizedMessage][] = [],
    asked: { prompt: string }[] = [],
    events: string[] = [];
  const fail = { reply: false, update: false };
  store.data.machines = [{ id: 'm2', name: 'machine-b', enabled: true }] as Machine[];
  store.data.projects = structuredClone(bindProjects);
  store.data.agentConfigs = structuredClone(bindConfigs);
  const chats = new ChatBindings(store.feishu, {
    reply: loose<DepsOf<typeof ChatBindings>['reply']>(async (a, chatId, rootId, content) => {
      if (fail.reply) throw Error('飞书未连接');
      replies.push([chatId, rootId, content]);
      return 'om_card' + replies.length;
    }),
    updateCard: loose<DepsOf<typeof ChatBindings>['updateCard']>(async (a, messageId, card) => {
      if (fail.update) throw Error('卡片已过期');
      events.push('update');
      updates.push([messageId, card]);
    }),
    chatName: loose<DepsOf<typeof ChatBindings>['chatName']>(async (a, chatId) => {
      const n = names[chatId];
      if (n instanceof Error) throw n;
      return n;
    }),
    askModel: async (prompt) => {
      asked.push({ prompt });
      return answer(prompt);
    },
    handle: (a, b, msg) => {
      events.push('handle');
      handled.push([a, b, msg]);
    },
    now: () => clock.now,
  });
  const click = (messageId: string, form?: Record<string, unknown>, openId = 'ou_user'): Clicked =>
    ({
      messageId,
      operator: { openId },
      action: { value: { bind: true, render: 1 }, ...(form && { formValue: form }) },
    }) as Clicked;
  return {
    dir,
    store,
    chats,
    replies,
    updates,
    handled,
    asked,
    events,
    fail,
    clock,
    click,
    close() {
      fs.rmSync(dir, { recursive: true });
    },
  };
}
test('a message in a group without a binding gets the binding card in its thread: no title, and the project guessed by the model from the group name and the projects; the model is asked once', async () => {
  const f = bindFixture();
  try {
    await f.chats.open(bindApp, groupMessage);
    assert.deepEqual(f.replies, [['oc_group', 'om_task', { card: bindCardOf(1, projectDropdown('p2')) }]]);
    assert.equal(f.asked.length, 1);
    const [ask] = f.asked;
    assert.ok(ask.prompt.includes('Webapp 项目群'));
    assert.ok(ask.prompt.includes('webapp: 示例应用的代码') && ask.prompt.includes('portal: 门户平台'));
    assert.ok(!ask.prompt.includes('帮我看看登录页'));
    assert.deepEqual(f.store.data.bindings, []);
    assert.deepEqual(f.handled, []);
    assert.ok(!fs.readFileSync(path.join(f.dir, 'state.json'), 'utf8').includes('登录页'));
    // The card is for the chat once: later messages while it waits get none, and the model is not asked again.
    await f.chats.open(bindApp, { ...groupMessage, messageId: 'om_2' });
    assert.equal(f.replies.length, 1);
    assert.equal(f.asked.length, 1);
  } finally {
    f.close();
  }
});
test("the binding that a click on the card makes of a group takes who may @ the bot from the app's setting for new groups", async () => {
  const f = bindFixture();
  try {
    f.store.data.apps = [{ ...bindApp, unboundGroups: { access: 'replies' } }];
    await f.chats.open(bindApp, groupMessage);
    f.chats.click(bindApp, f.click('om_card1', { project: 'p1' }));
    await settle();
    assert.equal(f.store.data.bindings[0].access, 'replies');
  } finally {
    f.close();
  }
});
test('a direct chat gets a card without a dropdown, named 私聊, and no model is asked', async () => {
  const f = bindFixture();
  try {
    await f.chats.open(bindApp, directMessage);
    assert.deepEqual(f.replies, [['oc_dm', 'om_dm', { card: bindCardOf(1) }]]);
    assert.deepEqual(f.asked, []);
  } finally {
    f.close();
  }
});
test('the project is a guess that can be wrong or missing: the model names no project, names one that does not exist, fails, or the group name is unknown, and the card is sent with no project chosen; with one project there is nothing to guess', async () => {
  const unchosen = bindCardOf(1, projectDropdown());
  for (const [what, options] of [
    ['none', { answer: () => 'NONE\n' }],
    ['unknown', { answer: () => 'other\n' }],
    ['sentence', { answer: () => 'I think webapp fits.\n' }],
    [
      'failed',
      {
        answer: () => {
          throw Error('模型服务返回 HTTP 500：boom');
        },
      },
    ],
    ['no name', { names: { oc_group: undefined } }],
    ['name unreadable', { names: { oc_group: Error('无权限') } }],
  ] satisfies [string, BindOptions][]) {
    const f = bindFixture(options);
    try {
      await f.chats.open(bindApp, groupMessage);
      assert.deepEqual(
        f.replies.map((r) => r[2]),
        [{ card: unchosen }],
        what,
      );
      if (what === 'name unreadable')
        assert.deepEqual(
          f.store.data.logs.map((l) => l.level),
          ['info', 'error'],
        );
    } finally {
      f.close();
    }
  }
  const f = bindFixture();
  try {
    f.store.data.projects = [bindProjects[1]];
    await f.chats.open(bindApp, groupMessage);
    assert.deepEqual(f.asked, []);
    assert.deepEqual(
      f.replies.map((r) => r[2]),
      [{ card: bindCardOf(1, dropdown('project', '项目', [['portal', 'p2']], 'p2')) }],
    );
  } finally {
    f.close();
  }
});
test('the model answers with the name of a project, also in quotes or backticks and with a final period or whitespace around it; it is asked with the group name and each project as name: description', async () => {
  for (const answer of ['webapp', '  webapp\n', '"webapp"', '`webapp`', 'webapp.', 'webapp\nBecause it matches.']) {
    const f = bindFixture({ answer: () => answer });
    try {
      await f.chats.open(bindApp, groupMessage);
      assert.deepEqual(
        f.replies.map((r) => r[2]),
        [{ card: bindCardOf(1, projectDropdown('p1')) }],
        answer,
      );
    } finally {
      f.close();
    }
  }
});
test('a chat that cannot be bound yet, for lack of a project (a group) or of any agent configuration to run its topics, is told what is missing instead of getting a card', async () => {
  const f = bindFixture();
  try {
    f.store.data.projects = [];
    await f.chats.open(bindApp, groupMessage);
    assert.deepEqual(f.replies.at(-1), [
      'oc_group',
      'om_task',
      notice('请先在 Bridge 管理台创建「项目」，再绑定这个聊天。'),
    ]);
    f.store.data.agentConfigs = [];
    await f.chats.open(bindApp, { ...directMessage, chatId: 'oc_dm3', messageId: 'om_dm3' });
    assert.deepEqual(f.replies.at(-1)![2], notice('请先在 Bridge 管理台创建「Agent 配置」，再绑定这个聊天。'));
    await f.chats.open(bindApp, { ...groupMessage, chatId: 'oc_group2' });
    assert.deepEqual(
      f.replies.at(-1)![2],
      notice('请先在 Bridge 管理台创建「项目」和「Agent 配置」，再绑定这个聊天。'),
    );
  } finally {
    f.close();
  }
});
test('a chat gets one card within half an hour, also while the first is being drawn, and one again after it; a card that cannot be sent is logged and the next message gets one again', async () => {
  const f = bindFixture();
  try {
    const first = f.chats.open(bindApp, groupMessage),
      second = f.chats.open(bindApp, { ...groupMessage, messageId: 'om_2' });
    await Promise.all([first, second]);
    assert.equal(f.replies.length, 1);
    f.clock.now += minutes(29);
    await f.chats.open(bindApp, { ...groupMessage, messageId: 'om_3' });
    assert.equal(f.replies.length, 1);
    f.clock.now += minutes(1);
    await f.chats.open(bindApp, { ...groupMessage, messageId: 'om_4' });
    assert.deepEqual(
      f.replies.map((r) => r[1]),
      ['om_task', 'om_4'],
    );
    f.fail.reply = true;
    await f.chats.open(bindApp, directMessage);
    assert.equal(f.store.data.logs.at(-1)!.level, 'error');
    assert.match(f.store.data.logs.at(-1)!.message, /飞书未连接/);
    f.fail.reply = false;
    await f.chats.open(bindApp, { ...directMessage, messageId: 'om_dm2' });
    assert.deepEqual(
      f.replies.map((r) => r[1]),
      ['om_task', 'om_4', 'om_dm2'],
    );
  } finally {
    f.close();
  }
});
test('a chat that was told what must exist first is told once while that is still missing, and gets its card with the next message after the project and the agent configuration were created; a notice that cannot be sent is tried again by the next message', async () => {
  const f = bindFixture();
  try {
    const { projects, agentConfigs } = f.store.data;
    f.store.data.projects = [];
    f.store.data.agentConfigs = [];
    const first = f.chats.open(bindApp, groupMessage),
      second = f.chats.open(bindApp, { ...groupMessage, messageId: 'om_2' });
    await Promise.all([first, second]);
    await f.chats.open(bindApp, { ...groupMessage, messageId: 'om_3' });
    assert.deepEqual(f.replies, [
      ['oc_group', 'om_task', notice('请先在 Bridge 管理台创建「项目」和「Agent 配置」，再绑定这个聊天。')],
    ]);
    // What is missing changes (the agent configuration still is): the chat has been told, and stays quiet.
    f.store.data.projects = projects;
    await f.chats.open(bindApp, { ...groupMessage, messageId: 'om_4' });
    assert.equal(f.replies.length, 1);
    f.store.data.agentConfigs = agentConfigs;
    await f.chats.open(bindApp, { ...groupMessage, messageId: 'om_5' });
    assert.equal(f.replies.length, 2);
    assert.deepEqual(f.replies.at(-1), ['oc_group', 'om_5', { card: bindCardOf(1, projectDropdown('p2')) }]);
    f.chats.click(bindApp, f.click('om_card2', { project: 'p1' }));
    await settle();
    assert.equal(f.store.data.bindings.length, 1);
    // The same when the notice never reached the chat.
    f.store.data.agentConfigs = [];
    f.fail.reply = true;
    await f.chats.open(bindApp, directMessage);
    f.fail.reply = false;
    await f.chats.open(bindApp, { ...directMessage, messageId: 'om_dm2' });
    assert.deepEqual(f.replies.at(-1), [
      'oc_dm',
      'om_dm2',
      notice('请先在 Bridge 管理台创建「Agent 配置」，再绑定这个聊天。'),
    ]);
  } finally {
    f.close();
  }
});
test('clicking 绑定 creates the binding of the chat with the chosen project, named after the group, and the card turns into 已绑定 before the message that asked for the binding starts as the first task through the entry of a bound chat', async () => {
  const f = bindFixture();
  try {
    await f.chats.open(bindApp, groupMessage);
    assert.deepEqual(f.chats.click(bindApp, f.click('om_card1', { project: 'p1' })), {});
    await settle();
    const [b] = f.store.data.bindings;
    assert.deepEqual(
      { ...b, id: undefined },
      {
        id: undefined,
        name: 'Webapp 项目群',
        appId: 'a',
        chatId: 'oc_group',
        chatType: 'group',
        requireMention: true,
        enabled: true,
        defaultProjectId: 'p1',
      },
    );
    assert.deepEqual(new Store(f.dir).data.bindings, f.store.data.bindings);
    assert.deepEqual(f.updates, [['om_card1', notice('已绑定：项目 webapp。').card]]);
    assert.deepEqual(f.events, ['update', 'handle']);
    assert.deepEqual(f.handled, [[bindApp, b, groupMessage]]);
    assert.equal(f.replies.length, 1);
    // A second click on the same card changes nothing and says what happened.
    assert.deepEqual(f.chats.click(bindApp, f.click('om_card1', { project: 'p2' })), {
      toast: { type: 'info', content: '已绑定：项目 webapp。' },
    });
    await settle();
    assert.equal(f.store.data.bindings.length, 1);
    assert.equal(f.handled.length, 1);
    // The next message of the chat is a bound chat's, so it never comes back here.
    assert.ok(f.store.data.logs.some((l) => l.kind === '会话绑定' && l.message === 'Webapp 项目群 → webapp'));
  } finally {
    f.close();
  }
});
test('a direct chat is bound without a project, and its binding needs no mention; the card says only that it is bound', async () => {
  const f = bindFixture();
  try {
    await f.chats.open(bindApp, directMessage);
    assert.deepEqual(f.chats.click(bindApp, f.click('om_card1', { project: 'p1' })), {});
    await settle();
    const [b] = f.store.data.bindings;
    assert.deepEqual(
      { ...b, id: undefined },
      {
        id: undefined,
        name: '私聊',
        appId: 'a',
        chatId: 'oc_dm',
        chatType: 'p2p',
        requireMention: false,
        enabled: true,
      },
    );
    assert.deepEqual(f.updates, [['om_card1', notice('已绑定。').card]]);
    assert.deepEqual(f.handled, [[bindApp, b, directMessage]]);
  } finally {
    f.close();
  }
});
test('a click in a group that chose no project, or one that no longer exists, binds nothing: a toast says to choose one and the card is drawn again, so that the next click is not dropped as a repeat', async () => {
  const f = bindFixture();
  try {
    await f.chats.open(bindApp, groupMessage);
    assert.deepEqual(f.chats.click(bindApp, f.click('om_card1', { config: 'c1' })), {
      toast: { type: 'warning', content: '请选择项目' },
    });
    await settle();
    assert.deepEqual(f.updates.at(-1), ['om_card1', bindCardOf(2, projectDropdown())]);
    f.store.data.projects = f.store.data.projects.filter((p) => p.id !== 'p1');
    assert.deepEqual(f.chats.click(bindApp, f.click('om_card1', { project: 'p1' })), {
      toast: { type: 'warning', content: '请选择项目' },
    });
    await settle();
    assert.deepEqual([f.store.data.bindings, f.handled], [[], []]);
    assert.deepEqual(f.chats.click(bindApp, f.click('om_card1')), {
      toast: { type: 'warning', content: '请选择项目' },
    });
  } finally {
    f.close();
  }
});
test('a click on a card that Bridge does not hold, that belongs to another app, or that is older than half an hour gets a toast to write again and binds nothing; so does a click on a chat that has a binding meanwhile', async () => {
  const f = bindFixture();
  try {
    await f.chats.open(bindApp, groupMessage);
    const stale = { toast: { type: 'info', content: '这张卡片已失效，请重新发一条消息' } },
      form = { project: 'p1' };
    assert.deepEqual(f.chats.click(bindApp, f.click('om_other', form)), stale);
    assert.deepEqual(f.chats.click({ ...bindApp, id: 'b' }, f.click('om_card1', form)), stale);
    f.clock.now += minutes(30);
    assert.deepEqual(f.chats.click(bindApp, f.click('om_card1', form)), stale);
    assert.deepEqual([f.store.data.bindings, f.handled], [[], []]);
  } finally {
    f.close();
  }
  const g = bindFixture();
  try {
    await g.chats.open(bindApp, groupMessage);
    g.store.data.bindings.push({ ...route, id: 'taken', appId: 'a', chatId: 'oc_group' });
    const r = g.chats.click(bindApp, g.click('om_card1', { project: 'p1' }));
    assert.deepEqual(r, { toast: { type: 'error', content: '该聊天已有绑定，请先移除旧绑定' } });
    await settle();
    assert.equal(g.store.data.bindings.length, 1);
    assert.deepEqual([g.handled, g.updates], [[], []]);
  } finally {
    g.close();
  }
});
test('when the card cannot be turned into 已绑定 the same words go into the thread of the message, and when neither works they are logged; the first task starts anyway', async () => {
  const f = bindFixture();
  try {
    await f.chats.open(bindApp, groupMessage);
    f.fail.update = true;
    f.chats.click(bindApp, f.click('om_card1', { project: 'p1' }));
    await settle();
    assert.deepEqual(f.replies.at(-1), ['oc_group', 'om_task', notice('已绑定：项目 webapp。')]);
    assert.equal(f.handled.length, 1);
  } finally {
    f.close();
  }
  const g = bindFixture();
  try {
    await g.chats.open(bindApp, groupMessage);
    g.fail.update = true;
    g.fail.reply = true;
    g.chats.click(bindApp, g.click('om_card1', { project: 'p1' }));
    await settle();
    assert.equal(g.handled.length, 1);
    assert.deepEqual(g.store.data.logs.filter((l) => l.level === 'error').length, 1);
    assert.match(g.store.data.logs.at(-1)!.message, /卡片已过期|飞书未连接/);
  } finally {
    g.close();
  }
});
test('only people on the allowlist get a binding card and can use it: the platform drops a message of anyone else in an unbound chat and answers a click of anyone else with a refusal, and nothing is bound', async () => {
  const f = bindFixture(),
    handlers: Handlers = {};
  const p = platformFixture({
    channelFactory: () =>
      fakeChannel({
        on: (name: string, fn: Handlers[string]) => {
          handlers[name] = fn;
        },
        onRawEvent() {},
      }),
    onUnbound: (a, msg) => f.chats.open(a, msg),
    onCardAction: (a, evt) => f.chats.click(a, evt),
  });
  try {
    const a: App = { ...bindApp, appId: 'cli_test', appSecret: 'private', domain: 'feishu' };
    p.platforms.channel(a);
    p.platforms.receive(a, { ...groupMessage, senderId: 'ou_stranger', messageId: 'om_stranger' });
    await settle();
    assert.deepEqual(f.replies, []);
    p.platforms.receive(a, groupMessage);
    await settle();
    assert.equal(f.replies.length, 1);
    const refused = { toast: { type: 'error', content: '只有机器人的所有者可以操作' } };
    assert.deepEqual(handlers.cardAction(f.click('om_card1', { project: 'p1' }, 'ou_stranger')), refused);
    await settle();
    assert.deepEqual([f.store.data.bindings, f.handled], [[], []]);
    assert.deepEqual(handlers.cardAction(f.click('om_card1', { project: 'p1' }, 'ou_user')), {});
    await settle();
    assert.equal(f.store.data.bindings.length, 1);
    assert.equal(f.handled.length, 1);
  } finally {
    f.close();
    p.close();
  }
});
test('the first task of a chat bound with the card starts like any topic of a bound chat: the workspace of the chosen project is prepared on the machine of the configuration that routing picks, the launch is prepared for it, and the agent starts with what the client returned after the --', async () => {
  const f = topicFixture();
  try {
    const cards: [string, unknown][] = [],
      chats = new ChatBindings(f.store.feishu, {
        reply: loose<DepsOf<typeof ChatBindings>['reply']>(async () => 'om_card'),
        updateCard: loose<DepsOf<typeof ChatBindings>['updateCard']>(async (a, id, card) => {
          cards.push([id, card]);
        }),
        chatName: loose<DepsOf<typeof ChatBindings>['chatName']>(async () => '新项目群'),
        askModel: f.deps.askModel,
        handle: f.topics.handle.bind(f.topics),
      });
    const msg = {
      ...inbound,
      chatId: 'oc_new',
      chatType: 'group',
      messageId: 'om_task',
      mentionedBot: true,
      content: '修复登录页',
    } as NormalizedMessage;
    await chats.open(allowed, msg);
    assert.deepEqual(f.store.data.topics, []);
    chats.click(allowed, {
      messageId: 'om_card',
      chatId: 'oc_new',
      operator: { openId: 'ou_user' },
      action: { tag: 'button', value: { bind: true, render: 1 }, formValue: { project: 'p' } },
    } as Clicked);
    await f.settle();
    const [binding] = f.store.data.bindings.filter((x) => x.chatId === 'oc_new'),
      [topic] = f.store.data.topics;
    assert.deepEqual([binding.name, binding.defaultProjectId, binding.requireMention], ['新项目群', 'p', true]);
    assert.deepEqual(cards, [['om_card', notice('已绑定：项目 work。').card]]);
    assert.deepEqual(
      [topic.bindingId, topic.rootId, topic.state, topic.projectId, topic.agentConfigId, topic.cwd],
      [binding.id, 'om_task', 'open', 'p', 'c', '~/work'],
    );
    assert.deepEqual(
      f.prepared.map((p) => [p[0], (p[1] as { project: { id: string } }).project.id]),
      [['m', 'p']],
    );
    assert.deepEqual(f.launched, [['m', { kind: 'claude', permissionMode: 'default', dir: '~/work' }]]);
    assert.deepEqual(startCommands(f), [['--permission-mode', 'default']]);
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'prompt').map((c) => c[1].text),
      ['修复登录页'],
    );
  } finally {
    f.close();
  }
});
